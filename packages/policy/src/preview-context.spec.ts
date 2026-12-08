// I3p (docs/installation-boundary-plan.md): a system preview's installation
// comes only from the gateway's preview context, carried by the language
// server; Policy refuses system preview signing for every installation but
// Graffiticode, and never takes the installation from the compiler or a body.
import request from "supertest";
import { generateKeyPair, exportJWK } from "jose";
import { GRAFFITICODE, parseInstallationRegistry } from "@graffiticode/common/installations";
import {
  createPolicy,
  createPolicyApp,
  INSTALLATION_HEADER,
  PREVIEW_CONTEXT_HEADER,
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
const L0176 = { role: "compiler", lang: "0176" };
const L0000 = { role: "compiler", lang: "0000" };
const SYSTEM = "0xgraffiticode";
const ALPHA = "alpha";
const BETA = "beta";
const SA = name => `${name}@example.iam.gserviceaccount.com`;
const entry = (id, n) => ({
  id,
  callers: { policy: { [SA(`${id}-console`)]: { role: "console" } } },
  itemAuthority: { url: `https://console.${id}.example/item-authority`, audience: `https://console.${id}.example` },
  actAsSecret: `${id}-act-as:${n}`,
  internalKey: `${id}-internal-key:${n}`,
});
const REGISTRY = parseInstallationRegistry({ revision: 7, installations: [entry(GRAFFITICODE, 1), entry(ALPHA, 2), entry(BETA, 3)] });
const WITHDRAWN = parseInstallationRegistry({ revision: 8, installations: [entry(GRAFFITICODE, 1), entry(BETA, 3)] });
const ONLY_GC = parseInstallationRegistry({ revision: 1, installations: [entry(GRAFFITICODE, 1)] });

let signer;
let jwks;
let deps;
const under = (registry, options = {}) => createPolicy({ ...deps, installations: createInstallations(registry, options) });

beforeEach(async () => {
  const pair = await generateKeyPair("ES256", { extractable: true });
  signer = await createLocalSigner({ privateJwk: await exportJWK(pair.privateKey), kid: "k1" });
  jwks = { keys: [{ ...(await exportJWK(pair.publicKey)), kid: "k1", alg: "ES256", use: "sig" }] };
  deps = {
    signer,
    jwks,
    protectedSwitch: createProtectedSwitch({ readFlag: async () => ({ enabled: true }) }),
    connections: createMemoryConnectionStore([{ connectionId: "conn-sys", ownerUid: SYSTEM, backend: "learnosity", status: "active" }]),
    invocations: createMemoryInvocationStore(),
    publications: createMemoryPublicationStore(),
    systemConnections: { learnosity: "conn-sys" },
    audit: async () => {},
  };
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

describe("the preview context", () => {
  it("is issued to the gateway, naming the attested installation, and Graffiticode by omission", async () => {
    const policy = under(REGISTRY);
    const alpha = await policy.issuePreviewContext({ caller: GATEWAY, lang: "0176", installation: ALPHA });
    expect((await verifyToken(jwks, "previewContext", alpha.previewContext)).claims).toMatchObject({ lang: "0176", ins: ALPHA });
    const gc = await policy.issuePreviewContext({ caller: GATEWAY, lang: "0176", installation: GRAFFITICODE });
    const { claims } = await verifyToken(jwks, "previewContext", gc.previewContext);
    expect(claims.ins).toBeUndefined();
    expect(claims.exp - claims.iat).toBe(60);
  });

  it("is issued only to the gateway, and only for a language with system-preview functions", async () => {
    const policy = under(REGISTRY);
    expect(await reasonOf(policy.issuePreviewContext({ caller: L0176, lang: "0176", installation: GRAFFITICODE }))).toBe("caller-rejected");
    expect(await reasonOf(policy.issuePreviewContext({ caller: GATEWAY, lang: "0000", installation: GRAFFITICODE }))).toBe("no-system-preview-functions");
    expect(await reasonOf(policy.issuePreviewContext({ caller: GATEWAY, lang: "x", installation: GRAFFITICODE }))).toBe("bad-request");
  });
});

describe("system preview sessions by installation", () => {
  const contextFor = async (policy, installation) => (await policy.issuePreviewContext({ caller: GATEWAY, lang: "0176", installation })).previewContext;

  it("signs Graffiticode's preview, and refuses one attested as another installation", async () => {
    const policy = under(REGISTRY);
    const gc = await policy.previewSession({ caller: L0176, lang: "0176", previewContext: await contextFor(policy, GRAFFITICODE) });
    expect(gc.allowed).toEqual(["init"]);
    expect((await verifyToken(jwks, "session", gc.sessionToken)).claims).toMatchObject({ sys: true, own: SYSTEM, conn: "conn-sys" });
    for (const other of [ALPHA, BETA]) {
      expect(await reasonOf(policy.previewSession({ caller: L0176, lang: "0176", previewContext: await contextFor(policy, other) }))).toBe("no-system-connection");
    }
  });

  it("refuses a context for an installation the registry no longer lists", async () => {
    const issued = await contextFor(under(REGISTRY), ALPHA);
    expect(await reasonOf(under(WITHDRAWN).previewSession({ caller: L0176, lang: "0176", previewContext: issued }))).toBe("installation-unknown");
  });

  it("refuses a context that doesn't verify, is another kind of token, or is for another language", async () => {
    const policy = under(REGISTRY);
    const other = await generateKeyPair("ES256", { extractable: true });
    const forger = await createLocalSigner({ privateJwk: await exportJWK(other.privateKey), kid: "k1" });
    const expired = await createLocalSigner({ privateJwk: await exportJWK((await generateKeyPair("ES256", { extractable: true })).privateKey), kid: "k1", now: () => Math.floor(Date.now() / 1000) - 3600 });
    const bad = [
      await issueToken(forger, "previewContext", { lang: "0176" }),
      await issueToken(expired, "previewContext", { lang: "0176" }),
      await issueToken(signer, "previewContext", { lang: "0000" }),
      await issueToken(signer, "render", { sub: "u", itm: "i", tsk: "t", cmd: "c", fg: 1, stg: "s0", occ: "o", cseq: 1 }),
      "not-a-token",
    ];
    for (const previewContext of bad) {
      expect(await reasonOf(policy.previewSession({ caller: L0176, lang: "0176", previewContext }))).toBe("bad-preview-context");
    }
  });

  it("reads no context as Graffiticode's only while lenient", async () => {
    expect((await under(ONLY_GC, { lenient: true }).previewSession({ caller: L0176, lang: "0176" })).allowed).toEqual(["init"]);
    // A Policy built without a registry (tests, local runs) is Graffiticode alone, lenient.
    expect((await createPolicy({ ...deps }).previewSession({ caller: L0176, lang: "0176" })).allowed).toEqual(["init"]);
    expect(await reasonOf(under(ONLY_GC).previewSession({ caller: L0176, lang: "0176" }))).toBe("preview-context-missing");
    expect(await reasonOf(under(REGISTRY).previewSession({ caller: L0176, lang: "0176" }))).toBe("preview-context-missing");
  });

  it("still refuses a compiler for another language, context or not", async () => {
    const policy = under(REGISTRY);
    expect(await reasonOf(policy.previewSession({ caller: L0000, lang: "0176", previewContext: await contextFor(policy, GRAFFITICODE) }))).toBe("caller-language-mismatch");
  });
});

describe("over HTTP", () => {
  // The caller's role from a test header: the gateway (the api) or L0176.
  const appUnder = (registry, options = {}) => createPolicyApp({
    policy: under(registry, options),
    manager: null,
    identifyCaller: async req => (req.get("X-Test-Caller") === "compiler" ? { ...L0176, email: SA("l0176") } : { ...GATEWAY, email: SA("api") }),
    verifyUser: async () => null,
    publicJwks: { keys: [] },
    audit: async () => {},
    installations: createInstallations(registry, options),
  });
  const contextAs = (app, installation?: string) => {
    const req = request(app).post("/v1/preview-contexts").send({ lang: "0176" });
    return installation === undefined ? req : req.set(INSTALLATION_HEADER, installation);
  };
  const preview = (app, { context, body = {} }: { context?: string, body?: Record<string, unknown> } = {}) => {
    const req = request(app).post("/v1/preview-session").set("X-Test-Caller", "compiler").send({ lang: "0176", ...body });
    return context === undefined ? req : req.set(PREVIEW_CONTEXT_HEADER, context);
  };

  it("carries the gateway's attestation from /v1/preview-contexts to /v1/preview-session", async () => {
    const app = appUnder(REGISTRY);
    const alpha = (await contextAs(app, ALPHA).expect(200)).body.data.previewContext;
    const gc = (await contextAs(app).expect(200)).body.data.previewContext;
    expect((await preview(app, { context: alpha })).body.error).toMatchObject({ reason: "no-system-connection" });
    expect((await preview(app, { context: gc }).expect(200)).body.data.allowed).toEqual(["init"]);
    // An installation the registry doesn't list is refused at issuance.
    expect((await contextAs(app, "gamma")).body.error).toMatchObject({ reason: "installation-unknown" });
  });

  it("ignores an installation or context in the body, and anything the compiler says", async () => {
    const app = appUnder(REGISTRY);
    const gc = (await contextAs(app).expect(200)).body.data.previewContext;
    const alpha = (await contextAs(app, ALPHA).expect(200)).body.data.previewContext;
    // In the body, a context counts for nothing: strict, it is missing.
    expect((await preview(app, { body: { previewContext: gc } })).body.error).toMatchObject({ reason: "preview-context-missing" });
    expect((await preview(app, { body: { installation: GRAFFITICODE, ins: GRAFFITICODE } })).body.error).toMatchObject({ reason: "preview-context-missing" });
    // The compiler's own attestation header is not the gateway's.
    expect((await preview(app).set(INSTALLATION_HEADER, GRAFFITICODE)).body.error).toMatchObject({ reason: "preview-context-missing" });
    // Beside a context, the body's or the header's installation changes nothing.
    expect((await preview(app, { context: alpha, body: { installation: GRAFFITICODE } }).set(INSTALLATION_HEADER, GRAFFITICODE)).body.error).toMatchObject({ reason: "no-system-connection" });
    expect((await preview(app, { context: gc, body: { installation: ALPHA } }).set(INSTALLATION_HEADER, ALPHA).expect(200)).body.data.allowed).toEqual(["init"]);
  });

  it("gives /v1/preview-contexts to the gateway only", async () => {
    const app = appUnder(REGISTRY);
    const res = await request(app).post("/v1/preview-contexts").set("X-Test-Caller", "compiler").send({ lang: "0176" });
    expect(res.status).toBe(403);
  });

  it("reads a preview with no context as Graffiticode's while lenient, as every pinned L0176 sends it", async () => {
    const app = appUnder(ONLY_GC, { lenient: true });
    expect((await preview(app).expect(200)).body.data.allowed).toEqual(["init"]);
  });
});
