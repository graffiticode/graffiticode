// The Policy slice after I2b (docs/installation-boundary-plan.md): Policy lifts
// its item-scope refusal for registered installations, and Broker names each
// installation's objects. Real Policy decisions drive a real Broker over a fake
// Cloud Storage. Graffiticode, alpha and beta are registered, with the SAME uid
// in each and the same item id in each item authority.
import { generateKeyPair, exportJWK } from "jose";
import { REGISTRY_VERSION } from "@graffiticode/common/protected-registry";
import { encodeChainId } from "@graffiticode/common/chain";
import { GRAFFITICODE, parseInstallationRegistry } from "@graffiticode/common/installations";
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
  createMemoryItemAuthority,
  createMemoryStagingStore,
  createInstallations,
  verifyToken,
} from "@graffiticode/policy";
import {
  createBroker,
  buildThumbnailOperations,
  createMemoryOnceStore,
  createMemoryReceiptStore,
  createMemoryActivityStore,
  createMemorySecretStore,
  createReceiptReader,
  createReconciler,
  localAuthorizer,
  PreconditionFailed,
  sha256Hex,
  argsDigest,
  RECONCILE_GRACE_MS,
  DEFAULT_LIMITS,
} from "./index.js";

const USER = "0xsameuid";
const GATEWAY = { role: "gateway" };
const CONSOLE = { role: "console" };
const L0013 = { role: "compiler", lang: "0013" };
const ALPHA = "alpha";
const BETA = "beta";
const GATE = "graffiticode-c5a-gate";
const hex = c => c.repeat(64);
const IMAGE = `sha256:${hex("3")}`;

const SA = name => `${name}@example.iam.gserviceaccount.com`;
const entry = id => ({
  id,
  callers: { policy: { [SA(`${id}-console`)]: { role: "console" } } },
  itemAuthority: { url: `https://console.${id}.example/item-authority`, audience: `https://console.${id}.example` },
  actAsSecret: `${id}-act-as:1`,
  internalKey: `${id}-internal-key:1`,
});
const REGISTRY = parseInstallationRegistry({ revision: 7, installations: [entry(GRAFFITICODE), entry(ALPHA), entry(BETA)] });
const WITHDRAWN = parseInstallationRegistry({ revision: 8, installations: [entry(GRAFFITICODE), entry(BETA)] });
const OLDER = parseInstallationRegistry({ revision: 1, installations: [entry(GRAFFITICODE)] });

const owned = { ownerUid: USER, isPublic: false, taskId: "itemTask" };

let clock;
let deps;
let policy;
let receipts;
let broker;
let storage;
let staging;
let authorities;
let reconciled;
let keys = 0;

// A Cloud Storage with generations and preconditions; staging is Policy's.
const makeStorage = () => {
  const objects = new Map<string, { bytes: Uint8Array, generation: number, metadata: Record<string, string> }>();
  let generation = 1000;
  const s = {
    objects,
    uploads: [] as string[],
    lose: false,
    async getMetadata(_bucket, name) {
      const o = objects.get(name);
      return o ? { generation: String(o.generation), metadata: { ...o.metadata } } : null;
    },
    async read(_bucket, name) {
      return staging.read(name);
    },
    async prepareUpload(_bucket, name, bytes, { ifGenerationMatch, metadata }) {
      return {
        send: async () => {
          s.uploads.push(name);
          const current = objects.get(name);
          if (String(ifGenerationMatch) !== String(current ? current.generation : 0)) throw new PreconditionFailed("412");
          objects.set(name, { bytes, generation: ++generation, metadata: { ...metadata } });
          if (s.lose) throw new Error("socket hang up");
          return { generation: String(generation) };
        },
      };
    },
  };
  return s;
};

// Policy under `registry`, over this test's stores; Broker always asks the
// current one.
const under = registry => {
  policy = createPolicy({ ...deps, installations: createInstallations(registry) });
  return policy;
};

beforeEach(async () => {
  const pair = await generateKeyPair("ES256", { extractable: true });
  const signer = await createLocalSigner({ privateJwk: await exportJWK(pair.privateKey), kid: "k1" });
  const jwks = { keys: [{ ...(await exportJWK(pair.publicKey)), kid: "k1", alg: "ES256", use: "sig" }] };
  clock = Date.now();
  const leases = new Map();
  const invocations = createMemoryInvocationStore({ leases });
  const commandStore = createMemoryCommandStore({ invocationStore: invocations });
  staging = createMemoryStagingStore();
  storage = makeStorage();
  receipts = createMemoryReceiptStore();
  reconciled = [];
  // Each installation's own item authority, each knowing `example`; only
  // Graffiticode's knows `alpha:example`, and only Alpha's `alpha-only`.
  authorities = {
    [GRAFFITICODE]: createMemoryItemAuthority({ example: owned, "alpha:example": owned }),
    [ALPHA]: createMemoryItemAuthority({ example: owned, "alpha-only": owned }),
    [BETA]: createMemoryItemAuthority({ example: owned }),
  };
  const protectedSwitch = createProtectedSwitch({ readFlag: async () => ({ enabled: true }) });
  const audit = async () => {};
  const operations = buildThumbnailOperations({ storage, buckets: { thumbnails: GATE, staging: "graffiticode-command-staging" }, attempts: 4 });
  const reconcile = createReconciler({ receipts, secrets: createMemorySecretStore({}), operations, limits: DEFAULT_LIMITS, audit, now: () => clock + DEFAULT_LIMITS.executionMs + RECONCILE_GRACE_MS + 1000 });
  deps = {
    signer,
    jwks,
    connections: createMemoryConnectionStore([
      { connectionId: "conn-g", ownerUid: USER, backend: "learnosity", status: "active" },
      { connectionId: "conn-a", ownerUid: USER, backend: "learnosity", status: "active", installation: ALPHA },
    ]),
    invocations,
    commands: commandStore,
    commandRecords: createCommandRecords({ backend: createMemoryCommandBackend({ commandStore }), now: () => clock }),
    publications: createMemoryPublicationStore(),
    audit,
    protectedSwitch,
    approvals: createMemoryApprovals(new Map([["0013/l0013r-r1", { lang: "0013", revision: "l0013r-r1", imageDigest: IMAGE, tag: "t", tagUrl: "https://t", status: "approved", contractVersions: [3] }]])),
    fence: createMemoryLeaseFence({ leases, now: () => clock }),
    itemAuthority: authorities[GRAFFITICODE],
    itemAuthorities: id => authorities[id] ?? null,
    staging,
    brokerReceipts: query => createReceiptReader({ receipts })(query),
    // Broker's /v1/reconcile, in process: what Policy sends, as app.ts maps it.
    brokerReconcile: async ({ connectionId, scope, installation, invocationId, decisionId }) => {
      reconciled.push({ ...(scope ? { scope } : { connectionId }), ...(installation === undefined ? {} : { installation }), invocationId });
      if (connectionId !== undefined) return { invocationId, operations: [] };
      return reconcile({ itemId: scope.id, ...(installation === undefined ? {} : { installation }), invocationId, decisionId });
    },
    now: () => clock,
  };
  under(REGISTRY);
  broker = createBroker({
    protectedSwitch,
    jwks,
    operations,
    once: createMemoryOnceStore(),
    receipts,
    activity: createMemoryActivityStore(),
    secrets: createMemorySecretStore({}),
    authorize: ask => localAuthorizer(policy)(ask),
    audit,
    now: () => clock,
  });
});

const denied = async (promise, reason) => {
  const e = await promise.catch(err => err);
  expect(e).toBeInstanceOf(PolicyDenied);
  expect(e.reason).toBe(reason);
};
const png = label => new Uint8Array(Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from(label)]));
const object = name => storage.objects.get(name) ?? null;

// One capture command for `item` in `installation`, admitted, its occurrence
// reserved, staged and bound exactly as L0013 does; then minted and executed.
const allocate = (installation, over = {}) => policy.allocateCommand({
  caller: GATEWAY,
  user: { uid: USER },
  taskId: encodeChainId(["task-0"]),
  inputDigest: hex("9"),
  idempotencyKey: `job-${++keys}`,
  lang: "0013",
  request: "{}",
  worker: "api-1",
  scopes: 1,
  installation,
  installations: installation === GRAFFITICODE ? 0 : 1,
  ...over,
});
const admitted = async (installation, item) => {
  const { commandId, invocationId } = (await allocate(installation)) as any;
  const snap = { id: "snap", fn: "snap", op: "gcs.put-thumbnail", occurrences: ["n0.0"], scope: { kind: "item", id: item } };
  await policy.commandWrite({ caller: GATEWAY, commandId, generation: 1, fn: "installModel", args: { stage: "s0", text: JSON.stringify({ lang: "0013", kind: "plan", carried: {}, intents: [snap] }) } });
  await policy.admitCommand({ caller: GATEWAY, commandId, generation: 1, taskIds: ["task-0"], scopes: 1, stages: [{ stage: "s0", lang: "0013", sourceDigest: hex("b"), programDigest: hex("c"), optionsDigest: hex("d"), revision: "l0013r-r1", imageDigest: IMAGE, registryVersion: REGISTRY_VERSION, requiredFunctions: ["snap"] }] });
  return { commandId, invocationId };
};
const capture = async (installation, item, label = `${installation}:${item}`) => {
  const { commandId, invocationId } = await admitted(installation, item);
  const { sessionToken } = await policy.commandSession({ caller: GATEWAY, commandId, generation: 1, stage: "s0" });
  const reserved = await policy.commandReserve({ caller: L0013, sessionToken, occurrenceId: "n0.0", intentId: "snap" });
  const bytes = png(label);
  if (!reserved.staged) await policy.commandStage({ caller: L0013, sessionToken, occurrenceId: "n0.0", png: Buffer.from(bytes).toString("base64") });
  const payload = { item, captureSequence: reserved.captureSequence, sha256: sha256Hex(bytes) };
  const argd = argsDigest(payload);
  await policy.commandWrite({ caller: GATEWAY, commandId, generation: 1, fn: "bindOccurrence", args: { stage: "s0", occurrenceId: "n0.0", intentId: "snap", args: JSON.stringify(payload), argd } });
  const mint = async () => (await policy.mint({ caller: L0013, sessionToken, fn: "snap", op: "gcs.put-thumbnail", occurrenceId: "n0.0", argsDigest: argd })).executionToken;
  const execute = async token => broker.execute({ caller: L0013, token, op: "gcs.put-thumbnail", payload });
  return { commandId, invocationId, sessionToken, payload, mint, execute, reserved };
};
const run = async (installation, item, label?) => {
  const c = await capture(installation, item, label);
  const token = await c.mint();
  return { ...c, token, out: await c.execute(token) };
};

describe("Graffiticode is unchanged", () => {
  it("captures to `{item}.png` with no installation anywhere: token, binding, evidence, metadata, reconciliation", async () => {
    const c = await run(GRAFFITICODE, "example");
    expect(c.out.status).toBe("succeeded");
    expect((await verifyToken(deps.jwks, "execution", c.token)).claims).not.toHaveProperty("ins");
    expect(storage.uploads).toEqual(["example.png"]);
    expect(object("example.png").metadata).not.toHaveProperty("installation");
    const claim = await receipts.getClaim(c.out.operationId ?? `${c.invocationId}/s0/n0.0`);
    expect(claim.binding).not.toHaveProperty("installation");
    expect(claim.evidence).not.toHaveProperty("installation");
    await policy.reconcile({ caller: CONSOLE, user: { uid: USER }, itemId: "example", invocationId: c.invocationId });
    await policy.reconcile({ caller: CONSOLE, user: { uid: USER }, connectionId: "conn-g", invocationId: (await policy.allocateInvocation({ caller: GATEWAY, user: { uid: USER }, connectionId: "conn-g", taskId: encodeChainId(["t"]), inputDigest: hex("9"), idempotencyKey: `job-${++keys}` })).invocationId });
    // Broker is asked exactly as before: no installation field.
    for (const asked of reconciled) expect(asked).not.toHaveProperty("installation");
    expect(reconciled.map(r => (r.scope ? "item" : "connection"))).toEqual(["item", "connection"]);
  });

  it("uses Graffiticode's item authority, never another installation's, for Graffiticode's items", async () => {
    await run(GRAFFITICODE, "alpha:example");
    expect(authorities[GRAFFITICODE].state.lookups).toContain("alpha:example");
    expect(authorities[ALPHA].state.lookups).toEqual([]);
    // An item only Alpha's authority knows isn't Graffiticode's.
    await expect(admitted(GRAFFITICODE, "alpha-only")).rejects.toBeInstanceOf(PolicyDenied);
  });
});

describe("another installation's captures, end to end", () => {
  it("captures Alpha's item to `alpha/{item}.png`, under Alpha's item authority and capture records", async () => {
    const c = await run(ALPHA, "alpha-only");
    expect(c.out.status).toBe("succeeded");
    expect((await verifyToken(deps.jwks, "execution", c.token)).claims.ins).toBe(ALPHA);
    expect(storage.uploads).toEqual(["alpha/alpha-only.png"]);
    expect(object("alpha/alpha-only.png").metadata).toMatchObject({ installation: ALPHA, item: "alpha-only", captureSequence: "1" });
    expect(c.out.result.url).toContain(`/${GATE}/alpha/alpha-only.png?`);
    expect(authorities[ALPHA].state.lookups).toContain("alpha-only");
    expect(authorities[GRAFFITICODE].state.lookups).toEqual([]);
  });

  it("keeps the same item in Graffiticode, Alpha and Beta apart: own counters, own objects, neither advancing another", async () => {
    const g1 = await run(GRAFFITICODE, "example", "g1");
    const g2 = await run(GRAFFITICODE, "example", "g2");
    const a1 = await run(ALPHA, "example", "a1");
    const b1 = await run(BETA, "example", "b1");
    expect([g1, g2, a1, b1].map(c => c.payload.captureSequence)).toEqual([1, 2, 1, 1]);
    expect([g2, a1, b1].map(c => c.out.status)).toEqual(["succeeded", "succeeded", "succeeded"]);
    expect(object("example.png").metadata.captureSequence).toBe("2");
    expect(object("alpha/example.png").metadata.captureSequence).toBe("1");
    expect(object("beta/example.png").metadata.captureSequence).toBe("1");
    expect(Buffer.from(object("example.png").bytes).toString()).toContain("g2");
    expect(Buffer.from(object("alpha/example.png").bytes).toString()).toContain("a1");
  });

  it("can't collide: Graffiticode's `alpha:example` and Alpha's `example` publish separately", async () => {
    await run(GRAFFITICODE, "alpha:example", "g");
    await run(ALPHA, "example", "a");
    expect(Buffer.from(object("alpha:example.png").bytes).toString()).toContain("g");
    expect(Buffer.from(object("alpha/example.png").bytes).toString()).toContain("a");
    expect(object("example.png")).toBeNull();
  });

  it("refuses an item that only another installation's authority knows", async () => {
    await expect(admitted(BETA, "alpha-only")).rejects.toBeInstanceOf(PolicyDenied);
    await expect(admitted(ALPHA, "alpha:example")).rejects.toBeInstanceOf(PolicyDenied);
    expect(storage.uploads).toEqual([]);
  });

  it("still refuses anonymous outside Graffiticode, permanently (owner decision 1)", async () => {
    await denied(allocate(ALPHA, { user: null, anonymous: true }), "anonymous-not-allowed");
    // An older worker can't take another installation's command.
    await denied(allocate(ALPHA, { installations: 0 }), "worker-unsupported");
  });
});

describe("reconciliation, through Policy to Broker", () => {
  it("names Alpha for Alpha's item and connection reconciliation, and reads Alpha's object", async () => {
    storage.lose = true;
    const c = await capture(ALPHA, "example");
    // The upload landed but its answer was lost: uncertain until reconciled.
    expect(await c.execute(await c.mint())).toMatchObject({ status: "uncertain" });
    // Graffiticode's object of the same item, far ahead, is never Alpha's.
    storage.objects.set("example.png", { bytes: png("gc"), generation: 1, metadata: { captureSequence: "50" } });
    const out = await policy.reconcile({ caller: CONSOLE, user: { uid: USER }, itemId: "example", invocationId: c.invocationId, installation: ALPHA });
    expect(reconciled.at(-1)).toEqual({ scope: { kind: "item", id: "example" }, installation: ALPHA, invocationId: c.invocationId });
    expect(out.operations[0]).toMatchObject({ verdict: "applied", result: { item: "example", captureSequence: 1 } });
    expect(out.operations[0].result.url).toContain("/alpha/example.png?");
    // A connection's reconciliation names Alpha too.
    const inv = await policy.allocateInvocation({ caller: GATEWAY, user: { uid: USER }, connectionId: "conn-a", taskId: encodeChainId(["t"]), inputDigest: hex("9"), idempotencyKey: `job-${++keys}`, installation: ALPHA });
    await policy.reconcile({ caller: CONSOLE, user: { uid: USER }, connectionId: "conn-a", invocationId: inv.invocationId, installation: ALPHA });
    expect(reconciled.at(-1)).toEqual({ connectionId: "conn-a", installation: ALPHA, invocationId: inv.invocationId });
  });

  it("never reconciles Alpha's capture for Graffiticode or Beta, even with the same uid and item", async () => {
    const c = await run(ALPHA, "example");
    const asked = reconciled.length;
    for (const installation of [GRAFFITICODE, BETA]) {
      await denied(policy.reconcile({ caller: CONSOLE, user: { uid: USER }, itemId: "example", invocationId: c.invocationId, installation }), "invocation-not-found");
    }
    expect(reconciled).toHaveLength(asked);
    // Nor Graffiticode's for Alpha.
    const g = await run(GRAFFITICODE, "example");
    await denied(policy.reconcile({ caller: CONSOLE, user: { uid: USER }, itemId: "example", invocationId: g.invocationId, installation: ALPHA }), "invocation-not-found");
  });
});

describe("withdrawal and older registries", () => {
  it("stops Alpha's work at Policy and at Broker's authorization once Alpha is withdrawn, leaving Graffiticode and Beta working", async () => {
    const c = await capture(ALPHA, "example");
    const token = await c.mint();
    under(WITHDRAWN);
    // Broker asks Policy before its write; Policy refuses, and Broker records a
    // definite failure with nothing written.
    expect(await c.execute(token)).toMatchObject({ status: "failed", reason: "authorization-denied:installation-unknown", steps: [] });
    expect(storage.uploads).toEqual([]);
    for (const registry of [WITHDRAWN, OLDER]) {
      under(registry);
      await denied(c.mint(), "installation-unknown");
      await denied(policy.reconcile({ caller: CONSOLE, user: { uid: USER }, itemId: "example", invocationId: c.invocationId, installation: ALPHA }), "installation-unknown");
      await expect(allocate(ALPHA)).rejects.toBeInstanceOf(PolicyDenied);
    }
    under(WITHDRAWN);
    expect((await run(GRAFFITICODE, "example")).out.status).toBe("succeeded");
    expect((await run(BETA, "example")).out.status).toBe("succeeded");
    expect(object("alpha/example.png")).toBeNull();
    // Registered again, Alpha captures again, under its own sequence.
    under(REGISTRY);
    const again = await run(ALPHA, "example");
    expect(again.out.status).toBe("succeeded");
    expect(object("alpha/example.png").metadata.captureSequence).toBe(String(again.payload.captureSequence));
  });
});
