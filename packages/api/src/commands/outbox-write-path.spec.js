// Reproduction (console NONBLOCKING_WRITES outbox probes, 2026-12-14): why a
// console generation can't exercise the queued L0176 write path today.
//
// Production wires one eligibility, whole-chain (COMMAND_SCOPES on), into both
// the compile bridge (GET /data) and POST /command (app.js). The preflight
// manifests below are the ones L0176 reports (languages/l0176/packages/core/
// src/preflight.test.ts): a preview needs `init` alone, a save adds
// `save-to-itembank`.
//
//   A. Code generation verifies a program with GET /data and no connection.
//      For a save, the bridge refuses `connection-required` before Policy is
//      asked anything (probe 2).
//   B. The generation outbox later posts the program to POST /command, version
//      2, through the connection. Without a save, nothing in it writes, so it
//      is refused `no-effects` and nothing is allocated; the console then
//      compiles it through the connection instead (no 202, no wake).
//   C. The same outbox post for a save chain is the path the evidence needs:
//      202 once the command and its dispatch intent are allocated, then the
//      wake runs it at generation 2 and the dispatch is claimed.
//   D. With the console's fix (graffiticode-app: model validation), the whole
//      flow through the real worker and Policy with a Broker stand-in:
//      verification (GET /data refused, GET /model for every stage) executes
//      nothing; the outbox's version 2 post executes exactly once, through its
//      wake; a replayed wake executes nothing (Policy refuses the takeover of
//      a finished command), nor does the worker run again.
//
// Policy is real (an in-memory Policy app over HTTP, as in
// dispatch-deferred.spec.js); every request it receives is recorded. The
// Broker is not: D uses an in-process stand-in (see D), so the deployed Broker
// service, its own checks and its Firestore receipts are not exercised.
import http from "node:http";
import { AsyncResource } from "node:async_hooks";
import express from "express";
import request from "supertest";
import { generateKeyPair, exportJWK } from "jose";
import { GRAFFITICODE, parseInstallationRegistry } from "@graffiticode/common/installations";
import {
  createPolicy, createPolicyApp, createConnectionManager, createCallerIdentity, createLocalSigner, createMemoryConnectionStore,
  createMemoryInvocationStore, createMemoryLeaseFence, createMemoryApprovals, createMemoryPublicationStore, createMemoryGrantStore,
  createMemoryCommandStore, createMemoryCommandBackend, createCommandRecords, createProtectedSwitch, createInstallations, verifyToken,
} from "@graffiticode/policy";
import { buildCommandRouter, COMMAND_VERSION_HEADER } from "../routes/command.js";
import { buildHttpHandler } from "../routes/utils.js";
import { attestingFetch, buildInstallationIdentity } from "../installation.js";
import { requestContextMiddleware } from "@graffiticode/common/request-context";
import { buildPolicyCommands } from "./policy-commands.js";
import { NONBLOCKING_VERSION, buildWake } from "./dispatch-deferred.js";
import { buildChainEligibility, buildCommandBridge } from "./bridge.js";
import { buildCommandWorker } from "./worker.js";
import { buildDataApi } from "../data.js";
import { buildMemoryArtifactStorer } from "../storage/artifacts.js";
import { createMemoryReceiptStore, createReceiptReader, argsDigest } from "@graffiticode/broker";
import { decodeChainId, encodeChainId } from "@graffiticode/common/chain";
import { canonicalDigest } from "@graffiticode/common/canonical";
import { REGISTRY_VERSION } from "@graffiticode/common/protected-registry";
import { listenForTest } from "../testing/listen.js";

const OWNER = "0xowner";
const SA = name => `${name}@example.iam.gserviceaccount.com`;
const GATEWAY = SA("api-run");
const REGISTRY = parseInstallationRegistry({
  revision: 1,
  installations: [{ id: GRAFFITICODE, callers: { api: {}, policy: {} }, itemAuthority: { url: "https://console.example/item-authority", audience: "https://console.example" }, actAsSecret: "gc-act-as:1", internalKey: "gc-internal-key:1" }],
});
// eslint-disable-next-line camelcase -- Google's claim name
const verifyIdToken = async (token, audience) => { const [email, aud] = String(token).split("|"); if (!email || aud !== audience) throw new Error("bad token"); return { iss: "https://accounts.google.com", email, email_verified: true, aud }; };

// Production's flags for L0176 (api deploy.json): commands on, whole-chain
// eligibility (COMMAND_SCOPES), version 2 served.
const ENV = { COMMANDS_L0176: "on", COMMAND_SCOPES: "on", NONBLOCKING_COMMANDS: "on" };
const SAVE = { lang: "0176", code: { root: "save" } };
const PREVIEW = { lang: "0176", code: { root: "preview" } };
// L0176's preflight manifests for the two program shapes (preflight.test.ts).
const REQUIRED = { save: ["init", "save-to-itembank"], preview: ["init"] };
const preflights = [];
const preflight = async ({ stage, code }) => { preflights.push({ stage, root: code.root }); return { manifest: { requiredFunctions: REQUIRED[code.root] } }; };
const baseUrlFor = async lang => `https://svc-${lang}`;
const eligible = buildChainEligibility({ preflight, baseUrlFor, env: ENV });

const servers = [];
const listen = handler => {
  const server = http.createServer(handler);
  servers.push(server);
  return listenForTest(server);
};
afterEach(async () => {
  await Promise.all(servers.splice(0).map(s => new Promise(resolve => { s.closeAllConnections?.(); s.close(() => resolve()); })));
});
beforeEach(() => { preflights.length = 0; });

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
  const url = await listen((req, res) => { received.push({ method: req.method, url: req.url }); policyApp(req, res); });
  return { url, commandStore, received };
};

const b64 = v => Buffer.from(typeof v === "string" ? v : JSON.stringify(v)).toString("base64url");
const idToken = async audience => (audience.startsWith("urn:") ? `${GATEWAY}|${audience}` : `${b64("{}")}.${b64({ email: GATEWAY })}.`);
const client = url => buildPolicyCommands({ policyUrl: url, idToken, fetch: attestingFetch((u, init) => fetch(u, init)) });

// A wake hint whose turns the test releases (dispatch-deferred.spec.js).
const heldWake = ({ policy, run, worker = "api-1", log = () => {} }) => {
  const queued = [];
  const outcomes = [];
  const wake = buildWake({ policy, run, worker, log, defer: fn => { queued.push(AsyncResource.bind(fn)); } });
  return {
    wake: target => { const p = wake(target); outcomes.push(p); return p; },
    targets: queued,
    release: async () => { await Promise.all(queued.splice(0).map(fn => fn())); return Promise.all(outcomes.splice(0)); },
  };
};

// The api's POST /command, with production's eligibility and the chain the
// test names as the stored task.
const commandApp = ({ policy, tasks, runs, wake }) => {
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
  const run = async args => { runs.push(args); return { commandId: args.commandId, status: "completed", result: { state: "none" } }; };
  app.use("/command", buildCommandRouter({ taskStorer: { get: async () => tasks, create: async () => "task-data" }, policy, run, worker: "api-1", env: ENV, eligible, wake }));
  return app;
};
// The outbox's post: version 2, the effect's key, through the connection.
const outboxPost = app => request(app).post("/command")
  .set("authorization", `Bearer user:${OWNER}`)
  .set(COMMAND_VERSION_HEADER, String(NONBLOCKING_VERSION))
  .send({ id: "generated-task", connectionId: "conn-1", idempotencyKey: "save:generated" });

describe("A. code generation's verification read of a save (GET /data, no connection)", () => {
  it("is refused connection-required, and Policy is asked nothing", async () => {
    const { url, received } = await policyServer();
    const runs = [];
    const bridge = buildCommandBridge({
      eligible,
      getRunner: () => ({ policy: client(url), run: async a => { runs.push(a); return {}; }, worker: "api-1" }),
      compileEnvelope: async () => { throw new Error("no legacy compile in this test"); },
      env: ENV,
      newKey: () => "bridge:fresh",
      log: () => {},
    });
    // data.js calls the bridge with connectionId null for a connectionless read.
    const envelope = await bridge({ tasks: [SAVE], id: "generated-task", auth: { uid: OWNER }, authToken: `user:${OWNER}`, connectionId: null, options: {}, idempotencyKey: null });
    // The console's fake answers exactly this (graffiticode-app tests/baseline/
    // outbox-write-path.test.ts); its recovery, none, stops the console's repair.
    expect(envelope).toEqual({ errors: [{ message: "Error: this chain writes through a connection; select one", from: -1, to: -1, code: "connection-required", category: "malformed", reason: "connection-required", recovery: { action: "none", operation: null } }] });
    expect(preflights).toEqual([{ stage: "s0", root: "save" }]);
    expect(received).toEqual([]);
    expect(runs).toEqual([]);
  });
});

describe("B. the outbox's post of a program with no save (POST /command v2, through the connection)", () => {
  it("is refused no-effects: nothing is allocated, nothing runs, no 202 and no wake", async () => {
    const { url, commandStore, received } = await policyServer();
    const runs = [];
    const policy = client(url);
    const held = heldWake({ policy, run: async a => { runs.push(a); return {}; } });
    const res = await outboxPost(commandApp({ policy, tasks: [PREVIEW], runs, wake: held.wake }));
    expect([res.status, res.body.error?.reason]).toEqual([409, "no-effects"]);
    expect(preflights).toEqual([{ stage: "s0", root: "preview" }]);
    // At most the key's lookup reaches Policy; no command is created.
    expect(commandStore.commands.size).toBe(0);
    expect(received.length).toBeLessThanOrEqual(1);
    expect(held.targets).toHaveLength(0);
    expect(runs).toEqual([]);
  });
});

describe("C. the outbox's post of a program with a save (the path the probe needs)", () => {
  it("answers 202 with a dispatch intent; the wake then runs it at generation 2 and claims the dispatch", async () => {
    const { url, commandStore } = await policyServer();
    const runs = [];
    const policy = client(url);
    const held = heldWake({ policy, run: async a => { runs.push(a); return {}; } });
    const res = await outboxPost(commandApp({ policy, tasks: [SAVE], runs, wake: held.wake }));
    expect(res.status).toBe(202);
    const { commandId } = res.body.data;
    expect(res.body.data).toMatchObject({ commandId, outcome: "pending", statusUrl: `/command/${encodeURIComponent(commandId)}` });
    expect(runs).toEqual([]);
    expect(commandStore.commands.get(commandId)).toMatchObject({ status: "pending", dispatch: { state: "intended" }, owner: { generation: 1 } });
    expect(await held.release()).toEqual(["ran"]);
    expect(runs).toEqual([{ commandId, generation: 2 }]);
    expect(commandStore.commands.get(commandId)).toMatchObject({ owner: { generation: 2, worker: "api-1" }, dispatch: { state: "claimed" } });
  });
});

// D. The console's verification fix (graffiticode-app, model validation) and
// the outbox's write after it, with the real command worker. The router, the
// wake and the worker ask Policy over HTTP, as production's do. The L0176
// stand-in binds and mints on the same Policy, then executes at a Broker
// stand-in, as worker.spec.js's does: an in-process function that calls
// Policy's authorizeExecution and claims a receipt in the broker package's
// in-memory receipt store (claim once, replay after). The provider counts its
// executions.
describe("D. verification by model, then the outbox's write, through the real worker and Policy with a Broker stand-in", () => {
  const WRITE = "learnosity.write-items";
  const hex = c => c.repeat(64);
  const IMAGES = { "0000": `sha256:${hex("0")}`, "0176": `sha256:${hex("1")}` };
  const REVISIONS = { "0000": "l0000-r1", "0176": "l0176-r1" };
  const TASKS = { "task-save": { lang: "0176", code: { root: "save" } }, "task-data": { lang: "0000", code: { root: "data" } } };
  const CHAIN = encodeChainId(["task-save", "task-data"]);
  /** @type {(lang: string) => [string, any]} */
  const approved = lang => [`${lang}/${REVISIONS[lang]}`, { lang, revision: REVISIONS[lang], imageDigest: IMAGES[lang], tag: `t-${lang}`, tagUrl: `https://t-${lang}`, status: "approved", contractVersions: [1, 2] }];
  const taskStorer = { get: async ({ id }) => decodeChainId(id).map(key => TASKS[key]), create: async () => "unused" };
  const ENV_D = { ...ENV };
  let saved;

  beforeAll(() => { saved = process.env.COMMAND_SCOPES; process.env.COMMAND_SCOPES = "on"; });
  afterAll(() => { if (saved === undefined) delete process.env.COMMAND_SCOPES; else process.env.COMMAND_SCOPES = saved; });

  const setup = async () => {
    const pair = await generateKeyPair("ES256", { extractable: true });
    const signer = await createLocalSigner({ privateJwk: await exportJWK(pair.privateKey), kid: "k1" });
    const jwks = { keys: [{ ...(await exportJWK(pair.publicKey)), kid: "k1", alg: "ES256", use: "sig" }] };
    const leases = new Map();
    const invocations = createMemoryInvocationStore({ leases });
    const commandStore = createMemoryCommandStore({ invocationStore: invocations });
    const connections = createMemoryConnectionStore([{ connectionId: "conn-1", ownerUid: OWNER, backend: "learnosity", status: "active" }]);
    const receipts = createMemoryReceiptStore();
    const policy = createPolicy({
      signer,
      jwks,
      connections,
      invocations,
      commands: commandStore,
      commandRecords: createCommandRecords({ backend: createMemoryCommandBackend({ commandStore }) }),
      brokerReceipts: createReceiptReader({ receipts }),
      publications: createMemoryPublicationStore(),
      audit: async () => {},
      protectedSwitch: createProtectedSwitch({ readFlag: async () => ({ enabled: true }) }),
      approvals: createMemoryApprovals(new Map([approved("0000"), approved("0176")])),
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
    const url = await listen((req, res) => { received.push({ method: req.method, url: req.url }); policyApp(req, res); });
    // Every execution the Broker stand-in is asked for, and every one that wrote.
    const executions = [];
    const provider = [];
    const execute = async ({ executionToken, payload }) => {
      const { claims } = await verifyToken(jwks, "execution", executionToken);
      executions.push(claims.opid);
      await policy.authorizeExecution({ caller: { role: "broker" }, executionToken, op: WRITE, argsDigest: argsDigest(payload), step: "questions", purpose: "dispatch", after: null });
      const claimed = await receipts.claim(claims.opid, { principal: claims.sub, ownerUid: claims.own, connectionId: claims.conn, lang: claims.lang, fn: claims.fn, op: WRITE, registryVersion: claims.rv, argsDigest: claims.argd });
      if (!claimed.created) return { ...(await receipts.getOutcome(claims.opid)), replayed: true };
      provider.push({ opid: claims.opid, invocation: claims.inv ?? null, payload });
      await receipts.putOutcome(claims.opid, { status: "succeeded", steps: ["questions"], result: { saved: payload } });
      return { status: "succeeded", result: { saved: payload } };
    };
    const L0176 = { role: "compiler", lang: "0176" };
    const language = {
      baseUrlFor: async lang => `https://svc-${lang}`,
      // A model compile: diagnostics and a plan, nothing evaluated.
      model: async ({ lang, code }) => ({
        model: lang === "0176"
          ? { lang, kind: "plan", digest: hex("a"), program: code, intents: [{ id: "save", fn: "save-to-itembank", op: WRITE, occurrences: ["n1.0"] }] }
          : { lang, kind: "value", digest: hex("b"), value: { items: [1, 2] } },
        errors: [],
        revision: REVISIONS[lang],
      }),
      preflight: async ({ lang, stage, code }) => ({
        manifest: {
          stage,
          lang,
          sourceDigest: canonicalDigest(code),
          programDigest: hex("c"),
          optionsDigest: hex("d"),
          revision: REVISIONS[lang],
          imageDigest: IMAGES[lang],
          registryVersion: lang === "0176" ? REGISTRY_VERSION : 0,
          requiredFunctions: lang === "0176" ? ["init", "save-to-itembank"] : [],
        },
      }),
      interpret: async ({ model }) => ({ data: model.value, errors: [] }),
      start: async ({ input, commandSession }) => {
        const payload = input.data;
        await policy.commandBind({ caller: L0176, sessionToken: commandSession, occurrenceId: "n1.0", intentId: "save", args: JSON.stringify(payload), argd: argsDigest(payload) });
        const { executionToken } = await policy.mint({ caller: L0176, sessionToken: commandSession, fn: "save-to-itembank", op: WRITE, occurrenceId: "n1.0", argsDigest: argsDigest(payload) });
        const outcome = await execute({ executionToken, payload });
        return { data: { count: outcome.result.saved.items.length }, errors: [], occurrences: { save: ["n1.0"] } };
      },
    };
    const http = client(url);
    const run = buildCommandWorker({ policy: http, taskStorer, language, artifactStorer: buildMemoryArtifactStorer(), worker: "api-1", setInterval: () => null, clearInterval: () => {}, log: () => {} });
    const eligibleD = buildChainEligibility({ preflight: language.preflight, baseUrlFor: language.baseUrlFor, env: ENV_D });
    const bridge = buildCommandBridge({ eligible: eligibleD, getRunner: () => ({ policy: http, run, worker: "api-1" }), compileEnvelope: async () => { throw new Error("no legacy compile"); }, env: ENV_D, log: () => {} });
    // Only what verification reaches; the rest of the data api is unused here.
    const dataApi = buildDataApi(/** @type {any} */ ({
      compile: async () => { throw new Error("no compile: verification must not run the chain"); },
      interpreter: { model: language.model, interpret: async () => { throw new Error("no interpretation during verification"); } },
      getInterpreterLanguages: () => new Set(["0176", "0000"]),
      getLanguageGenerations: () => ({}),
      commandBridge: bridge,
    }));
    return { policy: http, commandStore, received, executions, provider, run, eligible: eligibleD, dataApi };
  };

  it("verification runs nothing; the outbox's write executes once; a replayed wake executes nothing", async () => {
    const { policy, commandStore, received, executions, provider, run, eligible: eligibleD, dataApi } = await setup();
    const auth = { uid: OWNER };
    const authToken = `user:${OWNER}`;
    const compileStorer = { get: async () => null, create: async () => {} };

    // 1. Verification, as the console does it: GET /data with no connection,
    // refused connection-required; then GET /model for every stage.
    const read = await dataApi.get(/** @type {any} */ ({ taskStorer, compileStorer, id: CHAIN, auth, authToken, read: true }));
    expect(read.errors).toEqual([expect.objectContaining({ code: "connection-required", recovery: { action: "none", operation: null } })]);
    const stages = [];
    for (let stage = 0; stage < 2; stage++) stages.push(await dataApi.model({ taskStorer, id: CHAIN, stage, auth, authToken }));
    expect(stages.map(s => [s.available, s.stage, s.stageCount, s.kind, s.errors])).toEqual([[true, 0, 2, "plan", []], [true, 1, 2, "value", []]]);
    // Nothing was executed, allocated or asked of Policy.
    expect(executions).toEqual([]);
    expect(provider).toEqual([]);
    expect(commandStore.commands.size).toBe(0);
    expect(received).toEqual([]);

    // 2. The outbox: POST /command, version 2, through the connection, with the effect's key.
    const app = express();
    app.use(express.json());
    app.use(buildHttpHandler(buildInstallationIdentity({ registry: REGISTRY, env: { INSTALLATION_IDENTITY_LENIENT: "1" }, verifyIdToken, log: () => {} }).middleware));
    app.use((/** @type {any} */ req, _res, next) => { req.auth = { context: { uid: OWNER } }; next(); });
    const wakeLines = [];
    const held = heldWake({ policy, run, log: line => wakeLines.push(JSON.parse(line)) });
    app.use("/command", buildCommandRouter({ taskStorer, policy, run, worker: "api-1", env: ENV_D, eligible: eligibleD, wake: held.wake }));
    const res = await request(app).post("/command").set("authorization", `Bearer ${authToken}`).set(COMMAND_VERSION_HEADER, String(NONBLOCKING_VERSION))
      .send({ id: CHAIN, connectionId: "conn-1", idempotencyKey: "save:generated" });
    expect(res.status).toBe(202);
    const { commandId } = res.body.data;
    expect(executions).toEqual([]);

    // 3. The wake runs it: exactly one execution, which writes once.
    const target = held.targets.length;
    expect(target).toBe(1);
    expect(await held.release()).toEqual(["ran"]);
    expect(executions).toHaveLength(1);
    expect(provider).toHaveLength(1);
    expect(commandStore.commands.get(commandId)).toMatchObject({ status: "completed", dispatch: { state: "claimed" } });
    const status = await request(app).get(`/command/${encodeURIComponent(commandId)}`).set("authorization", `Bearer ${authToken}`);
    expect(status.body.data).toMatchObject({ commandId, outcome: "completed" });

    // 4. A replayed wake for the same command, even after its owner's lease
    // has expired: Policy refuses the takeover of a settled command, so the
    // worker never runs it again and no execution reaches the Broker stand-in.
    const record = commandStore.commands.get(commandId);
    commandStore.commands.set(commandId, { ...record, owner: { ...record.owner, leaseExpiresAt: 0 } });
    held.wake({ commandId, generation: record.owner.generation, owned: false });
    expect(await held.release()).toEqual(["skipped"]);
    expect(wakeLines.at(-1)).toMatchObject({ event: "command-wake", commandId, outcome: "skipped", reason: "command-finished" });
    // And the worker itself, run again for the command at its generation (as
    // a duplicate delivery would): the recorded outcome, no execution.
    expect(await run({ commandId, generation: record.owner.generation })).toMatchObject({ status: "completed" });
    expect(executions).toHaveLength(1);
    expect(provider).toHaveLength(1);
    expect(commandStore.commands.get(commandId)).toMatchObject({ status: "completed", owner: { generation: record.owner.generation } });
  });
});
