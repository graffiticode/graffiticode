// Save heads (M1/W6, docs/m1-w6-service-worker-design.md §6), against memory
// stores: submit, same-save adoption, caller-initiated retry claims, legacy
// adoption, principal isolation and the read-only execution-reference
// validation (§4). The Firestore store's transactions are in
// save-heads-firestore.spec.ts.
import { generateKeyPair, exportJWK } from "jose";
import { createHash } from "node:crypto";
import {
  createPolicy,
  PolicyDenied,
  PolicyNotFound,
  createLocalSigner,
  createMemoryConnectionStore,
  createMemoryInvocationStore,
  createMemoryPublicationStore,
  createMemoryCommandStore,
  createMemoryCommandBackend,
  createMemorySaveHeadStore,
  createCommandRecords,
  repairGate,
  createAudit,
  createPseudonymizer,
  createProtectedSwitch,
  commandIdFor,
  attemptKey,
  attemptOfKey,
  retryRefusal,
  unsettledReason,
  sameSave,
  SaveHeadRefused,
  COMMAND_LEASE_MS,
} from "./index.js";

const OWNER = "0xowneruid";
const OTHER = "0xotheruid";
const GATEWAY = { role: "gateway" };
const digest = s => createHash("sha256").update(s).digest("hex");
const T0 = Date.parse("2026-12-10T12:00:00Z");
const IDENTITY = digest("item-1|task-1|conn-1");
const KEY1 = attemptKey(IDENTITY, 1);
const REQUEST = "{\"id\":\"task-1\",\"data\":{},\"connectionId\":\"conn-1\"}";

let policy;
let invocationStore;
let commandStore;
let backend;
let heads;
let records;
let commandRecords;
let clock;

const build = async ({ enabled = true } = {}) => {
  const pair = await generateKeyPair("ES256", { extractable: true });
  const privateJwk = await exportJWK(pair.privateKey);
  const publicJwk = { ...(await exportJWK(pair.publicKey)), kid: "k1", alg: "ES256", use: "sig" };
  const signer = await createLocalSigner({ privateJwk, kid: "k1" });
  records = [];
  clock = T0;
  invocationStore = createMemoryInvocationStore({ now: () => clock });
  commandStore = createMemoryCommandStore({ invocationStore });
  backend = createMemoryCommandBackend({ commandStore });
  heads = createMemorySaveHeadStore({ invocationStore, commandStore, backend, now: () => clock });
  commandRecords = createCommandRecords({ backend, now: () => clock });
  policy = createPolicy({
    protectedSwitch: createProtectedSwitch({ readFlag: async () => ({ enabled: true }) }),
    signer,
    jwks: { keys: [publicJwk] },
    connections: createMemoryConnectionStore([
      { connectionId: "conn-1", ownerUid: OWNER, backend: "learnosity", status: "active" },
      { connectionId: "conn-2", ownerUid: OWNER, backend: "learnosity", status: "active" },
      { connectionId: "conn-other", ownerUid: OTHER, backend: "learnosity", status: "active" },
    ]),
    invocations: invocationStore,
    commands: commandStore,
    publications: createMemoryPublicationStore(),
    audit: createAudit({ sink: r => records.push(r), pseudonymize: createPseudonymizer({ secret: "test-secret-0123456789" }) }),
    now: () => clock,
    saveHeads: heads,
    saveHeadsEnabled: enabled,
  });
};
beforeEach(() => build());

const save = (over: Record<string, unknown> = {}) => ({
  caller: GATEWAY,
  user: { uid: OWNER },
  identity: IDENTITY,
  connectionId: "conn-1",
  taskId: "task-1",
  inputDigest: digest("input"),
  lang: "0176",
  request: REQUEST,
  worker: "jobs-1",
  ...over,
});
const submit = (over = {}) => policy.submitSave(save(over));
const claim = (fromAttempt, over = {}) => policy.claimSaveRetry({ ...save(over), fromAttempt });
const resolve = (over: Record<string, unknown> = {}) => policy.resolveSave({ caller: GATEWAY, user: { uid: OWNER }, identity: IDENTITY, ...over });
const validate = (ref, over: Record<string, unknown> = {}) => policy.validateSaveExecution({
  caller: GATEWAY, user: { uid: OWNER }, identity: IDENTITY, connectionId: "conn-1", taskId: "task-1", inputDigest: digest("input"), ref, ...over,
});
const denied = async (promise, reason, detail = undefined) => {
  await expect(promise).rejects.toBeInstanceOf(PolicyDenied);
  await expect(promise).rejects.toMatchObject(detail ? { reason, detail } : { reason });
};
// A command settled as `status`, with its occurrences' records.
const settle = (commandId, status, { outcomes = [], ledger = [] }: { outcomes?: [string, string][], ledger?: Record<string, unknown>[] } = {}) => {
  commandStore.commands.set(commandId, { ...commandStore.commands.get(commandId), status });
  for (const [occurrenceId, outcome] of outcomes) {
    backend.docs.set(`commands/${commandId}/occurrences/s1:${occurrenceId}`, { stage: "s1", occurrenceId });
    backend.docs.set(`commands/${commandId}/outcomes/s1:${occurrenceId}`, { stage: "s1", occurrenceId, outcome });
  }
  for (const e of ledger) backend.docs.set(`commands/${commandId}/ledger/s1:${e.occurrenceId}`, { stage: "s1", ...e });
};

describe("attempt keys", () => {
  it("are the console's save key for attempt 1, and derived from the identity and number after", () => {
    expect(KEY1).toBe(`save:${IDENTITY}`);
    expect(attemptKey(IDENTITY, 2)).toBe(`save:${IDENTITY}:2`);
    expect(attemptOfKey(IDENTITY, KEY1)).toBe(1);
    expect(attemptOfKey(IDENTITY, `save:${IDENTITY}:7`)).toBe(7);
    expect(attemptOfKey(IDENTITY, `save:${IDENTITY}:1`)).toBeNull();
    expect(attemptOfKey(IDENTITY, `save:${IDENTITY}:07`)).toBeNull();
    expect(attemptOfKey(IDENTITY, `save:${digest("other")}:2`)).toBeNull();
    expect(attemptOfKey(IDENTITY, "key-1")).toBeNull();
  });

  it("compare only the save: connection, task and input digest", () => {
    const a = { connectionId: "c", taskId: "t", inputDigest: "d" };
    expect(sameSave(a, { ...a, scopeDigest: "s", deadline: "x" })).toBe(true);
    expect(sameSave(a, { ...a, inputDigest: "e" })).toBe(false);
  });
});

describe("gating", () => {
  it("refuses every route while SAVE_HEADS is off, creating nothing", async () => {
    await build({ enabled: false });
    await denied(submit(), "save-heads-disabled");
    await denied(claim(1), "save-heads-disabled");
    await denied(resolve(), "save-heads-disabled");
    await denied(validate({ protocol: "command", commandId: commandIdFor(OWNER, KEY1) }), "save-heads-disabled");
    expect(heads.heads.size).toBe(0);
    expect(commandStore.commands.size).toBe(0);
  });

  it("is the gateway's, for a user, with a hex identity", async () => {
    await denied(submit({ caller: { role: "compiler" } }), "caller-not-entry-point");
    await denied(submit({ user: null }), "no-user");
    await denied(submit({ identity: "not-hex" }), "bad-request");
    await denied(resolve({ identity: IDENTITY.toUpperCase() }), "bad-request");
    await denied(claim(0), "bad-request");
  });
});

describe("submit", () => {
  it("creates the head at attempt 1 and allocates attempt 1's command, under the console's key", async () => {
    const out = await submit();
    expect(out).toMatchObject({ headOutcome: "new", attempt: 1, adoptable: false, protocol: "command", commandId: commandIdFor(OWNER, KEY1), reused: false, owned: true });
    expect(commandStore.commands.get(out.commandId)).toMatchObject({ idempotencyKey: KEY1, uid: OWNER });
    expect(await resolve()).toEqual({ found: true, attempt: 1, ref: { protocol: "command", commandId: out.commandId }, source: "head" });
    expect(records.at(-1)).toMatchObject({ event: "save-head", outcome: "allowed", reason: "new" });
  });

  it("carries D-4's deferred dispatch intent in the same allocation, owned by nobody", async () => {
    clock = T0 + 5;
    const out = await submit({ dispatch: "deferred" });
    expect(out).toMatchObject({ headOutcome: "new", owned: false, dispatch: "intended", leaseExpiresAt: T0 + 5 });
    await denied(submit({ identity: digest("x"), dispatch: "later" }), "bad-request");
  });

  it("answers the same request again as reused, writing nothing new", async () => {
    const first = await submit();
    const again = await submit({ worker: "jobs-2" });
    expect(again).toMatchObject({ headOutcome: "reused", attempt: 1, commandId: first.commandId, reused: true, owned: false, adoptable: false });
    expect(commandStore.commands.size).toBe(1);
  });

  it("refuses another save under the identity and writes nothing", async () => {
    await submit();
    await denied(submit({ inputDigest: digest("other") }), "idempotency-key-reused");
    await denied(submit({ taskId: "task-2" }), "idempotency-key-reused");
    await denied(submit({ connectionId: "conn-2" }), "idempotency-key-reused");
    expect(commandStore.commands.size).toBe(1);
    expect((await resolve()).attempt).toBe(1);
  });

  it("finds a console command allocated before the head, and records the head without allocating", async () => {
    const consoleSave = await policy.allocateCommand({
      caller: GATEWAY, user: { uid: OWNER }, connectionId: "conn-1", taskId: "task-1", inputDigest: digest("input"), idempotencyKey: KEY1, lang: "0176", request: REQUEST, worker: "api-1",
    });
    expect(await resolve()).toEqual({ found: true, attempt: 1, ref: { protocol: "command", commandId: consoleSave.commandId }, source: "key" });
    expect(heads.heads.size).toBe(0);
    const out = await submit();
    expect(out).toMatchObject({ headOutcome: "reused", attempt: 1, commandId: consoleSave.commandId, owned: false });
    expect(commandStore.commands.size).toBe(1);
    expect((await resolve()).source).toBe("head");
  });

  it("refuses connections the user can't use, before anything is read", async () => {
    await denied(submit({ connectionId: "conn-other" }), "not-owner");
    expect(commandStore.commands.size).toBe(0);
  });
});

describe("legacy adoption", () => {
  const legacy = () => policy.allocateInvocation({ caller: GATEWAY, user: { uid: OWNER }, connectionId: "conn-1", taskId: "task-1", inputDigest: digest("input"), idempotencyKey: KEY1 });

  it("resolves a legacy invocation under attempt 1's key, creating nothing", async () => {
    const inv = await legacy();
    expect(await resolve()).toEqual({ found: true, attempt: 1, ref: { protocol: "legacy", invocationId: inv.invocationId }, source: "key" });
    expect(heads.heads.size).toBe(0);
    expect(commandStore.commands.size).toBe(0);
  });

  it("answers a submit with the legacy invocation, manufacturing no command", async () => {
    const inv = await legacy();
    const out = await submit();
    expect(out).toEqual({ headOutcome: "reused", attempt: 1, adoptable: false, protocol: "legacy", invocationId: inv.invocationId, seq: inv.seq, reused: true, owned: false });
    expect(commandStore.commands.size).toBe(0);
    expect(await resolve()).toMatchObject({ source: "head", ref: { protocol: "legacy", invocationId: inv.invocationId } });
  });

  it("never advances past a legacy attempt", async () => {
    await legacy();
    await submit();
    await denied(claim(1), "attempt-not-retryable", { status: "legacy" });
    expect(commandStore.commands.size).toBe(0);
    expect((await resolve()).attempt).toBe(1);
  });

  it("validates the legacy invocation for this save only", async () => {
    const inv = await legacy();
    expect(await validate({ protocol: "legacy", invocationId: inv.invocationId })).toEqual({ valid: true, protocol: "legacy", invocationId: inv.invocationId, attempt: 1, admittedAt: T0 });
    await denied(validate({ protocol: "legacy", invocationId: "inv-someone-else" }), "execution-mismatch");
    await denied(validate({ protocol: "legacy", invocationId: inv.invocationId }, { inputDigest: digest("other") }), "execution-mismatch");
    await denied(validate({ protocol: "legacy", invocationId: inv.invocationId }, { user: { uid: OTHER } }), "execution-mismatch");
  });
});

describe("retry claims", () => {
  it("claims attempt 2 from a cleanly failed attempt 1, in one step with its command", async () => {
    const first = await submit();
    settle(first.commandId, "failed", { outcomes: [["o1", "failed"]] });
    const out = await claim(1);
    expect(out).toMatchObject({ headOutcome: "new", attempt: 2, commandId: commandIdFor(OWNER, attemptKey(IDENTITY, 2)), owned: true });
    expect(await resolve()).toMatchObject({ attempt: 2, ref: { protocol: "command", commandId: out.commandId }, source: "head" });
  });

  it("claims from a failed console save that predates the head", async () => {
    const consoleSave = await policy.allocateCommand({
      caller: GATEWAY, user: { uid: OWNER }, connectionId: "conn-1", taskId: "task-1", inputDigest: digest("input"), idempotencyKey: KEY1, lang: "0176", request: REQUEST, worker: "api-1",
    });
    settle(consoleSave.commandId, "failed");
    expect(await claim(1)).toMatchObject({ headOutcome: "new", attempt: 2 });
  });

  it.each([
    ["pending", "pending", {}],
    ["completed", "completed", { outcomes: [["o1", "completed"]] }],
    ["partial", "partial", { outcomes: [["o1", "completed"], ["o2", "failed"]] }],
    ["uncertain", "uncertain", { outcomes: [["o1", "uncertain"]] }],
    ["failed, but a repair settled an occurrence", "repaired", { outcomes: [["o1", "failed"]], ledger: [{ occurrenceId: "o1", status: "completed", prior: "failed" }] }],
    ["failed, with a repair holding an occurrence", "repair-pending", { outcomes: [["o1", "failed"]], ledger: [{ occurrenceId: "o1", status: "pending", prior: "failed", repairId: "c:r" }] }],
  ])("refuses a %s attempt as not retryable", async (_label, status, evidence: any) => {
    const first = await submit();
    const commandStatus = ["repaired", "repair-pending"].includes(status) ? "failed" : status;
    settle(first.commandId, commandStatus, evidence);
    await denied(claim(1), "attempt-not-retryable", { status });
    expect(commandStore.commands.size).toBe(1);
    expect((await resolve()).attempt).toBe(1);
  });

  it("gives concurrent claimants one winner; the others adopt its attempt", async () => {
    const first = await submit();
    settle(first.commandId, "failed");
    const results = await Promise.all(Array.from({ length: 8 }, (_, i) => claim(1, { worker: `jobs-${i}` })));
    expect(results.filter(r => r.headOutcome === "new")).toHaveLength(1);
    expect(results.filter(r => r.headOutcome !== "new").every(r => r.attempt === 2 && r.owned === false)).toBe(true);
    expect(new Set(results.map(r => r.commandId)).size).toBe(1);
    expect(commandStore.commands.size).toBe(2);
  });

  it("refuses a claim from an attempt the head hasn't reached, and one for another save", async () => {
    const first = await submit();
    settle(first.commandId, "failed");
    await denied(claim(2), "bad-request", { field: "fromAttempt" });
    await denied(claim(1, { inputDigest: digest("other") }), "idempotency-key-reused");
    await denied(policy.claimSaveRetry({ ...save({ identity: digest("none") }), fromAttempt: 1 }), "bad-request");
  });
});

describe("principal isolation", () => {
  it("keeps two users' heads for one identity apart", async () => {
    await build();
    const owner = await submit();
    // OTHER can't use conn-1; their head is reached through a connection of theirs.
    expect(await resolve({ user: { uid: OTHER } })).toEqual({ found: false });
    const other = await submit({ user: { uid: OTHER }, connectionId: "conn-other" });
    expect(other.commandId).not.toBe(owner.commandId);
    expect(other.commandId).toBe(commandIdFor(OTHER, KEY1));
    expect((await resolve()).ref.commandId).toBe(owner.commandId);
    expect((await resolve({ user: { uid: OTHER } })).ref.commandId).toBe(other.commandId);
  });

  it("never validates another user's execution", async () => {
    const owner = await submit();
    await denied(validate({ protocol: "command", commandId: owner.commandId }, { user: { uid: OTHER } }), "execution-mismatch");
  });

  it("namespaces heads by installation", async () => {
    await submit();
    expect([...heads.heads.keys()]).toEqual([`graffiticode:${OWNER}:${IDENTITY}`]);
  });
});

describe("validating an execution reference (read only)", () => {
  it("accepts any attempt's command of this save for its user", async () => {
    const first = await submit();
    expect(await validate({ protocol: "command", commandId: first.commandId })).toEqual({ valid: true, protocol: "command", commandId: first.commandId, attempt: 1, admittedAt: T0 });
    settle(first.commandId, "failed");
    const second = await claim(1);
    expect(await validate({ protocol: "command", commandId: second.commandId })).toMatchObject({ valid: true, attempt: 2 });
  });

  it("refuses an execution of another save, or of no save, writing nothing", async () => {
    const first = await submit();
    const unrelated = await policy.allocateCommand({
      caller: GATEWAY, user: { uid: OWNER }, connectionId: "conn-1", taskId: "task-1", inputDigest: digest("input"), idempotencyKey: "key-1", lang: "0176", request: REQUEST, worker: "api-1",
    });
    const before = { commands: commandStore.commands.size, heads: heads.heads.size };
    await denied(validate({ protocol: "command", commandId: unrelated.commandId }), "execution-mismatch");
    await denied(validate({ protocol: "command", commandId: first.commandId }, { identity: digest("other") }), "execution-mismatch");
    await denied(validate({ protocol: "command", commandId: first.commandId }, { taskId: "task-2" }), "execution-mismatch");
    await denied(validate({ protocol: "command", commandId: first.commandId }, { connectionId: "conn-2" }), "execution-mismatch");
    await denied(validate({ protocol: "command", commandId: `c:${"0".repeat(64)}` }), "execution-mismatch");
    await denied(validate({ protocol: "other" }), "bad-request");
    expect({ commands: commandStore.commands.size, heads: heads.heads.size }).toEqual(before);
  });
});

// §4 renewal and reauthorization: whether this save's execution is still
// unsettled, read only, for the gateway's user or a principal auth names.
describe("the unsettled read (§4)", () => {
  const AUTH = { role: "auth" };
  const unsettled = (ref, over: Record<string, unknown> = {}) => policy.saveExecutionState({
    caller: AUTH, user: { uid: OWNER }, identity: IDENTITY, connectionId: "conn-1", taskId: "task-1", inputDigest: digest("input"), ref, ...over,
  });
  const notFound = async promise => {
    await expect(promise).rejects.toBeInstanceOf(PolicyNotFound);
    await expect(promise).rejects.toMatchObject({ reason: "execution-mismatch" });
  };
  const commandRef = id => ({ protocol: "command", commandId: id });

  it("answers a pending command unsettled, to the gateway and to auth alike", async () => {
    const first = await submit();
    const answer = { state: "unsettled", reason: "command-pending", protocol: "command", commandId: first.commandId, attempt: 1, admittedAt: T0 };
    expect(await unsettled(commandRef(first.commandId))).toEqual(answer);
    expect(await unsettled(commandRef(first.commandId), { caller: GATEWAY })).toEqual(answer);
  });

  it.each([
    ["an uncertain occurrence awaiting reconciliation", "uncertain", { outcomes: [["o1", "uncertain"]] }, "occurrence-uncertain"],
    ["an uncertain occurrence beside a completed one", "uncertain", { outcomes: [["o1", "completed"], ["o2", "uncertain"]] }, "occurrence-uncertain"],
    ["an occurrence a repair holds", "failed", { outcomes: [["o1", "failed"]], ledger: [{ occurrenceId: "o1", status: "pending", prior: "failed", repairId: "c:r" }] }, "occurrence-pending"],
    ["an uncertain occurrence a repair holds", "uncertain", { outcomes: [["o1", "uncertain"]], ledger: [{ occurrenceId: "o1", status: "pending", prior: "uncertain", repairId: "c:r" }] }, "occurrence-pending"],
    ["an uncertain command with no occurrence records", "uncertain", {}, "no-settlement-record"],
    ["an occurrence a repair left uncertain", "failed", { outcomes: [["o1", "failed"]], ledger: [{ occurrenceId: "o1", status: "uncertain", prior: "failed" }] }, "occurrence-uncertain"],
    ["a status Policy doesn't know", "settling", { outcomes: [["o1", "completed"]] }, "no-settlement-record"],
  ])("answers %s unsettled", async (_label, status, evidence: any, reason) => {
    const first = await submit();
    settle(first.commandId, status, evidence);
    expect(await unsettled(commandRef(first.commandId))).toEqual({ state: "unsettled", reason, protocol: "command", commandId: first.commandId, attempt: 1, admittedAt: T0 });
  });

  it("answers an occurrence bound with no outcome unsettled, on a finished command", async () => {
    const first = await submit();
    settle(first.commandId, "failed", { outcomes: [["o1", "failed"]] });
    backend.docs.set(`commands/${first.commandId}/occurrences/s1:o2`, { stage: "s1", occurrenceId: "o2" });
    expect(await unsettled(commandRef(first.commandId))).toMatchObject({ state: "unsettled", reason: "occurrence-pending" });
  });

  it.each([
    ["completed", "completed", { outcomes: [["o1", "completed"]] }],
    ["failed", "failed", { outcomes: [["o1", "failed"]] }],
    ["partial", "partial", { outcomes: [["o1", "completed"], ["o2", "failed"]] }],
    ["uncertain, settled by reconciliation", "uncertain", { outcomes: [["o1", "uncertain"]], ledger: [{ occurrenceId: "o1", status: "completed", prior: "uncertain" }] }],
    ["failed, settled by a repair", "failed", { outcomes: [["o1", "failed"]], ledger: [{ occurrenceId: "o1", status: "completed", prior: "failed" }] }],
  ])("answers a %s command settled, from its records", async (_label, status, evidence: any) => {
    const first = await submit();
    settle(first.commandId, status, evidence);
    expect(await unsettled(commandRef(first.commandId))).toEqual({ state: "settled", reason: "command-settled", protocol: "command", commandId: first.commandId, attempt: 1, admittedAt: T0 });
  });

  it("answers a later attempt's command", async () => {
    const first = await submit();
    settle(first.commandId, "failed", { outcomes: [["o1", "failed"]] });
    const second = await claim(1);
    expect(await unsettled(commandRef(second.commandId))).toMatchObject({ state: "unsettled", attempt: 2, commandId: second.commandId });
    expect(await unsettled(commandRef(first.commandId))).toMatchObject({ state: "settled", attempt: 1, admittedAt: T0 });
  });

  it("answers a legacy invocation unsettled, however old: time never settles it", async () => {
    const inv = await policy.allocateInvocation({ caller: GATEWAY, user: { uid: OWNER }, connectionId: "conn-1", taskId: "task-1", inputDigest: digest("input"), idempotencyKey: KEY1 });
    const ref = { protocol: "legacy", invocationId: inv.invocationId };
    const answer = { state: "unsettled", reason: "legacy-no-settlement-record", protocol: "legacy", invocationId: inv.invocationId, attempt: 1, admittedAt: T0 };
    expect(await unsettled(ref)).toEqual(answer);
    // Past the legacy path's 300 s request timeout plus the 60 s threshold,
    // and past the 30-day cap.
    clock = T0 + 361_000;
    expect(await unsettled(ref)).toEqual(answer);
    clock = T0 + 31 * 24 * 3600_000;
    expect(await unsettled(ref)).toEqual(answer);
    await notFound(unsettled(ref, { user: { uid: OTHER } }));
    await notFound(unsettled(ref, { inputDigest: digest("other") }));
    await notFound(unsettled(ref, { identity: digest("other") }));
    await notFound(unsettled({ protocol: "legacy", invocationId: "inv-someone-else" }));
  });

  it("answers admittedAt from the stored record, never the request or the clock", async () => {
    const first = await submit();
    expect(commandStore.commands.get(first.commandId).createdAt).toBe(new Date(T0).toISOString());
    // Adopted five days later by the same save: the original time.
    clock = T0 + 5 * 24 * 3600_000;
    expect(await submit({ worker: "jobs-2" })).toMatchObject({ attempt: 1, commandId: first.commandId, owned: false });
    expect(await unsettled(commandRef(first.commandId))).toMatchObject({ admittedAt: T0 });
    expect(await validate(commandRef(first.commandId), { caller: AUTH })).toMatchObject({ admittedAt: T0 });
    expect(await unsettled(commandRef(first.commandId), { admittedAt: 1 } as any)).toMatchObject({ admittedAt: T0 });
    // A later attempt has its own time.
    settle(first.commandId, "failed", { outcomes: [["o1", "failed"]] });
    const second = await claim(1);
    expect(await unsettled(commandRef(second.commandId))).toMatchObject({ attempt: 2, admittedAt: clock });
  });

  it.each([
    ["missing", undefined],
    ["unparseable", "not a time"],
    ["zero", 0],
  ])("answers admittedAt null, never now, for a record whose time is %s", async (_label, createdAt) => {
    const first = await submit();
    commandStore.commands.set(first.commandId, { ...commandStore.commands.get(first.commandId), createdAt });
    clock = T0 + 3600_000;
    expect(await unsettled(commandRef(first.commandId))).toMatchObject({ state: "unsettled", admittedAt: null });
    expect(await validate(commandRef(first.commandId), { caller: AUTH })).toMatchObject({ valid: true, admittedAt: null });
  });

  it("answers a legacy invocation's own createdAt, and null when it has none", async () => {
    const inv = await policy.allocateInvocation({ caller: GATEWAY, user: { uid: OWNER }, connectionId: "conn-1", taskId: "task-1", inputDigest: digest("input"), idempotencyKey: KEY1 });
    const ref = { protocol: "legacy", invocationId: inv.invocationId };
    clock = T0 + 10 * 24 * 3600_000;
    expect(await unsettled(ref)).toMatchObject({ admittedAt: T0 });
    expect(await validate(ref, { caller: AUTH })).toMatchObject({ admittedAt: T0 });
    delete invocationStore.invocations.get(inv.invocationId).createdAt;
    expect(await unsettled(ref)).toMatchObject({ state: "unsettled", admittedAt: null });
    expect(await validate(ref, { caller: AUTH })).toMatchObject({ valid: true, admittedAt: null });
  });

  it("refuses, as not found, any execution that isn't this principal's save's, and writes nothing", async () => {
    const first = await submit();
    settle(first.commandId, "completed", { outcomes: [["o1", "completed"]] });
    const unrelated = await policy.allocateCommand({
      caller: GATEWAY, user: { uid: OWNER }, connectionId: "conn-1", taskId: "task-1", inputDigest: digest("input"), idempotencyKey: "key-1", lang: "0176", request: REQUEST, worker: "api-1",
    });
    const before = { commands: commandStore.commands.size, heads: heads.heads.size, docs: backend.docs.size };
    const ref = commandRef(first.commandId);
    await notFound(unsettled(ref, { user: { uid: OTHER } }));
    await notFound(unsettled(ref, { connectionId: "conn-2" }));
    await notFound(unsettled(ref, { taskId: "task-2" }));
    await notFound(unsettled(ref, { inputDigest: digest("other") }));
    await notFound(unsettled(ref, { identity: digest("other") }));
    await notFound(unsettled(ref, { installation: "acme" }));
    await notFound(unsettled(commandRef(unrelated.commandId)));
    await notFound(unsettled(commandRef(`c:${"0".repeat(64)}`)));
    expect({ commands: commandStore.commands.size, heads: heads.heads.size, docs: backend.docs.size }).toEqual(before);
    expect(records.filter(r => r.event === "save-head-unsettled" && r.outcome === "denied").every(r => r.reason === "execution-mismatch")).toBe(true);
  });

  it("refuses a malformed request as bad-request, not not-found", async () => {
    const first = await submit();
    for (const [ref, over] of [
      [{ protocol: "other" }, {}],
      [commandRef("not-a-command-id"), {}],
      [null, {}],
      [commandRef(first.commandId), { inputDigest: "short" }],
      [commandRef(first.commandId), { identity: "not-hex" }],
    ] as [any, Record<string, unknown>][]) {
      const out = unsettled(ref, over);
      await denied(out, "bad-request");
      await expect(out).rejects.not.toBeInstanceOf(PolicyNotFound);
    }
  });

  it("is refused to every caller but the gateway and auth, and while save heads are off", async () => {
    const first = await submit();
    for (const role of ["compiler", "console", "broker", "policy"]) {
      await denied(unsettled(commandRef(first.commandId), { caller: { role } }), "caller-not-entry-point");
    }
    await denied(unsettled(commandRef(first.commandId), { user: null }), "no-user");
    await build({ enabled: false });
    await denied(unsettled(commandRef(first.commandId)), "save-heads-disabled");
  });

  it("gives auth validate-execution and nothing else of the save heads", async () => {
    const first = await submit();
    expect(await validate(commandRef(first.commandId), { caller: AUTH })).toEqual({ valid: true, protocol: "command", commandId: first.commandId, attempt: 1, admittedAt: T0 });
    await denied(validate(commandRef(first.commandId), { caller: AUTH, user: { uid: OTHER } }), "execution-mismatch");
    await denied(resolve({ caller: AUTH }), "caller-not-entry-point");
    await denied(submit({ caller: AUTH }), "caller-not-entry-point");
    settle(first.commandId, "failed", { outcomes: [["o1", "failed"]] });
    await denied(claim(1, { caller: AUTH }), "caller-not-entry-point");
    expect(commandStore.commands.size).toBe(1);
  });
});

describe("the unsettled rule", () => {
  const states = (...list: [string | null, string | null, boolean?][]) =>
    new Map(list.map(([current, heldBy, bound = true], i) => [`s1:o${i}`, { current, heldBy, bound }]));
  it("says settled only from a finished command and every occurrence's settled outcome", () => {
    expect(unsettledReason({ status: "completed" }, states(["completed", null]))).toBeNull();
    expect(unsettledReason({ status: "failed" }, new Map())).toBeNull();
    expect(unsettledReason({ status: "partial" }, states(["completed", null], ["failed", null]))).toBeNull();
    expect(unsettledReason({ status: "uncertain" }, states(["completed", null]))).toBeNull();
    expect(unsettledReason(null, new Map())).toBe("no-settlement-record");
    expect(unsettledReason({}, new Map())).toBe("no-settlement-record");
    expect(unsettledReason({ status: "pending" }, states(["completed", null]))).toBe("command-pending");
    expect(unsettledReason({ status: "completed" }, states(["completed", null], [null, null]))).toBe("occurrence-pending");
    expect(unsettledReason({ status: "failed" }, states(["failed", "c:r"]))).toBe("occurrence-pending");
    expect(unsettledReason({ status: "partial" }, states(["completed", null], ["uncertain", null]))).toBe("occurrence-uncertain");
    expect(unsettledReason({ status: "uncertain" }, new Map())).toBe("no-settlement-record");
  });
});

describe("the store's retry rule", () => {
  it("allows only a failed original command whose every occurrence is failed and unheld", () => {
    const failed = { kind: "command", status: "failed" };
    expect(retryRefusal(failed, new Map())).toBeNull();
    expect(retryRefusal(failed, new Map([["s1:o1", { current: "failed", heldBy: null }]]))).toBeNull();
    expect(retryRefusal({ ...failed, kind: "repair" }, new Map())).toBe("repair");
    expect(retryRefusal(null, new Map())).toBe("missing");
  });

  it("is refused as a SaveHeadRefused at the store", async () => {
    await expect(heads.claimRetry({ uid: OWNER, identity: IDENTITY, fromAttempt: 1, allocation: {} })).rejects.toBeInstanceOf(SaveHeadRefused);
  });

  it("leaves leases as allocation sets them", async () => {
    const out = await submit();
    expect(out.leaseExpiresAt).toBe(T0 + COMMAND_LEASE_MS);
  });
});

describe("same-save adoption at the store (scope and deadline)", () => {
  const SERVICE_A = { scope: { serviceJobId: "job-a" }, scopeDigest: digest("scope-a"), deadline: "2026-12-10T13:00:00.000Z", issuer: "jobs-run@graffiticode-app.iam.gserviceaccount.com" };
  const SERVICE_B = { ...SERVICE_A, scope: { serviceJobId: "job-b" }, scopeDigest: digest("scope-b") };
  const allocation = (over: Record<string, unknown> = {}) => ({
    connectionId: "conn-1", taskId: "task-1", inputDigest: digest("input"), lang: "0176", request: REQUEST, worker: "jobs-1", now: T0, ...over,
  });
  const storeSubmit = (over = {}, uid = OWNER) => heads.submit({ uid, identity: IDENTITY, allocation: allocation(over) });

  it("answers another job's scope, or an unscoped save, as adoptable, carrying the winner's execution", async () => {
    const winner = await storeSubmit({ service: SERVICE_A });
    expect(winner).toMatchObject({ kind: "new", attempt: 1 });
    const otherJob = await storeSubmit({ service: SERVICE_B });
    expect(otherJob).toMatchObject({ kind: "adoptable", attempt: 1, protocol: "command" });
    expect(otherJob.command.commandId).toBe(winner.command.commandId);
    expect(await storeSubmit({})).toMatchObject({ kind: "adoptable", attempt: 1 });
    expect(await storeSubmit({ service: { ...SERVICE_A, deadline: "2026-12-10T14:00:00.000Z" } })).toMatchObject({ kind: "adoptable" });
    expect(await storeSubmit({ service: SERVICE_A })).toMatchObject({ kind: "reused" });
    expect(commandStore.commands.size).toBe(1);
  });

  it("adopts a scoped job's attempt from an unscoped console save the other way round", async () => {
    await storeSubmit({});
    expect(await storeSubmit({ service: SERVICE_A })).toMatchObject({ kind: "adoptable", attempt: 1 });
  });

  it("refuses another save even when only the input differs, writing nothing", async () => {
    await storeSubmit({ service: SERVICE_A });
    await expect(storeSubmit({ service: SERVICE_A, inputDigest: digest("other") })).rejects.toMatchObject({ reason: "idempotency-key-reused" });
    expect(commandStore.commands.size).toBe(1);
  });

  it("writes nothing when a new attempt is refused (a passed deadline)", async () => {
    await expect(storeSubmit({ service: SERVICE_A, refuseNew: { reason: "admission-deadline-passed" } })).rejects.toMatchObject({ reason: "admission-deadline-passed" });
    expect(heads.heads.size).toBe(0);
    expect(commandStore.commands.size).toBe(0);
    expect(invocationStore.keyRecord(OWNER, KEY1)).toBeNull();
  });

  it("gives concurrent first submits one command and one head", async () => {
    const results = await Promise.all(Array.from({ length: 8 }, (_, i) => storeSubmit({ worker: `jobs-${i}`, service: i % 2 ? SERVICE_A : SERVICE_B })));
    expect(results.filter(r => r.kind === "new")).toHaveLength(1);
    expect(new Set(results.map(r => r.command.commandId)).size).toBe(1);
    expect(commandStore.commands.size).toBe(1);
    expect(heads.heads.size).toBe(1);
  });
});

// The P1 exclusion: a retry claim and a repair's admission both write the
// predecessor, so a repair of attempt n and attempt n + 1 can never both run.
describe("retry claims exclude repairs of the predecessor", () => {
  const ADMISSION = { stages: { s1: { intents: [{ id: "save", fn: "save-to-itembank", op: "learnosity.write-items", occurrences: ["o1"] }], replay: 1 } }, recording: 1 };
  // Attempt 1, failed and repairable (B6's gates pass), with one failed occurrence.
  const failedRepairable = async () => {
    const first = await submit();
    settle(first.commandId, "failed", { outcomes: [["o1", "failed"]] });
    const command = commandStore.commands.get(first.commandId);
    commandStore.commands.set(first.commandId, { ...command, phase: "admitted", admission: ADMISSION, stages: { s1: { state: "ran", expansion: "closed", pinnedInput: digest("pinned") } } });
    return first;
  };
  // A repair of it, allocated (not yet admitted).
  const allocateRepairOf = async (originalId, key = "repair-1") => (await commandStore.allocate({
    uid: OWNER,
    connectionId: "conn-1",
    taskId: "task-1",
    inputDigest: digest("input"),
    idempotencyKey: key,
    lang: "0176",
    request: "{}",
    worker: "api-r",
    now: clock,
    repair: { repairOf: originalId, selection: [{ stage: "s1", occurrenceId: "o1" }] },
  })).command;
  const admit = repair => commandRecords.claimRepair({ commandId: repair.commandId, generation: 1, admission: ADMISSION });

  it("claim first: a repair allocated before the claim is refused at admission, and none is allowed after", async () => {
    const first = await failedRepairable();
    expect(repairGate(commandStore.commands.get(first.commandId))).toBeNull();
    const repair = await allocateRepairOf(first.commandId);
    const second = await claim(1);
    expect(second).toMatchObject({ headOutcome: "new", attempt: 2 });
    expect(commandStore.commands.get(first.commandId).supersededBy).toMatchObject({ commandId: second.commandId, attempt: 2 });
    await expect(admit(repair)).rejects.toMatchObject({ reason: "command-superseded" });
    expect(commandStore.commands.get(repair.commandId).phase).not.toBe("admitted");
    expect([...backend.docs.keys()].filter(k => k.startsWith(`commands/${first.commandId}/ledger/`))).toEqual([]);
    // A repair asked for afterwards is refused by the same gate.
    expect(repairGate(commandStore.commands.get(first.commandId))).toBe("command-superseded");
  });

  it("repair first: an admitted repair blocks the claim while it runs; the claim proceeds once it has finished cleanly failed", async () => {
    const first = await failedRepairable();
    const repair = await allocateRepairOf(first.commandId);
    await admit(repair);
    expect(commandStore.commands.get(first.commandId).admittedRepairs).toEqual([repair.commandId]);
    await denied(claim(1), "attempt-not-retryable", { status: "repair-pending" });
    expect((await resolve()).attempt).toBe(1);
    expect(commandStore.commands.get(first.commandId).supersededBy).toBeUndefined();
    // The repair finishes and its occurrence stays failed: nothing was written.
    commandStore.commands.set(repair.commandId, { ...commandStore.commands.get(repair.commandId), status: "failed" });
    backend.docs.set(`commands/${first.commandId}/ledger/s1:o1`, { ...backend.docs.get(`commands/${first.commandId}/ledger/s1:o1`), status: "failed" });
    expect(await claim(1)).toMatchObject({ headOutcome: "new", attempt: 2 });
  });

  it("an admitted repair that has finished but applied something still blocks the claim", async () => {
    const first = await failedRepairable();
    const repair = await allocateRepairOf(first.commandId);
    await admit(repair);
    commandStore.commands.set(repair.commandId, { ...commandStore.commands.get(repair.commandId), status: "completed" });
    backend.docs.set(`commands/${first.commandId}/ledger/s1:o1`, { ...backend.docs.get(`commands/${first.commandId}/ledger/s1:o1`), status: "completed" });
    await denied(claim(1), "attempt-not-retryable", { status: "repaired" });
  });

  it("records an admitted repair only on a save attempt, so other repairs write the original no more than before", async () => {
    const other = await policy.allocateCommand({
      caller: GATEWAY, user: { uid: OWNER }, connectionId: "conn-1", taskId: "task-1", inputDigest: digest("input"), idempotencyKey: "key-1", lang: "0176", request: REQUEST, worker: "api-1",
    });
    settle(other.commandId, "failed", { outcomes: [["o1", "failed"]] });
    commandStore.commands.set(other.commandId, {
      ...commandStore.commands.get(other.commandId), phase: "admitted", admission: ADMISSION, stages: { s1: { state: "ran", expansion: "closed", pinnedInput: digest("pinned") } },
    });
    const before = structuredClone(commandStore.commands.get(other.commandId));
    await admit(await allocateRepairOf(other.commandId));
    expect(commandStore.commands.get(other.commandId)).toEqual(before);
  });

  it("concurrently: exactly one of the claim and the admission wins", async () => {
    for (let i = 0; i < 6; i++) {
      await build();
      const first = await failedRepairable();
      const repair = await allocateRepairOf(first.commandId);
      const [claimed, admitted] = await Promise.allSettled(i % 2 ? [claim(1), admit(repair)] : [admit(repair), claim(1)].reverse());
      const wins = [claimed.status === "fulfilled", admitted.status === "fulfilled"];
      expect(wins.filter(Boolean)).toHaveLength(1);
      const original = commandStore.commands.get(first.commandId);
      if (wins[0]) expect(original.supersededBy).toBeDefined();
      else expect(original.admittedRepairs).toEqual([repair.commandId]);
    }
  });
});
