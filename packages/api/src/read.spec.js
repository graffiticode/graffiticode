import { jest } from "@jest/globals";
import { generateKeyPair, exportJWK } from "jose";
import { REGISTRY_VERSION, ARTIFACT_COMPATIBLE_VERSIONS } from "@graffiticode/common/protected-registry";
import {
  createPolicy, createLocalSigner, createMemoryConnectionStore, createMemoryInvocationStore,
  createMemoryPublicationStore, createProtectedSwitch
} from "@graffiticode/policy";
import {
  createBroker, buildOperations, createMemoryOnceStore, createMemoryReceiptStore,
  createMemoryActivityStore, createMemorySecretStore, localAuthorizer, argsDigest
} from "@graffiticode/broker";
import { buildDataApi } from "./data.js";
import { signProgram, buildReadArtifact, buildReadPublished } from "./read.js";
import { InvocationRefused } from "./invocations.js";
import { buildMemoryArtifactStorer } from "./storage/artifacts.js";

// A registry version below every compatible one: an artifact made under it is
// incompatible by default. (v8 is compatible from v9, C5 plan decision 2.)
const INCOMPATIBLE = Math.min(REGISTRY_VERSION, ...ARTIFACT_COMPATIBLE_VERSIONS) - 1;

// Stand-ins for the task and compile storers, so the read path runs without
// Firestore.
const L0176_TASK = { lang: "0176", code: { 1: { tag: "NUM", elts: ["1"] }, root: 1 } };
const L0000_TASK = { lang: "0000", code: { 1: { tag: "NUM", elts: ["1"] }, root: 1 } };
const taskStorerFor = task => ({ get: async () => [task] });
const compileStorer = { get: async () => undefined, create: async () => {} };
const ACTIVITY = { type: "questions", data: { questions: [] } };
const STORED = { data: ACTIVITY, errors: [] };
const READ = { taskId: "task-1", uid: "u1", connectionId: "conn-1" };

describe("the read path", () => {
  let compile;
  let allocateInvocation;
  let artifactStorer;
  let dataApi;
  beforeEach(() => {
    compile = jest.fn(async () => ({ data: { ...ACTIVITY, request: "signed" }, errors: [], cache: false }));
    allocateInvocation = jest.fn(async () => ({ invocationToken: "read.tok", invocationId: "inv-read", seq: 2, ownerUid: "u1" }));
    artifactStorer = buildMemoryArtifactStorer();
    // @ts-expect-error TS-MIGRATE: jest mock typed as an untyped function
    dataApi = buildDataApi({ compile, allocateInvocation, artifactStorer });
  });

  const store = (over = {}) => artifactStorer.put({
    uid: READ.uid,
    ownerUid: READ.uid,
    connectionId: READ.connectionId,
    taskId: READ.taskId,
    invocationId: "inv-run",
    seq: 1,
    registryVersion: REGISTRY_VERSION,
    content: STORED,
    ...over
  });
  const read = (task = L0176_TASK, over = {}) => dataApi.get({
    taskStorer: taskStorerFor(task),
    compileStorer,
    id: READ.taskId,
    auth: { uid: READ.uid },
    authToken: "user",
    connectionId: READ.connectionId,
    read: true,
    action: {},
    ...over
  });

  it("signs the stored activity with a data-only program, never the source", async () => {
    await store();
    const action = {};
    await expect(read(L0176_TASK, { action })).resolves.toEqual({ data: { ...ACTIVITY, request: "signed" }, errors: [] });
    expect(compile).toHaveBeenCalledTimes(1);
    expect(compile).toHaveBeenCalledWith(expect.objectContaining({
      lang: "0176", code: signProgram(ACTIVITY), connectionId: "conn-1", invocationToken: "read.tok", stage: "read"
    }));
    expect(allocateInvocation).toHaveBeenCalledWith(expect.objectContaining({ taskId: "task-1", idempotencyKey: "read.inv-run" }));
    expect(action.noStore).toBe(true);
  });

  it("signs every repeated view from the stored activity, under the artifact's one invocation, never the source", async () => {
    await store();
    const put = jest.spyOn(artifactStorer, "put");
    for (let i = 0; i < 4; i++) {
      await expect(read()).resolves.toEqual({ data: { ...ACTIVITY, request: "signed" }, errors: [] });
    }
    expect(compile).toHaveBeenCalledTimes(4);
    for (const [args] of compile.mock.calls) {
      expect(args).toMatchObject({ code: signProgram(ACTIVITY), stage: "read" });
    }
    expect(allocateInvocation.mock.calls.map(([args]) => args.idempotencyKey)).toEqual(Array(4).fill("read.inv-run"));
    expect(put).not.toHaveBeenCalled();
  });

  it("keeps a stored save result whole through the view's signing (the Form's saved marker reads it)", async () => {
    const itemBank = { saved: true, references: ["gc-item-1"], questionReferences: ["gc-q-1"] };
    const saved = { type: "questions", data: { questions: [], itemBank } };
    await store({ content: { data: saved, errors: [] } });
    // As L0176 signs it: the data literal back, with a fresh request.
    compile.mockImplementation(async ({ code }) => ({ data: { ...JSON.parse(code[1].elts[0]), request: "signed" }, errors: [], cache: false }));
    await expect(read()).resolves.toEqual({ data: { ...saved, request: "signed" }, errors: [] });
    expect(compile).toHaveBeenCalledWith(expect.objectContaining({ code: signProgram(saved), stage: "read" }));
  });

  // C6: a command's artifact holds the head's committed result, the activity
  // itself (commands/worker.js), not a compile envelope. It is served and
  // signed exactly as a legacy save's envelope is.
  it("serves and signs a command's artifact (form: result) as a legacy save's", async () => {
    const itemBank = { saved: true, references: ["gc-item-1"] };
    const saved = { type: "questions", data: { questions: [], itemBank } };
    await store({ content: saved, form: "result" });
    compile.mockImplementation(async ({ code }) => ({ data: { ...JSON.parse(code[1].elts[0]), request: "signed" }, errors: [], cache: false }));
    await expect(read()).resolves.toEqual({ data: { ...saved, request: "signed" }, errors: [] });
    expect(compile).toHaveBeenCalledWith(expect.objectContaining({ code: signProgram(saved), stage: "read" }));
    await expect(read(L0000_TASK)).resolves.toEqual({ data: saved, errors: [] });
  });

  it("serves a language that does not sign as stored, with no compile, once Policy authorizes the read", async () => {
    await store();
    await expect(read(L0000_TASK)).resolves.toEqual(STORED);
    expect(compile).not.toHaveBeenCalled();
    // I3: every read through a connection is authorized, signing or not.
    expect(allocateInvocation).toHaveBeenCalledWith(expect.objectContaining({ connectionId: expect.any(String), idempotencyKey: "read.inv-run" }));
  });

  it("answers nothing about a result, not even whether there is one, when Policy refuses the read", async () => {
    allocateInvocation.mockRejectedValue(new InvocationRefused("connection-installation-mismatch"));
    expect((await read(L0000_TASK)).errors[0].code).toBe("connection-installation-mismatch");
    await store({ registryVersion: INCOMPATIBLE });
    expect((await read(L0000_TASK)).errors[0].code).toBe("connection-installation-mismatch");
    await store({ invocationId: "inv-run-2" });
    expect((await read()).errors[0].code).toBe("connection-installation-mismatch");
    expect((await read(L0000_TASK)).errors[0].code).toBe("connection-installation-mismatch");
    expect(compile).not.toHaveBeenCalled();
  });

  it("authorizes a read with no result under one key per task and connection", async () => {
    await read(L0000_TASK);
    await read(L0000_TASK);
    const keys = allocateInvocation.mock.calls.map(([args]) => args.idempotencyKey);
    expect(keys[0]).toMatch(/^read-none\.[0-9a-f]{40}$/);
    expect(keys[1]).toBe(keys[0]);
  });

  it("serves an artifact made under v8 by default, since v9 declares it compatible", async () => {
    expect(ARTIFACT_COMPATIBLE_VERSIONS).toContain(8);
    await store({ registryVersion: 8 });
    await expect(read(L0000_TASK)).resolves.toEqual(STORED);
    expect(compile).not.toHaveBeenCalled();
  });

  it("asks for a save or recompile when there is no result, or an incompatible one", async () => {
    expect((await read()).errors[0].message).toMatch(/no result through this connection yet\. Save or recompile/);
    await store({ registryVersion: INCOMPATIBLE });
    expect((await read()).errors[0].message).toMatch(/older version\. Recompile/);
    expect(compile).not.toHaveBeenCalled();
  });

  it("serves only the recipient's own result", async () => {
    await store({ uid: "someone-else" });
    expect((await read()).errors[0].message).toMatch(/no result through this connection yet/);
    expect(compile).not.toHaveBeenCalled();
  });

  it("reports a refused view without signing", async () => {
    await store();
    allocateInvocation.mockRejectedValue(new InvocationRefused("connection-disabled"));
    expect((await read()).errors[0].message).toMatch(/permission denied \(connection-disabled\)/);
    // Its public fields (error handling PR 2b).
    expect((await read()).errors[0]).toMatchObject({ code: "connection-disabled", category: "permission", reason: "connection-disabled", recovery: { action: "change-connection", operation: null } });
    expect(compile).not.toHaveBeenCalled();
  });

  it("still runs the program for an explicit compile", async () => {
    await store();
    await read(L0176_TASK, { read: false });
    expect(compile).toHaveBeenCalledWith(expect.objectContaining({ code: L0176_TASK.code, stage: "s0" }));
  });
});

it("renders a stored composed item through real v2 Policy and Broker without running its source", async () => {
  const pair = await generateKeyPair("ES256", { extractable: true });
  const signer = await createLocalSigner({ privateJwk: await exportJWK(pair.privateKey), kid: "k1" });
  const jwks = { keys: [{ ...(await exportJWK(pair.publicKey)), kid: "k1", alg: "ES256", use: "sig" }] };
  const protectedSwitch = createProtectedSwitch({ readFlag: async () => ({ enabled: true }) });
  const policy = createPolicy({
    signer,
    jwks,
    protectedSwitch,
    minContractVersion: 2,
    audit: async () => {},
    connections: createMemoryConnectionStore([{ connectionId: READ.connectionId, ownerUid: READ.uid, backend: "learnosity", status: "active" }]),
    invocations: createMemoryInvocationStore(),
    publications: createMemoryPublicationStore(),
  });
  const provider = jest.fn();
  const broker = createBroker({
    jwks,
    protectedSwitch,
    minContractVersion: 2,
    audit: async () => {},
    operations: buildOperations({ sdk: { init: () => "fresh-preview" }, domain: "example.org", dataApi: provider }),
    secrets: createMemorySecretStore({ "preview-connection": { ownerUid: "system", backend: "learnosity", key: "k", secret: "s" } }),
    previewConnections: { learnosity: "preview-connection" },
    once: createMemoryOnceStore(),
    receipts: createMemoryReceiptStore(),
    activity: createMemoryActivityStore(),
    authorize: localAuthorizer(policy),
  });
  const artifactStorer = buildMemoryArtifactStorer();
  await artifactStorer.put({
    ...READ, ownerUid: READ.uid, invocationId: "saved-run", seq: 1, registryVersion: REGISTRY_VERSION, content: STORED,
  });
  const caller = { role: "compiler", lang: "0176" };
  const compile = jest.fn(async ({ code, stage, invocationToken, connectionId }) => {
    expect(code).toEqual(signProgram(ACTIVITY));
    const { sessionToken, allowed } = await policy.snapshot({
      caller, user: { uid: READ.uid }, lang: "0176", connectionId, fns: ["init"], invocationToken, stage,
    });
    expect(allowed).toEqual(["init"]);
    const op = "learnosity.sign-questions-preview";
    const { executionToken } = await policy.mint({ caller, sessionToken, fn: "init", op, occurrenceId: "prog.0", argsDigest: argsDigest(ACTIVITY.data) });
    const out = await broker.execute({ caller, token: executionToken, op, payload: ACTIVITY.data });
    return { data: { ...ACTIVITY, request: out.result.request }, errors: [], cache: false };
  });
  const allocateInvocation = ({ connectionId, taskId, idempotencyKey }) => policy.allocateInvocation({
    caller: { role: "gateway" }, user: { uid: READ.uid }, connectionId, taskId, idempotencyKey, inputDigest: "a".repeat(64),
  });
  const api = buildDataApi(/** @type {any} */ ({ compile, allocateInvocation, artifactStorer }));
  // Neither source stage is executed by a read, and no whole-chain
  // admission is needed to sign the stored activity.
  const taskStorer = { get: async () => [L0176_TASK, L0000_TASK] };
  for (let i = 0; i < 2; i++) {
    const out = await api.get({ taskStorer, compileStorer, id: READ.taskId, auth: { uid: READ.uid }, authToken: "user", connectionId: READ.connectionId, read: true, options: {}, action: {}, refresh: false });
    expect(out).toEqual({ data: { ...ACTIVITY, request: "fresh-preview" }, errors: [] });
  }
  expect(compile).toHaveBeenCalledTimes(2);
  expect(provider).not.toHaveBeenCalled();
  expect((await artifactStorer.getByInvocation("saved-run")).content).toEqual(STORED);
});

// P1 (docs/graffiticode-interpreter-plan.md): an artifact made under an earlier
// registry version is served only when the current version declares that
// version compatible. With none declared, it is "artifact-incompatible", as
// before.
describe("artifacts from an earlier registry version", () => {
  const EARLIER = INCOMPATIBLE;
  const VIEW = { taskId: "task-1", lang: "0000", artifactInvocationId: "inv-run", publisherUid: "u1", connectionId: "conn-1", invocationToken: "view.tok" };
  let artifactStorer;
  beforeEach(async () => {
    artifactStorer = buildMemoryArtifactStorer();
    await artifactStorer.put({
      uid: "u1",
      ownerUid: "u1",
      connectionId: "conn-1",
      taskId: "task-1",
      invocationId: "inv-run",
      seq: 1,
      registryVersion: EARLIER,
      content: STORED
    });
  });
  const compile = jest.fn();
  const allocateInvocation = jest.fn();
  const publications = { authorizeView: async () => VIEW };
  const readOwn = compatibleVersions =>
    buildReadArtifact({ compile, artifactStorer, allocateInvocation, ...(compatibleVersions ? { compatibleVersions } : {}) })(
      { tasks: [L0000_TASK], id: "task-1", uid: "u1", authToken: "user", connectionId: "conn-1" });
  const readPublished = compatibleVersions =>
    buildReadPublished({ compile, artifactStorer, publications, ...(compatibleVersions ? { compatibleVersions } : {}) })(
      { tasks: [L0000_TASK], id: "task-1", publicationId: "pub-1" });

  it("refuses them by default, through a connection and through a publication", async () => {
    expect((await readOwn()).errors[0].code).toBe("artifact-incompatible");
    expect((await readPublished()).errors[0].code).toBe("artifact-incompatible");
  });

  it("serves them when their version is declared compatible", async () => {
    await expect(readOwn([EARLIER])).resolves.toEqual(STORED);
    await expect(readPublished([EARLIER])).resolves.toEqual(STORED);
  });

  it("still refuses a version that is not declared", async () => {
    expect((await readOwn([EARLIER - 1])).errors[0].code).toBe("artifact-incompatible");
    expect((await readPublished([EARLIER - 1])).errors[0].code).toBe("artifact-incompatible");
  });
});
