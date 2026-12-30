import { taskRequiresProtected, artifactRegistryVersion, writesOutsideCommandControl, REGISTRY_VERSION, ARTIFACT_COMPATIBLE_VERSIONS } from "@graffiticode/common/protected-registry";
import { bridgeEnabled, commandOnlyChain, scopesEnabled } from "./commands/bridge.js";
import { HttpError, InvalidArgumentError, NotFoundError, UnavailableError } from "./errors/http.js";
import { InvocationRefused } from "./invocations.js";
import { buildReadArtifact, buildReadPublished, storedEnvelope } from "./read.js";
import { ArtifactConflict } from "./storage/artifacts.js";
import { bindingFor, hasBindings } from "./storage/lang-override.js";
import { randomUUID } from "node:crypto";
import { classify, recoveryFor } from "@graffiticode/common/failures";
import { diagnosticFor } from "@graffiticode/common/public-error";
import { canonicalDigest } from "@graffiticode/common/canonical";
import { modelCacheKey } from "./model-cache.js";
import { decodeChainId } from "@graffiticode/common/chain";
import { noAudit } from "./audit.js";
import { normalizeLang, PreflightRefused, PreflightUnavailable } from "./admission.js";
import { chainGenerations, checkGeneration, checkGenerationWithDataTask, compileCacheKey, languageGenerationSuffix, getActiveGeneration as readActiveGeneration, getLanguageGenerations as readLanguageGenerations } from "./generation.js";
import { INTERPRETER_DECLARATIONS, interpreterLangFor } from "@graffiticode/common/interpreter-manifest";
import {
  NO_STORE, PERMANENT, authorityFor, combineRestrictions, getInterpreterLanguages as readInterpreterLanguages,
  interpretedRestrictions, l0000FallsBack, legacyOnlyTask, legacyRestrictions, permanent, sharable, stageCacheKey, withoutStageMetadata,
} from "./interpret.js";
import { instanceStateEnabled, requireStateEligible, saveRefusal, stateRefusal } from "./instance-state.js";

// A result with a blocking error: any error but a warning or a note
// (severity "warning"/"info", error handling 2c). An error without a severity
// (every one from before severity existed) blocks.
const NON_BLOCKING = new Set(["warning", "info"]);
const hasBlockingError = out =>
  Array.isArray(out?.errors) && out.errors.some(e => !(e && typeof e === "object" && NON_BLOCKING.has(e.severity)));

// A compile error that names why it failed (spec FAIL-01): `message` is the
// text callers already read; `code` and `category` say which kind of failure;
// `reason` and `recovery` are its public fields (common/public-error, PR 2b).
// `category`, when given, was decided where the failure was read (a
// refusal's, from its status when it named no reason) and is kept as is.
// `recovery`, when given, is what the failing call's own situation tells the
// shared rule (common/failures recoveryFor): its operation ("read" for a call
// with no effects) or its recorded state ("uncertain" for an effect that may
// have happened). Without it, the call is taken as a write with no record.
// The shared builder (common/public-error diagnosticFor, step 4c).
const failedWith = (message, code, category = undefined, recovery = {}) => diagnosticFor(message, code, { category, ...recovery });

// The model of an interpreted stage's program (interpreter plan B3), shared by
// GET /data (interpretStage) and GET /model: from the model cache when it may
// be shared (model-cache.js), never for a user testing an override; otherwise
// the language's `form: "model"` compile. A model is the program compiled with
// no input, so it reads no other stage and runs nothing. A reply is kept only
// when nothing in it blocks, it carries a model with a digest, and it names the
// revision that compiled it. `timed` wraps the compile, for interpretStage's log.
export const modelForStage = async ({
  interpreter, modelCache, lang, code, options, authToken, uid, baseUrl, generation, overriding,
  timed = (_name, call) => call(),
}) => {
  const key = modelCache && !overriding ? modelCacheKey({ lang, code, options, baseUrl, generation }) : null;
  const cached = key ? modelCache.get(key) : null;
  const compiled = cached ?? await timed("model", () => interpreter.model({ lang, code, auth: authToken, options, uid, baseUrl }));
  if (key && !cached && !hasBlockingError(compiled) && typeof compiled?.model?.digest === "string" && typeof compiled.revision === "string") {
    const warnings = Array.isArray(compiled.errors) ? compiled.errors : [];
    modelCache.put(key, { model: compiled.model, revision: compiled.revision, ...(warnings.length ? { errors: warnings } : {}) });
  }
  return { compiled, key, cached, cache: key ? (cached ? "hit" : "miss") : "skip" };
};

// GET /model (console Model tab, plan PR B): one stage's model, never its
// data. Stage 0 is the chain's head. Only an interpreter-active stage has a
// model to inspect: any other answers available: false, and nothing is
// compiled or interpreted, upstream stages included. A completed inspection
// is a result (diagnostics in `errors`, `model` null when one blocks); a
// failed request throws.
const buildInspectModel = ({ interpreter, modelCache, langOverrideStorer, getLanguageGenerations, getInterpreterLanguages }) =>
  async ({ taskStorer, id, stage = 0, auth, authToken }) => {
    const tasks = await taskStorer.get({ id, auth });
    if (!tasks) throw new NotFoundError("Task not found");
    if (!Number.isInteger(stage) || stage < 0 || stage >= tasks.length) {
      throw new InvalidArgumentError(`stage must be an integer from 0 to ${tasks.length - 1}`);
    }
    const task = tasks[stage];
    const lang = normalizeLang(task.lang);
    const about = { lang: `L${lang}`, taskId: id, stage, stageCount: tasks.length };
    const interpreterLangs = interpreter ? getInterpreterLanguages() : new Set();
    if (!interpreterLangs.has(lang)) {
      return { available: false, reason: "model-inspection-unsupported", ...about, kind: null, revision: null, digest: null, model: null, errors: [] };
    }
    // Routed and cached exactly as /data routes and caches the same stage.
    const uid = auth?.uid;
    const override = uid && langOverrideStorer ? await langOverrideStorer.get({ uid }) : undefined;
    const { compiled } = await modelForStage({
      interpreter,
      modelCache,
      lang,
      code: task.code,
      options: undefined,
      authToken,
      uid,
      baseUrl: bindingFor(override?.bindings, task.lang),
      generation: getLanguageGenerations()[lang] ?? null,
      overriding: hasBindings(override),
    });
    if (compiled?.notSent || compiled?.responseLost) throw new UnavailableError(`stage s${stage}'s compiler didn't answer`);
    // A refusal (a 4xx the language answered: the caller's token, a malformed
    // request) says nothing about the program, so it is never reported as its
    // diagnostics: the request fails with the refusal's status and reason, and
    // so its category (lang/compile.js refusalEnvelope).
    if (compiled?.refused) {
      const refusal = Array.isArray(compiled.errors) ? compiled.errors[0] ?? {} : {};
      throw new HttpError({
        code: Number.isInteger(refusal.status) ? refusal.status : 502,
        message: typeof refusal.message === "string" ? refusal.message : `stage s${stage}'s compiler refused the call`,
        reason: typeof refusal.code === "string" ? refusal.code : undefined,
      });
    }
    const errors = Array.isArray(compiled?.errors) ? compiled.errors : [];
    const revision = typeof compiled?.revision === "string" ? compiled.revision : null;
    if (hasBlockingError(compiled)) {
      return { available: true, ...about, kind: null, revision, digest: null, model: null, errors };
    }
    const model = compiled?.model;
    if (!model || typeof model.digest !== "string") throw new UnavailableError(`stage s${stage}'s compiler returned no model`);
    return { available: true, ...about, kind: model.kind === "value" ? "value" : "plan", revision, digest: model.digest, model, errors };
  };

// A save's fold (form-state §3.4, plan Phase 3 step 4): the head's model,
// routed and cached exactly as /data routes and caches the same stage, then
// its interpreter's `apply` with the state the save starts from (null for the
// template's), the save's changes and the form's computed values. Returns the
// folded state; anything else is a refusal. A refusal the language gives
// (change-refused, derived-refused, state-too-large, ...) keeps its reason, so
// its status is definitive; a call that wasn't answered is a 503, safe to send
// again (nothing was stored).
const buildApplyState = ({ interpreter, modelCache, langOverrideStorer, getLanguageGenerations, getInterpreterLanguages, declarations, instanceState }) =>
  async ({ tasks, auth, authToken, state, changes, derived }) => {
    requireStateEligible({ tasks, interpreterLangs: interpreter ? getInterpreterLanguages() : new Set(), enabled: instanceState(), declarations, saving: true });
    const [task] = tasks;
    const lang = normalizeLang(task.lang);
    const interpreterLang = interpreterLangFor(lang, declarations);
    const uid = auth?.uid;
    const override = uid && langOverrideStorer ? await langOverrideStorer.get({ uid }) : undefined;
    const routeFor = l => bindingFor(override?.bindings, l);
    const generations = getLanguageGenerations();
    const { compiled } = await modelForStage({
      interpreter,
      modelCache,
      lang,
      code: task.code,
      options: undefined,
      authToken,
      uid,
      baseUrl: routeFor(task.lang),
      generation: generations[lang] ?? null,
      overriding: hasBindings(override),
    });
    // A language's 4xx refusal keeps its status and reason; its message is
    // ours (instance-state.js saveRefusal), never the language's.
    const refusalOf = reply => {
      const refusal = Array.isArray(reply.errors) ? reply.errors[0] ?? {} : {};
      const reason = typeof refusal.code === "string" && classify(refusal.code).classified ? refusal.code : undefined;
      return new HttpError({
        code: Number.isInteger(refusal.status) ? refusal.status : 502,
        message: "Error: the language refused the save",
        reason,
      });
    };
    if (compiled?.notSent || compiled?.responseLost) throw new UnavailableError("the program's compiler didn't answer");
    if (compiled?.refused) throw refusalOf(compiled);
    if (hasBlockingError(compiled)) throw stateRefusal("bad-request", "the program doesn't compile, so it takes no state");
    const model = compiled?.model;
    if (!model || typeof model.digest !== "string") throw new UnavailableError("the program's compiler returned no model");
    const baseUrl = interpreterLang === lang ? routeFor(task.lang) : routeFor(interpreterLang);
    // An apply runs as no one (the kernel's `apply`): no token goes with it.
    const reply = await interpreter.apply({ lang: interpreterLang, model, state, changes, derived, uid, baseUrl });
    if (reply?.notSent || reply?.responseLost) throw new UnavailableError("the interpreter didn't answer");
    if (reply?.refused) throw refusalOf(reply);
    if (hasBlockingError(reply)) {
      const error = reply.errors.find(e => !(e && typeof e === "object" && NON_BLOCKING.has(e.severity))) ?? {};
      const reason = typeof error.code === "string" ? error.code : null;
      if (reason && classify(reason).classified) throw saveRefusal(reason, error.message);
      throw new HttpError({ code: 502, message: "Error: the interpreter refused the save" });
    }
    const folded = reply?.data;
    if (!folded || typeof folded !== "object" || Array.isArray(folded)) throw new HttpError({ code: 502, message: "Error: the interpreter returned no state" });
    return folded;
  };

const ARTIFACT_WRITE_ATTEMPTS = 3;
const ARTIFACT_RETRY_MS = 100;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

// What each stage of a chain with an interpreted stage did (interpreter plan
// B3): its stage id, language, how it ran and whether the stage cache answered.
// It is kept out of every stage's data and the response.
const logStage = record => console.log("stage", JSON.stringify(record));

// A result the command bridge answered (C5): a command record's envelope, or
// its refusal. No compile ran under this request's snapshot, so its evidence
// says only where it came from: it never carries the current generations, a
// cache hit or an override, and it can't pass for an ordinary compile.
const commandAnswer = (evidence, answer) => {
  if (evidence) {
    for (const key of Object.keys(evidence)) if (key !== "id") delete evidence[key];
    evidence.source = "command";
  }
  return answer;
};

// What a private artifact keeps of a compile's output: everything but a
// signature. A language's envelope is { data, errors }; L0176 folds its
// time-limited preview signature into data.request, and the read path signs
// afresh for each view instead.
const unsignedContent = obj => {
  const data = obj?.data;
  if (!data || typeof data !== "object" || Array.isArray(data)) return obj;
  const { request: _signature, ...rest } = data;
  return { ...obj, data: rest };
};

// A signature can also come from elsewhere in a program (L0176's explicit
// `init` returns a signed request as the value itself). A signed request is
// recognized by its structure — a `security` block, an object or its JSON
// text, carrying a string `signature` — never by text, so content that merely
// mentions a signature is stored as usual. Output that still holds a signed
// request after stripping is not stored.
const parsedSecurity = security => {
  if (typeof security !== "string") return security;
  try {
    return JSON.parse(security);
  } catch {
    return null;
  }
};
const isSignedRequest = value => {
  const security = parsedSecurity(value.security);
  return Boolean(security) && typeof security === "object" && typeof security.signature === "string";
};
const carriesSignature = value => {
  if (Array.isArray(value)) return value.some(carriesSignature);
  if (value && typeof value === "object") {
    return isSignedRequest(value) || Object.values(value).some(carriesSignature);
  }
  return false;
};

// When a compile through a connection succeeded but its artifact was not
// stored, the response says so explicitly (spec RECOVER-01) beside the result,
// never as a compile error: the provider effects happened. It carries the
// invocation and retry identity:
//   artifact-storage-unavailable  transient; retrying the same request with
//                                 the same idempotency key replays the
//                                 receipts and stores it, writing nothing again
//   artifact-rejected             permanent; the output carries signed
//                                 authority, or differs from the artifact this
//                                 invocation already stored (a new run, and a
//                                 republish for published content, is needed)
const artifactNotStored = ({ error, reason, invocation, idempotencyKey }) => ({
  stored: false,
  error,
  category: classify(error).category,
  reason,
  // The shared table decides whether the same request may be sent again
  // (common failures, artifact-storage-unavailable); without the key a retry
  // is a new invocation, which may write again.
  retryable: recoveryFor(error, { operation: "write" }).action === "retry-same-key" && Boolean(idempotencyKey),
  invocationId: invocation.invocationId,
  seq: invocation.seq,
  idempotencyKey,
});

const buildGetData = ({
  compile, langOverrideStorer, validateOutput, allocateInvocation = null, artifactStorer = null, publications = null, audit = noAudit,
  // Chain admission (W4): the admission client, and whether a new invocation
  // through this connection is allocated for it (CHAIN_ADMISSION).
  chainAdmission = null, admissionWanted = _connectionId => false,
  // The active compile generation, and the per-language switch generations
  // (generation.js), each read at each request's start.
  getActiveGeneration = readActiveGeneration, getLanguageGenerations = readLanguageGenerations,
  // The interpreter pass (B3): the client for a language's model and
  // /interpret calls (comp.js), the stage cache (storage/stage-results.js),
  // the languages turned on (interpret.js, read at each request's start) and
  // the declarations that cap them. Without an interpreter every stage is
  // legacy.
  interpreter = null, stageResults = null, modelCache = null, getInterpreterLanguages = readInterpreterLanguages,
  declarations = INTERPRETER_DECLARATIONS, onStage = logStage, now = Date.now,
  // D2a (B5): a command's key arriving here is answered from its record
  // (commands/dispatch.js), never compiled. Without it, it is refused.
  commandEnvelope = null,
  // D2 (C6): a compile through a connection whose chain is command-eligible
  // runs as a command and answers in this envelope (commands/bridge.js); it
  // answers null for any other chain, which then runs as today.
  commandBridge = null,
  // INSTANCE_STATE (instance-state.js), read at each request's start.
  instanceState = instanceStateEnabled
}) => {
  const readArtifact = buildReadArtifact({ compile, artifactStorer, allocateInvocation, audit });

  // A view of a capture that compiles may no longer make (D4: a chain whose
  // write is outside command control, L0013's snap, with BRIDGE_LNNNN=off).
  // The capture is a POST /command (the console's Generate thumbnail), which
  // stores its result as the caller's artifact under no connection
  // (commands/worker.js publish). A view serves that artifact and never runs
  // the program, as a view through a connection does (read.js); before this
  // it fell through to the bridge, which refused it as a retired save. Only
  // the viewer's own capture is served: the artifact is keyed by uid.
  const readOwnCapture = async ({ id, uid }) => {
    const current = uid && artifactStorer
      ? await artifactStorer.getCurrent({ uid, taskId: id, connectionId: null, registryVersion: REGISTRY_VERSION, compatibleVersions: ARTIFACT_COMPATIBLE_VERSIONS })
      : { status: "missing" };
    if (current.status === "ok") return storedEnvelope(current.artifact);
    if (current.status === "incompatible") {
      return { errors: [failedWith("Error: this capture was made by an older version. Generate the thumbnail again to update it.", "artifact-incompatible")] };
    }
    return { errors: [failedWith("Error: there is no capture of yours for this snap yet. Generate the thumbnail in the console to make one.", "artifact-not-found")] };
  };

  // Chain admission for a marked invocation (W4 section F): returns
  // { admissionToken, stages: [{ stage, lang, revision, tagUrl }] }, or
  // { errors } with nothing executed.
  const admitChain = async ({ tasks, id, invocation, authToken, connectionId, attemptId, override = null }) => {
    const refuseChain = async (message, code, stage = undefined, category = classify(code).category) => {
      await audit({ event: "admission", outcome: code === "preflight-unavailable" || code === "policy-unavailable" ? "failed" : "denied", reason: code, category, stage, invocationId: invocation.invocationId, connectionId, attemptId });
      return { errors: [failedWith(message, code, category)] };
    };
    if (!chainAdmission) return refuseChain("Error: this server can't run an admitted plan", "connections-unavailable");
    const { invocationToken } = invocation;
    const policyFailure = (e, what) => (e?.reason
      ? refuseChain(`Error: permission denied (${e.reason})`, e.reason)
      : refuseChain(`Error: could not ${what}`, "policy-unavailable"));
    let taskIds;
    try {
      taskIds = decodeChainId(id);
    } catch {
      return refuseChain("Error: the task chain could not be read", "plan-binding-mismatch");
    }
    if (taskIds.length !== tasks.length) return refuseChain("Error: the task chain could not be read", "plan-binding-mismatch");
    // A user's language override pins them to a revision no plan can admit:
    // refused before anything is preflighted, never silently ignored.
    const overridden = tasks.map(t => `L${normalizeLang(t.lang)}`).filter(lang => bindingFor(override?.bindings, lang));
    if (overridden.length) {
      const message = `Error: a language override (${[...new Set(overridden)].join(", ")}) can't run through a connection; remove it to run this`;
      return refuseChain(message, "language-override-refused");
    }
    // A retry pins what its first admission pinned, before resolving any URL.
    let plan;
    try {
      ({ plan } = await chainAdmission.lookupPlan({ authToken, invocationToken }));
    } catch (e) {
      return policyFailure(e, "look up this compile's plan");
    }
    const manifests = [];
    for (const [index, task] of tasks.entries()) {
      const stage = `s${index}`;
      let baseUrl;
      if (plan) {
        const pinned = plan.stages[index];
        if (!pinned || pinned.stage !== stage || !pinned.available || typeof pinned.tagUrl !== "string") {
          return refuseChain(`Error: the compiler revision this run was admitted on is no longer available (${stage}); start a new run, which may repeat its writes`, "pinned-revision-unavailable", stage);
        }
        baseUrl = pinned.tagUrl;
      } else {
        baseUrl = await chainAdmission.baseUrlFor(task.lang);
      }
      let out;
      try {
        out = await chainAdmission.preflight({ baseUrl, lang: task.lang, stage, code: task.code });
      } catch (e) {
        // The compiler refused (a 4xx): its reason, with the category read
        // from its answer.
        if (e instanceof PreflightRefused) return refuseChain(`Error: ${e.message}`, e.reason, stage, e.category);
        if (!(e instanceof PreflightUnavailable)) throw e;
        return refuseChain(`Error: ${e.message}`, "preflight-unavailable", stage);
      }
      // The compiler's own validation errors refuse the chain as compile errors.
      if (Array.isArray(out?.errors) && out.errors.length) return { errors: out.errors };
      const m = out?.manifest;
      // The gateway loaded the stored task; the compiler must pin that program.
      if (!m || m.stage !== stage || m.lang !== normalizeLang(task.lang) || m.sourceDigest !== canonicalDigest(task.code)) {
        return refuseChain(`Error: stage ${stage}'s compiler reported another program than the stored task`, "plan-binding-mismatch", stage);
      }
      manifests.push(m);
    }
    let admission;
    try {
      admission = await chainAdmission.admit({ authToken, invocationToken, taskIds, stages: manifests });
    } catch (e) {
      return policyFailure(e, "admit this compile");
    }
    // Each stage keeps the functions its plan admits (what it could do).
    return {
      admissionToken: admission.admissionToken,
      stages: admission.stages.map((s, i) => ({ ...s, requiredFunctions: manifests[i].requiredFunctions ?? [] })),
    };
  };
  const readPublished = buildReadPublished({ compile, artifactStorer, publications, audit });
  return async ({
    taskStorer, compileStorer, id, auth, authToken, options, action, refresh,
    connectionId = null, idempotencyKey = null, read = false, publicationId = null,
    // The caller's user agent: the bridge's telemetry only (D4).
    client = null,
    generation = /** @type {string | undefined} */ (undefined),
    // Whether the id is an item's chain plus the data task POST /compile
    // appended, so a requested generation is checked against the item's chain
    // (B4, recompiles of L0158 items).
    generationDataTask = false,
    // The switch generations the request's URL names (?generations=, B4).
    namedGenerations = /** @type {string | undefined} */ (undefined),
    // The id's tasks, when the route already loaded them (to charge the
    // per-client signing limit, signing-limit.js), so they're read once.
    preloadedTasks = /** @type {any} */ (undefined),
    // ?evidence=generations: an object this id's evidence is written into (the
    // generation snapshot its result came from), or null. Never part of the result.
    evidence = /** @type {any} */ (null),
    // False under a preview grant (preview-grant.js): nothing this compile
    // makes is kept. Its result is never written to the whole-chain store or
    // the stage cache, and it never runs as a command (which Policy records).
    // It may still be answered from what those caches already hold, read
    // without writing (compileStorer.peek).
    persist = true,
    // An instance's state (form-state §3.5), already bound to this chain and
    // its reader (instance-state.js bindState), or null. Only the head's
    // interpreted stage receives it.
    state = /** @type {any} */ (null)
  }) => {
    // Captured before anything else and kept for this request's read and its
    // write: a request that started without a generation, or before one was
    // active, never writes under it, however late it finishes.
    const active = getActiveGeneration();
    const generations = getLanguageGenerations();
    const interpreterLangs = interpreter ? getInterpreterLanguages() : new Set();
    const tasks = preloadedTasks !== undefined ? preloadedTasks : await taskStorer.get({ id, auth });
    if (!tasks) {
      if (evidence) Object.assign(evidence, { source: "none" });
      return { errors: [{ message: "Task not found", from: -1, to: -1 }] };
    }
    // Refused (400) unless it is the active generation and every task is
    // L0158. It changes nothing but the compile store's key.
    if (generationDataTask && generation !== undefined && generation !== null) {
      checkGenerationWithDataTask({ generation, active, tasks });
    } else {
      checkGeneration({ generation, active, tasks });
    }
    // A state is read only where this request interprets the head (plan
    // Phase 3), decided from the same selection that routes the stages and
    // before any cache is consulted. Anything else is refused: a handle never
    // falls through to a compile that would show the template.
    if (state !== null) {
      if (connectionId || publicationId) throw stateRefusal("bad-request", "an instance's state isn't read through a connection or a publication");
      requireStateEligible({ tasks, interpreterLangs, enabled: instanceState(), declarations });
      // What it answers is the reader's own: never held by a browser or the CDN.
      if (typeof action === "object") action.noStore = true;
    }
    // Every language in the chain with a switch generation scopes it too.
    const cacheKey = compileCacheKey({ id, generation, tasks, generations });
    // Whether the URL names the chain's current switch generations
    // (?generations=, B4). A URL naming others is never held by a browser or
    // the CDN, whatever answers it (a cache hit, a legacy chain, a read): the
    // same URL may name another namespace's output after a switch or an
    // activation.
    const currentSuffix = languageGenerationSuffix(tasks, generations);
    const urlNamesGenerations = namedGenerations !== undefined && namedGenerations === currentSuffix;
    if (namedGenerations !== undefined && !urlNamesGenerations && typeof action === "object") action.noStore = true;
    // A view of a published item serves the result the publication names,
    // under the publisher's authority; the viewer may be anonymous.
    // Evidence from the snapshot taken above, which keys this request's compile
    // store and stage cache however late it finishes. A published or connection
    // result is a stored artifact, not this snapshot's output: it is labelled by
    // its source alone, never with the current generations.
    if (evidence) {
      Object.assign(evidence, read && (publicationId || connectionId)
        ? { source: publicationId ? "publication" : "connection" }
        : { source: "compile", generations: chainGenerations(tasks, generations), ...(generation ? { generation } : {}) });
    }
    if (read && publicationId) {
      if (typeof action === "object") action.noStore = true;
      return readPublished({ tasks, id, publicationId });
    }
    // A view through a connection serves the stored result and never runs the
    // program; POST /compile is the explicit run that makes one.
    if (read && connectionId) {
      if (typeof action === "object") action.noStore = true;
      return readArtifact({ tasks, id, uid: auth?.uid, authToken, connectionId });
    }
    // A view of a retired capture serves the viewer's own (readOwnCapture).
    // An explicit run (POST /compile, read false) still goes to the bridge.
    if (read && !connectionId && state === null && commandOnlyChain(tasks) &&
        tasks.some(t => writesOutsideCommandControl(t.lang) && !bridgeEnabled(t.lang))) {
      if (typeof action === "object") action.noStore = true;
      if (evidence) {
        for (const k of Object.keys(evidence)) if (k !== "id") delete evidence[k];
        evidence.source = "command";
      }
      return readOwnCapture({ id, uid: auth?.uid });
    }
    // A user with a language-server override is testing a specific revision, so
    // bypass the shared compile cache entirely: returning a cached
    // default-binding result would mask the override, and writing the
    // revision-specific result would pollute the cache for everyone else.
    const uid = auth?.uid;
    // Read once: this snapshot routes every stage and schema fetch of the
    // request, so a binding that changes (or a memo that expires) mid-request
    // can't mix revisions, or route to a revision this decision didn't see.
    const override = uid && langOverrideStorer
      ? await langOverrideStorer.get({ uid })
      : undefined;
    const routeFor = lang => bindingFor(override?.bindings, lang);
    // Whether the user binds any language: a doc whose bindings were all
    // cleared is no override, so it neither bypasses nor skips any cache.
    const overriding = hasBindings(override);
    // A result routed through the caller's override came from a revision of the
    // caller's choosing: the evidence says so, so no one takes it for the service's.
    if (evidence && overriding) evidence.override = true;
    // `refresh` is the caller saying "compile this now", not "tell me what it
    // once compiled to". It exists because a taskId is content-addressed over
    // {lang, code} and says NOTHING about the compiler version: when a language
    // ships a breaking change, every cached compile from before it keeps
    // answering, so a program the checker now rejects still reads as a clean
    // 200 with no errors. That is a false PASS for anything asserting "this
    // compiles" — the daily corpus ping, the sweep, and the corpus generator
    // all verify through this path. Unlike `override`, a refresh WRITES its
    // result back (see below), so it repairs the record rather than dodging it.
    // A compile through a selected connection is specific to that caller and
    // connection, so it neither reads nor writes the shared, content-addressed
    // cache (a cached result would answer without the compiler ever consulting
    // policy, and a written one would hand this caller's output to everyone).
    // A chain that requires a protected function (per the authoritative
    // registry, any layer, with or without a selected connection) must never be
    // answered from, or written to, the shared cache: a cached result would skip
    // the compiler's permission admission entirely. This covers entries written
    // before the function was registered, because it is decided before lookup.
    const requiresProtected = tasks.some(task => taskRequiresProtected(task));
    // A stage is interpreted when its language is turned on, and never through
    // a connection (B3: commands come later; an admitted plan runs as today).
    // A chain with one is never answered from, or written to, the whole-chain
    // store: its key knows nothing of an interpreted stage's revision, expiry,
    // class or authority. Its stages use the stage cache instead.
    // L0000's JSON data-task shape and its `use` programs never are (C7,
    // interpret.js legacyOnlyTask).
    const interpretable = task => !connectionId && interpreterLangs.has(normalizeLang(task.lang)) && !legacyOnlyTask(task);
    // And L0000 not in a chain whose only other languages are legacy (C7 D1c,
    // interpret.js l0000FallsBack): it would cost that chain its whole-chain store.
    const l0000Legacy = l0000FallsBack(tasks, interpretable);
    const isInterpreted = task => interpretable(task) && !(l0000Legacy && normalizeLang(task.lang) === "0000");
    const interpretedChain = tasks.some(isInterpreted);
    const bypassCache =
      overriding || Boolean(refresh) || Boolean(connectionId) || requiresProtected || interpretedChain;
    // There exists a task that we are authorized to see.
    // A stored failure is never served: it is compiled again, and replaced
    // only by a result that succeeds (error handling proposal, step 1). Older
    // releases stored failures, so this is decided on read, not only on write.
    let storedFailure = false;
    if (!bypassCache) {
      // A compile that keeps nothing reads without writing (a hit's get moves
      // the doc's count and lastCompile); a store with no read-only lookup
      // isn't read at all.
      const cached = persist
        ? await compileStorer.get({ id: cacheKey, auth })
        : (typeof compileStorer.peek === "function" ? await compileStorer.peek({ id: cacheKey }) : undefined);
      if (cached && cached.data) {
        if (!cached.data.errors?.length) {
          // Stored under this snapshot's key, so it is this snapshot's result.
          if (evidence) evidence.cache = "hit";
          return cached.data;
        }
        storedFailure = true;
      }
    }
    // A language whose output expires answers `cache: false` in its compile
    // envelope (L0176 folds a time-limited Learnosity signature into every
    // compile). One volatile layer makes the whole composed result volatile, so
    // this accumulates across the chain rather than taking the last answer.
    let cacheable = !requiresProtected && !connectionId;
    // Each layer is checked against its own language's schema.json, so a
    // mismatch is reported where it started rather than where it surfaced. The
    // data is kept — an upstream agent may still make use of it — but a result
    // carrying a schema error is never cached: it is a compiler bug, and the
    // next deploy should not be answered with this one's output.
    // `baseUrl` is the revision that produced `obj`, so its schema is the one
    // checked.
    const checkShape = async (lang, obj, baseUrl) => {
      if (typeof validateOutput !== "function") {
        return obj;
      }
      const schemaErrors = await validateOutput(lang, obj, { baseUrl, id });
      if (!schemaErrors.length) {
        return obj;
      }
      cacheable = false;
      return { ...obj, errors: [...(obj.errors ?? []), ...schemaErrors] };
    };
    // A compile through a connection runs under one logical invocation for the
    // whole chain, allocated here, before any stage is dispatched. Each stage
    // is named by its position in the chain, which is fixed by the
    // content-addressed id, so a retry gives every stage the same name.
    // This attempt's own id: repeated attempts under one idempotency key share
    // the invocation, and are told apart by it in the audit.
    let invocation = null;
    const attemptId = connectionId ? randomUUID() : undefined;
    // C5: with no connection, a chain may run as a command on an api that
    // runs v3 commands (COMMAND_SCOPES), signed in or anonymous (the bridge
    // decides). A command-only chain (commandOnlyChain: L0013's capture once
    // its commands are on) always asks the bridge, which refuses rather than
    // let it reach this legacy compile and its direct upload.
    if (persist && !connectionId && state === null && (scopesEnabled() || commandOnlyChain(tasks))) {
      if (commandBridge) {
        const bridged = await commandBridge({ tasks, id, auth, authToken, connectionId: null, options, idempotencyKey, client });
        if (bridged) return commandAnswer(evidence, bridged);
      } else if (commandOnlyChain(tasks)) {
        return commandAnswer(evidence, { errors: [failedWith("Error: commands are unavailable on this server", "policy-unavailable")] });
      }
    }
    if (connectionId) {
      if (!allocateInvocation) {
        return { errors: [failedWith("Error: connections are not available on this server.", "connections-unavailable")] };
      }
      if (commandBridge) {
        const bridged = await commandBridge({ tasks, id, auth, authToken, connectionId, options, idempotencyKey, client });
        if (bridged) return commandAnswer(evidence, bridged);
      }
      try {
        invocation = await allocateInvocation({ authToken, connectionId, taskId: id, options, idempotencyKey, admission: Boolean(chainAdmission) && admissionWanted(connectionId) });
      } catch (e) {
        // Refused, the compile ends here: no other invocation is started.
        if (e instanceof InvocationRefused && e.reason === "command-protocol" && commandEnvelope && idempotencyKey) {
          return commandEnvelope({ uid: auth?.uid, idempotencyKey, authToken });
        }
        if (e instanceof InvocationRefused) {
          await audit({ event: "gateway-invocation", outcome: "denied", reason: e.reason, category: classify(e.reason).category, connectionId, attemptId });
          return { errors: [failedWith(`Error: permission denied (${e.reason})`, e.reason)] };
        }
        await audit({ event: "gateway-invocation", outcome: "failed", reason: "policy-unavailable", category: "unavailable", connectionId, attemptId });
        return { errors: [failedWith("Error: could not start a compile through this connection", "policy-unavailable")] };
      }
      await audit({ event: "gateway-invocation", outcome: "allowed", invocationId: invocation.invocationId, connectionId, attemptId });
    }
    // A marked invocation runs only under its admitted plan, whatever
    // CHAIN_ADMISSION says now (W4 section C): every stage preflighted and the
    // chain admitted before any stage executes, or nothing runs.
    let admitted = null;
    // From the cutover (Policy's minimum contract 2), an invocation started
    // before it has no plan and can't be resumed (spec RELEASE-01): an
    // explicit new run is required, and it may repeat writes.
    if (invocation && invocation.contract !== 2 && invocation.minContractVersion >= 2) {
      await audit({ event: "admission", outcome: "denied", reason: "invocation-incompatible", category: classify("invocation-incompatible").category, invocationId: invocation.invocationId, connectionId, attemptId });
      return { errors: [failedWith("Error: this run started under an earlier permission contract and can't be resumed. Start a new run (a new idempotency key); it may repeat writes this run already made", "invocation-incompatible")] };
    }
    if (invocation?.contract === 2) {
      const result = await admitChain({ tasks, id, invocation, authToken, connectionId, attemptId, override });
      if (result.errors) return { errors: result.errors };
      admitted = result;
    }
    // Every protected call's effects in this compile, stage by stage (spec
    // FAIL-01): an earlier stage's save is still reported when a later stage
    // fails. A language reports them as `effects` beside its output.
    const effects = [];
    const takeEffects = (obj, index) => {
      if (!obj || typeof obj !== "object" || !Array.isArray(obj.effects)) return obj;
      for (const e of obj.effects) {
        // The stage is ours (its position in the chain), never the language's.
        if (e && typeof e === "object") effects.push({ ...e, stage: `s${index}` });
      }
      // For us, not for the next stage's input or the result.
      const { effects: _taken, ...rest } = obj;
      return rest;
    };
    // The restrictions of the data the next stage receives: the strictest class
    // and earliest expiry of every stage so far. Stages run one at a time, in
    // order, so each reads it before the next stage starts.
    /** @type {import("./interpret.js").Restrictions} */
    let upstream = PERMANENT;
    // Set when a declared stage's no-store result would have fed another stage.
    let refused = false;
    // An interpreted stage (B3): its program compiled to a model, then the
    // model interpreted against its input, the upstream stage's envelope, in
    // `present` mode at the head and `evaluate` below it. Returns its envelope,
    // without the API's metadata, and its own restrictions.
    const interpretStage = async ({ task, index, data }) => {
      const lang = normalizeLang(task.lang);
      const interpreterLang = interpreterLangFor(lang, declarations);
      const stage = `s${index}`;
      const mode = index === 0 ? "present" : "evaluate";
      // The instance's state, for the head only.
      const stageState = index === 0 ? state : null;
      const modelBaseUrl = routeFor(task.lang);
      const baseUrl = interpreterLang === lang ? modelBaseUrl : routeFor(interpreterLang);
      // How long each call took (ms), so a stage-cache hit's latency (still a model
      // compile) and a miss's (model and interpret) can be told apart in the logs.
      const ms = {};
      const timed = async (name, call) => {
        const started = Date.now();
        try {
          return await call();
        } finally {
          ms[name] = Date.now() - started;
        }
      };
      const record = { stage, lang, interpreterLang, mode, run: "interpret", ms };
      const failure = (message, code) =>
        ({ out: { data: null, errors: [failedWith(message, code)] }, own: NO_STORE, baseUrl, record: { ...record, cache: "skip", outcome: code } });
      // The model (modelForStage). A protected task's model may be cached (C6 part 2): a
      // model is the program, compiled without running anything, so it carries no
      // signature, and an interpreted stage is never through a connection, so no
      // admission is skipped.
      const { compiled, key: modelKey, cached: cachedModel, cache: modelCacheState } = await modelForStage({
        interpreter,
        modelCache,
        lang,
        code: task.code,
        options,
        authToken,
        uid,
        baseUrl: modelBaseUrl,
        generation: generations[lang] ?? null,
        overriding,
        timed,
      });
      record.modelCache = modelCacheState;
      if (compiled?.notSent) return failure(`Error: stage ${stage}'s compiler call was never sent`, "compile-not-sent");
      if (compiled?.responseLost) return failure(`Error: stage ${stage}'s compiler didn't answer`, "compile-response-lost");
      // A blocking diagnostic stops the stage; warnings and notes don't
      // (review of 1b): the model is interpreted, and they travel with its
      // result.
      if (hasBlockingError(compiled)) {
        return { out: { data: null, errors: compiled.errors }, own: NO_STORE, baseUrl, record: { ...record, cache: "skip", outcome: "compile-errors" } };
      }
      const modelWarnings = Array.isArray(compiled?.errors) ? compiled.errors : [];
      const model = compiled?.model;
      if (!model || typeof model.digest !== "string") return failure(`Error: stage ${stage}'s compiler returned no model`, "model-unavailable");
      // The model's kind, for the B5 usage gate's counts by kind (plan, "Gates for B5 and B6").
      record.kind = model.kind === "value" ? "value" : "plan";
      const revision = typeof compiled.revision === "string" ? compiled.revision : null;
      // The stage cache is shared: never for a user testing an override, never
      // without the revision that keys it, and only for input that may itself
      // be shared (not private or no-store, and not expired). A protected task's
      // result may be (C6 part 2), as its own class allows: an interpreted stage
      // is never through a connection, so no admission is skipped, and the
      // manifest caps a result that signs (L0176's present) at no-store, so it
      // is never stored or read; one that can't act (L0176's evaluate: the
      // kernel refuses every protected call in it) is stored as its class and
      // its input's expiry allow.
      // A stage that reads an instance's state is never in the stage cache,
      // read or written: its result is its reader's cell data, and kept only
      // as the state itself (storage/states.js). Its model is still cached.
      const key = stageResults && !overriding && revision && !stageState
        ? stageCacheKey({
          lang,
          interpreterLang,
          model,
          revision,
          options,
          generation: { requested: generation ?? null, producer: generations[lang] ?? null, interpreter: generations[interpreterLang] ?? null },
          mode,
          authority: authorityFor(uid),
          input: data,
        })
        : null;
      const inputSharable = sharable(upstream, now());
      // The manifest's caps for this stage, the interpreter's and the
      // producer's, as they are now: applied to every result, fresh or cached.
      const capped = claimed => combineRestrictions(
        interpretedRestrictions(claimed, interpreterLang, mode, declarations),
        interpretedRestrictions({}, lang, mode, declarations)
      );
      if (key && inputSharable && !refresh) {
        let hit;
        try {
          hit = await timed("cache", () => stageResults.get({ key }));
        } catch (e) {
          console.log("ERROR reading the stage cache", e?.message);
        }
        // A cap tightened since the entry was stored applies to it, and an
        // entry it no longer lets be shared is a miss.
        const own = hit && capped({ cache: hit.cacheClass, expiresAt: hit.expiresAt });
        if (hit && sharable(own, now())) {
          return { out: hit.data, own, baseUrl, hit: true, record: { ...record, revision, cache: "hit" } };
        }
      }
      const reply = await timed("interpret", () => interpreter.interpret({ lang: interpreterLang, model, input: data, mode, ...(stageState ? { state: stageState } : {}), auth: authToken, options, uid, baseUrl }));
      // A cached model from before a deploy: the next request compiles it afresh.
      if (cachedModel && typeof reply?.revision === "string" && reply.revision !== revision) modelCache.drop(modelKey);
      const own = reply?.responseLost || reply?.refused ? NO_STORE : capped(reply);
      const interpreted = takeEffects(withoutStageMetadata(reply), index);
      // The model's warnings first, then the run's own diagnostics. A result
      // that carries any is never stored (below), so a stage cache hit never
      // drops them.
      const out = modelWarnings.length && interpreted && typeof interpreted === "object"
        ? { ...interpreted, errors: [...modelWarnings, ...(Array.isArray(interpreted.errors) ? interpreted.errors : [])] }
        : interpreted;
      // What the entry may be kept as: the result's own terms and its input's
      // together, so it is never retained longer or shared more widely than
      // the input it was computed from. Stored only when that may be shared,
      // the result has no errors, and the revision that interpreted it is the
      // one the key names (a deploy between the two calls is a miss next time).
      const effective = combineRestrictions(upstream, own);
      const store = Boolean(key) && inputSharable && sharable(effective, now()) && !out?.errors?.length && reply?.revision === revision;
      return { out, own, baseUrl, store: store ? { key, revision, ...effective } : null, mode, record: { ...record, revision, cache: key && inputSharable && !refresh ? "miss" : "skip" } };
    };
    // Whether a stage run in this request has failed (error handling, step 1,
    // PR 1b). Every chain stops at its first blocking failure, as admitted
    // ones always have: later stages never execute, and the failing stage's
    // envelope (its diagnostics, its effects already collected) is the
    // answer. Decided from each stage's own result, never from its input: a
    // user-supplied data task (POST /compile) may carry an `errors` key of its
    // own. The stage-failure-overwritten log (1a), observed from 2026-11-27
    // 16:46:45Z to 2026-12-02 (the rest of the planned week was waived),
    // found no chain that relied on a later stage replacing a failure.
    let failed = false;
    const runStage = async (dataPromise, task, index) => {
      const data = await dataPromise;
      // A stage before this one failed: this one never runs (above). Checked
      // after the wait, since every stage's callback starts at once.
      if (failed) return data;
      // Under a plan as everywhere, the first blocking failure stops the
      // chain (spec ADMIT-03, through `failed` above): a warning or a note
      // doesn't (review of 1b). Its effects are already reported.
      // A refused chain stops at the refusal: no later stage runs.
      if (refused) return data;
      const { lang, code } = task;
      if (isInterpreted(task)) {
        const { out, own, baseUrl, store, hit, mode, record } = await interpretStage({ task, index, data });
        // Every stage after this one sees its restrictions, combined with
        // its input's, on a cache hit as on a fresh result.
        upstream = combineRestrictions(upstream, own);
        await onStage({ ...record, own, result: upstream });
        // ?evidence=generations: what this stage did, attributable to this request.
        if (evidence) (evidence.stages ??= []).push({ stage: record.stage, lang: record.lang, run: "interpret", cache: record.cache });
        // A declared stage's no-store result never feeds another stage
        // (design §5 rule 2): what it carries (a signature, say) must not
        // reach a compiler that could keep or pass it on. Only legacy stages
        // keep today's forwarding. An envelope with no data, only errors, is
        // forwarded as any stage's errors are.
        if (index > 0 && own.cacheClass === "no-store" && out?.data !== null && out?.data !== undefined) {
          refused = true;
          return { data: null, errors: [failedWith(`Error: stage s${index} (L${normalizeLang(lang)}) produced a result that can't be stored, so it can't feed stage s${index - 1}`, "no-store-intermediate")] };
        }
        if (hit) return out;
        const checked = await checkShape(lang, out, baseUrl);
        if (store && checked === out) {
          try {
            if (persist) await stageResults.put({ key: store.key, data: out, cacheClass: store.cacheClass, expiresAt: store.expiresAt, lang: normalizeLang(lang), mode, revision: store.revision });
          } catch (e) {
            console.log("ERROR writing the stage cache", e?.message);
          }
        }
        return checked;
      }
      const pinned = admitted?.stages[index];
      // The admitted revision, else the snapshot's binding, else (null) the
      // default resolution, which consults no override.
      const stageBaseUrl = pinned?.tagUrl ?? routeFor(lang);
      let obj = await compile({
        lang,
        code,
        data,
        auth: authToken,
        options,
        connectionId,
        invocationToken: invocation?.invocationToken ?? null,
        stage: invocation ? `s${index}` : null,
        baseUrl: stageBaseUrl,
        ...(pinned ? { admissionToken: admitted.admissionToken } : {})
      });
      // Definite-not-sent (error handling): the language client's mark that
      // the call never reached the transport. It is ours, never the client's:
      // the envelope a caller sees is unchanged, its diagnostic says it.
      const notSent = obj?.notSent === true;
      if (obj && typeof obj === "object" && "notSent" in obj) {
        const { notSent: _mark, ...unmarked } = obj;
        obj = unmarked;
      }
      if (pinned) {
        const { revision, responseLost, ...rest } = obj ?? {};
        if (rest.refused) {
          // The compiler refused (a 4xx). Its reason and category are kept.
          // The Rust services refuse only before executing (a caller's token,
          // a malformed request, a preflight), but a pinned TypeScript
          // revision can answer a 4xx for an error thrown mid-run, so a stage
          // that could have acted through the connection still reports what
          // it did as uncertain: receipts, not the refusal, establish it.
          const mayHaveActed = pinned.requiredFunctions.length > 0;
          obj = {
            ...rest,
            data: null,
            ...(mayHaveActed ? { effects: [{ status: "uncertain", steps: [], reason: "compile-refused", category: "unavailable" }] } : {}),
          };
        } else if (responseLost && notSent) {
          // Never sent: the stage did nothing through the connection, so no
          // effect is reported, uncertain or otherwise.
          obj = {
            ...rest,
            data: null,
            errors: [failedWith(`Error: stage ${pinned.stage}'s compiler call was never sent, so it did nothing. It can be sent again`, "compile-not-sent")],
          };
        } else if (responseLost) {
          // No answer is not a mismatch: the stage may have acted through
          // the connection before the response was lost. If it could have
          // (its plan admits protected functions), that is reported as an
          // uncertain effect, never hidden behind a compile error.
          const mayHaveActed = pinned.requiredFunctions.length > 0;
          obj = {
            ...rest,
            data: null,
            errors: [failedWith(mayHaveActed
              ? `Error: stage ${pinned.stage}'s compiler didn't answer, so what it did through the connection is uncertain. Check before running it again: a retry with the same key replays only what was recorded`
              : `Error: stage ${pinned.stage}'s compiler didn't answer`, "compile-response-lost", undefined,
            // Its effect is uncertain: checked from receipts (reconcile),
            // never read as a write still running. A stage that could do
            // nothing is a read, and may be asked again.
            mayHaveActed ? { recordedState: "uncertain" } : { operation: "read" })],
            ...(mayHaveActed ? { effects: [{ status: "uncertain", steps: [], reason: "compile-response-lost", category: "unavailable" }] } : {}),
          };
        } else if (revision !== pinned.revision) {
          // The revision that answered must be the one the plan pins.
          obj = { ...rest, data: null, errors: [failedWith(`Error: stage ${pinned.stage} answered from another compiler revision than the plan pins`, "plan-binding-mismatch")] };
        } else {
          obj = rest;
        }
      }
      const out = takeEffects(obj, index);
      const own = legacyRestrictions(out);
      upstream = combineRestrictions(upstream, own);
      if (interpretedChain) await onStage({ stage: `s${index}`, lang: normalizeLang(lang), run: "legacy", cache: "skip", own, result: upstream });
      if (evidence) (evidence.stages ??= []).push({ stage: `s${index}`, lang: normalizeLang(lang), run: "legacy" });
      // Before L0176 is upgraded (plan C6), every chain where a no-store
      // stage's output feeds another stage is recorded, to confirm none
      // relies on a signed intermediate.
      if (index > 0 && own.cacheClass === "no-store") {
        console.log(`chain: a no-store stage (L${normalizeLang(lang)}, s${index}) feeds s${index - 1}`);
      }
      // A stage's cache metadata is for us, never data: it would otherwise
      // ride along into the next layer's input data, out to the client and
      // into the stored compile. `cache: false` still means no-store. On the
      // legacy path a named class (`cache: "shared"`) and an `expiresAt`
      // (C3: L0185's fetched results) are dropped, and the result is what
      // legacy results have always been (legacyRestrictions, above).
      if (out && typeof out === "object" && ("cache" in out || "expiresAt" in out)) {
        if (out.cache === false) cacheable = false;
        const { cache, expiresAt, ...rest } = out;
        return checkShape(lang, rest, stageBaseUrl);
      }
      return checkShape(lang, out, stageBaseUrl);
    };
    const obj = await tasks.reduceRight(
      // OPTIMIZATION Call getData recursively using the longest id suffix to
      // use any existing compiles.
      async (dataPromise, task, index) => {
        const out = await runStage(dataPromise, task, index);
        if (hasBlockingError(out)) failed = true;
        return out;
      },
      Promise.resolve({})
    );
    if (!obj.errors?.length && typeof action === "object") {
      // If a successful compile, then log it.
      action.compiled = true;
    }
    // A successful compile through a connection leaves a private artifact for
    // later views, which serve it rather than running the program again. The
    // compile has already happened (and any write with it), so failing to
    // record it is reported beside the result (artifactNotStored), not as a
    // compile error; recovery finishes it from the invocation's receipts.
    const content = invocation && !obj.errors?.length ? unsignedContent(obj) : null;
    let notStored = null;
    if (content && carriesSignature(content)) {
      console.log("artifact not stored: the output carries a signature");
      notStored = artifactNotStored({ error: "artifact-rejected", reason: "signed-content", invocation, idempotencyKey });
    } else if (content && artifactStorer) {
      const artifact = {
        uid,
        ownerUid: invocation.ownerUid,
        connectionId,
        taskId: id,
        invocationId: invocation.invocationId,
        seq: invocation.seq,
        // From the chain, not this build (artifactRegistryVersion).
        registryVersion: artifactRegistryVersion(tasks),
        content
      };
      // The write is atomic, so a failed attempt leaves nothing half-stored
      // and a repeat is safe. If every attempt fails, the caller recovers by
      // retrying the invocation with the same idempotency key. A conflict is
      // permanent and not retried.
      for (let attempt = 1; attempt <= ARTIFACT_WRITE_ATTEMPTS; attempt++) {
        try {
          await artifactStorer.put(artifact);
          break;
        } catch (e) {
          if (e instanceof ArtifactConflict) {
            console.log("artifact not stored: invocation already has a different artifact", e.reason);
            notStored = artifactNotStored({ error: "artifact-rejected", reason: e.reason, invocation, idempotencyKey });
            break;
          }
          console.log(`ERROR recording artifact (attempt ${attempt})`, e?.message);
          if (attempt < ARTIFACT_WRITE_ATTEMPTS) {
            await sleep(ARTIFACT_RETRY_MS * attempt);
          } else {
            notStored = artifactNotStored({ error: "artifact-storage-unavailable", reason: "storage-failed", invocation, idempotencyKey });
          }
        }
      }
    }
    if (invocation && content) {
      await audit(notStored
        ? { event: "artifact", outcome: "failed", reason: notStored.error, category: notStored.category, invocationId: invocation.invocationId, connectionId, attemptId }
        : { event: "artifact", outcome: "succeeded", invocationId: invocation.invocationId, connectionId, attemptId });
    }
    // A chain with an interpreted stage is held as permanent only when its URL
    // names the switch generations it was answered under (?generations=, plan
    // B4): a rollback moves the generation, and so the URL /form hands out,
    // which is what reaches browsers and the CDN. Otherwise, only a result
    // that is immutable with no expiry may be.
    // When the result expires, the route says so (refreshAt, B4), so a View
    // can load it again then. Across a request's ids, the earliest.
    if (upstream.expiresAt !== null && typeof action === "object") {
      action.expiresAt = Math.min(action.expiresAt ?? Infinity, upstream.expiresAt);
    }
    if (typeof action === "object") {
      // Held as immutable only when cacheable, permanent, and (for a chain with
      // an interpreted stage) under a URL naming the current generations.
      const mayHold = cacheable && !(interpretedChain && !urlNamesGenerations);
      // C3, bounded caching: a result that is `shared` until a future
      // expiresAt, which would otherwise be held, is held until then. One with
      // errors (a failed fetch) is never held. The route sets the headers;
      // across a request's ids the stricter class and the earliest expiry win.
      const bounded = mayHold && !permanent(upstream) && sharable(upstream, now()) &&
        upstream.expiresAt !== null && !obj.errors?.length;
      if (bounded) {
        action.cacheClass = "shared";
      } else if (!mayHold || !permanent(upstream) || obj.errors?.length) {
        // Let the route drop the immutable cache headers — an expiring compile
        // must not be held by the browser or the CDN either, and neither may
        // a failure: the next attempt may succeed.
        action.noStore = true;
      }
    }
    // A refresh writes its fresh result back; an override must not, even with
    // a refresh, since its result is specific to that user's language-server
    // revision and would pollute the shared cache for everyone else.
    // A failure is never stored, so it is never served from here.
    if (persist && !overriding && (!bypassCache || refresh) && cacheable && !interpretedChain && !obj.errors?.length) {
      await compileStorer.create({
        id: cacheKey,
        compile: {
          timestamp: Date.now(),
          data: obj
        },
        // Existing docs are otherwise never rewritten (only count/lastCompile
        // move), which is what made a stale verdict permanent: nothing short of
        // deleting the doc could correct it.
        // A stored failure is replaced by this success.
        overwrite: Boolean(refresh) || storedFailure
      });
    }
    const result = effects.length ? { ...obj, effects } : obj;
    return notStored ? { ...result, artifact: notStored } : result;
  };
};
export const buildDataApi = ({
  compile, langOverrideStorer, validateOutput, allocateInvocation, artifactStorer, publications, audit, chainAdmission = null,
  admissionWanted = _connectionId => false, getActiveGeneration = readActiveGeneration, getLanguageGenerations = readLanguageGenerations,
  interpreter = null, stageResults = null, modelCache = null, getInterpreterLanguages = readInterpreterLanguages, declarations = INTERPRETER_DECLARATIONS,
  onStage = logStage, now = Date.now, commandEnvelope = null, commandBridge = null, instanceState = instanceStateEnabled
}) => {
  return {
    get: buildGetData({ compile, langOverrideStorer, validateOutput, allocateInvocation, artifactStorer, publications, audit, chainAdmission, admissionWanted, getActiveGeneration, getLanguageGenerations, interpreter, stageResults, modelCache, getInterpreterLanguages, declarations, onStage, now, commandEnvelope, commandBridge, instanceState }),
    model: buildInspectModel({ interpreter, modelCache, langOverrideStorer, getLanguageGenerations, getInterpreterLanguages }),
    apply: buildApplyState({ interpreter, modelCache, langOverrideStorer, getLanguageGenerations, getInterpreterLanguages, declarations, instanceState }),
    // Whether this request would interpret a chain's head (instance-state.js),
    // with this api's selection: for GET /state/eligibility.
    interpreterLanguages: () => (interpreter ? getInterpreterLanguages() : new Set()),
    instanceState,
    declarations,
  };
};
