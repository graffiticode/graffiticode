// Chain admission at the gateway (capability plan W4, PR 6; spec ADMIT-01,
// ADMIT-02, ADMIT-03, API-01, RUN-01): a marked invocation's chain is
// preflighted stage by stage and admitted once before any stage executes,
// then runs through the pinned revisions with the admission token; any
// refusal or unavailable step runs nothing. CHAIN_ADMISSION decides which new
// invocations are marked; a marked one never falls back.
import { jest } from "@jest/globals";
import { canonicalDigest } from "@graffiticode/common/canonical";
import { buildDataApi } from "./data.js";
import { createApiAudit } from "./audit.js";
import { InvocationRefused } from "./invocations.js";
import { buildChainAdmission, parseChainAdmission, PreflightRefused, PreflightUnavailable } from "./admission.js";
import { runWithDeadline } from "./deadline.js";
import { buildValidateOutput } from "./lang/validate-output.js";
import { buildCompile as buildLangCompile } from "./lang/compile.js";
import { buildMemoryArtifactStorer } from "./storage/artifacts.js";
import { createStorers } from "./storage/index.js";
import { clearFirestore } from "./testing/firestore.js";
import { TASK1, TASK2 } from "./testing/fixture.js";

const hex = c => c.repeat(64);

let taskStorer;
let compileStorer;
let compile;
let records;
let chain;
let calls;

beforeEach(async () => {
  await clearFirestore();
  ({ taskStorer, compileStorer } = createStorers());
  records = [];
  calls = [];
  compile = jest.fn(async (/** @type {any} */ req) => {
    calls.push(["compile", req.stage, req.baseUrl ?? null, req.admissionToken ?? null]);
    return { data: { stage: req.stage }, errors: [], ...(req.admissionToken ? { revision: `rev-${req.lang}` } : {}) };
  });
});

// The two-stage chain the tests run: s0 is TASK1 (leftmost), s1 TASK2.
const chainOf = async () => {
  const id1 = await taskStorer.create({ task: TASK1 });
  const id2 = await taskStorer.create({ task: TASK2 });
  return { id: taskStorer.appendIds(id1, id2), tasks: [TASK1, TASK2] };
};
const manifestFor = (task, stage) => ({
  stage,
  lang: String(task.lang).padStart(4, "0"),
  sourceDigest: canonicalDigest(task.code),
  programDigest: hex("b"),
  optionsDigest: canonicalDigest({}),
  revision: `rev-${task.lang}`,
  imageDigest: `sha256:${hex("c")}`,
  registryVersion: 0,
  requiredFunctions: [],
});
// A stand-in for the admission client, recording every call.
const fakeChain = ({ plan = null, manifests = null, refuse = null, preflightDown = false, preflightRefusal = null } = {}) => /** @type {any} */ ({
  baseUrlFor: jest.fn(async lang => `https://serving-${lang}`),
  lookupPlan: jest.fn(async () => { calls.push(["lookup"]); return { contract: 2, plan }; }),
  preflight: jest.fn(async ({ baseUrl, lang, stage, code }) => {
    calls.push(["preflight", stage, baseUrl]);
    if (preflightDown) throw new PreflightUnavailable(`preflight of ${stage} unreachable`);
    if (preflightRefusal) throw new PreflightRefused(`preflight of ${stage} refused`, preflightRefusal);
    // A compiler pins the program it was sent: the stored task's.
    return { manifest: manifests ? manifests[stage] : manifestFor({ lang, code }, stage) };
  }),
  admit: jest.fn(async ({ stages }) => {
    calls.push(["admit", stages.map(s => s.stage)]);
    if (refuse) throw new InvocationRefused(refuse);
    return { planDigest: hex("d"), admissionToken: "adm.tok.en", stages: stages.map(s => ({ stage: s.stage, lang: s.lang, revision: s.revision, tagUrl: `https://tag-${s.stage}` })) };
  }),
});
const api = ({ contract = 2, wanted = true, langOverrideStorer = undefined, ...over } = {}) => {
  const allocateInvocation = /** @type {any} */ (jest.fn)(async () => ({ invocationToken: "inv.tok.en", invocationId: "inv-1", seq: 1, ownerUid: "0xowner", contract }));
  const dataApi = buildDataApi(/** @type {any} */ ({
    compile,
    allocateInvocation,
    artifactStorer: buildMemoryArtifactStorer(),
    audit: createApiAudit({ sink: r => records.push(r) }),
    chainAdmission: chain,
    admissionWanted: () => wanted,
    langOverrideStorer,
    ...over,
  }));
  return { dataApi, allocateInvocation };
};
const get = async (dataApi, id, extra = {}) => dataApi.get({ taskStorer, compileStorer, id, auth: { uid: "0xuser" }, connectionId: "conn-1", idempotencyKey: "job-1", ...extra });
const compiles = () => calls.filter(c => c[0] === "compile");

describe("CHAIN_ADMISSION", () => {
  it("parses off, canary and all, and refuses anything else", () => {
    expect(parseChainAdmission({}).mode).toBe("off");
    expect(parseChainAdmission({}).wants("conn-1")).toBe(false);
    const canary = parseChainAdmission({ CHAIN_ADMISSION: "canary", CHAIN_ADMISSION_CONNECTIONS: "conn-c, conn-d" });
    expect([canary.wants("conn-c"), canary.wants("conn-d"), canary.wants("conn-1")]).toEqual([true, true, false]);
    expect(parseChainAdmission({ CHAIN_ADMISSION: "all" }).wants("anything")).toBe(true);
    expect(() => parseChainAdmission({ CHAIN_ADMISSION: "yes" })).toThrow(/off, canary or all/);
  });

  it("marks a new invocation only when admission is wanted for its connection", async () => {
    chain = fakeChain();
    const { id } = await chainOf();
    const wanted = api({ wanted: true });
    await get(wanted.dataApi, id);
    expect(wanted.allocateInvocation.mock.calls[0][0]).toMatchObject({ admission: true });
    const plain = api({ contract: 1, wanted: false });
    await get(plain.dataApi, id);
    expect(plain.allocateInvocation.mock.calls[0][0]).toMatchObject({ admission: false });
  });

  it("leaves an unmarked invocation on today's path: no preflight, no admission, no token", async () => {
    chain = fakeChain();
    const { id } = await chainOf();
    const out = await get(api({ contract: 1, wanted: false }).dataApi, id);
    expect(out.errors).toEqual([]);
    expect(calls.filter(c => c[0] !== "compile")).toEqual([]);
    expect(compiles().every(c => c[2] === null && c[3] === null)).toBe(true);
  });
});

describe("chain admission (ADMIT-01, ADMIT-02)", () => {
  it("preflights every stage, admits once, then runs each through its pinned revision with the token", async () => {
    chain = fakeChain();
    const { id } = await chainOf();
    const out = await get(api().dataApi, id);
    expect(out.errors).toEqual([]);
    expect(calls).toEqual([
      ["lookup"],
      ["preflight", "s0", `https://serving-${TASK1.lang}`], ["preflight", "s1", `https://serving-${TASK2.lang}`],
      ["admit", ["s0", "s1"]],
      // Right to left, as always, each at its pinned tag URL.
      ["compile", "s1", "https://tag-s1", "adm.tok.en"], ["compile", "s0", "https://tag-s0", "adm.tok.en"],
    ]);
    // The canonical chain, and the stored tasks' own digests.
    const admitted = chain.admit.mock.calls[0][0];
    expect(admitted.taskIds).toHaveLength(2);
    const sent = chain.preflight.mock.calls.map(([args]) => canonicalDigest(args.code));
    expect(admitted.stages.map(s => s.sourceDigest)).toEqual(sent);
    // The revision a stage reports is the gateway's to check, never the caller's.
    expect(JSON.stringify(out)).not.toContain("rev-");
  });

  // A stage's output is checked against the schema of the revision that
  // produced it: the pinned one, not whatever serves by default now.
  describe("schema check", () => {
    const FITS_STAGE = { type: "object", required: ["stage"] };
    const FITS_OTHER = { type: "object", required: ["other"] };
    const withSchemas = ({ pinned, serving }) => {
      const fetched = [];
      const validateOutput = buildValidateOutput({
        getBaseUrlForLanguage: async () => "https://serving-default",
        getAsset: async (_lang, _path, { baseUrl }) => {
          fetched.push(baseUrl);
          return JSON.stringify(baseUrl.startsWith("https://tag-") ? pinned : serving);
        },
        env: { COMPILE_SCHEMA_CHECK: "emit" },
        log: () => {},
      });
      return { fetched, validateOutput };
    };

    it("fetches the pinned revision's schema and passes output that fits it", async () => {
      chain = fakeChain();
      const { id } = await chainOf();
      const { fetched, validateOutput } = withSchemas({ pinned: FITS_STAGE, serving: FITS_OTHER });
      const out = await get(api(/** @type {any} */ ({ validateOutput })).dataApi, id);
      expect(out.errors).toEqual([]);
      expect(fetched).toEqual(["https://tag-s1", "https://tag-s0"]);
    });

    it("reports output that fits only the default revision's schema", async () => {
      chain = fakeChain();
      const { id } = await chainOf();
      const { fetched, validateOutput } = withSchemas({ pinned: FITS_OTHER, serving: FITS_STAGE });
      const out = await get(api(/** @type {any} */ ({ validateOutput })).dataApi, id);
      expect(out.errors[0]).toMatchObject({ kind: "schema", internal: true });
      expect(fetched[0]).toBe("https://tag-s1");
    });
  });

  it("takes the admission path for a marked invocation even with CHAIN_ADMISSION off", async () => {
    chain = fakeChain();
    const { id } = await chainOf();
    await get(api({ contract: 2, wanted: false }).dataApi, id);
    expect(calls.map(c => c[0])).toEqual(["lookup", "preflight", "preflight", "admit", "compile", "compile"]);
  });

  it("a retry preflights the revisions its plan pins, never what serves now", async () => {
    chain = fakeChain({
      plan: {
        planDigest: hex("d"),
        stages: [
          { stage: "s0", lang: "0001", revision: "rev-1", tagUrl: "https://pinned-s0", available: true },
          { stage: "s1", lang: "0002", revision: "rev-2", tagUrl: "https://pinned-s1", available: true },
        ]
      }
    });
    const { id } = await chainOf();
    await get(api().dataApi, id);
    expect(calls.filter(c => c[0] === "preflight").map(c => c[2])).toEqual(["https://pinned-s0", "https://pinned-s1"]);
    expect(chain.baseUrlFor).not.toHaveBeenCalled();
  });
});

describe("refusals run nothing", () => {
  const expectNothingRan = () => {
    expect(compiles()).toEqual([]);
  };

  it("a pinned revision no longer available", async () => {
    chain = fakeChain({
      plan: {
        stages: [
          { stage: "s0", tagUrl: "https://pinned-s0", available: true },
          { stage: "s1", tagUrl: "https://pinned-s1", available: false },
        ]
      }
    });
    const { id } = await chainOf();
    const out = await get(api().dataApi, id);
    expect(out.errors[0]).toMatchObject({ code: "pinned-revision-unavailable", category: "conflict" });
    expect(out.errors[0].message).toMatch(/new run, which may repeat its writes/);
    expect(chain.admit).not.toHaveBeenCalled();
    expectNothingRan();
  });

  it("a stage that can't be preflighted", async () => {
    chain = fakeChain({ preflightDown: true });
    const { id } = await chainOf();
    const out = await get(api().dataApi, id);
    expect(out.errors[0]).toMatchObject({ code: "preflight-unavailable", category: "unavailable" });
    expect(chain.admit).not.toHaveBeenCalled();
    expectNothingRan();
    expect(records.at(-1)).toMatchObject({ event: "admission", outcome: "failed", reason: "preflight-unavailable", stage: "s0", invocationId: "inv-1" });
  });

  // Error handling proposal, PR 1c: a compiler's refusal keeps its reason,
  // and the category read from its answer, never one reclassified from it.
  it.each([
    [{ reason: "not-granted", category: "permission", status: 403 }, "denied"],
    [{ reason: "preflight-refused", category: "malformed", status: 400 }, "denied"],
    [{ reason: "preflight-refused", category: "authentication", status: 401 }, "denied"],
    [{ reason: "preflight-refused", category: "unavailable", status: 429 }, "denied"],
    [{ reason: "some-unknown-reason", category: "unavailable", status: 403 }, "denied"],
  ])("a stage whose compiler refuses its preflight (%j)", async (refusal, outcome) => {
    chain = fakeChain({ preflightRefusal: refusal });
    const { id } = await chainOf();
    const out = await get(api().dataApi, id);
    expect(out.errors[0]).toMatchObject({ code: refusal.reason, category: refusal.category });
    expect(chain.admit).not.toHaveBeenCalled();
    expectNothingRan();
    // The audit records only reasons it knows (its value validators): an
    // unknown one is recorded as invalid, with the category it arrived with.
    const audited = refusal.reason === "some-unknown-reason" ? "invalid" : refusal.reason;
    expect(records.at(-1)).toMatchObject({ event: "admission", outcome, reason: audited, category: refusal.category, stage: "s0", invocationId: "inv-1" });
  });

  it("a manifest for another program than the stored task", async () => {
    chain = fakeChain({ manifests: { s0: { ...manifestFor(TASK1, "s0"), sourceDigest: hex("e") }, s1: manifestFor(TASK2, "s1") } });
    const { id } = await chainOf();
    const out = await get(api().dataApi, id);
    expect(out.errors[0]).toMatchObject({ code: "plan-binding-mismatch" });
    expectNothingRan();
  });

  it("the compiler's own validation errors", async () => {
    chain = fakeChain();
    chain.preflight = jest.fn(async () => ({ errors: [{ message: "Error: not a program", from: -1, to: -1 }] }));
    const { id } = await chainOf();
    const out = await get(api().dataApi, id);
    expect(out.errors).toEqual([{ message: "Error: not a program", from: -1, to: -1 }]);
    expectNothingRan();
  });

  it("policy's refusal of the chain, and policy unavailable", async () => {
    chain = fakeChain({ refuse: "not-granted" });
    const { id } = await chainOf();
    const refused = await get(api().dataApi, id);
    expect(refused.errors[0]).toMatchObject({ code: "not-granted", category: "permission" });
    expectNothingRan();
    chain = fakeChain();
    chain.lookupPlan = jest.fn(async () => { throw new Error("ECONNRESET"); });
    const down = await get(api().dataApi, id);
    expect(down.errors[0]).toMatchObject({ code: "policy-unavailable" });
    expectNothingRan();
    expect(JSON.stringify(records)).not.toMatch(/0xuser|0xowner|ECONNRESET/);
  });
});

// Review of PR 6.
describe("what the gateway mustn't hide or ignore", () => {
  it("reports a lost compiler response as an uncertain effect, not a revision mismatch", async () => {
    chain = fakeChain({ manifests: { s0: { ...manifestFor(TASK1, "s0") }, s1: { ...manifestFor(TASK2, "s1"), requiredFunctions: ["save-to-itembank"] } } });
    compile = jest.fn(async (/** @type {any} */ req) => {
      calls.push(["compile", req.stage]);
      return { errors: [{ message: "Language server error: socket hang up", from: -1, to: -1 }], responseLost: true };
    });
    const { id } = await chainOf();
    const out = await get(api().dataApi, id);
    expect(out.errors[0]).toMatchObject({ code: "compile-response-lost", category: "unavailable" });
    expect(out.errors[0].message).toMatch(/uncertain.*Check before running it again/);
    // Its recovery says the same as its effect: check it from receipts, never
    // "read the existing write" (which callers show as still running).
    expect(out.errors[0].recovery).toEqual({ action: "reconcile", operation: null });
    expect(out.effects).toEqual([{ status: "uncertain", steps: [], reason: "compile-response-lost", category: "unavailable", stage: "s1" }]);
    expect(JSON.stringify(out)).not.toContain("plan-binding-mismatch");
    // The chain stopped there.
    expect(compiles().map(c => c[1])).toEqual(["s1"]);
  });

  // Definite-not-sent: a call that never reached the transport did nothing,
  // so a stage that could have acted reports no effect at all.
  it("reports a compiler call that was never sent with its reason, and no effect, even where it could have acted", async () => {
    chain = fakeChain({ manifests: { s0: { ...manifestFor(TASK1, "s0") }, s1: { ...manifestFor(TASK2, "s1"), requiredFunctions: ["save-to-itembank"] } } });
    compile = jest.fn(async (/** @type {any} */ req) => {
      calls.push(["compile", req.stage]);
      return { errors: [{ message: "Language server error: the request's deadline has passed", from: -1, to: -1, code: "compile-not-sent" }], responseLost: true, notSent: true };
    });
    const { id } = await chainOf();
    const out = await get(api().dataApi, id);
    expect(out.errors[0]).toMatchObject({ code: "compile-not-sent", category: "unavailable", reason: "compile-not-sent", recovery: { action: "retry-same-key" } });
    expect(out.effects).toBeUndefined();
    // The client's own mark never reaches the caller.
    expect(out).not.toHaveProperty("notSent");
    expect(JSON.stringify(out)).not.toMatch(/compile-response-lost|uncertain/);
    expect(compiles().map(c => c[1])).toEqual(["s1"]);
  });

  // Review of #518: only the client may say a call was never sent. A body a
  // stage answered with that claims it is handled for what it is.
  describe("a stage's own notSent in its answer", () => {
    // The stage's answer comes through the real language client.
    const throughClient = bodyFor => jest.fn(async (/** @type {any} */ req) => {
      calls.push(["compile", req.stage]);
      const langCompile = buildLangCompile(/** @type {any} */ ({
        getBaseUrlForLanguage: async () => "http://lang.test",
        fetch: async () => new Response(JSON.stringify(bodyFor(req)), { status: 200, headers: { "Content-Type": "application/json" } }),
        log: () => {},
      }));
      return langCompile(`L${req.lang}`, { code: req.code, data: req.data }, {});
    });
    const couldAct = () => fakeChain({ manifests: { s0: { ...manifestFor(TASK1, "s0") }, s1: { ...manifestFor(TASK2, "s1"), requiredFunctions: ["save-to-itembank"] } } });

    it("with responseLost, is a lost answer: an uncertain effect where the stage could have acted", async () => {
      chain = couldAct();
      compile = throughClient(() => ({ errors: [{ message: "lost" }], responseLost: true, notSent: true }));
      const { id } = await chainOf();
      const out = await get(api().dataApi, id);
      expect(out.errors[0]).toMatchObject({ code: "compile-response-lost" });
      expect(out.effects).toEqual([{ status: "uncertain", steps: [], reason: "compile-response-lost", category: "unavailable", stage: "s1" }]);
      expect(JSON.stringify(out)).not.toContain("compile-not-sent");
    });

    it("with an answer, is that answer, and no unsent diagnostic", async () => {
      chain = couldAct();
      compile = throughClient(req => ({ data: { stage: req.stage }, errors: [], notSent: true, revision: `rev-${req.lang}` }));
      const { id } = await chainOf();
      const out = await get(api().dataApi, id);
      expect(out).toMatchObject({ data: { stage: "s0" }, errors: [] });
      expect(compiles().map(c => c[1])).toEqual(["s1", "s0"]);
      expect(JSON.stringify(out)).not.toMatch(/compile-not-sent|notSent/);
    });
  });

  // Error handling proposal, PR 1c.
  it("reports a stage's refusal with its reason, and an uncertain effect where it could have acted", async () => {
    chain = fakeChain({ manifests: { s0: { ...manifestFor(TASK1, "s0") }, s1: { ...manifestFor(TASK2, "s1"), requiredFunctions: ["save-to-itembank"] } } });
    compile = jest.fn(async (/** @type {any} */ req) => {
      calls.push(["compile", req.stage]);
      return { errors: [{ message: "Language server refused the call (403, not-granted)", from: -1, to: -1, code: "not-granted", category: "permission", status: 403 }], refused: true };
    });
    const { id } = await chainOf();
    const out = await get(api().dataApi, id);
    expect(out.errors[0]).toMatchObject({ code: "not-granted", category: "permission" });
    // A pinned TypeScript revision can refuse after acting: receipts decide.
    expect(out.effects).toEqual([{ status: "uncertain", steps: [], reason: "compile-refused", category: "unavailable", stage: "s1" }]);
    expect(JSON.stringify(out)).not.toContain("plan-binding-mismatch");
    expect(JSON.stringify(out)).not.toContain("compile-response-lost");
    expect(compiles().map(c => c[1])).toEqual(["s1"]);
  });

  it("reports a refusal from a stage that could do nothing with its reason, and no effect", async () => {
    chain = fakeChain();
    compile = jest.fn(async () => ({ errors: [{ message: "Language server refused the call (401, caller-rejected)", from: -1, to: -1, code: "caller-rejected", category: "authentication", status: 401 }], refused: true }));
    const { id } = await chainOf();
    const out = await get(api().dataApi, id);
    expect(out.errors[0]).toMatchObject({ code: "caller-rejected", category: "authentication" });
    expect(out.effects).toBeUndefined();
  });

  it("reports a lost response from a stage that could do nothing without an effect", async () => {
    chain = fakeChain();
    compile = jest.fn(async () => ({ errors: [{ message: "Language server error: socket hang up", from: -1, to: -1 }], responseLost: true }));
    const { id } = await chainOf();
    const out = await get(api().dataApi, id);
    expect(out.errors[0]).toMatchObject({ code: "compile-response-lost" });
    // It could do nothing: a read, which may be asked again.
    expect(out.errors[0].recovery).toEqual({ action: "retry-same-key", operation: "read" });
    expect(out.effects).toBeUndefined();
  });

  it("refuses a user's language override for a stage before preflighting anything", async () => {
    chain = fakeChain();
    const { id } = await chainOf();
    const langOverrideStorer = { get: async () => ({ bindings: { L0000: "https://my-branch" } }) };
    const out = await get(api({ langOverrideStorer }).dataApi, id);
    expect(out.errors[0]).toMatchObject({ code: "language-override-refused", category: "permission" });
    expect(out.errors[0].message).toMatch(/L0000/);
    expect(calls).toEqual([]);
  });

  it("refuses an invocation from before the cutover with the new-run warning, running nothing", async () => {
    chain = fakeChain();
    const { id } = await chainOf();
    const { dataApi } = api({ contract: 1, wanted: false });
    const out = await get(buildDataApi(/** @type {any} */ ({
      compile,
      allocateInvocation: async () => ({ invocationToken: "inv.tok.en", invocationId: "inv-old", seq: 1, ownerUid: "0xowner", contract: 1, minContractVersion: 2 }),
      artifactStorer: buildMemoryArtifactStorer(),
      audit: createApiAudit({ sink: r => records.push(r) }),
      chainAdmission: chain,
      admissionWanted: () => false,
    })), id);
    expect(dataApi).toBeTruthy();
    expect(out.errors[0]).toMatchObject({ code: "invocation-incompatible", category: "conflict" });
    expect(out.errors[0].message).toMatch(/new run.*may repeat writes/);
    expect(calls).toEqual([]);
    expect(records.at(-1)).toMatchObject({ event: "admission", outcome: "denied", reason: "invocation-incompatible", invocationId: "inv-old" });
  });
});

describe("execution under the plan (ADMIT-03)", () => {
  it("stops at the first failing stage: later stages never run, and its effects are reported", async () => {
    chain = fakeChain();
    compile = jest.fn(async (/** @type {any} */ req) => {
      calls.push(["compile", req.stage]);
      return req.stage === "s1"
        ? { errors: [{ message: "Item bank save partial" }], effects: [{ fn: "save-to-itembank", status: "partial", steps: ["questions"] }], revision: `rev-${req.lang}` }
        : { data: {}, errors: [], revision: `rev-${req.lang}` };
    });
    const { id } = await chainOf();
    const out = await get(api().dataApi, id);
    expect(compiles().map(c => c[1])).toEqual(["s1"]);
    expect(out.errors[0].message).toMatch(/partial/);
    expect(out.effects).toEqual([{ fn: "save-to-itembank", status: "partial", steps: ["questions"], stage: "s1" }]);
  });

  // Review of 1b: a warning doesn't stop an admitted chain any more than an
  // ordinary one; only a blocking failure does.
  it("runs the next stage after a stage that only warns (1b)", async () => {
    chain = fakeChain();
    compile = jest.fn(async (/** @type {any} */ req) => {
      calls.push(["compile", req.stage]);
      return req.stage === "s1"
        ? { data: { tail: true }, errors: [{ message: "deprecated attribute", from: 0, to: 1, severity: "warning" }], revision: `rev-${req.lang}` }
        : { data: { head: true }, errors: [], revision: `rev-${req.lang}` };
    });
    const { id } = await chainOf();
    const out = await get(api().dataApi, id);
    expect(compiles().map(c => c[1])).toEqual(["s1", "s0"]);
    expect(out.data).toEqual({ head: true });
  });

  it("refuses a stage that answered from another revision than the plan pins, and runs nothing after it", async () => {
    chain = fakeChain();
    compile = jest.fn(async (/** @type {any} */ req) => {
      calls.push(["compile", req.stage]);
      return { data: {}, errors: [], revision: "rev-other" };
    });
    const { id } = await chainOf();
    const out = await get(api().dataApi, id);
    expect(out.errors[0]).toMatchObject({ code: "plan-binding-mismatch" });
    expect(compiles().map(c => c[1])).toEqual(["s1"]);
  });
});

describe("the admission client (HTTP)", () => {
  const fetched = [];
  const reply = (status, body) => new Response(JSON.stringify(body), { status });
  const client = handler => buildChainAdmission({
    policyUrl: "https://policy.example",
    idToken: async audience => `id-for-${audience}`,
    baseUrlFor: async () => "https://serving",
    fetch: /** @type {any} */ async (url, init) => { fetched.push({ url, init }); return handler(url, init); },
  });

  it("preflights as the gateway, for exactly the stage's language, sending the program and no options", async () => {
    fetched.length = 0;
    const c = client(() => reply(200, { status: "success", data: { manifest: { stage: "s1" } } }));
    expect(await c.preflight({ baseUrl: "https://l0176", lang: "176", stage: "s1", code: { root: 1 } })).toEqual({ manifest: { stage: "s1" } });
    expect(fetched[0].url).toBe("https://l0176/preflight");
    expect(fetched[0].init.headers["X-Caller-Identity"]).toBe("id-for-urn:graffiticode:0176");
    expect(JSON.parse(fetched[0].init.body)).toEqual({ stage: "s1", lang: "0176", code: { root: 1 } });
  });

  const preflightOf = c => c.preflight({ baseUrl: "https://x", lang: "0176", stage: "s0", code: {} });

  it("reports an unreachable compiler, or one that fails, as preflight-unavailable", async () => {
    await expect(preflightOf(client(() => { throw new TypeError("fetch failed"); }))).rejects.toBeInstanceOf(PreflightUnavailable);
    await expect(preflightOf(client(() => reply(503, { status: "error", error: { reason: "auth-unavailable" } })))).rejects.toBeInstanceOf(PreflightUnavailable);
    await expect(preflightOf(client(() => reply(500, null)))).rejects.toBeInstanceOf(PreflightUnavailable);
  });

  // Error handling proposal, PR 1c: a refusal (a 4xx) is the compiler's answer.
  it("reports a refusing compiler as PreflightRefused, with its reason and the category read from its answer", async () => {
    await expect(preflightOf(client(() => reply(403, { status: "error", error: { reason: "route-not-allowed-for-caller" } }))))
      .rejects.toMatchObject({ constructor: PreflightRefused, reason: "route-not-allowed-for-caller", category: "permission", status: 403 });
    const empty = status => () => new Response(null, { status });
    await expect(preflightOf(client(empty(400)))).rejects.toMatchObject({ constructor: PreflightRefused, reason: "preflight-refused", category: "malformed", status: 400 });
    await expect(preflightOf(client(empty(401)))).rejects.toMatchObject({ reason: "preflight-refused", category: "authentication" });
    await expect(preflightOf(client(empty(429)))).rejects.toMatchObject({ reason: "preflight-refused", category: "unavailable" });
    await expect(preflightOf(client(() => reply(403, { error: { reason: "some-unknown-reason" } }))))
      .rejects.toMatchObject({ reason: "some-unknown-reason", category: "unavailable" });
  });

  it("reports a preflight it couldn't get an identity token for as preflight-unavailable", async () => {
    let fetches = 0;
    const tokenless = buildChainAdmission({
      policyUrl: "https://policy.example",
      idToken: async () => { throw new Error("metadata server unreachable"); },
      baseUrlFor: async () => "https://serving",
      fetch: /** @type {any} */ async () => { fetches++; return reply(200, {}); },
    });
    await expect(preflightOf(tokenless)).rejects.toBeInstanceOf(PreflightUnavailable);
    expect(fetches).toBe(0);
  });

  it("reports a refusal whose body never arrives as preflight-unavailable, at its deadline", async () => {
    const stalled = buildChainAdmission({
      policyUrl: "https://policy.example",
      idToken: async () => "id",
      baseUrlFor: async () => "https://serving",
      preflightDeadlineMs: 50,
      fetch: /** @type {any} */ async (_url, init) => {
        const body = new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode("{\"error\":"));
            init.signal.addEventListener("abort", () => controller.error(new Error("aborted")));
          },
        });
        return new Response(body, { status: 403 });
      },
    });
    await expect(preflightOf(stalled)).rejects.toBeInstanceOf(PreflightUnavailable);
  });

  // Error handling PR 2e: the request's deadline holds preflight and
  // admission's Policy calls, bodies included, and they fail as an unreachable
  // service does: nothing runs.
  const stalledBody = status => /** @type {any} */ async (_url, init) => {
    const body = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("{\"data\":"));
        init.signal.addEventListener("abort", () => controller.error(new Error("aborted")));
      },
    });
    return new Response(body, { status });
  };

  it("reports a preflight whose answer stalls past the request's budget as preflight-unavailable, before its own deadline", async () => {
    const stalled = buildChainAdmission({ policyUrl: "https://policy.example", idToken: async () => "id", baseUrlFor: async () => "https://serving", fetch: stalledBody(200) });
    const started = Date.now();
    await expect(runWithDeadline(200, () => preflightOf(stalled))).rejects.toBeInstanceOf(PreflightUnavailable);
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  it("holds a preflight's identity token to its limit: a stalled provider is preflight-unavailable, nothing sent", async () => {
    let fetches = 0;
    const tokenless = buildChainAdmission({
      policyUrl: "https://policy.example",
      idToken: () => new Promise(() => {}),
      baseUrlFor: async () => "https://serving",
      fetch: /** @type {any} */ async () => { fetches++; return reply(200, {}); },
    });
    const started = Date.now();
    await expect(runWithDeadline(25, () => preflightOf(tokenless))).rejects.toBeInstanceOf(PreflightUnavailable);
    expect(Date.now() - started).toBeLessThan(500);
    // ...and with no request budget, to the preflight's own deadline.
    const capped = buildChainAdmission({
      policyUrl: "https://policy.example",
      idToken: () => new Promise(() => {}),
      baseUrlFor: async () => "https://serving",
      preflightDeadlineMs: 25,
      fetch: /** @type {any} */ async () => { fetches++; return reply(200, {}); },
    });
    await expect(preflightOf(capped)).rejects.toBeInstanceOf(PreflightUnavailable);
    expect(fetches).toBe(0);
  });

  it("sends no preflight once the request's budget is gone", async () => {
    let fetches = 0;
    const counted = buildChainAdmission({
      policyUrl: "https://policy.example",
      idToken: async () => "id",
      baseUrlFor: async () => "https://serving",
      fetch: /** @type {any} */ async () => { fetches++; return reply(200, {}); },
    });
    let clock = 0;
    await expect(runWithDeadline(10, () => {
      clock = 10;
      return preflightOf(counted);
    }, { now: () => clock })).rejects.toBeInstanceOf(PreflightUnavailable);
    expect(fetches).toBe(0);
  });

  it("ends a Policy answer that stalls past the budget as a failed Policy call, never a refusal", async () => {
    const stalled = buildChainAdmission({ policyUrl: "https://policy.example", idToken: async () => "id", baseUrlFor: async () => "https://serving", fetch: stalledBody(200) });
    const started = Date.now();
    const out = runWithDeadline(200, () => stalled.admit({ authToken: "t", invocationToken: "i", taskIds: [], stages: [] }));
    // Policy's client reads a body it couldn't finish as none, so this is the
    // failure a garbled or unreachable Policy answer gives, not a refusal.
    await expect(out).rejects.toThrow(/policy \/v1\/admissions failed \(200\)/);
    await expect(out).rejects.not.toBeInstanceOf(InvocationRefused);
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  it("turns any policy answer that names a reason into a refusal (403, 409, 503)", async () => {
    for (const [status, reason] of [[403, "not-granted"], [409, "plan-mismatch"], [503, "maintenance"]]) {
      await expect(client(() => reply(status, { status: "error", error: { reason } })).admit({ authToken: "t", invocationToken: "i", taskIds: [], stages: [] }))
        .rejects.toMatchObject({ reason });
    }
    await expect(client(() => reply(500, null)).lookupPlan({ authToken: "t", invocationToken: "i" })).rejects.toThrow(/failed \(500\)/);
  });
});
