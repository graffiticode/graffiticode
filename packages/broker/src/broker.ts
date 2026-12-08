// The broker's single entry point: execute one named operation under one
// policy-issued execution token.
//
//   1. The token must verify as an EXECUTION token (fixed alg, issuer,
//      audience, typ, expiry) and name exactly this operation.
//   2. The token's registry version must be the one installed here, and the
//      registry must still allow (lang, fn, op, backend) — checked
//      again here so correctness never rests on policy alone.
//   3. The payload must pass the operation's constraints and hash to the
//      token's args digest: the token authorizes this request, not any.
//   4. The token's jti is claimed once (replay).
//   5. A WRITE claims its operation receipt atomically before the provider
//      call. A second token for the same operation — a retry — gets the
//      recorded outcome, or "uncertain" if the first attempt never finished;
//      it never executes again. Reusing an operation id with a different
//      principal, connection, function or args is refused. Only a definite
//      provider rejection records failed/partial; any other provider error
//      records uncertain, since the write may have been applied.
//   5a. A write's records are written under references derived from its
//      operation id (B1, registry v8; operations.js providerReferences), so a
//      save only ever creates records. The mapping is applied once, before the claim; the evidence, the
//      provider requests and the returned references all use it.
//   6. Each completed provider step is persisted before the next provider
//      request starts (spec WRITE-01). If it cannot be, the operation stops
//      there and records uncertain (best effort); a retry finds the claim and
//      never re-executes. A replay with no final outcome reports uncertain
//      with the steps that were persisted.
//   7. Immediately before each effect (each provider request, each local
//      signature, each receipt replay) Broker asks Policy's
//      authorize-execution whether that one step is still authorized (spec
//      EXEC-02, API-02; authorizer.js). The step and its purpose come from
//      the registered step table, in order; a decision is never cached or
//      reused. Denied or unavailable, the effect doesn't happen: a refusal
//      before the receipt claim; after it, `failed` with no step taken or
//      `partial` after one, with the reason recorded. A token that can't
//      outlast the deadline is refused on arrival (`token-expiring`), before
//      it is spent, so the caller can retry with a fresh one.
//   7a. A Questions preview is signed with the preview consumer
//      (previewConnections), never the token's connection: its signature
//      doesn't cover the request (AT-10 A3, registry v8). An Items preview, a
//      write and a reconciliation use the token's connection.
//   7b. A service operation (registry `credential: "service"`; C5's
//      `gcs.put-thumbnail`) acts as Broker's own runtime identity, never a
//      connection's. Its token selects an item scope (`scp`, contract v3) and
//      no connection, and its payload names that same item; a connection
//      operation's token selects no item. Either mismatch is refused
//      `credential-scope-mismatch` before the receipt claim (C5 plan
//      decision 5). A v3 write's receipt binding records the selected scope in
//      place of the connection; a v2 binding is unchanged.
//   7c. An operation that publishes staged bytes (`loadStaged`) reads and
//      checks them before its receipt claim: missing or not matching the
//      bound digest, with no claim, is refused `staging-unavailable` (409).
//      That refusal is definite, and from registry v10 it is recorded as the
//      operation's outcome (C5d, docs/c5d-refusal-and-hold-plan.md decisions
//      1–4): after Policy authorizes the `refusal` step (purpose `record`),
//      the claim and a `failed` outcome with no step are created in one
//      transaction (claimRefused), or, for a reopened run (7e), the run and
//      its outcome are (refuseRun). So a retry replays `failed` and never
//      reads staging or publishes, even if the bytes come back. Denied,
//      unavailable or late, nothing is recorded, and the answer is the same
//      409. Staging that can't be read now is temporary: 503, nothing
//      written. Once a claim exists, staging is never read again: the
//      receipt answers (decision 9).
//   7d. A conditional step (registry `conditional`, `attempts`) may be
//      authorized again after a failed precondition, as attempt 2..n, each
//      with its own decision and audit record, and each recorded on the
//      receipt (`attempts/{k}`) before the next is authorized.
//   7e. An operation that reopens before dispatch (`reopensBeforeDispatch`,
//      C5's gcs.put-thumbnail): a run that stops before any request was
//      authorized for dispatch, for a temporary reason (authorization
//      unavailable, the deadline, maintenance, a provider read that failed),
//      wrote nothing. It is recorded aborted (receipts runs/aborted), no
//      outcome is written, and the caller is refused 503, as before a claim.
//      A later token for the same operation, with the same binding, starts
//      the next run (created once), re-reading staging; receipt reads and
//      reconciliation treat an aborted latest run as never claimed. Any run
//      that authorized a dispatch ends with an outcome, as always.
//   8. A `sign` under a system preview session (provenance `system`) first
//      claims one of the session's SYSTEM_SESSION_MAX_SIGNINGS slots
//      (session-slots.js); with all taken it is refused `session-exhausted`
//      (429) before any signing. The slot is claimed after the jti: each
//      token is claimed once, so it can take at most one slot and sign at
//      most once, and a token refused for want of a slot is spent, not
//      replayable (it could only be refused again: slots never free up while
//      the session can produce tokens). A slot taken by an execution that
//      then fails (authorization, signing) stays taken: the allowance counts
//      attempts, so it never allows more than N signatures. A system token
//      without a valid `sexp` is refused `bad-token` on arrival.
//
// Time limits (limits.js): each provider request has a timeout, and no request
// starts after the operation's deadline. A request that times out is
// uncertain; one never started because of the deadline is definite (failed,
// or partial after earlier steps). The deadline is measured from the request's
// arrival, so slow preparation (token checks, receipt claim) cannot push a
// provider request past it. A write registers in `activity` under its own
// attempt key right after admission, and leaves when that attempt finishes,
// so an operator can wait for active writes to drain.
//
// While protected execution is switched off, every execution is refused with
// `maintenance` (503) right after the token and caller check, except the
// configured canary's (its token's principal and connection), audited as such.
//
// Every decision is audited (pseudonymous ids; no tokens, secrets or bodies).

import { randomUUID } from "node:crypto";
import { isOperationAllowed, isStepRegistered, viewSafeFunctionsForLang, REGISTRY_VERSION, REGISTRY_WINDOW, isAcceptedRegistryVersion, OPERATIONS, credentialOf } from "@graffiticode/common/protected-registry";
import { verifyToken, provenanceRefusal, opidParts, MAINTENANCE, admission, claimedInstallation } from "@graffiticode/policy";
import { GRAFFITICODE } from "@graffiticode/common/installations";
import { SUPPORTED_CONTRACT_VERSIONS, CONTRACT_VERSION_SCOPED } from "@graffiticode/common/contract";
import { argsDigest } from "./canonical.js";
import { DeadlineExceeded, PayloadRejected, ProviderRejected } from "./operations.js";
import { DEFAULT_LIMITS, headroomMs, maxExecutionMs } from "./limits.js";
import { AuthorizationDenied, AuthorizationUnavailable } from "./authorizer.js";
import { classify } from "@graffiticode/common/failures";
import { createMemorySessionSlotStore, RunFenced, STAGING_REFUSAL, stagingRefusalOutcome, type SessionSlotStore } from "./stores.js";
import { DEFAULT_SYSTEM_SESSION_MAX_SIGNINGS, slotExpiresAt, systemSessionClaimsValid } from "./session-slots.js";

// Only defined fields: Firestore refuses undefined values in a receipt.
const defined = fields => Object.fromEntries(Object.entries(fields).filter(([, v]) => v !== undefined));

// What Broker records of a reason: a known one as it is, an unknown one (a
// Policy reason Broker's vocabulary doesn't list, relayed in
// `authorization-denied:<reason>`) as `unclassified-reason`, never the value.
const recordedReason = reason => (classify(reason).classified ? reason : "unclassified-reason");

// Broker asked for a step its own operation definition doesn't register, or
// out of order: a bug here, never a request field. No effect follows.
class StepNotRegistered extends Error {}

// Why an authorization didn't lead to the effect, for refusals and outcomes.
const authorizationReason = e => {
  if (e instanceof AuthorizationDenied) return `authorization-denied:${e.reason}`;
  if (e instanceof AuthorizationUnavailable) return "authorization-unavailable";
  if (e instanceof DeadlineExceeded) return "deadline-exceeded";
  if (e instanceof StepNotRegistered) return "step-not-registered";
  return null;
};

// A provider step completed but could not be persisted; the operation must
// not take its next step.
class StepNotPersisted extends Error {
  declare step: string;
  constructor(step: string, cause: any) {
    super(`step ${step} completed but could not be recorded: ${String(cause?.message || cause)}`);
    this.step = step;
  }
}

// An attempt of a conditional step couldn't be recorded: no next attempt may
// be authorized. A failed precondition wrote nothing; any other attempt may
// have, so the operation is uncertain.
class AttemptNotPersisted extends Error {
  declare step: string;
  declare wrote: boolean;
  constructor(step: string, observed: string, cause: any) {
    super(`attempt of ${step} (${observed}) could not be recorded: ${String(cause?.message || cause)}`);
    this.step = step;
    this.wrote = observed !== "precondition-failed";
  }
}

// 7e: a reason a run stopped before any dispatch that a later run may not
// meet: the caller may try again. Null for anything definite.
const temporaryBeforeDispatch = e => {
  if (e instanceof AuthorizationUnavailable) return "authorization-unavailable";
  if (e instanceof DeadlineExceeded) return "deadline-exceeded";
  if (e instanceof AuthorizationDenied && e.reason === MAINTENANCE) return `authorization-denied:${MAINTENANCE}`;
  if (e instanceof ProviderRejected && (e as any).reason === "unavailable") return "unavailable";
  return null;
};

// The registry's word on an operation's credential: a definition here can't
// change it.
const registeredCredential = op => (Object.prototype.hasOwnProperty.call(OPERATIONS, op) ? credentialOf(OPERATIONS[op]) : null);

export class BrokerRefused extends Error {
  declare reason: string;
  declare status: number;
  declare detail: unknown;
  constructor(reason: string, status = 403, detail?: unknown) {
    super(`broker refused: ${reason}`);
    this.reason = reason;
    this.status = status;
    this.detail = detail;
  }
}

// A receipt is bound to everything that authorized its write. A replay must
// match all of it; one recorded under another registry version is refused
// rather than reinterpreted.
// A v3 binding carries `scope` ({ kind, id }) in place of `connectionId`.
// I2b: another installation's binding carries `installation` (the token's
// verified `ins`); Graffiticode's has none, exactly as before.
const BINDING_FIELDS = ["principal", "ownerUid", "connectionId", "installation", "lang", "fn", "op", "registryVersion", "argsDigest"];
const scopeKeyOf = scope => (scope ? `${scope.kind}:${scope.id}` : null);
const sameBinding = (a, b) => BINDING_FIELDS.every(f => a[f] === b[f]) && scopeKeyOf(a.scope) === scopeKeyOf(b.scope);

// The scope a v3 token selects (decision 6): its item, or its connection.
// Null for v1/v2, whose bindings keep `connectionId`.
const selectedScope = claims => {
  if (claims.cv !== CONTRACT_VERSION_SCOPED) return null;
  return claims.scp ? { kind: "item", id: claims.scp.id } : { kind: "connection", id: claims.conn };
};

// The contract a token's claims meet (W4; spec RELEASE-01, TOKEN-01): a
// version Broker doesn't support, or below its minimum, is refused; from
// minimum 2, a user-provenance token must be bound to an admitted plan and
// stage (`pld`, `stg`), except view-safe functions in a stored-artifact read;
// and a bound token's stage must be its operation's.
// Policy decides the plan itself at each authorization; these are the checks
// Broker can make on the token alone, before anything is spent.
// Broker accepts contract v3 tokens (C5 plan decision 6) before anything
// issues them; compilers advertise it only from their own support (decision
// 10), so SUPPORTED_CONTRACT_VERSIONS doesn't list it. A v3 token always rests
// on an admitted plan.
const BROKER_CONTRACT_VERSIONS: readonly number[] = [...SUPPORTED_CONTRACT_VERSIONS, CONTRACT_VERSION_SCOPED];
export const contractRefusal = (claims, minContractVersion = 1) => {
  const cv = claims.cv ?? 1;
  if (!BROKER_CONTRACT_VERSIONS.includes(cv) || cv < minContractVersion) return "contract-version-unsupported";
  if (cv === CONTRACT_VERSION_SCOPED && claims.pld === undefined) return "plan-required";
  if (claims.pld !== undefined || claims.stg !== undefined) {
    if (!claims.pld || !claims.stg || claims.stg !== opidParts(claims.opid).stage) return "plan-binding-mismatch";
  } else if (minContractVersion >= 2 && claims.prv === "user") {
    if (opidParts(claims.opid).stage === "read" && viewSafeFunctionsForLang(claims.lang).includes(claims.fn)) return null;
    return "plan-required";
  }
  return null;
};

export const createBroker = ({
  jwks, operations, secrets, once, receipts, activity, protectedSwitch, authorize, limits = DEFAULT_LIMITS, now = Date.now, audit, minContractVersion = 1,
  // A system preview session's signature allowance (session-slots.js).
  // main.js passes the Firestore store; the in-memory default still enforces
  // the allowance, per instance, for embedders and tests that don't.
  slots = createMemorySessionSlotStore() as SessionSlotStore, systemSessionMaxSignings = DEFAULT_SYSTEM_SESSION_MAX_SIGNINGS,
  // backend -> the connection id of its preview consumer (AT-10 A3,
  // registry v8; BROKER_PREVIEW_CONNECTIONS). An operation that `signsWith`
  // "preview-consumer" signs only with it; with none for its backend, it's
  // refused.
  previewConnections = {} as Record<string, string>,
  // The registry this instance runs under, and the earlier versions it still
  // accepts during a bump's rollout (P1b). Injectable for tests.
  registryVersion = REGISTRY_VERSION, registryWindow = REGISTRY_WINDOW as readonly number[],
  // C6's activation drive only (docs/c6-l0176-commands-plan.md §6): with
  // `drop-outcome`, a write that succeeded for one of `principals` records no
  // outcome and fails as if its response were lost, leaving an uncertain
  // receipt reconciliation can resolve. main.js refuses to start the
  // production service with it (parseFaults).
  // B6's drive (docs/b6-command-repair-plan.md slice 5): with `fail-write`, a
  // claimed write for one of `principals` fails before any provider request,
  // recorded `failed` as a provider rejection, so nothing is written.
  faults = null as null | { dropOutcome: boolean, failWrite?: boolean, principals: Set<string> },
}) => {
  // No default: a broker built without the switch would run ungated.
  if (!protectedSwitch || typeof protectedSwitch.state !== "function") throw new Error("createBroker needs a protectedSwitch");
  // Nor without Policy's live authorization (authorizer.js): it would act on
  // a token's authority however much had been revoked since it was minted.
  if (typeof authorize !== "function") throw new Error("createBroker needs an authorize function");
  // Every limit, as parseLimits produces them: a missing one would turn into
  // a zero wait (setTimeout reads NaN as 0) and race every authorization.
  for (const name of ["providerCallMs", "executionMs", "authorizeMs"]) {
    if (!(Number.isInteger(limits?.[name]) && limits[name] > 0)) throw new Error(`createBroker needs limits.${name} (see limits.js)`);
  }
  // Nor without activity tracking, which draining relies on.
  if (!activity || typeof activity.begin !== "function") throw new Error("createBroker needs an activity store");
  if (!slots || typeof slots.claim !== "function") throw new Error("createBroker needs a session slot store");
  if (!(Number.isInteger(systemSessionMaxSignings) && systemSessionMaxSignings > 0)) throw new Error("createBroker needs a positive integer systemSessionMaxSignings");
  // B1 (registry v8): a write only creates records, under references its own
  // operation id derives; a write operation without the mapping isn't built.
  for (const [name, definition] of Object.entries(operations ?? {}) as [string, any][]) {
    // A service operation writes no provider records, so has no references.
    if (definition?.kind === "write" && definition.credential !== "service" && typeof definition.references !== "function") throw new Error(`createBroker: write operation ${name} needs a references mapping`);
    // The definition and the registry agree on the credential (C5 decision 5).
    if (definition && registeredCredential(name) !== null && (definition.credential === "service" ? "service" : "connection") !== registeredCredential(name)) {
      throw new Error(`createBroker: operation ${name} disagrees with the registry about its credential`);
    }
    // Which credential a signature uses is the operation's to say, never a
    // default: a Questions preview signed with an owner's consumer would hand
    // out a general session on it.
    if (definition?.kind === "sign" && !["connection", "preview-consumer"].includes(definition.signsWith)) throw new Error(`createBroker: sign operation ${name} needs signsWith`);
  }
  if (!previewConnections || typeof previewConnections !== "object" || Object.values(previewConnections).some(id => typeof id !== "string" || !id)) {
    throw new Error("createBroker: previewConnections maps a backend to a connection id");
  }
  if (faults !== null && !(faults.principals instanceof Set && faults.principals.size > 0)) {
    throw new Error("createBroker: faults apply only to named principals");
  }
  // Wait for one decision, at most `waitMs`. The timer aborts pending work;
  // it doesn't decide lateness, since a busy event loop can run it after a
  // decision that already took too long. The cutoff does: a decision that
  // resolves after it is discarded.
  const decide = async (ask, waitMs) => {
    const cutoff = now() + waitMs;
    const controller = new AbortController();
    let timer;
    const late = new Promise((_resolve, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(new AuthorizationUnavailable(`no authorization within ${waitMs} ms`));
      }, waitMs);
    });
    let decision;
    try {
      decision = await Promise.race([authorize({ ...ask, signal: controller.signal }), late]);
    } finally {
      clearTimeout(timer);
    }
    if (now() > cutoff) throw new AuthorizationUnavailable(`authorization arrived after ${waitMs} ms`);
    return decision;
  };

  const execute = async ({ caller, token, op, payload }) => {
    // The execution's one clock, started when the request arrives, before any
    // asynchronous work, so the deadline and the activity entry's expiry share
    // an origin. No effect starts later than the deadline, however slow the
    // preparation or the authorizations were.
    const startedAt = now();
    const deadline = startedAt + limits.executionMs;
    let claims;
    // A replay token (P1b) returns a write's recorded outcome and nothing else.
    let replayOnly = false;
    try {
      ({ claims } = await verifyToken(jwks, "execution", token));
    } catch {
      try {
        ({ claims } = await verifyToken(jwks, "replay", token));
        replayOnly = true;
      } catch {
        await audit({ event: "execute", op, outcome: "denied", reason: "bad-token" });
        throw new BrokerRefused("bad-token", 401);
      }
    }
    // Correlation from the verified token (spec AUDIT-01): the operation, its
    // invocation and stage, and who is executing it.
    const record = {
      event: "execute",
      uid: claims.sub,
      ownerUid: claims.own,
      connectionId: claims.conn,
      lang: claims.lang,
      fn: claims.fn,
      op,
      registryVersion: claims.rv,
      jti: claims.jti,
      opid: claims.opid,
      provenance: claims.prv,
      callerRole: caller?.role,
      planDigest: claims.pld,
      ...(claims.scp ? { itemId: claims.scp.id } : {}),
      ...opidParts(claims.opid),
    };
    const refuse = async (reason: string, status?: number, detail?: unknown) => {
      await audit({ ...record, outcome: "denied", reason: recordedReason(reason) });
      throw new BrokerRefused(reason, status, detail);
    };

    // Only the compiler of the token's language may spend it.
    if (caller?.role !== "compiler" || caller.lang !== claims.lang) return refuse("caller-language-mismatch");
    // The authority it rests on (Policy's provenance.js), checked here too.
    const badProvenance = provenanceRefusal(claims);
    if (badProvenance) return refuse(badProvenance);
    // A system-session token carries its session's expiry (`sexp`), which its
    // signature slots are retained by; one without isn't valid.
    if (!systemSessionClaimsValid(claims)) return refuse("bad-token", 401);
    // The contract it was issued under, before anything is spent.
    const badContract = contractRefusal(claims, minContractVersion);
    if (badContract) return refuse(badContract, 409);
    // Protected execution switched off (@graffiticode/policy maintenance.js):
    // refused before anything stateful, so the token is not spent and a retry
    // within its lifetime can still run once execution is back on.
    // While paused, the canary still runs: matched on the verified token's
    // principal and connection, never on request fields.
    const admitted = admission(await protectedSwitch.state(), { uid: claims.sub, connectionId: claims.conn });
    if (!admitted) return refuse(MAINTENANCE, 503);
    if (admitted === "canary") await audit({ ...record, outcome: "allowed", reason: "canary-during-maintenance" });
    // The token is presented at every authorization up to the deadline, so it
    // must outlast it (limits.js headroomMs). Refused before it is spent or
    // any receipt is claimed: the caller retries with a fresh token for the
    // same operation.
    if (claims.exp * 1000 - now() < headroomMs(limits)) return refuse("token-expiring", 409);

    // Policy's decision for one step, immediately before its effect. The
    // wait never passes the deadline; after the decision, the deadline and
    // the token's expiry are checked again, so a late or stale decision
    // can't authorize anything. Dispatch steps go in registered order.
    // Immediately before an effect: the deadline, and the token itself.
    const inTime = what => {
      if (now() >= deadline) throw new DeadlineExceeded(`operation deadline of ${limits.executionMs} ms passed before ${what}`);
      if (now() >= claims.exp * 1000) throw new AuthorizationDenied("token-expired");
    };
    let lastDispatch = null;
    // `attempt` only for a conditional step (7d): attempt k > 1 follows the
    // step itself. Every other step's request is exactly as before.
    const authorizeStep = async (step, purpose, attempt = undefined) => {
      const after = purpose === "dispatch" ? lastDispatch : null;
      if (!isStepRegistered({ op, step, purpose, after, ...(attempt !== undefined ? { attempt } : {}) })) throw new StepNotRegistered(`${op} has no ${purpose} step ${step} after ${after}`);
      const waitMs = Math.min(limits.authorizeMs, deadline - now());
      if (waitMs <= 0) throw new DeadlineExceeded(`operation deadline of ${limits.executionMs} ms passed before authorizing ${step}`);
      const { decisionId } = await decide({ executionToken: token, op, argsDigest: claims.argd, step, purpose, after, ...(attempt !== undefined ? { attempt } : {}) }, waitMs);
      // Policy's decision, audited before the final checks: nothing awaited
      // may come between them and the effect. A step stopped by those checks
      // is reported in the operation's own outcome.
      await audit({ ...record, event: "execute-step", jti: claims.jti, opid: claims.opid, step, purpose, decisionId, ...(attempt !== undefined ? { attempt } : {}), outcome: "allowed" });
      inTime(step);
      if (purpose === "dispatch") lastDispatch = step;
      return decisionId;
    };
    // Called by the operation just before each provider request: authorizes
    // it, then returns its timeout.
    // The step being authorized or sent: an operation that stops names it as
    // its `failedStep`.
    let stepInProgress = null;
    // Requests authorized for dispatch so far (7e): with none, nothing was
    // sent.
    let authorizedDispatches = 0;
    const providerCall = async step => {
      stepInProgress = step;
      await authorizeStep(step, "dispatch");
      authorizedDispatches += 1;
      // Never a zero or negative timeout: a request with no time left is not
      // sent, which is definite (failed, or partial after earlier steps).
      const remaining = deadline - now();
      if (remaining <= 0) throw new DeadlineExceeded(`operation deadline of ${limits.executionMs} ms passed before ${step} was sent`);
      return Math.min(limits.providerCallMs, remaining);
    };
    // A conditional step's attempt (7d): authorized like any provider request,
    // with its decision returned so the attempt's record names it.
    const attemptCall = async (step, attempt) => {
      stepInProgress = step;
      const decisionId = await authorizeStep(step, "dispatch", attempt);
      authorizedDispatches += 1;
      const remaining = deadline - now();
      if (remaining <= 0) throw new DeadlineExceeded(`operation deadline of ${limits.executionMs} ms passed before ${step} was sent`);
      return { timeoutMs: Math.min(limits.providerCallMs, remaining), decisionId };
    };
    // Time left for a read before the claim (staging), never past the deadline.
    const readTimeout = () => Math.min(limits.providerCallMs, deadline - now());
    // Time left for an operation's own preparation before an authorization
    // (a read, never an effect); none left is definite.
    const timeLeft = () => {
      const ms = readTimeout();
      if (ms <= 0) throw new DeadlineExceeded(`operation deadline of ${limits.executionMs} ms passed while preparing ${stepInProgress ?? "the operation"}`);
      return ms;
    };

    // A write registers as active right after admission, before anything else
    // asynchronous, and under its own attempt key: a second request for the
    // same operation (a retry that replays the receipt) has its own entry and
    // never removes this one. The entry expires when this attempt's last
    // possible provider request has ended (startedAt + maxExecutionMs). A
    // failure to register propagates before any claim or provider request.
    const operation = Object.prototype.hasOwnProperty.call(operations, op) ? operations[op] : null;
    if (operation?.kind !== "write") {
      return executeAdmitted({ claims, replayOnly, op, operation, payload, record, refuse, providerCall, attemptCall, readTimeout, timeLeft, authorizeStep, inTime, failedStep: () => stepInProgress, dispatched: () => authorizedDispatches });
    }
    const attempt = `${claims.opid}#${randomUUID()}`;
    await activity.begin(attempt, startedAt + maxExecutionMs(limits));
    try {
      // The drain barrier: having registered, read the switch again, past its
      // cache. `drain` reads the flag as off and only then counts active
      // writes. If this registration landed before that count, the count sees
      // it and drain waits. If it landed after, this read comes later still
      // than the flip, sees off, and refuses before any provider request. So
      // an empty count means no write can still dispatch, however slow
      // registration was. (The canary is still admitted; do not run it while
      // draining.)
      if (!admission(await protectedSwitch.state({ fresh: true }), { uid: claims.sub, connectionId: claims.conn })) {
        return await refuse(MAINTENANCE, 503);
      }
      return await executeAdmitted({ claims, replayOnly, op, operation, payload, record, refuse, providerCall, attemptCall, readTimeout, timeLeft, authorizeStep, inTime, failedStep: () => stepInProgress, dispatched: () => authorizedDispatches });
    } finally {
      // Best effort: an entry left behind expires on its own.
      await activity.end(attempt).catch(() => {});
    }
  };

  const executeAdmitted = async ({ claims, replayOnly = false, op, operation, payload, record, refuse, providerCall, attemptCall, readTimeout, timeLeft, authorizeStep, inTime, failedStep, dispatched }) => {
    // A token is interpreted only under its own registry version or one the
    // window says keeps its meaning (P1b). The receipt binding below carries
    // the token's version, so a write under one version never matches a
    // receipt recorded under another. A replay token is exempt: it can only
    // return a receipt already recorded under its own version, and is never
    // interpreted to act.
    if (replayOnly) {
      if (operation?.kind !== "write") return refuse("replay-only");
    } else if (!isAcceptedRegistryVersion(claims.rv, { current: registryVersion, window: registryWindow })) {
      return refuse("registry-version-mismatch");
    }
    if (!operation || claims.op !== op) return refuse("operation-mismatch");
    // The credential the registry gives the operation decides the scope its
    // token must select (7b), before anything is spent.
    const service = registeredCredential(op) === "service";
    if (service ? !(claims.scp?.kind === "item" && claims.conn === undefined) : claims.scp !== undefined) return refuse("credential-scope-mismatch");
    // A service operation's backend is its own; a connection's comes from it.
    const backend = service ? OPERATIONS[op].backend : claims.backend;
    if (!isOperationAllowed({ lang: claims.lang, fn: claims.fn, op, backend })) {
      return refuse("operation-not-allowed");
    }
    try {
      operation.validate(payload);
    } catch (e) {
      if (e instanceof PayloadRejected) return refuse("payload-rejected", 400, e.message);
      throw e;
    }
    // The payload acts on the token's item and no other.
    if (service && payload.item !== claims.scp.id) return refuse("credential-scope-mismatch");
    // Staged bytes are keyed by the command (7c).
    if (operation.loadStaged && typeof claims.cmd !== "string") return refuse("command-claims-required");
    const digest = argsDigest(payload);
    if (digest !== claims.argd) return refuse("args-mismatch");
    if (!(await once.claim(claims.jti, claims.exp))) return refuse("token-replayed", 409);

    // A replay token needs no credential: it never reaches the provider.
    if (replayOnly) {
      return replayRecorded({ claims, op, digest, record, refuse, authorizeStep, inTime });
    }

    let credential;
    if (service) {
      // Broker's own runtime identity: the operation's storage client holds
      // it. No connection secret is read.
      credential = null;
    } else if (operation.signsWith === "preview-consumer") {
      // Signed with the preview consumer, whatever connection the
      // token names (AT-10 A3, registry v8). It adds no authority: a system
      // session signs the same preview with no connection at all. The token's
      // connection still authorized it (Policy's grant, the live check).
      const previewConnection = Object.prototype.hasOwnProperty.call(previewConnections, claims.backend) ? previewConnections[claims.backend] : null;
      if (!previewConnection) return refuse("preview-consumer-unconfigured", 503);
      credential = await secrets.get(previewConnection);
      if (!credential) return refuse("no-credential");
      if (credential.backend !== claims.backend) return refuse("credential-binding-mismatch");
    } else {
      credential = await secrets.get(claims.conn);
      if (!credential) return refuse("no-credential");
      // A connection id alone is not enough: the credential must belong to the
      // owner and backend the token was minted for.
      if (credential.ownerUid !== claims.own || credential.backend !== claims.backend) {
        return refuse("credential-binding-mismatch");
      }
    }

    if (operation.kind !== "write") {
      // A system session's signature allowance: one slot per signing, claimed
      // before its authorization and any signing, after the jti (see 8 above).
      if (claims.prv === "system") {
        const slot = await slots.claim(claims.sid, systemSessionMaxSignings, { expiresAt: slotExpiresAt(claims.sexp), jti: claims.jti, opid: claims.opid });
        if (slot === null) return refuse("session-exhausted", 429);
      }
      // A local signature is an effect: authorized immediately before it.
      try {
        await authorizeStep("sign", "sign");
      } catch (e) {
        const reason = authorizationReason(e);
        if (!reason) throw e;
        return refuse(reason, e instanceof AuthorizationDenied ? 403 : 503);
      }
      const result = await operation.run(payload, credential, { onStep: async () => {}, providerCall });
      await audit({ ...record, outcome: "allowed" });
      return { status: "succeeded", result };
    }

    const binding = writeBinding(claims, op, digest);
    return executeWrite({ claims, binding, operation, payload, credential, record, refuse, providerCall, attemptCall, readTimeout, timeLeft, authorizeStep, inTime, failedStep, dispatched });
  };

  // A write's binding, from its verified token and the payload's digest. A v3
  // token's names the scope it selected; a v1/v2 token's, its connection.
  const writeBinding = (claims, op, digest) => {
    const scope = selectedScope(claims);
    const installation = claimedInstallation(claims);
    return defined({
      principal: claims.sub,
      ownerUid: claims.own,
      ...(scope ? { scope } : { connectionId: claims.conn }),
      ...(installation === GRAFFITICODE ? {} : { installation }),
      lang: claims.lang,
      fn: claims.fn,
      op,
      registryVersion: claims.rv,
      argsDigest: digest,
    });
  };

  // Returns the recorded outcome of a claimed write: a retry's answer. The
  // claim must have been made for the same binding, under the same registry
  // version. Returning it is an effect too: read first, authorized last, so
  // nothing awaited comes between the decision and returning it. A refusal
  // leaves the receipt as it is.
  const replayClaim = async ({ claims, binding, recorded, record, refuse, authorizeStep, inTime }) => {
    if (recorded.registryVersion !== binding.registryVersion) return refuse("receipt-registry-version-mismatch", 409);
    if (!sameBinding(recorded, binding)) return refuse("operation-id-reused", 409);
    const outcome = await receipts.getOutcome(claims.opid);
    const persistedSteps = outcome ? null : await receipts.getSteps(claims.opid);
    try {
      await authorizeStep("receipt", "replay");
      await audit({ ...record, outcome: "replayed", reason: outcome ? outcome.status : "uncertain" });
      inTime("replaying the receipt");
    } catch (e) {
      const reason = authorizationReason(e);
      if (!reason) throw e;
      return refuse(reason, e instanceof AuthorizationDenied ? 403 : 503);
    }
    return outcome
      ? { status: outcome.status, result: outcome.result, steps: outcome.steps, ...defined({ reason: outcome.reason, failedStep: outcome.failedStep, category: outcome.category }), replayed: true }
      : { status: "uncertain", steps: persistedSteps, replayed: true };
  };

  // A replay token (P1b): the recorded outcome of a write already claimed, or
  // a refusal. It never claims, so it can never start a write, and it never
  // reaches the provider.
  const replayRecorded = async ({ claims, op, digest, record, refuse, authorizeStep, inTime }) => {
    const claim = await receipts.getClaim(claims.opid);
    if (!claim) return refuse("replay-not-found", 404);
    // An aborted latest run (7e) recorded nothing to replay.
    if (receipts.getRunState && !(await receipts.getOutcome(claims.opid)) && (await receipts.getRunState(claims.opid)).aborted) return refuse("replay-not-found", 404);
    return replayClaim({ claims, binding: writeBinding(claims, op, digest), recorded: claim.binding, record, refuse, authorizeStep, inTime });
  };

  // 7c, C5d: a definite staging refusal recorded as the operation's outcome,
  // in one store transaction, once Policy authorizes recording it. `run` is
  // the reopened run (7e), or null with no claim. Always answers 409
  // `staging-unavailable`, unless a concurrent request's claim or run won,
  // whose receipt then answers.
  const refuseStaging = async ({ claims, binding, run, record, refuse, authorizeStep, inTime }) => {
    try {
      await authorizeStep("refusal", "record");
    } catch (e) {
      // Denied (a fenced or stale owner), unavailable or late: nothing is
      // recorded, and the answer is as before. A later owner retries.
      if (!authorizationReason(e)) throw e;
      return refuse("staging-unavailable", 409);
    }
    const outcome = stagingRefusalOutcome();
    if (run === null) {
      const refused = await receipts.claimRefused(claims.opid, binding, { ...(claims.pld ? { pld: claims.pld } : {}), evidence: { refused: STAGING_REFUSAL } }, outcome);
      if (!refused.created) return replayClaim({ claims, binding, recorded: refused.claim.binding, record, refuse, authorizeStep, inTime });
    } else if (!(await receipts.refuseRun(claims.opid, run, outcome))) {
      // Another request started or refused this run first.
      const current = await receipts.getClaim(claims.opid);
      return replayClaim({ claims, binding, recorded: current.binding, record, refuse, authorizeStep, inTime });
    }
    await audit({ ...record, outcome: "failed", steps: [], reason: STAGING_REFUSAL, category: outcome.category });
    throw new BrokerRefused("staging-unavailable", 409);
  };

  const executeWrite = async ({ claims, binding, operation, payload, credential, record, refuse, providerCall, attemptCall, readTimeout, timeLeft, authorizeStep, inTime, failedStep, dispatched }) => {
    // A failure here (before any provider request) propagates: no claim, no
    // effects.
    // The receipt names its plan (W4), so retiring a revision can report the
    // plans whose writes still need it.
    // The claim also records the write's evidence (WRITE-02, W5 stage 3): its
    // records, their references and digests, and where Broker puts its mark.
    // B1: the records as they will be written, mapped once from the payload
    // and the operation id, before the claim. The evidence, the provider
    // requests and the returned references all come from this one value; the
    // binding keeps the args digest of the payload as sent, so a retry binds,
    // and maps, exactly as before.
    // 7c: staged bytes are read only while no claim exists. With a claim,
    // the receipt answers and staging is never read again.
    // The installation is the token's verified claim (I2b), never the payload's.
    const context = { commandId: claims.cmd, operationId: claims.opid, installation: claimedInstallation(claims) };
    // 7e: the run this execution would start after an aborted one, or null.
    const reopens = operation.reopensBeforeDispatch === true;
    const reopenable = async claim => {
      if (!reopens || claim.binding?.registryVersion !== binding.registryVersion || !sameBinding(claim.binding, binding)) return null;
      if (await receipts.getOutcome(claims.opid)) return null;
      const state = await receipts.getRunState(claims.opid);
      return state.aborted ? state.run + 1 : null;
    };
    let run = 0;
    let reopening = null;
    let staged;
    if (operation.loadStaged) {
      const existing = await receipts.getClaim(claims.opid);
      if (existing) {
        reopening = await reopenable(existing);
        if (reopening === null) return replayClaim({ claims, binding, recorded: existing.binding, record, refuse, authorizeStep, inTime });
      }
      const timeoutMs = readTimeout();
      if (timeoutMs <= 0) return refuse("deadline-exceeded", 503);
      let unreadable = false;
      try {
        staged = await operation.loadStaged(payload, { ...context, timeoutMs });
      } catch {
        unreadable = true;
      }
      if (!staged) {
        // A concurrent request for the same operation may have claimed (and
        // even finished) it while this one read staging, which it may since
        // have lost. Its receipt answers; only with still no claim is the
        // refusal definite.
        const raced = await receipts.getClaim(claims.opid);
        // An aborted claim wrote nothing: its staging is still needed.
        const next = raced ? await reopenable(raced) : null;
        if (raced && next === null) return replayClaim({ claims, binding, recorded: raced.binding, record, refuse, authorizeStep, inTime });
        // Staging couldn't be read now: temporary, nothing written.
        if (unreadable) return refuse("unavailable", 503);
        // It isn't there or doesn't match: definite (7c). Recorded as the
        // operation's outcome, with no claim yet or on the reopened run.
        return refuseStaging({ claims, binding, run: next, record, refuse, authorizeStep, inTime });
      }
    }
    const written = operation.references ? operation.references(payload, claims.opid) : payload;
    let evidence;
    if (reopening !== null) {
      // The next run, once: a concurrent one that started it answers.
      const existing = await receipts.getClaim(claims.opid);
      if (!(await receipts.startRun(claims.opid, reopening))) return replayClaim({ claims, binding, recorded: existing.binding, record, refuse, authorizeStep, inTime });
      run = reopening;
      // The claim's own evidence, recorded with its binding.
      evidence = existing.evidence;
    } else {
      evidence = operation.evidence?.(written, context);
      const claimed = await receipts.claim(claims.opid, binding, { ...(claims.pld ? { pld: claims.pld } : {}), ...(evidence ? { evidence } : {}) });
      if (!claimed.created) {
        // A run that another request claimed and aborted can still reopen.
        if (operation.loadStaged || (await reopenable(claimed.claim)) === null) return replayClaim({ claims, binding, recorded: claimed.claim.binding, record, refuse, authorizeStep, inTime });
        const next = await reopenable(claimed.claim);
        if (!(await receipts.startRun(claims.opid, next))) return replayClaim({ claims, binding, recorded: claimed.claim.binding, record, refuse, authorizeStep, inTime });
        run = next;
        evidence = claimed.claim.evidence;
      }
    }

    // `steps` are the provider steps known to have completed; each is durable
    // before the operation may make its next provider request.
    const steps = [];
    // `detail` is what the step observed (a conditional step's `observed`).
    const onStep = async (step, detail = undefined) => {
      try {
        await receipts.putStep(claims.opid, steps.length, step, detail);
      } catch (e) {
        throw new StepNotPersisted(step, e);
      }
      steps.push(step);
    };
    // 7d: each attempt is durable before the next can be authorized.
    const onAttempt = async attempt => {
      try {
        await receipts.putStepAttempt(claims.opid, attempt.attempt, attempt);
      } catch (e) {
        throw new AttemptNotPersisted(attempt.step, attempt.observed, e);
      }
    };
    let status = "failed";
    let result;
    let error;
    let reason;
    let stopped;
    // 7e: why a run stopped before any dispatch, for a temporary reason.
    let abortReason = null;
    try {
      // B6's drive's injected fault: refused before any provider request.
      if (faults?.failWrite && faults.principals.has(claims.sub)) throw new ProviderRejected("fault injected: the write was refused before any provider request");
      result = await operation.run(written, credential, { onStep, providerCall, operationId: claims.opid, evidence, staged, attemptCall, onAttempt, timeLeft });
      status = "succeeded";
    } catch (e) {
      if (e instanceof StepNotPersisted) {
        // The provider completed a step whose record was lost: its effect is
        // real but not durable, so the operation is uncertain.
        status = "uncertain";
        steps.push(e.step);
        error = e.message;
        reason = "step-not-persisted";
        stopped = e.step;
      } else if (e instanceof AttemptNotPersisted) {
        // A failed precondition wrote nothing, so stopping there is definite;
        // any other attempt may have written.
        status = e.wrote ? "uncertain" : steps.length > 0 ? "partial" : "failed";
        if (e.wrote) steps.push(e.step);
        error = e.message;
        reason = "step-not-persisted";
        stopped = e.step;
      } else if (reopens && dispatched() === 0 && temporaryBeforeDispatch(e)) {
        abortReason = temporaryBeforeDispatch(e);
      } else if (e instanceof ProviderRejected || authorizationReason(e)) {
        // Definite: the provider refused, or the next request was never sent
        // (deadline, or no authorization for it), or the operation wrote
        // nothing for a reason of its own (gcs.js NotWritten).
        status = steps.length > 0 ? "partial" : "failed";
        error = String(e?.message || e);
        const own = typeof (e as any).reason === "string" ? (e as any).reason : null;
        reason = authorizationReason(e) ? recordedReason(authorizationReason(e)) : own ? recordedReason(own) : "provider-rejected";
        stopped = failedStep() ?? undefined;
      } else {
        // A dispatched step whose response never resolved: the provider may
        // have applied it, with no completed step known (steps may be []).
        status = "uncertain";
        error = String(e?.message || e);
        reason = "provider-response-lost";
        stopped = failedStep() ?? undefined;
      }
    }
    // 7e: nothing was sent, for a temporary reason. The run is aborted, no
    // outcome is written, and the caller retries with a fresh token. An
    // abort refused by the run's record (RunFenced) means this run is
    // already aborted or superseded: as good as confirmed. An abort whose
    // answer was lost may or may not have committed: the run then tries to
    // end as any other (failed), fenced to itself, which the record refuses
    // exactly when the abort did commit.
    if (abortReason !== null) {
      let aborted;
      try {
        await receipts.abortRun(claims.opid, run, { reason: abortReason });
        aborted = true;
      } catch (e) {
        aborted = e instanceof RunFenced ? true : null;
      }
      if (aborted) return refuse(abortReason, 503);
      status = "failed";
      reason = recordedReason(abortReason);
      error = `stopped before dispatch: ${abortReason}`;
    }
    // The C6 drive's injected fault: the write happened, its outcome isn't
    // recorded, and the caller hears nothing it can rely on.
    if (status === "succeeded" && faults?.dropOutcome && faults.principals.has(claims.sub)) {
      await audit({ ...record, outcome: "uncertain", steps, reason: "outcome-not-recorded" });
      throw new Error("fault injected: the write's outcome was dropped");
    }
    // Every non-success outcome has a reason, so its category (spec AUDIT-01).
    const category = reason ? classify(reason).category : undefined;
    const effects = defined({ reason, failedStep: stopped, category });
    // Best effort: without a final outcome, a replay still reports uncertain
    // with the persisted steps, and the claim prevents any re-execution.
    let recorded = true;
    try {
      // A run of an operation that reopens writes its outcome only while it
      // is the open run (7e); every other write is as before.
      if (reopens) await receipts.putOutcome(claims.opid, { status, steps, result: result ?? null, ...effects }, { run });
      else await receipts.putOutcome(claims.opid, { status, steps, result: result ?? null, ...effects });
    } catch (e) {
      // Fenced: this run was aborted (an abort whose answer was lost), so
      // it ended before any dispatch and wrote nothing.
      if (e instanceof RunFenced && abortReason !== null) return refuse(abortReason, 503);
      recorded = false;
    }
    // The known prior effects (steps) go with the outcome, so a later failure
    // still says what was done (spec AUDIT-01).
    await audit({ ...record, outcome: status === "succeeded" ? "allowed" : status, steps, ...effects, ...(recorded ? {} : { reason: "outcome-not-recorded" }) });
    if (!error) return { status, steps, result };
    return { status, steps, error, ...effects };
  };

  // For the operator and candidate checks: on or off, and why.
  const protectedExecution = async () => {
    const { enabled, source } = await protectedSwitch.state();
    return { enabled, source };
  };

  // Writes in progress across all instances (for draining), and the longest
  // any execution can take.
  const activeExecutions = async () => ({ count: await activity.count(now()), maxExecutionMs: maxExecutionMs(limits) });

  return { execute, protectedExecution, activeExecutions };
};
