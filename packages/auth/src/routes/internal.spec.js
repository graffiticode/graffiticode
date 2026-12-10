import request from "supertest";
import { createHttpApp } from "@graffiticode/common/http";
import { createCallerIdentity } from "@graffiticode/common/caller";
import { signActAsGrant, signActAsGrantV2 } from "@graffiticode/common/act-as";
import { parseInstallationRegistry, registryCallers } from "@graffiticode/common/installations";
import { loadInstallationCredentials } from "@graffiticode/common/installation-auth";
import { buildInternalRouter } from "./internal.js";
import { buildActAsConfig, createPseudonymizer, parseActAsCallers } from "../act-as-config.js";
import { startAuthApp } from "../testing/app.js";

const CONSOLE = "console-run@graffiticode-app.iam.gserviceaccount.com";
const MCP = "mcp-run@graffiticode-app.iam.gserviceaccount.com";
const AUDIENCE = "urn:graffiticode:auth";
const SECRET = "g".repeat(32);
const NOW = 1_000_000;

// Same fake as policy's app.spec: "idt|<email>|<audience>" stands for a
// Google-signed ID token for <email>, valid for <audience> only.
const verifyIdToken = async (token, audience) => {
  const [kind, email, aud] = String(token).split("|");
  if (kind !== "idt" || aud !== audience) throw new Error("bad token");
  // eslint-disable-next-line camelcase
  return { iss: "https://accounts.google.com", email, email_verified: true, aud };
};
const idt = (email, aud = AUDIENCE) => `idt|${email}|${aud}`;

const grantFor = (over = {}) => signActAsGrant(SECRET, {
  purpose: "generation", uid: "alice", subject: "gen-1", notAfter: NOW + 60_000, ...over,
});
const body = (over = {}) => ({ purpose: "generation", uid: "alice", subject: "gen-1", grant: grantFor(), ...over });

describe("POST /internal/act-as", () => {
  let app;
  let audits;
  let minted;
  beforeEach(() => {
    audits = [];
    minted = [];
    const actAs = {
      identifyCaller: createCallerIdentity({
        verifyIdToken,
        audience: AUDIENCE,
        callers: parseActAsCallers(JSON.stringify({ [CONSOLE]: { role: "console" } })),
        requireServerlessMatch: false,
      }),
      credentials: Object.freeze(Object.assign(Object.create(null), { graffiticode: { actAsSecret: SECRET, internalKeys: [] } })),
      pseudonymize: createPseudonymizer({ secret: "p".repeat(16) }),
      audit: record => audits.push(record),
      now: () => NOW,
    };
    const authService = {
      createAccessToken: async ({ uid, additionalClaims }) => {
        minted.push({ uid, additionalClaims });
        return `access-token-for-${uid}`;
      },
    };
    app = createHttpApp(a => a.use("/internal", buildInternalRouter({ actAs, authService })));
  });

  const post = (b, identity = idt(CONSOLE)) => {
    const r = request(app).post("/internal/act-as");
    return (identity ? r.set("X-Caller-Identity", identity) : r).send(b);
  };

  it("issues a delegated 5-minute token to the console worker for its grant", async () => {
    const res = await post(body()).expect(200);
    expect(res.body.data).toEqual({ accessToken: "access-token-for-alice", expiresIn: 300 });
    expect(minted).toEqual([{ uid: "alice", additionalClaims: { act: { sub: CONSOLE, purpose: "generation", subject: "gen-1", installation: "graffiticode" } } }]);
    expect(audits).toEqual([expect.objectContaining({ event: "act-as", outcome: "allowed", caller: CONSOLE, installation: "graffiticode", purpose: "generation", grantVersion: 1 })]);
    expect(audits[0].uid).toMatch(/^[0-9a-f]{24}$/);
    expect(JSON.stringify(audits)).not.toContain("alice");
  });

  it("refuses the shared internal API key alone", async () => {
    await request(app).post("/internal/act-as").set("X-Internal-API-Key", "anything").send(body()).expect(401);
    expect(minted).toEqual([]);
    expect(audits).toEqual([expect.objectContaining({ outcome: "denied", reason: "caller-rejected" })]);
  });

  it("refuses other service identities and other audiences", async () => {
    await post(body(), idt(MCP)).expect(403);
    await post(body(), idt("auth-run@graffiticode.iam.gserviceaccount.com")).expect(403);
    await post(body(), idt(CONSOLE, "urn:graffiticode:policy")).expect(401);
    await post(body(), "not-a-token").expect(401);
    expect(minted).toEqual([]);
    expect(audits.map(a => a.reason)).toEqual(["caller-rejected", "caller-rejected", "caller-rejected", "caller-rejected"]);
  });

  it("refuses forged, mismatched, expired and wrong-purpose grants", async () => {
    const cases = [
      [body({ grant: signActAsGrant("x".repeat(32), { purpose: "generation", uid: "alice", subject: "gen-1", notAfter: NOW + 60_000 }) }), "grant-bad-signature"],
      [body({ uid: "bob" }), "grant-uid-mismatch"],
      [body({ subject: "gen-2" }), "grant-subject-mismatch"],
      [body({ grant: grantFor({ notAfter: NOW }) }), "grant-expired"],
      [body({ purpose: "effect" }), "grant-wrong-purpose"],
      [body({ grant: grantFor({ purpose: "effect" }) }), "grant-wrong-purpose"],
    ];
    for (const [b] of cases) await post(b).expect(403);
    expect(minted).toEqual([]);
    expect(audits.map(a => a.reason)).toEqual(cases.map(([, reason]) => reason));
  });

  it("checks the caller before the request body", async () => {
    await post({}, null).expect(401);
    await post({}).expect(400);
    expect(audits.map(a => a.reason)).toEqual(["caller-rejected", "bad-request"]);
  });

  it("answers 503 until configured", async () => {
    const unconfigured = createHttpApp(a => a.use("/internal", buildInternalRouter({ actAs: null, authService: {} })));
    await request(unconfigured).post("/internal/act-as").set("X-Caller-Identity", idt(CONSOLE)).send(body()).expect(503);
  });
});

// I5: with the registry, each caller's installation is its registry entry's,
// and each installation's grants are signed with its own secret.
describe("POST /internal/act-as with the installation registry (I5)", () => {
  const ARTCOMPILER = "console-run@artcompiler-app.iam.gserviceaccount.com";
  const B_SECRET = "b".repeat(32);
  const registry = parseInstallationRegistry({
    revision: 2,
    installations: [
      { id: "graffiticode", callers: { actAs: { [CONSOLE]: { role: "console" } } }, itemAuthority: { url: "https://console.example/a", audience: "https://console.example" }, actAsSecret: "act-as-grant-secret:1", internalKey: "auth-internal-api-key:2" },
      { id: "artcompiler", callers: { actAs: { [ARTCOMPILER]: { role: "console" } } }, itemAuthority: { url: "https://console.artcompiler.example/a", audience: "https://console.artcompiler.example" }, actAsSecret: "artcompiler-act-as:1", internalKey: "artcompiler-internal:1" },
    ],
  });
  const values = { "act-as-grant-secret:1": SECRET, "auth-internal-api-key:2": "gc-internal", "artcompiler-act-as:1": B_SECRET, "artcompiler-internal:1": "b-internal" };
  const credentials = loadInstallationCredentials(registry, ref => values[ref]);
  const v2 = (secret, installation, over = {}) => signActAsGrantV2(secret, { purpose: "generation", uid: "alice", subject: "gen-1", notAfter: NOW + 60_000, installation, ...over });
  let app;
  let audits;
  let minted;
  beforeEach(() => {
    audits = [];
    minted = [];
    const actAs = {
      identifyCaller: createCallerIdentity({ verifyIdToken, audience: AUDIENCE, callers: registryCallers(registry, "actAs"), requireServerlessMatch: false }),
      credentials,
      pseudonymize: createPseudonymizer({ secret: "p".repeat(16) }),
      audit: record => audits.push(record),
      now: () => NOW,
    };
    const authService = { createAccessToken: async ({ uid, additionalClaims }) => { minted.push({ uid, additionalClaims }); return `access-token-for-${uid}`; } };
    app = createHttpApp(a => a.use("/internal", buildInternalRouter({ actAs, authService })));
  });
  const post = (b, identity) => request(app).post("/internal/act-as").set("X-Caller-Identity", identity).send(b);

  it("issues each installation's caller a token naming its installation, for its own v2 grant", async () => {
    await post(body({ grant: v2(SECRET, "graffiticode") }), idt(CONSOLE)).expect(200);
    await post(body({ grant: v2(B_SECRET, "artcompiler") }), idt(ARTCOMPILER)).expect(200);
    expect(minted.map(m => m.additionalClaims.act.installation)).toEqual(["graffiticode", "artcompiler"]);
    expect(audits.map(a => [a.installation, a.grantVersion])).toEqual([["graffiticode", 2], ["artcompiler", 2]]);
  });

  it("accepts a v1 grant only from Graffiticode's caller, under Graffiticode's secret", async () => {
    await post(body(), idt(CONSOLE)).expect(200);
    await post(body({ grant: signActAsGrant(B_SECRET, { purpose: "generation", uid: "alice", subject: "gen-1", notAfter: NOW + 60_000 }) }), idt(ARTCOMPILER)).expect(403);
    expect(minted.map(m => m.additionalClaims.act.installation)).toEqual(["graffiticode"]);
    expect(audits.at(-1)).toEqual(expect.objectContaining({ outcome: "denied", reason: "grant-v1-not-accepted", installation: "artcompiler" }));
  });

  it("refuses a grant from one installation presented by the other's caller, or signed with the other's secret", async () => {
    // A's grant, presented by B's caller.
    await post(body({ grant: v2(SECRET, "graffiticode") }), idt(ARTCOMPILER)).expect(403);
    // B's caller, a grant naming B but signed with A's secret.
    await post(body({ grant: v2(SECRET, "artcompiler") }), idt(ARTCOMPILER)).expect(403);
    // A's caller, a grant naming B under B's secret.
    await post(body({ grant: v2(B_SECRET, "artcompiler") }), idt(CONSOLE)).expect(403);
    expect(minted).toEqual([]);
    expect(audits.map(a => a.reason)).toEqual(["grant-bad-signature", "grant-bad-signature", "grant-bad-signature"]);
  });

  it("refuses a caller the registry doesn't list, the old ACT_AS_CALLERS ones included", async () => {
    await post(body(), idt(MCP)).expect(403);
    expect(audits.map(a => a.reason)).toEqual(["caller-rejected"]);
  });
});

describe("act-as configuration", () => {
  it("is off unless every setting is present", () => {
    expect(buildActAsConfig({ ACT_AS_CALLERS: "{}" }, { OAuth2Client: class {} })).toBeNull();
  });

  it("rejects a short grant secret and non-service-account callers", () => {
    const env = { ACT_AS_CALLERS: JSON.stringify({ [CONSOLE]: { role: "console" } }), ACT_AS_GRANT_SECRET: "short", AUDIT_PSEUDONYM_SECRET: "p".repeat(16) };
    expect(() => buildActAsConfig(env, { OAuth2Client: class {} })).toThrow(/at least 32/);
    expect(() => parseActAsCallers(JSON.stringify({ "someone@example.com": {} }))).toThrow(/not a service account/);
  });

  it("without a registry, every ACT_AS_CALLERS caller is Graffiticode's", () => {
    expect(parseActAsCallers(JSON.stringify({ [CONSOLE]: { role: "console" } }))[CONSOLE]).toEqual({ role: "console", installation: "graffiticode" });
  });

  it("with the registry, it reads neither ACT_AS_CALLERS nor ACT_AS_GRANT_SECRET, and still needs the pseudonym secret", () => {
    const installations = { registry: parseInstallationRegistry({ revision: 1, installations: [{ id: "graffiticode", callers: { actAs: { [CONSOLE]: { role: "console" } } }, itemAuthority: { url: "https://c.example/a", audience: "https://c.example" }, actAsSecret: "s:1", internalKey: "k:1" }] }), credentials: {} };
    expect(buildActAsConfig({ AUDIT_PSEUDONYM_SECRET: "p".repeat(16) }, { OAuth2Client: class {}, installations })).toEqual(expect.objectContaining({ credentials: installations.credentials }));
    expect(buildActAsConfig({ ACT_AS_CALLERS: "not json", ACT_AS_GRANT_SECRET: "short", AUDIT_PSEUDONYM_SECRET: "p".repeat(16) }, { OAuth2Client: class {}, installations })).not.toBeNull();
    expect(buildActAsConfig({}, { OAuth2Client: class {}, installations })).toBeNull();
  });
});

describe("a delegated access token", () => {
  let authApp;
  beforeEach(async () => { authApp = await startAuthApp(); });
  afterEach(async () => { await authApp.cleanUp(); });

  it("verifies at /oauth/verify like any access token, as the user", async () => {
    const token = await authApp.authService.createAccessToken({
      uid: "alice",
      additionalClaims: { act: { sub: CONSOLE, purpose: "generation", subject: "gen-1" } },
    });
    const verified = await authApp.client.verifyToken(token);
    expect(verified.uid).toBe("alice");
  });

  // A service-job token expires at the earlier of 5 minutes and its grant.
  it("expires at the earlier of 5 minutes and expiresAt, never later", async () => {
    const exp = token => JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString()).exp;
    const now = Math.floor(Date.now() / 1000);
    const soon = await authApp.authService.createAccessToken({ uid: "alice", additionalClaims: {}, expiresAt: (now + 90) * 1000 });
    expect(exp(soon)).toBe(now + 90);
    const late = await authApp.authService.createAccessToken({ uid: "alice", additionalClaims: {}, expiresAt: (now + 3600) * 1000 });
    expect(exp(late) - now).toBeLessThanOrEqual(301);
    expect(exp(late) - now).toBeGreaterThanOrEqual(299);
    const plain = await authApp.authService.createAccessToken({ uid: "alice", additionalClaims: {} });
    expect(exp(plain) - now).toBeGreaterThanOrEqual(299);
    expect((await authApp.client.verifyToken(soon)).uid).toBe("alice");
  });
});
