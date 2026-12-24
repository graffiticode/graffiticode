// I3 (docs/installation-boundary-plan.md, I-2 and I-8): the api's inbound
// service identity, its attestation to Policy, act-as's installation, and
// strict identity. Graffiticode, alpha and beta each register a frontend.
import express from "express";
import request from "supertest";
import { GRAFFITICODE, parseInstallationRegistry } from "@graffiticode/common/installations";
import { buildPolicyRequest, PolicyRefused } from "@graffiticode/policy/client";
import { API_AUDIENCE, CALLER_HEADER, GATEWAY_REQUEST_ID_HEADER, INSTALLATION_HEADER, attestingFetch, buildInstallationIdentity, currentInstallation, loadApiRegistry } from "./installation.js";
import { currentRequestId, requestContextMiddleware, runInRequestContext } from "@graffiticode/common/request-context";
import { buildSweep } from "./commands/sweep.js";
import { buildHttpHandler } from "./routes/utils.js";
import { buildPolicyCommands } from "./commands/policy-commands.js";
import { buildAllocateInvocation } from "./invocations.js";
import { buildValidateToken } from "./auth.js";
import { buildCallerIdentity } from "./caller-identity.js";
import { createApp } from "./app.js";
import { buildReadArtifact } from "./read.js";
import { buildPublicationClient } from "./publications.js";
import publicationsRouter from "./routes/publications.js";
import { generateKeyPair, exportJWK } from "jose";
import {
  createPolicy, createPolicyApp, createLocalSigner, createMemoryConnectionStore, createMemoryInvocationStore,
  createMemoryPublicationStore, createProtectedSwitch, createInstallations,
} from "@graffiticode/policy";
import { REGISTRY_VERSION } from "@graffiticode/common/protected-registry";
import http from "node:http";
import { listenForTest } from "./testing/listen.js";

const SA = name => `${name}@example.iam.gserviceaccount.com`;
const entry = (id, frontend = SA(`${id}-frontend`)) => ({
  id,
  callers: { api: { [frontend]: { role: "frontend" } }, policy: { [SA(`${id}-console`)]: { role: "console" } } },
  itemAuthority: { url: `https://console.${id}.example/item-authority`, audience: `https://console.${id}.example` },
  actAsSecret: `${id}-act-as:1`,
  internalKey: `${id}-internal-key:1`,
});
const THREE = parseInstallationRegistry({ revision: 7, installations: [entry(GRAFFITICODE), entry("alpha"), entry("beta")] });
const ONLY_GC = parseInstallationRegistry({ revision: 1, installations: [entry(GRAFFITICODE)] });

// A fake Google verifier: a token is "email|audience|verified".
const verifyIdToken = async (token, audience) => {
  if (token === "unavailable") throw Object.assign(new Error("socket hang up"), { code: "ECONNRESET" });
  const [email, aud, verified] = String(token).split("|");
  if (!email || aud !== audience) throw new Error("Wrong recipient, payload audience != requiredAudience");
  // eslint-disable-next-line camelcase -- Google's claim name
  return { email, email_verified: verified === "true" };
};
const identity = (email, audience = API_AUDIENCE, verified = "true") => `${email}|${audience}|${verified}`;

const silent = () => {};

// A Policy that records each request's headers.
const fakePolicy = () => {
  const seen = [];
  const doFetch = async (url, init = {}) => {
    seen.push({ url: String(url), headers: { ...(init.headers ?? {}) }, body: init.body ? JSON.parse(init.body) : undefined });
    return new Response(JSON.stringify({ status: "success", data: { invocationId: "inv-1", invocationToken: "t", seq: 1, ownerUid: "u", commandId: "c:1" } }), { status: 200, headers: { "Content-Type": "application/json" } });
  };
  return { seen, doFetch };
};

// A small app: the identity middleware, a stand-in auth (user and act from
// headers), the act check, and routes that ask Policy or don't.
const appWith = ({ registry = THREE, env = {}, policy = fakePolicy() } = {}) => {
  const id = buildInstallationIdentity({ registry, env, verifyIdToken, log: silent });
  const allocate = buildAllocateInvocation({ policyUrl: "https://policy.example", idToken: async () => "id", fetch: policy.doFetch });
  const app = express();
  // First, as app.js mounts it: every response names its request.
  app.use(requestContextMiddleware);
  app.use(buildHttpHandler(id.middleware));
  app.use((req, _res, next) => {
    /** @type {any} */ (req).auth = { context: req.get("X-Test-Act") ? { uid: "u", act: JSON.parse(req.get("X-Test-Act")) } : { uid: "u" } };
    // A preview grant's request (preview-grant.js): no user, the grant's installation.
    if (req.get("X-Test-Grant-Installation")) {
      /** @type {any} */ (req).auth = { context: null };
      /** @type {any} */ (req).previewGrant = { sub: "u", tsk: "t", lang: "0000", jti: "j", installation: req.get("X-Test-Grant-Installation") };
    }
    next();
  });
  app.use(buildHttpHandler(id.actCheck));
  app.get("/task/:id", (req, res) => res.json({ installation: currentInstallation()?.installation }));
  app.post("/compile", buildHttpHandler(async (_req, res) => {
    try {
      await allocate({ authToken: "user", connectionId: null, taskId: "t", options: {}, idempotencyKey: "k" });
      res.json({ allocated: true });
    } catch (e) {
      res.status(403).json({ reason: e?.reason ?? String(e) });
    }
  }));
  return { app, policy, id };
};

describe("a preview grant's installation", () => {
  it("must be the request's attested installation, exactly as a user token's act-as is", async () => {
    const { app } = appWith();
    const as = (grant, caller) => {
      const req = request(app).get("/task/1").set("X-Test-Grant-Installation", grant);
      return caller ? req.set("X-Caller-Identity", identity(SA(`${caller}-frontend`))) : req;
    };
    expect((await as(GRAFFITICODE)).status).toBe(200);
    expect((await as(GRAFFITICODE, GRAFFITICODE)).status).toBe(200);
    expect((await as("alpha", "alpha")).body).toEqual({ installation: "alpha" });
    // Issued for another installation than the request's: refused.
    for (const [grant, caller] of [["alpha", null], ["alpha", GRAFFITICODE], [GRAFFITICODE, "alpha"], ["alpha", "beta"]]) {
      const res = await as(grant, caller);
      expect(res.status).toBe(401);
      expect(JSON.stringify(res.body)).toContain("issued for another installation");
    }
  });
});

describe("the inbound service identity", () => {
  it("reads a registered frontend's installation, and Graffiticode's", async () => {
    const { app } = appWith();
    expect((await request(app).get("/task/1").set("X-Caller-Identity", identity(SA("alpha-frontend")))).body).toEqual({ installation: "alpha" });
    expect((await request(app).get("/task/1").set("X-Caller-Identity", identity(SA("graffiticode-frontend")))).body).toEqual({ installation: GRAFFITICODE });
  });

  it("refuses, on every route, an identity that doesn't verify: never read as anonymous or Graffiticode", async () => {
    const { app, policy } = appWith();
    const bad = [
      identity(SA("alpha-frontend"), "urn:graffiticode:0176"), // the api's own outbound audience
      identity(SA("alpha-frontend"), "urn:graffiticode:policy"),
      identity(SA("stranger")), // not registered
      identity(SA("alpha-console")), // registered, but for Policy, not the api
      identity(SA("alpha-frontend"), API_AUDIENCE, "false"), // unverified email
      "garbage",
    ];
    for (const token of bad) {
      // A public read is refused too.
      expect((await request(app).get("/task/1").set("X-Caller-Identity", token)).status).toBe(401);
      expect((await request(app).post("/compile").set("X-Caller-Identity", token)).status).toBe(401);
    }
    expect(policy.seen).toEqual([]);
  });

  it("answers a verifier outage as temporary", async () => {
    const { app } = appWith();
    expect((await request(app).get("/task/1").set("X-Caller-Identity", "unavailable")).status).toBe(503);
  });

  it("keeps the outbound caller identity separate: it mints only for urn:graffiticode:0176, which the inbound verifier refuses", async () => {
    const audiences = [];
    const outbound = buildCallerIdentity({ idToken: async audience => { audiences.push(audience); return identity(SA("graffiticode-frontend"), audience); } });
    const headers = await outbound("0176");
    expect(audiences).toEqual(["urn:graffiticode:0176"]);
    const { app } = appWith();
    expect((await request(app).get("/task/1").set("X-Caller-Identity", headers["X-Caller-Identity"])).status).toBe(401);
  });
});

describe("attestation to Policy", () => {
  it("names the installation and the verified caller on the gateway's Policy calls (D-3: Graffiticode's too)", async () => {
    const { app, policy } = appWith();
    await request(app).post("/compile").set("X-Caller-Identity", identity(SA("alpha-frontend"))).expect(200);
    await request(app).post("/compile").set("X-Caller-Identity", identity(SA("graffiticode-frontend"))).expect(200);
    // Beside another installation there is no leniency: no identity is refused.
    expect((await request(app).post("/compile")).body).toEqual({ reason: "caller-rejected" });
    expect(policy.seen.map(r => [r.headers[INSTALLATION_HEADER], r.headers[CALLER_HEADER]])).toEqual([["alpha", SA("alpha-frontend")], [GRAFFITICODE, SA("graffiticode-frontend")]]);
  });

  it("names no caller, and nothing for Graffiticode, without a verified identity (leniency)", async () => {
    const { app, policy } = appWith({ registry: ONLY_GC, env: { INSTALLATION_IDENTITY_LENIENT: "1" } });
    await request(app).post("/compile").expect(200);
    // Graffiticode's calls carry exactly the headers they did, and the call's
    // own id.
    expect(Object.keys(policy.seen[0].headers).sort()).toEqual(["Authorization", "Content-Type", "X-Caller-Identity", GATEWAY_REQUEST_ID_HEADER, "X-Serverless-Authorization"]);
  });

  it("attests nothing outside a request: the sweep and recovery act on each record", async () => {
    const policy = fakePolicy();
    const commands = buildPolicyCommands({ policyUrl: "https://policy.example", idToken: async () => "id", fetch: attestingFetch(policy.doFetch) });
    await commands.due();
    expect(policy.seen[0].headers[INSTALLATION_HEADER]).toBeUndefined();
  });

  it("declares that this api knows installations, wherever it declares a worker's capabilities", async () => {
    const policy = fakePolicy();
    for (const scopes of [false, true]) {
      const commands = buildPolicyCommands({ policyUrl: "https://policy.example", idToken: async () => "id", fetch: policy.doFetch, scopes });
      await commands.allocate({ authToken: "u", connectionId: "conn-1", taskId: "t", inputDigest: "d", idempotencyKey: "k", lang: "0176", request: "{}", worker: "w" });
      await commands.lease({ commandId: "c:1", worker: "w", generation: 1 });
      await commands.admit({ commandId: "c:1", generation: 1, taskIds: ["t"], stages: [] });
      await commands.allocateRepair({ authToken: "u", commandId: "c:1", idempotencyKey: "k", worker: "w" });
      await commands.due();
    }
    const bodies = policy.seen.filter(r => r.body).map(r => [r.body.installations, r.body.serviceScopes]);
    // allocate, lease and repair: admission reads only scopes. D-3's
    // `serviceScopes` beside it, on the same calls.
    expect(bodies).toEqual([[1, 1], [1, 1], [undefined, undefined], [1, 1], [1, 1], [1, 1], [undefined, undefined], [1, 1]]);
    expect(policy.seen.filter(r => r.url.includes("commands-due")).every(r => r.url.endsWith("&installations=1&serviceScopes=1"))).toBe(true);
  });
});

// D-3 activation evidence: within a request, every gateway call to Policy
// carries the API request's own id (its X-Request-Id).
describe("the gateway request id", () => {
  const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
  const idsOf = seen => seen.map(r => Object.entries(r.headers).filter(([name]) => name.toLowerCase() === GATEWAY_REQUEST_ID_HEADER.toLowerCase()));

  it("forwards the API response's X-Request-Id on every Policy call of the request, the same for each", async () => {
    const { app, policy } = appWith({ registry: ONLY_GC, env: { INSTALLATION_IDENTITY_LENIENT: "1" } });
    const res = await request(app).post("/compile");
    const apiRequestId = res.headers["x-request-id"];
    expect(apiRequestId).toMatch(UUID_RE);
    expect(idsOf(policy.seen)).toEqual([[[GATEWAY_REQUEST_ID_HEADER, apiRequestId]]]);
  });

  it("gives every call of one request the same id, and another request another", async () => {
    const policy = fakePolicy();
    const commands = buildPolicyCommands({ policyUrl: "https://policy.example", idToken: async () => "id", fetch: attestingFetch(policy.doFetch) });
    const [one, two] = [{}, {}];
    await runInRequestContext(one, async () => { await commands.due(); await commands.lease({ commandId: "c:1", worker: "w", generation: 1 }); });
    await runInRequestContext(two, () => commands.due());
    const ids = policy.seen.map(r => r.headers[GATEWAY_REQUEST_ID_HEADER]);
    expect(ids[0]).toBe(runInRequestContext(one, () => currentRequestId()));
    expect(ids[1]).toBe(ids[0]);
    expect(ids[2]).toBe(runInRequestContext(two, () => currentRequestId()));
    expect(ids[2]).not.toBe(ids[0]);
  });

  it("replaces a value already in the headers, in any letter case, and never reads an incoming one", async () => {
    const policy = fakePolicy();
    const send = attestingFetch(policy.doFetch);
    const req = {};
    await runInRequestContext(req, () => send("https://policy.example/v1/commands", { method: "POST", headers: { "x-graffiticode-request-id": "caller", [GATEWAY_REQUEST_ID_HEADER]: "caller-2" } }));
    expect(idsOf(policy.seen)).toEqual([[[GATEWAY_REQUEST_ID_HEADER, runInRequestContext(req, () => currentRequestId())]]]);
    // An inbound header on the API request is never what's sent.
    const { app, policy: seen } = appWith({ registry: ONLY_GC, env: { INSTALLATION_IDENTITY_LENIENT: "1" } });
    const res = await request(app).post("/compile").set(GATEWAY_REQUEST_ID_HEADER, "from-the-caller").set("X-Request-Id", "also-the-caller");
    expect(seen.seen[0].headers[GATEWAY_REQUEST_ID_HEADER]).toBe(res.headers["x-request-id"]);
    expect(res.headers["x-request-id"]).toMatch(UUID_RE);
  });

  it("omits it outside a request context, removing any value supplied", async () => {
    const policy = fakePolicy();
    const send = attestingFetch(policy.doFetch);
    await send("https://policy.example/v1/commands-due", { method: "GET", headers: { "X-GRAFFITICODE-REQUEST-ID": "stale" } });
    const commands = buildPolicyCommands({ policyUrl: "https://policy.example", idToken: async () => "id", fetch: attestingFetch(policy.doFetch) });
    await commands.due();
    expect(idsOf(policy.seen)).toEqual([[], []]);
  });

  it("forwards an HTTP-triggered sweep's own request id on each of its calls", async () => {
    const policy = fakePolicy();
    policy.doFetch = (base => async (url, init) => {
      if (String(url).includes("commands-due")) {
        policy.seen.push({ url: String(url), headers: { ...(init.headers ?? {}) } });
        return new Response(JSON.stringify({ status: "success", data: { commands: [{ commandId: "c:1", generation: 1 }] } }), { status: 200, headers: { "Content-Type": "application/json" } });
      }
      return base(url, init);
    })(policy.doFetch);
    const commands = buildPolicyCommands({ policyUrl: "https://policy.example", idToken: async () => "id", fetch: attestingFetch((u, i) => policy.doFetch(u, i)) });
    const sweep = buildSweep({ policy: commands, run: async () => ({ status: "completed" }), worker: "w", log: () => {} });
    // Mounted as app.js mounts it: the request context first, then the route.
    const app = express();
    app.use(requestContextMiddleware);
    app.post("/internal/commands/sweep", async (_req, res) => { res.json({ data: await sweep() }); });
    const res = await request(app).post("/internal/commands/sweep").expect(200);
    expect(policy.seen.length).toBeGreaterThanOrEqual(2);
    expect(policy.seen.every(r => r.headers[GATEWAY_REQUEST_ID_HEADER] === res.headers["x-request-id"])).toBe(true);
  });

  it("sends nothing when strict identity refuses the request", async () => {
    const policy = fakePolicy();
    const req = buildPolicyRequest({ policyUrl: "https://policy.example", idToken: async () => "id", fetch: attestingFetch(policy.doFetch, { log: silent }) });
    const { id } = appWith({ registry: ONLY_GC, env: {} });
    await new Promise(resolve => id.middleware({ get: () => undefined }, {}, () => req("POST", "/v1/invocations", { body: {} }).then(resolve, resolve)));
    expect(policy.seen).toEqual([]);
  });
});

describe("strict identity (I-8)", () => {
  it("refuses every Policy call of a request with no identity before it is sent, and still serves a public read", async () => {
    const { app, policy } = appWith({ registry: ONLY_GC, env: {} });
    expect((await request(app).post("/compile")).body).toEqual({ reason: "caller-rejected" });
    expect(policy.seen).toEqual([]);
    expect((await request(app).get("/task/1")).status).toBe(200);
    // With an identity, the same call is made.
    expect((await request(app).post("/compile").set("X-Caller-Identity", identity(SA("graffiticode-frontend")))).body).toEqual({ allocated: true });
  });

  it("reads no identity as Graffiticode's only while lenient, and leniency only beside Graffiticode alone", async () => {
    const { app, policy } = appWith({ registry: ONLY_GC, env: { INSTALLATION_IDENTITY_LENIENT: "1" } });
    expect((await request(app).post("/compile")).body).toEqual({ allocated: true });
    expect(policy.seen[0].headers[INSTALLATION_HEADER]).toBeUndefined();
    expect(() => buildInstallationIdentity({ registry: THREE, env: { INSTALLATION_IDENTITY_LENIENT: "1" }, verifyIdToken })).toThrow(/refused while the registry lists more than graffiticode/);
    expect(() => buildInstallationIdentity({ registry: ONLY_GC, env: { INSTALLATION_IDENTITY_LENIENT: "yes" }, verifyIdToken })).toThrow(/must be 1 or unset/);
    expect(buildInstallationIdentity({ registry: THREE, env: {}, verifyIdToken }).lenient).toBe(false);
  });

  it("refuses a request a PolicyRefused carries, so every caller of Policy handles it as before", async () => {
    const policy = fakePolicy();
    const req = buildPolicyRequest({ policyUrl: "https://policy.example", idToken: async () => "id", fetch: attestingFetch(policy.doFetch, { log: silent }) });
    const { id } = appWith({ registry: ONLY_GC, env: {} });
    const e = await new Promise(resolve => id.middleware({ get: () => undefined }, {}, () => req("POST", "/v1/invocations", { body: {} }).then(resolve, resolve)));
    expect(e).toBeInstanceOf(PolicyRefused);
    expect(e.reason).toBe("caller-rejected");
  });
});

describe("the registry", () => {
  it("is required on Cloud Run, and Graffiticode alone, lenient, where no service runs", () => {
    expect(() => loadApiRegistry({ K_SERVICE: "api" })).toThrow(/INSTALLATION_REGISTRY is required/);
    const local = loadApiRegistry({});
    expect(buildInstallationIdentity({ registry: local, env: {}, verifyIdToken }).lenient).toBe(true);
    expect(loadApiRegistry({ INSTALLATION_REGISTRY: JSON.stringify({ revision: 1, installations: [entry(GRAFFITICODE)] }) }).revision).toBe(1);
    expect(() => loadApiRegistry({ INSTALLATION_REGISTRY: "{}" })).toThrow();
  });
});

describe("act-as's installation", () => {
  it("refuses a token issued for another installation than the request's", async () => {
    const { app } = appWith();
    const as = (frontend, act) => {
      const r = request(app).get("/task/1");
      if (frontend) r.set("X-Caller-Identity", identity(SA(frontend)));
      return act === undefined ? r : r.set("X-Test-Act", JSON.stringify(act));
    };
    // An act without an installation, issued before I5, is Graffiticode's.
    expect((await as("graffiticode-frontend", { sub: "s" })).status).toBe(200);
    expect((await as(null, { sub: "s" })).status).toBe(200);
    expect((await as("alpha-frontend", { sub: "s" })).status).toBe(401);
    expect((await as("alpha-frontend", { sub: "s", installation: "alpha" })).status).toBe(200);
    expect((await as("beta-frontend", { sub: "s", installation: "alpha" })).status).toBe(401);
    expect((await as("graffiticode-frontend", { sub: "s", installation: "alpha" })).status).toBe(401);
    expect((await as(null, { sub: "s", installation: "alpha" })).status).toBe(401);
    // No act at all: nothing to check.
    expect((await as("alpha-frontend")).status).toBe(200);
  });

  it("keeps the act claim auth's /oauth/verify returns", async () => {
    const validate = buildValidateToken({ client: { verifyToken: async t => (t === "delegated" ? { uid: "u", token: { uid: "u", act: { sub: "s", installation: "alpha" } } } : { uid: "u", token: { uid: "u" } }) } });
    expect(await validate("delegated")).toEqual({ uid: "u", act: { sub: "s", installation: "alpha" } });
    expect(await validate("plain")).toEqual({ uid: "u" });
  });
});

describe("the api app", () => {
  it("refuses to start with leniency beside a second installation", () => {
    const saved = process.env.INSTALLATION_IDENTITY_LENIENT;
    process.env.INSTALLATION_IDENTITY_LENIENT = "1";
    try {
      expect(() => createApp(/** @type {any} */ ({ authUrl: "http://127.0.0.1:1", installationRegistry: THREE, verifyIdToken }))).toThrow(/INSTALLATION_IDENTITY_LENIENT/);
    } finally {
      if (saved === undefined) delete process.env.INSTALLATION_IDENTITY_LENIENT;
      else process.env.INSTALLATION_IDENTITY_LENIENT = saved;
    }
  });

  it("reports its registry revision, and refuses an invalid identity before any route", async () => {
    const app = createApp(/** @type {any} */ ({ authUrl: "http://127.0.0.1:1", installationRegistry: THREE, verifyIdToken, validateToken: async () => ({ uid: "u" }) }));
    expect((await request(app).get("/installations")).body).toEqual({ revision: 7, lenient: false });
    expect((await request(app).get("/task/abc").set("X-Caller-Identity", identity(SA("alpha-frontend"), "urn:graffiticode:0176"))).status).toBe(401);
    expect((await request(app).get("/installations").set("X-Caller-Identity", "garbage")).status).toBe(401);
  });
});

// Review of #571: a read through a connection is Policy's to allow, for every
// language: one that doesn't sign used to be served before Policy was asked.
describe("connection artifact reads, against Policy", () => {
  let server;
  let readArtifact;
  let policyUrl;
  const STORED = { data: { secret: "graffiticode's" }, errors: [] };
  beforeAll(async () => {
    const pair = await generateKeyPair("ES256", { extractable: true });
    const signer = await createLocalSigner({ privateJwk: await exportJWK(pair.privateKey), kid: "k1" });
    const jwks = { keys: [{ ...(await exportJWK(pair.publicKey)), kid: "k1", alg: "ES256", use: "sig" }] };
    const installations = createInstallations(THREE);
    const policy = createPolicy({
      signer,
      jwks,
      protectedSwitch: createProtectedSwitch({ readFlag: async () => ({ enabled: true }) }),
      // Graffiticode's connection (untagged), owned by the same uid alpha's user has.
      connections: createMemoryConnectionStore([{ connectionId: "conn-g", ownerUid: "u", backend: "learnosity", status: "active" }]),
      invocations: createMemoryInvocationStore(),
      publications: createMemoryPublicationStore(),
      installations,
      audit: async () => {},
    });
    const app = createPolicyApp({
      policy,
      manager: null,
      identifyCaller: async () => ({ role: "gateway", email: SA("api") }),
      verifyUser: async () => ({ uid: "u" }),
      publicJwks: { keys: [] },
      audit: async () => {},
      installations,
    });
    server = http.createServer(app);
    policyUrl = await listenForTest(server);
    const artifactStorer = {
      getCurrent: async ({ uid, connectionId }) => (uid === "u" && connectionId === "conn-g"
        ? { status: "ok", artifact: { invocationId: "inv-g", content: STORED, registryVersion: REGISTRY_VERSION } }
        : { status: "missing" }),
    };
    readArtifact = buildReadArtifact({
      compile: async () => { throw new Error("nothing is compiled"); },
      artifactStorer,
      allocateInvocation: buildAllocateInvocation({ policyUrl, idToken: async () => "id" }),
    });
  });
  afterAll(() => server.close());

  // A read of L0000 (a language that doesn't sign) as `frontend`'s request.
  const readAs = frontend => new Promise((resolve, reject) => {
    const { id } = appWith();
    const req = { get: name => (name === "X-Caller-Identity" && frontend ? identity(SA(frontend)) : undefined) };
    id.middleware(req, {}, () => readArtifact({ tasks: [{ lang: "0000" }], id: "task-1", uid: "u", authToken: "user", connectionId: "conn-g" }).then(resolve, reject)).catch(reject);
  });

  it("refuses alpha's frontend Graffiticode's artifact, for the same uid", async () => {
    const read = await readAs("alpha-frontend");
    expect(read.data).toBeUndefined();
    expect(read.errors[0].code).toBe("connection-installation-mismatch");
  });

  it("refuses a strict request with no identity", async () => {
    const read = await readAs(null);
    expect(read.data).toBeUndefined();
    expect(read.errors[0].code).toBe("caller-rejected");
  });

  it("serves Graffiticode's own frontend", async () => {
    expect(await readAs("graffiticode-frontend")).toEqual(STORED);
  });
});

// Review of #571: publishing answered 409 (no usable result) before Policy was
// asked, and 403 only when there was one, so a caller Policy refuses could
// tell whether Graffiticode's artifact existed. Policy now decides first.
describe("publishing, against Policy", () => {
  let server;
  let policyUrl;
  let current;
  beforeAll(async () => {
    const pair = await generateKeyPair("ES256", { extractable: true });
    const signer = await createLocalSigner({ privateJwk: await exportJWK(pair.privateKey), kid: "k1" });
    const jwks = { keys: [{ ...(await exportJWK(pair.publicKey)), kid: "k1", alg: "ES256", use: "sig" }] };
    const installations = createInstallations(THREE);
    const policy = createPolicy({
      signer,
      jwks,
      protectedSwitch: createProtectedSwitch({ readFlag: async () => ({ enabled: true }) }),
      connections: createMemoryConnectionStore([{ connectionId: "conn-g", ownerUid: "u", backend: "learnosity", status: "active" }]),
      invocations: createMemoryInvocationStore(),
      publications: createMemoryPublicationStore(),
      installations,
      audit: async () => {},
    });
    const app = createPolicyApp({
      policy,
      manager: null,
      identifyCaller: async () => ({ role: "gateway", email: SA("api") }),
      verifyUser: async () => ({ uid: "u" }),
      publicJwks: { keys: [] },
      audit: async () => {},
      installations,
    });
    server = http.createServer(app);
    policyUrl = await listenForTest(server);
  });
  afterAll(() => server.close());

  // The api's publish route over that Policy, as `frontend`'s request.
  const apiApp = () => {
    const { id } = appWith();
    const app = express();
    app.use(express.json());
    app.use(buildHttpHandler(id.middleware));
    app.use((req, _res, next) => {
      /** @type {any} */ (req).auth = { context: { uid: "u" } };
      next();
    });
    const idToken = async () => "id";
    app.use("/publications", publicationsRouter({
      taskStorer: { get: async () => [{ lang: "0176" }] },
      artifactStorer: { getCurrent: async () => current },
      publications: buildPublicationClient({ policyUrl, idToken }),
      allocateInvocation: buildAllocateInvocation({ policyUrl, idToken }),
    }));
    return app;
  };
  const publishAs = (app, frontend) => {
    const r = request(app).post("/publications").set("Authorization", "Bearer user").send({ id: "task-1", connectionId: "conn-g" });
    return frontend ? r.set("X-Caller-Identity", identity(SA(frontend))) : r;
  };

  it("refuses an unauthorized caller identically, whether the artifact is missing, incompatible or usable", async () => {
    const app = apiApp();
    // A genuine invocation for the usable artifact, allocated as Graffiticode.
    const allocate = buildAllocateInvocation({ policyUrl, idToken: async () => "id" });
    const { invocationId } = await allocate({ authToken: "user", connectionId: "conn-g", taskId: "task-1", options: {}, idempotencyKey: "run-1" });
    const states = [
      { status: "missing" },
      { status: "incompatible" },
      { status: "ok", artifact: { invocationId, content: { data: {}, errors: [] }, registryVersion: REGISTRY_VERSION } },
    ];
    const answers = { alpha: [], strict: [], graffiticode: [] };
    for (const state of states) {
      current = state;
      const strip = res => ({ status: res.status, reason: res.body?.error?.reason ?? null, message: res.body?.error?.message ?? null });
      answers.alpha.push(strip(await publishAs(app, "alpha-frontend")));
      answers.strict.push(strip(await publishAs(app, null)));
      answers.graffiticode.push((await publishAs(app, "graffiticode-frontend")).status);
    }
    expect(answers.alpha).toEqual(Array(3).fill(answers.alpha[0]));
    expect(answers.alpha[0]).toMatchObject({ status: 403, reason: "connection-installation-mismatch" });
    expect(answers.strict).toEqual(Array(3).fill(answers.strict[0]));
    expect(answers.strict[0]).toMatchObject({ status: 403, reason: "caller-rejected" });
    // Graffiticode's own frontend: asked to run first, then published.
    expect(answers.graffiticode).toEqual([409, 409, 200]);
  });
});
