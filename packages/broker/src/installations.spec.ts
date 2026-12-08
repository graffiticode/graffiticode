// I2b (docs/installation-boundary-plan.md): Broker's item resources per
// installation. The installation is Policy's verified execution-token claim
// `ins` (absent: Graffiticode), never the payload's. Graffiticode's object
// names, evidence and bindings are exactly as before; every other
// installation's thumbnail is `{installation}/{item}.png`, its evidence and
// binding name it, and reconciliation reads only its own. Item ids are
// validated by common's one pattern, Policy's.
import { generateKeyPair, exportJWK } from "jose";
import { createLocalSigner, issueToken, createAudit, createPseudonymizer, createProtectedSwitch } from "@graffiticode/policy";
import { REGISTRY_VERSION } from "@graffiticode/common/protected-registry";
import { ITEM_ID_RE } from "@graffiticode/common/installations";
import {
  createBroker,
  BrokerRefused,
  buildThumbnailOperations,
  PreconditionFailed,
  createMemoryOnceStore,
  createMemoryReceiptStore,
  createMemoryActivityStore,
  createMemorySecretStore,
  createReconciler,
  argsDigest,
  sha256Hex,
  stagedObjectName,
  thumbnailUrl,
  thumbnailEvidence,
  thumbnailResultFromEvidence,
  objectName,
  RECONCILE_GRACE_MS,
  DEFAULT_LIMITS,
} from "./index.js";

const PROTECTED_ON = createProtectedSwitch({ readFlag: async () => ({ enabled: true }) });
const OWNER = "0xowneruid";
const CMD = `c:${"a".repeat(64)}`;
const PLD = "b".repeat(64);
const INV = "inv-0001";
const GATE = "graffiticode-c5a-gate";
const STAGING = "graffiticode-command-staging";
const L0013 = { role: "compiler", lang: "0013" };

const png = (label: string) => new Uint8Array(Buffer.from(`\x89PNG ${label}`));

// A Cloud Storage with generations and preconditions, as gcs.spec's.
const makeStorage = () => {
  const objects = new Map<string, { bytes: Uint8Array, generation: number, metadata: Record<string, string> }>();
  let generation = 1000;
  const key = (bucket, name) => `${bucket}/${name}`;
  const storage = {
    objects,
    uploads: [] as { name: string, metadata: Record<string, string> }[],
    async getMetadata(bucket, name) {
      const o = objects.get(key(bucket, name));
      return o ? { generation: String(o.generation), metadata: { ...o.metadata } } : null;
    },
    async read(bucket, name) {
      return objects.get(key(bucket, name))?.bytes ?? null;
    },
    async prepareUpload(bucket, name, bytes, options) {
      return { send: async () => storage.upload(bucket, name, bytes, options) };
    },
    async upload(bucket, name, bytes, { ifGenerationMatch, metadata }) {
      storage.uploads.push({ name, metadata });
      const current = objects.get(key(bucket, name));
      if (String(ifGenerationMatch) !== String(current ? current.generation : 0)) throw new PreconditionFailed("412");
      objects.set(key(bucket, name), { bytes, generation: ++generation, metadata: { ...metadata } });
      return { generation: String(generation) };
    },
    put(bucket, name, bytes, metadata = {}) {
      objects.set(key(bucket, name), { bytes, generation: ++generation, metadata });
    },
    published(name: string) {
      return objects.get(key(GATE, name)) ?? null;
    },
  };
  return storage;
};

let signer;
let jwks;
beforeAll(async () => {
  const pair = await generateKeyPair("ES256", { extractable: true });
  signer = await createLocalSigner({ privateJwk: await exportJWK(pair.privateKey), kid: "k1" });
  jwks = { keys: [{ ...(await exportJWK(pair.publicKey)), kid: "k1", alg: "ES256", use: "sig" }] };
});

const makeEnv = ({ receipts = createMemoryReceiptStore() }: { receipts?: any } = {}) => {
  const storage = makeStorage();
  const audit = createAudit({ sink: () => {}, pseudonymize: createPseudonymizer({ secret: "test-secret-0123456789" }) });
  const operations = buildThumbnailOperations({ storage, buckets: { thumbnails: GATE, staging: STAGING }, attempts: 4 });
  const secrets = createMemorySecretStore({});
  let n = 0;
  const broker = createBroker({
    protectedSwitch: PROTECTED_ON,
    jwks,
    operations,
    secrets,
    once: createMemoryOnceStore(),
    receipts,
    activity: createMemoryActivityStore(),
    authorize: async () => ({ decisionId: `decision-${String(++n).padStart(4, "0")}` }),
    audit,
  });
  const reconcile = createReconciler({ receipts, secrets, operations, limits: DEFAULT_LIMITS, audit, now: () => Date.now() + DEFAULT_LIMITS.executionMs + RECONCILE_GRACE_MS + 1000 });
  return { storage, receipts, broker, reconcile };
};

const thumbnail = (bytes: Uint8Array, captureSequence: number, item: string) => ({ item, sha256: sha256Hex(bytes), captureSequence });

// An execution token as Policy mints one (I2.2): `ins` only outside Graffiticode.
const snapToken = (payload, { occurrence = "o1", ins = undefined, ...over }: Record<string, unknown> = {}) =>
  issueToken(signer, "execution", {
    sub: OWNER,
    lang: "0013",
    fn: "snap",
    op: "gcs.put-thumbnail",
    sid: "session-1",
    opid: `${INV}/s0/${occurrence}`,
    argd: argsDigest(payload),
    rv: REGISTRY_VERSION,
    prv: "user",
    cv: 3,
    scp: { kind: "item", id: payload.item },
    pld: PLD,
    stg: "s0",
    cmd: CMD,
    fg: 1,
    ...(ins === undefined ? {} : { ins }),
    ...over,
  });

const stage = (env, bytes, occurrence = "o1") =>
  env.storage.put(STAGING, stagedObjectName({ commandId: CMD, operationId: `${INV}/s0/${occurrence}` }), bytes);

const snap = async (env, payload, opts: Record<string, unknown> = {}) =>
  env.broker.execute({ caller: L0013, token: await snapToken(payload, opts), op: "gcs.put-thumbnail", payload });

const refused = async (promise, reason) => {
  const e = await promise.catch(err => err);
  expect(e).toBeInstanceOf(BrokerRefused);
  expect(e.reason).toBe(reason);
};

const opid = (occurrence = "o1") => `${INV}/s0/${occurrence}`;

describe("Graffiticode is unchanged", () => {
  it("publishes a token without `ins` to `{item}.png`, with exactly the evidence, binding and metadata fields as before", async () => {
    const env = makeEnv();
    const bytes = png("gc");
    stage(env, bytes);
    const out = await snap(env, thumbnail(bytes, 1, "item-1"));
    expect(out.result).toEqual({ item: "item-1", captureSequence: 1, sha256: sha256Hex(bytes), url: `https://storage.googleapis.com/${GATE}/item-1.png?v=${sha256Hex(bytes).slice(0, 16)}` });
    expect(env.storage.published("item-1.png")).not.toBeNull();
    expect(env.storage.uploads.map(u => u.name)).toEqual(["item-1.png"]);
    expect(Object.keys(env.storage.uploads[0].metadata).sort()).toEqual(["captureSequence", "commandId", "item", "sha256"]);
    const claim = await env.receipts.getClaim(opid());
    expect(Object.keys(claim.evidence).sort()).toEqual(["bucket", "captureSequence", "commandId", "format", "item", "object", "sha256", "staged"]);
    expect(claim.evidence.object).toBe("item-1.png");
    expect(claim.binding).not.toHaveProperty("installation");
    expect(Object.keys(claim.binding).sort()).toEqual(["argsDigest", "fn", "lang", "op", "principal", "registryVersion", "scope"]);
  });

  it("reads evidence recorded before I2b exactly as before: same object, same result, reconciled applied", async () => {
    const bytes = png("legacy");
    const legacy = { format: "gcs-thumbnail-1", bucket: GATE, object: "item-1.png", item: "item-1", captureSequence: 3, sha256: sha256Hex(bytes), commandId: CMD, staged: "x" };
    expect(thumbnailEvidence({ item: "item-1", sha256: sha256Hex(bytes), captureSequence: 3 }, { bucket: GATE, commandId: CMD, operationId: `${INV}/s0/o1` })).toEqual({ ...legacy, staged: `${CMD}/s0/o1.png` });
    expect(thumbnailResultFromEvidence(legacy)).toEqual({ item: "item-1", captureSequence: 3, sha256: sha256Hex(bytes), url: thumbnailUrl({ bucket: GATE, item: "item-1", sha256: sha256Hex(bytes) }) });
    // And a receipt claimed before I2b (no installation anywhere) reconciles.
    const env = makeEnv();
    stage(env, bytes);
    env.receipts.putOutcome = async () => { throw new Error("process died"); };
    await snap(env, thumbnail(bytes, 3, "item-1"));
    const reconciled = await env.reconcile({ itemId: "item-1", invocationId: INV, decisionId: "decision-recon-1" });
    expect(reconciled.operations[0]).toMatchObject({ verdict: "applied" });
  });
});

describe("another installation's items", () => {
  it("publishes Alpha's capture to `alpha/{item}.png`, with the installation on its evidence, binding and metadata", async () => {
    const env = makeEnv();
    const bytes = png("alpha");
    stage(env, bytes);
    const out = await snap(env, thumbnail(bytes, 1, "item-1"), { ins: "alpha" });
    expect(out.result).toEqual({ item: "item-1", captureSequence: 1, sha256: sha256Hex(bytes), url: `https://storage.googleapis.com/${GATE}/alpha/item-1.png?v=${sha256Hex(bytes).slice(0, 16)}` });
    expect(env.storage.uploads.map(u => u.name)).toEqual(["alpha/item-1.png"]);
    expect(env.storage.uploads[0].metadata.installation).toBe("alpha");
    expect(env.storage.published("item-1.png")).toBeNull();
    const claim = await env.receipts.getClaim(opid());
    expect(claim.evidence).toMatchObject({ object: "alpha/item-1.png", installation: "alpha", item: "item-1" });
    expect(claim.binding.installation).toBe("alpha");
  });

  it("takes the installation from the token, never the payload", async () => {
    const env = makeEnv();
    const bytes = png("p");
    stage(env, bytes);
    await refused(snap(env, { ...thumbnail(bytes, 1, "item-1"), installation: "alpha" }), "payload-rejected");
    // Policy never signs `ins: "graffiticode"`, and Broker's verifier refuses it.
    await expect(snapToken(thumbnail(bytes, 1, "item-1"), { ins: "graffiticode" })).rejects.toThrow(/ins/);
    expect(env.storage.uploads).toEqual([]);
  });

  it("keeps the same item id in Graffiticode, Alpha and Beta apart: separate objects and separate sequences", async () => {
    const env = makeEnv();
    const [g, a, b] = [png("g"), png("a"), png("b")];
    stage(env, g, "og");
    stage(env, a, "oa");
    stage(env, b, "ob");
    // Graffiticode's is far ahead; Alpha's and Beta's first captures still publish.
    await snap(env, thumbnail(g, 9, "example"), { occurrence: "og" });
    const alpha = await snap(env, thumbnail(a, 1, "example"), { occurrence: "oa", ins: "alpha" });
    const beta = await snap(env, thumbnail(b, 1, "example"), { occurrence: "ob", ins: "beta" });
    expect([alpha.status, beta.status]).toEqual(["succeeded", "succeeded"]);
    expect(env.storage.published("example.png").metadata.captureSequence).toBe("9");
    expect(env.storage.published("alpha/example.png").metadata.captureSequence).toBe("1");
    expect(env.storage.published("beta/example.png").metadata.captureSequence).toBe("1");
    expect(Buffer.from(env.storage.published("alpha/example.png").bytes).toString()).toContain("PNG a");
  });

  it("can't collide across the namespace: Graffiticode's `alpha:example` and Alpha's `example` are different objects, and both publish", async () => {
    const env = makeEnv();
    const [g, a] = [png("g"), png("a")];
    stage(env, g, "og");
    stage(env, a, "oa");
    await snap(env, thumbnail(g, 4, "alpha:example"), { occurrence: "og" });
    await snap(env, thumbnail(a, 2, "example"), { occurrence: "oa", ins: "alpha" });
    expect(env.storage.published("alpha:example.png").metadata.captureSequence).toBe("4");
    expect(env.storage.published("alpha/example.png").metadata.captureSequence).toBe("2");
    expect(env.storage.published("example.png")).toBeNull();
    // No Graffiticode name has a "/", and every other installation's does.
    for (const item of ["alpha:example", "a.b", "x_y-z"]) expect(objectName(item)).not.toContain("/");
    expect(objectName("example", "alpha").split("/")).toEqual(["alpha", "example.png"]);
  });
});

describe("item validation is Policy's (common)", () => {
  it("publishes Graffiticode items with `:` and `.`, which Broker refused before I2b", async () => {
    const env = makeEnv();
    const bytes = png("dots");
    stage(env, bytes);
    const out = await snap(env, thumbnail(bytes, 1, "B:ex.ample"));
    expect(out.status).toBe("succeeded");
    expect(env.storage.published("B:ex.ample.png")).not.toBeNull();
    expect(out.result.url).toContain("/B%3Aex.ample.png?");
  });

  it("refuses what common's pattern refuses: a `/`, an empty id, and one too long", async () => {
    for (const item of ["a/b", "", "x".repeat(201), "sp ace"]) {
      expect(ITEM_ID_RE.test(item)).toBe(false);
      const env = makeEnv();
      const bytes = png(item);
      stage(env, bytes);
      const payload = thumbnail(bytes, 1, item);
      const token = await snapToken(payload, { scp: { kind: "item", id: "placeholder" } });
      await refused(env.broker.execute({ caller: L0013, token, op: "gcs.put-thumbnail", payload }), "payload-rejected");
    }
    // 200 characters is still an item.
    const env = makeEnv();
    const bytes = png("long");
    stage(env, bytes);
    expect((await snap(env, thumbnail(bytes, 1, "x".repeat(200)))).status).toBe("succeeded");
  });
});

describe("retries, replay and reconciliation stay inside their installation", () => {
  it("answers Alpha's retry from its receipt, and refuses the same operation id from Graffiticode or Beta", async () => {
    const env = makeEnv();
    const bytes = png("r");
    stage(env, bytes);
    const payload = thumbnail(bytes, 1, "item-1");
    const first = await snap(env, payload, { ins: "alpha" });
    const retry = await snap(env, payload, { ins: "alpha" });
    expect(retry).toMatchObject({ replayed: true, result: first.result });
    await refused(snap(env, payload), "operation-id-reused");
    await refused(snap(env, payload, { ins: "beta" }), "operation-id-reused");
    expect(env.storage.uploads).toHaveLength(1);
  });

  it("reconciles Alpha's receipts only when Alpha is named, from Alpha's object", async () => {
    const env = makeEnv();
    const bytes = png("lost");
    stage(env, bytes);
    env.receipts.putOutcome = async () => { throw new Error("process died"); };
    await snap(env, thumbnail(bytes, 2, "item-1"), { ins: "alpha" });
    const ask = installation => env.reconcile({ itemId: "item-1", ...(installation ? { installation } : {}), invocationId: INV, decisionId: "decision-recon-1" });
    await expect(ask(undefined)).rejects.toMatchObject({ reason: "receipt-not-found" });
    await expect(ask("beta")).rejects.toMatchObject({ reason: "receipt-not-found" });
    const reconciled = await ask("alpha");
    expect(reconciled.operations[0]).toMatchObject({ verdict: "applied", result: { item: "item-1", captureSequence: 2 } });
    expect(reconciled.operations[0].result.url).toContain("/alpha/item-1.png?");
  });

  it("never resolves Alpha's capture from Graffiticode's object of the same item", async () => {
    const env = makeEnv();
    const bytes = png("in flight");
    stage(env, bytes);
    // Graffiticode's `item-1` is well ahead; Alpha's upload never answered.
    env.storage.put(GATE, "item-1.png", png("gc"), { captureSequence: "50" });
    env.storage.upload = async () => { throw new Error("timed out"); };
    expect(await snap(env, thumbnail(bytes, 3, "item-1"), { ins: "alpha" })).toMatchObject({ status: "uncertain" });
    const reconciled = await env.reconcile({ itemId: "item-1", installation: "alpha", invocationId: INV, decisionId: "decision-recon-1" });
    expect(reconciled.operations[0]).toMatchObject({ verdict: "unresolved", observation: { found: false, captureSequence: 0 } });
  });

  it("leaves a receipt unresolved when its evidence names another installation than its binding", async () => {
    const receipts = createMemoryReceiptStore();
    const env = makeEnv({ receipts });
    const bytes = png("t");
    stage(env, bytes);
    env.receipts.putOutcome = async () => { throw new Error("process died"); };
    await snap(env, thumbnail(bytes, 1, "item-1"), { ins: "alpha" });
    // The published object exists, so only the mismatch keeps it unresolved.
    const listClaims = receipts.listClaims.bind(receipts);
    receipts.listClaims = async inv => (await listClaims(inv)).map(c => {
      const { installation: _ins, ...evidence } = c.evidence;
      return { ...c, evidence: { ...evidence, object: "item-1.png" } };
    });
    env.storage.put(GATE, "item-1.png", png("gc"), { captureSequence: "9" });
    const reconciled = await env.reconcile({ itemId: "item-1", installation: "alpha", invocationId: INV, decisionId: "decision-recon-1" });
    expect(reconciled.operations[0]).toMatchObject({ verdict: "unresolved", reason: "evidence-format-unknown" });
  });

  it("refuses evidence whose object or installation doesn't agree with its item", () => {
    const bytes = png("e");
    const good = thumbnailEvidence({ item: "item-1", sha256: sha256Hex(bytes), captureSequence: 1 }, { bucket: GATE, commandId: CMD, operationId: `${INV}/s0/o1`, installation: "alpha" });
    expect(thumbnailResultFromEvidence(good)).not.toBeNull();
    for (const bad of [
      { ...good, object: "item-1.png" },
      { ...good, installation: "beta" },
      { ...good, installation: "graffiticode", object: "graffiticode/item-1.png" },
      { ...good, installation: "Alpha", object: "Alpha/item-1.png" },
    ]) {
      expect(thumbnailResultFromEvidence(bad)).toBeNull();
    }
  });
});
