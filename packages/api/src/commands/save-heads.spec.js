// M1/W6 (docs/m1-w6-service-worker-design.md §6, §9): the API's save-head
// routes, inert until SAVE_HEADS=on here and on Policy. The api's real router,
// identity middleware and Policy client against a real Policy app: resolve,
// submit and caller-initiated retry; adoption both ways; conflicting
// bindings; retry races; and refusals that allocate nothing.
import http from "node:http";
import express from "express";
import request from "supertest";
import { generateKeyPair, exportJWK } from "jose";
import { GRAFFITICODE, parseInstallationRegistry } from "@graffiticode/common/installations";
import {
  createPolicy, createPolicyApp, createConnectionManager, createCallerIdentity, createLocalSigner, createMemoryConnectionStore,
  createMemoryInvocationStore, createMemoryLeaseFence, createMemoryApprovals, createMemoryPublicationStore, createMemoryGrantStore,
  createMemoryCommandStore, createMemoryCommandBackend, createCommandRecords, createProtectedSwitch, createInstallations, createMemorySaveHeadStore,
} from "@graffiticode/policy";
import { buildCommandRouter } from "../routes/command.js";
import { buildHttpHandler } from "../routes/utils.js";
import { API_AUDIENCE, attestingFetch, buildInstallationIdentity } from "../installation.js";
import { requestContextMiddleware } from "@graffiticode/common/request-context";
import { PreflightRefused } from "../admission.js";
import { buildPolicyCommands } from "./policy-commands.js";
import { mayAllocate, parseFromAttempt, parseSaveHeads, publicRef, resolvedAnswer } from "./save-heads.js";
import { listenForTest } from "../testing/listen.js";

const OWNER = "0xowner";
const OTHER = "0xother";
const SA = name => `${name}@example.iam.gserviceaccount.com`;
const RUNTIME = SA("graffiticode-service-runtime");
const GATEWAY = SA("api-run");
const hex = c => c.repeat(64);
const IDENTITY = hex("a");
const KEY1 = `save:${IDENTITY}`;
const SCOPE = { serviceId: "item-bank-save", definitionVersion: hex("7"), serviceJobId: "job-42", actions: ["learnosity.write-items"], limits: { maxOperations: 1 } };
const DEADLINE = new Date(Date.now() + 3_600_000).toISOString();

const REGISTRY = parseInstallationRegistry({
  revision: 1,
  installations: [{
    id: GRAFFITICODE,
    callers: { api: { [RUNTIME]: { role: "frontend", serviceRuntime: true } }, policy: {} },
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
const client = url => buildPolicyCommands({ policyUrl: url, idToken, fetch: attestingFetch((u, init) => fetch(u, init)) });

// A real Policy, its save heads on or off; every request it receives.
const policyServer = async ({ saveHeads = true, serviceScopes = true } = {}) => {
  const pair = await generateKeyPair("ES256", { extractable: true });
  const signer = await createLocalSigner({ privateJwk: await exportJWK(pair.privateKey), kid: "k1" });
  const jwks = { keys: [{ ...(await exportJWK(pair.publicKey)), kid: "k1", alg: "ES256", use: "sig" }] };
  const leases = new Map();
  const invocations = createMemoryInvocationStore({ leases });
  const commandStore = createMemoryCommandStore({ invocationStore: invocations });
  const backend = createMemoryCommandBackend({ commandStore });
  const connections = createMemoryConnectionStore([
    { connectionId: "conn-1", ownerUid: OWNER, backend: "learnosity", status: "active" },
    { connectionId: "conn-2", ownerUid: OWNER, backend: "learnosity", status: "active" },
    { connectionId: "conn-o", ownerUid: OTHER, backend: "learnosity", status: "active" },
  ]);
  const policy = createPolicy({
    signer,
    jwks,
    connections,
    invocations,
    commands: commandStore,
    commandRecords: createCommandRecords({ backend }),
    publications: createMemoryPublicationStore(),
    audit: async () => {},
    protectedSwitch: createProtectedSwitch({ readFlag: async () => ({ enabled: true }) }),
    approvals: createMemoryApprovals(new Map()),
    fence: createMemoryLeaseFence({ leases }),
    installations: createInstallations(REGISTRY),
    serviceScopes,
    saveHeads: createMemorySaveHeadStore({ invocationStore: invocations, commandStore, backend }),
    saveHeadsEnabled: saveHeads,
  });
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
  const url = await listen((req, res) => { received.push(`${req.method} ${req.url}`); policyApp(req, res); });
  const commands = () => [...commandStore.commands.values()];
  const byKey = key => commands().filter(c => c.idempotencyKey === key);
  // A command's run ending cleanly failed: nothing applied.
  const fail = commandId => commandStore.commands.set(commandId, { ...commandStore.commands.get(commandId), status: "failed" });
  const setStatus = (commandId, status) => commandStore.commands.set(commandId, { ...commandStore.commands.get(commandId), status });
  return { url, policy, received, commands, byKey, fail, setStatus, posts: () => received.filter(r => r.startsWith("POST")) };
};

// The api's command router behind its identity middleware, a stand-in user
// from the bearer token, and a stand-in run.
const apiApp = ({ policy, env = {}, runs = [], eligible = null, declarations = undefined, tasks = { "task-save": [{ lang: "0176" }], "task-other": [{ lang: "0176" }] } }) => {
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
  const run = async args => { runs.push(args); return { commandId: args.commandId, status: "completed", result: { state: "available" } }; };
  app.use("/command", buildCommandRouter({
    taskStorer: { get: async ({ id: taskId }) => tasks[taskId] ?? [], create: async () => "task-data" },
    policy,
    run,
    worker: "w1",
    env: { COMMANDS_L0176: "on", SAVE_HEADS: "on", SERVICE_SCOPES: "on", ...env },
    ...(eligible ? { eligible } : {}),
    ...(declarations ? { declarations } : {}),
  }));
  return app;
};

const BODY = { id: "task-save", connectionId: "conn-1" };
const SCOPED = { ...BODY, serviceScope: SCOPE, deadline: DEADLINE };
const as = (req, { user = OWNER, caller = null } = {}) => {
  const out = req.set("authorization", `Bearer user:${user}`);
  return caller ? out.set("X-Caller-Identity", `${caller}|${API_AUDIENCE}`) : out;
};
const resolve = (app, opts, identity = IDENTITY) => as(request(app).get(`/command/save-heads/${identity}`), opts);
const submit = (app, /** @type {Record<string, any>} */ body = BODY, opts = {}, identity = IDENTITY) => as(request(app).post(`/command/save-heads/${identity}/attempts`), opts).send(body);
const retry = (app, /** @type {Record<string, any>} */ body, opts = {}, identity = IDENTITY) => as(request(app).post(`/command/save-heads/${identity}/retries`), opts).send(body);
const job = { caller: RUNTIME };
const reasonOf = res => [res.status, res.body.error?.reason];

describe("the flag and the helpers", () => {
  it("parses SAVE_HEADS strictly, off by default, and stops startup on a bad value", () => {
    expect(parseSaveHeads({})).toBe(false);
    expect(parseSaveHeads({ SAVE_HEADS: "off" })).toBe(false);
    expect(parseSaveHeads({ SAVE_HEADS: "on" })).toBe(true);
    expect(() => parseSaveHeads({ SAVE_HEADS: "1" })).toThrow(/SAVE_HEADS/);
    expect(() => buildCommandRouter({ taskStorer: {}, policy: {}, run: async () => ({}), env: { SAVE_HEADS: "true" } })).toThrow(/SAVE_HEADS/);
  });

  it("reads a retry's attempt number and allowlists a reference", () => {
    expect([1, 9999, 0, 10000, 1.5, "1", null].map(parseFromAttempt)).toEqual([1, 9999, null, null, null, null, null]);
    expect(publicRef({ protocol: "command", commandId: "c:1", binding: {}, uid: OWNER })).toEqual({ protocol: "command", commandId: "c:1", statusUrl: "/command/c%3A1" });
    expect(publicRef({ protocol: "legacy", invocationId: "i1", seq: 3 })).toEqual({ protocol: "legacy", invocationId: "i1" });
    expect(resolvedAnswer({ found: true, attempt: 2, source: "head", ref: { protocol: "other" } })).toEqual({ found: false });
    expect(mayAllocate({ op: "submit", resolved: { found: true, attempt: 1 } })).toBe(false);
    expect(mayAllocate({ op: "retry", resolved: { found: true, attempt: 1 }, fromAttempt: 1 })).toBe(true);
    expect(mayAllocate({ op: "retry", resolved: { found: true, attempt: 2 }, fromAttempt: 1 })).toBe(false);
  });
});

describe("inert: refused before anything is allocated", () => {
  it("refuses every route while the api's SAVE_HEADS is off, before Policy is asked", async () => {
    const p = await policyServer();
    const app = apiApp({ policy: client(p.url), env: { SAVE_HEADS: "off" } });
    expect(reasonOf(await resolve(app))).toEqual([403, "save-heads-disabled"]);
    expect(reasonOf(await submit(app))).toEqual([403, "save-heads-disabled"]);
    expect(reasonOf(await retry(app, { ...BODY, fromAttempt: 1 }))).toEqual([403, "save-heads-disabled"]);
    expect(p.received).toEqual([]);
  });

  it("is refused by a Policy with SAVE_HEADS off, allocating nothing", async () => {
    const p = await policyServer({ saveHeads: false });
    const runs = [];
    const app = apiApp({ policy: client(p.url), runs });
    expect(reasonOf(await resolve(app))).toEqual([403, "save-heads-disabled"]);
    expect(reasonOf(await submit(app))).toEqual([403, "save-heads-disabled"]);
    expect(p.commands()).toEqual([]);
    expect(runs).toEqual([]);
  });

  it("allocates nothing on an older Policy, which has no save-head routes", async () => {
    const seen = [];
    const url = await listen((req, res) => { seen.push(`${req.method} ${req.url}`); res.writeHead(404, { "Content-Type": "text/html" }); res.end("Cannot GET"); });
    const runs = [];
    const app = apiApp({ policy: client(url), runs });
    expect(reasonOf(await resolve(app))).toEqual([403, "save-heads-disabled"]);
    expect(reasonOf(await submit(app))).toEqual([403, "save-heads-disabled"]);
    expect(seen).toEqual([`GET /v1/save-heads/${IDENTITY}`, `GET /v1/save-heads/${IDENTITY}`]);
    expect(runs).toEqual([]);
  });

  it("refuses a malformed request before Policy is asked", async () => {
    const p = await policyServer();
    const app = apiApp({ policy: client(p.url) });
    const cases = [
      [await resolve(app, {}, "not-an-identity"), 400],
      [await resolve(app, {}, IDENTITY.toUpperCase()), 400],
      [await submit(app, { ...BODY, idempotencyKey: KEY1 }), 400],
      [await as(request(app).post(`/command/save-heads/${IDENTITY}/attempts`)).set("Idempotency-Key", KEY1).send(BODY), 400],
      [await submit(app, { id: "task-save" }), 400],
      [await submit(app, { connectionId: "conn-1" }), 400],
      [await retry(app, BODY), 400],
      [await retry(app, { ...BODY, fromAttempt: 0 }), 400],
      [await retry(app, { ...BODY, fromAttempt: "1" }), 400],
      [await request(app).post(`/command/save-heads/${IDENTITY}/attempts`).send(BODY), 401],
    ];
    expect(cases.map(([res]) => res.status)).toEqual(cases.map(([, status]) => status));
    expect(p.received).toEqual([]);
  });

  it("refuses a scope while SERVICE_SCOPES is off, or without a verified service identity", async () => {
    const p = await policyServer();
    expect(reasonOf(await submit(apiApp({ policy: client(p.url), env: { SERVICE_SCOPES: "off" } }), SCOPED, job))).toEqual([403, "service-scopes-disabled"]);
    expect(reasonOf(await submit(apiApp({ policy: client(p.url) }), SCOPED))).toEqual([403, "service-scope-unverified"]);
    expect(reasonOf(await retry(apiApp({ policy: client(p.url) }), { ...SCOPED, fromAttempt: 1 }))).toEqual([403, "service-scope-unverified"]);
    expect(p.received).toEqual([]);
  });

  it("refuses new work the capability preflight refuses, after only a read", async () => {
    const p = await policyServer();
    const refusing = apiApp({ policy: client(p.url), eligible: async () => { throw new PreflightRefused("refused", { reason: "compiler-not-allowed", category: "permission", status: 403 }); } });
    expect(reasonOf(await submit(refusing))).toEqual([403, "compiler-not-allowed"]);
    const undeclared = apiApp({ policy: client(p.url), eligible: async () => "0176", declarations: /** @type {any} */ ({}) });
    expect(reasonOf(await submit(undeclared))).toEqual([400, "event-not-understood"]);
    const noWrite = apiApp({ policy: client(p.url), eligible: async () => null });
    expect(reasonOf(await submit(noWrite))).toEqual([409, "no-effects"]);
    expect(p.posts()).toEqual([]);
    expect(p.commands()).toEqual([]);
  });
});

describe("submit and resolve", () => {
  it("creates attempt 1 under the console's key, runs it once, and resolves it", async () => {
    const p = await policyServer();
    const runs = [];
    const app = apiApp({ policy: client(p.url), runs });
    expect((await resolve(app)).body.data).toEqual({ found: false });
    const res = await submit(app);
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ attempt: 1, headOutcome: "new", adoptable: false, outcome: "completed" });
    const [command] = p.byKey(KEY1);
    expect(res.body.data.commandId).toBe(command.commandId);
    expect(runs.map(r => r.commandId)).toEqual([command.commandId]);
    expect((await resolve(app)).body.data).toEqual({
      found: true, attempt: 1, source: "head", ref: { protocol: "command", commandId: command.commandId, statusUrl: `/command/${encodeURIComponent(command.commandId)}` },
    });
    // The same request again is its own attempt, reused, and allocates nothing.
    const again = await submit(app);
    expect(again.body.data).toMatchObject({ commandId: command.commandId, attempt: 1, headOutcome: "reused", adoptable: false });
    expect(p.commands()).toHaveLength(1);
  });

  it("serves an existing attempt whatever the preflight says now", async () => {
    const p = await policyServer();
    await submit(apiApp({ policy: client(p.url) }));
    const refusing = apiApp({ policy: client(p.url), eligible: async () => { throw new PreflightRefused("refused", { reason: "compiler-not-allowed", category: "permission", status: 403 }); } });
    expect((await submit(refusing)).body.data).toMatchObject({ attempt: 1, headOutcome: "reused" });
  });

  it("refuses a conflicting binding of the same identity, allocating nothing", async () => {
    const p = await policyServer();
    const runs = [];
    const app = apiApp({ policy: client(p.url), runs });
    await submit(app);
    for (const body of [{ ...BODY, id: "task-other" }, { ...BODY, connectionId: "conn-2" }, { ...BODY, options: { other: 1 } }]) {
      expect(reasonOf(await submit(app, body))).toEqual([409, "idempotency-key-reused"]);
    }
    expect(p.commands()).toHaveLength(1);
    expect(runs).toHaveLength(1);
  });

  it("keeps two users' heads apart", async () => {
    const p = await policyServer();
    const app = apiApp({ policy: client(p.url) });
    await submit(app);
    expect((await resolve(app, { user: OTHER })).body.data).toEqual({ found: false });
    const theirs = await submit(app, { ...BODY, connectionId: "conn-o" }, { user: OTHER });
    expect(theirs.body.data).toMatchObject({ attempt: 1, headOutcome: "new" });
    expect(p.byKey(KEY1)).toHaveLength(2);
    // Another user's connection is refused by Policy, allocating nothing.
    expect((await submit(app, { ...BODY, connectionId: "conn-o" }, {}, hex("b"))).status).toBe(403);
    expect(p.commands()).toHaveLength(2);
  });
});

describe("adoption (D-5)", () => {
  it("a job's save adopts the console's, found under attempt 1's key, and never runs it", async () => {
    const p = await policyServer();
    const runs = [];
    const app = apiApp({ policy: client(p.url), runs });
    // The console's save, before the head: POST /command with its key.
    const console = await as(request(app).post("/command")).send({ ...BODY, idempotencyKey: KEY1 });
    expect(console.status).toBe(200);
    expect((await resolve(app)).body.data).toMatchObject({ found: true, attempt: 1, source: "key" });
    const res = await submit(app, SCOPED, job);
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ commandId: console.body.data.commandId, attempt: 1, headOutcome: "adoptable", adoptable: true });
    expect(runs).toHaveLength(1);
    expect(p.commands()).toHaveLength(1);
  });

  it("the console's save adopts a job's", async () => {
    const p = await policyServer();
    const runs = [];
    const app = apiApp({ policy: client(p.url), runs });
    const jobs = await submit(app, SCOPED, job);
    expect(jobs.body.data).toMatchObject({ attempt: 1, headOutcome: "new" });
    const res = await submit(app);
    expect(res.body.data).toMatchObject({ commandId: jobs.body.data.commandId, headOutcome: "adoptable", adoptable: true });
    expect(runs).toHaveLength(1);
    // A second job (another scope) adopts it too.
    const second = await submit(app, { ...SCOPED, serviceScope: { ...SCOPE, serviceJobId: "job-43" } }, job);
    expect(second.body.data).toMatchObject({ commandId: jobs.body.data.commandId, headOutcome: "adoptable" });
    expect(p.commands()).toHaveLength(1);
  });

  it("answers a legacy attempt with its reference, never running it or manufacturing a command", async () => {
    const p = await policyServer();
    const runs = [];
    const app = apiApp({ policy: client(p.url), runs });
    const inv = await p.policy.allocateInvocation({ caller: { role: "gateway" }, user: { uid: OWNER }, connectionId: "conn-1", taskId: "task-save", inputDigest: (await import("../invocations.js")).inputDigest({}), idempotencyKey: KEY1 });
    const res = await submit(app, SCOPED, job);
    expect(res.body.data).toMatchObject({ protocol: "legacy", invocationId: inv.invocationId, attempt: 1 });
    expect(Object.keys(res.body.data).sort()).toEqual(["adoptable", "attempt", "headOutcome", "invocationId", "protocol"]);
    expect(runs).toEqual([]);
    expect(p.commands()).toEqual([]);
    // The head never advances past it.
    expect(reasonOf(await retry(app, { ...BODY, fromAttempt: 1 }))[0]).toBe(409);
    expect(p.commands()).toEqual([]);
  });
});

describe("caller-initiated retry", () => {
  it("claims n + 1 after a failed n, runs it, and moves the head", async () => {
    const p = await policyServer();
    const runs = [];
    const app = apiApp({ policy: client(p.url), runs });
    const first = await submit(app, SCOPED, job);
    p.fail(first.body.data.commandId);
    const res = await retry(app, { ...SCOPED, fromAttempt: 1 }, job);
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ attempt: 2, headOutcome: "new", adoptable: false });
    const [second] = p.byKey(`${KEY1}:2`);
    expect(res.body.data.commandId).toBe(second.commandId);
    expect(runs.map(r => r.commandId)).toEqual([first.body.data.commandId, second.commandId]);
    expect((await resolve(app)).body.data).toMatchObject({ attempt: 2, ref: { commandId: second.commandId } });
    // The console's Retry from the same failure adopts it.
    expect((await retry(app, { ...BODY, fromAttempt: 1 })).body.data).toMatchObject({ commandId: second.commandId, attempt: 2, headOutcome: "adoptable" });
    expect(p.byKey(`${KEY1}:2`)).toHaveLength(1);
  });

  it("refuses a claim from an attempt that isn't cleanly failed, allocating nothing", async () => {
    const p = await policyServer();
    const app = apiApp({ policy: client(p.url) });
    const first = await submit(app);
    for (const status of ["completed", "partial", "uncertain"]) {
      p.setStatus(first.body.data.commandId, status);
      const res = await retry(app, { ...BODY, fromAttempt: 1 });
      expect(reasonOf(res)).toEqual([409, "attempt-not-retryable"]);
      expect(res.body.error.detail).toEqual({ status });
      expect(res.body.error.details).toEqual({ status });
    }
    expect(p.commands()).toHaveLength(1);
  });

  it("lets exactly one of racing claims allocate n + 1; the others adopt or reuse it", async () => {
    const p = await policyServer();
    const runs = [];
    const app = apiApp({ policy: client(p.url), runs });
    const first = await submit(app);
    p.fail(first.body.data.commandId);
    const bodies = [
      [{ ...BODY, fromAttempt: 1 }, {}],
      [{ ...SCOPED, fromAttempt: 1 }, job],
      [{ ...SCOPED, serviceScope: { ...SCOPE, serviceJobId: "job-43" }, fromAttempt: 1 }, job],
      [{ ...BODY, fromAttempt: 1 }, {}],
    ];
    const answers = await Promise.all(bodies.map(([body, opts]) => retry(app, body, opts)));
    expect(answers.map(r => r.status)).toEqual([200, 200, 200, 200]);
    const [second] = p.byKey(`${KEY1}:2`);
    expect(p.byKey(`${KEY1}:2`)).toHaveLength(1);
    expect(answers.every(r => r.body.data.commandId === second.commandId && r.body.data.attempt === 2)).toBe(true);
    expect(answers.filter(r => r.body.data.headOutcome === "new")).toHaveLength(1);
    expect(runs.filter(r => r.commandId === second.commandId)).toHaveLength(1);
    expect(p.commands()).toHaveLength(2);
  });

  it("refuses a stale claim, from an attempt the head has moved past and isn't cleanly failed", async () => {
    const p = await policyServer();
    const app = apiApp({ policy: client(p.url) });
    const first = await submit(app);
    p.fail(first.body.data.commandId);
    const second = await retry(app, { ...BODY, fromAttempt: 1 });
    p.fail(second.body.data.commandId);
    const third = await retry(app, { ...BODY, fromAttempt: 2 });
    expect(third.body.data).toMatchObject({ attempt: 3, headOutcome: "new" });
    expect(p.commands()).toHaveLength(3);
  });
});
