// D-4 (docs/execution-observation-plan.md): nonblocking submission, through
// the real command router and a real Policy app over HTTP. Version 2 answers
// once the command and its dispatch intent are allocated; a wake hint or the
// sweeper runs it; Policy's lease fencing gives it one owner; version 1 is
// unchanged.
import http from "node:http";
import { AsyncResource } from "node:async_hooks";
import express from "express";
import request from "supertest";
import { generateKeyPair, exportJWK } from "jose";
import { GRAFFITICODE, parseInstallationRegistry } from "@graffiticode/common/installations";
import {
  createPolicy, createPolicyApp, createConnectionManager, createCallerIdentity, createLocalSigner, createMemoryConnectionStore,
  createMemoryInvocationStore, createMemoryLeaseFence, createMemoryApprovals, createMemoryPublicationStore, createMemoryGrantStore,
  createMemoryCommandStore, createMemoryCommandBackend, createCommandRecords, createProtectedSwitch, createInstallations,
} from "@graffiticode/policy";
import { buildCommandRouter, COMMAND_VERSION_HEADER } from "../routes/command.js";
import { buildHttpHandler } from "../routes/utils.js";
import { GATEWAY_REQUEST_ID_HEADER, attestingFetch, buildInstallationIdentity } from "../installation.js";
import { requestContextMiddleware } from "@graffiticode/common/request-context";
import { buildPolicyCommands } from "./policy-commands.js";
import { buildSweep, buildSweepAuthorizer } from "./sweep.js";
import { NONBLOCKING_VERSION, buildWake, parseNonblocking, wakeTarget } from "./dispatch-deferred.js";
import { buildWakeEnqueuer, buildWakeHandler, parseWakeConfig, wakeDeliveryFor, wakeTask, wakeTaskName, wakeTurn, WAKE_HARD_STOP_MS, WAKE_SOFT_STOP_MS } from "./wake-tasks.js";
import { listenForTest } from "../testing/listen.js";
import { deadlineMiddleware, remainingMs } from "../deadline.js";

const OWNER = "0xowner";
const SA = name => `${name}@example.iam.gserviceaccount.com`;
const GATEWAY = SA("api-run");
const REGISTRY = parseInstallationRegistry({
  revision: 1,
  installations: [{ id: GRAFFITICODE, callers: { api: {}, policy: {} }, itemAuthority: { url: "https://console.example/item-authority", audience: "https://console.example" }, actAsSecret: "gc-act-as:1", internalKey: "gc-internal-key:1" }],
});
// eslint-disable-next-line camelcase -- Google's claim name
const verifyIdToken = async (token, audience) => { const [email, aud] = String(token).split("|"); if (!email || aud !== audience) throw new Error("bad token"); return { iss: "https://accounts.google.com", email, email_verified: true, aud }; };
const BODY = { id: "task-save", connectionId: "conn-1", idempotencyKey: "save-1" };
const tick = () => new Promise(resolve => setTimeout(resolve, 5));

const servers = [];
const listen = handler => {
  const server = http.createServer(handler);
  servers.push(server);
  return listenForTest(server);
};
afterEach(async () => {
  await Promise.all(servers.splice(0).map(s => new Promise(resolve => { s.closeAllConnections?.(); s.close(() => resolve()); })));
});

const policyServer = async () => {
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
  const url = await listen((req, res) => {
    received.push({ method: req.method, url: req.url, gatewayRequestId: req.headers[GATEWAY_REQUEST_ID_HEADER.toLowerCase()] ?? null });
    policyApp(req, res);
  });
  return { url, commandStore, received };
};

const b64 = v => Buffer.from(typeof v === "string" ? v : JSON.stringify(v)).toString("base64url");
const idToken = async audience => (audience.startsWith("urn:") ? `${GATEWAY}|${audience}` : `${b64("{}")}.${b64({ email: GATEWAY })}.`);
const client = url => buildPolicyCommands({ policyUrl: url, idToken, fetch: attestingFetch((u, init) => fetch(u, init)) });

// The api's command route, with a stand-in run that records each call (and
// may be held), and a wake hint whose turns the test releases.
const apiApp = ({ policy, env = {}, runs, wake = null, deadline = null, enqueueWake = null }) => {
  const id = buildInstallationIdentity({ registry: REGISTRY, env: { INSTALLATION_IDENTITY_LENIENT: "1" }, verifyIdToken, log: () => {} });
  const app = express();
  app.use(requestContextMiddleware);
  app.use(express.json());
  // The request's own budget (app.js mounts it first), when a test sets one.
  if (deadline) app.use(deadlineMiddleware(deadline));
  app.use(buildHttpHandler(id.middleware));
  app.use((/** @type {any} */ req, _res, next) => {
    const token = req.get("authorization")?.replace(/^Bearer /, "");
    req.auth = token ? { context: { uid: token.replace(/^user:/, "") } } : { context: null };
    next();
  });
  const tasks = [{ lang: "0176", code: { root: "save" } }];
  const run = async args => { runs.push(args); return { commandId: args.commandId, status: "completed", result: { state: "none" } }; };
  app.use("/command", buildCommandRouter({ taskStorer: { get: async () => tasks, create: async () => "task-data" }, policy, run, worker: "api-1", env: { COMMANDS_L0176: "on", ...env }, ...(wake ? { wake } : {}), ...(enqueueWake ? { enqueueWake } : {}) }));
  return { app, run };
};
const post = (app, version, body = BODY) => {
  const req = request(app).post("/command").set("authorization", `Bearer user:${OWNER}`);
  return (version ? req.set(COMMAND_VERSION_HEADER, String(version)) : req).send(body);
};
// A wake hint that waits for the test: `release()` runs every queued turn,
// all at once. Each turn keeps the async context it was scheduled in, as
// setImmediate does; `inherited()` reads what budget that context has left.
const heldWake = ({ policy, run, worker = "api-1", log = () => {} }) => {
  const queued = [];
  const budgets = [];
  const outcomes = [];
  const wake = buildWake({ policy, run, worker, log, defer: fn => { queued.push(AsyncResource.bind(fn)); budgets.push(AsyncResource.bind(() => remainingMs())); } });
  return {
    wake: target => { const p = wake(target); outcomes.push(p); return p; },
    targets: queued,
    inherited: () => budgets.map(left => left()),
    release: async () => { await Promise.all(queued.splice(0).map(fn => fn())); return Promise.all(outcomes.splice(0)); },
  };
};

describe("the flag and the version", () => {
  it("parses NONBLOCKING_COMMANDS strictly, off by default", () => {
    expect(parseNonblocking({})).toBe(false);
    expect(parseNonblocking({ NONBLOCKING_COMMANDS: "off" })).toBe(false);
    expect(parseNonblocking({ NONBLOCKING_COMMANDS: "on" })).toBe(true);
    expect(() => parseNonblocking({ NONBLOCKING_COMMANDS: "1" })).toThrow(/NONBLOCKING_COMMANDS/);
    expect(() => buildCommandRouter({ taskStorer: {}, policy: {}, run: async () => ({}), env: { NONBLOCKING_COMMANDS: "yes" } })).toThrow(/NONBLOCKING_COMMANDS/);
  });

  it("refuses version 2 while the flag is off, before anything is allocated", async () => {
    const { url, commandStore } = await policyServer();
    const runs = [];
    const { app } = apiApp({ policy: client(url), runs });
    const res = await post(app, NONBLOCKING_VERSION);
    expect([res.status, res.body.error?.reason]).toEqual([400, "command-version-unsupported"]);
    expect(commandStore.commands.size).toBe(0);
    expect(runs).toEqual([]);
  });

  it("serves version 1, explicit or by default, synchronously and without an intent, with the flag on", async () => {
    const { url, commandStore, received } = await policyServer();
    const runs = [];
    const held = heldWake({ policy: client(url), run: async () => ({}) });
    const { app } = apiApp({ policy: client(url), env: { NONBLOCKING_COMMANDS: "on" }, runs, wake: held.wake });
    for (const [version, key] of /** @type {Array<[number | null, string]>} */ ([[1, "v1-explicit"], [null, "v1-default"]])) {
      const res = await post(app, version, { ...BODY, idempotencyKey: key });
      expect(res.status).toBe(200);
      expect(res.headers[COMMAND_VERSION_HEADER.toLowerCase()]).toBe("1");
      expect(res.body.data.outcome).toBe("completed");
    }
    // Run in the request, at generation 1, by the allocating worker.
    expect(runs.map(r => r.generation)).toEqual([1, 1]);
    expect([...commandStore.commands.values()].every(c => c.dispatch === undefined && c.owner.worker === "api-1")).toBe(true);
    expect(held.targets).toEqual([]);
    expect(received.every(r => r.method !== "POST" || !r.url.endsWith("/lease"))).toBe(true);
  });
});

describe("POST /command, version 2", () => {
  it("answers 202 with the handle and status URL once the command and its intent are allocated, before anything runs; the wake hint then runs it", async () => {
    const { url, commandStore } = await policyServer();
    const runs = [];
    const policy = client(url);
    const held = heldWake({ policy, run: async args => { runs.push(args); return {}; } });
    const { app } = apiApp({ policy, env: { NONBLOCKING_COMMANDS: "on" }, runs, wake: held.wake });
    const res = await post(app, NONBLOCKING_VERSION);
    expect(res.status).toBe(202);
    expect(res.headers[COMMAND_VERSION_HEADER.toLowerCase()]).toBe("2");
    const { commandId } = res.body.data;
    expect(res.body.data).toEqual({ commandId, outcome: "pending", result: "none", statusUrl: `/command/${encodeURIComponent(commandId)}` });
    // Answered with nothing run: the record and its intent, owned by nobody.
    expect(runs).toEqual([]);
    const record = commandStore.commands.get(commandId);
    expect(record).toMatchObject({ status: "pending", dispatch: { state: "intended" }, owner: { generation: 1 } });
    expect(record.owner.leaseExpiresAt).toBeLessThanOrEqual(Date.now());
    // The wake hint, after the answer: one takeover, then the run.
    expect(held.targets).toHaveLength(1);
    expect(await held.release()).toEqual(["ran"]);
    expect(runs).toEqual([{ commandId, generation: 2 }]);
    expect(commandStore.commands.get(commandId)).toMatchObject({ owner: { generation: 2, worker: "api-1" }, dispatch: { state: "claimed" } });
  });

  it("is recovered by the sweeper after a crash between allocation and dispatch", async () => {
    const { url, commandStore } = await policyServer();
    const runs = [];
    const policy = client(url);
    // The crash: the wake hint never runs.
    const crashed = { wake: () => new Promise(() => {}) };
    const { app } = apiApp({ policy, env: { NONBLOCKING_COMMANDS: "on" }, runs, wake: crashed.wake });
    const res = await post(app, NONBLOCKING_VERSION);
    expect(res.status).toBe(202);
    const { commandId } = res.body.data;
    expect(runs).toEqual([]);
    await tick();
    // Another instance's scheduled sweep finds it due and runs it once.
    const swept = [];
    const sweep = buildSweep({ policy, run: async args => { swept.push(args); return { status: "completed" }; }, worker: "api-2", log: () => {} });
    expect(await sweep()).toEqual({ due: 1, taken: 1, skipped: 0, failed: 0 });
    expect(swept).toEqual([{ commandId, generation: 2 }]);
    expect(commandStore.commands.get(commandId)).toMatchObject({ owner: { generation: 2, worker: "api-2" }, dispatch: { state: "claimed" } });
    // Owned now: the next sweep leaves it alone.
    expect(await sweep()).toEqual({ due: 0, taken: 0, skipped: 0, failed: 0 });
  });

  it("gives one owner to duplicate wakeups and a racing sweep", async () => {
    const { url, commandStore } = await policyServer();
    const runs = [];
    const policy = client(url);
    const held = heldWake({ policy, run: async args => { runs.push(args); return { status: "completed" }; } });
    const { app } = apiApp({ policy, env: { NONBLOCKING_COMMANDS: "on" }, runs, wake: held.wake });
    const res = await post(app, NONBLOCKING_VERSION);
    const { commandId } = res.body.data;
    await tick();
    // The request's own hint, two duplicates of it, and a sweep, all at once.
    expect(held.targets).toHaveLength(1);
    const target = { commandId, generation: 1, owned: false };
    held.wake(target);
    held.wake(target);
    expect(held.targets).toHaveLength(3);
    const swept = [];
    const sweep = buildSweep({ policy, run: async args => { swept.push(args); return { status: "completed" }; }, worker: "api-2", log: () => {} });
    const [outcomes, sweepOutcome] = await Promise.all([held.release(), sweep()]);
    // Exactly one of the four ran it; every other hint was refused and skipped.
    const hintsRan = outcomes.filter(o => o === "ran").length;
    expect(hintsRan + sweepOutcome.taken).toBe(1);
    expect(outcomes.filter(o => o === "skipped")).toHaveLength(3 - hintsRan);
    expect([...runs, ...swept]).toEqual([{ commandId, generation: 2 }]);
    expect(commandStore.commands.get(commandId).owner.generation).toBe(2);
  });

  it("answers a retry of the key from its record: 202 while it runs, 200 once settled, and never wakes a live owner", async () => {
    const { url, commandStore } = await policyServer();
    const runs = [];
    const policy = client(url);
    const held = heldWake({ policy, run: async args => { runs.push(args); return {}; } });
    const { app } = apiApp({ policy, env: { NONBLOCKING_COMMANDS: "on" }, runs, wake: held.wake });
    const first = await post(app, NONBLOCKING_VERSION);
    await held.release();
    // Under its live owner (the wake hint's takeover): pending, no new hint.
    const again = await post(app, NONBLOCKING_VERSION);
    expect(again.status).toBe(202);
    expect(again.body.data.commandId).toBe(first.body.data.commandId);
    expect(held.targets).toEqual([]);
    // Settled: answered 200 from the record, with nothing to wake.
    const record = commandStore.commands.get(first.body.data.commandId);
    commandStore.commands.set(record.commandId, { ...record, status: "completed" });
    const done = await post(app, NONBLOCKING_VERSION);
    expect([done.status, done.body.data.outcome]).toEqual([200, "completed"]);
    expect(held.targets).toEqual([]);
    expect(runs).toHaveLength(1);
  });

  // The submitting request's budget never reaches the work it handed off:
  // the hint's whole turn, takeover included, runs without it, keeping the
  // request's id (and attestation) and each call's own limit.
  it("takes over and runs the command after the submitting request's budget has expired, with its request id", async () => {
    const { url, commandStore, received } = await policyServer();
    const runs = [];
    const policy = client(url);
    const held = heldWake({ policy, run: async args => { runs.push(args); return {}; } });
    let clock = Date.now();
    const { app } = apiApp({ policy, env: { NONBLOCKING_COMMANDS: "on" }, runs, wake: held.wake, deadline: { ms: 10_000, now: () => clock } });
    const res = await post(app, NONBLOCKING_VERSION);
    expect(res.status).toBe(202);
    const { commandId } = res.body.data;
    await tick();
    // The request's budget is spent before the hint runs.
    clock += 60_000;
    expect(held.inherited()).toEqual([0]);
    const before = received.length;
    expect(await held.release()).toEqual(["ran"]);
    expect(runs).toEqual([{ commandId, generation: 2 }]);
    expect(commandStore.commands.get(commandId)).toMatchObject({ owner: { generation: 2 }, dispatch: { state: "claimed" } });
    // The takeover reached Policy carrying the submitting request's id.
    const takeover = received.slice(before).find(r => r.method === "POST" && r.url.endsWith("/lease"));
    expect(takeover.gatewayRequestId).toBe(res.headers["x-request-id"]);
  });

  it("runs, through the wake hint, a command an older Policy allocated inline and owned", async () => {
    const runs = [];
    const leases = [];
    const lease = async args => { leases.push(args); return { generation: 2 }; };
    // An older Policy ignores `dispatch`: the command is the worker's, at
    // generation 1, with a live lease, and no intent is echoed.
    const policy = { allocate: async () => ({ protocol: "command", commandId: "c:1", generation: 1, owned: true, status: "pending", leaseExpiresAt: Date.now() + 60_000 }), lease };
    const held = heldWake({ policy, run: async args => { runs.push(args); return {}; } });
    const { app } = apiApp({ policy, env: { NONBLOCKING_COMMANDS: "on" }, runs, wake: held.wake });
    expect((await post(app, NONBLOCKING_VERSION)).status).toBe(202);
    expect(runs).toEqual([]);
    expect(await held.release()).toEqual(["ran"]);
    expect(runs).toEqual([{ commandId: "c:1", generation: 1 }]);
    expect(leases).toEqual([]);
  });
});

describe("wakeTarget and the wake hint", () => {
  const now = 1_000;
  it("wakes a deferred, owned or abandoned pending command, and nothing else", () => {
    const base = { protocol: "command", commandId: "c:1", generation: 3, status: "pending" };
    expect(wakeTarget({ ...base, owned: false, leaseExpiresAt: now }, now)).toEqual({ commandId: "c:1", generation: 3, owned: false });
    expect(wakeTarget({ ...base, owned: true, leaseExpiresAt: now + 60_000 }, now)).toEqual({ commandId: "c:1", generation: 3, owned: true });
    expect(wakeTarget({ ...base, owned: false, leaseExpiresAt: now + 1 }, now)).toBeNull();
    expect(wakeTarget({ ...base, status: "completed", owned: false, leaseExpiresAt: 0 }, now)).toBeNull();
    expect(wakeTarget({ protocol: "legacy" }, now)).toBeNull();
  });

  it("logs each hint's outcome, and leaves a failed run to the sweeper without throwing", async () => {
    const lines = [];
    const policy = { lease: async () => ({ generation: 2 }) };
    const failing = buildWake({ policy, run: async () => { throw new Error("compiler down"); }, worker: "w", log: line => lines.push(JSON.parse(line)), defer: fn => fn() });
    expect(await failing({ commandId: "c:1", generation: 1, owned: false })).toBe("failed");
    expect(lines).toEqual([{ event: "command-wake", commandId: "c:1", generation: 2, outcome: "failed" }]);
  });
});

// D-4's wake delivery through Cloud Tasks (design §7, owner decision
// 2026-12-09): enqueued during the submission, delivered to the API's own
// wake route with the invoker's OIDC token, and run there as a bounded turn.
describe("the wake queue's settings", () => {
  const CONFIG = {
    WAKE_QUEUE: "projects/graffiticode/locations/us-central1/queues/command-wake",
    WAKE_URL: "https://api.example.run.app/internal/commands/wake",
    WAKE_INVOKER: "command-wake@graffiticode.iam.gserviceaccount.com",
    WAKE_AUDIENCE: "https://api.example.run.app",
  };

  it("takes all four or none, and stops startup on anything else", () => {
    expect(parseWakeConfig({})).toBeNull();
    expect(parseWakeConfig(CONFIG)).toEqual({ queue: CONFIG.WAKE_QUEUE, url: CONFIG.WAKE_URL, invoker: CONFIG.WAKE_INVOKER, audience: CONFIG.WAKE_AUDIENCE });
    for (const name of Object.keys(CONFIG)) expect(() => parseWakeConfig({ ...CONFIG, [name]: "" })).toThrow(/all of/);
    expect(() => parseWakeConfig({ ...CONFIG, WAKE_QUEUE: "command-wake" })).toThrow(/WAKE_QUEUE/);
    expect(() => parseWakeConfig({ ...CONFIG, WAKE_URL: "http://api.example.run.app/internal/commands/wake" })).toThrow(/WAKE_URL/);
    expect(() => parseWakeConfig({ ...CONFIG, WAKE_URL: "https://api.example.run.app/internal/commands/sweep" })).toThrow(/WAKE_URL/);
    expect(() => parseWakeConfig({ ...CONFIG, WAKE_INVOKER: "someone@example.com" })).toThrow(/WAKE_INVOKER/);
    // Never the API's own identity.
    expect(() => parseWakeConfig({ ...CONFIG, WAKE_INVOKER: "api-run@graffiticode.iam.gserviceaccount.com" })).toThrow(/api-run/);
    expect(() => parseWakeConfig({ ...CONFIG, WAKE_AUDIENCE: "api" })).toThrow(/WAKE_AUDIENCE/);
  });

  it("is required with NONBLOCKING_COMMANDS=on, and optional without it", () => {
    expect(() => wakeDeliveryFor({ env: {}, nonblocking: true })).toThrow(/NONBLOCKING_COMMANDS=on needs the wake queue/);
    expect(wakeDeliveryFor({ env: {}, nonblocking: false })).toBeNull();
    expect(wakeDeliveryFor({ env: CONFIG, nonblocking: true })).toMatchObject({ invoker: CONFIG.WAKE_INVOKER });
  });

  it("names one task per command and generation, sent with the invoker's OIDC token and T as its deadline", () => {
    const config = parseWakeConfig(CONFIG);
    const name = wakeTaskName(config.queue, { commandId: "c:1", generation: 2 });
    expect(name).toMatch(/^projects\/graffiticode\/locations\/us-central1\/queues\/command-wake\/tasks\/wake-[0-9a-f]{64}$/);
    expect(wakeTaskName(config.queue, { commandId: "c:1", generation: 2 })).toBe(name);
    expect(wakeTaskName(config.queue, { commandId: "c:1", generation: 3 })).not.toBe(name);
    const { task } = wakeTask(config, { commandId: "c:1", generation: 2, owned: false });
    expect(task).toMatchObject({
      name,
      dispatchDeadline: "300s",
      httpRequest: { url: CONFIG.WAKE_URL, httpMethod: "POST", oidcToken: { serviceAccountEmail: CONFIG.WAKE_INVOKER, audience: CONFIG.WAKE_AUDIENCE } },
    });
    expect(JSON.parse(Buffer.from(task.httpRequest.body, "base64").toString("utf8"))).toEqual({ commandId: "c:1", generation: 2 });
    expect([WAKE_SOFT_STOP_MS, WAKE_HARD_STOP_MS]).toEqual([210_000, 270_000]);
  });

  it("enqueues with the API's own token, reads a duplicate as already queued, and never throws", async () => {
    const config = parseWakeConfig(CONFIG);
    const sent = [];
    const lines = [];
    const replying = status => async (url, init) => { sent.push({ url, init }); return new Response("{}", { status }); };
    const enqueue = fetchFn => buildWakeEnqueuer({ config, accessToken: async () => "api-token", fetch: fetchFn, log: line => lines.push(JSON.parse(line)) });
    const target = { commandId: "c:1", generation: 2, owned: false };
    expect(await enqueue(replying(200))(target)).toBe("enqueued");
    expect(sent[0].url).toBe(`https://cloudtasks.googleapis.com/v2/${CONFIG.WAKE_QUEUE}/tasks`);
    expect(sent[0].init.headers.Authorization).toBe("Bearer api-token");
    expect(JSON.parse(sent[0].init.body)).toEqual(wakeTask(config, target));
    expect(await enqueue(replying(409))(target)).toBe("exists");
    expect(await enqueue(replying(403))(target)).toBe("failed");
    expect(await enqueue(async () => { throw new Error("unreachable"); })(target)).toBe("failed");
    expect(await buildWakeEnqueuer({ config, accessToken: async () => { throw new Error("no token"); }, fetch: replying(200), log: () => {} })(target)).toBe("failed");
    expect(lines.map(l => [l.event, l.outcome, l.status ?? null])).toEqual([
      ["command-wake-enqueue", "enqueued", null], ["command-wake-enqueue", "exists", null], ["command-wake-enqueue", "failed", 403], ["command-wake-enqueue", "failed", null],
    ]);
  });
});

describe("the enqueue's one deadline", () => {
  const config = parseWakeConfig({
    WAKE_QUEUE: "projects/graffiticode/locations/us-central1/queues/command-wake",
    WAKE_URL: "https://api.example.run.app/internal/commands/wake",
    WAKE_INVOKER: "command-wake@graffiticode.iam.gserviceaccount.com",
    WAKE_AUDIENCE: "https://api.example.run.app",
  });
  const target = { commandId: "c:1", generation: 2, owned: false };
  const never = () => new Promise(() => {});
  const after = (ms, value) => new Promise(resolve => setTimeout(() => resolve(value), ms));
  // A fetch that answers at once, with a body that never ends unless aborted.
  const stalledBody = async (_url, init) => new Response(new ReadableStream({
    start(controller) { init.signal.addEventListener("abort", () => controller.error(new Error("aborted"))); },
  }), { status: 200 });
  const timed = async (enqueue, ms = 50) => {
    const started = Date.now();
    const outcome = await enqueue(target);
    const took = Date.now() - started;
    expect(took).toBeLessThan(ms + 500);
    return outcome;
  };
  const enqueuer = (accessToken, fetchFn) => buildWakeEnqueuer({ config, accessToken, fetch: fetchFn, log: () => {}, deadlineMs: 50 });

  it("abandons a token that never comes, and sends nothing", async () => {
    const sent = [];
    expect(await timed(enqueuer(never, async () => { sent.push(1); return new Response("{}"); }))).toBe("failed");
    expect(sent).toEqual([]);
  });

  it("abandons a call that never answers", async () => {
    expect(await timed(enqueuer(async () => "t", (_url, init) => new Promise((_resolve, reject) => init.signal.addEventListener("abort", () => reject(new Error("aborted"))))))).toBe("failed");
    // Even one that ignores the abort.
    expect(await timed(enqueuer(async () => "t", never))).toBe("failed");
  });

  it("abandons an answer whose body never ends", async () => {
    expect(await timed(enqueuer(async () => "t", stalledBody))).toBe("failed");
  });

  it("holds the token and the call to one deadline, not one each", async () => {
    // 30 ms for the token and 30 ms for the call: each within 50, both not.
    expect(await timed(enqueuer(() => after(30, "t"), () => after(30, new Response("{}"))))).toBe("failed");
    expect(await enqueuer(() => after(5, "t"), () => after(5, new Response("{}")))(target)).toBe("enqueued");
  });
});

describe("POST /command, version 2, with the wake queue", () => {
  it("enqueues the wake before answering, and runs nothing in process", async () => {
    const { url, commandStore } = await policyServer();
    const runs = [];
    const order = [];
    const enqueued = [];
    const hinted = [];
    const enqueueWake = async target => { await tick(); enqueued.push(target); order.push("enqueued"); return "enqueued"; };
    const { app } = apiApp({ policy: client(url), env: { NONBLOCKING_COMMANDS: "on" }, runs, enqueueWake, wake: async target => { hinted.push(target); return "ran"; } });
    const res = await post(app, NONBLOCKING_VERSION).then(r => { order.push("answered"); return r; });
    expect(res.status).toBe(202);
    const { commandId } = res.body.data;
    expect(order).toEqual(["enqueued", "answered"]);
    expect(enqueued).toEqual([{ commandId, generation: 1, owned: false }]);
    await tick();
    expect(hinted).toEqual([]);
    expect(runs).toEqual([]);
    expect(commandStore.commands.get(commandId).dispatch).toMatchObject({ state: "intended" });
  });

  it("still answers when the enqueue fails: the command is due, and the sweeper continues it", async () => {
    const { url, commandStore } = await policyServer();
    const runs = [];
    const { app } = apiApp({ policy: client(url), env: { NONBLOCKING_COMMANDS: "on" }, runs, enqueueWake: async () => "failed" });
    const res = await post(app, NONBLOCKING_VERSION);
    expect(res.status).toBe(202);
    // Due once the recorded lease expiry has passed: the due query is strict.
    const expiry = commandStore.commands.get(res.body.data.commandId).owner.leaseExpiresAt;
    while (Date.now() <= expiry) await tick();
    const swept = await buildSweep({ policy: client(url), run: async args => { runs.push(args); return { status: "completed" }; }, worker: "api-2", log: () => {} })();
    expect(swept).toMatchObject({ due: 1, taken: 1 });
    expect(commandStore.commands.get(res.body.data.commandId)).toMatchObject({ owner: { generation: 2, worker: "api-2" } });
  });

  it("enqueues nothing for version 1", async () => {
    const { url } = await policyServer();
    const runs = [];
    const enqueued = [];
    const { app } = apiApp({ policy: client(url), env: { NONBLOCKING_COMMANDS: "on" }, runs, enqueueWake: async target => { enqueued.push(target); return "enqueued"; } });
    expect((await post(app, 1)).status).toBe(200);
    expect(enqueued).toEqual([]);
    expect(runs).toHaveLength(1);
  });
});

describe("POST /internal/commands/wake", () => {
  const INVOKER = "command-wake@graffiticode.iam.gserviceaccount.com";
  const AUDIENCE = "https://api.example.run.app";
  const authorized = buildSweepAuthorizer({ verifyIdToken, audience: AUDIENCE, callers: [INVOKER] });
  const wakeApp = handler => {
    const app = express();
    app.use(express.json());
    app.post("/internal/commands/wake", handler);
    return app;
  };
  const deliver = (app, body, caller = INVOKER) => request(app).post("/internal/commands/wake").set("authorization", `Bearer ${caller}|${AUDIENCE}`).send(body);
  // A deferred command, allocated by a version 2 submission.
  const deferredCommand = async () => {
    const server = await policyServer();
    const { app } = apiApp({ policy: client(server.url), env: { NONBLOCKING_COMMANDS: "on" }, runs: [], enqueueWake: async () => "enqueued" });
    const { commandId } = (await post(app, NONBLOCKING_VERSION)).body.data;
    return { ...server, commandId };
  };

  it("refuses any caller but the invoker, and a malformed body, before Policy is asked", async () => {
    const { url, received, commandId } = await deferredCommand();
    const runs = [];
    const before = received.length;
    const app = wakeApp(buildWakeHandler({ authorized, policy: client(url), run: async args => { runs.push(args); return {}; }, worker: "api-2", log: () => {} }));
    expect((await deliver(app, { commandId, generation: 1 }, GATEWAY)).status).toBe(401);
    expect((await request(app).post("/internal/commands/wake").send({ commandId, generation: 1 })).status).toBe(401);
    expect((await request(app).post("/internal/commands/wake").set("authorization", `Bearer ${INVOKER}|https://other`).send({ commandId, generation: 1 })).status).toBe(401);
    for (const body of [{ commandId }, { commandId, generation: 0 }, { commandId: "c:1", generation: 1 }, {}]) expect((await deliver(app, body)).status).toBe(400);
    expect(received.length).toBe(before);
    expect(runs).toEqual([]);
  });

  it("takes the command over at the generation the task names and runs it as a bounded turn", async () => {
    const { url, commandStore, commandId } = await deferredCommand();
    const runs = [];
    const lines = [];
    const app = wakeApp(buildWakeHandler({ authorized, policy: client(url), run: async args => { runs.push(args); return { status: "completed" }; }, worker: "api-2", log: line => lines.push(JSON.parse(line)) }));
    const res = await deliver(app, { commandId, generation: 1 });
    expect(res.status).toBe(200);
    expect(res.body.data).toEqual({ commandId, generation: 2, outcome: "ran" });
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({ commandId, generation: 2 });
    expect(runs[0].turn.softStopped()).toBe(false);
    expect(commandStore.commands.get(commandId)).toMatchObject({ owner: { generation: 2, worker: "api-2" }, dispatch: { state: "claimed" } });
    expect(lines).toEqual([{ event: "command-wake", commandId, generation: 2, outcome: "ran" }]);
  });

  it("gives one owner to a duplicate delivery, a retried task and a racing sweep", async () => {
    const { url, commandStore, commandId } = await deferredCommand();
    const runs = [];
    const run = async args => { runs.push(args); await tick(); return { status: "completed" }; };
    const app = wakeApp(buildWakeHandler({ authorized, policy: client(url), run, worker: "api-2", log: () => {} }));
    const sweep = buildSweep({ policy: client(url), run, worker: "api-3", log: () => {} });
    const [a, b, swept] = await Promise.all([deliver(app, { commandId, generation: 1 }), deliver(app, { commandId, generation: 1 }), sweep()]);
    expect(runs).toHaveLength(1);
    const outcomes = [a.body.data.outcome, b.body.data.outcome];
    expect([a.status, b.status]).toEqual([200, 200]);
    expect(outcomes.filter(o => o === "ran").length + swept.taken).toBe(1);
    expect(commandStore.commands.get(commandId).owner.generation).toBe(2);
    // A redelivery after it ran finds another owner: nothing for a retry to do.
    expect((await deliver(app, { commandId, generation: 1 })).body.data).toMatchObject({ outcome: "skipped" });
    expect(runs).toHaveLength(1);
  });

  it("answers 503 when it couldn't run, so Cloud Tasks retries and the sweeper continues", async () => {
    const { url, commandId } = await deferredCommand();
    const down = await listen((_req, res) => { res.writeHead(503, { "Content-Type": "application/json" }); res.end("{}"); });
    const unreachable = wakeApp(buildWakeHandler({ authorized, policy: client(down), run: async () => ({}), worker: "api-2", log: () => {} }));
    expect((await deliver(unreachable, { commandId, generation: 1 })).status).toBe(503);
    const failing = wakeApp(buildWakeHandler({ authorized, policy: client(url), run: async () => { throw new Error("the run failed"); }, worker: "api-2", log: () => {} }));
    expect((await deliver(failing, { commandId, generation: 1 })).status).toBe(503);
  });

  it("answers at the hard stop with a call still in flight, and lets the late result land under its own generation", async () => {
    const { url, commandId } = await deferredCommand();
    /** @type {(value: any) => void} */
    let finish = () => {};
    const lines = [];
    const run = () => new Promise(resolve => { finish = resolve; });
    const app = wakeApp(buildWakeHandler({ authorized, policy: client(url), run, worker: "api-2", hardStopMs: 50, log: line => lines.push(JSON.parse(line)) }));
    const res = await deliver(app, { commandId, generation: 1 });
    expect(res.status).toBe(200);
    expect(res.body.data).toEqual({ commandId, generation: 2, outcome: "hard-stop" });
    finish({ status: "pending" });
    await tick();
    expect(lines.map(l => [l.event, l.outcome])).toEqual([["command-wake", "hard-stop"], ["command-wake-late", "ran"]]);
  });

  it("runs the turn under its own budget, never the request's", async () => {
    const { url, commandId } = await deferredCommand();
    let left = null;
    const app = express();
    app.use(express.json());
    app.use(deadlineMiddleware({ ms: 1_000 }));
    app.post("/internal/commands/wake", buildWakeHandler({ authorized, policy: client(url), run: async () => { left = remainingMs(); return { status: "completed" }; }, worker: "api-2", log: () => {} }));
    expect((await deliver(app, { commandId, generation: 1 })).status).toBe(200);
    expect(left).toBeGreaterThan(WAKE_HARD_STOP_MS - 5_000);
    expect(left).toBeLessThanOrEqual(WAKE_HARD_STOP_MS);
  });

  it("reports a turn the soft stop ended", () => {
    let clock = 0;
    const turn = wakeTurn({ now: () => clock });
    expect(turn.softStopped()).toBe(false);
    clock = WAKE_SOFT_STOP_MS - 1;
    expect(turn.softStopped()).toBe(false);
    clock = WAKE_SOFT_STOP_MS;
    expect(turn.softStopped()).toBe(true);
  });
});
