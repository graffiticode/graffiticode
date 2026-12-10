// The public command contract (D1, B5; docs/b5-commands-plan.md §6).
//
//   POST /command { id, connectionId, idempotencyKey, data?, options? }
//     -> { commandId, outcome, result, statusUrl }
//     Implicitly the interpreter protocol's `start` (design §9): a new key
//     runs only when every stage that writes is in a language whose manifest
//     declares `start` (W1's capability preflight, bridge.js undeclaredStart);
//     otherwise it is refused `event-not-understood` (400), naming the
//     language and operation, before anything is allocated. Fields naming an
//     operation or a dispatch event come with the dispatch route.
//     C5 (COMMAND_SCOPES=on): `connectionId` may be omitted for a chain none
//     of whose writes needs a connection (an L0013 capture, or an L0000 head
//     over one); a chain with a write that does is refused
//     `connection-required`. The whole chain decides eligibility
//     (bridge.js buildChainEligibility). A signed-in user is always required
//     here: an anonymous capture runs through the compile bridge only.
//   GET  /command/:id -> the same, for the command's own user
//   GET  /command/:id?evidence=operations -> the same, plus the command's
//     per-operation evidence (W1; commands/evidence.js, docs/command.md):
//     `operations`, one row per (stage, occurrence), and `repairOf` for a
//     repair. Opt-in, so polling without it reads Policy exactly as before.
//     Any other `evidence` (empty, repeated, unknown) is refused 400.
//
// Contract version (execution observation plan W1; design §9, "Versions";
// packages/api/docs/command.md). Every /command request may name the
// version of this HTTP contract it speaks in X-Graffiticode-Command-Version.
// With no header it gets DEFAULT_COMMAND_VERSION, today's contract, so
// existing callers are unchanged. A version this api doesn't serve (any
// value other than a supported one, written as a plain decimal) is refused
// `command-version-unsupported` (400, malformed), before anything else is
// read or allocated: never served as another version. Every answer from a
// supported version names it in the same header. This is not Policy's
// contract version (`cv` in its tokens and admissions, refused
// `contract-version-unsupported`), which callers never send.
//
// The key is required. A new key allocates a command only when the chain is
// command-eligible (C6, decision 7: a stage whose COMMANDS_LNNNN is on and
// that writes; commands/bridge.js), the same rule the compile bridge uses; a
// chain with no write is refused `no-effects`. An existing command's key is
// served from its record whatever the flags say now (D2a). The chain is built
// from `id` and `data` exactly as POST /compile builds it (routes/chain.js). A key the legacy compile path
// holds is served by that path (`legacy`, the getData of routes/data.js) and
// answered as a command outcome, with `protocol: "legacy"`; it never becomes a
// command (commands/dispatch.js).
//
// Repairs (B6, docs/b6-command-repair-plan.md decisions 3, 9, 10), for the
// command's own user, while REPAIR_LNNNN is on for its language (off, both
// answer `repair-unavailable`):
//   POST /command/:id/repair { idempotencyKey, occurrences? }
//     -> { commandId, outcome, result, statusUrl, repairOf }   a repair, run now
// D-3 (docs/service-scope-contract.md; inert until SERVICE_SCOPES=on here
// and on Policy): a service job's request may carry `serviceScope` and
// `deadline`, on POST /command and on a repair (whose deadline is its own).
// Refused `service-scopes-disabled` while off, and `service-scope-unverified`
// without a verified service identity (leniency never stands in), before
// anything is read or allocated. A repair's is refused
// `service-scope-invalid` before allocation unless its original's read
// confirms a stored scope. Policy decides the rest (the caller's
// `serviceRuntime` mark, the claim, the horizon) and echoes what it bound; a
// missing or different echo runs nothing (503 `policy-unavailable`).
//
//   POST /command/:id/materialize
//     -> { commandId, outcome, result: "available", published, statusUrl }
//     the command rebuilt from its records and stored as its artifact
//
// Save heads (M1/W6, docs/m1-w6-service-worker-design.md §6; inert until
// SAVE_HEADS=on here and on Policy, commands/save-heads.js), for the user's
// own heads:
//   GET  /command/save-heads/:identity
//     -> { found: false } | { found: true, attempt, source, ref }
//   POST /command/save-heads/:identity/attempts { id, connectionId, data?, options?, serviceScope?, deadline? }
//   POST /command/save-heads/:identity/retries  { fromAttempt, ...the same }
//     -> { commandId, outcome, result, statusUrl, attempt, headOutcome, adoptable }
//        or, for a legacy attempt, { protocol: "legacy", invocationId, attempt, headOutcome, adoptable }
//     As POST /command, without a key: the attempt's key is Policy's. The
//     same validation, capability preflight (for an attempt that may be
//     new), caller attestation and D-3 scope and echo checks apply. Only the
//     request's own attempt runs; an `adoptable` one, or a legacy one, is
//     answered with its reference and never run.

import { randomUUID } from "node:crypto";
import { Router } from "express";
import { buildHttpHandler, parseAuthTokenFromRequest, parseConnectionId, parseIdempotencyKey, setNoStoreCacheHeaders } from "./utils.js";
import { InvalidArgumentError } from "../errors/http.js";
import { buildPostTasks } from "./tasks.js";
import { buildChainWithData } from "./chain.js";
import { inputDigest } from "../invocations.js";
import { categoryForStatus, classify, statusFor } from "@graffiticode/common/failures";
import { toPublicError, withPublicFields } from "@graffiticode/common/public-error";
import { PolicyRefused } from "../commands/policy-commands.js";
import { buildCommandEvidence } from "../commands/evidence.js";
import { normalizeLang, PreflightRefused, PreflightUnavailable } from "../admission.js";
import { legacyOutcome } from "../commands/dispatch.js";
import { commandsEnabled, completeStages, connectionRequired, eligibilityOf, runAllocated, runCommand, scopesEnabled, undeclaredStart, UNDECLARED_OPERATION_REASON } from "../commands/bridge.js";
import { INTERPRETER_DECLARATIONS } from "@graffiticode/common/interpreter-manifest";
import { NONBLOCKING_VERSION, buildWake, parseNonblocking } from "../commands/dispatch-deferred.js";
import { checkEcho, expectedEcho, parseServiceScopes, requestedScope, scopeRefusal, ScopeEchoMismatch, storedScopeDigest } from "../commands/service-scope.js";
import { mayAllocate, parseFromAttempt, parseSaveHeads, publicRef, resolvedAnswer, SAVE_IDENTITY_RE } from "../commands/save-heads.js";

export { commandsEnabled };

// Whether repairs and materialization are on for a language (decision 10).
export const repairEnabled = (lang, env = process.env) => env[`REPAIR_L${normalizeLang(lang)}`] === "on";
// For a command: on for the language of every stage with effects, as its
// admission recorded them, whatever language its head is (an L0176 save under
// an L0000 head is L0176's to repair; the owner's review of #387). A command
// with no stage with effects has nothing to repair.
export const repairEnabledFor = (admission, env = process.env) => {
  const langs = [...new Set(Object.values(admission?.stages ?? {}).filter(s => (s?.intents ?? []).length > 0).map(s => s.lang))];
  return langs.length > 0 && langs.every(lang => repairEnabled(lang, env));
};

// `reason`: why Policy refused the command's admission, when it did (a
// permission not granted, a revision retired, ...); the command failed with
// nothing run.
// Error handling 2f: `failure`, why a finished command didn't complete, and
// `pendingReason`, why a pending one is waiting (its latest stage failure,
// hidden once that stage succeeds; Policy's commands.ts). Each is the public
// shape (common/public-error), with the stage and phase it failed in: only
// allowlisted fields, a registered reason, and the recovery the command's
// recorded status decides (a pending command is read again; an uncertain one
// is reconciled). Older records have neither.
const publicFailure = (failure, recordedState) => {
  if (!failure || typeof failure !== "object") return null;
  const { recovery, reason, category, message, version } = toPublicError(
    { reason: failure.reason, category: failure.category },
    { operation: "write", recordedState, requestRef: "" },
  );
  return {
    version,
    reason,
    category,
    message,
    recovery,
    ...(typeof failure.stage === "string" ? { stage: failure.stage } : {}),
    ...(typeof failure.phase === "string" ? { phase: failure.phase } : {}),
    ...(Number.isInteger(failure.attempt) ? { attempt: failure.attempt } : {}),
    ...(typeof failure.at === "string" ? { at: failure.at } : {}),
  };
};

const answer = state => {
  const failure = state.status !== "pending" ? publicFailure(state.failure, state.status) : null;
  const pendingReason = state.status === "pending" ? publicFailure(state.pendingReason, "pending") : null;
  return {
    commandId: state.commandId,
    outcome: state.status,
    result: state.result?.state ?? "none",
    statusUrl: `/command/${encodeURIComponent(state.commandId)}`,
    ...(state.admissionRefusal?.reason ? { reason: state.admissionRefusal.reason } : {}),
    ...(failure ? { failure } : {}),
    ...(pendingReason ? { pendingReason } : {}),
  };
};

// GET /command/:id's `evidence` parameter: absent, or exactly "operations".
// An empty, repeated or unknown selection is refused, never ignored.
export const EVIDENCE_OPERATIONS = "operations";
const parseOperationsEvidence = value => {
  if (value === undefined) return false;
  if (value === EVIDENCE_OPERATIONS) return true;
  throw new InvalidArgumentError(`evidence must be "${EVIDENCE_OPERATIONS}"`);
};

// The /command contract's versions: those this api serves, and the one a
// request with no header gets.
export const COMMAND_VERSION_HEADER = "X-Graffiticode-Command-Version";
export const COMMAND_VERSIONS = Object.freeze([1]);
export const DEFAULT_COMMAND_VERSION = 1;
const COMMAND_VERSION_REASON = "command-version-unsupported";
// The version a header value names, DEFAULT_COMMAND_VERSION when there is
// none, or null when it names none this api serves. Only a plain decimal is
// read: "01", "1.0", " 1", a repeated header ("1, 1") and an empty one are
// unsupported, never read as a nearby version.
const PLAIN_VERSION_RE = /^[1-9][0-9]{0,8}$/;
export const commandVersionOf = (raw, versions = COMMAND_VERSIONS) => {
  if (raw === undefined) return DEFAULT_COMMAND_VERSION;
  const version = typeof raw === "string" && PLAIN_VERSION_RE.test(raw) ? Number(raw) : null;
  return version !== null && versions.includes(version) ? version : null;
};

// `policy`: commands/policy-commands.js. `run`: commands/worker.js's run.
// `worker`: this instance's name in leases.
// `eligible(tasks)`: commands/bridge.js's buildEligibility. Without one (tests
// that predate it), the chain is eligible when any stage's flag is on.
// `materialize({ commandId })`: commands/records.js's materializeCommand, bound
// to this api's interpreter and artifact store.
// `declarations`: the interpreter manifest's, for the capability preflight.
// `commandEvidence(commandId)`: commands/evidence.js's, over `policy`.
// `wake`: D-4's wake hint (commands/dispatch-deferred.js buildWake), for a
// version 2 submission, after its answer: tests, and an API with no wake queue.
// `enqueueWake`: D-4's delivery through Cloud Tasks (commands/wake-tasks.js
// buildWakeEnqueuer). When given, the wake is enqueued, and the enqueue call
// has returned, before the answer is sent; no in-process hint runs.
export const buildCommandRouter = ({ taskStorer, policy, run, worker = `api-${randomUUID()}`, env = process.env, legacy = null, eligible = null, materialize = null, now = Date.now, declarations = INTERPRETER_DECLARATIONS, commandEvidence = buildCommandEvidence({ policy }), wake = buildWake({ policy, run, worker }), enqueueWake = null }) => {
  // express's Router is callable; its types reject `new`, which works.
  const router = new (/** @type {any} */ (Router))();
  const postTasks = buildPostTasks({ taskStorer });
  const withData = buildChainWithData({ postTasks });
  const isEligible = eligible ?? (async tasks => tasks.some(t => commandsEnabled(t.lang, env)));
  // D-3: read once, so a bad value stops startup.
  const serviceScopes = parseServiceScopes(env);
  // M1/W6: the save-head routes, read once, so a bad value stops startup.
  const saveHeads = parseSaveHeads(env);
  // D-4: a deferred command's wake, before its answer through the queue, or
  // the in-process hint after it.
  const enqueueFirst = async target => { if (target && enqueueWake) await enqueueWake(target); };
  const hintAfter = target => { if (target && !enqueueWake) wake(target); };
  // D-4: version 2 (nonblocking submission) is served only with
  // NONBLOCKING_COMMANDS=on, read once; off, it is refused as unsupported.
  const versions = parseNonblocking(env) ? [...COMMAND_VERSIONS, NONBLOCKING_VERSION] : COMMAND_VERSIONS;
  // Its category (spec FAIL-01): one decided where the refusal was read (a
  // preflight's), else its reason's, else its status's. The public fields are
  // added beside the existing ones (common/public-error, PR 2b).
  const categoryOf = (reason, status) => {
    const { category, classified } = classify(reason);
    return classified ? category : categoryForStatus(status);
  };
  const refused = (res, status, reason, detail = null, category = categoryOf(reason, status)) => {
    const error = { code: status, message: "command refused", reason, category, ...(detail ? { detail } : {}) };
    return res.status(status).json({ status: "error", error: withPublicFields(error, { ...error, status }), data: null });
  };

  // The contract version, first, for every route: an unsupported one is
  // refused before anything is read, looked up or allocated.
  router.use((req, res, next) => {
    const raw = req.get(COMMAND_VERSION_HEADER);
    const version = commandVersionOf(raw, versions);
    if (version === null) {
      setNoStoreCacheHeaders(res);
      return refused(res, 400, COMMAND_VERSION_REASON, PLAIN_VERSION_RE.test(raw ?? "") ? { version: raw } : null);
    }
    res.set(COMMAND_VERSION_HEADER, String(version));
    res.locals.commandVersion = version;
    next();
  });

  router.post("/", buildHttpHandler(async (req, res) => {
    setNoStoreCacheHeaders(res);
    const auth = req.auth?.context;
    if (!auth?.uid) return refused(res, 401, "no-user");
    const authToken = parseAuthTokenFromRequest(req);
    const body = req.body ?? {};
    const service = requestedScope(body);
    // D-4: version 2 returns once the command and its dispatch intent are
    // allocated; nothing runs in this request.
    const deferred = res.locals.commandVersion === NONBLOCKING_VERSION;
    const scopeRefused = service ? scopeRefusal({ enabled: serviceScopes }) : null;
    if (scopeRefused) return refused(res, 403, scopeRefused);
    const connectionId = parseConnectionId(body.connectionId, { auth });
    // C5: only an api that runs v3 commands takes one with no connection.
    const scopes = scopesEnabled(env);
    if (!connectionId && !scopes) throw new InvalidArgumentError("a command needs a connection");
    const idempotencyKey = parseIdempotencyKey(req.get("Idempotency-Key") ?? body.idempotencyKey, { connectionId, connectionless: scopes });
    if (!idempotencyKey) throw new InvalidArgumentError("a command needs an idempotency key");
    if (typeof body.id !== "string" || !body.id) throw new InvalidArgumentError("a command needs the id of the task chain it runs");
    const { id } = await withData({ auth, id: body.id, data: body.data, req });
    const tasks = await taskStorer.get({ id, auth });
    const lang = tasks[0]?.lang;

    // A new key needs an eligible chain. A key either protocol already holds
    // is served whatever the flags say now (D2a): otherwise Policy only answers
    // which protocol holds the key, and creates nothing.
    const allocate = create => runCommand({
      policy,
      run,
      worker,
      authToken,
      connectionId,
      taskId: id,
      inputDigest: inputDigest(body.options ?? {}),
      idempotencyKey,
      lang,
      request: JSON.stringify({ id, connectionId, options: body.options ?? {} }),
      create,
      service,
      deferred,
    });
    // Policy's refusal, at its status (403 unless it says otherwise); and a
    // scoped allocation Policy didn't confirm runs nothing (D-3).
    const policyRefusal = e => {
      if (e instanceof ScopeEchoMismatch) return refused(res, 503, "policy-unavailable");
      if (!(e instanceof PolicyRefused)) return null;
      const status = e.reason === "idempotency-key-reused" ? 409 : service ? statusFor(e.reason) : 403;
      return refused(res, status, e.reason, service ? e.detail ?? null : null);
    };
    let outcome = null;
    // C5 (COMMAND_SCOPES): the key is looked up first, before any preflight,
    // so the retry of a command it holds is served from its record whatever
    // today's flags say and whether or not the chain's compilers can be
    // reached now. Then the whole chain's verdict decides new work only: a
    // chain whose writes aren't all allowed now, or that needs a connection
    // it wasn't given, is refused with that reason. Off, the C6 order (one
    // allocation, `create` from eligibility) is unchanged.
    let restricted = null;
    if (scopes) {
      try {
        const held = await allocate(false);
        if (held.protocol !== "none") outcome = held;
      } catch (e) {
        if (policyRefusal(e)) return;
        throw e;
      }
    }
    if (!outcome) {
      // A compiler refused its preflight: its reason, at the status its
      // category maps to (the category read from its answer, never from the
      // reason again). One it couldn't answer: unavailable, not a 500.
      const preflightFailed = e => {
        if (e instanceof PreflightRefused) refused(res, statusFor(e.reason, e.category), e.reason, null, e.category);
        else if (e instanceof PreflightUnavailable) refused(res, 503, "preflight-unavailable");
        else return false;
        return true;
      };
      let verdict;
      try {
        verdict = eligibilityOf(await isEligible(tasks));
      } catch (e) {
        if (preflightFailed(e)) return;
        throw e;
      }
      restricted = verdict?.refusal ?? (!connectionId && connectionRequired(verdict) ? "connection-required" : null);
      if (restricted) return refused(res, statusFor(restricted), restricted);
      // The capability preflight (W1), for new work only: a write stage whose
      // language doesn't declare `start` is refused before anything is
      // allocated. C5 looked the key up above. The C6 order looks it up
      // before it scans the write stages past the first (`rest`), or
      // refuses, so a key that already holds a command (or a legacy compile)
      // follows its binding, Policy's mismatch checks included, whatever the
      // manifest says now and whether or not those compilers can be reached.
      let lookedUp = false;
      const lookUp = async () => {
        lookedUp = true;
        const held = await allocate(false);
        if (held.protocol !== "none") outcome = held;
      };
      if (!scopes && verdict?.rest) {
        try {
          await lookUp();
        } catch (e) {
          if (policyRefusal(e)) return;
          throw e;
        }
        if (!outcome) {
          try {
            verdict = await completeStages(verdict);
          } catch (e) {
            if (preflightFailed(e)) return;
            throw e;
          }
        }
      }
      const undeclared = outcome ? null : undeclaredStart(verdict, declarations);
      if (undeclared && !scopes && !lookedUp) {
        try {
          await lookUp();
        } catch (e) {
          if (policyRefusal(e)) return;
          throw e;
        }
      }
      if (undeclared && !outcome) return refused(res, 400, UNDECLARED_OPERATION_REASON, { lang: undeclared.lang, operation: undeclared.operation });
      const create = Boolean(verdict);
      if (outcome) {
        // The key holds a command or a legacy compile: served below.
      } else if (scopes && !create) {
        // Looked up above: nothing holds the key, and nothing is created.
        outcome = { protocol: "none" };
      } else {
        try {
          outcome = await allocate(create);
        } catch (e) {
          if (policyRefusal(e)) return;
          throw e;
        }
      }
    }
    const allocated = outcome;
    if (allocated.protocol === "none") {
      // A chain with a flagged stage but no write is a read: nothing to command.
      const flagged = tasks.some(t => commandsEnabled(t.lang, env));
      return refused(res, 409, flagged ? "no-effects" : "commands-not-enabled");
    }
    if (allocated.protocol === "legacy") {
      if (!legacy) return refused(res, 409, "legacy-protocol");
      const envelope = await legacy({ auth, authToken, id, connectionId, idempotencyKey });
      const served = legacyOutcome(envelope);
      res.status(200).json({
        status: "success",
        data: { protocol: "legacy", invocationId: allocated.invocationId, outcome: served, result: served === "completed" && envelope?.data !== undefined ? "available" : "unavailable", ...(envelope?.data !== undefined ? { data: envelope.data } : {}) },
        error: null,
      });
      return;
    }

    // D-4: a deferred submission still pending answers 202, its wake enqueued
    // first (or its in-process hint run after); whatever it finds already
    // settled answers 200, as version 1.
    await enqueueFirst(outcome.wake);
    res.status(deferred && outcome.state.status === "pending" ? 202 : 200).json({ status: "success", data: answer(outcome.state), error: null });
    hintAfter(outcome.wake);
  }));

  // M1/W6: a save head. The user, the flag and the identity first, before
  // anything is read; then Policy decides, with the user's token.
  const saveHeadRequest = (req, res) => {
    setNoStoreCacheHeaders(res);
    if (!req.auth?.context?.uid) return refused(res, 401, "no-user") && null;
    if (!saveHeads) return refused(res, 403, "save-heads-disabled") && null;
    const { identity } = req.params;
    if (!SAVE_IDENTITY_RE.test(identity)) throw new InvalidArgumentError("a save identity is 64 lowercase hex digits");
    return { identity, authToken: parseAuthTokenFromRequest(req) };
  };
  // Policy's refusal of a save head's call, at its status, with its detail
  // (attempt-not-retryable names the attempt's status); null for anything
  // else.
  const saveHeadRefusal = (res, e) => {
    if (e instanceof ScopeEchoMismatch) return refused(res, 503, "policy-unavailable");
    if (!(e instanceof PolicyRefused)) return null;
    return refused(res, statusFor(e.reason), e.reason, e.detail ?? null);
  };

  router.get("/save-heads/:identity", buildHttpHandler(async (req, res) => {
    const head = saveHeadRequest(req, res);
    if (!head) return;
    try {
      const found = await policy.resolveSave(head);
      res.status(200).json({ status: "success", data: resolvedAnswer(found), error: null });
    } catch (e) {
      if (saveHeadRefusal(res, e)) return;
      throw e;
    }
  }));

  // Submit (attempt 1, or the attempt there) and claim retry (n + 1 from a
  // failed n). Every refusal here comes before Policy allocates anything.
  const saveAttempt = op => buildHttpHandler(async (req, res) => {
    const head = saveHeadRequest(req, res);
    if (!head) return;
    const body = req.body ?? {};
    // The attempt's key is Policy's, from the identity and the number.
    if (req.get("Idempotency-Key") !== undefined || body.idempotencyKey !== undefined) {
      throw new InvalidArgumentError("a save attempt's key is its head's: send none");
    }
    const service = requestedScope(body);
    const scopeRefused = service ? scopeRefusal({ enabled: serviceScopes }) : null;
    if (scopeRefused) return refused(res, 403, scopeRefused);
    const fromAttempt = op === "retry" ? parseFromAttempt(body.fromAttempt) : null;
    if (op === "retry" && fromAttempt === null) throw new InvalidArgumentError("a retry claim needs fromAttempt, the failed attempt's number");
    const auth = req.auth.context;
    const connectionId = parseConnectionId(body.connectionId, { auth });
    if (!connectionId) throw new InvalidArgumentError("a save needs a connection");
    if (typeof body.id !== "string" || !body.id) throw new InvalidArgumentError("a save needs the id of the task chain it runs");
    const { id } = await withData({ auth, id: body.id, data: body.data, req });
    const tasks = await taskStorer.get({ id, auth });
    const lang = tasks[0]?.lang;
    const deferred = res.locals.commandVersion === NONBLOCKING_VERSION;
    let resolved;
    try {
      resolved = resolvedAnswer(await policy.resolveSave(head));
    } catch (e) {
      if (saveHeadRefusal(res, e)) return;
      throw e;
    }
    // An attempt that may be new meets the chain's eligibility and the
    // capability preflight, as POST /command's new work does. One that
    // exists already follows its binding, whatever the preflight says now.
    if (mayAllocate({ op, resolved, fromAttempt })) {
      const preflightFailed = e => {
        if (e instanceof PreflightRefused) refused(res, statusFor(e.reason, e.category), e.reason, null, e.category);
        else if (e instanceof PreflightUnavailable) refused(res, 503, "preflight-unavailable");
        else return false;
        return true;
      };
      let verdict;
      try {
        verdict = eligibilityOf(await isEligible(tasks));
        if (verdict && !verdict.refusal && verdict.rest) verdict = await completeStages(verdict);
      } catch (e) {
        if (preflightFailed(e)) return;
        throw e;
      }
      if (verdict?.refusal) return refused(res, statusFor(verdict.refusal), verdict.refusal);
      if (!verdict) return refused(res, 409, tasks.some(t => commandsEnabled(t.lang, env)) ? "no-effects" : "commands-not-enabled");
      const undeclared = undeclaredStart(verdict, declarations);
      if (undeclared) return refused(res, 400, UNDECLARED_OPERATION_REASON, { lang: undeclared.lang, operation: undeclared.operation });
    }
    let allocated;
    try {
      allocated = await policy.allocateSave({
        ...head,
        fromAttempt,
        connectionId,
        taskId: id,
        inputDigest: inputDigest(body.options ?? {}),
        lang: normalizeLang(lang),
        request: JSON.stringify({ id, connectionId, options: body.options ?? {} }),
        worker,
        service,
        dispatch: deferred ? "deferred" : null,
      });
    } catch (e) {
      if (saveHeadRefusal(res, e)) return;
      throw e;
    }
    const headFields = { attempt: allocated.attempt, headOutcome: allocated.headOutcome, adoptable: allocated.headOutcome === "adoptable" };
    // A legacy attempt (attempt 1, from the console's save before the head):
    // answered with its reference, never run here (D-5).
    if (allocated.protocol === "legacy") {
      const ref = publicRef(allocated);
      return res.status(200).json({ status: "success", data: { ...ref, ...headFields }, error: null });
    }
    // Another request's attempt of the same save: its reference, to observe.
    if (headFields.adoptable) return res.status(200).json({ status: "success", data: { ...answer(allocated), ...headFields }, error: null });
    let outcome;
    try {
      // The request's own attempt: Policy must echo the scope it bound.
      if (service) checkEcho(allocated, expectedEcho(service));
      outcome = await runAllocated({ policy, run, worker, allocated, deferred, now });
    } catch (e) {
      if (saveHeadRefusal(res, e)) return;
      throw e;
    }
    await enqueueFirst(outcome.wake);
    res.status(deferred && outcome.state.status === "pending" ? 202 : 200).json({ status: "success", data: { ...answer(outcome.state), ...headFields }, error: null });
    hintAfter(outcome.wake);
  });
  router.post("/save-heads/:identity/attempts", saveAttempt("submit"));
  router.post("/save-heads/:identity/retries", saveAttempt("retry"));

  // The command, for its own user (their token reads it), with repairs on for
  // its language; or why not, already answered.
  const repairable = async (req, res) => {
    setNoStoreCacheHeaders(res);
    if (!req.auth?.context?.uid) return refused(res, 401, "no-user") && null;
    const authToken = parseAuthTokenFromRequest(req);
    let command;
    try {
      command = await policy.get({ commandId: req.params.id, authToken });
    } catch (e) {
      if (e instanceof PolicyRefused) return refused(res, 404, e.reason) && null;
      throw e;
    }
    // The command is the user's (their token read it); its admission, the
    // gateway's read, says which languages act.
    const { admission } = await policy.read({ commandId: req.params.id, what: "state" });
    if (!repairEnabledFor(admission, env)) return refused(res, 409, "repair-unavailable") && null;
    return { command, authToken };
  };

  router.post("/:id/repair", buildHttpHandler(async (req, res) => {
    const body = req.body ?? {};
    // D-3: a repair of a scoped command binds its own deadline, and may
    // narrow the scope (the original's when it names none). Refused here
    // before anything is read.
    const service = requestedScope(body);
    const scopeRefused = service && req.auth?.context?.uid ? scopeRefusal({ enabled: serviceScopes }) : null;
    if (scopeRefused) {
      setNoStoreCacheHeaders(res);
      return refused(res, 403, scopeRefused);
    }
    const found = await repairable(req, res);
    if (!found) return;
    // A scope is added to no repair: before anything is allocated, the
    // original must confirm a stored scope. Policy refuses one on an unscoped
    // original the same way; an older Policy would ignore the fields and
    // allocate an unscoped repair recovery could later run.
    const inherited = service ? storedScopeDigest(found.command) : null;
    if (service && !inherited) return refused(res, 400, "service-scope-invalid", { field: "service-scope" });
    const idempotencyKey = parseIdempotencyKey(req.get("Idempotency-Key") ?? body.idempotencyKey, { connectionId: found.command.connectionId });
    if (!idempotencyKey) throw new InvalidArgumentError("a repair needs an idempotency key");
    const occurrences = body.occurrences ?? null;
    let state;
    try {
      const allocated = await policy.allocateRepair({ authToken: found.authToken, commandId: req.params.id, idempotencyKey, occurrences, worker, ...(service ? { service } : {}) });
      if (service) checkEcho(allocated, expectedEcho(service, inherited));
      state = allocated;
      // As a command's request: run it now when this worker owns it, or take
      // over one whose worker stopped.
      if (allocated.owned) {
        state = { ...allocated, ...(await run({ commandId: allocated.commandId, generation: allocated.generation })) };
      } else if (allocated.status === "pending" && allocated.leaseExpiresAt <= now()) {
        try {
          const taken = await policy.lease({ commandId: allocated.commandId, worker, generation: allocated.generation, takeOver: true });
          state = { ...allocated, ...(await run({ commandId: allocated.commandId, generation: taken.generation })) };
        } catch (e) {
          if (!(e instanceof PolicyRefused)) throw e;
        }
      }
      state = { ...state, commandId: allocated.commandId };
    } catch (e) {
      if (e instanceof ScopeEchoMismatch) return refused(res, 503, "policy-unavailable");
      if (e instanceof PolicyRefused) return refused(res, statusFor(e.reason), e.reason, e.detail ?? null);
      throw e;
    }
    res.status(200).json({ status: "success", data: { ...answer(state), repairOf: req.params.id }, error: null });
  }));

  router.post("/:id/materialize", buildHttpHandler(async (req, res) => {
    const found = await repairable(req, res);
    if (!found) return;
    if (!materialize) return refused(res, 409, "repair-unavailable");
    const out = await materialize({ commandId: req.params.id });
    if (!out.ok) {
      const { reason, ok: _ok, ...detail } = out;
      return refused(res, statusFor(reason), reason, Object.keys(detail).length ? detail : null);
    }
    res.status(200).json({ status: "success", data: { ...answer(found.command), result: "available", published: out.published }, error: null });
  }));

  router.get("/:id", buildHttpHandler(async (req, res) => {
    setNoStoreCacheHeaders(res);
    if (!req.auth?.context?.uid) return refused(res, 401, "no-user");
    const withEvidence = parseOperationsEvidence(req.query.evidence);
    let state;
    try {
      // The user's own read, first: another user's, or another
      // installation's, command is not found before any service read.
      state = await policy.get({ commandId: req.params.id, authToken: parseAuthTokenFromRequest(req) });
    } catch (e) {
      if (e instanceof PolicyRefused) return refused(res, 404, e.reason);
      throw e;
    }
    let evidence = null;
    if (withEvidence) {
      // Asked-for evidence is never answered empty: a read that fails fails
      // the request.
      try {
        evidence = await commandEvidence(state.commandId ?? req.params.id);
      } catch {
        // Unreachable, refused or malformed: Policy couldn't give it now.
        return refused(res, 503, "policy-unavailable");
      }
    }
    res.status(200).json({ status: "success", data: { ...answer(state), ...(evidence ?? {}) }, error: null });
  }));
  return router;
};
