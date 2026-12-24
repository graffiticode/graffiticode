// Preview grants (tokens.ts `preview`): issued to the gateway only, for the
// user whose own token Policy verified, naming exactly one task chain; never
// read as any other kind of token, and no other token read as one.
import request from "supertest";
import { generateKeyPair, exportJWK, decodeProtectedHeader } from "jose";
import { GRAFFITICODE, parseInstallationRegistry } from "@graffiticode/common/installations";
import {
  createPolicy,
  createPolicyApp,
  INSTALLATION_HEADER,
  PolicyDenied,
  createLocalSigner,
  createMemoryConnectionStore,
  createMemoryInvocationStore,
  createMemoryPublicationStore,
  createProtectedSwitch,
  createInstallations,
  issueToken,
  verifyToken,
} from "./index.js";

const GATEWAY = { role: "gateway" };
const SA = name => `${name}@example.iam.gserviceaccount.com`;
const entry = (id, n) => ({
  id,
  callers: { policy: { [SA(`${id}-console`)]: { role: "console" } } },
  itemAuthority: { url: `https://console.${id}.example/item-authority`, audience: `https://console.${id}.example` },
  actAsSecret: `${id}-act-as:${n}`,
  internalKey: `${id}-internal-key:${n}`,
});
const ALPHA = "alpha";
const REGISTRY = parseInstallationRegistry({ revision: 7, installations: [entry(GRAFFITICODE, 1), entry(ALPHA, 2)] });
const TASK = "task-a+task-b";

let signer;
let jwks;
let audits;
let policy;

beforeEach(async () => {
  const pair = await generateKeyPair("ES256", { extractable: true });
  signer = await createLocalSigner({ privateJwk: await exportJWK(pair.privateKey), kid: "k1" });
  jwks = { keys: [{ ...(await exportJWK(pair.publicKey)), kid: "k1", alg: "ES256", use: "sig" }] };
  audits = [];
  policy = createPolicy({
    signer,
    jwks,
    protectedSwitch: createProtectedSwitch({ readFlag: async () => ({ enabled: true }) }),
    connections: createMemoryConnectionStore([]),
    invocations: createMemoryInvocationStore(),
    publications: createMemoryPublicationStore(),
    audit: async record => { audits.push(record); },
    installations: createInstallations(REGISTRY),
  });
});

const reasonOf = async promise => {
  try {
    await promise;
  } catch (e) {
    expect(e).toBeInstanceOf(PolicyDenied);
    return e.reason;
  }
  throw new Error("expected a refusal");
};

describe("the preview grant", () => {
  it("names the verified user, exactly the chain and its language, for five minutes, as its own kind of token", async () => {
    const { previewGrant, expiresAt } = await policy.issuePreviewGrant({ caller: GATEWAY, uid: "u1", taskId: TASK, lang: "0180", installation: GRAFFITICODE });
    const { claims } = await verifyToken(jwks, "preview", previewGrant);
    expect(claims).toMatchObject({ sub: "u1", tsk: TASK, lang: "0180", aud: "urn:graffiticode:preview", iss: "urn:graffiticode:policy" });
    expect(claims.ins).toBeUndefined();
    expect(claims.exp - claims.iat).toBe(5 * 60);
    expect(new Date(expiresAt).getTime()).toBe(claims.exp * 1000);
    expect(decodeProtectedHeader(previewGrant).typ).toBe("gc-preview+jwt");
    // Audited by its id, never the grant.
    const issued = audits.find(a => a.event === "preview-grant");
    expect(issued).toMatchObject({ outcome: "allowed", uid: "u1", taskId: TASK, jti: claims.jti });
    expect(JSON.stringify(audits)).not.toContain(previewGrant);
  });

  it("carries another installation's id, never Graffiticode's", async () => {
    const { previewGrant } = await policy.issuePreviewGrant({ caller: GATEWAY, uid: "u1", taskId: TASK, lang: "0180", installation: ALPHA });
    expect((await verifyToken(jwks, "preview", previewGrant)).claims.ins).toBe(ALPHA);
  });

  it("is issued only to the gateway, for a user, a chain and a language", async () => {
    expect(await reasonOf(policy.issuePreviewGrant({ caller: { role: "compiler", lang: "0180" }, uid: "u1", taskId: TASK, lang: "0180", installation: GRAFFITICODE }))).toBe("caller-rejected");
    expect(await reasonOf(policy.issuePreviewGrant({ caller: { role: "console" }, uid: "u1", taskId: TASK, lang: "0180", installation: GRAFFITICODE }))).toBe("caller-rejected");
    expect(await reasonOf(policy.issuePreviewGrant({ caller: GATEWAY, uid: "", taskId: TASK, lang: "0180", installation: GRAFFITICODE }))).toBe("caller-rejected");
    for (const [taskId, lang] of [["", "0180"], [42, "0180"], ["x".repeat(4097), "0180"], [TASK, "L0180"], [TASK, "180"], [TASK, undefined]]) {
      expect(await reasonOf(policy.issuePreviewGrant({ caller: GATEWAY, uid: "u1", taskId, lang, installation: GRAFFITICODE }))).toBe("bad-request");
    }
  });

  it("is never read as another kind of token, and no other kind is read as one", async () => {
    const { previewGrant } = await policy.issuePreviewGrant({ caller: GATEWAY, uid: "u1", taskId: TASK, lang: "0180", installation: GRAFFITICODE });
    for (const other of ["render", "session", "invocation", "previewContext", "execution"]) {
      await expect(verifyToken(jwks, other, previewGrant)).rejects.toThrow();
    }
    const render = await issueToken(signer, "render", { sub: "u1", itm: "i", tsk: TASK, cmd: "c", fg: 1, stg: "s", occ: "o", cseq: 1 });
    const context = await issueToken(signer, "previewContext", { lang: "0180" });
    for (const token of [render, context]) await expect(verifyToken(jwks, "preview", token)).rejects.toThrow();
  });

  it("refuses an expired grant", async () => {
    const { previewGrant } = await policy.issuePreviewGrant({ caller: GATEWAY, uid: "u1", taskId: TASK, lang: "0180", installation: GRAFFITICODE });
    await expect(verifyToken(jwks, "preview", previewGrant, { currentDate: new Date(Date.now() + 5 * 60 * 1000 + 1000) })).rejects.toThrow(/exp/);
  });
});

describe("over HTTP", () => {
  // The caller's role from a test header; the user from the token auth verified.
  const users = { "user-token-1": "u1" };
  const appFor = () => createPolicyApp({
    policy,
    manager: null,
    identifyCaller: async req => (req.get("X-Test-Caller") === "compiler" ? { role: "compiler", lang: "0180", email: SA("l0180") } : { ...GATEWAY, email: SA("api") }),
    verifyUser: async token => {
      if (!users[token]) throw Object.assign(new Error("bad token"), { statusCode: 401 });
      return { uid: users[token] };
    },
    publicJwks: { keys: [] },
    audit: async () => {},
    installations: createInstallations(REGISTRY),
  });
  const ask = (app, { token = "user-token-1", body = { taskId: TASK, lang: "0180" } }: { token?: string | null, body?: object } = {}) => {
    const req = request(app).post("/v1/preview-grants").send(body);
    return token ? req.set("Authorization", `Bearer ${token}`) : req;
  };

  it("issues the gateway a grant for the user whose token it forwards, never kept", async () => {
    const res = await ask(appFor()).expect(200);
    expect(res.headers["cache-control"]).toBe("no-store");
    const { claims } = await verifyToken(jwks, "preview", res.body.data.previewGrant);
    expect(claims).toMatchObject({ sub: "u1", tsk: TASK, lang: "0180" });
  });

  it("takes the subject from the verified token, never the body", async () => {
    const res = await ask(appFor(), { body: { taskId: TASK, lang: "0180", uid: "u2", sub: "u2" } }).expect(200);
    expect((await verifyToken(jwks, "preview", res.body.data.previewGrant)).claims.sub).toBe("u1");
  });

  it("refuses without a user, or with a token auth doesn't verify", async () => {
    expect((await ask(appFor(), { token: null })).status).toBe(401);
    expect((await ask(appFor(), { token: "not-a-user" })).status).toBe(401);
  });

  it("gives /v1/preview-grants to the gateway only", async () => {
    const res = await ask(appFor()).set("X-Test-Caller", "compiler");
    expect(res.status).toBe(403);
  });

  it("names the attested installation, and refuses one the registry doesn't list", async () => {
    const alpha = await ask(appFor()).set(INSTALLATION_HEADER, ALPHA).expect(200);
    expect((await verifyToken(jwks, "preview", alpha.body.data.previewGrant)).claims.ins).toBe(ALPHA);
    const unknown = await ask(appFor()).set(INSTALLATION_HEADER, "gamma");
    expect(unknown.status).toBe(403);
    expect(unknown.body.error).toMatchObject({ reason: "installation-unknown" });
  });

  it("refuses a malformed request", async () => {
    const res = await ask(appFor(), { body: { taskId: TASK } });
    expect(res.status).toBe(403);
    expect(res.body.error).toMatchObject({ reason: "bad-request" });
  });
});
