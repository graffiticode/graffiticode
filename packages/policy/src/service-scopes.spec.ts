// D-3: the service-scope claim and admission deadline at Policy
// (docs/service-scope-contract.md), against memory stores. Inert unless
// SERVICE_SCOPES is on; issued only by a `serviceRuntime` caller the gateway
// names; bound immutably; checked at allocation, admission, bind (the
// budget, once per logical occurrence) and every effect authorization;
// inherited, narrow-only, by repairs; and never a manufactured outcome.
import { generateKeyPair, exportJWK } from "jose";
import { REGISTRY_VERSION } from "@graffiticode/common/protected-registry";
import { encodeChainId } from "@graffiticode/common/chain";
import { GRAFFITICODE, parseInstallationRegistry } from "@graffiticode/common/installations";
import { canonicalDigest } from "@graffiticode/common/canonical";
import {
  createPolicy,
  PolicyDenied,
  createLocalSigner,
  createMemoryConnectionStore,
  createMemoryInvocationStore,
  createMemoryLeaseFence,
  createMemoryApprovals,
  createMemoryPublicationStore,
  createMemoryCommandStore,
  createMemoryCommandBackend,
  createCommandRecords,
  createProtectedSwitch,
  createInstallations,
  runtimeOccurrenceId,
  ownableBy,
  parseServiceScopes,
} from "./index.js";
import { overBudget, budgetExceeded } from "./command-records.js";

const OWNER = "0xowner";
const GATEWAY = { role: "gateway" };
const L0176 = { role: "compiler", lang: "0176" };
const BROKER = { role: "broker" };
const CONSOLE = { role: "console" };
const hex = c => c.repeat(64);
const IMAGE_176 = `sha256:${hex("1")}`;
const IMAGE_000 = `sha256:${hex("0")}`;
const TASKS = ["task-data", "task-prog"];
const WRITE = "learnosity.write-items";
const THUMB = "gcs.put-thumbnail";
const ARGD = hex("a");
const ARGS = "{\"items\":[1]}";
const T0 = Date.parse("2026-12-08T12:00:00.000Z");
const HOUR = 3600 * 1000;

const SA = name => `${name}@p.iam.gserviceaccount.com`;
const RUNTIME = SA("jobs");
const PROXY = SA("rest");
const OTHER_RUNTIME = SA("alpha-jobs");
const entry = (id, n, api = {}) => ({
  id,
  callers: { api, policy: { [SA(`${id}-console`)]: { role: "console" } } },
  itemAuthority: { url: `https://console.${id}.example/item-authority`, audience: `https://console.${id}.example` },
  actAsSecret: `${id}-act-as:${n}`,
  internalKey: `${id}-internal-key:${n}`,
});
const REGISTRY = parseInstallationRegistry({
  revision: 9,
  installations: [
    entry(GRAFFITICODE, 1, { [RUNTIME]: { role: "frontend", serviceRuntime: true }, [PROXY]: { role: "frontend" } }),
    entry("alpha", 2, { [OTHER_RUNTIME]: { role: "frontend", serviceRuntime: true } }),
  ],
});

const manifests = () => [
  { stage: "s0", lang: "0000", sourceDigest: hex("b"), programDigest: hex("c"), optionsDigest: hex("d"), revision: "l0000-r1", imageDigest: IMAGE_000, registryVersion: 0, requiredFunctions: [] },
  { stage: "s1", lang: "0176", sourceDigest: hex("e"), programDigest: hex("f"), optionsDigest: hex("d"), revision: "l0176-r1", imageDigest: IMAGE_176, registryVersion: REGISTRY_VERSION, requiredFunctions: ["save-to-itembank", "init"], replay: 1 },
];
const approved = (lang, revision, imageDigest): [string, any] => [`${lang}/${revision}`, {
  lang, revision, imageDigest, tag: `t-${revision}`, tagUrl: `https://t-${revision}---svc.run.app`, status: "approved", contractVersions: [1, 2],
}];
const INTENTS = [
  { id: "save", fn: "save-to-itembank", op: WRITE, occurrences: ["n1.0"] },
  { id: "batch", fn: "save-to-itembank", op: WRITE, runtime: true, bounds: { maxOccurrences: 2 } },
];
const MODEL_S1 = JSON.stringify({ lang: "0176", kind: "plan", carried: { p: 1 }, intents: INTENTS });
const MODEL_S0 = JSON.stringify({ lang: "0000", kind: "value", carried: [1, 2] });
const B = n => runtimeOccurrenceId("batch", `b${n}`);

const SCOPE = { serviceId: "item-bank-save", definitionVersion: hex("7"), serviceJobId: "job-42", actions: [WRITE], limits: { maxOperations: 3 } };
const DEADLINE = new Date(T0 + HOUR).toISOString();
// Within a command's lease (a minute), so its owner can still act after it.
const SOON = new Date(T0 + 30_000).toISOString();
const PAST_SOON = T0 + 30_000;

let policy;
let commandStore;
let records;
let clock;
let receipts;
let reconciled;
let audits;
let build;

beforeEach(async () => {
  const pair = await generateKeyPair("ES256", { extractable: true });
  const signer = await createLocalSigner({ privateJwk: await exportJWK(pair.privateKey), kid: "k1" });
  const jwks = { keys: [{ ...(await exportJWK(pair.publicKey)), kid: "k1", alg: "ES256", use: "sig" }] };
  clock = T0;
  receipts = [];
  reconciled = () => [];
  audits = [];
  let stores = null;
  // `keep`: the same stores under a Policy built again (another flag), as a
  // release changes Policy's configuration and not its data.
  build = ({ serviceScopes = true, registry = REGISTRY, keep = false } = {}) => {
    if (!keep || !stores) {
      const leases = new Map();
      const invocationStore = createMemoryInvocationStore({ leases });
      stores = { leases, invocationStore, connections: createMemoryConnectionStore([{ connectionId: "conn-1", ownerUid: OWNER, backend: "learnosity", status: "active" }]), publications: createMemoryPublicationStore() };
      commandStore = createMemoryCommandStore({ invocationStore });
      records = createCommandRecords({ backend: createMemoryCommandBackend({ commandStore }), now: () => clock });
    }
    const { leases, invocationStore } = stores;
    policy = createPolicy({
      signer,
      jwks,
      connections: stores.connections,
      invocations: invocationStore,
      commands: commandStore,
      commandRecords: records,
      brokerReceipts: async ({ invocationId: inv, operationIds }) => ({
        invocationId: inv,
        operations: receipts.filter(r => r.operationId.startsWith(`${inv}/`) && (!operationIds || operationIds.includes(r.operationId))),
      }),
      brokerReconcile: async ({ invocationId: inv }) => ({ invocationId: inv, operations: reconciled(inv) }),
      publications: stores.publications,
      audit: async r => { audits.push(r); },
      protectedSwitch: createProtectedSwitch({ readFlag: async () => ({ enabled: true }) }),
      approvals: createMemoryApprovals(new Map([approved("0000", "l0000-r1", IMAGE_000), approved("0176", "l0176-r1", IMAGE_176)])),
      fence: createMemoryLeaseFence({ leases, now: () => clock }),
      installations: createInstallations(registry),
      serviceScopes,
      now: () => clock,
    });
  };
  build();
});

const denied = async (promise, reason, detail = undefined) => {
  await expect(promise).rejects.toBeInstanceOf(PolicyDenied);
  await promise.catch(e => {
    expect(e.reason).toBe(reason);
    if (detail !== undefined) expect(e.detail).toEqual(detail);
  });
};
const allocate = (over: Record<string, unknown> = {}) => policy.allocateCommand({
  caller: GATEWAY,
  user: { uid: OWNER },
  connectionId: "conn-1",
  taskId: encodeChainId(TASKS),
  inputDigest: hex("9"),
  idempotencyKey: "job-1",
  lang: "0176",
  request: "{}",
  worker: "api-1",
  scoped: true,
  serviceScope: SCOPE,
  deadline: DEADLINE,
  callerHeader: RUNTIME,
  serviceScopes: 1,
  ...over,
});
const writeAs = (commandId, generation = 1) => (fn, args) => policy.commandWrite({ caller: GATEWAY, commandId, generation, fn, args });
const read = async (commandId, what) => (await policy.commandRead({ caller: GATEWAY, commandId, what }))[what];
const admit = commandId => policy.admitCommand({ caller: GATEWAY, commandId, generation: 1, taskIds: TASKS, stages: manifests(), recording: 1 });
const install = async commandId => {
  const write = writeAs(commandId);
  await write("installModel", { stage: "s0", text: MODEL_S0 });
  await write("installModel", { stage: "s1", text: MODEL_S1 });
};
const bindSave = commandId => writeAs(commandId)("bindOccurrence", { stage: "s1", occurrenceId: "n1.0", intentId: "save", args: ARGS, argd: ARGD });
const bindBatch = (commandId, n) => writeAs(commandId)("bindOccurrence", { stage: "s1", occurrenceId: B(n), intentId: "batch", expansionKey: `b${n}`, args: ARGS, argd: ARGD });
const session = async commandId => (await policy.commandSession({ caller: GATEWAY, commandId, generation: 1, stage: "s1" })).sessionToken;
const mint = (sessionToken, occurrenceId, op = WRITE) => policy.mint({ caller: L0176, sessionToken, fn: "save-to-itembank", op, occurrenceId, argsDigest: ARGD });
const authorize = executionToken => policy.authorizeExecution({ caller: BROKER, executionToken, op: WRITE, argsDigest: ARGD, step: "questions", purpose: "dispatch", after: null });
// An admitted, scoped command with its input installed.
const admitted = async (over = {}) => {
  const command = await allocate(over);
  await install(command.commandId);
  await admit(command.commandId);
  await writeAs(command.commandId)("installInput", { stage: "s1", text: "{\"data\":{\"items\":[1]}}" });
  return command;
};

describe("the flag", () => {
  it("parses SERVICE_SCOPES strictly, off by default", () => {
    expect(parseServiceScopes(undefined)).toBe(false);
    expect(parseServiceScopes("off")).toBe(false);
    expect(parseServiceScopes("on")).toBe(true);
    expect(() => parseServiceScopes("true")).toThrow(/SERVICE_SCOPES/);
  });

  it("refuses every scope while off, and allocates nothing", async () => {
    build({ serviceScopes: false });
    await denied(allocate(), "service-scopes-disabled");
    expect(commandStore.commands.size).toBe(0);
  });

  it("refuses a scope on the unscoped route rather than dropping it", async () => {
    await denied(allocate({ scoped: false }), "service-scope-invalid", { field: "service-scope" });
    await denied(allocate({ scoped: false, serviceScope: undefined }), "service-scope-invalid", { field: "service-scope" });
    expect(commandStore.commands.size).toBe(0);
  });
});

describe("the issuer", () => {
  it("is a serviceRuntime caller of the attested installation, named by the gateway", async () => {
    await denied(allocate({ callerHeader: undefined }), "service-scope-unverified");
    await denied(allocate({ callerHeader: PROXY }), "service-scope-unverified");
    await denied(allocate({ callerHeader: SA("unknown") }), "service-scope-unverified");
    await denied(allocate({ callerHeader: OTHER_RUNTIME }), "service-scope-unverified");
    await denied(allocate({ caller: { role: "console" } }), "caller-not-entry-point");
    expect(commandStore.commands.size).toBe(0);
    const out = await allocate();
    expect(commandStore.commands.get(out.commandId)).toMatchObject({ issuer: RUNTIME, serviceScopes: 1 });
  });

  it("is never stood in for by a Policy without a registry (leniency)", async () => {
    build({ registry: null });
    await denied(allocate(), "service-scope-unverified");
  });

  it("needs a worker that enforces scopes", async () => {
    await denied(allocate({ serviceScopes: 0 }), "worker-unsupported");
  });

  it("never comes with a preview or an anonymous capture", async () => {
    await denied(allocate({ preview: true }), "service-scope-invalid", { field: "service-scope" });
    await denied(allocate({ anonymous: true, user: null, connectionId: null, scopes: 1 }), "service-scope-invalid", { field: "service-scope" });
  });
});

describe("the claim", () => {
  it("refuses malformed claims by field, and a scope without a deadline", async () => {
    await denied(allocate({ serviceScope: { ...SCOPE, extra: 1 } }), "service-scope-invalid", { field: "service-scope" });
    await denied(allocate({ serviceScope: { ...SCOPE, serviceId: "Item Bank" } }), "service-scope-invalid", { field: "service-id" });
    await denied(allocate({ serviceScope: { ...SCOPE, definitionVersion: "v1" } }), "service-scope-invalid", { field: "definition-version" });
    await denied(allocate({ serviceScope: { ...SCOPE, actions: ["learnosity.sign-items-preview"] } }), "service-scope-invalid", { field: "actions" });
    await denied(allocate({ serviceScope: { ...SCOPE, actions: [WRITE, WRITE] } }), "service-scope-invalid", { field: "actions" });
    await denied(allocate({ serviceScope: { ...SCOPE, limits: { maxOperations: 0 } } }), "service-scope-invalid", { field: "limits" });
    await denied(allocate({ deadline: undefined }), "service-scope-invalid", { field: "deadline" });
    await denied(allocate({ deadline: "tomorrow" }), "service-scope-invalid", { field: "deadline" });
    await denied(allocate({ serviceScope: undefined }), "service-scope-invalid", { field: "service-scope" });
  });

  it("binds the canonical claim's digest and the normalized deadline, and echoes them", async () => {
    const out = await allocate({ serviceScope: { ...SCOPE, actions: [WRITE, THUMB] }, deadline: "2026-12-08T14:00:00+01:00" });
    const digest = canonicalDigest({ ...SCOPE, actions: [THUMB, WRITE] });
    expect(out).toMatchObject({ scopeDigest: digest, deadline: DEADLINE });
    expect(commandStore.commands.get(out.commandId)).toMatchObject({ binding: { scopeDigest: digest, deadline: DEADLINE }, serviceScope: { actions: [THUMB, WRITE], digest } });
    // Another spelling of the same instant is the same binding.
    expect(await allocate({ serviceScope: { ...SCOPE, actions: [THUMB, WRITE] }, deadline: "2026-12-08T13:00:00.000Z" })).toMatchObject({ commandId: out.commandId, reused: true });
  });

  it("refuses a key reused with another scope, another deadline, or none", async () => {
    await allocate();
    await denied(allocate({ serviceScope: { ...SCOPE, serviceJobId: "job-43" } }), "idempotency-key-reused");
    await denied(allocate({ deadline: new Date(T0 + 2 * HOUR).toISOString() }), "idempotency-key-reused");
    await denied(allocate({ scoped: false, serviceScope: undefined, deadline: undefined, callerHeader: undefined, serviceScopes: 0 }), "idempotency-key-reused");
  });

  it("refuses scoping a key an unscoped command holds", async () => {
    await allocate({ scoped: false, serviceScope: undefined, deadline: undefined });
    await denied(allocate(), "idempotency-key-reused");
  });
});

describe("the deadline at allocation", () => {
  it("must be after Policy's clock and within 24 hours of it", async () => {
    await denied(allocate({ deadline: new Date(T0).toISOString() }), "admission-deadline-passed");
    await denied(allocate({ deadline: new Date(T0 + 24 * HOUR + 1).toISOString() }), "service-scope-invalid", { field: "deadline" });
    expect(commandStore.commands.size).toBe(0);
    expect(await allocate({ deadline: new Date(T0 + 24 * HOUR).toISOString() })).toMatchObject({ reused: false });
  });

  it("resolves an identical-key replay after expiry, renewing nothing", async () => {
    const out = await allocate();
    clock = T0 + 2 * HOUR;
    const replay = await allocate();
    expect(replay).toMatchObject({ commandId: out.commandId, reused: true, deadline: DEADLINE });
    // A new key after expiry is refused.
    await denied(allocate({ idempotencyKey: "job-2" }), "admission-deadline-passed");
  });
});

describe("older workers", () => {
  it("can't own, lease, take over or sweep a scoped record; an unscoped one is unaffected", async () => {
    const out = await allocate();
    const stored = commandStore.commands.get(out.commandId);
    expect(ownableBy(stored, { recording: 1, repairs: 1, scopes: 1, installations: 1 })).toBe(false);
    expect(ownableBy(stored, { serviceScopes: 1 })).toBe(true);
    await denied(policy.leaseCommand({ caller: GATEWAY, commandId: out.commandId, worker: "api-1", generation: 1 }), "worker-unsupported");
    clock = T0 + 10 * 60 * 1000;
    await denied(policy.leaseCommand({ caller: GATEWAY, commandId: out.commandId, worker: "old", generation: 1, takeOver: true }), "worker-unsupported");
    expect((await policy.dueCommands({ caller: GATEWAY })).commands).toEqual([]);
    expect((await policy.dueCommands({ caller: GATEWAY, serviceScopes: 1 })).commands.map(c => c.commandId)).toEqual([out.commandId]);
    const unscoped = await allocate({ idempotencyKey: "plain", scoped: false, serviceScope: undefined, deadline: undefined });
    expect(ownableBy(commandStore.commands.get(unscoped.commandId), {})).toBe(true);
  });
});

describe("admission", () => {
  it("refuses an intent whose operation the scope doesn't allow, recorded as the admission's refusal", async () => {
    const out = await allocate({ serviceScope: { ...SCOPE, actions: [THUMB] } });
    await install(out.commandId);
    await denied(admit(out.commandId), "service-scope-exceeded", { operation: WRITE });
    expect(commandStore.commands.get(out.commandId).admissionRefusal).toMatchObject({ reason: "service-scope-exceeded" });
  });

  it("refuses after the deadline", async () => {
    const out = await allocate({ deadline: SOON });
    await install(out.commandId);
    clock = PAST_SOON;
    await denied(admit(out.commandId), "admission-deadline-passed");
  });
});

describe("the operation budget", () => {
  it("counts each logical occurrence once, at its first bind", async () => {
    const out = await admitted({ serviceScope: { ...SCOPE, limits: { maxOperations: 2 } } });
    await bindSave(out.commandId);
    // A rebind counts nothing.
    expect(await bindSave(out.commandId)).toMatchObject({ bound: false });
    await bindBatch(out.commandId, 1);
    // Mints, per-effect checks and token retries consume nothing either.
    const sessionToken = await session(out.commandId);
    const first = await mint(sessionToken, B(1));
    await authorize(first.executionToken);
    await authorize(first.executionToken);
    await mint(sessionToken, B(1));
    // The third logical occurrence is over the budget: a bind refusal,
    // recorded as bind refusals are (no token was ever issued for it).
    await denied(bindBatch(out.commandId, 2), "service-scope-exceeded");
    expect((await read(out.commandId, "refusals")).map(r => [r.occurrenceId, r.reason])).toEqual([[B(2), "service-scope-exceeded"]]);
  });
});

describe("the budget helpers", () => {
  const lineage = { serviceScope: { limits: { maxOperations: 3 } }, counts: { bound: 2 }, repairCounts: { byIntent: { "s1/batch": 1 } } };
  const narrowed = n => ({ serviceScope: { limits: { maxOperations: n } } });
  it("are cumulative over the original and its repairs, under the narrower limit", () => {
    expect(overBudget(lineage, null)).toBe(true);
    expect(budgetExceeded(lineage, null)).toBe(false);
    expect(budgetExceeded(lineage, narrowed(3))).toBe(false);
    // Past a repair's narrower budget: bind refuses it even an occurrence
    // counted already.
    expect(budgetExceeded(lineage, narrowed(2))).toBe(true);
    expect(budgetExceeded({ counts: { bound: 9 } }, null)).toBe(false);
  });
});

describe("effect authorization", () => {
  it("refuses a mint after the deadline without recording an outcome while an earlier token can still be used", async () => {
    const out = await admitted({ deadline: SOON });
    await bindBatch(out.commandId, 1);
    const sessionToken = await session(out.commandId);
    const { executionToken } = await mint(sessionToken, B(1));
    clock = PAST_SOON;
    await denied(mint(sessionToken, B(1)), "admission-deadline-passed");
    await denied(authorize(executionToken), "admission-deadline-passed");
    expect(await read(out.commandId, "outcomes")).toEqual([]);
    expect(await read(out.commandId, "refusals")).toEqual([]);
    // The command stays pending: the deadline settles nothing.
    expect(commandStore.commands.get(out.commandId).status).toBe("pending");
  });

  it("lets a receipt decide an occurrence refused after the deadline", async () => {
    const out = await admitted({ deadline: SOON });
    await bindBatch(out.commandId, 1);
    const sessionToken = await session(out.commandId);
    const { operationId } = await mint(sessionToken, B(1));
    receipts.push({ operationId, status: "succeeded", recorded: true, steps: [], result: { saved: true, references: ["i-1"] } });
    clock = PAST_SOON;
    await denied(mint(sessionToken, B(1)), "admission-deadline-passed");
    expect((await read(out.commandId, "outcomes")).map(o => [o.occurrenceId, o.outcome, o.source])).toEqual([[B(1), "completed", "receipt"]]);
  });

  it("refuses an operation outside the scope at mint, as definite, through settleRefusal", async () => {
    const out = await admitted({ serviceScope: { ...SCOPE, actions: [THUMB, WRITE] } });
    // Narrow the stored scope as a repair's would be, to reach the check.
    const stored = commandStore.commands.get(out.commandId);
    commandStore.commands.set(out.commandId, { ...stored, serviceScope: { ...stored.serviceScope, actions: [THUMB] } });
    await bindBatch(out.commandId, 1);
    const sessionToken = await session(out.commandId);
    await denied(mint(sessionToken, B(1)), "service-scope-exceeded");
    // No token was ever issued: the refusal is recorded failed.
    expect((await read(out.commandId, "outcomes")).map(o => [o.occurrenceId, o.outcome, o.source])).toEqual([[B(1), "failed", "policy-refusal"]]);
  });
});

describe("repairs", () => {
  // A scoped original: n1.0 saved, b1 failed, finished partial.
  const runOriginal = async (scope = SCOPE) => {
    const out = await admitted({ serviceScope: scope });
    await bindSave(out.commandId);
    await bindBatch(out.commandId, 1);
    const op = occ => `${out.invocationId}/s1/${occ}`;
    receipts.push({ operationId: op("n1.0"), status: "succeeded", recorded: true, steps: [], result: { saved: true, references: ["i-1"] } });
    receipts.push({ operationId: op(B(1)), status: "failed", recorded: true, steps: [] });
    const write = writeAs(out.commandId);
    await policy.settleCommand({ caller: GATEWAY, commandId: out.commandId, generation: 1 });
    await write("recordLost", { stage: "s1" });
    await write("closeStage", { stage: "s1", occurrences: { save: ["n1.0"], batch: [B(1)] } });
    await write("installOutput", { stage: "s1", text: "{\"data\":{\"saved\":true}}" });
    await write("markNotReached", { stages: ["s0"] });
    return write("finish", { result: null });
  };
  const repairOf = (original, over: Record<string, unknown> = {}) => policy.allocateRepair({
    caller: GATEWAY,
    user: { uid: OWNER },
    commandId: original.commandId,
    idempotencyKey: "repair-1",
    worker: "api-r",
    deadline: new Date(clock + HOUR).toISOString(),
    callerHeader: RUNTIME,
    serviceScopes: 1,
    ...over,
  });

  it("binds its own deadline, inherits the scope, and needs a verified issuer", async () => {
    const original = await runOriginal();
    clock = T0 + 2 * HOUR; // the original's deadline has passed
    await denied(repairOf(original, { deadline: undefined }), "service-scope-invalid", { field: "deadline" });
    await denied(repairOf(original, { callerHeader: PROXY }), "service-scope-unverified");
    const repair = await repairOf(original);
    expect(repair).toMatchObject({ scopeDigest: original.scopeDigest ?? commandStore.commands.get(original.commandId).serviceScope.digest, deadline: new Date(T0 + 3 * HOUR).toISOString() });
  });

  it("may only narrow the scope", async () => {
    const original = await runOriginal({ ...SCOPE, actions: [THUMB, WRITE] });
    await denied(repairOf(original, { serviceScope: { ...SCOPE, actions: [THUMB, WRITE], limits: { maxOperations: 4 } } }), "service-scope-exceeded");
    await denied(repairOf(original, { serviceScope: { ...SCOPE, serviceId: "other-service", actions: [WRITE] } }), "service-scope-exceeded");
    const narrower = await repairOf(original, { serviceScope: { ...SCOPE, actions: [WRITE], limits: { maxOperations: 2 } } });
    expect(commandStore.commands.get(narrower.commandId).serviceScope).toMatchObject({ actions: [WRITE], limits: { maxOperations: 2 } });
  });

  it("can't add a scope to an unscoped original's repair", async () => {
    const plain = await allocate({ idempotencyKey: "plain", scoped: false, serviceScope: undefined, deadline: undefined });
    await denied(policy.allocateRepair({ caller: GATEWAY, user: { uid: OWNER }, commandId: plain.commandId, idempotencyKey: "r", worker: "w", serviceScope: SCOPE, deadline: DEADLINE }), "service-scope-invalid");
  });

  it("shares the original's budget: a resumed occurrence new to its stage counts against it, and nothing resets it", async () => {
    const original = await runOriginal({ ...SCOPE, limits: { maxOperations: 2 } });
    const repair = await repairOf(original);
    await policy.admitCommand({ caller: GATEWAY, commandId: repair.commandId, generation: 1 });
    // b1 is the original's, counted already.
    expect(await bindBatch(repair.commandId, 1)).toMatchObject({ bound: true });
    // b2 would be a third logical occurrence across the original and repair.
    await denied(bindBatch(repair.commandId, 2), "service-scope-exceeded");
    expect((await read(repair.commandId, "refusals")).map(r => [r.occurrenceId, r.reason])).toEqual([[B(2), "service-scope-exceeded"]]);
  });

  it("never comes with a preview, and allocates nothing", async () => {
    const original = await runOriginal();
    const before = commandStore.commands.size;
    await denied(repairOf(original, { preview: true }), "service-scope-invalid", { field: "service-scope" });
    expect(commandStore.commands.size).toBe(before);
  });

  it("can't narrow the budget below what the lineage consumed; a replay and a rebind still answer", async () => {
    // n1.0 and b1 are bound: two of three consumed.
    const original = await runOriginal({ ...SCOPE, limits: { maxOperations: 3 } });
    const at = (maxOperations, idempotencyKey) => repairOf(original, { idempotencyKey, serviceScope: { ...SCOPE, limits: { maxOperations } } });
    const before = commandStore.commands.size;
    await denied(at(1, "repair-narrow"), "service-scope-exceeded");
    expect(commandStore.commands.size).toBe(before);
    // Exactly what was consumed is allowed.
    const narrow = await at(2, "repair-b");
    await policy.admitCommand({ caller: GATEWAY, commandId: narrow.commandId, generation: 1 });
    expect(await bindBatch(narrow.commandId, 1)).toMatchObject({ bound: true });
    // Another repair raises the lineage's total to three, past this one's two.
    const raise = () => {
      const stored = commandStore.commands.get(original.commandId);
      commandStore.commands.set(original.commandId, { ...stored, repairCounts: { byIntent: { "s1/batch": 1 } } });
    };
    raise();
    // Its key still answers from its record, and its rebind is acknowledged;
    // a new repair that narrow is refused.
    expect(await at(2, "repair-b")).toMatchObject({ commandId: narrow.commandId, reused: true });
    expect(await bindBatch(narrow.commandId, 1)).toMatchObject({ bound: false });
    await denied(at(2, "repair-c"), "service-scope-exceeded");
  });

  it("refuses, at bind, an occurrence counted already once the total passed its narrower budget", async () => {
    const original = await runOriginal({ ...SCOPE, limits: { maxOperations: 3 } });
    const narrow = await repairOf(original, { serviceScope: { ...SCOPE, limits: { maxOperations: 2 } } });
    await policy.admitCommand({ caller: GATEWAY, commandId: narrow.commandId, generation: 1 });
    const stored = commandStore.commands.get(original.commandId);
    commandStore.commands.set(original.commandId, { ...stored, repairCounts: { byIntent: { "s1/batch": 1 } } });
    await denied(bindBatch(narrow.commandId, 1), "service-scope-exceeded");
  });

  it("checks its own effects against its own scope, and refuses after its own deadline", async () => {
    const original = await runOriginal();
    const repair = await repairOf(original, { deadline: new Date(clock + 30_000).toISOString() });
    await policy.admitCommand({ caller: GATEWAY, commandId: repair.commandId, generation: 1 });
    await bindBatch(repair.commandId, 1);
    const sessionToken = await session(repair.commandId);
    await mint(sessionToken, B(1));
    clock += 30_000;
    await denied(mint(sessionToken, B(1)), "admission-deadline-passed");
  });
});

describe("reconciliation", () => {
  it("records a scoped command's verdict only for an operation its scope allows", async () => {
    const out = await admitted({ serviceScope: { ...SCOPE, actions: [THUMB, WRITE] } });
    await bindBatch(out.commandId, 1);
    const sessionToken = await session(out.commandId);
    const { operationId } = await mint(sessionToken, B(1));
    // Its response lost: uncertain, which reconciliation can settle.
    await policy.settleCommand({ caller: GATEWAY, commandId: out.commandId, generation: 1 });
    await writeAs(out.commandId)("recordLost", { stage: "s1" });
    expect((await read(out.commandId, "outcomes")).map(o => o.outcome)).toEqual(["uncertain"]);
    const stored = commandStore.commands.get(out.commandId);
    commandStore.commands.set(out.commandId, { ...stored, serviceScope: { ...stored.serviceScope, actions: [THUMB] } });
    reconciled = () => [{ operationId, verdict: "applied", final: true, result: { saved: true } }];
    await policy.reconcile({ caller: CONSOLE, user: { uid: OWNER }, connectionId: "conn-1", invocationId: out.invocationId });
    expect(await read(out.commandId, "ledger")).toEqual([]);
    expect(audits.some(a => a.event === "command-ledger" && a.reason === "service-scope-exceeded")).toBe(true);
    // Allowed again, it is recorded; the binding never changes.
    commandStore.commands.set(out.commandId, { ...commandStore.commands.get(out.commandId), serviceScope: stored.serviceScope });
    await policy.reconcile({ caller: CONSOLE, user: { uid: OWNER }, connectionId: "conn-1", invocationId: out.invocationId });
    expect((await read(out.commandId, "ledger")).map(e => e.source)).toEqual(["reconciliation"]);
    expect(commandStore.commands.get(out.commandId).binding).toEqual(stored.binding);
  });

  // An uncertain occurrence of an operation outside the stored scope.
  const outOfScope = async () => {
    const out = await admitted({ serviceScope: { ...SCOPE, actions: [THUMB, WRITE] } });
    await bindBatch(out.commandId, 1);
    const { operationId } = await mint(await session(out.commandId), B(1));
    await policy.settleCommand({ caller: GATEWAY, commandId: out.commandId, generation: 1 });
    await writeAs(out.commandId)("recordLost", { stage: "s1" });
    const stored = commandStore.commands.get(out.commandId);
    commandStore.commands.set(out.commandId, { ...stored, serviceScope: { ...stored.serviceScope, actions: [THUMB] } });
    reconciled = () => [{ operationId, verdict: "applied", final: true, result: { saved: true } }];
    return out;
  };

  it("fails closed when the command can't be read: nothing is recorded", async () => {
    const out = await outOfScope();
    const get = commandStore.get;
    commandStore.get = async () => { throw new Error("unavailable"); };
    try {
      await policy.reconcile({ caller: CONSOLE, user: { uid: OWNER }, connectionId: "conn-1", invocationId: out.invocationId });
    } finally {
      commandStore.get = get;
    }
    expect(await read(out.commandId, "ledger")).toEqual([]);
  });

  it("fails closed when the occurrence can't be read, without calling it out of scope", async () => {
    const out = await outOfScope();
    const stored = commandStore.commands.get(out.commandId);
    // In scope, so only the failed read keeps it from the ledger.
    commandStore.commands.set(out.commandId, { ...stored, serviceScope: { ...stored.serviceScope, actions: [THUMB, WRITE] } });
    const getOccurrence = records.getOccurrence;
    records.getOccurrence = async () => { throw new Error("unavailable"); };
    try {
      await policy.reconcile({ caller: CONSOLE, user: { uid: OWNER }, connectionId: "conn-1", invocationId: out.invocationId });
    } finally {
      records.getOccurrence = getOccurrence;
    }
    expect(await read(out.commandId, "ledger")).toEqual([]);
    expect(audits.some(a => a.event === "command-ledger")).toBe(false);
  });
});

// D-3 audit: Policy's records of a scoped request name the caller the
// authenticated gateway attested (a service account the registry lists for
// the installation, or a fixed marker) and the gateway's own request id,
// whatever is decided, the flag off included. Nothing else changes: the same
// checks in the same order, the same reasons, and nothing allocated on a
// refusal.
describe("the audit of a scoped request", () => {
  const GATEWAY_REQUEST = "5f0c2b1e-8a4d-4c55-9a7e-1d2c3b4a5f60";
  const scopedAudits = () => audits.filter(r => r.event === "command" || r.event === "command-repair");
  const last = () => scopedAudits().at(-1);
  // Every outcome of one request, with and without the gateway's request id:
  // the id is recorded and changes nothing else.
  const outcome = async over => {
    const before = commandStore.commands.size;
    const result = await allocate(over).then(v => ({ allowed: v.commandId }), e => ({ reason: e.reason, detail: e.detail }));
    return { result, allocated: commandStore.commands.size - before, record: last() };
  };

  it("records the attested caller and the gateway's request id on a refusal while the flag is off, allocating nothing", async () => {
    build({ serviceScopes: false });
    const { result, allocated, record } = await outcome({ gatewayRequestId: GATEWAY_REQUEST });
    expect(result).toEqual({ reason: "service-scopes-disabled", detail: undefined });
    expect(allocated).toBe(0);
    expect(record).toMatchObject({
      event: "command",
      outcome: "denied",
      reason: "service-scopes-disabled",
      callerRole: "gateway",
      installation: GRAFFITICODE,
      gatewayAttestedCaller: RUNTIME,
      gatewayRequestId: GATEWAY_REQUEST,
    });
    expect(commandStore.commands.size).toBe(0);
  });

  it("names a caller the registry lists for the installation, whatever its mark, and a marker for anything else", async () => {
    build({ serviceScopes: false });
    const cases: [string | undefined, string | undefined][] = [
      [RUNTIME, RUNTIME],
      [PROXY, PROXY], // listed, not a service runtime: still the caller Policy saw
      [OTHER_RUNTIME, "unrecognized"], // another installation's caller
      [SA("unknown"), "unrecognized"],
      ["alice@example.com", "unrecognized"],
      ["not an address\nwith a newline", "unrecognized"],
      [undefined, undefined], // no header: nothing attested
    ];
    for (const [header, recorded] of cases) {
      const { result, record } = await outcome({ callerHeader: header, gatewayRequestId: GATEWAY_REQUEST });
      expect(result.reason).toBe("service-scopes-disabled");
      expect(record.gatewayAttestedCaller).toBe(recorded);
      expect(record.gatewayRequestId).toBe(GATEWAY_REQUEST);
    }
    expect(JSON.stringify(audits)).not.toMatch(/alice@example\.com|with a newline|unknown@/);
    expect(commandStore.commands.size).toBe(0);
  });

  it("never records a raw request id that isn't one the gateway mints", async () => {
    build({ serviceScopes: false });
    for (const id of ["short", "has spaces in it", "x".repeat(65), "evil\nline-break-0000", "abcdefgh", "a".repeat(36), "0123456789abcdef".repeat(4), "5f0c2b1e8a4d4c559a7e1d2c3b4a5f60"]) {
      expect((await outcome({ gatewayRequestId: id })).record.gatewayRequestId).toBe("invalid");
    }
    expect(JSON.stringify(audits)).not.toMatch(/has spaces|line-break|xxxxxxxxxxxxxxxx|abcdefgh|aaaaaaaaaaaaaaaa|0123456789abcdef|5f0c2b1e8a4d4c55/);
    expect((await outcome({ gatewayRequestId: GATEWAY_REQUEST })).record.gatewayRequestId).toBe(GATEWAY_REQUEST);
  });

  it("records nothing attested for a caller outside the gateway role, refused first as before", async () => {
    build({ serviceScopes: false });
    const { result, record } = await outcome({ caller: CONSOLE, gatewayRequestId: GATEWAY_REQUEST });
    expect(result.reason).toBe("caller-not-entry-point");
    expect(record).not.toHaveProperty("gatewayAttestedCaller");
    expect(record).not.toHaveProperty("gatewayRequestId");
  });

  it("keeps the order of the checks and every reason, with the flag off and on", async () => {
    // Off: the entry point first, then the flag before the claim and the issuer.
    build({ serviceScopes: false });
    expect((await outcome({ caller: CONSOLE, serviceScope: { ...SCOPE, extra: 1 } })).result.reason).toBe("caller-not-entry-point");
    expect((await outcome({ serviceScope: { ...SCOPE, extra: 1 }, callerHeader: SA("unknown") })).result.reason).toBe("service-scopes-disabled");
    expect((await outcome({ scoped: false })).result).toEqual({ reason: "service-scope-invalid", detail: { field: "service-scope" } });
    expect(commandStore.commands.size).toBe(0);
    // On: the claim before the issuer, the issuer before the worker.
    build({ serviceScopes: true });
    const on: [Record<string, unknown>, string][] = [
      [{ serviceScope: { ...SCOPE, extra: 1 }, callerHeader: SA("unknown") }, "service-scope-invalid"],
      [{ callerHeader: PROXY, serviceScopes: 0 }, "service-scope-unverified"],
      [{ callerHeader: OTHER_RUNTIME }, "service-scope-unverified"],
      [{ serviceScopes: 0 }, "worker-unsupported"],
      [{ preview: true }, "service-scope-invalid"],
      [{ user: null }, "no-user"],
    ];
    for (const [over, reason] of on) {
      const plain = await outcome(over);
      const withId = await outcome({ ...over, gatewayRequestId: GATEWAY_REQUEST });
      expect(plain.result.reason).toBe(reason);
      expect(withId.result).toEqual(plain.result);
      expect(plain.allocated + withId.allocated).toBe(0);
      expect(withId.record).toMatchObject({ outcome: "denied", reason, gatewayRequestId: GATEWAY_REQUEST });
    }
    expect(commandStore.commands.size).toBe(0);
  });

  it("allocates as before, recording the caller on the allowed record, and adds nothing to an unscoped one", async () => {
    const { result, allocated, record } = await outcome({ gatewayRequestId: GATEWAY_REQUEST });
    expect(allocated).toBe(1);
    expect(commandStore.commands.get(result.allowed)).toMatchObject({ issuer: RUNTIME, serviceScopes: 1 });
    expect(record).toMatchObject({ outcome: "allowed", reason: "new", gatewayAttestedCaller: RUNTIME, gatewayRequestId: GATEWAY_REQUEST });
    const plain = await outcome({ idempotencyKey: "plain", scoped: false, serviceScope: undefined, deadline: undefined, gatewayRequestId: GATEWAY_REQUEST });
    expect(plain.allocated).toBe(1);
    expect(plain.record).toMatchObject({ outcome: "allowed", reason: "new" });
    expect(plain.record).not.toHaveProperty("gatewayAttestedCaller");
    expect(plain.record).not.toHaveProperty("gatewayRequestId");
  });

  describe("of a repair", () => {
    const repair = (original, over: Record<string, unknown> = {}) => policy.allocateRepair({
      caller: GATEWAY,
      user: { uid: OWNER },
      commandId: original.commandId,
      idempotencyKey: "repair-1",
      worker: "api-r",
      deadline: new Date(clock + HOUR).toISOString(),
      callerHeader: RUNTIME,
      serviceScopes: 1,
      gatewayRequestId: GATEWAY_REQUEST,
      ...over,
    });
    const refused = async (promise, reason) => {
      const before = commandStore.commands.size;
      await denied(promise, reason);
      expect(commandStore.commands.size).toBe(before);
      return last();
    };

    it("records the attested caller on a scoped original's repair refused while the flag is off, allocating nothing", async () => {
      const original = await allocate();
      build({ serviceScopes: false, keep: true });
      const record = await refused(repair(original), "service-scopes-disabled");
      expect(record).toMatchObject({ event: "command-repair", outcome: "denied", installation: GRAFFITICODE, gatewayAttestedCaller: RUNTIME, gatewayRequestId: GATEWAY_REQUEST });
      // A scoped original's repair is scoped even when it names no scope or deadline.
      expect(await refused(repair(original, { deadline: undefined, callerHeader: "alice@example.com" }), "service-scopes-disabled"))
        .toMatchObject({ gatewayAttestedCaller: "unrecognized" });
      expect(JSON.stringify(audits)).not.toMatch(/alice@example\.com/);
    });

    it("keeps the repair's reasons and order with the flag on", async () => {
      const original = await allocate();
      expect(await refused(repair(original, { callerHeader: PROXY }), "service-scope-unverified")).toMatchObject({ gatewayAttestedCaller: PROXY });
      expect(await refused(repair(original, { deadline: undefined }), "service-scope-invalid")).toMatchObject({ gatewayAttestedCaller: RUNTIME });
      // The original's own user first: anyone else is told nothing, as before.
      expect(await refused(repair(original, { user: { uid: "0xother" } }), "command-not-found")).toMatchObject({ gatewayAttestedCaller: RUNTIME });
    });

    it("records the caller when a scope is sent for an unscoped original, and nothing on an unscoped repair", async () => {
      const plain = await allocate({ idempotencyKey: "plain", scoped: false, serviceScope: undefined, deadline: undefined });
      expect(await refused(repair(plain), "service-scope-invalid")).toMatchObject({ gatewayAttestedCaller: RUNTIME, gatewayRequestId: GATEWAY_REQUEST });
      const unscoped = await refused(repair(plain, { deadline: undefined, idempotencyKey: "r2", user: { uid: "0xother" } }), "command-not-found");
      expect(unscoped).not.toHaveProperty("gatewayAttestedCaller");
      expect(unscoped).not.toHaveProperty("gatewayRequestId");
    });
  });
});

// D-4 with the D-3 audit: a deferred dispatch is decided after the scoped
// request's audit record is built, so its records carry the gateway's fields
// whether it is allowed or refused, and the scope's refusals keep their place
// ahead of it.
describe("a scoped deferred allocation's audit", () => {
  const GATEWAY_REQUEST = "5f0c2b1e-8a4d-4c55-9a7e-1d2c3b4a5f60";
  const last = () => audits.filter(r => r.event === "command").at(-1);

  it("records the attested caller and the gateway's request id, allowed or refused, and allocates nothing on a refusal", async () => {
    build({ serviceScopes: true });
    const out = await allocate({ gatewayRequestId: GATEWAY_REQUEST, dispatch: "deferred" });
    expect(out).toMatchObject({ owned: false, dispatch: "intended" });
    expect(last()).toMatchObject({ outcome: "allowed", gatewayRequestId: GATEWAY_REQUEST });
    expect(last().gatewayAttestedCaller).toBeDefined();
    const before = commandStore.commands.size;
    await expect(allocate({ idempotencyKey: "other-key", gatewayRequestId: GATEWAY_REQUEST, dispatch: "bogus" })).rejects.toMatchObject({ reason: "bad-request" });
    expect(commandStore.commands.size).toBe(before);
    expect(last()).toMatchObject({ outcome: "denied", reason: "bad-request", gatewayRequestId: GATEWAY_REQUEST });
    expect(last().gatewayAttestedCaller).toBeDefined();
  });

  it("refuses a scope before it reads the dispatch", async () => {
    build({ serviceScopes: false });
    await expect(allocate({ gatewayRequestId: GATEWAY_REQUEST, dispatch: "bogus" })).rejects.toMatchObject({ reason: "service-scopes-disabled" });
    expect(last()).toMatchObject({ outcome: "denied", reason: "service-scopes-disabled", gatewayRequestId: GATEWAY_REQUEST });
    expect(commandStore.commands.size).toBe(0);
  });
});
