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
import { attestingFetch, buildInstallationIdentity } from "../installation.js";
import { requestContextMiddleware } from "@graffiticode/common/request-context";
import { buildPolicyCommands } from "./policy-commands.js";
import { buildSweep } from "./sweep.js";
import { NONBLOCKING_VERSION, buildWake, parseNonblocking, wakeTarget } from "./dispatch-deferred.js";
import { listenForTest } from "../testing/listen.js";
import { deadlineMiddleware, remainingMs } from "../deadline.js";
import { GATEWAY_REQUEST_ID_HEADER } from "../installation.js";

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
const apiApp = ({ policy, env = {}, runs, wake = null, deadline = null }) => {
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
  app.use("/command", buildCommandRouter({ taskStorer: { get: async () => tasks, create: async () => "task-data" }, policy, run, worker: "api-1", env: { COMMANDS_L0176: "on", ...env }, ...(wake ? { wake } : {}) }));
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
