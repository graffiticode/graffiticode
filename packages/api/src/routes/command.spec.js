// POST /command and GET /command/:id (B5 slice 5, D1): the key is required, a
// new key needs COMMANDS_LNNNN on, an existing command is served whatever the
// flag says, a legacy key answers with its protocol, and the run's outcome is
// what the caller gets.
import express from "express";
import request from "supertest";
import { buildCommandRouter, commandVersionOf, COMMAND_VERSION_HEADER, DEFAULT_COMMAND_VERSION } from "./command.js";
import { PolicyRefused, PolicyUnavailable } from "../commands/policy-commands.js";
import { buildChainEligibility, buildEligibility } from "../commands/bridge.js";
import { INTERPRETER_DECLARATIONS } from "@graffiticode/common/interpreter-manifest";
import { buildChainAdmission, PreflightRefused, PreflightUnavailable } from "../admission.js";

const UID = "0xuser";
const TASKS = [{ lang: "0176", code: { root: "save" } }];

let calls;
let policy;
let runs;
const build = env => {
  const app = express();
  app.use(express.json());
  app.use((/** @type {any} */ req, _res, next) => {
    req.auth = req.get("authorization") ? { context: { uid: UID } } : { context: null };
    next();
  });
  const taskStorer = { get: async () => TASKS, create: async () => "task-data" };
  app.use("/command", buildCommandRouter({ taskStorer, policy, run: async args => { runs.push(args); return { commandId: args.commandId, status: "completed", result: { state: "available" } }; }, worker: "w1", env }));
  return app;
};

beforeEach(() => {
  calls = [];
  runs = [];
  policy = {
    allocate: async args => { calls.push(["allocate", args]); return { protocol: "command", commandId: "c:1", generation: 1, owned: true, status: "pending", leaseExpiresAt: Date.now() + 60_000 }; },
    get: async args => { calls.push(["get", args]); throw new PolicyRefused("command-not-found"); },
    lease: async args => { calls.push(["lease", args]); return { generation: 2 }; },
  };
});

/** @type {(app: any, body: object, headers?: Record<string, string>) => any} */
const post = (app, body, headers = { authorization: "Bearer t" }) => request(app).post("/command").set(headers).send(body);
const BODY = { id: "task-save", connectionId: "conn-1", idempotencyKey: "job-1" };

describe("POST /command", () => {
  it("allocates, runs, and answers the outcome with a status URL", async () => {
    const res = await post(build({ COMMANDS_L0176: "on" }), BODY);
    expect(res.status).toBe(200);
    expect(res.body.data).toEqual({ commandId: "c:1", outcome: "completed", result: "available", statusUrl: "/command/c%3A1" });
    expect(calls[0][1]).toMatchObject({ connectionId: "conn-1", idempotencyKey: "job-1", lang: "0176", worker: "w1" });
    expect(JSON.parse(calls[0][1].request)).toEqual({ id: "task-save", connectionId: "conn-1", options: {} });
    expect(runs).toEqual([{ commandId: "c:1", generation: 1 }]);
  });

  it("requires a signed-in user, a connection and a key", async () => {
    const app = build({ COMMANDS_L0176: "on" });
    expect((await post(app, BODY, {})).status).toBe(401);
    expect((await post(app, { ...BODY, idempotencyKey: undefined })).status).toBe(400);
    expect((await post(app, { ...BODY, connectionId: undefined })).status).toBe(400);
    expect(calls).toEqual([]);
  });

  it("asks only for the key's protocol while the flag is off: a new key is refused, an existing command served", async () => {
    const off = build({});
    policy.allocate = async args => { calls.push(["allocate", args]); return { protocol: "none" }; };
    const refused = await post(off, BODY);
    expect([refused.status, refused.body.error.reason]).toEqual([409, "commands-not-enabled"]);
    expect(calls[0][1].create).toBe(false);
    policy.allocate = async () => ({ protocol: "command", commandId: "c:1", generation: 1, owned: false, status: "completed", result: { state: "available" }, leaseExpiresAt: 0 });
    const served = await post(off, BODY);
    expect(served.status).toBe(200);
    expect(served.body.data.outcome).toBe("completed");
    expect(runs).toEqual([]);
  });

  it("refuses a chain with a flagged stage but no write, as a read with nothing to command", async () => {
    const app = express();
    app.use(express.json());
    app.use((/** @type {any} */ req, _res, next) => { req.auth = { context: { uid: UID } }; next(); });
    policy.allocate = async args => { calls.push(["allocate", args]); return { protocol: "none" }; };
    app.use("/command", buildCommandRouter({ taskStorer: { get: async () => TASKS, create: async () => "task-data" }, policy, run: async () => ({}), worker: "w1", env: { COMMANDS_L0176: "on" }, eligible: async () => false }));
    const res = await post(app, BODY);
    expect([res.status, res.body.error.reason]).toEqual([409, "no-effects"]);
    expect(calls[0][1].create).toBe(false);
    expect(runs).toEqual([]);
  });

  it("serves a key the legacy path holds by that path, as a command outcome, whatever the flag", async () => {
    policy.allocate = async () => ({ protocol: "legacy", invocationId: "inv-1", seq: 1 });
    const legacyCalls = [];
    const legacy = async args => { legacyCalls.push(args); return { data: { saved: 1 }, errors: [], effects: [{ status: "succeeded" }] }; };
    for (const env of [{ COMMANDS_L0176: "on" }, {}]) {
      const app = express();
      app.use(express.json());
      app.use((/** @type {any} */ req, _res, next) => { req.auth = { context: { uid: UID } }; next(); });
      app.use("/command", buildCommandRouter({ taskStorer: { get: async () => TASKS, create: async () => "task-data" }, policy, run: async () => ({}), worker: "w1", env, legacy }));
      const res = await post(app, BODY);
      expect(res.body.data).toEqual({ protocol: "legacy", invocationId: "inv-1", outcome: "completed", result: "available", data: { saved: 1 } });
    }
    expect(legacyCalls[0]).toMatchObject({ id: "task-save", connectionId: "conn-1", idempotencyKey: "job-1" });
    expect(runs).toEqual([]);
  });

  it("answers pending for a command another worker holds, and takes over one whose lease expired", async () => {
    policy.allocate = async () => ({ protocol: "command", commandId: "c:1", generation: 1, owned: false, status: "pending", leaseExpiresAt: Date.now() + 60_000 });
    const app = build({ COMMANDS_L0176: "on" });
    expect((await post(app, BODY)).body.data.outcome).toBe("pending");
    expect(runs).toEqual([]);
    policy.allocate = async () => ({ protocol: "command", commandId: "c:1", generation: 1, owned: false, status: "pending", leaseExpiresAt: Date.now() - 1 });
    expect((await post(app, BODY)).body.data.outcome).toBe("completed");
    expect(runs).toEqual([{ commandId: "c:1", generation: 2 }]);
  });

  it("passes a conflicting key's refusal through", async () => {
    policy.allocate = async () => { throw new PolicyRefused("idempotency-key-reused"); };
    const res = await post(build({ COMMANDS_L0176: "on" }), BODY);
    expect(res.status).toBe(409);
    expect(res.body.error.reason).toBe("idempotency-key-reused");
  });
});

describe("GET /command/:id", () => {
  it("reads the command for its user", async () => {
    policy.get = async ({ commandId }) => ({ commandId, status: "partial", result: { state: "unavailable" } });
    const res = await request(build({})).get("/command/c%3A1").set({ authorization: "Bearer t" });
    expect(res.body.data).toEqual({ commandId: "c:1", outcome: "partial", result: "unavailable", statusUrl: "/command/c%3A1" });
  });

  it("says why a command whose admission was refused failed", async () => {
    policy.get = async ({ commandId }) => ({ commandId, status: "failed", result: { state: "none" }, admissionRefusal: { reason: "not-granted", at: "2026-11-10T00:00:00Z" } });
    const res = await request(build({})).get("/command/c%3A1").set({ authorization: "Bearer t" });
    expect(res.body.data).toEqual({ commandId: "c:1", outcome: "failed", result: "none", statusUrl: "/command/c%3A1", reason: "not-granted" });
  });

  // Error handling PR 2f: why it failed, and why it waits, in the public
  // shape, with recovery from its recorded status.
  it("says why a finished command didn't complete, with only allowlisted fields", async () => {
    policy.get = async ({ commandId }) => ({
      commandId,
      status: "uncertain",
      result: { state: "unavailable" },
      failure: { stage: "s0", reason: "compile-response-lost", category: "unavailable", phase: "start", generation: 2, at: "2026-11-30T00:00:00Z", message: "SENTINEL upstream" },
    });
    const res = await request(build({})).get("/command/c%3A1").set({ authorization: "Bearer t" });
    expect(res.body.data.failure).toEqual({
      version: 1,
      reason: "compile-response-lost",
      category: "unavailable",
      message: "The service couldn't handle the request now.",
      // Uncertain: reconciled from receipts, never sent again.
      recovery: { action: "reconcile", operation: "write" },
      stage: "s0",
      phase: "start",
      at: "2026-11-30T00:00:00Z",
    });
    expect(JSON.stringify(res.body)).not.toContain("SENTINEL");
    expect(res.body.data).not.toHaveProperty("pendingReason");
  });

  // Review of #518: a failed command is terminal, so its key is never the
  // way forward; one still pending is read again.
  it("never tells a failed command's caller to send the same key again", async () => {
    policy.get = async ({ commandId }) => ({
      commandId,
      status: "failed",
      result: { state: "none" },
      failure: { stage: "s0", reason: "compile-not-sent", category: "unavailable", phase: "start", generation: 1, at: "2026-12-03T00:00:00Z" },
    });
    const res = await request(build({})).get("/command/c%3A1").set({ authorization: "Bearer t" });
    expect(res.body.data.failure).toMatchObject({ reason: "compile-not-sent", recovery: { action: "none", operation: "write" } });
  });

  it("tells a pending command's caller whose call wasn't sent to read it again", async () => {
    policy.get = async ({ commandId }) => ({
      commandId,
      status: "pending",
      result: { state: "none" },
      pendingReason: { stage: "s0", reason: "compile-not-sent", category: "unavailable", phase: "start", attempt: 1, generation: 1, at: "2026-12-03T00:00:00Z" },
    });
    const res = await request(build({})).get("/command/c%3A1").set({ authorization: "Bearer t" });
    expect(res.body.data.pendingReason).toMatchObject({ reason: "compile-not-sent", recovery: { action: "read-existing", operation: "write" } });
  });

  it("says why a pending command waits, and to read it again", async () => {
    policy.get = async ({ commandId }) => ({
      commandId,
      status: "pending",
      result: { state: "none" },
      pendingReason: { stage: "s1", reason: "preflight-unavailable", category: "unavailable", phase: "preflight", attempt: 3, generation: 4, at: "2026-11-30T00:00:00Z" },
    });
    const res = await request(build({})).get("/command/c%3A1").set({ authorization: "Bearer t" });
    expect(res.body.data.pendingReason).toEqual({
      version: 1,
      reason: "preflight-unavailable",
      category: "unavailable",
      message: "The service couldn't handle the request now.",
      recovery: { action: "read-existing", operation: "write" },
      stage: "s1",
      phase: "preflight",
      attempt: 3,
      at: "2026-11-30T00:00:00Z",
    });
    expect(res.body.data).not.toHaveProperty("failure");
  });

  it("reports an unregistered recorded reason as null, and neither field for an older record", async () => {
    policy.get = async ({ commandId }) => ({ commandId, status: "failed", result: { state: "none" }, failure: { stage: null, reason: "some-policy-reason", category: "permission", phase: "admission" } });
    const failed = await request(build({})).get("/command/c%3A1").set({ authorization: "Bearer t" });
    expect(failed.body.data.failure).toMatchObject({ reason: null, category: "permission", phase: "admission", recovery: { action: "none" } });
    expect(failed.body.data.failure).not.toHaveProperty("stage");
    policy.get = async ({ commandId }) => ({ commandId, status: "pending", result: { state: "none" } });
    const older = await request(build({})).get("/command/c%3A1").set({ authorization: "Bearer t" });
    expect(older.body.data).toEqual({ commandId: "c:1", outcome: "pending", result: "none", statusUrl: "/command/c%3A1" });
  });

  it("answers 404 for another user's or an unknown command", async () => {
    const res = await request(build({})).get("/command/c%3A9").set({ authorization: "Bearer t" });
    expect(res.status).toBe(404);
  });
});

// C5 (COMMAND_SCOPES=on): a command may name no connection when none of its
// writes needs one; the whole chain decides; a signed-in user is still
// required (an anonymous capture runs through the compile bridge only).
describe("POST /command with COMMAND_SCOPES", () => {
  const ENV = { COMMANDS_L0013: "on", COMMANDS_L0176: "on", COMMAND_SCOPES: "on" };
  const REQUIRED = { snap: ["snap"], save: ["init", "save-to-itembank"], data: [] };
  const chainOf = roots => roots.map(root => ({ lang: root === "snap" ? "0013" : root === "save" ? "0176" : "0000", code: { root } }));
  /** @type {(tasks: object[], env?: Record<string, string>) => any} */
  const app = (tasks, env = ENV) => {
    const a = express();
    a.use(express.json());
    a.use((/** @type {any} */ req, _res, next) => { req.auth = req.get("authorization") ? { context: { uid: UID } } : { context: null }; next(); });
    const eligible = buildChainEligibility({ preflight: async ({ code }) => ({ manifest: { requiredFunctions: REQUIRED[code.root] } }), baseUrlFor: async lang => `https://${lang}`, env });
    a.use("/command", buildCommandRouter({ taskStorer: { get: async () => tasks, create: async () => "task-data" }, policy, run: async args => { runs.push(args); return { commandId: args.commandId, status: "pending" }; }, worker: "w1", env, eligible }));
    return a;
  };
  const CONNECTIONLESS = { id: "task-chain", idempotencyKey: "snap:1" };
  // With COMMAND_SCOPES the key is looked up (create: false) before anything
  // else: by default nothing holds it, and a create allocates.
  const fresh = () => { policy.allocate = async args => { calls.push(["allocate", args]); return args.create ? { protocol: "command", commandId: "c:1", generation: 1, owned: true, status: "pending", leaseExpiresAt: Date.now() + 60_000 } : { protocol: "none" }; }; };
  beforeEach(fresh);

  it("allocates an L0000 head over an L0013 capture with no connection", async () => {
    const res = await post(app(chainOf(["data", "snap"])), CONNECTIONLESS);
    expect(res.status).toBe(200);
    expect(calls.map(([, a]) => a.create)).toEqual([false, true]);
    expect(calls[1][1]).toMatchObject({ connectionId: null, idempotencyKey: "snap:1", lang: "0000", create: true });
    expect(JSON.parse(calls[1][1].request)).toEqual({ id: "task-chain", connectionId: null, options: {} });
  });

  // A new key under a restriction: looked up (create: false), nothing
  // created, refused with the restriction.
  const nothingHeld = () => { policy.allocate = async args => { calls.push(["allocate", args]); return { protocol: "none" }; }; };

  it("refuses a mixed chain that needs a connection, creating nothing", async () => {
    nothingHeld();
    const res = await post(app(chainOf(["snap", "save"])), CONNECTIONLESS);
    expect([res.status, res.body.error.reason]).toEqual([400, "connection-required"]);
    expect(calls.map(([, a]) => a.create)).toEqual([false]);
    expect(runs).toEqual([]);
    // With its connection, it creates and runs.
    fresh();
    expect((await post(app(chainOf(["snap", "save"])), { ...CONNECTIONLESS, connectionId: "conn-1" })).status).toBe(200);
    expect(calls.at(-1)[1]).toMatchObject({ connectionId: "conn-1", create: true });
  });

  it("refuses a new key for a chain whose writes are only partly allowed", async () => {
    nothingHeld();
    const res = await post(app(chainOf(["snap", "save"]), { COMMANDS_L0013: "on", COMMAND_SCOPES: "on" }), { ...CONNECTIONLESS, connectionId: "conn-1" });
    expect([res.status, res.body.error.reason]).toEqual([403, "commands-not-enabled"]);
    expect(calls.map(([, a]) => a.create)).toEqual([false]);
  });

  // The owner's review of #417: L0013's commands turned off while L0176's
  // stay on must not strand the retry of a mixed command already run.
  it("serves the retry of a key that holds a command, whatever today's eligibility says", async () => {
    policy.allocate = async args => { calls.push(["allocate", args]); return { protocol: "command", commandId: "c:mixed", generation: 1, owned: false, reused: true, status: "completed", result: { state: "available" }, leaseExpiresAt: Date.now() + 60_000 }; };
    const res = await post(app(chainOf(["snap", "save"]), { COMMANDS_L0176: "on", COMMAND_SCOPES: "on" }), { ...CONNECTIONLESS, connectionId: "conn-1" });
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ commandId: "c:mixed", outcome: "completed" });
    expect(calls.map(([, a]) => a.create)).toEqual([false]);
    expect(runs).toEqual([]);
  });

  // The owner's second review of #417: a held key's retry never depends on
  // a compiler being reachable now.
  it("serves a held key's retry while the chain's compilers can't be preflighted", async () => {
    policy.allocate = async args => { calls.push(["allocate", args]); return { protocol: "command", commandId: "c:held", generation: 1, owned: false, reused: true, status: "completed", result: { state: "available" }, leaseExpiresAt: Date.now() + 60_000 }; };
    const a = express();
    a.use(express.json());
    a.use((/** @type {any} */ req, _res, next) => { req.auth = { context: { uid: UID } }; next(); });
    const down = async () => { throw new PreflightUnavailable("s0 unreachable"); };
    a.use("/command", buildCommandRouter({ taskStorer: { get: async () => chainOf(["snap", "save"]), create: async () => "task-data" }, policy, run: async () => { throw new Error("no run"); }, worker: "w1", env: ENV, eligible: down }));
    const res = await post(a, { ...CONNECTIONLESS, connectionId: "conn-1" });
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ commandId: "c:held", outcome: "completed" });
    expect(calls.map(([, x]) => x.create)).toEqual([false]);
  });

  // Error handling proposal, PR 1c: a preflight the compiler refused or
  // couldn't answer is a refusal at its category's status, never a 500.
  const refusingApp = eligible => {
    const a = express();
    a.use(express.json());
    a.use((/** @type {any} */ req, _res, next) => { req.auth = { context: { uid: UID } }; next(); });
    a.use("/command", buildCommandRouter({ taskStorer: { get: async () => chainOf(["snap"]), create: async () => "task-data" }, policy, run: async () => { throw new Error("no run"); }, worker: "w1", env: ENV, eligible }));
    return a;
  };
  it.each([
    [{ reason: "not-granted", category: "permission", status: 403 }, 403],
    [{ reason: "token-expired", category: "authentication", status: 401 }, 401],
    [{ reason: "preflight-refused", category: "malformed", status: 400 }, 400],
    [{ reason: "preflight-refused", category: "authentication", status: 401 }, 401],
    [{ reason: "preflight-refused", category: "unavailable", status: 429 }, 503],
    [{ reason: "some-unknown-reason", category: "unavailable", status: 403 }, 503],
  ])("answers a refused preflight (%j) at its category's status, with its reason", async (refusal, status) => {
    const res = await post(refusingApp(async () => { throw new PreflightRefused("refused", refusal); }), CONNECTIONLESS);
    expect(res.status).toBe(status);
    // The category read from the answer, never the reason's again (PR 2b
    // adds it to this body).
    expect(res.body.error).toMatchObject({ reason: refusal.reason, category: refusal.category });
    expect(runs).toEqual([]);
  });

  // Error handling PR 2b: a refusal's category, and the public fields beside
  // its unchanged ones.
  it("gives each refusal its category and the public fields", async () => {
    const noUser = express();
    noUser.use(express.json());
    noUser.use("/command", buildCommandRouter({ taskStorer: { get: async () => null, create: async () => "t" }, policy, run: async () => { throw new Error("no run"); }, worker: "w1", env: ENV }));
    const unsigned = await post(noUser, CONNECTIONLESS);
    expect(unsigned.status).toBe(401);
    expect(unsigned.body.error).toEqual({ code: 401, message: "command refused", reason: "no-user", category: "authentication", version: 1, recovery: { action: "reauthenticate", operation: null } });
    // A body-less preflight 400: malformed, as read; its fallback reason has
    // no recovery of its own.
    const refused = await post(refusingApp(async () => { throw new PreflightRefused("refused", { reason: "preflight-refused", category: "malformed", status: 400 }); }), CONNECTIONLESS);
    expect(refused.body.error).toMatchObject({ code: 400, reason: "preflight-refused", category: "malformed", version: 1, recovery: { action: "none", operation: null } });
    expect(refused.body.error).not.toHaveProperty("retryable");
    const unavailable = await post(refusingApp(async () => { throw new PreflightUnavailable("s0 unreachable"); }), CONNECTIONLESS);
    expect(unavailable.body.error).toMatchObject({ code: 503, reason: "preflight-unavailable", category: "unavailable", recovery: { action: "retry-same-key", operation: null } });
  });

  it("answers a preflight it couldn't get an identity token for as 503, not a 500", async () => {
    const admission = buildChainAdmission({
      policyUrl: "https://policy.example",
      idToken: async () => { throw new Error("metadata server unreachable"); },
      baseUrlFor: async lang => `https://${lang}`,
      fetch: /** @type {any} */ async () => { throw new Error("never fetched"); },
    });
    const eligible = buildChainEligibility({ preflight: admission.preflight, baseUrlFor: admission.baseUrlFor, env: ENV });
    const res = await post(refusingApp(eligible), CONNECTIONLESS);
    expect(res.status).toBe(503);
    expect(res.body.error).toMatchObject({ reason: "preflight-unavailable" });
    expect(runs).toEqual([]);
  });

  it("answers a preflight that couldn't be answered as 503 preflight-unavailable", async () => {
    const res = await post(refusingApp(async () => { throw new PreflightUnavailable("s0 unreachable"); }), CONNECTIONLESS);
    expect(res.status).toBe(503);
    expect(res.body.error).toMatchObject({ reason: "preflight-unavailable" });
  });

  it("still requires a signed-in user and a key, and a connection without COMMAND_SCOPES", async () => {
    expect((await post(app(chainOf(["snap"])), CONNECTIONLESS, {})).status).toBe(401);
    expect((await post(app(chainOf(["snap"])), { id: "task-chain" })).status).toBe(400);
    expect((await post(app(chainOf(["snap"]), { COMMANDS_L0013: "on" }), CONNECTIONLESS)).status).toBe(400);
    expect(calls).toEqual([]);
  });
});

// W1's capability preflight (execution observation plan; design §9): POST
// /command is implicitly `start`, so every write stage's language must
// declare it; new work that doesn't is refused before anything is allocated,
// and a key that holds a command still follows its binding.
describe("POST /command's capability preflight", () => {
  const withoutStart = lang => Object.freeze({ ...INTERPRETER_DECLARATIONS, [lang]: { ...INTERPRETER_DECLARATIONS[lang], operations: ["get"] } });
  const REQUIRED = { snap: ["snap"], save: ["init", "save-to-itembank"], data: [] };
  const chainOf = roots => roots.map(root => ({ lang: root === "snap" ? "0013" : root === "save" ? "0176" : "0000", code: { root } }));
  const preflight = async ({ code }) => ({ manifest: { requiredFunctions: REQUIRED[code.root] } });
  const baseUrlFor = async lang => `https://${lang}`;
  /** @type {(tasks: object[], env: Record<string, string>, declarations?: object) => any} */
  const app = (tasks, env, declarations = INTERPRETER_DECLARATIONS) => {
    const a = express();
    a.use(express.json());
    a.use((/** @type {any} */ req, _res, next) => { req.auth = { context: { uid: UID } }; next(); });
    const eligible = (env.COMMAND_SCOPES === "on" ? buildChainEligibility : buildEligibility)({ preflight, baseUrlFor, env });
    a.use("/command", buildCommandRouter({ taskStorer: { get: async () => tasks, create: async () => "task-data" }, policy, run: async args => { runs.push(args); return { commandId: args.commandId, status: "completed", result: { state: "available" } }; }, worker: "w1", env, eligible, declarations }));
    return a;
  };
  const BODY = { id: "task-chain", connectionId: "conn-1", idempotencyKey: "save:1" };
  const HELD = { protocol: "command", commandId: "c:held", generation: 1, owned: false, reused: true, status: "completed", result: { state: "available" }, leaseExpiresAt: Date.now() + 60_000 };
  const nothingHeld = () => { policy.allocate = async args => { calls.push(["allocate", args]); return args.create ? { protocol: "command", commandId: "c:1", generation: 1, owned: true, status: "pending", leaseExpiresAt: Date.now() + 60_000 } : { protocol: "none" }; }; };
  const held = () => { policy.allocate = async args => { calls.push(["allocate", args]); return HELD; }; };

  describe("with COMMAND_SCOPES (C5)", () => {
    const ENV = { COMMANDS_L0013: "on", COMMANDS_L0176: "on", COMMAND_SCOPES: "on" };

    it("refuses new work whose later write stage doesn't declare start: 400, malformed, naming the language and operation, nothing allocated", async () => {
      nothingHeld();
      const res = await post(app(chainOf(["data", "snap", "save"]), ENV, withoutStart("0176")), BODY);
      expect(res.status).toBe(400);
      expect(res.body.error).toMatchObject({ reason: "event-not-understood", category: "malformed", details: { lang: "0176", operation: "start" } });
      expect(res.body.error.recovery).toMatchObject({ action: "none" });
      expect(calls.map(([, a]) => a.create)).toEqual([false]);
      expect(runs).toEqual([]);
    });

    it("needs no start from an L0000 head that only wraps the write stages", async () => {
      nothingHeld();
      const res = await post(app(chainOf(["data", "snap", "save"]), ENV), BODY);
      expect(res.status).toBe(200);
      expect(calls.map(([, a]) => a.create)).toEqual([false, true]);
    });

    it("replays a key that holds a command after its language's declaration is removed", async () => {
      held();
      const res = await post(app(chainOf(["snap", "save"]), ENV, withoutStart("0176")), BODY);
      expect(res.status).toBe(200);
      expect(res.body.data).toMatchObject({ commandId: "c:held", outcome: "completed" });
      expect(calls.map(([, a]) => a.create)).toEqual([false]);
      expect(runs).toEqual([]);
    });
  });

  describe("in the C6 order (no COMMAND_SCOPES)", () => {
    const ENV = { COMMANDS_L0176: "on" };

    it("refuses a later write stage that doesn't declare start, with nothing created", async () => {
      nothingHeld();
      const res = await post(app(chainOf(["save", "data", "save"]), ENV, withoutStart("0176")), BODY);
      expect([res.status, res.body.error.reason]).toEqual([400, "event-not-understood"]);
      expect(calls.map(([, a]) => a.create)).toEqual([false]);
    });

    it("allocates once, as before W1, when there is no later write stage to scan; looks up first when there is", async () => {
      nothingHeld();
      expect((await post(app(chainOf(["data", "save"]), ENV), BODY)).status).toBe(200);
      expect(calls.map(([, a]) => a.create)).toEqual([true]);
      calls.length = 0;
      expect((await post(app(chainOf(["save", "data", "save"]), ENV), BODY)).status).toBe(200);
      expect(calls.map(([, a]) => a.create)).toEqual([false, true]);
    });

    // The owner's review of #577: a compiler past the first write that
    // can't be reached must not strand a key that holds a command.
    /** @type {(env: Record<string, string>) => any} */
    const laterDown = env => {
      const a = express();
      a.use(express.json());
      a.use((/** @type {any} */ req, _res, next) => { req.auth = { context: { uid: UID } }; next(); });
      const eligible = buildEligibility({ preflight: async args => { if (args.stage === "s2") throw new PreflightUnavailable("s2 unreachable"); return preflight(args); }, baseUrlFor, env });
      a.use("/command", buildCommandRouter({ taskStorer: { get: async () => chainOf(["save", "data", "save"]), create: async () => "task-data" }, policy, run: async args => { runs.push(args); return { commandId: args.commandId, status: "completed", result: { state: "available" } }; }, worker: "w1", env, eligible }));
      return a;
    };

    it("replays a held key while a later write stage's compiler is down, looking it up before that preflight", async () => {
      held();
      const res = await post(laterDown(ENV), BODY);
      expect(res.status).toBe(200);
      expect(res.body.data).toMatchObject({ commandId: "c:held", outcome: "completed" });
      expect(calls.map(([, a]) => a.create)).toEqual([false]);
      expect(runs).toEqual([]);
    });

    it("answers a new key 503 preflight-unavailable when a later write stage's compiler is down, creating nothing; a reused key its refusal", async () => {
      nothingHeld();
      const res = await post(laterDown(ENV), BODY);
      expect([res.status, res.body.error.reason]).toEqual([503, "preflight-unavailable"]);
      expect(calls.map(([, a]) => a.create)).toEqual([false]);
      policy.allocate = async () => { throw new PolicyRefused("idempotency-key-reused"); };
      const reused = await post(laterDown(ENV), BODY);
      expect([reused.status, reused.body.error.reason]).toEqual([409, "idempotency-key-reused"]);
    });

    it("replays a key that holds a command after the declaration is removed", async () => {
      held();
      const res = await post(app(chainOf(["data", "save"]), ENV, withoutStart("0176")), BODY);
      expect(res.status).toBe(200);
      expect(res.body.data).toMatchObject({ commandId: "c:held", outcome: "completed" });
      expect(runs).toEqual([]);
    });

    it("keeps the lookup's mismatch check: a key reused for another binding is refused as before", async () => {
      policy.allocate = async () => { throw new PolicyRefused("idempotency-key-reused"); };
      const res = await post(app(chainOf(["save"]), ENV, withoutStart("0176")), BODY);
      expect([res.status, res.body.error.reason]).toEqual([409, "idempotency-key-reused"]);
    });
  });
});

// The /command contract version (execution observation plan W1; design §9,
// "Versions"; docs/command.md).
describe("the /command contract version", () => {
  const app = () => build({ COMMANDS_L0176: "on" });

  it("reads only a supported plain decimal; no header is the documented default", () => {
    expect(COMMAND_VERSION_HEADER).toBe("X-Graffiticode-Command-Version");
    expect(DEFAULT_COMMAND_VERSION).toBe(1);
    expect(commandVersionOf(undefined)).toBe(1);
    expect(commandVersionOf("1")).toBe(1);
    for (const raw of ["2", "0", "01", "1.0", " 1", "1 ", "1, 1", "", "v1", "-1", "99999999999"]) expect(commandVersionOf(raw)).toBeNull();
    // A later version is served only once it is listed.
    expect(commandVersionOf("2", [1, 2])).toBe(2);
  });

  it("serves a request with no header as the default, and names it", async () => {
    const res = await post(app(), BODY);
    expect(res.status).toBe(200);
    expect(res.get(COMMAND_VERSION_HEADER)).toBe("1");
    expect(calls.map(([name]) => name)).toEqual(["allocate"]);
  });

  it("serves a request that names a supported version, and names it", async () => {
    const res = await post(app(), BODY, { authorization: "Bearer t", [COMMAND_VERSION_HEADER]: "1" });
    expect(res.status).toBe(200);
    expect(res.get(COMMAND_VERSION_HEADER)).toBe("1");
  });

  it("refuses an unsupported version before anything is read or allocated, never downgrading it", async () => {
    const res = await post(app(), BODY, { authorization: "Bearer t", [COMMAND_VERSION_HEADER]: "2" });
    expect(res.status).toBe(400);
    expect(res.body.error).toMatchObject({ reason: "command-version-unsupported", category: "malformed", details: { version: "2" } });
    expect(res.body.error.recovery).toMatchObject({ action: "none" });
    expect(res.get(COMMAND_VERSION_HEADER)).toBeUndefined();
    expect(res.get("Cache-Control")).toContain("no-store");
    expect(calls).toEqual([]);
    expect(runs).toEqual([]);
  });

  it("refuses a value that isn't a plain decimal, naming no version", async () => {
    for (const raw of ["01", "1.0", "", "v1"]) {
      const res = await post(app(), BODY, { authorization: "Bearer t", [COMMAND_VERSION_HEADER]: raw });
      expect([res.status, res.body.error.reason]).toEqual([400, "command-version-unsupported"]);
      expect(res.body.error.details).toBeUndefined();
    }
    expect(calls).toEqual([]);
  });

  it("refuses an unsupported version on every route, before the user, a lookup or a repair", async () => {
    const headers = { [COMMAND_VERSION_HEADER]: "2" };
    for (const res of [
      await request(app()).get("/command/c%3A1").set({ authorization: "Bearer t", ...headers }),
      await request(app()).post("/command/c%3A1/repair").set({ authorization: "Bearer t", ...headers }).send({ idempotencyKey: "r-1" }),
      await request(app()).post("/command/c%3A1/materialize").set({ authorization: "Bearer t", ...headers }),
      await request(app()).post("/command").set(headers).send(BODY),
    ]) {
      expect([res.status, res.body.error.reason]).toEqual([400, "command-version-unsupported"]);
    }
    expect(calls).toEqual([]);
  });
});

// Per-operation evidence (execution observation plan W1; commands/evidence.js):
// opt-in, after the user's own read, never answered empty.
describe("GET /command/:id?evidence=operations", () => {
  const AT = "2026-12-08T10:00:00.000Z";
  const STATE = { commandId: "c:1", kind: "command", status: "partial", admission: { stages: { s0: { intents: [{ id: "save:1", fn: "save-to-itembank", op: "learnosity.write-items" }] } } } };
  const RECORDS = {
    state: STATE,
    occurrences: { occurrences: [{ stage: "s0", occurrenceId: "a", intentId: "save:1" }, { stage: "s0", occurrenceId: "b", intentId: "save:1" }] },
    outcomes: { outcomes: [{ stage: "s0", occurrenceId: "a", outcome: "completed", source: "receipt", receipt: "inv/s0/a", final: true, reason: null, steps: ["items"], output: { secret: true }, at: AT }, { stage: "s0", occurrenceId: "b", outcome: "failed", source: "receipt", receipt: "inv/s0/b", final: true, reason: "provider-rejected", steps: [], at: AT }] },
    refusals: { refusals: [] },
    ledger: { ledger: [{ stage: "s0", occurrenceId: "b", commandId: "c:1", status: "pending", prior: "failed", repairId: "c:r1", claim: "admission", claimedAt: AT, attempts: [] }] },
  };
  const reads = [];
  beforeEach(() => {
    reads.length = 0;
    policy.get = async args => { calls.push(["get", args]); return { commandId: "c:1", status: "partial", result: { state: "unavailable" } }; };
    policy.read = async ({ commandId, what }) => { reads.push([commandId, what]); return RECORDS[what]; };
  });
  const get = query => request(build({})).get(`/command/c%3A1${query}`).set({ authorization: "Bearer t" });

  it("reads Policy exactly as before without the parameter", async () => {
    const res = await get("");
    expect(res.body.data).toEqual({ commandId: "c:1", outcome: "partial", result: "unavailable", statusUrl: "/command/c%3A1" });
    expect(calls.map(([name]) => name)).toEqual(["get"]);
    expect(reads).toEqual([]);
  });

  it("adds one row per occurrence, keeping the command's own outcome its recorded settlement", async () => {
    const res = await get("?evidence=operations");
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ commandId: "c:1", outcome: "partial", result: "unavailable", statusUrl: "/command/c%3A1" });
    expect(res.body.data.operations.map(r => [r.occurrenceId, r.outcome, r.ledger?.status ?? null])).toEqual([["a", "completed", null], ["b", "failed", "pending"]]);
    expect(res.body.data.operations[1].recorded.reason).toBe("provider-rejected");
    expect(JSON.stringify(res.body)).not.toMatch(/secret/);
    expect(reads.map(([, what]) => what).sort()).toEqual(["ledger", "occurrences", "outcomes", "refusals", "state"]);
    expect(res.get("Cache-Control")).toContain("no-store");
  });

  it("names the original of a repair", async () => {
    policy.read = async ({ what }) => (what === "state" ? { ...STATE, commandId: "c:r1", kind: "repair", repairOf: "c:1" } : RECORDS[what]);
    const res = await get("?evidence=operations");
    expect(res.body.data.repairOf).toBe("c:1");
    // Only the ledger entries this repair holds.
    expect(res.body.data.operations.find(r => r.occurrenceId === "b").ledger).toMatchObject({ repairId: "c:r1" });
  });

  it("refuses an empty, repeated or unknown selection with 400, before any Policy read", async () => {
    for (const query of ["?evidence=", "?evidence=operations&evidence=operations", "?evidence=generations", "?evidence[]=operations"]) {
      const res = await get(query);
      expect(res.status).toBe(400);
    }
    expect(calls).toEqual([]);
    expect(reads).toEqual([]);
  });

  it("answers another user's, or an unknown, command 404 before any service read", async () => {
    policy.get = async () => { throw new PolicyRefused("command-not-found"); };
    const res = await get("?evidence=operations");
    expect([res.status, res.body.error.reason]).toEqual([404, "command-not-found"]);
    expect(reads).toEqual([]);
  });

  it("fails the request, never answering empty evidence, when an evidence read fails", async () => {
    policy.read = async ({ what }) => { if (what === "ledger") throw new PolicyRefused("bad-request"); return RECORDS[what]; };
    const refused = await get("?evidence=operations");
    expect([refused.status, refused.body.error.reason]).toEqual([503, "policy-unavailable"]);
    expect(refused.body.error.recovery).toMatchObject({ action: "retry-same-key" });
    expect(refused.body.data ?? null).toBeNull();
    policy.read = async ({ what }) => { if (what === "outcomes") throw new PolicyUnavailable("policy-unavailable"); return RECORDS[what]; };
    const unavailable = await get("?evidence=operations");
    expect(unavailable.status).toBe(503);
    expect(unavailable.body.data ?? null).toBeNull();
    policy.read = async ({ what }) => (what === "refusals" ? {} : RECORDS[what]);
    const malformed = await get("?evidence=operations");
    expect(malformed.status).toBe(503);
  });
});
