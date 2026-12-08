// The compile-to-command bridge and its one eligibility rule (C6 slice 2,
// docs/c6-l0176-commands-plan.md §4, decisions 5 and 7).
import { buildEligibility, buildChainEligibility, buildCompileEnvelope, buildCommandBridge, commandOnlyChain, completeStages, connectionRequired, eligibilityOf, isWriteFunction, keyKindOf, undeclaredStart } from "./bridge.js";
import { INTERPRETER_DECLARATIONS } from "@graffiticode/common/interpreter-manifest";
import { PolicyRefused } from "./policy-commands.js";
import { PreflightRefused, PreflightUnavailable } from "../admission.js";

const SAVE = { lang: "0176", code: { root: "save" } };
const PREVIEW = { lang: "0176", code: { root: "preview" } };
const DATA = { lang: "0000", code: { root: "data" } };
// What each stage's preflight reports it requires.
const REQUIRED = { save: ["init", "save-to-itembank"], preview: ["init"], data: [], snap: ["snap"], render: [] };
const preflight = async ({ code }) => ({ manifest: { requiredFunctions: REQUIRED[code.root] } });
const baseUrlFor = async lang => `https://svc-${lang}`;

describe("eligibility", () => {
  const on = buildEligibility({ preflight, baseUrlFor, env: { COMMANDS_L0176: "on" } });
  const off = buildEligibility({ preflight, baseUrlFor, env: {} });

  it("is a flagged stage that writes", async () => {
    expect(await on([SAVE, DATA])).toEqual({ lang: "0176", writes: null, stages: [{ stage: "s0", lang: "0176" }], rest: null });
    expect(await off([SAVE, DATA])).toBe(false);
  });

  it("keeps a connection preview, with no save, off commands", async () => {
    expect(await on([PREVIEW, DATA])).toBe(false);
  });

  it("is the same for a chain headed by another language", async () => {
    // L0000 head, L0176 save below it: eligible when L0176's flag is on, not otherwise.
    expect(await on([DATA, SAVE])).toEqual({ lang: "0176", writes: null, stages: [{ stage: "s1", lang: "0176" }], rest: null });
    expect(await off([DATA, SAVE])).toBe(false);
  });

  it("never preflights an unflagged stage, and can't decide when a flagged one can't be preflighted", async () => {
    let asked = 0;
    const counting = buildEligibility({ preflight: async args => { asked++; return preflight(args); }, baseUrlFor, env: {} });
    await counting([SAVE, DATA]);
    expect(asked).toBe(0);
    const down = buildEligibility({ preflight: async () => { throw new PreflightUnavailable("s0 unreachable"); }, baseUrlFor, env: { COMMANDS_L0176: "on" } });
    await expect(down([SAVE])).rejects.toBeInstanceOf(PreflightUnavailable);
  });

  it("stops at the first write, as before, and scans the rest only when asked, for the capability preflight (W1)", async () => {
    const asked = [];
    const counting = buildEligibility({ preflight: async args => { asked.push(args.stage); return preflight(args); }, baseUrlFor, env: { COMMANDS_L0176: "on" } });
    const verdict = await counting([SAVE, DATA, SAVE]);
    // Its verdict is unchanged: the first write's language, from the first write's preflight alone.
    expect(verdict).toMatchObject({ lang: "0176", writes: null, stages: [{ stage: "s0", lang: "0176" }] });
    expect(eligibilityOf(verdict).lang).toBe("0176");
    expect(asked).toEqual(["s0"]);
    // Every flagged write stage, once asked.
    expect((await completeStages(verdict)).stages).toEqual([{ stage: "s0", lang: "0176" }, { stage: "s2", lang: "0176" }]);
    expect(asked).toEqual(["s0", "s2"]);
  });

  it("reads writes from the registry", () => {
    expect(isWriteFunction("0176", "save-to-itembank")).toBe(true);
    expect(isWriteFunction("L0176", "init")).toBe(false);
    expect(isWriteFunction("0000", "anything")).toBe(false);
  });
});

describe("the compile envelope", () => {
  const records = over => ({
    state: { commandId: "c:1", status: "completed", result: { state: "available" }, admission: { stages: { s0: { intents: [{ id: "save:21", fn: "save-to-itembank", op: "learnosity.write-items" }] } } }, ...over.state },
    occurrences: over.occurrences ?? [{ stage: "s0", occurrenceId: "x:a", intentId: "save:21" }],
    outcomes: over.outcomes ?? [{ stage: "s0", occurrenceId: "x:a", outcome: "completed", steps: ["questions", "items"] }],
    refusals: over.refusals ?? [],
    result: { text: "{\"type\":\"items\",\"data\":{\"itemBank\":{\"saved\":true}}}" },
  });
  const policyOf = r => ({ read: async ({ what }) => (what === "state" ? r.state : { [what]: r[what] }) });

  it("answers a completed command with its result and its writes, as a compile does", async () => {
    const envelope = await buildCompileEnvelope({ policy: policyOf(records({})) })({ state: { commandId: "c:1" }, reused: false });
    expect(envelope).toEqual({
      data: { type: "items", data: { itemBank: { saved: true } } },
      errors: [],
      effects: [{ fn: "save-to-itembank", op: "learnosity.write-items", status: "succeeded", steps: ["questions", "items"], stage: "s0" }],
      command: { commandId: "c:1", outcome: "completed", statusUrl: "/command/c%3A1" },
    });
  });

  it("reports a retry's writes as replayed", async () => {
    const envelope = await buildCompileEnvelope({ policy: policyOf(records({})) })({ state: { commandId: "c:1" }, reused: true });
    expect(envelope.effects[0].replayed).toBe(true);
  });

  it("answers a partial command with an error, its refused save failed, and no data without a result", async () => {
    const r = records({
      state: { status: "partial", result: { state: "unavailable" } },
      refusals: [{ stage: "s0", occurrenceId: "x:b", intentId: "save:21", reason: "bounds-exceeded" }],
    });
    const envelope = await buildCompileEnvelope({ policy: policyOf(r) })({ state: { commandId: "c:1" }, reused: false });
    expect(envelope.data).toBeUndefined();
    // Its recorded status decides what may be done next (error handling 2b).
    expect(envelope.errors[0]).toMatchObject({ code: "command-not-completed", recovery: { action: "read-existing", operation: null } });
    expect(envelope.effects.map(e => [e.status, e.reason])).toEqual([["succeeded", undefined], ["failed", "bounds-exceeded"]]);
  });

  it("takes an incomplete command's recovery from its recorded status", async () => {
    for (const [status, action] of [["uncertain", "reconcile"], ["partial", "read-existing"], ["pending", "read-existing"]]) {
      const envelope = await buildCompileEnvelope({ policy: policyOf(records({ state: { status, result: { state: "unavailable" } } })) })({ state: { commandId: "c:1" }, reused: false });
      expect([status, envelope.errors[0].recovery]).toEqual([status, { action, operation: null }]);
    }
    // A refused admission (failed: nothing ran) leaves it to the reason.
    const refused = records({ state: { status: "failed", result: { state: "none" }, admission: null, admissionRefusal: { reason: "not-granted" } }, occurrences: [], outcomes: [] });
    const envelope = await buildCompileEnvelope({ policy: policyOf(refused) })({ state: { commandId: "c:1" }, reused: false });
    expect(envelope.errors[0].recovery).toEqual({ action: "change-connection", operation: null });
  });

  it("answers a refused admission with its reason, as a legacy compile's refusal did", async () => {
    const r = records({
      state: { status: "failed", result: { state: "none" }, admission: null, admissionRefusal: { reason: "not-granted", at: "2026-11-10T00:00:00Z" } },
      occurrences: [],
      outcomes: [],
    });
    const envelope = await buildCompileEnvelope({ policy: policyOf(r) })({ state: { commandId: "c:1" }, reused: false });
    expect(envelope.data).toBeUndefined();
    expect(envelope.effects).toEqual([]);
    expect(envelope.errors).toEqual([expect.objectContaining({ message: "Error: permission denied (not-granted)", code: "not-granted" })]);
    expect(envelope.command).toEqual({ commandId: "c:1", outcome: "failed", statusUrl: "/command/c%3A1" });
  });

  it("maps an uncertain write, and a bound occurrence with no outcome, to uncertain", async () => {
    const r = records({ state: { status: "uncertain", result: { state: "unavailable" } }, outcomes: [] });
    const envelope = await buildCompileEnvelope({ policy: policyOf(r) })({ state: { commandId: "c:1" }, reused: false });
    expect(envelope.effects[0].status).toBe("uncertain");
  });
});

describe("the bridge", () => {
  const runner = over => ({
    policy: { allocate: async () => ({ protocol: "command", commandId: "c:1", generation: 1, owned: true }), lease: async () => ({}), ...over },
    run: async ({ commandId }) => ({ commandId, status: "completed" }),
    worker: "w1",
  });
  const args = { tasks: [SAVE, DATA], id: "chain", authToken: "t", connectionId: "conn-1", options: {}, idempotencyKey: null };
  const compileEnvelope = async ran => ({ errors: [], effects: [], ran });

  it("leaves an ineligible chain, and a legacy key, to compile as today", async () => {
    expect(await buildCommandBridge({ eligible: async () => false, getRunner: () => runner(), compileEnvelope })(args)).toBeNull();
    const legacy = runner({ allocate: async () => ({ protocol: "legacy", invocationId: "inv-1" }) });
    expect(await buildCommandBridge({ eligible: async () => "0176", getRunner: () => legacy, compileEnvelope })(args)).toBeNull();
  });

  it("runs an eligible compile as a command, with the caller's key or a fresh one", async () => {
    const keys = [];
    const r = runner({ allocate: async a => { keys.push([a.idempotencyKey, a.create]); return { protocol: "command", commandId: "c:1", generation: 1, owned: true }; } });
    const bridge = buildCommandBridge({ eligible: async () => "0176", getRunner: () => r, compileEnvelope, newKey: () => "bridge:fresh" });
    expect((await bridge(args)).ran.protocol).toBe("command");
    await bridge({ ...args, idempotencyKey: "save:abc" });
    expect(keys).toEqual([["bridge:fresh", true], ["save:abc", true]]);
  });

  it("logs one telemetry line per bridged compile: language, outcome, key kind and client", async () => {
    const lines = [];
    const bridge = buildCommandBridge({ eligible: async () => "0176", getRunner: () => runner(), compileEnvelope, log: line => lines.push(line), env: {} });
    await bridge({ ...args, idempotencyKey: "save:abc", client: "graffiticode-console" });
    await bridge(args);
    expect(lines.map(l => JSON.parse(l.replace(/^bridge /, "")))).toEqual([
      { lang: "0176", outcome: "completed", keyKind: "save", client: "graffiticode-console" },
      { lang: "0176", outcome: "completed", keyKind: "generated", client: null },
    ]);
    expect(await buildCommandBridge({ eligible: async () => false, getRunner: () => runner(), compileEnvelope, log: line => lines.push(line) })(args)).toBeNull();
    expect(lines).toHaveLength(2);
  });

  it("names the kind of key without the key", () => {
    expect(["save:x", "recompile:y", "canary:r:save", "c6-drive:r:1", "job-1", null].map(keyKindOf))
      .toEqual(["save", "recompile", "canary", "c6-drive", "other", "generated"]);
  });

  describe("retired (BRIDGE_L0176=off)", () => {
    const env = { BRIDGE_L0176: "off" };
    it("starts nothing: a compile that would save is refused, naming POST /command", async () => {
      const calls = [];
      const lines = [];
      const r = runner({ allocate: async a => { calls.push(a.create); return { protocol: "none" }; } });
      const envelope = await buildCommandBridge({ eligible: async () => "0176", getRunner: () => r, compileEnvelope, env, log: line => lines.push(line) })({ ...args, idempotencyKey: "job-1" });
      expect(envelope.errors[0]).toMatchObject({ code: "bridge-retired" });
      expect(envelope.errors[0].message).toMatch(/POST \/command/);
      expect(calls).toEqual([false]);
      const keyless = await buildCommandBridge({ eligible: async () => "0176", getRunner: () => r, compileEnvelope, env, log: line => lines.push(line) })(args);
      expect(keyless.errors[0].code).toBe("bridge-retired");
      expect(calls).toEqual([false]);
      expect(lines.map(l => JSON.parse(l.replace(/^bridge /, "")).outcome)).toEqual(["retired-refused", "retired-refused"]);
    });

    it("answers a key that already holds a command from its record, creating nothing", async () => {
      const calls = [];
      const r = runner({ allocate: async a => { calls.push(a.create); return { protocol: "command", commandId: "c:1", generation: 1, owned: false, status: "completed" }; } });
      const envelope = await buildCommandBridge({ eligible: async () => "0176", getRunner: () => r, compileEnvelope, env, log: () => {} })({ ...args, idempotencyKey: "save:abc" });
      expect(envelope.ran.protocol).toBe("command");
      expect(calls).toEqual([false]);
    });

    it("refuses a key the legacy path holds too: a compile never writes once retired", async () => {
      const r = runner({ allocate: async () => ({ protocol: "legacy", invocationId: "inv-1" }) });
      const envelope = await buildCommandBridge({ eligible: async () => "0176", getRunner: () => r, compileEnvelope, env, log: () => {} })({ ...args, idempotencyKey: "save:abc" });
      expect(envelope.errors[0].code).toBe("bridge-retired");
    });

    it("leaves a chain with no write (a preview) to compile as today", async () => {
      expect(await buildCommandBridge({ eligible: async () => false, getRunner: () => runner(), compileEnvelope, env, log: () => {} })(args)).toBeNull();
    });
  });

  it("answers refusals in the envelope, as a legacy compile does", async () => {
    const refused = runner({ allocate: async () => { throw new PolicyRefused("connection-disabled"); } });
    const envelope = await buildCommandBridge({ eligible: async () => "0176", getRunner: () => refused, compileEnvelope })(args);
    // With its public fields (error handling PR 2b).
    expect(envelope.errors[0]).toMatchObject({ code: "connection-disabled", category: "permission", reason: "connection-disabled", recovery: { action: "change-connection", operation: null } });
    const down = await buildCommandBridge({ eligible: async () => { throw new PreflightUnavailable("unreachable"); }, getRunner: () => runner(), compileEnvelope })(args);
    expect(down.errors[0].code).toBe("preflight-unavailable");
  });

  // Error handling proposal, PR 1c: a compiler's refusal keeps its reason and
  // the category read from its answer.
  it.each([
    [{ reason: "not-granted", category: "permission", status: 403 }],
    [{ reason: "preflight-refused", category: "malformed", status: 400 }],
    [{ reason: "preflight-refused", category: "authentication", status: 401 }],
    [{ reason: "preflight-refused", category: "unavailable", status: 429 }],
    [{ reason: "some-unknown-reason", category: "unavailable", status: 403 }],
  ])("answers a compiler's preflight refusal in the envelope with its reason and category (%j)", async refusal => {
    const refusing = async () => { throw new PreflightRefused("refused", refusal); };
    const envelope = await buildCommandBridge({ eligible: refusing, getRunner: () => runner(), compileEnvelope })(args);
    expect(envelope.errors[0]).toMatchObject({ code: refusal.reason, category: refusal.category });
  });
});

// C5 (COMMAND_SCOPES=on; docs/c5-l0013-commands-plan.md): the whole chain
// decides, a chain may run with no connection or no user, and a command-only
// chain never falls back to the legacy compile.
const SNAP = { lang: "0013", code: { root: "snap" } };
const RENDER = { lang: "0013", code: { root: "render" } };
const C5_ENV = { COMMANDS_L0013: "on", COMMANDS_L0176: "on", COMMAND_SCOPES: "on" };

describe("whole-chain eligibility (C5)", () => {
  const chain = env => buildChainEligibility({ preflight, baseUrlFor, env });

  it("is a command for an L0013 capture, alone or under an L0000 head, needing no connection", async () => {
    for (const tasks of [[SNAP], [DATA, SNAP]]) {
      const verdict = await chain(C5_ENV)(tasks);
      expect(verdict).toEqual({ lang: "0013", writes: [{ stage: tasks.length === 1 ? "s0" : "s1", lang: "0013", fn: "snap", credential: "service" }] });
      expect(connectionRequired(verdict)).toBe(false);
    }
  });

  it("needs a connection for a mixed chain with an L0176 save", async () => {
    const verdict = /** @type {any} */ (await chain(C5_ENV)([SNAP, SAVE]));
    expect(verdict.writes.map(w => [w.lang, w.fn, w.credential])).toEqual([["0013", "snap", "service"], ["0176", "save-to-itembank", "connection"]]);
    expect(connectionRequired(verdict)).toBe(true);
  });

  it("refuses a chain whose writes are only partly allowed, and leaves one with none allowed to compile", async () => {
    expect(await chain({ COMMANDS_L0013: "on" })([SNAP, SAVE])).toMatchObject({ lang: "0013", refusal: "commands-not-enabled" });
    expect(await chain({ COMMANDS_L0176: "on" })([SNAP])).toBe(false);
    expect(await chain(C5_ENV)([RENDER, DATA])).toBe(false);
  });

  it("preflights only stages in languages with a write function", async () => {
    const asked = [];
    await buildChainEligibility({ preflight: async a => { asked.push(a.stage); return preflight(a); }, baseUrlFor, env: C5_ENV })([DATA, SNAP, PREVIEW]);
    expect(asked).toEqual(["s1", "s2"]);
  });

  it("names a command-only chain: one with a stage whose language writes outside commands, with its commands on", () => {
    expect(commandOnlyChain([DATA, SNAP], C5_ENV)).toBe(true);
    expect(commandOnlyChain([DATA, SNAP], {})).toBe(false);
    expect(commandOnlyChain([SAVE], C5_ENV)).toBe(false);
  });
});

describe("the bridge (C5)", () => {
  const allocations = [];
  const runner = over => ({
    // A lookup (create: false) finds nothing held by default; a create allocates.
    policy: { allocate: async a => { allocations.push(a); return a.create ? { protocol: "command", commandId: "c:1", generation: 1, owned: true } : { protocol: "none" }; }, lease: async () => ({}), ...over },
    run: async ({ commandId }) => ({ commandId, status: "completed" }),
    worker: "w1",
  });
  const compileEnvelope = async ran => ({ errors: [], effects: [], ran });
  const eligible = buildChainEligibility({ preflight, baseUrlFor, env: C5_ENV });
  const bridge = (over = {}) => buildCommandBridge({ eligible, getRunner: () => runner(), compileEnvelope, env: C5_ENV, newKey: () => "bridge:fresh", log: () => {}, ...over });
  const OWNER = { uid: "0xowner" };
  beforeEach(() => { allocations.length = 0; });

  it("runs an L0000 head over an L0013 capture with no connection, as its signed-in user", async () => {
    const envelope = await bridge()({ tasks: [DATA, SNAP], id: "chain", auth: OWNER, authToken: "t", connectionId: null, options: {}, idempotencyKey: "snap:1" });
    expect(envelope.ran.protocol).toBe("command");
    // The key is looked up first, then the command created.
    expect(allocations.map(a => a.create)).toEqual([false, true]);
    expect(allocations[1]).toEqual(expect.objectContaining({ connectionId: null, authToken: "t", idempotencyKey: "snap:1", create: true }));
    expect(allocations[1]).not.toHaveProperty("anonymous");
    expect(JSON.parse(allocations[1].request)).toEqual({ id: "chain", connectionId: null, options: {} });
  });

  it("refuses a mixed chain with no connection, allocating nothing", async () => {
    const envelope = await bridge()({ tasks: [SNAP, SAVE], id: "chain", auth: OWNER, authToken: "t", connectionId: null, options: {}, idempotencyKey: null });
    expect(envelope.errors[0]).toMatchObject({ code: "connection-required", category: "malformed" });
    expect(allocations).toEqual([]);
  });

  it("still runs a mixed chain through its connection", async () => {
    const envelope = await bridge()({ tasks: [SNAP, SAVE], id: "chain", auth: OWNER, authToken: "t", connectionId: "conn-1", options: {}, idempotencyKey: null });
    expect(envelope.ran.protocol).toBe("command");
    expect(allocations[0]).toMatchObject({ connectionId: "conn-1" });
  });

  it("refuses a chain whose writes are only partly allowed", async () => {
    const partial = bridge({ eligible: buildChainEligibility({ preflight, baseUrlFor, env: { COMMANDS_L0013: "on", COMMAND_SCOPES: "on" } }) });
    const envelope = await partial({ tasks: [SNAP, SAVE], id: "chain", auth: OWNER, authToken: "t", connectionId: "conn-1", options: {}, idempotencyKey: null });
    expect(envelope.errors[0].code).toBe("commands-not-enabled");
    expect(allocations).toEqual([]);
  });

  // The owner's review of #417: a key that already holds a command is served
  // from its record even when today's eligibility would refuse new work.
  it("serves a held key's retry when today's eligibility refuses new work, and refuses a new key", async () => {
    const held = { protocol: "command", commandId: "c:mixed", generation: 1, owned: false, reused: true, status: "completed" };
    const offNow = buildChainEligibility({ preflight, baseUrlFor, env: { COMMANDS_L0176: "on", COMMAND_SCOPES: "on" } });
    const args = { tasks: [SNAP, SAVE], id: "chain", auth: OWNER, authToken: "t", connectionId: "conn-1", options: {}, idempotencyKey: "save:1" };
    const served = await bridge({ eligible: offNow, getRunner: () => runner({ allocate: async a => { allocations.push(a); return held; } }) })(args);
    expect(served.ran.state).toMatchObject({ commandId: "c:mixed" });
    expect(allocations.map(a => a.create)).toEqual([false]);
    allocations.length = 0;
    const fresh = await bridge({ eligible: offNow, getRunner: () => runner({ allocate: async a => { allocations.push(a); return { protocol: "none" }; } }) })(args);
    expect(fresh.errors[0].code).toBe("commands-not-enabled");
    expect(allocations.map(a => a.create)).toEqual([false]);
  });

  it("serves a held key's retry before any preflight, so a compiler outage can't strand it", async () => {
    const held = { protocol: "command", commandId: "c:held", generation: 1, owned: false, reused: true, status: "completed" };
    let preflights = 0;
    const down = buildChainEligibility({ preflight: async () => { preflights++; throw new PreflightUnavailable("s0 unreachable"); }, baseUrlFor, env: C5_ENV });
    const served = await bridge({ eligible: down, getRunner: () => runner({ allocate: async a => { allocations.push(a); return held; } }) })({ tasks: [SNAP, SAVE], id: "chain", auth: OWNER, authToken: "t", connectionId: "conn-1", options: {}, idempotencyKey: "save:1" });
    expect(served.ran.state).toMatchObject({ commandId: "c:held" });
    expect(allocations.map(a => a.create)).toEqual([false]);
    expect(preflights).toBe(0);
    // A new key still needs its preflight.
    allocations.length = 0;
    const fresh = await bridge({ eligible: down })({ tasks: [SNAP, SAVE], id: "chain", auth: OWNER, authToken: "t", connectionId: "conn-1", options: {}, idempotencyKey: "save:2" });
    expect(fresh.errors[0].code).toBe("preflight-unavailable");
    expect(allocations.map(a => a.create)).toEqual([false]);
  });

  it("runs an anonymous capture as an anonymous command, with no token and never the caller's key", async () => {
    await bridge()({ tasks: [SNAP], id: "chain", auth: null, authToken: "ignored", connectionId: null, options: {}, idempotencyKey: "theirs" });
    expect(allocations).toEqual([expect.objectContaining({ anonymous: true, authToken: null, connectionId: null, idempotencyKey: "bridge:fresh" })]);
  });

  it("never lets a command-only chain fall back to the legacy compile", async () => {
    const args = { tasks: [SNAP], id: "chain", auth: OWNER, authToken: "t", connectionId: "conn-1", options: {}, idempotencyKey: "save:1" };
    // A key the legacy path holds.
    const legacy = await bridge({ getRunner: () => runner({ allocate: async () => ({ protocol: "legacy", invocationId: "inv-1" }) }) })(args);
    expect(legacy.errors[0].code).toBe("legacy-protocol");
    // A refused allocation answers its refusal, as always.
    const refused = await bridge({ getRunner: () => runner({ allocate: async () => { throw new PolicyRefused("not-owner"); } }) })(args);
    expect(refused.errors[0].code).toBe("not-owner");
    // No worker yet.
    expect((await bridge({ getRunner: () => null })(args)).errors[0].code).toBe("policy-unavailable");
    // An api that doesn't run v3 commands, asked with no connection.
    const unscoped = buildCommandBridge({ eligible, getRunner: () => runner(), compileEnvelope, env: { COMMANDS_L0013: "on" }, log: () => {} });
    expect((await unscoped({ ...args, connectionId: null })).errors[0].code).toBe("worker-unsupported");
    expect(allocations.filter(a => a.connectionId === null)).toEqual([]);
  });

  describe("retired (D4, BRIDGE_L0013=off)", () => {
    const OFF = { ...C5_ENV, BRIDGE_L0013: "off" };
    const retiredBridge = (over = {}) => bridge({ eligible: buildChainEligibility({ preflight, baseUrlFor, env: OFF }), env: OFF, ...over });
    const parse = lines => lines.map(l => JSON.parse(l.replace(/^bridge /, "")));

    it("refuses an anonymous capture, naming sign-in, and allocates nothing", async () => {
      const lines = [];
      const envelope = await retiredBridge({ log: l => lines.push(l) })({ tasks: [SNAP], id: "chain", auth: null, authToken: null, connectionId: null, options: {}, idempotencyKey: null });
      expect(envelope.errors[0]).toMatchObject({ code: "bridge-retired" });
      expect(envelope.errors[0].message).toMatch(/sign in/);
      expect(envelope.errors[0].message).toMatch(/POST \/command/);
      expect(allocations).toEqual([]);
      expect(parse(lines)).toEqual([expect.objectContaining({ lang: "0013", outcome: "retired-refused", anonymous: true, connection: "none" })]);
    });

    it("refuses a signed-in capture with a new key, after looking it up; never creates", async () => {
      const envelope = await retiredBridge()({ tasks: [DATA, SNAP], id: "chain", auth: OWNER, authToken: "t", connectionId: null, options: {}, idempotencyKey: "snap:new" });
      expect(envelope.errors[0].code).toBe("bridge-retired");
      expect(envelope.errors[0].message).not.toMatch(/sign in/);
      // Looked up (C5's first lookup, then the retired branch's), never created.
      expect(allocations.length).toBeGreaterThan(0);
      expect(allocations.every(a => a.create === false)).toBe(true);
    });

    it("answers a key that already holds a capture from its record", async () => {
      const held = { protocol: "command", commandId: "c:held", generation: 1, owned: false, reused: true, status: "completed" };
      const served = await retiredBridge({ getRunner: () => runner({ allocate: async a => { allocations.push(a); return held; } }) })({ tasks: [SNAP], id: "chain", auth: OWNER, authToken: "t", connectionId: null, options: {}, idempotencyKey: "snap:held" });
      expect(served.ran.state).toMatchObject({ commandId: "c:held" });
      expect(allocations.map(a => a.create)).toEqual([false]);
    });

    it("is retired when any write's language is, not only the first's", async () => {
      // L0176's bridge on, L0013's off: a chain saving through L0176 beside a capture is refused.
      const lines = [];
      const envelope = await retiredBridge({ log: l => lines.push(l) })({ tasks: [SAVE, SNAP], id: "chain", auth: OWNER, authToken: "t", connectionId: "conn-1", options: {}, idempotencyKey: null });
      expect(envelope.errors[0].code).toBe("bridge-retired");
      expect(envelope.errors[0].message).toMatch(/L0013/);
      expect(allocations).toEqual([]);
      expect(parse(lines)).toEqual([expect.objectContaining({ lang: "0013", outcome: "retired-refused" })]);
    });

    it("leaves a chain that captures nothing to compile as today", async () => {
      expect(await retiredBridge()({ tasks: [RENDER], id: "chain", auth: null, authToken: null, connectionId: null, options: {}, idempotencyKey: null })).toBeNull();
    });
  });

  it("leaves an L0013 chain that captures nothing to compile as today", async () => {
    expect(await bridge()({ tasks: [RENDER], id: "chain", auth: null, authToken: null, connectionId: null, options: {}, idempotencyKey: null })).toBeNull();
    expect(allocations).toEqual([]);
  });

  it("keeps the C6 bridge's legacy fallback for an L0176 chain", async () => {
    const legacy = await bridge({ getRunner: () => runner({ allocate: async () => ({ protocol: "legacy", invocationId: "inv-1" }) }) })({ tasks: [SAVE, DATA], id: "chain", auth: OWNER, authToken: "t", connectionId: "conn-1", options: {}, idempotencyKey: "save:1" });
    expect(legacy).toBeNull();
  });
});

// W1's capability preflight (execution observation plan; design §9): a
// command is implicitly `start`, so every write stage's language must
// declare it. Declarations below drop L0176's `start` to stand for a
// language that doesn't implement it.
const withoutStart = lang => Object.freeze({ ...INTERPRETER_DECLARATIONS, [lang]: { ...INTERPRETER_DECLARATIONS[lang], operations: ["get"] } });

describe("the capability preflight", () => {
  it("checks every write stage, from either rule's verdict, and never a head that only wraps them", () => {
    const c5 = { lang: "0013", writes: [{ stage: "s0", lang: "0013", fn: "snap" }, { stage: "s1", lang: "0176", fn: "save-to-itembank" }] };
    expect(undeclaredStart(c5)).toBeNull();
    // The second write stage's language doesn't declare start.
    expect(undeclaredStart(c5, withoutStart("0176"))).toEqual({ stage: "s1", lang: "0176", operation: "start" });
    const c6 = { lang: "0176", writes: null, stages: [{ stage: "s1", lang: "0176" }, { stage: "s3", lang: "0013" }] };
    expect(undeclaredStart(c6, withoutStart("0013"))).toEqual({ stage: "s3", lang: "0013", operation: "start" });
    // An L0000 head over an L0176 save: L0000 declares no start, and needs none.
    expect(INTERPRETER_DECLARATIONS["0000"].operations).not.toContain("start");
    expect(undeclaredStart({ lang: "0176", writes: [{ stage: "s1", lang: "0176", fn: "save-to-itembank" }] })).toBeNull();
    // A verdict that names only its language, and none at all.
    expect(undeclaredStart(eligibilityOf("176"), withoutStart("0176"))).toEqual({ stage: null, lang: "0176", operation: "start" });
    expect(undeclaredStart(null)).toBeNull();
    expect(undeclaredStart(true)).toBeNull();
  });
});

describe("the bridge's capability preflight", () => {
  const allocations = [];
  const runner = over => ({
    policy: { allocate: async a => { allocations.push(a); return a.create ? { protocol: "command", commandId: "c:1", generation: 1, owned: true } : { protocol: "none" }; }, lease: async () => ({}), ...over },
    run: async ({ commandId }) => ({ commandId, status: "completed" }),
    worker: "w1",
  });
  const compileEnvelope = async ran => ({ errors: [], effects: [], ran });
  const OWNER = { uid: "0xowner" };
  const HELD = { protocol: "command", commandId: "c:held", generation: 1, owned: false, reused: true, status: "completed" };
  const args = over => ({ tasks: [SNAP, SAVE], id: "chain", auth: OWNER, authToken: "t", connectionId: "conn-1", options: {}, idempotencyKey: "save:1", ...over });
  beforeEach(() => { allocations.length = 0; });

  describe("with COMMAND_SCOPES (C5)", () => {
    const lines = [];
    const bridge = (over = {}) => buildCommandBridge({ eligible: buildChainEligibility({ preflight, baseUrlFor, env: C5_ENV }), getRunner: () => runner(), compileEnvelope, env: C5_ENV, newKey: () => "bridge:fresh", log: line => lines.push(line), ...over });

    it("refuses new work whose later write stage's language doesn't declare start, allocating nothing", async () => {
      const envelope = await bridge({ declarations: withoutStart("0176") })(args());
      expect(envelope.errors[0]).toMatchObject({ code: "event-not-understood", category: "malformed", reason: "event-not-understood", recovery: { action: "none" } });
      expect(envelope.errors[0].message).toContain("L0176");
      // Only the key's lookup: nothing created.
      expect(allocations.map(a => a.create)).toEqual([false]);
      expect(lines.at(-1)).toContain("refused:event-not-understood");
    });

    it("serves a key that holds a command from its record after the declaration is removed", async () => {
      const served = await bridge({ declarations: withoutStart("0176"), getRunner: () => runner({ allocate: async a => { allocations.push(a); return HELD; } }) })(args());
      expect(served.ran.state).toMatchObject({ commandId: "c:held" });
      expect(allocations.map(a => a.create)).toEqual([false]);
    });

    it("runs the chain as before when every write stage declares start", async () => {
      const envelope = await bridge()(args());
      expect(envelope.ran.protocol).toBe("command");
      expect(allocations.map(a => a.create)).toEqual([false, true]);
    });

    it("leaves a retired bridge as it was: a retired write answers bridge-retired before the preflight", async () => {
      const env = { ...C5_ENV, BRIDGE_L0176: "off" };
      const envelope = await bridge({ env, declarations: withoutStart("0176") })(args());
      expect(envelope.errors[0].code).toBe("bridge-retired");
      expect(allocations.every(a => a.create === false)).toBe(true);
    });
  });

  describe("in the C6 order (no COMMAND_SCOPES)", () => {
    const ENV = { COMMANDS_L0176: "on" };
    const bridge = (over = {}) => buildCommandBridge({ eligible: buildEligibility({ preflight, baseUrlFor, env: ENV }), getRunner: () => runner(), compileEnvelope, env: ENV, log: () => {}, ...over });
    const chain = [SAVE, DATA, SAVE];

    it("looks the key up before refusing, and serves a held command from its record", async () => {
      const served = await bridge({ declarations: withoutStart("0176"), getRunner: () => runner({ allocate: async a => { allocations.push(a); return HELD; } }) })(args({ tasks: chain }));
      expect(served.ran.state).toMatchObject({ commandId: "c:held" });
      expect(allocations.map(a => a.create)).toEqual([false]);
    });

    it("follows a legacy key's binding as the legacy path does", async () => {
      const envelope = await bridge({ declarations: withoutStart("0176"), getRunner: () => runner({ allocate: async a => { allocations.push(a); return { protocol: "legacy", invocationId: "inv-1" }; } }) })(args({ tasks: chain }));
      expect(envelope).toBeNull();
    });

    it("answers the lookup's refusal, such as a key reused for another binding", async () => {
      const envelope = await bridge({ declarations: withoutStart("0176"), getRunner: () => runner({ allocate: async () => { throw new PolicyRefused("idempotency-key-reused"); } }) })(args({ tasks: chain }));
      expect(envelope.errors[0].code).toBe("idempotency-key-reused");
    });

    // The owner's review of #577: a compiler past the first write that can't
    // be reached must not strand a key that holds a command.
    const laterDown = buildEligibility({ preflight: async args => { if (args.stage === "s2") throw new PreflightUnavailable("s2 unreachable"); return preflight(args); }, baseUrlFor, env: ENV });

    it("serves a held key while a later write stage's compiler is down, looking it up before that preflight", async () => {
      const served = await bridge({ eligible: laterDown, getRunner: () => runner({ allocate: async a => { allocations.push(a); return HELD; } }) })(args({ tasks: chain }));
      expect(served.ran.state).toMatchObject({ commandId: "c:held" });
      expect(allocations.map(a => a.create)).toEqual([false]);
    });

    it("serves a held key on a retired bridge while a later write stage's compiler is down", async () => {
      const env = { ...ENV, BRIDGE_L0176: "off" };
      const served = await bridge({ env, eligible: laterDown, getRunner: () => runner({ allocate: async a => { allocations.push(a); return HELD; } }) })(args({ tasks: chain }));
      expect(served.ran.state).toMatchObject({ commandId: "c:held" });
    });

    it("answers a new key preflight-unavailable when a later write stage's compiler is down, allocating nothing; a reused key its refusal", async () => {
      const fresh = await bridge({ eligible: laterDown })(args({ tasks: chain }));
      expect(fresh.errors[0].code).toBe("preflight-unavailable");
      expect(allocations.map(a => a.create)).toEqual([false]);
      const reused = await bridge({ eligible: laterDown, getRunner: () => runner({ allocate: async () => { throw new PolicyRefused("idempotency-key-reused"); } }) })(args({ tasks: chain }));
      expect(reused.errors[0].code).toBe("idempotency-key-reused");
    });

    it("refuses a new key, allocating nothing; a keyless compile isn't looked up", async () => {
      const envelope = await bridge({ declarations: withoutStart("0176") })(args({ tasks: chain }));
      expect(envelope.errors[0].code).toBe("event-not-understood");
      expect(allocations.map(a => a.create)).toEqual([false]);
      allocations.length = 0;
      const keyless = await bridge({ declarations: withoutStart("0176") })(args({ tasks: chain, idempotencyKey: null }));
      expect(keyless.errors[0].code).toBe("event-not-understood");
      expect(allocations).toEqual([]);
    });
  });
});
