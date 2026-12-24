// Installation boundary I2.2 (docs/installation-boundary-plan.md): Policy's
// item authority and capture records per installation, publications scoped
// to the publishing installation, and the installation claim in all six
// token profiles. Two registered test installations, alpha and beta, beside
// Graffiticode, with the SAME uid in each.
import request from "supertest";
import { generateKeyPair, exportJWK, decodeJwt } from "jose";
import { REGISTRY_VERSION } from "@graffiticode/common/protected-registry";
import { encodeChainId } from "@graffiticode/common/chain";
import { GRAFFITICODE, parseInstallationRegistry } from "@graffiticode/common/installations";
import {
  createPolicy,
  createPolicyApp,
  INSTALLATION_HEADER,
  PolicyDenied,
  createLocalSigner,
  createMemoryConnectionStore,
  createMemoryInvocationStore,
  createMemoryPublicationStore,
  createMemoryLeaseFence,
  createMemoryApprovals,
  createMemoryCommandStore,
  createMemoryCommandBackend,
  createCommandRecords,
  createMemoryItemAuthority,
  createProtectedSwitch,
  createInstallations,
  checkGraffiticodeItemAuthority,
  itemAuthoritiesFrom,
  installationClaim,
  claimedInstallation,
  issueToken,
  verifyToken,
  PROFILES,
} from "./index.js";

const USER = "0xsameuid";
const GATEWAY = { role: "gateway" };
const L0176 = { role: "compiler", lang: "0176" };
const BROKER = { role: "broker" };
const ALPHA = "alpha";
const BETA = "beta";
const hex = c => c.repeat(64);
const IMAGE_176 = `sha256:${hex("1")}`;
const IMAGE_000 = `sha256:${hex("0")}`;
const IMAGE_013 = `sha256:${hex("3")}`;
const TASKS = ["task-data", "task-prog"];
const WRITE = "learnosity.write-items";
const ARGD = hex("a");

const SA = name => `${name}@example.iam.gserviceaccount.com`;
const entry = (id, n) => ({
  id,
  callers: { policy: { [SA(`${id}-console`)]: { role: "console" } } },
  itemAuthority: { url: `https://console.${id}.example/item-authority`, audience: `https://console.${id}.example` },
  actAsSecret: `${id}-act-as:${n}`,
  internalKey: `${id}-internal-key:${n}`,
});
const REGISTRY = parseInstallationRegistry({ revision: 7, installations: [entry(GRAFFITICODE, 1), entry(ALPHA, 2), entry(BETA, 3)] });
const WITHDRAWN = parseInstallationRegistry({ revision: 8, installations: [entry(GRAFFITICODE, 1), entry(BETA, 3)] });
const OLDER = parseInstallationRegistry({ revision: 1, installations: [entry(GRAFFITICODE, 1)] });

const manifests = () => [
  { stage: "s0", lang: "0000", sourceDigest: hex("b"), programDigest: hex("c"), optionsDigest: hex("d"), revision: "l0000-r1", imageDigest: IMAGE_000, registryVersion: 0, requiredFunctions: [] },
  { stage: "s1", lang: "0176", sourceDigest: hex("e"), programDigest: hex("f"), optionsDigest: hex("d"), revision: "l0176-r1", imageDigest: IMAGE_176, registryVersion: REGISTRY_VERSION, requiredFunctions: ["save-to-itembank", "init"] },
];
const approved = (lang, revision, imageDigest, contractVersions = [1, 2]): [string, any] => [`${lang}/${revision}`, {
  lang, revision, imageDigest, tag: `t-${revision}`, tagUrl: `https://t-${revision}---svc.run.app`, status: "approved", contractVersions,
}];

let signer;
let jwks;
let deps;
let policy;
let connections;
let invocations;
let publications;
let commandStore;
let commandBackend;
let records;
let clock;
let keys = 0;
// A Policy over this test's stores and signer, under a registry.
const under = registry => createPolicy({ ...deps, installations: createInstallations(registry) });

beforeEach(async () => {
  const pair = await generateKeyPair("ES256", { extractable: true });
  signer = await createLocalSigner({ privateJwk: await exportJWK(pair.privateKey), kid: "k1" });
  jwks = { keys: [{ ...(await exportJWK(pair.publicKey)), kid: "k1", alg: "ES256", use: "sig" }] };
  clock = 1_000_000;
  const leases = new Map();
  invocations = createMemoryInvocationStore({ leases });
  commandStore = createMemoryCommandStore({ invocationStore: invocations });
  commandBackend = createMemoryCommandBackend({ commandStore });
  records = createCommandRecords({ backend: commandBackend, now: () => clock });
  publications = createMemoryPublicationStore();
  connections = createMemoryConnectionStore([
    // Graffiticode's, from before installations: untagged.
    { connectionId: "conn-g", ownerUid: USER, backend: "learnosity", status: "active" },
    { connectionId: "conn-a", ownerUid: USER, backend: "learnosity", status: "active", installation: ALPHA },
    { connectionId: "conn-b", ownerUid: USER, backend: "learnosity", status: "active", installation: BETA },
  ]);
  deps = {
    signer,
    jwks,
    connections,
    invocations,
    publications,
    commands: commandStore,
    commandRecords: records,
    audit: async () => {},
    brokerReconcile: async () => ({ operations: [] }),
    protectedSwitch: createProtectedSwitch({ readFlag: async () => ({ enabled: true }) }),
    approvals: createMemoryApprovals(new Map([
      approved("0000", "l0000-r1", IMAGE_000), approved("0176", "l0176-r1", IMAGE_176), approved("0013", "l0013r-r1", IMAGE_013, [3]),
    ])),
    fence: createMemoryLeaseFence({ leases, now: () => clock }),
    itemAuthority: createMemoryItemAuthority({ item1: { ownerUid: USER, isPublic: false, taskId: "itemTask" } }),
    now: () => clock,
  };
  policy = under(REGISTRY);
});

const denied = async (promise, reason) => {
  const e = await promise.catch(err => err);
  expect(e).toBeInstanceOf(PolicyDenied);
  expect(e.reason).toBe(reason);
};
const CONN = { [GRAFFITICODE]: "conn-g", [ALPHA]: "conn-a", [BETA]: "conn-b" };
const claimsOf = async (profile, token) => (await verifyToken(jwks, profile, token)).claims;

// One admitted compile in `installation`, through every Policy-issued token
// on the way: invocation, admission, session, execution.
const compile = async (installation, p = policy) => {
  const conn = CONN[installation];
  const inv = await p.allocateInvocation({ caller: GATEWAY, user: { uid: USER }, connectionId: conn, taskId: encodeChainId(TASKS), inputDigest: hex("9"), idempotencyKey: `job-${++keys}`, admission: true, installation });
  const { admissionToken } = await p.admit({ caller: GATEWAY, user: { uid: USER }, invocationToken: inv.invocationToken, taskIds: TASKS, stages: manifests(), installation });
  const snapshot = q => q.snapshot({ caller: L0176, user: { uid: USER }, lang: "0176", connectionId: conn, fns: ["init", "save-to-itembank"], invocationToken: inv.invocationToken, stage: "s1", admissionToken, manifest: manifests()[1] });
  const { sessionToken } = await snapshot(p);
  const mint = q => q.mint({ caller: L0176, sessionToken, fn: "save-to-itembank", op: WRITE, occurrenceId: "n1.0", argsDigest: ARGD });
  const { executionToken } = await mint(p);
  const authorize = q => q.authorizeExecution({ caller: BROKER, executionToken, op: WRITE, argsDigest: ARGD, step: "questions", purpose: "dispatch", after: null });
  await authorize(p);
  return { inv, admissionToken, sessionToken, executionToken, snapshot, mint, authorize };
};

describe("the installation claim in every token profile (item 5)", () => {
  it("lets every profile carry `ins`, another installation's id only", async () => {
    expect(Object.keys(PROFILES).sort()).toEqual(["admission", "execution", "invocation", "preview", "previewContext", "render", "replay", "session"]);
    for (const prof of Object.values(PROFILES)) expect(prof.optional).toHaveProperty("ins", "string");
    const claims = { sub: USER, inv: "inv-1", seq: 1, conn: "conn-a" };
    expect((await claimsOf("invocation", await issueToken(signer, "invocation", { ...claims, ins: ALPHA }))).ins).toBe(ALPHA);
    // Graffiticode's is never written: absent means Graffiticode (I-3).
    // Refused at signing and at verification alike.
    for (const ins of [GRAFFITICODE, "Alpha", "", 7]) {
      await expect(issueToken(signer, "invocation", { ...claims, ins })).rejects.toThrow(/ins/);
    }
    expect(installationClaim(GRAFFITICODE)).toEqual({});
    expect(installationClaim(ALPHA)).toEqual({ ins: ALPHA });
    expect(claimedInstallation({})).toBe(GRAFFITICODE);
    expect(claimedInstallation({ ins: BETA })).toBe(BETA);
  });

  it("issues alpha's invocation, admission, session and execution tokens with alpha's claim, and they verify", async () => {
    const c = await compile(ALPHA);
    expect((await claimsOf("invocation", c.inv.invocationToken)).ins).toBe(ALPHA);
    expect((await claimsOf("admission", c.admissionToken)).ins).toBe(ALPHA);
    expect((await claimsOf("session", c.sessionToken)).ins).toBe(ALPHA);
    expect((await claimsOf("execution", c.executionToken)).ins).toBe(ALPHA);
  });

  it("issues Graffiticode's tokens with no claim at all: the same claim names as before", async () => {
    const c = await compile(GRAFFITICODE);
    for (const token of [c.inv.invocationToken, c.admissionToken, c.sessionToken, c.executionToken]) {
      expect(decodeJwt(token)).not.toHaveProperty("ins");
    }
    expect(Object.keys(decodeJwt(c.inv.invocationToken)).sort()).toEqual(["aud", "conn", "cv", "exp", "iat", "inv", "iss", "jti", "seq", "sub"]);
  });

  it("refuses an invocation token whose claim isn't its invocation's: bad-invocation", async () => {
    const a = await policy.allocateInvocation({ caller: GATEWAY, user: { uid: USER }, connectionId: "conn-a", taskId: "task-1", inputDigest: hex("9"), idempotencyKey: "read-1", installation: ALPHA });
    const g = await policy.allocateInvocation({ caller: GATEWAY, user: { uid: USER }, connectionId: "conn-g", taskId: "task-1", inputDigest: hex("9"), idempotencyKey: "read-1" });
    const snap = (invocationToken, connectionId) => policy.snapshot({ caller: L0176, user: { uid: USER }, lang: "0176", connectionId, fns: ["init"], invocationToken, stage: "s0" });
    // Alpha's invocation, its claim dropped; Graffiticode's, alpha's added.
    await denied(snap(await issueToken(signer, "invocation", { sub: USER, conn: "conn-a", inv: a.invocationId, seq: 1 }), "conn-a"), "bad-invocation");
    await denied(snap(await issueToken(signer, "invocation", { sub: USER, conn: "conn-g", inv: g.invocationId, seq: 1, ins: ALPHA }), "conn-g"), "bad-invocation");
    // Beta's claim on alpha's invocation, too.
    await denied(snap(await issueToken(signer, "invocation", { sub: USER, conn: "conn-a", inv: a.invocationId, seq: 1, ins: BETA }), "conn-a"), "bad-invocation");
    // And at the gateway's plan lookup.
    const stripped = await issueToken(signer, "invocation", { sub: USER, conn: "conn-a", inv: a.invocationId, seq: 1 });
    await denied(policy.planLookup({ caller: GATEWAY, user: { uid: USER }, invocationToken: stripped, installation: ALPHA }), "bad-invocation");
  });

  it("refuses an admission token whose claim isn't its invocation's: bad-token", async () => {
    const c = await compile(ALPHA);
    const { pld } = await claimsOf("admission", c.admissionToken);
    const forged = await issueToken(signer, "admission", { sub: USER, conn: "conn-a", inv: c.inv.invocationId, pld, cv: 2 });
    await denied(policy.snapshot({ caller: L0176, user: { uid: USER }, lang: "0176", connectionId: "conn-a", fns: ["save-to-itembank"], invocationToken: c.inv.invocationToken, stage: "s1", admissionToken: forged, manifest: manifests()[1] }), "bad-token");
  });

  it("refuses a session or execution token whose claim isn't its connection's", async () => {
    const c = await compile(ALPHA);
    const session = await claimsOf("session", c.sessionToken);
    const { ins: _s, iat: _i, exp: _e, jti: _j, iss: _is, aud: _a, ...sessionClaims } = session;
    await denied(policy.mint({ caller: L0176, sessionToken: await issueToken(signer, "session", sessionClaims), fn: "save-to-itembank", op: WRITE, occurrenceId: "n1.1", argsDigest: ARGD }), "bad-session");
    await denied(policy.mint({ caller: L0176, sessionToken: await issueToken(signer, "session", { ...sessionClaims, ins: BETA }), fn: "save-to-itembank", op: WRITE, occurrenceId: "n1.1", argsDigest: ARGD }), "bad-session");
    const execution = await claimsOf("execution", c.executionToken);
    const { ins: _x, iat: _i2, exp: _e2, jti: _j2, iss: _is2, aud: _a2, ...executionClaims } = execution;
    for (const forged of [executionClaims, { ...executionClaims, ins: BETA }]) {
      await denied(policy.authorizeExecution({ caller: BROKER, executionToken: await issueToken(signer, "execution", forged), op: WRITE, argsDigest: ARGD, step: "questions", purpose: "dispatch", after: null }), "bad-token");
    }
    // And a replay token, the same claims under its own typ.
    await denied(policy.authorizeExecution({ caller: BROKER, executionToken: await issueToken(signer, "replay", executionClaims), op: WRITE, argsDigest: ARGD, step: "receipt", purpose: "replay", after: null }), "bad-token");
  });

  it("refuses a command session whose claim isn't its command's, at the stage's binds", async () => {
    const { commandId } = await policy.allocateCommand({ caller: GATEWAY, user: { uid: USER }, connectionId: "conn-a", taskId: "task-1", inputDigest: hex("9"), idempotencyKey: "cmd-1", lang: "0176", request: "{}", worker: "api-1", installation: ALPHA, installations: 1 });
    const claims = { sub: USER, own: USER, conn: "conn-a", backend: "learnosity", lang: "0176", inv: "inv-x", stg: "s0", rv: REGISTRY_VERSION, fns: [], cv: 2, cmd: commandId, fg: 1 };
    const bind = async sessionToken => policy.commandBind({ caller: L0176, sessionToken, occurrenceId: "n0.0", intentId: "save", args: "{}", argd: ARGD });
    await denied(bind(await issueToken(signer, "session", claims)), "bad-session");
    await denied(bind(await issueToken(signer, "session", { ...claims, ins: BETA })), "bad-session");
    // With alpha's own claim, the session is the command's: whatever the
    // records answer next, it isn't a bad session.
    const e = await bind(await issueToken(signer, "session", { ...claims, ins: ALPHA })).catch(err => err);
    expect(e?.reason).not.toBe("bad-session");
  });
});

describe("withdrawal and older registries stop every token of the installation", () => {
  it.each([["withdrawn", WITHDRAWN], ["older", OLDER]])("refuses alpha's snapshot, mint and execution under a %s registry, by the claim", async (_label, registry) => {
    const c = await compile(ALPHA);
    const later = under(registry);
    await denied(c.snapshot(later), "installation-unknown");
    await denied(c.mint(later), "installation-unknown");
    await denied(c.authorize(later), "installation-unknown");
    // Registered again, the same tokens work.
    await c.authorize(under(REGISTRY));
  });

  it("refuses alpha's command session at its binds under a registry without alpha", async () => {
    const { commandId } = await policy.allocateCommand({ caller: GATEWAY, user: { uid: USER }, connectionId: "conn-a", taskId: "task-1", inputDigest: hex("9"), idempotencyKey: "cmd-2", lang: "0176", request: "{}", worker: "api-1", installation: ALPHA, installations: 1 });
    const sessionToken = await issueToken(signer, "session", { sub: USER, own: USER, conn: "conn-a", backend: "learnosity", lang: "0176", inv: "inv-x", stg: "s0", rv: REGISTRY_VERSION, fns: [], cv: 2, cmd: commandId, fg: 1, ins: ALPHA });
    await denied(under(WITHDRAWN).commandBind({ caller: L0176, sessionToken, occurrenceId: "n0.0", intentId: "save", args: "{}", argd: ARGD }), "installation-unknown");
  });

  it("keeps Graffiticode's and beta's compiles working while alpha is withdrawn", async () => {
    const later = under(WITHDRAWN);
    await compile(GRAFFITICODE, later);
    await compile(BETA, later);
  });
});

describe("publications belong to the publishing installation (owner decision 2)", () => {
  const publish = (installation, over = {}) => policy.createPublication({ caller: GATEWAY, user: { uid: USER }, connectionId: CONN[installation], taskId: "task-1", lang: "0176", artifactInvocationId: "inv-art", installation, ...over });
  const view = (publicationId, installation, p = policy) => p.authorizeView({ caller: GATEWAY, publicationId, installation });

  it("tags a publication with its installation, and only through that installation's connection", async () => {
    const { publicationId } = await publish(ALPHA);
    expect((await publications.get(publicationId)).installation).toBe(ALPHA);
    await denied(publish(ALPHA, { connectionId: "conn-g" }), "connection-installation-mismatch");
    await denied(publish(BETA, { connectionId: "conn-a" }), "connection-installation-mismatch");
    const g = await publish(GRAFFITICODE);
    expect((await publications.get(g.publicationId)).installation).toBe(GRAFFITICODE);
  });

  it("serves a view only through the publishing installation; any other reads it as not found", async () => {
    const { publicationId } = await publish(ALPHA);
    const viewed = await view(publicationId, ALPHA);
    expect((await claimsOf("invocation", viewed.invocationToken))).toMatchObject({ pub: publicationId, ins: ALPHA });
    // Its view invocation is alpha's.
    expect((await invocations.get((await claimsOf("invocation", viewed.invocationToken)).inv)).installation).toBe(ALPHA);
    await denied(view(publicationId, BETA), "publication-not-found");
    await denied(view(publicationId, GRAFFITICODE), "publication-not-found");
    await denied(policy.deletePublication({ caller: GATEWAY, user: { uid: USER }, publicationId, installation: BETA }), "publication-not-found");
    expect(await publications.get(publicationId)).not.toBeNull();
    expect(await policy.deletePublication({ caller: GATEWAY, user: { uid: USER }, publicationId, installation: ALPHA })).toMatchObject({ deleted: true });
  });

  it("runs a view's session and execution under the publication's installation", async () => {
    const { publicationId } = await publish(ALPHA);
    const { invocationToken } = await view(publicationId, ALPHA);
    const { sessionToken } = await policy.snapshot({ caller: L0176, user: null, lang: "0176", connectionId: "conn-a", fns: ["init"], invocationToken, stage: "s0" });
    expect((await claimsOf("session", sessionToken))).toMatchObject({ pub: publicationId, ins: ALPHA });
    const { executionToken } = await policy.mint({ caller: L0176, sessionToken, fn: "init", op: "learnosity.sign-items-preview", occurrenceId: "n0.0", argsDigest: ARGD });
    expect((await claimsOf("execution", executionToken))).toMatchObject({ pub: publicationId, ins: ALPHA, prv: "publication" });
  });

  it("takes the viewing installation from the gateway's attestation, over HTTP", async () => {
    const { publicationId } = await publish(ALPHA);
    const app = createPolicyApp({
      policy,
      manager: null,
      identifyCaller: async () => ({ role: "gateway", email: SA("api") }),
      verifyUser: async () => null,
      publicJwks: { keys: [] },
      audit: async () => {},
      installations: createInstallations(REGISTRY),
    });
    const viewAs = header => {
      const req = request(app).post(`/v1/publications/${publicationId}/view`).send({});
      return header ? req.set(INSTALLATION_HEADER, header) : req;
    };
    expect((await viewAs(ALPHA)).status).toBe(200);
    for (const header of [BETA, null]) {
      const res = await viewAs(header);
      expect(res.status).toBeGreaterThanOrEqual(400);
      expect(res.body.error.reason).toBe("publication-not-found");
    }
  });

  it("keeps a Graffiticode publication from before installations working, untagged, and only for Graffiticode", async () => {
    await publications.create({ publicationId: "pub-legacy", publisherUid: USER, ownerUid: USER, connectionId: "conn-g", lang: "0176", taskId: "task-1", artifactInvocationId: "inv-art", createdAt: "2026-11-01T00:00:00Z" });
    const viewed = await view("pub-legacy", GRAFFITICODE);
    expect(decodeJwt(viewed.invocationToken)).not.toHaveProperty("ins");
    await denied(view("pub-legacy", ALPHA), "publication-not-found");
  });

  it.each([["withdrawn", WITHDRAWN], ["older", OLDER]])("stops alpha's publication under a %s registry, unchanged", async (_label, registry) => {
    const { publicationId } = await publish(ALPHA);
    const { invocationToken } = await view(publicationId, ALPHA);
    const before = JSON.stringify(await publications.get(publicationId));
    const later = under(registry);
    // The gateway's attestation is refused before this (installation-unknown
    // at the route); a view acting for alpha regardless stops here.
    await denied(view(publicationId, ALPHA, later), "installation-unknown");
    await denied(later.snapshot({ caller: L0176, user: null, lang: "0176", connectionId: "conn-a", fns: ["init"], invocationToken, stage: "s0" }), "installation-unknown");
    expect(JSON.stringify(await publications.get(publicationId))).toBe(before);
  });
});

describe("capture records per installation (I-4)", () => {
  // The records layer, below Policy's refusal: as I2b's Broker will reach it.
  const admittedCommand = async installation => {
    const { commandId } = await policy.allocateCommand({
      caller: GATEWAY, user: { uid: USER }, taskId: encodeChainId(["task-0"]), inputDigest: hex("9"), idempotencyKey: `cap-${++keys}`, lang: "0013", request: "{}", worker: "api-1", scopes: 1,
    });
    await policy.commandWrite({ caller: GATEWAY, commandId, generation: 1, fn: "installModel", args: { stage: "s0", text: JSON.stringify({ lang: "0013", kind: "plan", carried: {}, intents: [{ id: "snap", fn: "snap", op: "gcs.put-thumbnail", occurrences: ["n0.0"], scope: { kind: "item" } }] }) } });
    await policy.admitCommand({ caller: GATEWAY, commandId, generation: 1, taskIds: ["task-0"], scopes: 1, stages: [{ stage: "s0", lang: "0013", sourceDigest: hex("b"), programDigest: hex("0"), optionsDigest: hex("d"), revision: "l0013r-r1", imageDigest: IMAGE_013, registryVersion: REGISTRY_VERSION, requiredFunctions: ["snap"] }] });
    // Another installation's command, as allocation will make it once I2b
    // ships (Policy refuses it until then).
    if (installation !== GRAFFITICODE) commandStore.commands.get(commandId).installation = installation;
    return commandId;
  };
  const reserveIn = async (installation, item) => records.reserve({ commandId: await admittedCommand(installation), generation: 1, stage: "s0", occurrenceId: "n0.0", intentId: "snap", item, publicCapture: false, limit: 5, windowMs: 3_600_000 });

  it("keeps Graffiticode's at item-captures/{item}, and gives the same item id elsewhere a sequence of its own", async () => {
    const item = "shared:item.1";
    expect((await reserveIn(GRAFFITICODE, item)).captureSequence).toBe(1);
    expect((await reserveIn(GRAFFITICODE, item)).captureSequence).toBe(2);
    expect((await reserveIn(ALPHA, item)).captureSequence).toBe(1);
    expect((await reserveIn(BETA, item)).captureSequence).toBe(1);
    expect(commandBackend.docs.get(`item-captures/${item}`)).toMatchObject({ nextCaptureSequence: 3 });
    expect(commandBackend.docs.get(`installation-item-captures/${ALPHA}/items/${item}`)).toMatchObject({ nextCaptureSequence: 2 });
    expect(await records.getItemCaptures(item)).toMatchObject({ nextCaptureSequence: 3 });
    expect(await records.getItemCaptures(item, ALPHA)).toMatchObject({ nextCaptureSequence: 2 });
    // A Graffiticode item named like alpha's prefixed one is still its own.
    expect((await reserveIn(GRAFFITICODE, `${ALPHA}:${item}`)).captureSequence).toBe(1);
  });

  // Since I2b: another installation's item work goes to its own records and
  // authority (end to end with Broker: broker/src/installations-policy.spec.ts).
  it("allows another installation's item work, and refuses it once the installation is withdrawn", async () => {
    const item = { caller: GATEWAY, user: { uid: USER }, connectionId: null, taskId: "task-1", inputDigest: hex("9"), idempotencyKey: "item-1", lang: "0013", request: "{}", worker: "api-1", scopes: 1, installation: ALPHA, installations: 1 };
    expect(await policy.allocateCommand(item)).toMatchObject({ protocol: "command" });
    await denied(under(WITHDRAWN).allocateCommand({ ...item, idempotencyKey: "item-2" }), "installation-unknown");
    await denied(under(WITHDRAWN).reconcile({ caller: { role: "console" }, user: { uid: USER }, connectionId: null, itemId: "item1", idempotencyKey: "k", installation: ALPHA }), "installation-unknown");
  });
});

describe("item authority per installation", () => {
  it("builds every other installation's from its registry entry, and none for Graffiticode or an unlisted one", () => {
    const built = [];
    const authorityFor = itemAuthoritiesFrom(REGISTRY, a => { built.push(a); return { a }; });
    expect(built).toEqual([entry(ALPHA, 2).itemAuthority, entry(BETA, 3).itemAuthority]);
    expect(authorityFor(ALPHA)).toEqual({ a: entry(ALPHA, 2).itemAuthority });
    expect(authorityFor(GRAFFITICODE)).toBeNull();
    expect(authorityFor("gamma")).toBeNull();
  });

  it("refuses to start when ITEM_AUTHORITY_URL or its audience is missing, empty, or not Graffiticode's registry entry", () => {
    const { url, audience } = entry(GRAFFITICODE, 1).itemAuthority;
    expect(() => checkGraffiticodeItemAuthority(REGISTRY, { ITEM_AUTHORITY_URL: url, ITEM_AUTHORITY_AUDIENCE: audience })).not.toThrow();
    // Missing or empty: Graffiticode's item work would have no authority.
    expect(() => checkGraffiticodeItemAuthority(REGISTRY, {})).toThrow(/required/);
    expect(() => checkGraffiticodeItemAuthority(REGISTRY, { ITEM_AUTHORITY_URL: "" })).toThrow(/required/);
    expect(() => checkGraffiticodeItemAuthority(REGISTRY, { ITEM_AUTHORITY_URL: "", ITEM_AUTHORITY_AUDIENCE: audience })).toThrow(/required/);
    // An empty audience falls back to the URL, which isn't the registry's.
    expect(() => checkGraffiticodeItemAuthority(REGISTRY, { ITEM_AUTHORITY_URL: url, ITEM_AUTHORITY_AUDIENCE: "" })).toThrow(/registry/);
    expect(() => checkGraffiticodeItemAuthority(REGISTRY, { ITEM_AUTHORITY_URL: "https://elsewhere.example/x", ITEM_AUTHORITY_AUDIENCE: audience })).toThrow(/registry/);
    expect(() => checkGraffiticodeItemAuthority(REGISTRY, { ITEM_AUTHORITY_URL: url })).toThrow(/registry/);
  });

  it("asks Graffiticode's items of today's authority, unchanged", async () => {
    const asked = [];
    // Untyped, as this file's `policy` is.
    const p: any = createPolicy({ ...deps, installations: createInstallations(REGISTRY), itemAuthorities: id => { asked.push(id); return null; } });
    const { commandId } = await p.allocateCommand({
      caller: GATEWAY, user: { uid: USER }, taskId: encodeChainId(["task-0"]), inputDigest: hex("9"), idempotencyKey: "auth-1", lang: "0013", request: "{}", worker: "api-1", scopes: 1,
    });
    await p.commandWrite({ caller: GATEWAY, commandId, generation: 1, fn: "installModel", args: { stage: "s0", text: JSON.stringify({ lang: "0013", kind: "plan", carried: {}, intents: [{ id: "snap", fn: "snap", op: "gcs.put-thumbnail", occurrences: ["n0.0"], scope: { kind: "item", id: "item1" } }] }) } });
    await p.admitCommand({ caller: GATEWAY, commandId, generation: 1, taskIds: ["task-0"], scopes: 1, stages: [{ stage: "s0", lang: "0013", sourceDigest: hex("b"), programDigest: hex("0"), optionsDigest: hex("d"), revision: "l0013r-r1", imageDigest: IMAGE_013, registryVersion: REGISTRY_VERSION, requiredFunctions: ["snap"] }] });
    expect(deps.itemAuthority.state.lookups).toContain("item1");
    expect(asked).toEqual([]);
  });
});
