// Installation boundary I2.1 (docs/installation-boundary-plan.md): Policy's
// enforcement for commands, invocations and connections, against memory
// stores, with two registered test installations, alpha and beta, beside
// Graffiticode, and the SAME uid in each.
import request from "supertest";
import { createHash } from "node:crypto";
import { generateKeyPair, exportJWK } from "jose";
import { GRAFFITICODE, parseInstallationRegistry } from "@graffiticode/common/installations";
import {
  createPolicy,
  createPolicyApp,
  createConnectionManager,
  PolicyDenied,
  createLocalSigner,
  createMemoryConnectionStore,
  createMemoryInvocationStore,
  createMemoryPublicationStore,
  createMemoryCommandStore,
  createMemoryCommandBackend,
  createMemoryGrantStore,
  createCommandRecords,
  createAudit,
  createPseudonymizer,
  createProtectedSwitch,
  commandIdFor,
  commandIdIn,
  ownableBy,
  grantIdFor,
  INSTALLATION_HEADER,
  createInstallations,
  loadInstallationRegistry,
  checkRegistryCallers,
  COMMAND_LEASE_MS,
} from "./index.js";

const USER = "0xsameuid";
const OTHER = "0xotheruid";
const GATEWAY = { role: "gateway" };
const CONSOLE = { role: "console" };
const ALPHA = "alpha";
const BETA = "beta";
const digest = s => createHash("sha256").update(s).digest("hex");
const hashId = parts => createHash("sha256").update(JSON.stringify(parts)).digest("hex");
const T0 = Date.parse("2026-12-08T12:00:00Z");
const REQUEST = "{\"id\":\"task-1\"}";

const SA = name => `${name}@example.iam.gserviceaccount.com`;
const entry = (id, n) => ({
  id,
  callers: {
    api: { [SA(`${id}-app`)]: { role: "frontend" } },
    policy: { [SA(`${id}-console`)]: { role: "console" } },
    actAs: { [SA(`${id}-console`)]: { role: "console" } },
  },
  itemAuthority: { url: `https://console.${id}.example/item-authority`, audience: `https://console.${id}.example` },
  actAsSecret: `${id}-act-as:${n}`,
  internalKey: `${id}-internal-key:${n}`,
});
const REGISTRY = parseInstallationRegistry({ revision: 7, installations: [entry(GRAFFITICODE, 1), entry(ALPHA, 2), entry(BETA, 3)] });
// Alpha withdrawn: a later revision that no longer lists it.
const WITHDRAWN = parseInstallationRegistry({ revision: 8, installations: [entry(GRAFFITICODE, 1), entry(BETA, 3)] });
// An older registry, before alpha and beta were added.
const OLDER = parseInstallationRegistry({ revision: 1, installations: [entry(GRAFFITICODE, 1)] });

let policy;
let manager;
let connections;
let grants;
let invocationStore;
let commandStore;
let records;
let audited;
let clock;
// Builds a Policy over this test's stores, signer and clock, under a registry.
let policyUnder;

beforeEach(async () => {
  const pair = await generateKeyPair("ES256", { extractable: true });
  const signer = await createLocalSigner({ privateJwk: await exportJWK(pair.privateKey), kid: "k1" });
  const jwks = { keys: [{ ...(await exportJWK(pair.publicKey)), kid: "k1", alg: "ES256", use: "sig" }] };
  audited = [];
  clock = T0;
  const audit = createAudit({ sink: r => audited.push(r), pseudonymize: createPseudonymizer({ secret: "test-secret-0123456789" }) });
  connections = createMemoryConnectionStore([
    // Graffiticode's, written before installations: untagged.
    { connectionId: "conn-g", ownerUid: USER, backend: "learnosity", status: "active" },
    { connectionId: "conn-a", ownerUid: USER, backend: "learnosity", status: "active", installation: ALPHA },
    { connectionId: "conn-b", ownerUid: USER, backend: "learnosity", status: "active", installation: BETA },
    { connectionId: "conn-sys", ownerUid: "0xsystem", backend: "learnosity", status: "active" },
  ]);
  grants = createMemoryGrantStore();
  invocationStore = createMemoryInvocationStore();
  commandStore = createMemoryCommandStore({ invocationStore });
  records = createCommandRecords({ backend: createMemoryCommandBackend({ commandStore }), now: () => clock });
  policyUnder = registry => createPolicy({
    installations: createInstallations(registry),
    protectedSwitch: createProtectedSwitch({ readFlag: async () => ({ enabled: true }) }),
    signer,
    jwks,
    connections,
    grants,
    invocations: invocationStore,
    commands: commandStore,
    commandRecords: records,
    publications: createMemoryPublicationStore(),
    brokerReconcile: async () => ({ operations: [] }),
    audit,
    systemConnections: { learnosity: "conn-sys" },
    now: () => clock,
  });
  policy = policyUnder(REGISTRY);
  manager = createConnectionManager({
    connections,
    grants,
    audit,
    brokerAdmin: { createSecret: async () => {}, rotateSecret: async () => {}, deleteSecret: async () => {} },
  });
});

const denied = async (promise, reason) => {
  await expect(promise).rejects.toBeInstanceOf(PolicyDenied);
  await expect(promise).rejects.toMatchObject({ reason });
};
const CONN = { [GRAFFITICODE]: "conn-g", [ALPHA]: "conn-a", [BETA]: "conn-b" };
// A command in `installation`, by a worker that knows installations.
const allocate = (installation, over = {}) => policy.allocateCommand({
  caller: GATEWAY,
  user: { uid: USER },
  connectionId: CONN[installation],
  taskId: "task-1",
  inputDigest: digest("input"),
  idempotencyKey: "key-1",
  lang: "0176",
  request: REQUEST,
  worker: "api-1",
  installation,
  installations: 1,
  ...over,
});
const invocation = (installation, over = {}) => policy.allocateInvocation({
  caller: GATEWAY, user: { uid: USER }, connectionId: CONN[installation], taskId: "task-1", inputDigest: digest("input"), installation, ...over,
});

describe("keys: the same uid and key in two installations name two records (I-3)", () => {
  it("gives alpha, beta and Graffiticode three commands, three invocations and three sequences", async () => {
    const a = await allocate(ALPHA);
    const b = await allocate(BETA);
    const g = await allocate(GRAFFITICODE, { installations: 0 });
    expect(new Set([a.commandId, b.commandId, g.commandId]).size).toBe(3);
    expect(new Set([a.invocationId, b.invocationId, g.invocationId]).size).toBe(3);
    // Each sequence starts at 1: none shares another's counter.
    expect([a.seq, b.seq, g.seq]).toEqual([1, 1, 1]);
    expect(a.commandId).toBe(commandIdIn(ALPHA, USER, "key-1"));
    expect(b.commandId).toBe(commandIdIn(BETA, USER, "key-1"));
  });

  it("keeps Graffiticode's command id exactly today's derivation", async () => {
    const g = await allocate(GRAFFITICODE, { installations: 0 });
    expect(g.commandId).toBe(`c:${hashId([USER, "key-1"])}`);
    expect(g.commandId).toBe(commandIdFor(USER, "key-1"));
    expect(commandIdIn(GRAFFITICODE, USER, "key-1")).toBe(commandIdFor(USER, "key-1"));
  });

  it("tags every new record with its installation, Graffiticode's included", async () => {
    const a = await allocate(ALPHA);
    const g = await allocate(GRAFFITICODE, { installations: 0 });
    expect(commandStore.commands.get(a.commandId)).toMatchObject({ installation: ALPHA, installations: 1 });
    expect(commandStore.commands.get(g.commandId).installation).toBe(GRAFFITICODE);
    // Graffiticode's carries no marker: every worker still runs it.
    expect(commandStore.commands.get(g.commandId).installations).toBeUndefined();
    expect(invocationStore.invocations.get(a.invocationId).installation).toBe(ALPHA);
    const inv = await invocation(BETA, { idempotencyKey: "read-1" });
    expect(invocationStore.invocations.get(inv.invocationId).installation).toBe(BETA);
  });

  it("can't reach alpha's command from beta, even by constructing its id", async () => {
    const a = await allocate(ALPHA);
    await denied(policy.getCommand({ caller: GATEWAY, user: { uid: USER }, commandId: a.commandId, installation: BETA, attested: true }), "command-not-found");
    await denied(policy.allocateRepair({ caller: GATEWAY, user: { uid: USER }, commandId: a.commandId, idempotencyKey: "r-1", worker: "api-1", installation: BETA, installations: 1 }), "command-not-found");
    // Beta's own key-1 is beta's command, never alpha's.
    expect((await allocate(BETA)).commandId).not.toBe(a.commandId);
  });
});

describe("reads, repairs and reconciliation stay inside the installation (I-4)", () => {
  it("reads another installation's command as not found, attested or by its user", async () => {
    const a = await allocate(ALPHA);
    await denied(policy.getCommand({ caller: GATEWAY, user: { uid: USER }, commandId: a.commandId, installation: BETA }), "command-not-found");
    await denied(policy.getCommand({ caller: GATEWAY, commandId: a.commandId, installation: BETA, attested: true }), "command-not-found");
    for (const what of ["state", "request", "occurrences", "outcomes", "ledger", "refusals"]) {
      await denied(policy.commandRead({ caller: GATEWAY, commandId: a.commandId, what, installation: BETA, attested: true }), "command-not-found");
    }
    // Graffiticode's user can't read it either: no attestation means Graffiticode.
    await denied(policy.getCommand({ caller: GATEWAY, user: { uid: USER }, commandId: a.commandId }), "command-not-found");
    expect(await policy.getCommand({ caller: GATEWAY, user: { uid: USER }, commandId: a.commandId, installation: ALPHA, attested: true })).toMatchObject({ commandId: a.commandId });
  });

  it("lets the API's own unattested reads act on the record's installation", async () => {
    const a = await allocate(ALPHA);
    expect(await policy.getCommand({ caller: GATEWAY, commandId: a.commandId })).toMatchObject({ commandId: a.commandId });
    expect(await policy.commandRead({ caller: GATEWAY, commandId: a.commandId, what: "request" })).toEqual({ text: REQUEST });
  });

  it("refuses beta's reconciliation of alpha's save, by key or by invocation id", async () => {
    const inv = await invocation(ALPHA, { idempotencyKey: "save-1" });
    await denied(policy.reconcile({ caller: CONSOLE, user: { uid: USER }, connectionId: "conn-a", idempotencyKey: "save-1", installation: BETA }), "connection-installation-mismatch");
    await denied(policy.reconcile({ caller: CONSOLE, user: { uid: USER }, connectionId: "conn-b", invocationId: inv.invocationId, installation: BETA }), "invocation-not-found");
    await denied(policy.reconcile({ caller: CONSOLE, user: { uid: USER }, connectionId: "conn-b", idempotencyKey: "save-1", installation: BETA }), "invocation-not-found");
    await policy.reconcile({ caller: CONSOLE, user: { uid: USER }, connectionId: "conn-a", idempotencyKey: "save-1", installation: ALPHA });
  });

  it("refuses beta's retry of alpha's invocation token at plan lookup", async () => {
    const inv = await invocation(ALPHA, { idempotencyKey: "save-1" });
    await denied(policy.planLookup({ caller: GATEWAY, user: { uid: USER }, invocationToken: inv.invocationToken, installation: BETA }), "bad-invocation");
    expect(await policy.planLookup({ caller: GATEWAY, user: { uid: USER }, invocationToken: inv.invocationToken, installation: ALPHA })).toMatchObject({ plan: null });
  });
});

describe("connections and grants belong to the installation that made them (I-4)", () => {
  it("refuses another installation's connection for invocations and commands", async () => {
    await denied(invocation(BETA, { connectionId: "conn-a" }), "connection-installation-mismatch");
    await denied(allocate(BETA, { connectionId: "conn-a" }), "connection-installation-mismatch");
    // An untagged connection is Graffiticode's, invisible to alpha.
    await denied(allocate(ALPHA, { connectionId: "conn-g" }), "connection-installation-mismatch");
    await denied(invocation(GRAFFITICODE, { connectionId: "conn-a" }), "connection-installation-mismatch");
  });

  it("refuses a grant made in alpha when its recipient calls through beta", async () => {
    const created = await manager.create({ caller: CONSOLE, user: { uid: OTHER }, backend: "learnosity", credential: { key: "k", secret: "s" }, installation: ALPHA });
    await manager.share({ caller: CONSOLE, user: { uid: OTHER }, connectionId: created.connectionId, recipientUid: USER, permissions: [{ lang: "0176", fn: "save-to-itembank" }], installation: ALPHA });
    await denied(invocation(BETA, { connectionId: created.connectionId }), "connection-installation-mismatch");
    // In alpha, the same grant serves.
    expect(await invocation(ALPHA, { connectionId: created.connectionId })).toMatchObject({ ownerUid: OTHER });
  });

  it("lists only the caller's installation's connections", async () => {
    const ids = async installation => (await manager.list({ caller: CONSOLE, user: { uid: USER }, installation })).map(c => c.connectionId);
    expect(await ids(GRAFFITICODE)).toEqual(["conn-g"]);
    expect(await ids(ALPHA)).toEqual(["conn-a"]);
    expect(await ids(BETA)).toEqual(["conn-b"]);
    // A new connection is tagged with the creating installation.
    const created = await manager.create({ caller: CONSOLE, user: { uid: USER }, backend: "learnosity", credential: { key: "k", secret: "s" }, installation: BETA });
    expect((await connections.get(created.connectionId)).installation).toBe(BETA);
    expect(await ids(BETA)).toEqual(["conn-b", created.connectionId]);
    expect(await ids(ALPHA)).toEqual(["conn-a"]);
  });

  it("treats another installation's connection as not found for every owner action", async () => {
    const as = { caller: CONSOLE, user: { uid: USER }, connectionId: "conn-a", installation: BETA };
    await denied(manager.disable(as), "connection-not-found");
    await denied(manager.remove(as), "connection-not-found");
    await denied(manager.grants(as), "connection-not-found");
    await denied(manager.shareable(as), "connection-not-found");
    await denied(manager.setOwnerPermissions({ ...as, permissions: null }), "connection-not-found");
    await denied(manager.share({ ...as, recipientUid: OTHER, permissions: [{ lang: "0176", fn: "save-to-itembank" }] }), "connection-not-found");
    expect((await connections.get("conn-a")).status).toBe("active");
  });

  it("keeps the installation through an owner's update", async () => {
    await manager.disable({ caller: CONSOLE, user: { uid: USER }, connectionId: "conn-a", installation: ALPHA });
    expect(await connections.get("conn-a")).toMatchObject({ status: "disabled", installation: ALPHA });
  });

  it("lists connections shared with the user only within the caller's installation", async () => {
    const a = await manager.create({ caller: CONSOLE, user: { uid: OTHER }, backend: "learnosity", credential: { key: "k", secret: "s" }, installation: ALPHA });
    await manager.share({ caller: CONSOLE, user: { uid: OTHER }, connectionId: a.connectionId, recipientUid: USER, permissions: [{ lang: "0176", fn: "save-to-itembank" }], installation: ALPHA });
    const shared = async installation => (await manager.shared({ caller: CONSOLE, user: { uid: USER }, installation })).map(c => c.connectionId);
    expect(await shared(ALPHA)).toEqual([a.connectionId]);
    expect(await shared(BETA)).toEqual([]);
    expect(await shared(GRAFFITICODE)).toEqual([]);
    await denied(manager.leave({ caller: CONSOLE, user: { uid: USER }, connectionId: a.connectionId, installation: BETA }), "grant-not-found");
    expect(await grants.get(grantIdFor({ connectionId: a.connectionId, recipientUid: USER }))).not.toBeNull();
  });

  it("claims pending grants only within the caller's installation, and leaves the others in place", async () => {
    const emailHash = digest("someone@example.com");
    const a = await manager.create({ caller: CONSOLE, user: { uid: OTHER }, backend: "learnosity", credential: { key: "k", secret: "s" }, installation: ALPHA });
    await manager.share({ caller: CONSOLE, user: { uid: OTHER }, connectionId: a.connectionId, recipientEmailHash: emailHash, permissions: [{ lang: "0176", fn: "save-to-itembank" }], installation: ALPHA });
    const pendingId = grantIdFor({ connectionId: a.connectionId, recipientEmailHash: emailHash });
    expect((await grants.get(pendingId)).installation).toBe(ALPHA);
    // Beta claims nothing, and the pending grant is still there.
    expect(await manager.claim({ caller: CONSOLE, user: { uid: USER }, emailHashes: [emailHash], installation: BETA })).toEqual({ claimed: 0 });
    expect(await manager.claim({ caller: CONSOLE, user: { uid: USER }, emailHashes: [emailHash], installation: GRAFFITICODE })).toEqual({ claimed: 0 });
    expect(await grants.get(pendingId)).not.toBeNull();
    // Alpha claims it, and the claimed grant keeps alpha's tag.
    expect(await manager.claim({ caller: CONSOLE, user: { uid: USER }, emailHashes: [emailHash], installation: ALPHA })).toEqual({ claimed: 1 });
    expect(await grants.get(grantIdFor({ connectionId: a.connectionId, recipientUid: USER }))).toMatchObject({ recipientUid: USER, installation: ALPHA });
  });

  it("claims a Graffiticode pending grant written before installations, as before", async () => {
    const emailHash = digest("old@example.com");
    await grants.put({ grantId: grantIdFor({ connectionId: "conn-g", recipientEmailHash: emailHash }), connectionId: "conn-g", ownerUid: USER, recipientUid: null, recipientEmailHash: emailHash, recipientLabel: null, permissions: [{ lang: "0176", fn: "save-to-itembank" }], expiresAt: null, createdAt: "2026-11-01T00:00:00Z" });
    expect(await manager.claim({ caller: CONSOLE, user: { uid: OTHER }, emailHashes: [emailHash], installation: ALPHA })).toEqual({ claimed: 0 });
    expect(await manager.claim({ caller: CONSOLE, user: { uid: OTHER }, emailHashes: [emailHash] })).toEqual({ claimed: 1 });
  });
});

describe("workers: another installation's command needs a worker that knows installations (I-7)", () => {
  it("refuses to allocate it to a worker that doesn't say so", async () => {
    await denied(allocate(ALPHA, { installations: 0 }), "worker-unsupported");
    await denied(allocate(ALPHA, { installations: 2 }), "bad-request");
    // Graffiticode's needs nothing new.
    expect(await allocate(GRAFFITICODE, { installations: 0 })).toMatchObject({ owned: true });
  });

  it("keeps it from an older worker's sweep and takeover, and gives it to one that knows", async () => {
    const a = await allocate(ALPHA);
    const g = await allocate(GRAFFITICODE, { installations: 0 });
    clock = T0 + COMMAND_LEASE_MS + 1;
    const due = async installations => (await policy.dueCommands({ caller: GATEWAY, installations })).commands.map(c => c.commandId).sort();
    expect(await due(0)).toEqual([g.commandId]);
    expect(await due(1)).toEqual([a.commandId, g.commandId].sort());
    await denied(policy.leaseCommand({ caller: GATEWAY, commandId: a.commandId, worker: "old", generation: 1, takeOver: true }), "worker-unsupported");
    expect(await policy.leaseCommand({ caller: GATEWAY, commandId: g.commandId, worker: "old", generation: 1, takeOver: true })).toMatchObject({ generation: 2 });
    expect(await policy.leaseCommand({ caller: GATEWAY, commandId: a.commandId, worker: "new", generation: 1, takeOver: true, installations: 1 })).toMatchObject({ generation: 2 });
  });

  it("refuses a renewal by a worker that doesn't know installations", async () => {
    const a = await allocate(ALPHA);
    await denied(policy.leaseCommand({ caller: GATEWAY, commandId: a.commandId, worker: "api-1", generation: 1 }), "worker-unsupported");
    expect(await policy.leaseCommand({ caller: GATEWAY, commandId: a.commandId, worker: "api-1", generation: 1, installations: 1 })).toMatchObject({ generation: 1 });
  });

  it("says so in ownableBy: the marker, and nothing for Graffiticode", () => {
    expect(ownableBy({ installations: 1 }, {})).toBe(false);
    expect(ownableBy({ installations: 1 }, { installations: 1 })).toBe(true);
    expect(ownableBy({ installation: GRAFFITICODE }, {})).toBe(true);
    expect(ownableBy({}, {})).toBe(true);
  });

  it("refuses a repair of another installation's command by a worker that doesn't know installations", async () => {
    const a = await allocate(ALPHA);
    await denied(policy.allocateRepair({ caller: GATEWAY, user: { uid: USER }, commandId: a.commandId, idempotencyKey: "r-1", worker: "api-1", installation: ALPHA }), "worker-unsupported");
  });
});

describe("what stays refused outside Graffiticode", () => {
  it("refuses anonymous allocation (owner decision 1)", async () => {
    await denied(policy.allocateCommand({
      caller: GATEWAY,
      user: null,
      anonymous: true,
      connectionId: null,
      taskId: "task-1",
      inputDigest: digest("input"),
      idempotencyKey: "anon-1",
      lang: "0013",
      request: REQUEST,
      worker: "api-1",
      scopes: 1,
      installation: ALPHA,
      installations: 1,
    }), "anonymous-not-allowed");
  });

  // Since I2b (Broker's I-installations floor, which Policy requires), item
  // work is no longer refused for a registered installation; an unregistered
  // one is still refused, even without a connection to check.
  it("allocates a registered installation's item-scoped command, and refuses an unregistered one's", async () => {
    const allocated = await allocate(ALPHA, { connectionId: null, scopes: 1, lang: "0013" });
    expect(allocated).toMatchObject({ protocol: "command" });
    expect(commandStore.commands.get(allocated.commandId).installation).toBe(ALPHA);
    await denied(allocate("gamma", { connectionId: null, scopes: 1, lang: "0013" }), "installation-unknown");
    // Item reconciliation reaches the lookup: there is no such invocation.
    await denied(policy.reconcile({ caller: CONSOLE, user: { uid: USER }, itemId: "item-1", idempotencyKey: "k", installation: ALPHA }), "invocation-not-found");
    await denied(policy.reconcile({ caller: CONSOLE, user: { uid: USER }, itemId: "item-1", idempotencyKey: "k", installation: "gamma" }), "installation-unknown");
  });
});

describe("Graffiticode's keys and retries are unchanged", () => {
  // Records as a release before installations wrote them: no tag.
  const untag = (commandId, invocationId) => {
    delete commandStore.commands.get(commandId).installation;
    delete invocationStore.invocations.get(invocationId).installation;
  };
  const counts = () => ({ invocations: invocationStore.invocations.size, commands: commandStore.commands.size });
  const mints = () => audited.filter(r => r.event === "mint").length;

  it.each([
    ["completed", "completed"],
    ["failed", "failed"],
    ["queued", "pending"],
  ])("retries a %s command's save key: same command, same invocation, nothing new to run", async (_label, status) => {
    const first = await allocate(GRAFFITICODE, { installations: 0 });
    untag(first.commandId, first.invocationId);
    if (status !== "pending") commandStore.commands.get(first.commandId).status = status;
    const before = counts();
    const retried = await allocate(GRAFFITICODE, { installations: 0, worker: "api-2" });
    expect(retried).toMatchObject({ protocol: "command", commandId: first.commandId, invocationId: first.invocationId, status, reused: true, owned: false });
    // Nothing allocated, nothing owned, no execution token: no provider write
    // can follow from the retry (Broker's receipts are keyed by this same
    // invocation's operation ids).
    expect(counts()).toEqual(before);
    expect(mints()).toBe(0);
    // The record isn't rewritten with a tag.
    expect(commandStore.commands.get(first.commandId).installation).toBeUndefined();
    // And it stays Graffiticode's: invisible from alpha.
    await denied(policy.getCommand({ caller: GATEWAY, user: { uid: USER }, commandId: first.commandId, installation: ALPHA, attested: true }), "command-not-found");
    expect(await policy.getCommand({ caller: GATEWAY, user: { uid: USER }, commandId: first.commandId })).toMatchObject({ status });
  });

  it("retries a legacy save key on the legacy path, and refuses it as a command", async () => {
    const first = await invocation(GRAFFITICODE, { idempotencyKey: "legacy-1" });
    delete invocationStore.invocations.get(first.invocationId).installation;
    const before = counts();
    expect(await invocation(GRAFFITICODE, { idempotencyKey: "legacy-1" })).toMatchObject({ invocationId: first.invocationId, seq: first.seq, reused: true, protocol: "legacy" });
    expect(await allocate(GRAFFITICODE, { installations: 0, idempotencyKey: "legacy-1" })).toEqual({ protocol: "legacy", invocationId: first.invocationId, seq: first.seq });
    expect(counts()).toEqual(before);
    // Alpha's legacy-1 is a different invocation.
    expect((await invocation(ALPHA, { idempotencyKey: "legacy-1" })).invocationId).not.toBe(first.invocationId);
  });

  it("finds a Graffiticode save by its key at reconciliation, as before", async () => {
    const first = await invocation(GRAFFITICODE, { idempotencyKey: "save-1" });
    delete invocationStore.invocations.get(first.invocationId).installation;
    expect(await invocationStore.findByKey(USER, "save-1")).toMatchObject({ invocationId: first.invocationId });
    expect(await invocationStore.findByKey(USER, "save-1", ALPHA)).toBeNull();
    await policy.reconcile({ caller: CONSOLE, user: { uid: USER }, connectionId: "conn-g", idempotencyKey: "save-1" });
    expect(audited.at(-1)).toMatchObject({ event: "reconcile-request", outcome: "allowed", invocationId: first.invocationId });
  });
});

describe("where the installation comes from (I-2)", () => {
  let app;
  const caller = (role, email) => ({ "x-test-role": role, "x-test-email": email });
  beforeEach(() => {
    app = createPolicyApp({
      policy,
      manager,
      // A stand-in for the verified service identity: the role and email the
      // registry and POLICY_CALLERS would give it.
      identifyCaller: async req => ({ role: req.get("x-test-role"), email: req.get("x-test-email") }),
      verifyUser: async token => ({ uid: token.replace(/^user:/, "") }),
      publicJwks: { keys: [] },
      audit: async () => {},
      installations: createInstallations(REGISTRY),
    });
  });
  const body = { connectionId: "conn-a", taskId: "task-1", inputDigest: digest("input"), idempotencyKey: "k-1", lang: "0176", request: REQUEST, worker: "api-1", installations: 1 };

  it("takes a gateway's attestation, and refuses an unregistered one", async () => {
    const ok = await request(app).post("/v1/commands").set(caller("gateway", SA("api"))).set("Authorization", `Bearer user:${USER}`).set(INSTALLATION_HEADER, ALPHA).send(body);
    expect(ok.status).toBe(200);
    expect(ok.body.data.commandId).toBe(commandIdIn(ALPHA, USER, "k-1"));
    for (const value of ["gamma", "", "Alpha"]) {
      const res = await request(app).post("/v1/commands").set(caller("gateway", SA("api"))).set("Authorization", `Bearer user:${USER}`).set(INSTALLATION_HEADER, value).send(body);
      expect(res.status).toBe(403);
      expect(res.body.error).toMatchObject({ reason: "installation-unknown", category: "permission" });
    }
  });

  it("reads no attestation as Graffiticode, and ignores an installation in the body", async () => {
    const res = await request(app).post("/v1/commands").set(caller("gateway", SA("api"))).set("Authorization", `Bearer user:${USER}`).send({ ...body, installation: ALPHA });
    expect(res.status).toBe(403);
    expect(res.body.error.reason).toBe("connection-installation-mismatch");
    const g = await request(app).post("/v1/commands").set(caller("gateway", SA("api"))).set("Authorization", `Bearer user:${USER}`).send({ ...body, connectionId: "conn-g", installation: ALPHA });
    expect(g.body.data.commandId).toBe(commandIdFor(USER, "k-1"));
  });

  it("scopes a console caller by its registry entry, never by a header", async () => {
    const list = async (email, header = null) => {
      const req = request(app).get("/v1/connections").set(caller("console", email)).set("Authorization", `Bearer user:${USER}`);
      return header ? req.set(INSTALLATION_HEADER, header) : req;
    };
    expect((await list(SA("alpha-console"))).body.data.map(c => c.connectionId)).toEqual(["conn-a"]);
    expect((await list(SA("beta-console"), ALPHA)).body.data.map(c => c.connectionId)).toEqual(["conn-b"]);
    expect((await list(SA("graffiticode-console"))).body.data.map(c => c.connectionId)).toEqual(["conn-g"]);
    // A console caller the registry doesn't list, while it lists more than
    // Graffiticode: refused.
    const stranger = await list(SA("stranger"));
    expect(stranger.status).toBe(403);
    expect(stranger.body.error.reason).toBe("installation-unknown");
  });

  // Review finding 1: a console caller the registry doesn't list is refused
  // under any registry, Graffiticode-only included, so withdrawing an
  // installation can't hand its console another installation's connections.
  const appUnder = registry => createPolicyApp({
    policy,
    manager,
    identifyCaller: async req => ({ role: req.get("x-test-role"), email: req.get("x-test-email") }),
    verifyUser: async token => ({ uid: token.replace(/^user:/, "") }),
    publicJwks: { keys: [] },
    audit: async () => {},
    installations: createInstallations(registry),
  });
  const listUnder = (registry, email) => request(appUnder(registry)).get("/v1/connections").set(caller("console", email)).set("Authorization", `Bearer user:${USER}`);

  it("refuses a withdrawn installation's console, though POLICY_CALLERS still lists it", async () => {
    expect((await listUnder(REGISTRY, SA("alpha-console"))).body.data.map(c => c.connectionId)).toEqual(["conn-a"]);
    for (const registry of [WITHDRAWN, OLDER]) {
      const res = await listUnder(registry, SA("alpha-console"));
      expect(res.status).toBe(403);
      expect(res.body.error.reason).toBe("installation-unknown");
    }
    // Graffiticode's own console is unaffected.
    expect((await listUnder(WITHDRAWN, SA("graffiticode-console"))).body.data.map(c => c.connectionId)).toEqual(["conn-g"]);
  });

  it("refuses an unlisted console caller even when the registry lists only Graffiticode", async () => {
    const res = await listUnder(OLDER, SA("stranger"));
    expect(res.status).toBe(403);
    expect(res.body.error.reason).toBe("installation-unknown");
    // Its console-only routes too: grants, claims.
    const claim = await request(appUnder(OLDER)).post("/v1/grants/claim").set(caller("console", SA("alpha-console"))).set("Authorization", `Bearer user:${USER}`).send({ emailHashes: [digest("x@example.com")] });
    expect(claim.status).toBe(403);
    expect(claim.body.error.reason).toBe("installation-unknown");
  });

  it("reads an unlisted console caller as Graffiticode only in a Policy built without a registry (tests, local runs)", async () => {
    const res = await listUnder(null, SA("stranger"));
    expect(res.body.data.map(c => c.connectionId)).toEqual(["conn-g"]);
  });

  it("reports the registry revision", async () => {
    expect((await request(app).get("/v1/installations")).body).toEqual({ revision: 7 });
  });
});

// Review finding 2: work that continues from a token or a durable record
// resolves its installation from the record (the connection's tag, the
// command's) and checks it against the registry Policy runs under NOW. A
// withdrawn installation, or a registry older than it, stops that work and
// changes none of its records.
describe("withdrawal and older registries stop token- and record-driven work", () => {
  const L0176 = { role: "compiler", lang: "0176" };
  const BROKER = { role: "broker" };
  const WRITE = "learnosity.write-items";
  const ARGD = "a".repeat(64);
  // One compile through alpha's connection, up to each token.
  const tokens = async () => {
    const { invocationToken, invocationId } = await invocation(ALPHA, { idempotencyKey: "save-1" });
    const snapshot = p => p.snapshot({ caller: L0176, user: { uid: USER }, lang: "0176", connectionId: "conn-a", fns: ["save-to-itembank"], invocationToken, stage: "s0" });
    const { sessionToken } = await snapshot(policy);
    const mint = p => p.mint({ caller: L0176, sessionToken, fn: "save-to-itembank", op: WRITE, occurrenceId: "n1.0", argsDigest: ARGD });
    const { executionToken } = await mint(policy);
    const authorize = p => p.authorizeExecution({ caller: BROKER, executionToken, op: WRITE, argsDigest: ARGD, step: "questions", purpose: "dispatch", after: null });
    await authorize(policy);
    return { invocationId, snapshot, mint, authorize };
  };

  it.each([["withdrawn", WITHDRAWN], ["older", OLDER]])("refuses alpha's snapshot, mint and execution under a %s registry", async (_label, registry) => {
    const { invocationId, snapshot, mint, authorize } = await tokens();
    const before = JSON.stringify([...invocationStore.invocations.values()]);
    const later = policyUnder(registry);
    await denied(snapshot(later), "installation-unknown");
    await denied(mint(later), "installation-unknown");
    await denied(authorize(later), "installation-unknown");
    // Nothing about the invocation changed: alpha's records wait, intact.
    expect(JSON.stringify([...invocationStore.invocations.values()])).toBe(before);
    expect(invocationStore.invocations.get(invocationId).installation).toBe(ALPHA);
    // Registered again, the same tokens work.
    await snapshot(policyUnder(REGISTRY));
    await authorize(policyUnder(REGISTRY));
  });

  it("leaves Graffiticode's and beta's tokens working when alpha is withdrawn", async () => {
    const later = policyUnder(WITHDRAWN);
    for (const [installation, connectionId] of [[GRAFFITICODE, "conn-g"], [BETA, "conn-b"]]) {
      const { invocationToken } = await invocation(installation, { idempotencyKey: `keep-${installation}` });
      const { sessionToken } = await later.snapshot({ caller: L0176, user: { uid: USER }, lang: "0176", connectionId, fns: ["save-to-itembank"], invocationToken, stage: "s0" });
      const { executionToken } = await later.mint({ caller: L0176, sessionToken, fn: "save-to-itembank", op: WRITE, occurrenceId: "n1.0", argsDigest: ARGD });
      await later.authorizeExecution({ caller: BROKER, executionToken, op: WRITE, argsDigest: ARGD, step: "questions", purpose: "dispatch", after: null });
    }
  });

  it.each([["withdrawn", WITHDRAWN], ["older", OLDER]])("holds alpha's command from leases and sweeps under a %s registry, unchanged", async (_label, registry) => {
    const a = await allocate(ALPHA);
    const g = await allocate(GRAFFITICODE, { installations: 0 });
    clock = T0 + COMMAND_LEASE_MS + 1;
    const before = JSON.stringify(commandStore.commands.get(a.commandId));
    const later = policyUnder(registry);
    expect((await later.dueCommands({ caller: GATEWAY, installations: 1 })).commands.map(c => c.commandId)).toEqual([g.commandId]);
    await denied(later.leaseCommand({ caller: GATEWAY, commandId: a.commandId, worker: "new", generation: 1, takeOver: true, installations: 1 }), "installation-unknown");
    await denied(later.leaseCommand({ caller: GATEWAY, commandId: a.commandId, worker: "api-1", generation: 1, installations: 1 }), "installation-unknown");
    await denied(later.allocateRepair({ caller: GATEWAY, user: { uid: USER }, commandId: a.commandId, idempotencyKey: "r-1", worker: "api-1", installation: GRAFFITICODE, installations: 1 }), "command-not-found");
    expect(JSON.stringify(commandStore.commands.get(a.commandId))).toBe(before);
    // Registered again, it is due and can be taken over.
    expect((await policyUnder(REGISTRY).dueCommands({ caller: GATEWAY, installations: 1 })).commands.map(c => c.commandId).sort()).toEqual([a.commandId, g.commandId].sort());
    expect(await policyUnder(REGISTRY).leaseCommand({ caller: GATEWAY, commandId: a.commandId, worker: "new", generation: 1, takeOver: true, installations: 1 })).toMatchObject({ generation: 2 });
  });

  // Review finding 3: eligibility is applied before the sweep's limit, so
  // withdrawn commands can't fill it ahead of registered work.
  it.each([["withdrawn", WITHDRAWN], ["older", OLDER]])("sweeps registered work past a full limit of alpha's commands under a %s registry", async (_label, registry) => {
    // Twenty of alpha's commands, every one due before Graffiticode's.
    const alphas = [];
    for (let i = 0; i < 20; i++) alphas.push((await allocate(ALPHA, { idempotencyKey: `a-${i}` })).commandId);
    clock = T0 + 1000;
    const g = await allocate(GRAFFITICODE, { installations: 0, idempotencyKey: "g-late" });
    clock = T0 + 1000 + COMMAND_LEASE_MS + 1;
    const later = policyUnder(registry);
    const sweep = async limit => (await later.dueCommands({ caller: GATEWAY, installations: 1, ...(limit ? { limit } : {}) })).commands.map(c => c.commandId);
    // The default limit (20) and a limit of 1, repeated: always Graffiticode's.
    for (let i = 0; i < 3; i++) {
      expect(await sweep(undefined)).toEqual([g.commandId]);
      expect(await sweep(1)).toEqual([g.commandId]);
    }
    // Registered, alpha's come first again, as their leases ended first.
    expect(await (async () => (await policyUnder(REGISTRY).dueCommands({ caller: GATEWAY, installations: 1, limit: 20 })).commands.map(c => c.commandId))()).toEqual(alphas);
  });

  it("refuses alpha's connection for a new invocation under a registry without alpha", async () => {
    await denied(policyUnder(WITHDRAWN).allocateInvocation({ caller: GATEWAY, user: { uid: USER }, connectionId: "conn-a", taskId: "task-1", inputDigest: digest("input"), installation: ALPHA }), "installation-unknown");
  });
});

describe("loading the registry at startup (I-1)", () => {
  it("refuses a missing, malformed or invalid registry", () => {
    expect(() => loadInstallationRegistry({})).toThrow(/required/);
    expect(() => loadInstallationRegistry({ INSTALLATION_REGISTRY: "{" })).toThrow(/not JSON/);
    expect(() => loadInstallationRegistry({ INSTALLATION_REGISTRY: JSON.stringify({ revision: 1, installations: [entry(ALPHA, 2)] }) })).toThrow();
    expect(loadInstallationRegistry({ INSTALLATION_REGISTRY: JSON.stringify({ revision: 3, installations: [entry(GRAFFITICODE, 1)] }) }).revision).toBe(3);
  });

  it("refuses registry callers POLICY_CALLERS doesn't know in the same role", () => {
    const callers = { [SA("graffiticode-console")]: { role: "console" }, [SA("alpha-console")]: { role: "console" }, [SA("beta-console")]: { role: "console" } };
    expect(() => checkRegistryCallers(REGISTRY, callers)).not.toThrow();
    expect(() => checkRegistryCallers(REGISTRY, { ...callers, [SA("beta-console")]: { role: "gateway" } })).toThrow(/role/);
    const { [SA("alpha-console")]: _gone, ...missing } = callers;
    expect(() => checkRegistryCallers(REGISTRY, missing)).toThrow(/not in POLICY_CALLERS/);
  });
});
