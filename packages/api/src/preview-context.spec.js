// I3p: the api's half of the preview context. It asks Policy for one under
// the request's attestation, sends it to L0176 beside its gateway identity,
// and never lets another installation's compile go as the gateway without
// one. The last test runs the whole contract against a real Policy app.
import { generateKeyPair, exportJWK } from "jose";
import { GRAFFITICODE, parseInstallationRegistry } from "@graffiticode/common/installations";
import {
  createPolicy, createPolicyApp, createLocalSigner, createMemoryConnectionStore, createMemoryInvocationStore,
  createMemoryPublicationStore, createProtectedSwitch, createInstallations, verifyToken,
} from "@graffiticode/policy";
import { API_AUDIENCE, INSTALLATION_HEADER, buildInstallationIdentity } from "./installation.js";
import { PREVIEW_CONTEXT_HEADER, buildPreviewContexts } from "./preview-context.js";
import { buildCallerIdentity, CALLER_IDENTITY_HEADER } from "./caller-identity.js";
import http from "node:http";
import { listenForTest } from "./testing/listen.js";

const SA = name => `${name}@example.iam.gserviceaccount.com`;
const entry = (id, n) => ({
  id,
  callers: { api: { [SA(`${id}-frontend`)]: { role: "frontend" } }, policy: { [SA(`${id}-console`)]: { role: "console" } } },
  itemAuthority: { url: `https://console.${id}.example/item-authority`, audience: `https://console.${id}.example` },
  actAsSecret: `${id}-act-as:${n}`,
  internalKey: `${id}-internal-key:${n}`,
});
const REGISTRY = parseInstallationRegistry({ revision: 7, installations: [entry(GRAFFITICODE, 1), entry("alpha", 2), entry("beta", 3)] });
// eslint-disable-next-line camelcase -- Google's claim name
const verifyIdToken = async (token, audience) => ({ email: token, email_verified: audience === API_AUDIENCE });
const silent = () => {};

// Runs `fn` as a request from `frontend`'s installation (or with no identity).
const identity = buildInstallationIdentity({ registry: REGISTRY, env: {}, verifyIdToken, log: silent });
const within = (frontend, fn) => new Promise((resolve, reject) => {
  const req = { get: name => (name === "X-Caller-Identity" && frontend ? SA(frontend) : undefined) };
  identity.middleware(req, {}, () => Promise.resolve().then(fn).then(resolve, reject)).catch(reject);
});

// The same, under a lenient api (Graffiticode alone), with no identity.
const ONLY_GC = parseInstallationRegistry({ revision: 1, installations: [entry(GRAFFITICODE, 1)] });
const lenientIdentity = buildInstallationIdentity({ registry: ONLY_GC, env: { INSTALLATION_IDENTITY_LENIENT: "1" }, verifyIdToken, log: silent });
const withinLenient = fn => new Promise((resolve, reject) => {
  lenientIdentity.middleware({ get: () => undefined }, {}, () => Promise.resolve().then(fn).then(resolve, reject)).catch(reject);
});

const jwt = exp => `h.${Buffer.from(JSON.stringify({ exp })).toString("base64url")}.s`;
const fakePolicy = ({ fail = false } = {}) => {
  const seen = [];
  let n = 0;
  const doFetch = async (url, init = {}) => {
    seen.push({ url: String(url), headers: { ...(init.headers ?? {}) }, body: JSON.parse(init.body) });
    if (fail) return new Response("down", { status: 503 });
    n += 1;
    return new Response(JSON.stringify({ status: "success", data: { previewContext: `${jwt(Math.floor(Date.now() / 1000) + 60)}${n}` } }), { status: 200, headers: { "Content-Type": "application/json" } });
  };
  return { seen, doFetch };
};

describe("the api's preview contexts", () => {
  it("are asked of Policy under the request's attestation, for L0176 only", async () => {
    const policy = fakePolicy();
    const contexts = buildPreviewContexts({ policyUrl: "https://policy.example", idToken: async () => "id", fetch: policy.doFetch, log: silent });
    expect(await within("alpha-frontend", () => contexts("0176"))).toMatch(/^h\./);
    expect(await within("graffiticode-frontend", () => contexts("L0176"))).toMatch(/^h\./);
    expect(await within("alpha-frontend", () => contexts("0000"))).toBeNull();
    expect(policy.seen.map(r => [new URL(r.url).pathname, r.body, r.headers[INSTALLATION_HEADER]])).toEqual([
      ["/v1/preview-contexts", { lang: "0176" }, "alpha"],
      // D-3: a verified request names its installation, Graffiticode's too.
      ["/v1/preview-contexts", { lang: "0176" }, GRAFFITICODE],
    ]);
  });

  it("are reused per installation for half their life, and not at all outside a request", async () => {
    const policy = fakePolicy();
    let clock = Date.now();
    const contexts = buildPreviewContexts({ policyUrl: "https://policy.example", idToken: async () => "id", fetch: policy.doFetch, now: () => clock, log: silent });
    const a1 = await within("alpha-frontend", () => contexts("0176"));
    expect(await within("alpha-frontend", () => contexts("0176"))).toBe(a1);
    const b1 = await within("beta-frontend", () => contexts("0176"));
    expect(b1).not.toBe(a1);
    clock += 31 * 1000;
    expect(await within("alpha-frontend", () => contexts("0176"))).not.toBe(a1);
    expect(policy.seen).toHaveLength(3);
    expect(await contexts("0176")).toBeNull();
    expect(policy.seen).toHaveLength(3);
  });

  // Review of #572: the cache was read before identity was checked, so a
  // strict request with no identity reused the context Graffiticode's
  // authenticated request had primed, and was signed.
  it("are never given to a strict request with no identity, even once another request primed one", async () => {
    const policy = fakePolicy();
    const contexts = buildPreviewContexts({ policyUrl: "https://policy.example", idToken: async () => "id", fetch: policy.doFetch, log: silent });
    expect(await within("graffiticode-frontend", () => contexts("0176"))).toMatch(/^h\./);
    expect(await within(null, () => contexts("0176"))).toBeNull();
    expect(policy.seen).toHaveLength(1);
    // Nor do its compile's headers go as the gateway.
    const headers = await within(null, () => buildCallerIdentity({ idToken: async a => `id-for-${a}`, previewContext: contexts, log: silent })("0176"));
    expect(headers).toBeNull();
    // Lenient, no identity is Graffiticode's: it gets a context.
    expect(await withinLenient(() => contexts("0176"))).toMatch(/^h\./);
  });

  it("are none, not an error, when Policy doesn't answer", async () => {
    const contexts = buildPreviewContexts({ policyUrl: "https://policy.example", idToken: async () => "id", fetch: fakePolicy({ fail: true }).doFetch, log: silent });
    expect(await within("alpha-frontend", () => contexts("0176"))).toBeNull();
    expect(await buildPreviewContexts({ policyUrl: undefined })("0176")).toBeNull();
  });
});

describe("an L0176 compile's headers", () => {
  const idToken = async audience => `id-for-${audience}`;
  it("carry the preview context beside the gateway identity", async () => {
    const headers = await within("alpha-frontend", () => buildCallerIdentity({ idToken, previewContext: async () => "ctx" })("0176"));
    expect(headers).toEqual({ [CALLER_IDENTITY_HEADER]: "id-for-urn:graffiticode:0176", [PREVIEW_CONTEXT_HEADER]: "ctx" });
  });

  it("go as the gateway without a context only for Graffiticode: another installation's goes as a direct caller", async () => {
    const none = buildCallerIdentity({ idToken, previewContext: async () => null, log: silent });
    expect(await within("graffiticode-frontend", () => none("0176"))).toEqual({ [CALLER_IDENTITY_HEADER]: "id-for-urn:graffiticode:0176" });
    // Strict (this registry lists three), no identity: not as the gateway either.
    expect(await within(null, () => none("0176"))).toBeNull();
    // Lenient, no identity is Graffiticode's, and goes as before.
    expect(await withinLenient(() => none("0176"))).toEqual({ [CALLER_IDENTITY_HEADER]: "id-for-urn:graffiticode:0176" });
    expect(await within("alpha-frontend", () => none("0176"))).toBeNull();
    // Other languages, as before: nothing.
    expect(await within("alpha-frontend", () => none("0000"))).toBeNull();
  });
});

describe("the contract, end to end against Policy", () => {
  let server;
  let base;
  let policy;
  let jwks;
  beforeAll(async () => {
    const pair = await generateKeyPair("ES256", { extractable: true });
    const signer = await createLocalSigner({ privateJwk: await exportJWK(pair.privateKey), kid: "k1" });
    jwks = { keys: [{ ...(await exportJWK(pair.publicKey)), kid: "k1", alg: "ES256", use: "sig" }] };
    const installations = createInstallations(REGISTRY);
    policy = createPolicy({
      signer,
      jwks,
      protectedSwitch: createProtectedSwitch({ readFlag: async () => ({ enabled: true }) }),
      connections: createMemoryConnectionStore([{ connectionId: "conn-sys", ownerUid: "0xsystem", backend: "learnosity", status: "active" }]),
      invocations: createMemoryInvocationStore(),
      publications: createMemoryPublicationStore(),
      systemConnections: { learnosity: "conn-sys" },
      installations,
      audit: async () => {},
    });
    const app = createPolicyApp({
      policy,
      manager: null,
      // The api is Policy's gateway; L0176, its compiler for 0176.
      identifyCaller: async req => (req.get("X-Test-Caller") === "l0176" ? { role: "compiler", lang: "0176", email: SA("l0176") } : { role: "gateway", email: SA("api") }),
      verifyUser: async () => null,
      publicJwks: { keys: [] },
      audit: async () => {},
      installations,
    });
    server = http.createServer(app);
    base = await listenForTest(server);
  });
  afterAll(() => server.close());

  // L0176's request, as the kernel sends it: the context in its header.
  const l0176PreviewSession = context => fetch(`${base}/v1/preview-session`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Test-Caller": "l0176", ...(context ? { [PREVIEW_CONTEXT_HEADER]: context } : {}) },
    body: JSON.stringify({ lang: "0176" }),
  }).then(r => /** @type {Promise<any>} */ (r.json()));

  it("refuses a preview attested as another installation, and signs Graffiticode's", async () => {
    const contexts = buildPreviewContexts({ policyUrl: base, idToken: async () => "id", log: silent });
    const alpha = await within("alpha-frontend", () => contexts("0176"));
    const gc = await within("graffiticode-frontend", () => contexts("0176"));
    expect((await verifyToken(jwks, "previewContext", alpha)).claims.ins).toBe("alpha");
    expect((await l0176PreviewSession(alpha)).error).toMatchObject({ reason: "no-system-connection" });
    expect((await l0176PreviewSession(gc)).data.allowed).toEqual(["init"]);
    // Strict (this registry lists three): no context is refused.
    expect((await l0176PreviewSession(null)).error).toMatchObject({ reason: "preview-context-missing" });
    // A strict request with no identity, after Graffiticode's primed the
    // cache: no context, and no gateway identity, so L0176 opens no session.
    expect(await within(null, () => contexts("0176"))).toBeNull();
    expect(await within(null, () => buildCallerIdentity({ idToken: async a => `id-for-${a}`, previewContext: contexts, log: silent })("0176"))).toBeNull();
  });
});
