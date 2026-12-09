// D-3 (docs/service-scope-contract.md): the API's half of the service scope,
// inert until SERVICE_SCOPES=on. Only a verified caller's request carries a
// scope, to Policy's own route, with the caller attested; nothing runs until
// Policy echoes the binding asked for; an older Policy allocates nothing.
import http from "node:http";
import express from "express";
import request from "supertest";
import { generateKeyPair, exportJWK } from "jose";
import { GRAFFITICODE, parseInstallationRegistry } from "@graffiticode/common/installations";
import { parseServiceScope } from "@graffiticode/common/service-scope";
import {
  createPolicy, createPolicyApp, createConnectionManager, createCallerIdentity, createLocalSigner, createMemoryConnectionStore,
  createMemoryInvocationStore, createMemoryLeaseFence, createMemoryApprovals, createMemoryPublicationStore, createMemoryGrantStore,
  createMemoryCommandStore, createMemoryCommandBackend, createCommandRecords, createProtectedSwitch, createInstallations,
} from "@graffiticode/policy";
import { buildCommandRouter } from "../routes/command.js";
import { buildHttpHandler } from "../routes/utils.js";
import { API_AUDIENCE, GATEWAY_REQUEST_ID_HEADER, attestingFetch, buildInstallationIdentity } from "../installation.js";
import { requestContextMiddleware } from "@graffiticode/common/request-context";
import { buildPolicyCommands, PolicyRefused } from "./policy-commands.js";
import { parseServiceScopes, requestedScope, expectedEcho, checkEcho, ScopeEchoMismatch, storedScopeDigest } from "./service-scope.js";
import { listenForTest } from "../testing/listen.js";

const OWNER = "0xowner";
const SA = name => `${name}@example.iam.gserviceaccount.com`;
const RUNTIME = SA("graffiticode-service-runtime");
const PROXY = SA("graffiticode-rest-proxy");
const GATEWAY = SA("api-run");
const hex = c => c.repeat(64);
const WRITE = "learnosity.write-items";
const SCOPE = { serviceId: "item-bank-save", definitionVersion: hex("7"), serviceJobId: "job-42", actions: [WRITE], limits: { maxOperations: 3 } };
const DEADLINE = new Date(Date.now() + 3_600_000).toISOString();
const ECHO = (() => {
  const parsed = /** @type {any} */ (parseServiceScope(SCOPE, DEADLINE));
  return { scopeDigest: parsed.scopeDigest, deadline: parsed.deadline };
})();

const REGISTRY = parseInstallationRegistry({
  revision: 1,
  installations: [{
    id: GRAFFITICODE,
    callers: { api: { [RUNTIME]: { role: "frontend", serviceRuntime: true }, [PROXY]: { role: "frontend" } }, policy: {} },
    itemAuthority: { url: "https://console.example/item-authority", audience: "https://console.example" },
    actAsSecret: "gc-act-as:1",
    internalKey: "gc-internal-key:1",
  }],
});

// A fake Google verifier: a token is "email|audience".
const verifyIdToken = async (token, audience) => {
  const [email, aud] = String(token).split("|");
  if (!email || aud !== audience) throw new Error("bad token");
  // eslint-disable-next-line camelcase -- Google's claim name
  return { iss: "https://accounts.google.com", email, email_verified: true, aud };
};
const callerIdentity = email => `${email}|${API_AUDIENCE}`;

// The api's command route behind its identity middleware (lenient, as
// Graffiticode alone runs today), with a stand-in user from the bearer token.
const apiApp = ({ policy, env, runs, legacy = null }) => {
  const id = buildInstallationIdentity({ registry: REGISTRY, env: { INSTALLATION_IDENTITY_LENIENT: "1" }, verifyIdToken, log: () => {} });
  const app = express();
  app.use(requestContextMiddleware);
  app.use(express.json());
  app.use(buildHttpHandler(id.middleware));
  app.use((/** @type {any} */ req, _res, next) => {
    const token = req.get("authorization")?.replace(/^Bearer /, "");
    req.auth = token ? { context: { uid: token.replace(/^user:/, "") } } : { context: null };
    next();
  });
  const tasks = [{ lang: "0176", code: { root: "save" } }];
  const run = async args => { runs.push(args); return { commandId: args.commandId, status: "completed", result: { state: "available" } }; };
  app.use("/command", buildCommandRouter({ taskStorer: { get: async () => tasks, create: async () => "task-data" }, policy, run, worker: "w1", env: { COMMANDS_L0176: "on", REPAIR_L0176: "on", ...env }, legacy }));
  return app;
};

const BODY = { id: "task-save", connectionId: "conn-1", idempotencyKey: "job-1" };
const SCOPED = { ...BODY, serviceScope: SCOPE, deadline: DEADLINE };
const post = (app, body, caller = RUNTIME, path = "/command") => {
  const req = request(app).post(path).set("authorization", `Bearer user:${OWNER}`);
  return (caller ? req.set("X-Caller-Identity", callerIdentity(caller)) : req).send(body);
};
const reasonOf = res => [res.status, res.body.error?.reason];

describe("the flag and the claim", () => {
  it("parses SERVICE_SCOPES strictly, off by default", () => {
    expect(parseServiceScopes({})).toBe(false);
    expect(parseServiceScopes({ SERVICE_SCOPES: "off" })).toBe(false);
    expect(parseServiceScopes({ SERVICE_SCOPES: "on" })).toBe(true);
    expect(() => parseServiceScopes({ SERVICE_SCOPES: "true" })).toThrow(/SERVICE_SCOPES/);
    expect(() => buildCommandRouter({ taskStorer: {}, policy: {}, run: async () => ({}), env: { SERVICE_SCOPES: "1" } })).toThrow(/SERVICE_SCOPES/);
  });

  it("reads a scope or a deadline alone as a claim, never dropping it", () => {
    expect(requestedScope({})).toBeNull();
    expect(requestedScope({ deadline: DEADLINE })).toEqual({ serviceScope: undefined, deadline: DEADLINE });
    expect(requestedScope({ serviceScope: SCOPE })).toEqual({ serviceScope: SCOPE, deadline: undefined });
  });

  it("expects Policy's digest of the canonical claim and the normalized deadline, or the original's digest for a repair naming none", () => {
    const spelled = DEADLINE.replace("Z", "+00:00");
    expect(expectedEcho({ serviceScope: SCOPE, deadline: spelled })).toEqual(ECHO);
    expect(expectedEcho({ serviceScope: undefined, deadline: spelled }, "d".repeat(64))).toEqual({ scopeDigest: "d".repeat(64), deadline: DEADLINE });
    expect(expectedEcho({ serviceScope: undefined, deadline: DEADLINE })).toBeNull();
    expect(expectedEcho({ serviceScope: { ...SCOPE, actions: [] }, deadline: DEADLINE })).toBeNull();
    expect(() => checkEcho(ECHO, null)).toThrow(ScopeEchoMismatch);
    expect(() => checkEcho({}, ECHO)).toThrow(ScopeEchoMismatch);
    expect(() => checkEcho({ ...ECHO }, ECHO)).not.toThrow();
  });
});

describe("POST /command with a scope", () => {
  let calls;
  let runs;
  let policy;
  beforeEach(() => {
    calls = [];
    runs = [];
    policy = {
      allocate: async args => { calls.push(args); return { protocol: "command", commandId: "c:1", generation: 1, owned: true, status: "pending", leaseExpiresAt: Date.now() + 60_000, ...(args.service ? ECHO : {}) }; },
    };
  });

  it("is refused while SERVICE_SCOPES is off, before anything is allocated", async () => {
    const app = apiApp({ policy, env: {}, runs });
    expect(reasonOf(await post(app, SCOPED))).toEqual([403, "service-scopes-disabled"]);
    expect(reasonOf(await post(app, { ...BODY, deadline: DEADLINE }))).toEqual([403, "service-scopes-disabled"]);
    expect(calls).toEqual([]);
    // Without one, a request is what it was.
    expect((await post(app, BODY)).status).toBe(200);
    expect(calls[0].service).toBeUndefined();
  });

  it("is refused without a verified service identity, leniency included", async () => {
    const app = apiApp({ policy, env: { SERVICE_SCOPES: "on" }, runs });
    expect(reasonOf(await post(app, SCOPED, null))).toEqual([403, "service-scope-unverified"]);
    expect(calls).toEqual([]);
    expect(runs).toEqual([]);
  });

  it("allocates on the scoped route and runs once Policy echoes the binding", async () => {
    const app = apiApp({ policy, env: { SERVICE_SCOPES: "on" }, runs });
    const res = await post(app, SCOPED);
    expect(res.status).toBe(200);
    expect(calls[0].service).toEqual({ serviceScope: SCOPE, deadline: DEADLINE });
    expect(runs).toEqual([{ commandId: "c:1", generation: 1 }]);
  });

  it("runs nothing when the echo is missing or different", async () => {
    const app = apiApp({ policy, env: { SERVICE_SCOPES: "on" }, runs });
    const answers = [{}, { scopeDigest: ECHO.scopeDigest }, { ...ECHO, deadline: new Date(Date.now() + 60_000).toISOString() }, { ...ECHO, scopeDigest: hex("a") }];
    for (const echo of answers) {
      policy.allocate = async () => ({ protocol: "command", commandId: "c:1", generation: 1, owned: true, status: "pending", leaseExpiresAt: Date.now() + 60_000, ...echo });
      expect(reasonOf(await post(app, SCOPED))).toEqual([503, "policy-unavailable"]);
    }
    expect(runs).toEqual([]);
  });

  it("never serves a key a legacy compile holds to a scoped request", async () => {
    const legacyCalls = [];
    policy.allocate = async () => ({ protocol: "legacy", invocationId: "inv-1", seq: 1 });
    const app = apiApp({ policy, env: { SERVICE_SCOPES: "on" }, runs, legacy: async args => { legacyCalls.push(args); return { data: {} }; } });
    expect(reasonOf(await post(app, SCOPED))).toEqual([409, "idempotency-key-reused"]);
    expect(legacyCalls).toEqual([]);
  });

  it("answers Policy's scope refusals at their own status, with their detail", async () => {
    const app = apiApp({ policy, env: { SERVICE_SCOPES: "on" }, runs });
    /** @type {Array<{ refusal: any, status: number }>} */
    const cases = [
      { refusal: new PolicyRefused("service-scope-invalid", { field: "deadline" }), status: 400 },
      { refusal: new PolicyRefused("service-scope-unverified"), status: 403 },
      { refusal: new PolicyRefused("service-scopes-disabled"), status: 403 },
      { refusal: new PolicyRefused("admission-deadline-passed"), status: 409 },
    ];
    for (const { refusal, status } of cases) {
      policy.allocate = async () => { throw refusal; };
      const res = await post(app, SCOPED);
      expect(reasonOf(res)).toEqual([status, refusal.reason]);
      if (refusal.detail) expect(res.body.error.detail).toEqual(refusal.detail);
    }
    expect(runs).toEqual([]);
  });
});

describe("POST /command/:id/repair with a scope", () => {
  let runs;
  let repairs;
  let policy;
  beforeEach(() => {
    runs = [];
    repairs = [];
    policy = {
      get: async () => ({ commandId: "c:1", connectionId: "conn-1", status: "partial", ...ECHO }),
      read: async () => ({ admission: { stages: { s1: { lang: "0176", intents: [{ id: "save" }] } } } }),
      allocateRepair: async args => { repairs.push(args); return { commandId: "c:r", generation: 1, owned: true, status: "pending", leaseExpiresAt: Date.now() + 60_000, scopeDigest: ECHO.scopeDigest, deadline: DEADLINE }; },
    };
  });
  const repair = (app, body, caller = RUNTIME) => post(app, { idempotencyKey: "repair-1", ...body }, caller, "/command/c%3A1/repair");

  it("is refused while off, or unverified, before the command is read", async () => {
    policy.get = async () => { throw new Error("read"); };
    expect(reasonOf(await repair(apiApp({ policy, env: {}, runs }), { deadline: DEADLINE }))).toEqual([403, "service-scopes-disabled"]);
    expect(reasonOf(await repair(apiApp({ policy, env: { SERVICE_SCOPES: "on" }, runs }), { deadline: DEADLINE }, null))).toEqual([403, "service-scope-unverified"]);
    expect(repairs).toEqual([]);
  });

  it("binds its own deadline, inheriting the original's scope digest in the echo", async () => {
    const app = apiApp({ policy, env: { SERVICE_SCOPES: "on" }, runs });
    expect((await repair(app, { deadline: DEADLINE })).status).toBe(200);
    expect(repairs[0].service).toEqual({ serviceScope: undefined, deadline: DEADLINE });
    expect(runs).toEqual([{ commandId: "c:r", generation: 1 }]);
  });

  it("adds a scope to no repair: refused before allocation unless the original confirms a stored scope", async () => {
    const app = apiApp({ policy, env: { SERVICE_SCOPES: "on" }, runs });
    // An unscoped original (or an older Policy's read, which has no scope to
    // confirm), and a read whose digest isn't one.
    for (const original of [{}, { scopeDigest: null }, { scopeDigest: "abc" }, { scopeDigest: hex("A") }]) {
      policy.get = async () => ({ commandId: "c:1", connectionId: "conn-1", status: "partial", ...original });
      for (const body of [{ deadline: DEADLINE }, { serviceScope: SCOPE, deadline: DEADLINE }]) {
        const res = await repair(app, body);
        expect(reasonOf(res)).toEqual([400, "service-scope-invalid"]);
        expect(res.body.error.detail).toEqual({ field: "service-scope" });
      }
    }
    expect(repairs).toEqual([]);
    expect(runs).toEqual([]);
    // An unscoped repair of it is what it was.
    expect((await repair(app, {})).status).toBe(200);
    expect(repairs).toHaveLength(1);
    expect(repairs[0].service).toBeUndefined();
  });

  it("reads only a well-formed stored digest", () => {
    expect(storedScopeDigest({ scopeDigest: ECHO.scopeDigest })).toBe(ECHO.scopeDigest);
    expect(storedScopeDigest({})).toBeNull();
    expect(storedScopeDigest(null)).toBeNull();
    expect(storedScopeDigest({ scopeDigest: 7 })).toBeNull();
  });

  it("runs nothing when the echo differs", async () => {
    policy.allocateRepair = async () => ({ commandId: "c:r", generation: 1, owned: true, status: "pending", leaseExpiresAt: Date.now() + 60_000 });
    expect(reasonOf(await repair(apiApp({ policy, env: { SERVICE_SCOPES: "on" }, runs }), { deadline: DEADLINE }))).toEqual([503, "policy-unavailable"]);
    expect(runs).toEqual([]);
  });
});

// The api's real client and identity middleware against a real Policy.
describe("against Policy", () => {
  const servers = [];
  const listen = handler => {
    const server = http.createServer(handler);
    servers.push(server);
    return listenForTest(server);
  };
  afterEach(async () => {
    await Promise.all(servers.splice(0).map(s => new Promise(resolve => { s.closeAllConnections?.(); s.close(() => resolve()); })));
  });
  const b64 = v => Buffer.from(typeof v === "string" ? v : JSON.stringify(v)).toString("base64url");
  const idToken = async audience => (audience.startsWith("urn:") ? `${GATEWAY}|${audience}` : `${b64("{}")}.${b64({ email: GATEWAY })}.`);
  const client = (url, trace = () => {}) => buildPolicyCommands({ policyUrl: url, idToken, fetch: attestingFetch((u, init) => fetch(u, init), { trace }) });

  const policyServer = async ({ serviceScopes }) => {
    const pair = await generateKeyPair("ES256", { extractable: true });
    const signer = await createLocalSigner({ privateJwk: await exportJWK(pair.privateKey), kid: "k1" });
    const jwks = { keys: [{ ...(await exportJWK(pair.publicKey)), kid: "k1", alg: "ES256", use: "sig" }] };
    const leases = new Map();
    const invocations = createMemoryInvocationStore({ leases });
    const commandStore = createMemoryCommandStore({ invocationStore: invocations });
    const connections = createMemoryConnectionStore([{ connectionId: "conn-1", ownerUid: OWNER, backend: "learnosity", status: "active" }]);
    const policy = createPolicy({
      signer,
      jwks,
      connections,
      invocations,
      commands: commandStore,
      commandRecords: createCommandRecords({ backend: createMemoryCommandBackend({ commandStore }) }),
      publications: createMemoryPublicationStore(),
      audit: async () => {},
      protectedSwitch: createProtectedSwitch({ readFlag: async () => ({ enabled: true }) }),
      approvals: createMemoryApprovals(new Map()),
      fence: createMemoryLeaseFence({ leases }),
      installations: createInstallations(REGISTRY),
      serviceScopes,
    });
    // Every request Policy receives, as it arrives, and Policy's own id for it.
    const received = [];
    const policyApp = createPolicyApp({
      policy,
      verifyUser: async token => { if (!token.startsWith("user:")) throw new Error("bad user token"); return { uid: token.slice(5) }; },
      publicJwks: jwks,
      audit: async () => {},
      manager: createConnectionManager({ connections, grants: createMemoryGrantStore(), audit: async () => {}, brokerAdmin: {} }),
      identifyCaller: createCallerIdentity({ verifyIdToken, audience: "urn:graffiticode:policy", callers: { [GATEWAY]: { role: "gateway" } } }),
      log: () => {},
    });
    const url = await listen((req, res) => {
      const entry = { method: req.method, url: req.url, gatewayRequestId: req.headers[GATEWAY_REQUEST_ID_HEADER.toLowerCase()], policyRequestId: null };
      received.push(entry);
      res.on("finish", () => { entry.policyRequestId = res.getHeader("X-Request-Id") ?? null; });
      policyApp(req, res);
    });
    return { url, commandStore, received };
  };

  it("binds a verified service runtime's scope, attested by the api, and echoes it", async () => {
    const { url, commandStore } = await policyServer({ serviceScopes: true });
    const runs = [];
    const app = apiApp({ policy: client(url), env: { SERVICE_SCOPES: "on" }, runs });
    const res = await post(app, SCOPED);
    expect(res.status).toBe(200);
    expect(runs).toHaveLength(1);
    const [record] = [...commandStore.commands.values()];
    expect(record).toMatchObject({ issuer: RUNTIME, serviceScopes: 1, deadline: DEADLINE, binding: { scopeDigest: ECHO.scopeDigest } });
    // A REST proxy's identity verifies, but issues no scope.
    expect(reasonOf(await post(app, { ...SCOPED, idempotencyKey: "job-2" }, PROXY))).toEqual([403, "service-scope-unverified"]);
  });

  // D-3 activation evidence: each Policy call an API request makes carries
  // its own fresh id, which the API's log links to the API request's id.
  // Policy keeps its own request id, and nothing else changes.
  describe("the gateway request id, end to end", () => {
    const traced = () => {
      const lines = [];
      return { lines, trace: line => lines.push(JSON.parse(line)) };
    };
    // The Policy requests one API request made, with the API's log lines.
    const correlate = (res, lines, received) => {
      const apiRequestId = res.headers["x-request-id"];
      const mine = lines.filter(l => l.requestId === apiRequestId);
      return { apiRequestId, mine, calls: mine.map(l => received.find(r => r.gatewayRequestId === l.policyRequestId)) };
    };
    const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

    it("links a scoped allocation, bound or refused, to its Policy call, ignoring a caller's value", async () => {
      for (const serviceScopes of [true, false]) {
        const { url, commandStore, received } = await policyServer({ serviceScopes });
        const { lines, trace } = traced();
        const runs = [];
        const app = apiApp({ policy: client(url, trace), env: { SERVICE_SCOPES: "on" }, runs });
        const res = await post(app, SCOPED).set(GATEWAY_REQUEST_ID_HEADER, "from-the-caller");
        // Behavior unchanged: bound and run with Policy on; refused, nothing allocated, with it off.
        if (serviceScopes) {
          expect(res.status).toBe(200);
          expect([...commandStore.commands.values()]).toHaveLength(1);
        } else {
          expect(reasonOf(res)).toEqual([403, "service-scopes-disabled"]);
          expect(commandStore.commands.size).toBe(0);
        }
        const { apiRequestId, mine, calls } = correlate(res, lines, received);
        expect(apiRequestId).toMatch(UUID_RE);
        expect(mine.map(l => [l.method, l.route])).toEqual([["POST", "/v1/commands/scoped"]]);
        expect(calls).toHaveLength(1);
        expect(calls[0]).toMatchObject({ method: "POST", url: "/v1/commands/scoped" });
        expect(calls[0].gatewayRequestId).toMatch(UUID_RE);
        expect(calls[0].gatewayRequestId).not.toBe("from-the-caller");
        // Policy's own request id is its own.
        expect(calls[0].policyRequestId).toMatch(UUID_RE);
        expect(new Set([apiRequestId, calls[0].gatewayRequestId, calls[0].policyRequestId]).size).toBe(3);
      }
    });

    it("links each of a repair's Policy calls, its allocation included, to the repair request, each with its own id", async () => {
      const { url, received } = await policyServer({ serviceScopes: true });
      const { lines, trace } = traced();
      const runs = [];
      // The real client throughout, except the admission read: the stand-in
      // run admits nothing, and the route repairs only an admitted language.
      const real = client(url, trace);
      const policy = { ...real, read: async args => (args.what === "state" ? { admission: { stages: { s1: { lang: "0176", intents: [{ id: "save" }] } } } } : real.read(args)) };
      const app = apiApp({ policy, env: { SERVICE_SCOPES: "on" }, runs });
      const allocated = await post(app, SCOPED);
      expect(allocated.status).toBe(200);
      const commandId = allocated.body.data.commandId;
      const before = received.length;
      const res = await post(app, { idempotencyKey: "repair-1", deadline: DEADLINE }, RUNTIME, `/command/${encodeURIComponent(commandId)}/repair`)
        .set(GATEWAY_REQUEST_ID_HEADER, "from-the-caller");
      // Policy's own answer, unchanged: the original is still pending.
      expect(reasonOf(res)).toEqual([409, "command-pending"]);
      const { mine, calls } = correlate(res, lines, received);
      // Every Policy request this repair made, and only those, is linked to
      // it: the original's read and the repair's allocation at Policy.
      expect(calls.map(c => c.method + " " + c.url.replace(encodeURIComponent(commandId), ":id"))).toEqual(["GET /v1/commands/:id", "POST /v1/commands/:id/repairs"]);
      expect(mine.map(l => l.route)).toEqual(["/v1/commands/:id", "/v1/commands/:id/repairs"]);
      expect(calls).toEqual(received.slice(before));
      expect(mine.every(l => l.method && l.route && !l.route.includes(commandId) && !l.route.includes(encodeURIComponent(commandId)))).toBe(true);
      const ids = calls.map(c => c.gatewayRequestId);
      expect(ids.every(id => UUID_RE.test(id) && id !== "from-the-caller")).toBe(true);
      expect(new Set(ids).size).toBe(ids.length);
      expect(calls.every(c => c.policyRequestId && c.policyRequestId !== c.gatewayRequestId)).toBe(true);
    });
  });

  it("is refused by a Policy with SERVICE_SCOPES off", async () => {
    const { url, commandStore } = await policyServer({ serviceScopes: false });
    const runs = [];
    expect(reasonOf(await post(apiApp({ policy: client(url), env: { SERVICE_SCOPES: "on" }, runs }), SCOPED))).toEqual([403, "service-scopes-disabled"]);
    expect(commandStore.commands.size).toBe(0);
    expect(runs).toEqual([]);
  });

  it("asks an older Policy for no scoped repair: its repair route would ignore the scope", async () => {
    const seen = [];
    // An older Policy: its read of the original has no scope to confirm; its
    // repair route would allocate, scope fields ignored.
    const url = await listen((req, res) => {
      seen.push(`${req.method} ${req.url}`);
      const data = req.url.endsWith("/records/state")
        ? { admission: { stages: { s1: { lang: "0176", intents: [{ id: "save" }] } } } }
        : req.method === "GET"
          ? { commandId: "c:1", connectionId: "conn-1", status: "partial" }
          : { commandId: "c:r", generation: 1, owned: false, status: "completed", leaseExpiresAt: 0 };
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ status: "success", data, error: null }));
    });
    const runs = [];
    const app = apiApp({ policy: client(url), env: { SERVICE_SCOPES: "on" }, runs });
    for (const body of [{ deadline: DEADLINE }, { serviceScope: SCOPE, deadline: DEADLINE }]) {
      const res = await post(app, { idempotencyKey: "repair-1", ...body }, RUNTIME, "/command/c%3A1/repair");
      expect(reasonOf(res)).toEqual([400, "service-scope-invalid"]);
    }
    expect(seen.filter(line => line.startsWith("POST"))).toEqual([]);
    expect(runs).toEqual([]);
    // An unscoped repair still reaches its route.
    expect((await post(app, { idempotencyKey: "repair-2" }, RUNTIME, "/command/c%3A1/repair")).status).toBe(200);
    expect(seen.filter(line => line.startsWith("POST"))).toEqual(["POST /v1/commands/c%3A1/repairs"]);
  });

  it("allocates nothing on an older Policy, which has no scoped route", async () => {
    const seen = [];
    const url = await listen((req, res) => { seen.push(req.url); res.writeHead(404, { "Content-Type": "text/html" }); res.end("Cannot POST"); });
    const runs = [];
    expect(reasonOf(await post(apiApp({ policy: client(url), env: { SERVICE_SCOPES: "on" }, runs }), SCOPED))).toEqual([403, "service-scopes-disabled"]);
    expect(seen).toEqual(["/v1/commands/scoped"]);
    expect(runs).toEqual([]);
    // An unscoped allocation's 404 is what it was: a failure, not a refusal.
    await expect(client(url).allocate({ authToken: "user:x", connectionId: "conn-1", taskId: "t", inputDigest: hex("9"), idempotencyKey: "k", lang: "0176", request: "{}", worker: "w" })).rejects.not.toBeInstanceOf(PolicyRefused);
  });
});
