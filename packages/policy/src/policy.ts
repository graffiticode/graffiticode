// The policy authority's decisions. A connection's owner may use every
// registered function against its backend, unless they have narrowed their own
// use to a list (connections.js ownerPermissions); another account may use the
// delegable functions a live grant from the owner names (grants.js). There are
// no execution modes and no intents: running the program is the action, and
// the grant is the authority.
//
//   invocation  once per logical invocation, by the gateway before dispatch
//             (see invocations.js): a durable id that retries share and an
//             intentional rerun does not, in a token the compiler forwards.
//   snapshot  once per compile: which protected functions this invocation may
//             use through the selected connection. Returns the allowed set
//             (for the compiler's admission pass) and a session token binding
//             it to the user, connection, language, invocation and
//             composition stage.
//   preview-session  once per compile with NO user connection: a session on
//             the Graffiticode-owned system connection for the language's
//             backend (POLICY_SYSTEM_CONNECTIONS), carrying only the
//             language's system-preview functions (implicit, view-safe
//             signing). No user and no invocation; it can sign a render and
//             never write or open the Author Site.
//   mint      once per broker operation: re-checks live state and the full
//             lang/fn/op/backend relationship against the registry, and
//             issues a short execution token scoped to that one request. The
//             operation id is invocation/stage/occurrence, so a retry of the
//             same invocation reaches the same write receipt. A mint under a
//             system preview session takes a token from this instance's
//             bucket (rate-limit.js; `rate-limited` when it is empty) and
//             carries the session's expiry as `sexp`, which Broker's
//             per-session signature slots are retained by.
//   admission (contract v2, capability plan W4) once per chain, by the
//             gateway, before any stage executes: every stage's preflight
//             manifest, pinned to approved compiler revisions, decided in one
//             consistent read. Denying any stage denies the chain. The plan
//             (by its digest) binds every later snapshot, mint and
//             authorization for the invocation. Stored-artifact reads may
//             sign through view-safe functions without executing a plan.
//             `planLookup` gives a retry the plan before it
//             resolves any compiler URL.
//
// Callers are authenticated before reaching here: `user` is the verified end
// user and `caller.lang` the language bound to the verified calling service.
// Every decision, allowed or denied, is audited.

import {
  REGISTRY_VERSION,
  REGISTRY_WINDOW,
  isAcceptedRegistryVersion,
  isOperationAllowed,
  protectedFunctionsForLang,
  systemPreviewFunctionsForLang,
  viewSafeFunctionsForLang,
  isStepRegistered,
  PROTECTED_FUNCTIONS,
  credentialOf
} from "@graffiticode/common/protected-registry";
import { CONTRACT_VERSION_SCOPED, canonicalScopes, scopeProblems, CONTRACT_VERSION, SUPPORTED_CONTRACT_VERSIONS, manifestProblems, pinnedStage, planDigest as digestOf, stageBinding, sameStage } from "@graffiticode/common/contract";
import { GATEWAY_REQUEST_ID } from "./audit.js";
import { SAVE_IDENTITY_RE, SaveHeadRefused, attemptKey, attemptOfKey, sameSave, unsettledReason } from "./save-heads.js";
import { itemAccess } from "./item-authority.js";
import { GRAFFITICODE, ITEM_ID_RE, belongsTo, installationOf, installationTag } from "@graffiticode/common/installations";
import { MAX_STAGED_BYTES, isPng, sha256Hex, stagedName } from "./staging.js";
import { createHash, randomUUID } from "node:crypto";
import { decodeJwt } from "jose";
import { decodeChainId } from "@graffiticode/common/chain";
import { issueToken, verifyToken, installationClaim, claimedInstallation } from "./tokens.js";
import { grantIdFor, isExpired } from "./grants.js";
import { InvocationConflict, AdmissionRefused, ProtocolMismatch } from "./invocations.js";
import { CommandRefused, COMMAND_ID_RE, DISPATCH_MODES, WORKER_RE, commandIdIn, commandSummary, ownerRefusal, pendingReasonOf, requestProblem } from "./commands.js";
import { deadlinePassed, deadlineProblem, isScopeProblem, narrowsScope, parseServiceScope } from "@graffiticode/common/service-scope";
import { RUNTIME_PREFIX, runtimeOccurrenceId, repairGate, canonicalStages, budgetExceeded } from "./command-records.js";
import { newPublicationId } from "./publications.js";
import { MAINTENANCE, admission } from "./maintenance.js";
import { SYSTEM_PREVIEW_SUBJECT, ANONYMOUS_SUBJECT, sessionProvenance, provenanceRefusal } from "./provenance.js";
import { DEFAULT_SYSTEM_SIGNING, createTokenBucket } from "./rate-limit.js";
import { createInstallations } from "./installations.js";
// Who may ask the save-head routes: the gateway, for all of them; auth, only
// for the two read-only execution reads (§4).
const SAVE_HEAD_ROLES = Object.freeze(["gateway"]);
const SAVE_HEAD_READ_ROLES = Object.freeze(["gateway", "auth"]);

// Decision 4: at most 12 captures of one item an hour under the public-capture
// exception, across every non-owner caller. Owners have no per-item limit.
export const PUBLIC_CAPTURE_LIMIT = Object.freeze({ perWindow: 12, windowMs: 60 * 60 * 1000 });

// At most this many occurrences in one repair's selection (B6): its claim is
// one transaction, within Firestore's write limit.
const MAX_REPAIR_SELECTION = 100;

export class PolicyDenied extends Error {
  declare reason: string;
  // Seconds after which a retry may succeed (`rate-limited` only).
  declare retryAfter?: number;
  // What the refusal is about (B6: the occurrence a repair can't claim, and
  // the repair holding it).
  declare detail?: Record<string, unknown>;
  constructor(reason: string, { retryAfter, detail }: { retryAfter?: number, detail?: Record<string, unknown> | null } = {}) {
    super(`policy denied: ${reason}`);
    this.reason = reason;
    if (retryAfter !== undefined) this.retryAfter = retryAfter;
    if (detail) this.detail = detail;
  }
}

// Policy can't decide now, and another attempt may succeed (C5: item
// authority unreachable, or a worker that can't own the command while one that
// can may): not a judgement on the request. Answered 503 with `retryable`, and
// never recorded as a command's admission refusal, so the command stays
// pending for recovery.
export class PolicyUnavailable extends PolicyDenied {}
// A save execution the asking principal's save doesn't hold (§4's unsettled
// read): answered 404, the same for one that exists under another user,
// connection, task, input digest or save identity as for one that doesn't.
export class PolicyNotFound extends PolicyDenied {}

// Protected execution is switched off (maintenance.js): not a judgement on the
// request, which may be retried once it is back on.
export class PolicyMaintenance extends PolicyDenied {
  constructor() {
    super(MAINTENANCE);
  }
}

const ID_RE = /^[A-Za-z0-9_:.-]{1,200}$/;
// An operation id is `<invocation>/<stage>/<occurrence>` (issueExecution).
export const opidParts = opid => {
  const parts = typeof opid === "string" ? opid.split("/") : [];
  return parts.length === 3 ? { invocationId: parts[0], stage: parts[1] } : {};
};
const DIGEST_RE = /^[a-f0-9]{64}$/;
const isId = v => typeof v === "string" && ID_RE.test(v);
const isTaskId = v => typeof v === "string" && v.length > 0 && v.length <= 4096;
const isLang = v => typeof v === "string" && /^\d{4}$/.test(v);
// Every view of one publication shares one invocation, keyed by this input.
const VIEW_INPUT = createHash("sha256").update("publication-view").digest("hex");
export { SYSTEM_PREVIEW_SUBJECT };

// After a command occurrence's last execution token expires, how long Broker
// may still be finishing a claim it made in time (B5 §7): only past this can
// an unclaimed occurrence be recorded as never written.
export const COMMAND_SETTLE_GRACE_MS = 120_000;
// Expansion bounds an intent may declare (B5 §4).
export const MAX_INTENT_OCCURRENCES = 10_000;

// An intent's scope (C5, docs/c5-l0013-commands-plan.md decision 1), read as
// { kind, id? }: a bare string is a connection's id, as before; an object is
// `{ kind: "connection", id }`, `{ kind: "item", id }` (static: the item is a
// literal in the model), or `{ kind: "item" }` (bound: the item arrives as
// data, and is authorized at the occurrence's reservation). Null when the
// intent names none; "bad" when it is malformed.
export type IntentScope = { kind: "connection" | "item", id?: string };
export const intentScope = (scope): IntentScope | null | "bad" => {
  if (scope === undefined) return null;
  if (typeof scope === "string") return { kind: "connection", id: scope };
  if (!scope || typeof scope !== "object" || Array.isArray(scope)) return "bad";
  if (scope.kind === "item" && scope.id === undefined && Object.keys(scope).length === 1) return { kind: "item" };
  if (scopeProblems(scope).length) return "bad";
  if (scope.kind === "item" && !ITEM_ID_RE.test(scope.id)) return "bad";
  return { kind: scope.kind, id: scope.id };
};
// The scope of an intent already admitted (so well formed), or null.
export const admittedScope = (intent): IntentScope | null => {
  const scope = intentScope(intent?.scope);
  return scope === "bad" ? null : scope;
};

// A stage model's declared effect intents (B5 §4), checked against the
// registry, the stage's admitted functions and the connection's backend.
// Returns { intents } or { refusal }.
// C5: a service-credential function's intent (L0013's `snap`) must carry an
// item scope, static or bound, and runs against its operation's own backend;
// a connection function's intent carries a connection scope or none, and
// needs a connection (`backend` null: `connection-required`). A connection
// intent's scope is stored as it was declared, so a v2 admission is
// unchanged.
export const modelIntents = ({ modelText, lang, requiredFunctions, backend }) => {
  let model;
  try {
    model = JSON.parse(modelText);
  } catch {
    return { refusal: "bad-request" };
  }
  const declared = model?.intents ?? [];
  if (!Array.isArray(declared)) return { refusal: "bad-request" };
  const ids = new Set();
  const intents = [];
  for (const i of declared) {
    if (!i || typeof i.id !== "string" || !/^[A-Za-z0-9_:.-]{1,128}$/.test(i.id) || ids.has(i.id)) return { refusal: "bad-request" };
    ids.add(i.id);
    const spec = protectedFunctionsForLang(lang)?.[i.fn];
    if (!spec || !requiredFunctions.includes(i.fn) || typeof i.op !== "string") return { refusal: "intent-not-registered" };
    const scope = intentScope(i.scope);
    if (scope === "bad") return { refusal: "bad-request" };
    if (credentialOf(spec) === "service") {
      if (scope?.kind !== "item" || !isOperationAllowed({ lang, fn: i.fn, op: i.op, backend: spec.backend })) return { refusal: "intent-not-registered" };
    } else {
      if (scope && scope.kind !== "connection") return { refusal: "intent-not-registered" };
      if (backend === null) return { refusal: "connection-required" };
      if (!isOperationAllowed({ lang, fn: i.fn, op: i.op, backend })) return { refusal: "intent-not-registered" };
    }
    const runtime = i.runtime === true;
    const occurrences = runtime ? [] : i.occurrences;
    if (!runtime && (!Array.isArray(occurrences) || !occurrences.length || !occurrences.every(o => typeof o === "string" && /^[A-Za-z0-9_:.-]{1,200}$/.test(o) && !o.startsWith(RUNTIME_PREFIX)))) {
      return { refusal: "bad-request" };
    }
    const max = runtime ? i.bounds?.maxOccurrences : occurrences.length;
    if (!Number.isInteger(max) || max < 1 || max > MAX_INTENT_OCCURRENCES) return { refusal: "bad-request" };
    intents.push({ id: i.id, fn: i.fn, op: i.op, runtime, ...(runtime ? {} : { occurrences: [...occurrences] }), bounds: { maxOccurrences: max }, ...(i.scope !== undefined ? { scope: typeof i.scope === "string" ? i.scope : scope } : {}) });
  }
  return { intents };
};

// How old an admission's consistent read may be when its plan is written.
export const ADMISSION_MAX_AGE_MS = 5000;

export const createPolicy = ({
  signer, jwks, connections, invocations, publications, grants = null, systemConnections = {}, protectedSwitch, audit,
  // Command records (B5), when configured: the store (allocation, leases),
  // the records (everything after), and Broker's receipt read for settlement.
  commands = null, commandRecords = null, brokerReceipts = null,
  // Reconciliation (WRITE-02, W5): Broker's admin call, when configured.
  brokerReconcile = null,
  // Contract v2 (W4): the approved-revisions reader and the lease fence, and
  // the lowest contract version accepted (1 until the cutover).
  approvals = null, fence = null, minContractVersion = 1, admissionMaxAgeMs = ADMISSION_MAX_AGE_MS, now = () => Date.now(),
  // The per-instance bucket on system preview mints (config.js
  // parseSystemSigningLimits), on the same clock.
  systemSigning = DEFAULT_SYSTEM_SIGNING,
  // The installation registry (I2.1): which installations may still act.
  // Without one, Graffiticode alone.
  installations = createInstallations(),
  // The registry this instance runs under, and the earlier versions it still
  // accepts during a bump's rollout (P1b). Injectable for tests.
  registryVersion = REGISTRY_VERSION, registryWindow = REGISTRY_WINDOW,
  // C5 (decision 3): the console's item authority (item-authority.js
  // buildItemAuthority). Without it, every item scope is refused
  // `item-authority-unavailable`.
  itemAuthority = null,
  // I2.2: another installation's item authority, from its registry entry:
  // installation -> lookup, or null when it has none. Graffiticode's is
  // `itemAuthority`, today's ITEM_AUTHORITY_URL.
  itemAuthorities = null,
  // C5 (decision 9): the command staging bucket (staging.js), and the
  // public-capture limit: `perWindow` captures of one item in `windowMs`
  // across every non-owner caller (decision 4: 12 an hour).
  staging = null, publicCaptureLimit = PUBLIC_CAPTURE_LIMIT,
  // D-3 (docs/service-scope-contract.md): whether service scopes are
  // accepted. Off (main reads SERVICE_SCOPES=on), every scope and deadline is
  // refused `service-scopes-disabled`, so no scoped record exists before
  // activation, whatever a caller sends.
  serviceScopes: serviceScopesEnabled = false,
  // M1/W6 (docs/m1-w6-service-worker-design.md §6): the save-head store
  // (save-heads.js), and whether its routes are accepted. Off (main reads
  // SAVE_HEADS=on), every save-head request is refused `save-heads-disabled`,
  // so no head exists before it's enabled.
  saveHeads: saveHeadStore = null, saveHeadsEnabled = false,
}) => {
  const acceptedRegistry = v => isAcceptedRegistryVersion(v, { current: registryVersion, window: registryWindow });
  // No default: a policy built without the switch would run ungated.
  if (!protectedSwitch || typeof protectedSwitch.state !== "function") throw new Error("createPolicy needs a protectedSwitch");
  const systemSignings = createTokenBucket({ perMinute: systemSigning?.perMinute, burst: systemSigning?.burst, now });
  const deny = async (reason, record, { retryAfter, detail }: { retryAfter?: number, detail?: Record<string, unknown> | null } = {}) => {
    await audit({ ...record, outcome: "denied", reason });
    throw new PolicyDenied(reason, { retryAfter, detail });
  };
  // A temporary refusal (PolicyUnavailable): audited like any other.
  const unavailable = async (reason, record) => {
    await audit({ ...record, outcome: "denied", reason });
    throw new PolicyUnavailable(reason);
  };
  // Every protected entry point asks first, before reading or issuing
  // anything. `principal` is verified identity only (the authenticated user,
  // or a verified token's claims): while paused, it admits the canary.
  // `fresh` reads the flag past the switch's short cache: authorize-execution
  // decides an effect that is about to happen, so it never reuses a read.
  const requireProtectedExecution = async (record, principal = {}, { fresh = false } = {}) => {
    const admitted = admission(await protectedSwitch.state({ fresh }), principal);
    if (admitted === "enabled") return;
    if (admitted === "canary") {
      await audit({ ...record, outcome: "allowed", reason: "canary-during-maintenance" });
      return;
    }
    await audit({ ...record, outcome: "denied", reason: MAINTENANCE });
    throw new PolicyMaintenance();
  };

  // Who may use a connection, read live: its owner, or a recipient with an
  // unexpired grant from that owner. `ownerUid` pins the owner a session or
  // publication was issued under, so a changed owner stops it.
  // A configured system connection serves only system preview sessions: no
  // user, publication or grant reaches it, its owner included, so it can never
  // write, sign Author or back a publication.
  // I2.1 (I-4): a connection serves only the installation that created it,
  // and a grant on it only that installation's callers. Every caller names
  // the installation it acts for: the attested one, or the one of the record
  // it continues. `null` only where a token already binds the connection: a
  // token is issued only after this check, and a connection's installation
  // never changes, so repeating it can't refuse anything.
  const isSystemConnection = connectionId => Object.values(systemConnections).includes(connectionId);
  // The item authority of an installation's items (I2.2): Graffiticode's is
  // today's; another's comes from its registry entry, and none means
  // item-authority-unavailable, which never allows.
  // The registry, under a name allocateCommand's `installations` (the
  // worker's capability) doesn't shadow.
  const installationsRegistry = installations;
  // What Broker's reconcile is told (I2b): nothing for Graffiticode.
  const brokerInstallation = installation => (installation === GRAFFITICODE ? {} : { installation });
  const itemAuthorityFor = installation => (installation === GRAFFITICODE ? itemAuthority : (itemAuthorities ? itemAuthorities(installation) ?? null : null));
  // I2.2: a token's installation claim against the record it names, read
  // now. "mismatch" (the caller answers its profile's bad token), or
  // installation-unknown when that installation isn't registered any more,
  // or null. A missing record is the caller's own refusal to make, unless the
  // token claims another installation.
  const installationRefusal = (claims, recordOrNull) => {
    if (!recordOrNull) return claims.ins === undefined ? null : "mismatch";
    const own = installationOf(recordOrNull);
    if (claimedInstallation(claims) !== own) return "mismatch";
    return installations.registered(own) ? null : "installation-unknown";
  };
  // The record a session or execution token rests on: its command's, its
  // publication's, or its connection's (the system connection included).
  const tokenRecord = async claims => {
    if (claims.cmd !== undefined) return commands && typeof claims.cmd === "string" && COMMAND_ID_RE.test(claims.cmd) ? commands.get(claims.cmd) : null;
    if (claims.pub !== undefined) return isId(claims.pub) ? publications.get(claims.pub) : null;
    if (claims.conn !== undefined) return isId(claims.conn) ? connections.get(claims.conn) : null;
    return null;
  };
  // `installation` is the installation the request acts for, or null where a
  // token or record already binds the connection (snapshot, mint,
  // execution). Either way the connection's own installation, from its
  // durable tag, must be in the registry now (I2.1): a token issued before
  // an installation was withdrawn, or under a registry that this one
  // predates, stops here.
  const accessFor = async (connection, uid, { ownerUid, readTime, installation }: { ownerUid?: string, readTime?: unknown, installation: string | null }) => {
    if (installation === undefined) throw new Error("accessFor needs an installation");
    if (!connection) return { refusal: "connection-not-found" };
    if (installation !== null && !belongsTo(connection, installation)) return { refusal: "connection-installation-mismatch" };
    if (!installations.registered(installationOf(connection))) return { refusal: "installation-unknown" };
    if (isSystemConnection(connection.connectionId)) return { refusal: "system-connection" };
    if (connection.status !== "active") return { refusal: "connection-disabled" };
    if (ownerUid !== undefined && connection.ownerUid !== ownerUid) return { refusal: "owner-changed" };
    if (connection.ownerUid === uid) return { owner: true, permissions: connection.ownerPermissions ?? null };
    const grant = grants && uid
      ? await grants.get(grantIdFor({ connectionId: connection.connectionId, recipientUid: uid }), readTime ? { readTime } : undefined)
      : null;
    if (!grant || isExpired(grant) || grant.ownerUid !== connection.ownerUid) return { refusal: "not-owner" };
    return { grant };
  };
  // A grant reaches the (language, function) pairs it names that the registry
  // marks delegable, plus that language's implicit delegable functions (signing
  // every render), which also may be named on their own. The owner reaches
  // every registered function, or, once they have narrowed their own use, the
  // ones their list names by the same rule, delegable or not. A list without
  // permissions reaches nothing.
  const mayUse = (access, lang, fn) => {
    const spec = protectedFunctionsForLang(lang)?.[fn];
    if (!spec) return false;
    // A service-credential function (C5's `snap`) is never reached through a
    // connection, whoever holds it: it is authorized by its item scope.
    if (credentialOf(spec) !== "connection") return false;
    if (access.owner && access.permissions === null) return true;
    const key = String(lang ?? "").replace(/^L/i, "").padStart(4, "0");
    const list = access.owner ? access.permissions : access.grant?.permissions;
    const inLang = (list ?? []).filter(p => p.lang === key);
    const permitted = inLang.some(p => p.fn === fn) || (spec.implicit === true && inLang.length > 0);
    return permitted && (access.owner || spec.delegable === true);
  };

  const allocateInvocation = async ({ caller, user, connectionId, taskId, inputDigest, idempotencyKey = null, admission = false, installation = GRAFFITICODE }) => {
    // callerRole is the verified caller's (the app's identifyCaller).
    const record = { event: "invocation", uid: user?.uid, connectionId, callerRole: caller?.role, installation };
    if (caller?.role !== "gateway") return deny("caller-not-entry-point", record);
    if (!user?.uid) return deny("no-user", record);
    if (!isId(connectionId) || !isTaskId(taskId) || typeof inputDigest !== "string" || !DIGEST_RE.test(inputDigest)) {
      return deny("bad-request", record);
    }
    if (idempotencyKey !== null && !isId(idempotencyKey)) return deny("bad-request", record);
    if (typeof admission !== "boolean") return deny("bad-request", record);
    const connection = await connections.get(connectionId);
    const access = await accessFor(connection, user.uid, { installation });
    if (access.refusal) return deny(access.refusal, { ...record, ownerUid: connection?.ownerUid });
    let allocated;
    try {
      // From the cutover every new invocation requires a plan to execute
      // source. Stored-artifact reads can only use view-safe functions.
      allocated = await invocations.allocate({ uid: user.uid, connectionId, taskId, inputDigest, idempotencyKey, admission: admission || minContractVersion >= 2, installation });
    } catch (e) {
      if (e instanceof InvocationConflict) return deny("idempotency-key-reused", record);
      // D2a: a key a command holds is served from its command record, never
      // by a legacy compile.
      if (e instanceof ProtocolMismatch) return deny("command-protocol", record);
      throw e;
    }
    const { invocationId, seq, reused } = allocated;
    // The invocation's own marker (a retry can't change it): 2 means source
    // execution requires an admitted plan.
    const contract = allocated.contract ?? 1;
    const invocationToken = await issueToken(signer, "invocation", { sub: user.uid, conn: connectionId, inv: invocationId, seq, cv: contract, ...installationClaim(installation) });
    await audit({ ...record, ownerUid: connection.ownerUid, invocationId, outcome: "allowed", reason: reused ? "reused" : "new" });
    // The owner and sequence go back to the gateway, which binds the private
    // result of this invocation to them.
    return { invocationToken, invocationId, seq, reused, ownerUid: connection.ownerUid, contract, planDigest: allocated.planDigest ?? null, minContractVersion, protocol: allocated.protocol ?? "legacy" };
  };

  // Commands (B5, docs/b5-commands-plan.md §3). Allocation is the only call
  // that takes the user's token: it checks the user may use the connection
  // now, and allocates the command, its key and its invocation at once. A key
  // the legacy path allocated first stays legacy (D2a), and is answered with
  // its protocol so the gateway serves it there.
  // With `create: false` (a language whose COMMANDS flag is off), a key nothing
  // holds yet is answered { protocol: "none" } and no command is created; a
  // key either protocol holds is answered as always (D2a).
  // C5 (docs/c5-l0013-commands-plan.md decisions 1 and 4): a command may name
  // no connection (`connectionId` null), when its effects are item-scoped; its
  // items are authorized at admission and reservation, not here. Such a
  // command is allocated only by a worker that runs v3 commands (`scopes: 1`).
  // An anonymous caller (`anonymous: true`, no user, the bridge only) is
  // the subject ANONYMOUS_SUBJECT and never names a connection.
  // I2.1: the command belongs to the attested installation. Another
  // installation's needs a worker that knows installations
  // (`installations: 1`) and is never anonymous (owner decision 1). Since
  // Broker's I2b (its I-installations floor, which Policy requires), it may be
  // item-scoped: its items go to its own item authority, capture records and
  // thumbnails.
  // D-3 (docs/service-scope-contract.md): a scoped allocation comes only by
  // its own route (`scoped`), so an older Policy, which would drop the claim,
  // answers 404 and allocates nothing. Its claim and deadline are checked in
  // this order: accepted at all (SERVICE_SCOPES), well formed, issued by a
  // `serviceRuntime` caller of this installation (`callerHeader`, the API's
  // X-Graffiticode-Caller), by a worker that enforces them. The deadline's
  // horizon, by this clock, refuses only a new command: an identical-key
  // replay resolves its record, renewing nothing.
  const scopedService = ({ caller, callerHeader, installation, serviceScope, deadline, serviceScopes }) => {
    if (!serviceScopesEnabled) return { refusal: "service-scopes-disabled" };
    const parsed = parseServiceScope(serviceScope, deadline);
    if (isScopeProblem(parsed)) return { refusal: "service-scope-invalid", detail: { field: parsed.field } };
    const { issuer, refusal } = installationsRegistry.serviceRuntime(caller, callerHeader, installation);
    if (refusal) return { refusal };
    if (serviceScopes !== 1) return { refusal: "worker-unsupported" };
    const late = deadlineProblem(parsed.deadline, now());
    const refuseNew = late === "passed" ? { reason: "admission-deadline-passed" } : late === "horizon" ? { reason: "service-scope-invalid", detail: { field: "deadline" } } : null;
    return { service: { scope: parsed.scope, scopeDigest: parsed.scopeDigest, deadline: parsed.deadline, issuer }, refuseNew };
  };
  // D-3 audit: what a scoped request's records add, so Policy's own record
  // shows which caller the gateway attested and which of its requests this
  // was, whatever is then decided (SERVICE_SCOPES off included). Decides
  // nothing, and is read before any check, so no check moves.
  const gatewayAttested = ({ caller, callerHeader, installation, gatewayRequestId }) => {
    const attested = installationsRegistry.attestedCaller(caller, callerHeader, installation);
    // The gateway's id as it mints them (common request-context, a UUID);
    // anything else is recorded as "invalid", never its value.
    const requestId = caller?.role !== "gateway" || gatewayRequestId === undefined
      ? undefined
      : typeof gatewayRequestId === "string" && GATEWAY_REQUEST_ID.test(gatewayRequestId) ? gatewayRequestId : "invalid";
    return { ...(attested !== undefined ? { gatewayAttestedCaller: attested } : {}), ...(requestId !== undefined ? { gatewayRequestId: requestId } : {}) };
  };
  const allocateCommand = async ({
    caller, user, connectionId = null, taskId, inputDigest, idempotencyKey, lang, request, worker, create = true, anonymous = false, scopes = 0, installation = GRAFFITICODE, installations = 0,
    scoped = false, serviceScope = undefined, deadline = undefined, callerHeader = undefined, serviceScopes = 0, preview = false, gatewayRequestId = undefined, dispatch = undefined,
    saveHead = null
  }: {
    caller?: any, user?: any, connectionId?: any, taskId?: any, inputDigest?: any, idempotencyKey?: any, lang?: any, request?: any, worker?: any, create?: any, anonymous?: any,
    scopes?: any, installation?: string, installations?: any, scoped?: boolean, serviceScope?: any, deadline?: any, callerHeader?: any, serviceScopes?: any, preview?: boolean,
    gatewayRequestId?: any, dispatch?: any, saveHead?: { identity: string, op: "submit" | "retry", fromAttempt?: number } | null
  }) => {
    const uid = anonymous === true ? ANONYMOUS_SUBJECT : user?.uid;
    // A scoped request: by its route, or by a scope sent on the unscoped one.
    const scopedRequest = scoped || serviceScope !== undefined || deadline !== undefined;
    const record = {
      event: saveHead ? "save-head" : "command",
      uid,
      connectionId,
      callerRole: caller?.role,
      installation,
      ...(scopedRequest ? gatewayAttested({ caller, callerHeader, installation, gatewayRequestId }) : {}),
    };
    if (!commands) return deny("unavailable", record);
    // A save head's attempt key is derived from its identity and number,
    // never sent (save-heads.js); attempt 1's stands in for the checks below.
    if (saveHead) idempotencyKey = attemptKey(saveHead.identity, 1);
    if (caller?.role !== "gateway") return deny("caller-not-entry-point", record);
    // A scope never rides the unscoped route, where it would be dropped, nor
    // a preview, nor an anonymous capture.
    if (!scoped && (serviceScope !== undefined || deadline !== undefined)) return deny("service-scope-invalid", record, { detail: { field: "service-scope" } });
    let service = null;
    let refuseNew = null;
    if (scoped) {
      if (preview || anonymous === true) return deny("service-scope-invalid", record, { detail: { field: "service-scope" } });
      const decided = scopedService({ caller, callerHeader, installation, serviceScope, deadline, serviceScopes });
      if (decided.refusal) return deny(decided.refusal, record, decided.detail ? { detail: decided.detail } : undefined);
      ({ service, refuseNew } = decided);
    }
    if (typeof anonymous !== "boolean" || (anonymous && (user || connectionId !== null))) return deny("bad-request", record);
    if (!uid) return deny("no-user", record);
    if ((connectionId !== null && !isId(connectionId)) || !isTaskId(taskId) || typeof inputDigest !== "string" || !DIGEST_RE.test(inputDigest) ||
      !isId(idempotencyKey) || !isLang(lang) || typeof worker !== "string" || !WORKER_RE.test(worker) || typeof create !== "boolean" || (scopes !== 0 && scopes !== 1)) {
      return deny("bad-request", record);
    }
    if (installations !== 0 && installations !== 1) return deny("bad-request", record);
    // D-4: `dispatch` is absent or "inline" (the allocating worker owns and
    // runs the command), or "deferred" (nobody owns it yet; see
    // newCommandRecord). Anything else is refused, never read as either.
    if (dispatch !== undefined && !DISPATCH_MODES.includes(dispatch)) return deny("bad-request", record);
    const deferred = dispatch === "deferred";
    if (connectionId === null && scopes !== 1) return deny("worker-unsupported", record);
    if (installation !== GRAFFITICODE) {
      if (anonymous) return deny("anonymous-not-allowed", record);
      // The gateway's attestation is checked against the registry already;
      // a connectionless command has no connection to check it again.
      if (!installationsRegistry.registered(installation)) return deny("installation-unknown", record);
      if (installations !== 1) return deny("worker-unsupported", record);
    }
    const problem = requestProblem(request);
    if (problem) return deny(problem, record);
    let connection = null;
    if (connectionId !== null) {
      connection = await connections.get(connectionId);
      const access = await accessFor(connection, uid, { installation });
      if (access.refusal) return deny(access.refusal, { ...record, ownerUid: connection?.ownerUid });
    }
    if (saveHead) {
      const allocation = { uid, connectionId, taskId, inputDigest, lang, request, worker, now: now(), create: true, scopes, installation, service, refuseNew, deferred };
      return saveHeadAllocation({ saveHead, record, allocation, uid, installation, deferred, connection });
    }
    let allocated;
    try {
      allocated = await commands.allocate({ uid, connectionId, taskId, inputDigest, idempotencyKey, lang, request, worker, now: now(), create, scopes, installation, service, refuseNew, deferred });
    } catch (e) {
      if (e instanceof InvocationConflict) return deny("idempotency-key-reused", record);
      if (e instanceof CommandRefused) return deny(e.reason, record, e.detail ? { detail: e.detail } : undefined);
      throw e;
    }
    if (allocated.protocol === "none") return { protocol: "none" };
    if (allocated.protocol === "legacy") {
      await audit({ ...record, invocationId: allocated.invocationId, outcome: "allowed", reason: "legacy-key" });
      return { protocol: "legacy", invocationId: allocated.invocationId, seq: allocated.seq };
    }
    const { command, reused } = allocated;
    await audit({ ...record, commandId: command.commandId, invocationId: command.invocationId, outcome: "allowed", reason: reused ? "reused" : "new" });
    // A new command is owned by the worker that allocated it, at generation 1,
    // unless its dispatch was deferred (D-4): then nobody owns it yet.
    return { ...commandSummary(command), reused, owned: !reused && !deferred, ownerUid: connection?.ownerUid ?? null };
  };

  // Save heads (M1/W6, docs/m1-w6-service-worker-design.md §6). Each route
  // is the gateway's, for the user its token proves, in the attested
  // installation: a head is namespaced by both, so no other user's head,
  // key or execution is ever read. Refused `save-heads-disabled` while off.
  // Every save-head route is the gateway's. Auth may ask the two read-only
  // execution reads (validate-execution and unsettled, §4 renewal and
  // reauthorization) and nothing else.
  const saveHeadGate = ({ caller, user, identity, record, roles = SAVE_HEAD_ROLES }) => {
    if (!saveHeadStore) return deny("unavailable", record);
    if (!roles.includes(caller?.role)) return deny("caller-not-entry-point", record);
    if (!saveHeadsEnabled) return deny("save-heads-disabled", record);
    if (!user?.uid) return deny("no-user", record);
    if (typeof identity !== "string" || !SAVE_IDENTITY_RE.test(identity)) return deny("bad-request", record);
    return null;
  };
  // A submit or a retry claim, after allocateCommand's checks: the store
  // decides the attempt and allocates it in one transaction.
  const saveHeadAllocation = async ({ saveHead, record, allocation, uid, installation, deferred, connection }) => {
    let outcome;
    try {
      outcome = saveHead.op === "submit"
        ? await saveHeadStore.submit({ installation, uid, identity: saveHead.identity, allocation })
        : await saveHeadStore.claimRetry({ installation, uid, identity: saveHead.identity, fromAttempt: saveHead.fromAttempt, allocation });
    } catch (e) {
      if (e instanceof SaveHeadRefused || e instanceof CommandRefused) return deny(e.reason, record, e.detail ? { detail: e.detail } : undefined);
      if (e instanceof InvocationConflict) return deny("idempotency-key-reused", record);
      throw e;
    }
    // `headOutcome`: the attempt was created here, is this request's own
    // (same binding), or is adoptable (the same save, another scope or
    // deadline). A command summary's own `kind` (command or repair) stays.
    const answer = { headOutcome: outcome.kind, attempt: outcome.attempt, adoptable: outcome.kind === "adoptable" };
    const reason = outcome.kind === "new" ? "new" : outcome.kind;
    if (outcome.protocol === "legacy") {
      await audit({ ...record, invocationId: outcome.invocationId, outcome: "allowed", reason });
      return { ...answer, protocol: "legacy", invocationId: outcome.invocationId, seq: outcome.seq, reused: true, owned: false };
    }
    const { command } = outcome;
    await audit({ ...record, commandId: command.commandId, invocationId: command.invocationId, outcome: "allowed", reason });
    return { ...commandSummary(command), ...answer, reused: outcome.kind !== "new", owned: outcome.kind === "new" && !deferred, ownerUid: connection?.ownerUid ?? null };
  };
  // POST /v1/save-heads/:identity/attempts: attempt 1, or the attempt there.
  const submitSave = async ({ identity, ...args }) => {
    const record = { event: "save-head", uid: args.user?.uid, callerRole: args.caller?.role, installation: args.installation ?? GRAFFITICODE };
    await saveHeadGate({ caller: args.caller, user: args.user, identity, record });
    return allocateCommand({ ...args, scoped: args.serviceScope !== undefined || args.deadline !== undefined, saveHead: { identity, op: "submit" } });
  };
  // POST /v1/save-heads/:identity/retries: attempt n + 1, from failed n.
  const claimSaveRetry = async ({ identity, fromAttempt, ...args }) => {
    const record = { event: "save-head", uid: args.user?.uid, callerRole: args.caller?.role, installation: args.installation ?? GRAFFITICODE };
    await saveHeadGate({ caller: args.caller, user: args.user, identity, record });
    if (!Number.isInteger(fromAttempt) || fromAttempt < 1) return deny("bad-request", record, { detail: { field: "fromAttempt" } });
    return allocateCommand({ ...args, scoped: args.serviceScope !== undefined || args.deadline !== undefined, saveHead: { identity, op: "retry", fromAttempt } });
  };
  // GET /v1/save-heads/:identity: read only. The head, or attempt 1's key
  // when it has none (a command or legacy invocation from before the head).
  const resolveSave = async ({ caller, user, identity, installation = GRAFFITICODE }) => {
    const record = { event: "save-head", uid: user?.uid, callerRole: caller?.role, installation };
    await saveHeadGate({ caller, user, identity, record });
    const found = await saveHeadStore.resolve({ installation, uid: user.uid, identity });
    return found ? { found: true, ...found } : { found: false };
  };
  // Whether `ref` is an execution of this save, for `uid` in `installation`,
  // under the save authorization's connection, task and input digest: a
  // command whose key is one of the identity's attempt keys, or the legacy
  // invocation Policy holds under attempt 1's key. Read only. Which part
  // didn't match is never said.
  const matchSaveExecution = async ({ uid, identity, authorization, ref, installation }) => {
    if (ref.protocol === "command") {
      if (typeof ref.commandId !== "string" || !COMMAND_ID_RE.test(ref.commandId)) return { refusal: "bad-request" };
      const command = commands ? await commands.get(ref.commandId) : null;
      const attempt = command ? attemptOfKey(identity, command.idempotencyKey) : null;
      const valid = command && command.uid === uid && belongsTo(command, installation) && (command.kind ?? "command") === "command" &&
        command.protocol === "command" && sameSave(command.binding ?? {}, authorization) && attempt !== null;
      return valid ? { protocol: "command", command, attempt } : { refusal: "execution-mismatch" };
    }
    if (ref.protocol === "legacy") {
      if (!isId(ref.invocationId)) return { refusal: "bad-request" };
      const invocation = await invocations.findByKey(uid, attemptKey(identity, 1), installation);
      const valid = invocation && invocation.invocationId === ref.invocationId && (invocation.protocol ?? "legacy") === "legacy" && invocation.uid === uid &&
        sameSave(invocation, authorization);
      return valid ? { protocol: "legacy", invocation, attempt: 1 } : { refusal: "execution-mismatch" };
    }
    return { refusal: "bad-request" };
  };
  // An execution's admission time as Policy recorded it, in epoch ms: a
  // command's `createdAt` (its allocation, which precedes its admission), a
  // legacy invocation's `createdAt`. Never from the request. A record without
  // a readable one is null, which a caller must read as "can't establish",
  // never as now.
  const recordedTime = value => {
    if (typeof value === "number") return Number.isFinite(value) && value > 0 ? value : null;
    if (typeof value === "string") {
      const ms = Date.parse(value);
      return Number.isFinite(ms) && ms > 0 ? ms : null;
    }
    if (value && typeof value.toMillis === "function") {
      const ms = value.toMillis();
      return Number.isFinite(ms) && ms > 0 ? ms : null;
    }
    return null;
  };
  const admittedAtOf = match => recordedTime(match.protocol === "command" ? match.command.createdAt : match.invocation.createdAt);
  const saveExecutionArgsProblem = ({ connectionId, taskId, inputDigest, ref }) =>
    !isId(connectionId) || !isTaskId(taskId) || typeof inputDigest !== "string" || !DIGEST_RE.test(inputDigest) || !ref || typeof ref !== "object";
  // POST /v1/save-heads/:identity/validate-execution (§4, "Binding the
  // execution reference"): read only. Anything but this save's execution is
  // `execution-mismatch`. The gateway asks for the user its token proves;
  // auth, for a service-job grant's principal (app.ts).
  const validateSaveExecution = async ({ caller, user, identity, connectionId, taskId, inputDigest, ref, installation = GRAFFITICODE }) => {
    const record = { event: "save-head-validate", uid: user?.uid, callerRole: caller?.role, connectionId, installation };
    await saveHeadGate({ caller, user, identity, record, roles: SAVE_HEAD_READ_ROLES });
    if (saveExecutionArgsProblem({ connectionId, taskId, inputDigest, ref })) return deny("bad-request", record);
    const match = await matchSaveExecution({ uid: user.uid, identity, authorization: { connectionId, taskId, inputDigest }, ref, installation });
    if (match.refusal) return deny(match.refusal, record);
    if (match.protocol === "command") {
      await audit({ ...record, commandId: match.command.commandId, outcome: "allowed", reason: "validated" });
      return { valid: true, protocol: "command", commandId: match.command.commandId, attempt: match.attempt, admittedAt: admittedAtOf(match) };
    }
    await audit({ ...record, invocationId: match.invocation.invocationId, outcome: "allowed", reason: "validated" });
    return { valid: true, protocol: "legacy", invocationId: match.invocation.invocationId, attempt: 1, admittedAt: admittedAtOf(match) };
  };
  // POST /v1/save-heads/:identity/unsettled (§4, "Renewal" and
  // "Reauthorization"): read only. Whether this save's execution `ref` is
  // still unsettled: `{ state: "unsettled" | "settled", reason }`.
  //   - A command is unsettled while it is pending, while a repair holds one
  //     of its occurrences, while an occurrence is bound with no outcome, or
  //     while one is `uncertain` with no settled reconciliation or ledger
  //     entry (unsettledReason, save-heads.ts). Settled is said only from a
  //     finished command whose every occurrence has a settled outcome.
  //   - A legacy invocation has no lease and no settlement record Policy
  //     holds, and elapsed time is never proof that it's done (§6), so it is
  //     always unsettled here, however old. The job's legacy read (§6) is
  //     where receipts settle it.
  // Every answer carries `admittedAt` (admittedAtOf): auth caps the first
  // observation period at it plus 30 days, and an adopted execution may
  // predate the grant.
  // A reference that isn't this principal's save's is refused 404
  // (PolicyNotFound), never answered settled.
  const saveExecutionState = async ({ caller, user, identity, connectionId, taskId, inputDigest, ref, installation = GRAFFITICODE }) => {
    const record = { event: "save-head-unsettled", uid: user?.uid, callerRole: caller?.role, connectionId, installation };
    await saveHeadGate({ caller, user, identity, record, roles: SAVE_HEAD_READ_ROLES });
    if (saveExecutionArgsProblem({ connectionId, taskId, inputDigest, ref })) return deny("bad-request", record);
    const match = await matchSaveExecution({ uid: user.uid, identity, authorization: { connectionId, taskId, inputDigest }, ref, installation });
    if (match.refusal === "execution-mismatch") {
      await audit({ ...record, outcome: "denied", reason: "execution-mismatch" });
      throw new PolicyNotFound("execution-mismatch");
    }
    if (match.refusal) return deny(match.refusal, record);
    if (match.protocol === "legacy") {
      const invocationId = match.invocation.invocationId;
      await audit({ ...record, invocationId, outcome: "allowed", reason: "legacy-unsettled" });
      return { state: "unsettled", reason: "legacy-no-settlement-record", protocol: "legacy", invocationId, attempt: 1, admittedAt: admittedAtOf(match) };
    }
    const commandId = match.command.commandId;
    const { command, states } = await saveHeadStore.commandState({ commandId });
    const reason = unsettledReason(command, states);
    await audit({ ...record, commandId, outcome: "allowed", reason: reason ? "unsettled" : "settled" });
    return reason
      ? { state: "unsettled", reason, protocol: "command", commandId, attempt: match.attempt, admittedAt: admittedAtOf(match) }
      : { state: "settled", reason: "command-settled", protocol: "command", commandId, attempt: match.attempt, admittedAt: admittedAtOf(match) };
  };

  // A repair (B6 slice 3, docs/b6-command-repair-plan.md decisions 1, 3, 11):
  // its own command, of kind `repair`, started by the original's owner
  // through the original's connection. Its selection is fixed here: the
  // named occurrences, or every eligible one. Before anything is allocated,
  // the original must pass both gates, and each selected occurrence must be
  // `failed` now and held by no repair. The claim itself is the repair's
  // admission (admitRepair), in one transaction that checks all of it again.
  const occurrencesProblem = list => !Array.isArray(list) || list.length === 0 || list.length > MAX_REPAIR_SELECTION ||
    list.some(o => !o || typeof o.stage !== "string" || !/^s\d{1,3}$/.test(o.stage) || typeof o.occurrenceId !== "string" || !/^[A-Za-z0-9_:.-]{1,200}$/.test(o.occurrenceId)) ||
    new Set(list.map(o => `${o.stage}:${o.occurrenceId}`)).size !== list.length;
  // I2.1: only within the original's installation, which the repair inherits.
  // D-3: a repair of a scoped original is an explicitly authorized new
  // admission. Its issuer is verified as a submission's is; it binds its own
  // deadline (within the horizon, by this clock), and a scope that can only
  // narrow the original's: the original's when it names none. A scope can't
  // be added to an unscoped original's repair. The original's budget, ledger
  // exclusions and claims apply as to any repair.
  const allocateRepair = async ({
    caller, user, commandId, idempotencyKey, occurrences = null, worker, installation = GRAFFITICODE, installations = 0,
    serviceScope = undefined, deadline = undefined, callerHeader = undefined, serviceScopes = 0, preview = false, gatewayRequestId = undefined
  }) => {
    // A scoped repair: one that names a scope or deadline, or (once the
    // original is read) of a scoped original.
    const attested = gatewayAttested({ caller, callerHeader, installation, gatewayRequestId });
    const record = {
      event: "command-repair",
      uid: user?.uid,
      callerRole: caller?.role,
      repairOf: commandId,
      installation,
      ...(serviceScope !== undefined || deadline !== undefined ? attested : {}),
    };
    if (!commands || !commandRecords) return deny("unavailable", record);
    if (caller?.role !== "gateway") return deny("caller-not-entry-point", record);
    if (!user?.uid) return deny("no-user", record);
    if (typeof commandId !== "string" || !COMMAND_ID_RE.test(commandId) || !isId(idempotencyKey) || typeof worker !== "string" || !WORKER_RE.test(worker) ||
      (occurrences !== null && occurrencesProblem(occurrences))) {
      return deny("bad-request", record);
    }
    const { original, occurrences: states } = await commandRecords.repairState(commandId);
    // Only the original's own user may repair it, in its own installation;
    // anyone else is told nothing.
    if (!original || original.uid !== user.uid || !belongsTo(original, installation)) return deny("command-not-found", record);
    if (installation !== GRAFFITICODE && installations !== 1) return deny("worker-unsupported", record);
    Object.assign(record, { connectionId: original.connectionId, invocationId: original.invocationId });
    // C5: repairs of v3 commands aren't part of C5a.
    if (original.scopes === 1) return deny("not-supported", record);
    let service = null;
    let refuseNew = null;
    if (original.serviceScope) {
      Object.assign(record, attested);
      // A submission's guard: a scoped admission never comes with a preview.
      if (preview) return deny("service-scope-invalid", record, { detail: { field: "service-scope" } });
      const { digest: _digest, ...originalScope } = original.serviceScope;
      const decided = scopedService({ caller, callerHeader, installation, serviceScope: serviceScope ?? originalScope, deadline, serviceScopes });
      if (decided.refusal) return deny(decided.refusal, record, decided.detail ? { detail: decided.detail } : undefined);
      if (!narrowsScope(originalScope, decided.service.scope)) return deny("service-scope-exceeded", record);
      ({ service, refuseNew } = decided);
    } else if (serviceScope !== undefined || deadline !== undefined) {
      return deny("service-scope-invalid", record, { detail: { field: "service-scope" } });
    }
    const connection = await connections.get(original.connectionId);
    const access = await accessFor(connection, user.uid, { installation });
    if (access.refusal) return deny(access.refusal, { ...record, ownerUid: connection?.ownerUid });
    // A key already used answers from its record, before anything that
    // changes as repairs run (eligibility, claims): the same repair of this
    // original, under the original's binding and, when the request names
    // occurrences, the same selection. Anything else holding the key is
    // refused.
    const existing = await commands.get(commandIdIn(installation, user.uid, idempotencyKey));
    if (existing) {
      const named = occurrences === null ? null : JSON.stringify(occurrences.map(({ stage, occurrenceId }) => ({ stage, occurrenceId })));
      const same = existing.kind === "repair" && existing.repairOf === commandId && existing.uid === user.uid &&
        existing.connectionId === original.connectionId && existing.taskId === original.taskId && existing.binding?.inputDigest === original.binding?.inputDigest &&
        (existing.binding?.scopeDigest ?? null) === (service?.scopeDigest ?? null) && (existing.binding?.deadline ?? null) === (service?.deadline ?? null) &&
        (named === null || JSON.stringify(existing.selection) === named);
      if (!same) return deny("idempotency-key-reused", record);
      await audit({ ...record, ownerUid: connection.ownerUid, commandId: existing.commandId, outcome: "allowed", reason: "reused" });
      return { ...commandSummary(existing), reused: true, owned: false, ownerUid: connection.ownerUid };
    }
    // The budget is cumulative: a new repair can't narrow it below what the
    // lineage has consumed (a replay of its key answered above).
    if (service && budgetExceeded(original, { serviceScope: service.scope })) return deny("service-scope-exceeded", record);
    // The gates on the command itself first; the selection's after it.
    const commandGate = repairGate(original);
    if (commandGate) return deny(commandGate, record);
    type OccurrenceState = { stage: string, occurrenceId: string, current: string | null, heldBy: string | null };
    const byKey = new Map<string, OccurrenceState>(states.map((st: OccurrenceState) => [`${st.stage}:${st.occurrenceId}`, st]));
    let selection;
    if (occurrences !== null) {
      selection = occurrences.map(({ stage, occurrenceId }) => ({ stage, occurrenceId }));
    } else {
      selection = states.filter(st => st.current === "failed" && !st.heldBy).map(({ stage, occurrenceId }) => ({ stage, occurrenceId }))
        .sort((a, b) => (a.stage === b.stage ? (a.occurrenceId < b.occurrenceId ? -1 : 1) : (a.stage < b.stage ? -1 : 1)));
      // With nothing to retry, a repair still resumes the stages the original
      // never reached, once every occurrence below them completed (7b).
      const resumable = Object.values(canonicalStages(original)).some((st: { state?: string }) => st.state === "not-reached") && states.every(st => st.current === "completed");
      if (selection.length === 0 && !resumable) return deny("nothing-to-repair", record);
      // One transaction claims them all: within its write limit, or name them.
      if (selection.length > MAX_REPAIR_SELECTION) return deny("bad-request", record);
    }
    const gate = repairGate(original, selection);
    if (gate) return deny(gate, record);
    for (const { stage, occurrenceId } of selection) {
      const st = byKey.get(`${stage}:${occurrenceId}`);
      if (st?.heldBy) return deny("occurrence-claimed", record, { detail: { stage, occurrenceId, repairId: st.heldBy } });
      if (st?.current !== "failed") return deny("not-eligible", record, { detail: { stage, occurrenceId } });
    }
    let allocated;
    try {
      allocated = await commands.allocate({
        uid: user.uid,
        connectionId: original.connectionId,
        taskId: original.taskId,
        inputDigest: original.binding.inputDigest,
        idempotencyKey,
        lang: original.lang,
        request: JSON.stringify({ repairOf: commandId, occurrences: selection }),
        worker,
        now: now(),
        repair: { repairOf: commandId, selection },
        installation,
        service,
        refuseNew,
      });
    } catch (e) {
      if (e instanceof InvocationConflict) return deny("idempotency-key-reused", record);
      if (e instanceof CommandRefused) return deny(e.reason, record, e.detail ? { detail: e.detail } : undefined);
      throw e;
    }
    // The key names one repair, of one original and one selection.
    const repair = allocated.command;
    const same = allocated.protocol === "command" && repair?.kind === "repair" && repair.repairOf === commandId &&
      (occurrences === null || JSON.stringify(repair.selection) === JSON.stringify(selection));
    if (!same) return deny("idempotency-key-reused", record);
    await audit({ ...record, ownerUid: connection.ownerUid, commandId: repair.commandId, outcome: "allowed", reason: allocated.reused ? "reused" : "new" });
    return { ...commandSummary(repair), reused: allocated.reused, owned: !allocated.reused, ownerUid: connection.ownerUid };
  };

  // The lease, renewed by its owner or taken over once expired. Service only:
  // no user token, so recovery never depends on one (decision 3).
  const leaseCommand = async ({ caller, commandId, worker, generation, takeOver = false, recording = 0, repairs = 0, scopes = 0, installations: workerInstallations = 0, serviceScopes = 0 }) => {
    const record = { event: "command-lease", callerRole: caller?.role };
    if (!commands) return deny("unavailable", record);
    if (caller?.role !== "gateway") return deny("caller-not-entry-point", record);
    if (typeof commandId !== "string" || !COMMAND_ID_RE.test(commandId) || typeof worker !== "string" || !WORKER_RE.test(worker) ||
      !Number.isInteger(generation) || generation < 1 || typeof takeOver !== "boolean" || (scopes !== 0 && scopes !== 1) || (workerInstallations !== 0 && workerInstallations !== 1) ||
      (serviceScopes !== 0 && serviceScopes !== 1)) {
      return deny("bad-request", record);
    }
    // A withdrawn installation's command waits, unchanged, until it is
    // registered again (I2.1).
    const current = await commands.get(commandId);
    if (current && !installations.registered(installationOf(current))) return deny("installation-unknown", { ...record, commandId });
    try {
      const command = takeOver
        ? await commands.takeOver({ commandId, worker, expectedGeneration: generation, now: now(), recording, repairs, scopes, installations: workerInstallations, serviceScopes })
        : await commands.renewLease({ commandId, worker, generation, now: now(), recording, repairs, scopes, installations: workerInstallations, serviceScopes });
      if (takeOver) await audit({ ...record, commandId, invocationId: command.invocationId, outcome: "allowed", reason: "takeover" });
      return commandSummary(command);
    } catch (e) {
      // A refused owner request changes nothing; it is not audited as a decision.
      if (e instanceof CommandRefused) throw new PolicyDenied(e.reason);
      throw e;
    }
  };

  // Owner writes and bookkeeping on a command (B5 slice 2). Service only: the
  // gateway's identity, the command id and the generation, never a user
  // token. Each is fenced in the records (a live lease and exactly the
  // current generation); a refusal changes nothing. `fn` names the records'
  // operation; `args` are its arguments beside commandId and generation.
  const COMMAND_WRITES = new Set(["installModel", "installInput", "installOutput", "observation", "bindOccurrence", "closeStage", "markNotReached", "recordLost", "recordStageFailure", "finish", "published"]);
  const commandWrite = async ({ caller, commandId, generation, fn, args = {} }) => {
    const record = { event: "command-write", callerRole: caller?.role };
    if (!commands || !commandRecords) return deny("unavailable", record);
    if (caller?.role !== "gateway") return deny("caller-not-entry-point", record);
    if (!COMMAND_WRITES.has(fn) || typeof commandId !== "string" || !COMMAND_ID_RE.test(commandId) || !Number.isInteger(generation) || generation < 1) {
      return deny("bad-request", record);
    }
    try {
      const out = await commandRecords[fn]({ ...args, commandId, generation });
      // A refused bind was recorded; it is answered as the refusal it is.
      if (out?.refused) throw new PolicyDenied(out.refused);
      if (fn === "finish") {
        await audit({ ...record, commandId, invocationId: out.invocationId, outcome: "allowed", reason: out.status });
        return commandSummary(out);
      }
      if (fn === "published") return commandSummary(out);
      return out;
    } catch (e) {
      if (e instanceof CommandRefused) throw new PolicyDenied(e.reason);
      throw e;
    }
  };

  // Settlement (§7): outcomes recorded from Broker's receipts for the
  // command's invocation. Bookkeeping: no live permission, no token minted,
  // so a revoked connection never stops the record of what already ran.
  const settleCommand = async ({ caller, commandId, generation }) => {
    const record = { event: "command-settle", callerRole: caller?.role };
    if (!commands || !commandRecords || !brokerReceipts) return deny("unavailable", record);
    if (caller?.role !== "gateway") return deny("caller-not-entry-point", record);
    if (typeof commandId !== "string" || !COMMAND_ID_RE.test(commandId) || !Number.isInteger(generation) || generation < 1) return deny("bad-request", record);
    const command = await commands.get(commandId);
    if (!command) return deny("command-not-found", record);
    let read;
    try {
      read = await brokerReceipts({ invocationId: command.invocationId });
    } catch {
      return deny("unavailable", { ...record, commandId });
    }
    try {
      const { recorded } = await commandRecords.recordFromReceipts({ commandId, generation, operations: read.operations ?? [] });
      return { recorded: recorded.length, operations: recorded.map(o => ({ stage: o.stage, occurrenceId: o.occurrenceId, outcome: o.outcome, final: o.final })) };
    } catch (e) {
      if (e instanceof CommandRefused) throw new PolicyDenied(e.reason);
      throw e;
    }
  };

  // What recovery reads to continue a command (service only).
  const COMMAND_READS = { state: "state", request: "request", models: "models", input: "input", output: "output", result: "result", occurrences: "occurrences", outcomes: "outcomes", refusals: "refusals", ledger: "ledger" };
  // I2.1: an attested read is scoped to its installation (another's command
  // reads as not found); the API's own unattested reads act on the record's.
  const commandRead = async ({ caller, commandId, what, stage = null, installation = GRAFFITICODE, attested = false }) => {
    const record = { event: "command-read", callerRole: caller?.role };
    if (!commands || !commandRecords) return deny("unavailable", record);
    if (caller?.role !== "gateway") return deny("caller-not-entry-point", record);
    if (typeof commandId !== "string" || !COMMAND_ID_RE.test(commandId) || !COMMAND_READS[what]) return deny("bad-request", record);
    const command = await commands.get(commandId);
    if (!command) return deny("command-not-found", record);
    if (attested && !belongsTo(command, installation)) return deny("command-not-found", { ...record, installation });
    // What the worker continues from: the record's phase, admission, stages,
    // status, result and publication, and the connection's owner, whom the
    // artifact is bound to. Never the request or any payload.
    if (what === "state") {
      const connection = command.connectionId === null ? null : await connections.get(command.connectionId);
      const { commandId: id, uid, invocationId, seq, lang, taskId, connectionId, phase, admission, stages, status, result, publication, counts, admissionRefusal, repairOf, selection, canonical } = command;
      // An original's canonical snapshot (B6): its repairs' stage inputs and
      // outputs, each naming the repair that recorded it.
      // Error handling 2f: why it failed or waits, as the summary has them, so
      // the worker's answer (POST /command, the bridge) carries them too.
      const pendingReason = pendingReasonOf(command);
      return { commandId: id, kind: command.kind ?? "command", ...(repairOf ? { repairOf, selection } : {}), ...(canonical ? { canonical } : {}), uid, invocationId, seq, lang, taskId, connectionId, phase, admission, stages, status, result, publication, counts, ...(admissionRefusal ? { admissionRefusal } : {}), ...(command.failure ? { failure: command.failure } : {}), ...(pendingReason ? { pendingReason } : {}), generation: command.owner.generation, leaseExpiresAt: command.owner.leaseExpiresAt, ownerUid: connection?.ownerUid ?? null };
    }
    if (what === "request") return { text: await commands.getRequest(commandId) };
    if (what === "models") return { models: await commandRecords.getModels(commandId) };
    if (what === "input" || what === "output") {
      if (typeof stage !== "string" || !/^s\d{1,3}$/.test(stage)) return deny("bad-request", record);
      // An original's reads resolve to its canonical records (B6): a stage's
      // latest output, from the repair that recorded it when one did, and
      // its pinned input, from the first repair that pinned it when the
      // original didn't. `from` names the command the record is in.
      const canonical = command.kind === "repair" ? null : command.canonical?.[stage] ?? null;
      if (what === "output") {
        const from = canonical?.output?.commandId ?? commandId;
        if (canonical?.output?.digest === "too-large") return { output: null, tooLarge: true, from };
        const output = await commandRecords.getOutput(from, stage);
        return { output, from: output ? from : null };
      }
      const own = await commandRecords.getInput(commandId, stage);
      if (own || !canonical?.pinnedInput) return { input: own, from: own ? commandId : null };
      return { input: await commandRecords.getInput(canonical.pinnedInput.commandId, stage), from: canonical.pinnedInput.commandId };
    }
    if (what === "result") return { result: await commandRecords.getResult(commandId) };
    if (what === "occurrences") return { occurrences: await commandRecords.listOccurrences(commandId) };
    if (what === "refusals") return { refusals: await commandRecords.listRefusals(commandId) };
    // The original's ledger (B6), for the command or the repair of it.
    if (what === "ledger") return { ledger: await commandRecords.listLedger(command.kind === "repair" ? command.repairOf : commandId) };
    return { outcomes: await commandRecords.listOutcomes(commandId) };
  };

  // Extension point (Track E2): a fenced transition with an optional
  // scheduling intent. B5 carries no intent.
  const transitionCommand = async ({ caller, commandId, generation, intent = null }) => {
    const record = { event: "command-write", callerRole: caller?.role };
    if (!commands) return deny("unavailable", record);
    if (caller?.role !== "gateway") return deny("caller-not-entry-point", record);
    if (intent !== null) return deny("not-supported", record);
    if (typeof commandId !== "string" || !COMMAND_ID_RE.test(commandId) || !Number.isInteger(generation)) return deny("bad-request", record);
    const command = await commands.get(commandId);
    const refusal = ownerRefusal(command, { generation, now: now() });
    if (refusal) throw new PolicyDenied(refusal);
    return commandSummary(command);
  };

  // A command's first admission (B5 §6 step 2), service-authorized under the
  // command's stored principal. The models it binds are the ones installed
  // on the command, never the caller's; their intents come from the models.
  // The plan is written as for any chain (admitChain), then recorded on the
  // command once. A retry of the same admission is acknowledged.
  const admitCommand = async ({ caller, commandId, generation, taskIds, stages, recording = 0, scopes = 0 }) => {
    const record = { event: "command-admission", callerRole: caller?.role, registryVersion, commandId };
    if (!commands || !commandRecords) return deny("unavailable", record);
    if (caller?.role !== "gateway") return deny("caller-not-entry-point", record);
    if (typeof commandId !== "string" || !COMMAND_ID_RE.test(commandId) || !Number.isInteger(generation) || (scopes !== 0 && scopes !== 1)) return deny("bad-request", record);
    const command = await commands.get(commandId);
    const fenced = ownerRefusal(command, { generation, now: now() });
    if (fenced) throw new PolicyDenied(fenced);
    try {
      // A repair is never admitted afresh: it references its original's.
      if (command.kind === "repair") return await admitRepair({ record, command, commandId, generation });
      return await admitOwnedCommand({ record, command, commandId, generation, taskIds, stages, recording, scopes });
    } catch (e) {
      // A temporary refusal leaves the command pending. A worker that can't
      // own a v3 command marks it as needing one that can (C5), so no older
      // sweeper lists or leases it again. Best effort.
      if (e instanceof PolicyUnavailable) {
        if (e.reason === "worker-unsupported") await commandRecords.requireScopes({ commandId, generation }).catch(() => {});
        throw e;
      }
      // A refusal of the owner's admission is the command's answer: record its
      // reason on the command, so its callers can say why it failed (C6).
      // Best effort: the refusal stands either way.
      if (e instanceof PolicyDenied && !(e instanceof PolicyMaintenance)) {
        await commandRecords.refuseAdmission({ commandId, generation, reason: e.reason }).catch(() => {});
      }
      throw e;
    }
  };
  // D-3: why a scoped command's admission is refused, or null: its deadline
  // has passed, by this clock, or an intent's operation is outside its
  // scope. An unscoped command is never refused here.
  const serviceScopeAdmission = (command, intents: { op?: string }[]) => {
    if (!command?.serviceScope) return null;
    if (deadlinePassed(command.deadline, now())) return { reason: "admission-deadline-passed" };
    const outside = intents.find(i => !command.serviceScope.actions.includes(i?.op));
    return outside ? { reason: "service-scope-exceeded", detail: { operation: outside.op ?? null } } : null;
  };
  // A repair's admission (B6 decisions 4, 7a, 11): the original's, with the
  // same plan, models, revisions, intents and bounds. Only the authority is
  // checked again (protected execution, the connection, the user's access,
  // each pinned function's permission), with the gates and that every
  // revision the repair or the assembly runs is still available
  // (`revision-retired`). Then one transaction claims the selection and
  // records the admission; any refusal claims nothing.
  const admitRepair = async ({ record, command, commandId, generation }) => {
    Object.assign(record, { uid: command.uid, repairOf: command.repairOf, connectionId: command.connectionId });
    const original = await commands.get(command.repairOf);
    if (original?.scopes === 1) return deny("not-supported", record);
    // D-3: the repair's own deadline. Its operations are checked against its
    // scope at every effect, as an original's are.
    const late = serviceScopeAdmission(command, []);
    if (late) return deny(late.reason, record);
    const gate = repairGate(original, command.selection ?? []);
    if (gate) return deny(gate, record);
    await requireProtectedExecution(record, { uid: command.uid, connectionId: command.connectionId });
    if (!belongsTo(original, installationOf(command))) return deny("command-not-found", record);
    const connection = await connections.get(command.connectionId);
    const access = await accessFor(connection, command.uid, { installation: installationOf(command) });
    if (access.refusal) return deny(access.refusal, { ...record, ownerUid: connection?.ownerUid });
    const plan = await invocations.getPlan(original.admission.planDigest);
    if (!plan || plan.invocationId !== original.invocationId) return deny("plan-binding-mismatch", record);
    for (const pinned of plan.stages) {
      const registered = protectedFunctionsForLang(pinned.lang) || {};
      if (pinned.requiredFunctions.some(fn => registered[fn]?.backend !== connection.backend || !mayUse(access, pinned.lang, fn))) {
        return deny("not-granted", { ...record, ownerUid: connection.ownerUid });
      }
      const admitted = original.admission.stages[pinned.stage];
      const runs = (admitted?.intents ?? []).length > 0 || canonicalStages(original)[pinned.stage]?.state === "not-reached";
      if (runs && !(await revisionAvailable(pinned.lang, pinned.revision))) return deny("revision-retired", record);
    }
    let admitted;
    try {
      admitted = await commandRecords.claimRepair({ commandId, generation, admission: { ...original.admission, repairOf: original.commandId } });
    } catch (e) {
      if (e instanceof CommandRefused) return deny(e.reason, record, { detail: e.detail });
      throw e;
    }
    await audit({ ...record, ownerUid: connection.ownerUid, planDigest: original.admission.planDigest, outcome: "allowed", reason: "repair" });
    return {
      planDigest: admitted.admission.planDigest,
      repairOf: command.repairOf,
      selection: command.selection,
      stages: Object.entries(admitted.admission.stages).map(([stage, a]: [string, { lang: string, revision: string, tagUrl: string, modelDigest: string }]) => ({ stage, lang: a.lang, revision: a.revision, tagUrl: a.tagUrl, modelDigest: a.modelDigest })),
    };
  };
  const admitOwnedCommand = async ({ record, command, commandId, generation, taskIds, stages, recording, scopes }) => {
    Object.assign(record, { uid: command.uid });
    const invocation = await invocations.get(command.invocationId);
    if (!invocation) return deny("invocation-incompatible", record);
    if (!Array.isArray(stages)) return deny("bad-request", record);
    const models = new Map<string, { text: string, digest: string }>((await commandRecords.getModels(commandId)).map(m => [m.stage, m]));
    if (stages.some((m, i) => !models.has(`s${i}`))) return deny("models-missing", record);
    const admitted = await admitChain({ record, uid: command.uid, invocation, taskIds, stages, models, scopes });
    type AdmittedStage = { lang: string, modelDigest: string, revision: string, tagUrl: string, intents: unknown[], replay: 0 | 1 };
    // B6 (docs/b6-command-repair-plan.md decisions 5 and 11): `recording: 1`
    // says this command records every stage's output. The worker says so in
    // its admission (a worker from before B6 doesn't), so a command is never
    // marked recording by a worker that doesn't record. Each stage's
    // `replay` says whether the revision it pinned can rebuild it from its
    // records, as that revision's own preflight said. Both are kept here,
    // beside the plan: the plan's pinned stages (`pinnedStage`) and its digest
    // and session bindings stay exactly what they were.
    // C5: a v3 admission says so (`contractVersion: 3`) and names how each
    // static item was authorized (`items`); a v2 admission is unchanged.
    const scoped = admitted.plan.contractVersion === CONTRACT_VERSION_SCOPED;
    const admission: { planDigest: string, recording: 0 | 1, stages: Record<string, AdmittedStage>, contractVersion?: 3, items?: Record<string, { publicCapture: boolean }> } = {
      planDigest: admitted.planDigest, recording: recording === 1 ? 1 : 0, stages: {}, ...(scoped ? { contractVersion: CONTRACT_VERSION_SCOPED as 3, items: (admitted as any).items } : {}),
    };
    for (const [i, pinned] of admitted.plan.stages.entries()) {
      const model = models.get(`s${i}`);
      // A v3 admission parsed its intents before its plan was written.
      const declared = scoped ? { intents: (admitted as any).intents[pinned.stage], refusal: null } : modelIntents({ modelText: model.text, lang: pinned.lang, requiredFunctions: pinned.requiredFunctions, backend: admitted.backend });
      if (declared.refusal) return deny(declared.refusal, record);
      const reported = stages.find(m => m?.stage === pinned.stage);
      admission.stages[pinned.stage] = { lang: pinned.lang, modelDigest: model.digest, revision: pinned.revision, tagUrl: admitted.stages[i].tagUrl, intents: declared.intents, replay: reported?.replay === 1 ? 1 : 0 };
    }
    // D-3: a scoped command is admitted only before its deadline, and only
    // with intents whose operations its scope allows.
    const scopeRefusal = serviceScopeAdmission(command, Object.values(admission.stages).flatMap(st => st.intents as { op?: string }[]));
    if (scopeRefusal) return deny(scopeRefusal.reason, record, scopeRefusal.detail ? { detail: scopeRefusal.detail } : undefined);
    try {
      await commandRecords.admit({ commandId, generation, admission });
    } catch (e) {
      if (e instanceof CommandRefused) throw new PolicyDenied(e.reason);
      throw e;
    }
    await audit({ ...record, ownerUid: admitted.ownerUid, planDigest: admitted.planDigest, outcome: "allowed", reason: admitted.created ? "new" : "reused" });
    return { planDigest: admitted.planDigest, stages: Object.entries(admission.stages).map(([stage, a]) => ({ stage, lang: a.lang, revision: a.revision, tagUrl: a.tagUrl, modelDigest: a.modelDigest })) };
  };

  // A command stage's session (B5 §6 step 3), service-authorized for the
  // current owner. A dispatch action: live permission is checked now. The
  // session names the command and the owner's generation, which mint and
  // authorize-execution check on every token it yields.
  const commandSession = async ({ caller, commandId, generation, stage }) => {
    const record = { event: "command-session", callerRole: caller?.role, commandId, stage };
    if (!commands || !commandRecords) return deny("unavailable", record);
    if (caller?.role !== "gateway") return deny("caller-not-entry-point", record);
    if (typeof commandId !== "string" || !COMMAND_ID_RE.test(commandId) || !Number.isInteger(generation) || typeof stage !== "string" || !/^s\d{1,3}$/.test(stage)) {
      return deny("bad-request", record);
    }
    const command = await commands.get(commandId);
    const fenced = ownerRefusal(command, { generation, now: now() });
    if (fenced) throw new PolicyDenied(fenced);
    Object.assign(record, { uid: command.uid, connectionId: command.connectionId, invocationId: command.invocationId });
    await requireProtectedExecution(record, { uid: command.uid, connectionId: command.connectionId });
    if (command.phase !== "admitted") return deny("not-admitted", record);
    const plan = await invocations.getPlan(command.admission.planDigest);
    const pinned = plan?.stages?.find(st => st.stage === stage);
    if (!pinned || !command.admission.stages[stage]) return deny("plan-binding-mismatch", record);
    if (!acceptedRegistry(plan.registryVersion)) return deny("registry-version-changed", record);
    if (!(await revisionAvailable(pinned.lang, pinned.revision))) return deny("pinned-revision-unavailable", record);
    // C5: a stage of a v3 plan (decision 6). Its session binds the plan; it
    // names the connection only when the stage requires a connection
    // function, and carries the stage's item-scoped functions, each
    // authorized per occurrence at mint.
    if (command.admission.contractVersion === CONTRACT_VERSION_SCOPED) return scopedSession({ record, command, commandId, generation, stage, plan, pinned });
    const connection = await connections.get(command.connectionId);
    const access = await accessFor(connection, command.uid, { installation: installationOf(command) });
    if (access.refusal) return deny(access.refusal, { ...record, ownerUid: connection?.ownerUid });
    const registered = protectedFunctionsForLang(pinned.lang) || {};
    const allowed = pinned.requiredFunctions.filter(fn => registered[fn]?.backend === connection.backend && mayUse(access, pinned.lang, fn));
    const sessionToken = await issueToken(signer, "session", {
      sub: command.uid,
      own: connection.ownerUid,
      conn: command.connectionId,
      backend: connection.backend,
      lang: pinned.lang,
      inv: command.invocationId,
      stg: stage,
      rv: plan.registryVersion,
      fns: allowed,
      cv: CONTRACT_VERSION,
      pld: command.admission.planDigest,
      bind: stageBinding(pinned),
      cmd: commandId,
      fg: generation,
      ...installationClaim(installationOf(command)),
    });
    await audit({ ...record, lang: pinned.lang, ownerUid: connection.ownerUid, planDigest: command.admission.planDigest, outcome: "allowed" });
    return { allowed, sessionToken, lang: pinned.lang, tagUrl: command.admission.stages[stage].tagUrl };
  };
  const scopedSession = async ({ record, command, commandId, generation, stage, plan, pinned }) => {
    const registered = protectedFunctionsForLang(pinned.lang) || {};
    const connectionFns = pinned.requiredFunctions.filter(fn => credentialFor(pinned.lang, fn) === "connection");
    const serviceFns = pinned.requiredFunctions.filter(fn => credentialFor(pinned.lang, fn) === "service");
    let claims: Record<string, unknown> = {};
    let allowed = [...serviceFns];
    let ownerUid = null;
    if (connectionFns.length) {
      if (!plan.connectionId || plan.connectionId !== command.connectionId) return deny("plan-binding-mismatch", record);
      const connection = await connections.get(command.connectionId);
      const access = await accessFor(connection, command.uid, { installation: installationOf(command) });
      if (access.refusal) return deny(access.refusal, { ...record, ownerUid: connection?.ownerUid });
      allowed = [...connectionFns.filter(fn => registered[fn].backend === connection.backend && mayUse(access, pinned.lang, fn)), ...serviceFns];
      claims = { own: connection.ownerUid, conn: command.connectionId, backend: connection.backend };
      ownerUid = connection.ownerUid;
    }
    const sessionToken = await issueToken(signer, "session", {
      sub: command.uid,
      ...claims,
      lang: pinned.lang,
      inv: command.invocationId,
      stg: stage,
      rv: plan.registryVersion,
      fns: allowed,
      cv: CONTRACT_VERSION_SCOPED,
      pld: command.admission.planDigest,
      bind: stageBinding(pinned),
      cmd: commandId,
      fg: generation,
      ...installationClaim(installationOf(command)),
    });
    await audit({ ...record, lang: pinned.lang, ...(ownerUid ? { ownerUid } : {}), planDigest: command.admission.planDigest, outcome: "allowed" });
    return { allowed, sessionToken, lang: pinned.lang, tagUrl: command.admission.stages[stage].tagUrl };
  };

  // A command's operation, checked at mint and at every step (B5 §4, §7): the
  // claims name this command, its invocation, principal and an admitted
  // stage, at the owner's current generation with a live lease; the
  // occurrence is bound, its arguments are the bound ones, and it is an
  // admitted intent's, for that intent's function, operation and scope.
  // Returns { refusal, definite? } or { command, occurrence }.
  // C5: under a v3 plan the claims name a connection only for a connection
  // scope, and it must be the command's; the occurrence's scope is the
  // intent's, static, or the item reserved for it (bound). The result names
  // the scope the token selects (`scope`).
  const commandOperation = async ({ claims, stage, occurrenceId, fn, op, argsDigest }) => {
    if (!commands || !commandRecords) return { refusal: "unavailable" };
    const command = typeof claims.cmd === "string" && COMMAND_ID_RE.test(claims.cmd) ? await commands.get(claims.cmd) : null;
    const v3 = claims.cv === CONTRACT_VERSION_SCOPED;
    const sameConnection = v3 ? (claims.conn === undefined || command?.connectionId === claims.conn) : command?.connectionId === claims.conn;
    if (!command || command.invocationId !== claims.inv || command.uid !== claims.sub || !sameConnection) return { refusal: "plan-binding-mismatch" };
    if (v3 !== (command.admission?.contractVersion === CONTRACT_VERSION_SCOPED)) return { refusal: "plan-binding-mismatch" };
    const fenced = ownerRefusal(command, { generation: claims.fg, now: now() });
    if (fenced) return { refusal: fenced };
    const admitted = command.admission?.stages?.[stage];
    if (command.phase !== "admitted" || !admitted || command.admission.planDigest !== claims.pld) return { refusal: "plan-binding-mismatch" };
    const occurrence = await commandRecords.getOccurrence(command.commandId, stage, occurrenceId);
    if (!occurrence) return { refusal: "occurrence-not-bound", command };
    const intent = admitted.intents.find(i => i.id === occurrence.intentId);
    const runtime = occurrenceId.startsWith(RUNTIME_PREFIX);
    const encoded = runtime ? occurrenceId === runtimeOccurrenceId(occurrence.intentId, occurrence.expansionKey) : (intent?.occurrences ?? []).includes(occurrenceId);
    if (!intent || !encoded) return { refusal: "occurrence-mismatch", definite: true, command, occurrence };
    if (intent.fn !== fn || intent.op !== op) return { refusal: "intent-mismatch", definite: true, command, occurrence };
    // The scope this occurrence acts on.
    const declared = admittedScope(intent);
    let scope;
    if (declared?.kind === "item") {
      const itemId = declared.id ?? occurrence.item ?? null;
      if (!itemId) return { refusal: "occurrence-not-reserved", command, occurrence };
      // `reservedPublic`: whether the reservation counted it under the
      // public-capture exception (3c), absent before a reservation.
      scope = { kind: "item", id: itemId, ...(typeof occurrence.publicCapture === "boolean" ? { reservedPublic: occurrence.publicCapture } : {}) };
    } else {
      if (declared && declared.id !== claims.conn) return { refusal: "intent-mismatch", definite: true, command, occurrence };
      if (claims.conn === undefined) return { refusal: "plan-binding-mismatch", command, occurrence };
      scope = { kind: "connection", id: claims.conn };
    }
    if (occurrence.argd !== argsDigest) return { refusal: "args-mismatch", definite: true, command, occurrence };
    // A repair's token, only while it holds the occurrence's ledger entry
    // (B6 decision 4): one claim, one repair's mints.
    if (command.kind === "repair") {
      const entry = (await commandRecords.listLedger(command.repairOf)).find(e => e.stage === stage && e.occurrenceId === occurrenceId);
      if (entry?.status !== "pending" || entry.repairId !== command.commandId) return { refusal: "occurrence-not-claimed", command, occurrence };
    }
    // D-3: a scoped command's effect, only for an operation its scope (a
    // repair's own) allows and only before its deadline, at every mint and
    // every authorize-execution. Definite, so a mint's refusal goes through
    // settleRefusal: a receipt decides, and nothing is recorded while any
    // earlier token can still be used.
    if (command.serviceScope) {
      if (!command.serviceScope.actions.includes(op)) return { refusal: "service-scope-exceeded", definite: true, command, occurrence };
      if (deadlinePassed(command.deadline, now())) return { refusal: "admission-deadline-passed", definite: true, command, occurrence };
    }
    return { command, occurrence, scope };
  };

  // A definite refusal of a command's occurrence, from its current owner, is
  // recorded `failed` only when no attempt wrote or can still write (B5 §7):
  // a receipt decides if there is one; otherwise every token ever issued for
  // it must be past use. Anything unsure records nothing: the sweeper comes
  // back. Never throws: the refusal itself is what the caller gets.
  const settleRefusal = async ({ command, generation, stage, occurrenceId, occurrence, reason }) => {
    if (!brokerReceipts || !occurrence) return;
    const opid = `${command.invocationId}/${stage}/${occurrenceId}`;
    try {
      const read = await brokerReceipts({ invocationId: command.invocationId, operationIds: [opid] });
      if ((read.operations ?? []).length) {
        await commandRecords.recordFromReceipts({ commandId: command.commandId, generation, operations: read.operations });
        return;
      }
      // Read the time after the receipts: a claim made since then needed a
      // token that is still usable now, and that keeps this from recording.
      const usable = (occurrence.minted ?? []).some(m => m.exp * 1000 + COMMAND_SETTLE_GRACE_MS > now());
      if (usable) return;
      await commandRecords.recordRefusal({ commandId: command.commandId, generation, stage, occurrenceId, reason });
    } catch {
      // Unsure (Broker unreachable, or the owner changed): record nothing.
    }
  };

  // A command stage's compiler binds its occurrences and records its
  // observations (B5 §4, §5) under the stage's session: the session names the
  // command, the owner's generation and the stage, and the records fence the
  // write to that owner. Only the stage's own language may.
  const commandSessionClaims = async ({ caller, sessionToken, record }) => {
    let session;
    try {
      ({ claims: session } = await verifyToken(jwks, "session", sessionToken));
    } catch {
      return { refusal: await deny("bad-session", record) };
    }
    Object.assign(record, { uid: session.sub, lang: session.lang, invocationId: session.inv, stage: session.stg, connectionId: session.conn });
    if (caller?.role !== "compiler" || !caller.lang || caller.lang !== session.lang) return { refusal: await deny("caller-language-mismatch", record) };
    if (session.cmd === undefined || !Number.isInteger(session.fg)) return { refusal: await deny("command-claims-required", record) };
    if (!commands || !commandRecords) return { refusal: await deny("unavailable", record) };
    // I2.2: the session's installation is its command's, registered now.
    const tokenRefusal = installationRefusal(session, await tokenRecord(session));
    if (tokenRefusal) return { refusal: await deny(tokenRefusal === "mismatch" ? "bad-session" : tokenRefusal, record) };
    return { session };
  };
  const commandBind = async ({ caller, sessionToken, occurrenceId, intentId, expansionKey = null, args, argd, observations = [] }) => {
    const record = { event: "command-bind", callerRole: caller?.role };
    const { session } = await commandSessionClaims({ caller, sessionToken, record });
    try {
      const out = await commandRecords.bindOccurrence({ commandId: session.cmd, generation: session.fg, stage: session.stg, occurrenceId, intentId, expansionKey, args, argd, observations });
      // A refused bind was recorded; it is answered as the refusal it is.
      if (out?.refused) throw new PolicyDenied(out.refused);
      return out;
    } catch (e) {
      if (e instanceof CommandRefused) throw new PolicyDenied(e.reason);
      throw e;
    }
  };
  // C5 (decision 9): a capture's reservation and staging, by the stage's
  // compiler under its v3 command session, before it binds and invokes.
  //   reserve(occurrenceId, intentId, expansionKey?, item?) -> { item,
  //     captureSequence, publicCapture, staged: { sha256, size } | null }
  //     An item-scoped intent's occurrence. A static item is the intent's; a
  //     bound one arrives here and is authorized now (decision 1): a definite
  //     refusal is recorded on the occurrence. The reservation takes the
  //     item's next capture sequence and, for a public capture by anyone but
  //     the owner, its place in the hourly limit (`rate-limited`, 429, with
  //     when to retry). A repeat answers the reservation as it stands.
  //   stage(occurrenceId, png) -> { item, captureSequence, sha256, size }
  //     The rendered bytes, created once in the staging bucket at the
  //     operation id's own name; if they are already there (a lost
  //     acknowledgment, or a stale worker that won the race), those bytes are
  //     adopted. Then reserved -> staged, once, fenced to the owner.
  const reservationClaims = async ({ caller, sessionToken, record }) => {
    const { session } = await commandSessionClaims({ caller, sessionToken, record });
    if (session.cv !== CONTRACT_VERSION_SCOPED) return { refusal: await deny("plan-binding-mismatch", record) };
    const command = await commands.get(session.cmd);
    if (!command || command.invocationId !== session.inv || command.uid !== session.sub || command.phase !== "admitted" || command.admission?.planDigest !== session.pld) {
      return { refusal: await deny("plan-binding-mismatch", record) };
    }
    // Fenced at every call, a repeat included: a stale worker is refused,
    // and the new owner continues from the recorded state.
    const fenced = ownerRefusal(command, { generation: session.fg, now: now() });
    if (fenced) return { refusal: await deny(fenced, { ...record, commandId: session.cmd }) };
    return { session, command };
  };
  const recordsDenied = (e, record) => {
    if (e instanceof CommandRefused) {
      const retryAfter = typeof e.detail?.retryAfter === "number" ? e.detail.retryAfter : undefined;
      return deny(e.reason, record, { retryAfter });
    }
    throw e;
  };
  const commandReserve = async ({ caller, sessionToken, occurrenceId, intentId, expansionKey = null, item = null }) => {
    const record = { event: "command-reserve", callerRole: caller?.role };
    const { session, command } = await reservationClaims({ caller, sessionToken, record });
    Object.assign(record, { commandId: session.cmd });
    if (typeof occurrenceId !== "string" || typeof intentId !== "string") return deny("bad-request", record);
    const existing = await commandRecords.getReservation(session.cmd, session.stg, occurrenceId);
    if (existing) {
      if (existing.intentId !== intentId || (item !== null && existing.item !== item)) return deny("binding-mismatch", record);
      // Recovery's render grant: fresh, and only after the item is checked
      // again (the owner and fencing were just checked by reservationClaims),
      // against the task this reservation pinned, never a new one.
      if (typeof existing.renderTask === "string" && existing.state !== "staged") {
        Object.assign(record, { itemId: existing.item });
        // A finished command renders nothing more.
        if (command.status !== "pending") return deny("command-finished", record);
        const access = await itemAccess(itemAuthorityFor(installationOf(command)), { itemId: existing.item, uid: command.uid, lang: session.lang, fn: intentFn(command, session.stg, intentId) });
        if (access.refusal === "item-authority-unavailable") return unavailable(access.refusal, record);
        // Definite: the occurrence fails, as a refused bind does.
        const failOccurrence = reason => commandRecords.recordRefusal({ commandId: session.cmd, generation: session.fg, stage: session.stg, occurrenceId, reason }).catch(() => {});
        if (access.refusal) {
          await failOccurrence(access.refusal);
          return deny(access.refusal, record);
        }
        if (!access.owner) {
          await failOccurrence("not-owner");
          return deny("not-owner", record);
        }
        if (access.taskId !== existing.renderTask) {
          await failOccurrence("render-target-changed");
          return deny("render-target-changed", record);
        }
        return grantIfCurrent({ session, occurrenceId, pinned: existing, record });
      }
      return reservationAnswer(existing);
    }
    const intent = (command.admission.stages?.[session.stg]?.intents ?? []).find(i => i.id === intentId);
    const scope = admittedScope(intent);
    if (!intent || scope?.kind !== "item") return deny("intent-mismatch", record);
    if (scope.id !== undefined && item !== null && item !== scope.id) return deny("intent-mismatch", record);
    const itemId = scope.id ?? item;
    if (typeof itemId !== "string" || !ITEM_ID_RE.test(itemId)) return deny("bad-request", record);
    Object.assign(record, { itemId });
    const access = await itemAccess(itemAuthorityFor(installationOf(command)), { itemId, uid: command.uid, lang: session.lang, fn: intent.fn });
    if (access.refusal === "item-authority-unavailable") return unavailable(access.refusal, record);
    if (access.refusal) {
      // Definite: the occurrence fails, as a refused bind does.
      await commandRecords.recordRefusal({ commandId: session.cmd, generation: session.fg, stage: session.stg, occurrenceId, reason: access.refusal }).catch(() => {});
      return deny(access.refusal, record);
    }
    const publicCapture = access.publicCapture === true;
    // A private item (only its owner reaches here with one) is rendered under
    // a grant pinned to the task the authority resolved now. A public item
    // renders without one.
    const renderTask = access.owner && !access.isPublic ? access.taskId : null;
    if (access.owner && !access.isPublic && !renderTask) {
      await commandRecords.recordRefusal({ commandId: session.cmd, generation: session.fg, stage: session.stg, occurrenceId, reason: "render-target-missing" }).catch(() => {});
      return deny("render-target-missing", record);
    }
    let reservation;
    try {
      reservation = await commandRecords.reserve({ commandId: session.cmd, generation: session.fg, stage: session.stg, occurrenceId, intentId, expansionKey, item: itemId, publicCapture, renderTask, limit: publicCaptureLimit.perWindow, windowMs: publicCaptureLimit.windowMs });
    } catch (e) {
      return recordsDenied(e, { ...record, publicCapture });
    }
    // A concurrent reservation won: it is answered as a repeat is.
    if (reservation.reused) return commandReserve({ caller, sessionToken, occurrenceId, intentId, expansionKey, item });
    await audit({ ...record, publicCapture, provenance: command.uid === ANONYMOUS_SUBJECT ? "anonymous" : "user", outcome: "allowed" });
    if (typeof reservation.renderTask !== "string") return reservationAnswer(reservation);
    return grantIfCurrent({ session, occurrenceId, pinned: reservation, record });
  };
  // The owner's reviews of #407: a grant leaves Policy only once its issuance
  // is recorded, in one fenced transaction (records.recordRenderGrant) that
  // decides it against the command and reservation as they stand at commit:
  // the command still pending and still owned by this session's generation,
  // the reservation still unstaged with the same item and pinned task. The
  // token is signed first, from the reservation's fixed fields, so its id can
  // be recorded; a refused or staged decision discards it.
  const grantIfCurrent = async ({ session, occurrenceId, pinned, record }) => {
    const token = await issueToken(signer, "render", { sub: session.sub, itm: pinned.item, tsk: pinned.renderTask, cmd: session.cmd, fg: session.fg, stg: session.stg, occ: occurrenceId, cseq: pinned.captureSequence, ...installationClaim(claimedInstallation(session)) });
    const { jti, exp } = decodeJwt(token);
    let decided;
    try {
      decided = await commandRecords.recordRenderGrant({ commandId: session.cmd, generation: session.fg, stage: session.stg, occurrenceId, item: pinned.item, renderTask: pinned.renderTask, jti, exp });
    } catch (e) {
      return recordsDenied(e, record);
    }
    // Staged meanwhile: nothing is rendered again, and the token is dropped.
    if (!decided.granted) return reservationAnswer(decided.reservation);
    // The audit names the grant, never carries it.
    await audit({ ...record, event: "render-grant", itemId: pinned.item, renderGrant: { jti, exp }, outcome: "allowed" });
    return reservationAnswer(decided.reservation, { token, expiresAt: Number(exp) * 1000 });
  };
  const intentFn = (command, stage, intentId) => (command.admission.stages?.[stage]?.intents ?? []).find(i => i.id === intentId)?.fn;
  const reservationAnswer = (r, grant = null) => ({
    item: r.item,
    captureSequence: r.captureSequence,
    publicCapture: r.publicCapture === true,
    staged: r.state === "staged" ? { sha256: r.sha256, size: r.size } : null,
    ...(grant ? { renderGrant: grant } : {}),
  });
  const commandStage = async ({ caller, sessionToken, occurrenceId, png }) => {
    const record = { event: "command-stage", callerRole: caller?.role };
    const { session } = await reservationClaims({ caller, sessionToken, record });
    Object.assign(record, { commandId: session.cmd });
    if (!staging) return unavailable("unavailable", record);
    if (typeof occurrenceId !== "string" || typeof png !== "string") return deny("bad-request", record);
    const reservation = await commandRecords.getReservation(session.cmd, session.stg, occurrenceId);
    if (!reservation) return deny("occurrence-not-reserved", record);
    Object.assign(record, { itemId: reservation.item });
    if (reservation.state === "staged") return stagedAnswer(reservation);
    const rendered = new Uint8Array(Buffer.from(png, "base64"));
    if (rendered.length === 0 || rendered.length > MAX_STAGED_BYTES || !isPng(rendered)) return deny("payload-rejected", record);
    const name = stagedName({ commandId: session.cmd, stage: session.stg, occurrenceId });
    // Create once; whatever is already there was staged first, and stands.
    let bytes = rendered;
    let created;
    try {
      created = await staging.create(name, rendered);
    } catch {
      created = { created: false };
    }
    if (!created.created) {
      let existing;
      try {
        existing = await staging.read(name);
      } catch {
        existing = null;
      }
      if (!existing) return unavailable("unavailable", record);
      bytes = existing;
    }
    let staged;
    try {
      staged = await commandRecords.markStaged({ commandId: session.cmd, generation: session.fg, stage: session.stg, occurrenceId, sha256: sha256Hex(bytes), size: bytes.length, object: name });
    } catch (e) {
      return recordsDenied(e, record);
    }
    await audit({ ...record, outcome: "allowed" });
    return stagedAnswer(staged);
  };
  const stagedAnswer = r => ({ item: r.item, captureSequence: r.captureSequence, sha256: r.sha256, size: r.size });
  const commandObserve = async ({ caller, sessionToken, key, text = undefined }) => {
    const record = { event: "command-observe", callerRole: caller?.role };
    const { session } = await commandSessionClaims({ caller, sessionToken, record });
    try {
      return await commandRecords.observation({ commandId: session.cmd, generation: session.fg, stage: session.stg, key, text });
    } catch (e) {
      if (e instanceof CommandRefused) throw new PolicyDenied(e.reason);
      throw e;
    }
  };

  // Is this invocation a command's (D2a)? Then its tokens must say so.
  const isCommandInvocation = async invocationId => isId(invocationId) && (await invocations.get(invocationId))?.protocol === "command";

  // Recovery (B5 §7): the commands whose owner stopped, for the gateway's
  // sweeper to take over. Service only. Each is named with the generation a
  // takeover must name; the takeover itself is the lease's compare-and-set.
  const MAX_DUE = 50;
  // `recording` is the sweeping worker's capability (B6 slice 2): without it,
  // a command admitted as recording is neither listed nor counted toward the
  // limit, since its takeover would be refused.
  const dueCommands = async ({ caller, limit = 20, recording = 0, repairs = 0, scopes = 0, installations: workerInstallations = 0, serviceScopes = 0 }) => {
    const record = { event: "command-sweep", callerRole: caller?.role };
    if (!commands) return deny("unavailable", record);
    if (caller?.role !== "gateway") return deny("caller-not-entry-point", record);
    if (!Number.isInteger(limit) || limit < 1 || limit > MAX_DUE) return deny("bad-request", record);
    if (recording !== 0 && recording !== 1) return deny("bad-request", record);
    if (repairs !== 0 && repairs !== 1) return deny("bad-request", record);
    if (scopes !== 0 && scopes !== 1) return deny("bad-request", record);
    if (workerInstallations !== 0 && workerInstallations !== 1) return deny("bad-request", record);
    if (serviceScopes !== 0 && serviceScopes !== 1) return deny("bad-request", record);
    // Not a withdrawn installation's: it waits, unchanged (I2.1). The store
    // applies this before its limit, so withdrawn commands never crowd out
    // registered ones.
    const eligible = c => installations.registered(installationOf(c));
    const due = await commands.listDue({ now: now(), limit, recording, repairs, scopes, installations: workerInstallations, serviceScopes, eligible });
    return { commands: due.map(c => ({ commandId: c.commandId, generation: c.owner.generation, status: c.status, publication: c.publication?.state ?? "none" })) };
  };

  // A command's summary: for the gateway itself, or for the signed-in user
  // whose command it is.
  // I2.1: a user's read, or an attested one, only within its installation.
  const getCommand = async ({ caller, user = null, commandId, installation = GRAFFITICODE, attested = false }) => {
    const record = { event: "command-read", uid: user?.uid, callerRole: caller?.role };
    if (!commands) return deny("unavailable", record);
    if (caller?.role !== "gateway") return deny("caller-not-entry-point", record);
    if (typeof commandId !== "string" || !COMMAND_ID_RE.test(commandId)) return deny("bad-request", record);
    const command = await commands.get(commandId);
    if (!command) return deny("command-not-found", record);
    if (user && user.uid !== command.uid) return deny("command-not-found", record);
    if ((user || attested) && !belongsTo(command, installation)) return deny("command-not-found", { ...record, installation });
    return commandSummary(command);
  };

  // The invocation comes only from a policy-issued invocation token for this
  // connection, never from the compiler's own say-so.
  const invocationClaims = async ({ invocationToken, connectionId }) => {
    try {
      const { claims } = await verifyToken(jwks, "invocation", invocationToken);
      return claims.conn === connectionId && isId(claims.inv) && typeof claims.sub === "string" ? claims : null;
    } catch {
      return null;
    }
  };

  // Live state of a publication, checked at publishing, at every view and at
  // every mint. Owner-only: the publisher must own the connection, and it must
  // be active. Returns { refusal } or { publication, connection }.
  // I2.2: `installation`, when given, is the installation asking: another
  // installation's publication reads as not found (owner decision 2). The
  // connection must be the publication's own installation's, and registered.
  const publicationState = async (publicationId, { publisherUid, connectionId, lang, installation }: { publisherUid?: string, connectionId?: string, lang?: string, installation?: string } = {}) => {
    const publication = isId(publicationId) ? await publications.get(publicationId) : null;
    if (!publication) return { refusal: "publication-not-found" };
    if (installation !== undefined && !belongsTo(publication, installation)) return { refusal: "publication-not-found" };
    if ((publisherUid !== undefined && publication.publisherUid !== publisherUid) ||
        (connectionId !== undefined && publication.connectionId !== connectionId) ||
        (lang !== undefined && publication.lang !== lang)) {
      return { refusal: "publication-mismatch" };
    }
    const connection = await connections.get(publication.connectionId);
    const access = await accessFor(connection, publication.publisherUid, { ownerUid: publication.ownerUid, installation: installationOf(publication) });
    if (access.refusal) return { refusal: access.refusal };
    // Only the owner publishes; a grant never includes publishing.
    if (access.grant) return { refusal: "publish-not-granted" };
    return { publication, connection, access };
  };

  // Publishing: the gateway has checked that the artifact is this user's
  // current result for the task and connection; policy checks the authority.
  // I2.2: a publication is its connection's installation's, which is the
  // publishing installation's: it is tagged with it, and served only there
  // (owner decision 2).
  const createPublication = async ({ caller, user, connectionId, taskId, lang, artifactInvocationId, installation = GRAFFITICODE }) => {
    const record = { event: "publication-create", uid: user?.uid, connectionId, lang, callerRole: caller?.role };
    if (caller?.role !== "gateway") return deny("caller-not-entry-point", record);
    if (!user?.uid) return deny("no-user", record);
    if (!isId(connectionId) || !isTaskId(taskId) || !isLang(lang) || !isId(artifactInvocationId)) {
      return deny("bad-request", record);
    }
    const connection = await connections.get(connectionId);
    const access = await accessFor(connection, user.uid, { installation });
    if (access.refusal) return deny(access.refusal, { ...record, ownerUid: connection?.ownerUid });
    // Published views spend the owner's credential on viewers the owner never
    // named, so a recipient needs a grant that says so.
    if (access.grant) return deny("publish-not-granted", { ...record, ownerUid: connection.ownerUid });
    const publication = await publications.create({
      publicationId: newPublicationId(),
      publisherUid: user.uid,
      ownerUid: connection.ownerUid,
      connectionId,
      lang,
      taskId,
      artifactInvocationId,
      createdAt: new Date().toISOString(),
      ...installationTag(installation),
    });
    await audit({ ...record, ownerUid: connection.ownerUid, publicationId: publication.publicationId, outcome: "allowed" });
    return { publicationId: publication.publicationId };
  };

  const deletePublication = async ({ caller, user, publicationId, installation = GRAFFITICODE }) => {
    const record = { event: "publication-delete", uid: user?.uid, callerRole: caller?.role };
    if (caller?.role !== "gateway") return deny("caller-not-entry-point", record);
    if (!user?.uid) return deny("no-user", record);
    const publication = isId(publicationId) ? await publications.get(publicationId) : null;
    // Another installation's reads as not found (I2.2).
    if (!publication || !belongsTo(publication, installation)) return deny("publication-not-found", record);
    if (publication.publisherUid !== user.uid) return deny("not-publisher", record);
    await publications.delete(publicationId);
    await audit({ ...record, connectionId: publication.connectionId, publicationId: publication.publicationId, outcome: "allowed" });
    return { publicationId, deleted: true };
  };

  // A view of a published item: no user. Policy re-checks the publication
  // live and issues an invocation token bound to the publisher and marked with
  // the publication, which confines its session to viewSafe functions.
  const authorizeView = async ({ caller, publicationId, installation = GRAFFITICODE }) => {
    const record = { event: "publication-view", callerRole: caller?.role };
    if (caller?.role !== "gateway") return deny("caller-not-entry-point", record);
    // Only through the publishing installation's frontend (owner decision
    // 2): another installation's view reads as not found.
    const state = await publicationState(publicationId, { installation });
    if (state.refusal) return deny(state.refusal, record);
    const { publication } = state;
    const { invocationId, seq } = await invocations.allocate({
      uid: publication.publisherUid,
      connectionId: publication.connectionId,
      taskId: publication.taskId,
      inputDigest: VIEW_INPUT,
      idempotencyKey: `view.${publication.publicationId}`,
      installation: installationOf(publication),
    });
    const invocationToken = await issueToken(signer, "invocation", {
      sub: publication.publisherUid,
      conn: publication.connectionId,
      inv: invocationId,
      seq,
      pub: publication.publicationId,
      ...installationClaim(installationOf(publication)),
    });
    await audit({ ...record, uid: publication.publisherUid, connectionId: publication.connectionId, publicationId: publication.publicationId, outcome: "allowed" });
    const { publisherUid, connectionId, lang, taskId, artifactInvocationId } = publication;
    return { invocationToken, publisherUid, connectionId, lang, taskId, artifactInvocationId };
  };

  // A publication session: the publisher's authority, confined to viewSafe
  // functions.
  const publicationSnapshot = async ({ record, claims, lang, connectionId, fns, stage }) => {
    const state = await publicationState(claims.pub, { publisherUid: claims.sub, connectionId, lang, installation: claimedInstallation(claims) });
    if (state.refusal) return deny(state.refusal, record);
    const { connection, access } = state;
    const registered = protectedFunctionsForLang(lang) || {};
    const viewSafe = new Set(viewSafeFunctionsForLang(lang));
    const allowed = [...new Set<string>(fns)].filter(fn =>
      viewSafe.has(fn) && registered[fn].backend === connection.backend && mayUse(access, lang, fn));
    const sessionToken = await issueToken(signer, "session", {
      sub: claims.sub,
      own: connection.ownerUid,
      conn: connectionId,
      backend: connection.backend,
      lang,
      inv: claims.inv,
      stg: stage,
      pub: claims.pub,
      rv: registryVersion,
      fns: allowed,
      // A publication's v2 binding is the publication itself (`pub`).
      cv: CONTRACT_VERSION,
      ...installationClaim(claimedInstallation(claims)),
    });
    await audit({ ...record, uid: claims.sub, ownerUid: connection.ownerUid, outcome: "allowed", reason: "publication" });
    return { allowed, sessionToken };
  };

  // Why an unbound user-provenance proof can't run (W4), or null: a marked
  // invocation runs only under its plan, whatever the minimum (plan-required);
  // from minimum 2, an unmarked one, started before the cutover, can't be
  // resumed at all (invocation-incompatible: a new run is needed).
  const planRefusal = async invocationId => {
    const invocation = isId(invocationId) ? await invocations.get?.(invocationId) : null;
    if (invocation?.contract === 2) return "plan-required";
    return minContractVersion >= 2 ? "invocation-incompatible" : null;
  };
  // Is the pinned revision still runnable? Read live: retirement blocks it
  // from `retiring` on.
  const revisionAvailable = async (lang, revision) => {
    if (!approvals) return false;
    const record = await approvals.current(lang, revision);
    return record?.status === "approved";
  };
  // A user-provenance session's plan binding: the admission token, the plan
  // it names, and the stage this compiler is executing, which must match what
  // the compiler reports about itself. Returns { refusal } or { plan, stage }.
  const planBinding = async ({ admissionToken, invocationId, uid, connectionId, lang, stage, manifest, installation }) => {
    let claims;
    try {
      ({ claims } = await verifyToken(jwks, "admission", admissionToken));
    } catch {
      return { refusal: "bad-token" };
    }
    // I2.2: issued for this invocation's installation.
    if (claimedInstallation(claims) !== installation) return { refusal: "bad-token" };
    if (claims.cv !== CONTRACT_VERSION || claims.inv !== invocationId || claims.sub !== uid || claims.conn !== connectionId) {
      return { refusal: "plan-binding-mismatch" };
    }
    const plan = await invocations.getPlan(claims.pld);
    const pinned = plan?.stages?.find(s => s.stage === stage);
    if (!plan || plan.invocationId !== invocationId || !pinned || pinned.lang !== lang) return { refusal: "plan-binding-mismatch" };
    if (manifestProblems(manifest, stage).length || !sameStage(manifest, pinned)) return { refusal: "plan-binding-mismatch" };
    if (!(await revisionAvailable(lang, pinned.revision))) return { refusal: "pinned-revision-unavailable" };
    // A plan keeps the registry version it was admitted under (P1b). Once
    // that version leaves the window nothing new executes under it, but a
    // retry may still recover its writes' recorded outcomes: replay only.
    return { planDigest: claims.pld, stage: pinned, registryVersion: plan.registryVersion, replayOnly: !acceptedRegistry(plan.registryVersion) };
  };

  const snapshot = async ({ caller, user, lang, connectionId, fns, invocationToken, stage, admissionToken = null, manifest = null }) => {
    const record = { event: "snapshot", uid: user?.uid, lang, connectionId, registryVersion, callerRole: caller?.role };
    // The user is verified; the connection is checked against it below, as
    // for anyone.
    await requireProtectedExecution(record, { uid: user?.uid, connectionId });
    if (caller?.role !== "compiler" || !caller.lang || caller.lang !== lang) return deny("caller-language-mismatch", record);
    if (!isId(connectionId) || typeof invocationToken !== "string" || !isId(stage)) return deny("bad-request", record);
    if (!Array.isArray(fns) || !fns.every(f => typeof f === "string")) return deny("bad-request", record);
    const claims = await invocationClaims({ invocationToken, connectionId });
    if (!claims) return deny("bad-invocation", record);
    // I2.2: the token's installation is its invocation's, registered now.
    const invocation = isId(claims.inv) ? await invocations.get(claims.inv) : null;
    const tokenRefusal = installationRefusal(claims, invocation);
    if (tokenRefusal) return deny(tokenRefusal === "mismatch" ? "bad-invocation" : tokenRefusal, record);
    // With no record (installationRefusal allows that only unclaimed), the
    // claim's: Graffiticode.
    const tokenInstallation = invocation ? installationOf(invocation) : claimedInstallation(claims);
    if (claims.pub) return publicationSnapshot({ record, claims, lang, connectionId, fns, stage });
    if (!user?.uid) return deny("no-user", record);
    if (claims.sub !== user.uid) return deny("bad-invocation", record);
    const invocationId = claims.inv;
    // From here the invocation is verified: its id and the compiler's stage.
    Object.assign(record, { invocationId, stage });

    // A read signs stored data only. Like a publication, its session is
    // confined to view-safe functions; it cannot authorize another save.
    const reading = stage === "read" && admissionToken === null;
    const viewSafe = reading ? new Set(viewSafeFunctionsForLang(lang)) : null;
    // Executing a program requires its admitted plan. An unmarked
    // invocation keeps the per-stage path (v1) until the cutover.
    let bound = null;
    if (admissionToken !== null) {
      if (typeof admissionToken !== "string") return deny("bad-request", record);
      bound = await planBinding({ admissionToken, invocationId, uid: user.uid, connectionId, lang, stage, manifest, installation: tokenInstallation });
      if (bound.refusal) return deny(bound.refusal, record);
      Object.assign(record, { planDigest: bound.planDigest });
    } else if (!reading) {
      const refusal = await planRefusal(invocationId);
      if (refusal) return deny(refusal, record);
    }

    // The invocation token binds this connection, and its invocation was
    // allocated only for the connection's own installation, which must
    // still be registered (I2.1; accessFor).
    const connection = await connections.get(connectionId);
    const access = await accessFor(connection, user.uid, { installation: null });
    if (access.refusal) return deny(access.refusal, { ...record, ownerUid: connection?.ownerUid });

    // The owner holds every registered function of this language that runs
    // against this connection's backend (or those their own list names); a
    // recipient, the delegable ones their
    // grant names. A write runs whenever the program calls it; its identity is
    // the invocation's.
    const registered = protectedFunctionsForLang(lang) || {};
    // Under a plan a snapshot may only narrow it: never a function the plan
    // didn't admit for this stage.
    const admitted = bound ? new Set(bound.stage.requiredFunctions) : null;
    // A replay-only session (P1b) recovers recorded writes: only a write has
    // a receipt to return, so only writes are in it.
    const replayOnly = Boolean(bound?.replayOnly);
    const allowed = [...new Set(fns)].filter(fn => {
      const spec = Object.prototype.hasOwnProperty.call(registered, fn) ? registered[fn] : null;
      return Boolean(spec && spec.backend === connection.backend && mayUse(access, lang, fn) && (!admitted || admitted.has(fn)) && (!viewSafe || viewSafe.has(fn)) &&
        (!replayOnly || spec.kind === "write"));
    });

    const sessionToken = await issueToken(signer, "session", {
      sub: user.uid,
      own: connection.ownerUid,
      conn: connectionId,
      backend: connection.backend,
      lang,
      inv: invocationId,
      stg: stage,
      rv: bound ? bound.registryVersion : registryVersion,
      fns: allowed,
      ...(bound ? { cv: CONTRACT_VERSION, pld: bound.planDigest, bind: stageBinding(bound.stage) } : { cv: reading ? CONTRACT_VERSION : 1 }),
      ...(replayOnly ? { rpl: true } : {}),
      ...installationClaim(tokenInstallation),
    });
    await audit({ ...record, ownerUid: connection.ownerUid, outcome: "allowed", ...(replayOnly ? { reason: "replay-only" } : {}) });
    return { allowed, sessionToken };
  };

  // The one backend a language's system-preview functions run against, or
  // null when there are none (or, defensively, more than one).
  const systemPreviewBackend = lang => {
    const registered = protectedFunctionsForLang(lang) || {};
    const backends = new Set(systemPreviewFunctionsForLang(lang).map(fn => registered[fn].backend));
    return backends.size === 1 ? [...backends][0] : null;
  };
  const systemConnectionFor = backend =>
    backend && Object.prototype.hasOwnProperty.call(systemConnections, backend) ? systemConnections[backend] : null;
  // Live state of a system connection: still the one configured for its
  // backend, present, active, same backend, same owner.
  const systemConnectionRefusal = async ({ connectionId, backend, ownerUid }: { connectionId: string, backend: string, ownerUid?: string }) => {
    if (systemConnectionFor(backend) !== connectionId) return { refusal: "not-system-connection" };
    const connection = await connections.get(connectionId);
    if (!connection) return { refusal: "connection-not-found" };
    if (connection.status !== "active") return { refusal: "connection-disabled" };
    if (connection.backend !== backend) return { refusal: "backend-changed" };
    if (ownerUid !== undefined && connection.ownerUid !== ownerUid) return { refusal: "owner-changed" };
    return { connection };
  };

  // A compile with no user connection: the compiler asks for a session on
  // the system connection. No user, no invocation; the session carries only
  // the system-preview functions and is marked `sys`, which mint confines to
  // them.
  //
  // I3p: the installation it is for comes only from a preview context, the
  // token the gateway got for it (issuePreviewContext), which the language
  // server carries. Nothing the compiler says, and nothing in a body, names
  // one. Without a context it is Graffiticode's only while leniency lasts
  // (I-8); with one, it must verify, be for this language, and name an
  // installation that is registered. Only Graffiticode has a system
  // connection (decision 3), so any other installation is refused
  // `no-system-connection`.
  const previewSession = async ({ caller, lang, previewContext = null }) => {
    const record: Record<string, unknown> = { event: "preview-session", lang, registryVersion, callerRole: caller?.role };
    await requireProtectedExecution(record);
    if (caller?.role !== "compiler" || !caller.lang || caller.lang !== lang) return deny("caller-language-mismatch", record);
    if (!isLang(lang)) return deny("bad-request", record);
    let installation = GRAFFITICODE;
    if (previewContext === null || previewContext === undefined || previewContext === "") {
      if (!installations.lenient) return deny("preview-context-missing", record);
    } else {
      let claims;
      try {
        ({ claims } = await verifyToken(jwks, "previewContext", previewContext));
      } catch {
        return deny("bad-preview-context", record);
      }
      if (claims.lang !== lang) return deny("bad-preview-context", record);
      installation = claimedInstallation(claims);
      record.installation = installation;
      if (!installations.registered(installation)) return deny("installation-unknown", record);
    }
    if (installation !== GRAFFITICODE) return deny("no-system-connection", record);
    const fns = systemPreviewFunctionsForLang(lang);
    const backend = systemPreviewBackend(lang);
    if (fns.length === 0 || !backend) return deny("no-system-preview-functions", record);
    const connectionId = systemConnectionFor(backend);
    if (!connectionId) return deny("no-system-connection", record);
    const state = await systemConnectionRefusal({ connectionId, backend });
    if (state.refusal) return deny(state.refusal, { ...record, connectionId });
    const { connection } = state;
    // The system session's own id: there is no gateway invocation.
    const systemInvocation = `sys-${randomUUID()}`;
    const sessionToken = await issueToken(signer, "session", {
      sub: SYSTEM_PREVIEW_SUBJECT,
      own: connection.ownerUid,
      conn: connectionId,
      backend,
      lang,
      // No invocation: signing writes nothing, so the operation id only needs
      // to be unique to this session.
      inv: systemInvocation,
      stg: "preview",
      sys: true,
      rv: registryVersion,
      fns,
      // A system session's v2 binding is the system connection itself.
      cv: CONTRACT_VERSION,
    });
    await audit({ ...record, connectionId, ownerUid: connection.ownerUid, invocationId: systemInvocation, stage: "preview", outcome: "allowed", reason: "system-preview" });
    return { allowed: fns, sessionToken };
  };

  // I3p: the gateway's preview context, for every compile it sends a
  // language with system-preview functions. It records the installation the
  // gateway attested (app.js gatewayInstallation) and the language, nothing
  // else; the decision is previewSession's.
  const issuePreviewContext = async ({ caller, lang, installation }) => {
    const record = { event: "preview-context", lang, registryVersion, callerRole: caller?.role, installation };
    if (caller?.role !== "gateway") return deny("caller-rejected", record);
    if (!isLang(lang)) return deny("bad-request", record);
    if (systemPreviewFunctionsForLang(lang).length === 0) return deny("no-system-preview-functions", record);
    const previewContext = await issueToken(signer, "previewContext", { lang, ...installationClaim(installation) });
    return { previewContext };
  };

  // A preview grant (tokens.ts `preview`): the gateway asks for one for a
  // signed-in user's view of one task chain, with that user's own token, which
  // the route verified (`uid`); the API has already read the chain under the
  // user's ACLs. It names no connection, publication, item or invocation, and
  // carries no authority Policy decides: the API reads the chain under `sub`'s
  // ACLs on each use. Audited by its id, never the grant.
  const issuePreviewGrant = async ({ caller, uid, taskId, lang, installation }) => {
    const record: Record<string, unknown> = { event: "preview-grant", lang, registryVersion, callerRole: caller?.role, installation };
    if (caller?.role !== "gateway") return deny("caller-rejected", record);
    if (typeof uid !== "string" || !uid) return deny("caller-rejected", record);
    record.uid = uid;
    if (!isTaskId(taskId) || !isLang(lang)) return deny("bad-request", record);
    const previewGrant = await issueToken(signer, "preview", { sub: uid, tsk: taskId, lang, ...installationClaim(installation) });
    const payload = JSON.parse(Buffer.from(previewGrant.split(".")[1], "base64url").toString("utf8"));
    await audit({ ...record, taskId, jti: payload.jti, outcome: "allowed", reason: "issued" });
    return { previewGrant, expiresAt: new Date(payload.exp * 1000).toISOString() };
  };

  // Is `fn` still reachable, right now, by this authority? Re-reads live
  // state on every call (spec EXEC-02, REVOKE-01): the connection, its owner
  // and backend, the grant or the owner's own restrictions, the enablement
  // gate, and the publication or system connection the authority rests on.
  // `authority` is the authority's claims with its checked provenance
  // (provenance.js): { provenance, sub, own, conn, backend, lang, pub? }.
  // Returns a refusal reason, or null.
  // Mint calls it before issuing an execution token; W2's
  // authorize-execution will call it before each effect.
  // C5 (decision 6): an item-scoped execution is re-checked by its item
  // instead, as item authority answers now (decision 3), for the token's
  // subject: the owner of a private item, or anyone under the public-capture
  // exception. Returns { refusal } or { publicCapture }.
  const liveCheck = async (authority, fn, scope = null) => {
    if (scope?.kind === "item") {
      if (authority.provenance !== "user" && authority.provenance !== "anonymous") return { refusal: "bad-provenance" };
      const access = await itemAccess(itemAuthorityFor(claimedInstallation(authority)), { itemId: scope.id, uid: authority.sub, lang: authority.lang, fn });
      if (access.refusal) return { refusal: access.refusal };
      // A capture reserved as the owner's, now only possible under the
      // exception, was never counted by the rate limit: the authority it was
      // reserved under is gone (decision 9).
      if (access.publicCapture && scope.reservedPublic === false) return { refusal: "not-owner" };
      return { publicCapture: access.publicCapture === true };
    }
    // Nothing anonymous reaches a connection.
    if (authority.provenance === "anonymous") return { refusal: "bad-provenance" };
    const refusal = await liveRefusal(authority, fn);
    return refusal ? { refusal } : {};
  };
  const liveRefusal = async (authority, fn) => {
    // A system preview session has no user and no grant: it reaches only the
    // language's system-preview functions, through the connection still
    // configured as the system connection for its backend.
    if (authority.provenance === "system") {
      if (!systemPreviewFunctionsForLang(authority.lang).includes(fn)) return "not-system-preview";
      const state = await systemConnectionRefusal({ connectionId: authority.conn, backend: authority.backend, ownerUid: authority.own });
      return state.refusal ?? null;
    }
    // A publication re-checks the publication on every call, and can only
    // ever reach viewSafe functions. Then every user check below applies to
    // its publisher as well.
    if (authority.provenance === "publication") {
      if (!viewSafeFunctionsForLang(authority.lang).includes(fn)) return "not-view-safe";
      const state = await publicationState(authority.pub, { publisherUid: authority.sub, connectionId: authority.conn, lang: authority.lang, installation: claimedInstallation(authority) });
      if (state.refusal) return state.refusal;
    }

    // A connection disabled, deleted or re-owned since the authority was
    // issued stops the next protected call.
    // The session binds the connection; its installation must still be
    // registered (I2.1; accessFor).
    const connection = await connections.get(authority.conn);
    const access = await accessFor(connection, authority.sub, { ownerUid: authority.own, installation: null });
    if (access.refusal) return access.refusal;
    if (connection.backend !== authority.backend) return "backend-changed";
    // A grant revoked or narrowed since the snapshot stops this call.
    if (!mayUse(access, authority.lang, fn)) return "not-granted";
    return null;
  };

  const mint = async ({ caller, sessionToken, fn, op, occurrenceId, argsDigest }) => {
    let session;
    try {
      ({ claims: session } = await verifyToken(jwks, "session", sessionToken));
    } catch {
      // Paused takes precedence over a bad token: say so first.
      await requireProtectedExecution({ event: "mint", fn, op });
      return deny("bad-session", { event: "mint", fn, op });
    }
    await requireProtectedExecution({ event: "mint", uid: session.sub, connectionId: session.conn, fn, op }, { uid: session.sub, connectionId: session.conn });
    const record = {
      event: "mint",
      uid: session.sub,
      ownerUid: session.own,
      lang: session.lang,
      connectionId: session.conn,
      fn,
      op,
      registryVersion: session.rv,
      // From the verified session.
      invocationId: session.inv,
      stage: session.stg,
      callerRole: caller?.role,
    };
    if (caller?.role !== "compiler" || !caller.lang || caller.lang !== session.lang) return deny("caller-language-mismatch", record);
    // I2.2: the session's installation is its record's, registered now.
    const tokenRefusal = installationRefusal(session, await tokenRecord(session));
    if (tokenRefusal) return deny(tokenRefusal === "mismatch" ? "bad-session" : tokenRefusal, record);
    // A replay-only session (P1b) mints replay tokens for writes, whatever
    // its plan's version; anything else needs a version still accepted.
    const replayOnly = session.rpl === true;
    if (replayOnly) {
      if (protectedFunctionsForLang(session.lang)?.[fn]?.kind !== "write") return deny("replay-only", record);
    } else if (!acceptedRegistry(session.rv)) {
      return deny("registry-version-changed", record);
    }
    if (!Array.isArray(session.fns) || !session.fns.includes(fn)) return deny("fn-not-in-session", record);
    if (!isOperationAllowed({ lang: session.lang, fn, op, backend: backendFor(session.lang, fn, session.backend) })) {
      return deny("operation-not-allowed", record);
    }
    if (!isId(occurrenceId) || typeof argsDigest !== "string" || !DIGEST_RE.test(argsDigest)) {
      return deny("bad-request", record);
    }
    // Which authority the session rests on; the token carries it (`prv`).
    const checked = sessionProvenance(session);
    if (checked.refusal) return deny(checked.refusal, record);
    const { provenance } = checked;
    const live = { ...record, provenance };
    const contractRefusal = await contractRefusalFor({ claims: session, provenance, fn, invocationId: session.inv, stage: session.stg, lang: session.lang });
    if (contractRefusal) return deny(contractRefusal, { ...live, planDigest: session.pld });
    // Every system-session mint takes a token, before the live reads it would
    // cost, so repeated sessions or `init`s can't multiply signatures past
    // it. Connection and publication mints are never limited.
    if (provenance === "system") {
      const taken = systemSignings.take();
      if (!taken.ok) return deny("rate-limited", live, { retryAfter: taken.retryAfter });
    }
    // A command's token (B5): its claims are mandatory and checked here, with
    // the occurrence it is for.
    let commandOp = null;
    if (session.cmd !== undefined) {
      commandOp = await commandOperation({ claims: session, stage: session.stg, occurrenceId, fn, op, argsDigest });
      if (commandOp.refusal) {
        if (commandOp.definite) await settleRefusal({ command: commandOp.command, generation: session.fg, stage: session.stg, occurrenceId, occurrence: commandOp.occurrence, reason: commandOp.refusal });
        return deny(commandOp.refusal, { ...live, commandId: session.cmd });
      }
    } else if ((provenance === "user" && await isCommandInvocation(session.inv)) || provenance === "anonymous" || session.cv === CONTRACT_VERSION_SCOPED) {
      // C5: a v3 or anonymous session is only ever a command's.
      return deny("command-claims-required", live);
    }
    const scope = commandOp?.scope ?? null;
    if (scope?.kind === "item") Object.assign(live, { itemId: scope.id });
    const liveNow = await liveCheck({ ...session, provenance }, fn, scope);
    // Item authority that can't be asked now never fails the occurrence.
    if (liveNow.refusal === "item-authority-unavailable") return unavailable(liveNow.refusal, live);
    if (liveNow.refusal) {
      if (commandOp) await settleRefusal({ command: commandOp.command, generation: session.fg, stage: session.stg, occurrenceId, occurrence: commandOp.occurrence, reason: liveNow.refusal });
      return deny(liveNow.refusal, live);
    }
    if (liveNow.publicCapture !== undefined) Object.assign(live, { publicCapture: liveNow.publicCapture });
    return issueExecution({ session, provenance, fn, op, argsDigest, occurrenceId, replayOnly, record: { ...live, planDigest: session.pld }, commandOp });
  };

  // The contract checks shared by mint and authorize-execution (W4). `claims`
  // is the verified session or execution token: its `cv` must be supported
  // and at least the minimum; a user-provenance token bound to a plan must
  // name a stored plan for this invocation whose stage `stage` is in
  // `lang`, admits `fn`, and pins a revision still runnable; an unbound
  // user-provenance token is refused when the invocation requires a plan.
  // Stored-artifact reads are confined to view-safe functions. Publication
  // and system tokens are bound by their own authority.
  // A repair runs under its own invocation, on its original's plan (B6
  // decision 7a): the token's command must be a repair, of this invocation,
  // whose original's invocation the plan was admitted for.
  const repairsUnder = async (claims, invocationId, planInvocationId) => {
    if (!commands || typeof claims.cmd !== "string" || !COMMAND_ID_RE.test(claims.cmd)) return false;
    const repair = await commands.get(claims.cmd);
    if (repair?.kind !== "repair" || repair.invocationId !== invocationId) return false;
    return (await commands.get(repair.repairOf))?.invocationId === planInvocationId;
  };
  // C5: Policy accepts contract v3 (decision 6); an anonymous token is bound
  // to its plan as a user's is.
  const POLICY_CONTRACT_VERSIONS: readonly number[] = [...SUPPORTED_CONTRACT_VERSIONS, CONTRACT_VERSION_SCOPED];
  const contractRefusalFor = async ({ claims, provenance, fn, invocationId, stage, lang }) => {
    const cv = claims.cv ?? 1;
    if (!POLICY_CONTRACT_VERSIONS.includes(cv)) return "contract-version-unsupported";
    if (cv < minContractVersion) return "contract-version-unsupported";
    if (cv === CONTRACT_VERSION_SCOPED && !claims.pld) return "plan-required";
    if (provenance !== "user" && provenance !== "anonymous") return null;
    if (!claims.pld) {
      if (stage === "read" && viewSafeFunctionsForLang(lang).includes(fn)) return null;
      return planRefusal(invocationId);
    }
    const plan = await invocations.getPlan(claims.pld);
    const pinned = plan?.stages?.find(s => s.stage === stage);
    if (!plan || !(plan.invocationId === invocationId || await repairsUnder(claims, invocationId, plan.invocationId)) || !pinned || pinned.lang !== lang || !pinned.requiredFunctions.includes(fn)) {
      return "plan-binding-mismatch";
    }
    if (claims.bind && !(claims.bind.requiredFunctions ?? []).includes(fn)) return "plan-binding-mismatch";
    if (!(await revisionAvailable(lang, pinned.revision))) return "pinned-revision-unavailable";
    return null;
  };

  const issueExecution = async ({ session, provenance, fn, op, argsDigest, occurrenceId, replayOnly = false, record, commandOp = null }) => {
    // The invocation is durable and shared by its retries, and the stage and
    // occurrence are stable within it, so a retry reaches the same receipt.
    const operationId = `${session.inv}/${session.stg}/${occurrenceId}`;
    // A replay-only session's token is a replay token: same claims, its own
    // typ, good only for returning a recorded receipt (P1b).
    // C5 (decision 6): a v3 token selects exactly one scope: its item, or
    // the session's connection. Every other token is as before.
    const itemScope = commandOp?.scope?.kind === "item" ? commandOp.scope : null;
    const executionToken = await issueToken(signer, replayOnly ? "replay" : "execution", {
      sub: session.sub,
      ...(itemScope ? { scp: { kind: "item", id: itemScope.id } } : { own: session.own, conn: session.conn, backend: session.backend }),
      lang: session.lang,
      fn,
      op,
      sid: session.jti,
      opid: operationId,
      argd: argsDigest,
      rv: session.rv,
      prv: provenance,
      ...(provenance === "publication" ? { pub: session.pub } : {}),
      // The system session's expiry, signed: Broker keeps the session's
      // signature slots until every token it can produce has expired.
      ...(provenance === "system" ? { sexp: session.exp } : {}),
      cv: session.cv ?? 1,
      ...(session.pld ? { pld: session.pld, stg: session.stg } : {}),
      ...(session.cmd !== undefined ? { cmd: session.cmd, fg: session.fg } : {}),
      // The session's installation, checked against its record at mint.
      ...installationClaim(claimedInstallation(session)),
    });
    // A command's token leaves Policy only once its jti and expiry are
    // committed to the occurrence's issuance log, by the current owner
    // (B5 §7): an empty log then proves no token ever existed.
    if (commandOp) {
      const { jti, exp } = decodeJwt(executionToken);
      try {
        await commandRecords.logIssuance({ commandId: session.cmd, generation: session.fg, stage: session.stg, occurrenceId, jti, exp });
      } catch (e) {
        if (e instanceof CommandRefused) return deny(e.reason, { ...record, commandId: session.cmd });
        throw e;
      }
    }
    await audit({ ...record, opid: operationId, outcome: "allowed", ...(replayOnly ? { reason: "replay-only" } : {}), ...(session.cmd !== undefined ? { commandId: session.cmd } : {}) });
    return { executionToken, operationId };
  };

  // Broker asks immediately before each effect: each provider request, each
  // local signature, each receipt replay (spec EXEC-02, API-02). One decision
  // authorizes one step of one operation, now; Broker never caches or reuses
  // it. `step`, `purpose` and `after` (the dispatch step taken before, or
  // null) come from Broker's own operation definition. The token is verified
  // with its execution profile (Broker's audience) on this route only.
  // `attempt` (C5 decision 5) names which attempt of a conditional step this
  // is: attempt k > 1 only of a step the registry marks conditional, k at
  // most its `attempts`, after the step itself. Absent, the first.
  const authorizeExecution = async ({ caller, executionToken, op, argsDigest, step, purpose, after = null, attempt = undefined }) => {
    // `op`, `step` and `purpose` are the request's until the token verifies;
    // the audit validators record them only if the registry knows them.
    const base = { event: "authorize-execution", op, step, purpose, ...(attempt !== undefined ? { attempt } : {}), callerRole: caller?.role };
    if (caller?.role !== "broker") return deny("caller-not-broker", base);
    let claims;
    let replayOnly = false;
    try {
      ({ claims } = await verifyToken(jwks, "execution", executionToken));
    } catch (e) {
      // A replay token (P1b) authorizes one thing: returning a write's
      // recorded receipt.
      try {
        ({ claims } = await verifyToken(jwks, "replay", executionToken));
        replayOnly = true;
      } catch {
        return deny(e?.code === "ERR_JWT_EXPIRED" ? "token-expired" : "bad-token", base);
      }
    }
    const record = {
      ...base,
      uid: claims.sub,
      ownerUid: claims.own,
      lang: claims.lang,
      connectionId: claims.conn,
      fn: claims.fn,
      registryVersion: claims.rv,
      jti: claims.jti,
      opid: claims.opid,
      provenance: claims.prv,
      ...(claims.scp ? { itemId: claims.scp.id } : {}),
      // Invocation and stage, from the verified operation id.
      ...opidParts(claims.opid),
    };
    // Paused: never authorize the next effect. A fresh read, never the cache.
    await requireProtectedExecution(record, { uid: claims.sub, connectionId: claims.conn }, { fresh: true });
    // I2.2: the token's installation is its record's, registered now.
    const tokenRefusal = installationRefusal(claims, await tokenRecord(claims));
    if (tokenRefusal) return deny(tokenRefusal === "mismatch" ? "bad-token" : tokenRefusal, record);
    // The request is for the operation the token was minted for, with its
    // arguments, under this registry.
    if (claims.op !== op) return deny("operation-mismatch", record);
    if (claims.argd !== argsDigest) return deny("args-mismatch", record);
    if (replayOnly) {
      if (purpose !== "replay" || step !== "receipt") return deny("replay-only", record);
    } else if (!acceptedRegistry(claims.rv)) {
      return deny("registry-version-changed", record);
    }
    if (!isOperationAllowed({ lang: claims.lang, fn: claims.fn, op, backend: backendFor(claims.lang, claims.fn, claims.backend) })) {
      return deny("operation-not-allowed", record);
    }
    // Checked here whatever the shared token schema still tolerates.
    const badProvenance = provenanceRefusal(claims);
    if (badProvenance) return deny(badProvenance, record);
    if (!isStepRegistered({ op, step, purpose, after, ...(attempt !== undefined ? { attempt } : {}) })) return deny("step-not-registered", record);
    // The plan, resolved from the token's own digest (W4): its invocation and
    // stage must agree with the operation id the receipt hangs off.
    const { invocationId: opInvocation, stage: opStage } = opidParts(claims.opid) as { invocationId?: string, stage?: string };
    if (claims.pld && claims.stg !== opStage) return deny("plan-binding-mismatch", { ...record, planDigest: claims.pld });
    const contractRefusal = await contractRefusalFor({ claims, provenance: claims.prv, fn: claims.fn, invocationId: opInvocation, stage: opStage, lang: claims.lang });
    if (contractRefusal) return deny(contractRefusal, { ...record, planDigest: claims.pld });
    // A command's step (B5): the owner is still current, the occurrence still
    // the bound one, and this token one Policy logged for it.
    let operationScope = null;
    if (claims.cmd !== undefined) {
      const occurrenceId = String(claims.opid).split("/")[2];
      const checked = await commandOperation({ claims: { ...claims, inv: opInvocation }, stage: opStage, occurrenceId, fn: claims.fn, op, argsDigest });
      if (checked.refusal) return deny(checked.refusal, { ...record, commandId: claims.cmd });
      if (!(checked.occurrence.minted ?? []).some(m => m.jti === claims.jti)) return deny("token-not-logged", { ...record, commandId: claims.cmd });
      // The token selects the occurrence's own scope (C5 decision 6).
      const item = checked.scope.kind === "item";
      if (item ? claims.scp?.id !== checked.scope.id : claims.scp !== undefined) return deny("intent-mismatch", { ...record, commandId: claims.cmd });
      operationScope = item ? checked.scope : null;
    } else if ((claims.prv === "user" && await isCommandInvocation(opInvocation)) || claims.prv === "anonymous" || claims.cv === CONTRACT_VERSION_SCOPED) {
      return deny("command-claims-required", record);
    }
    // The same live checks as mint, re-read now.
    const checked = await liveCheck({ ...claims, provenance: claims.prv }, claims.fn, operationScope ?? (claims.scp ? { kind: "item", id: claims.scp.id } : null));
    if (checked.refusal === "item-authority-unavailable") return unavailable(checked.refusal, record);
    if (checked.refusal) return deny(checked.refusal, record);
    const decisionId = randomUUID();
    await audit({ ...record, decisionId, outcome: "allowed", planDigest: claims.pld, ...(checked.publicCapture !== undefined ? { publicCapture: checked.publicCapture } : {}) });
    return { decisionId };
  };

  // Verifies an invocation token the gateway holds and the invocation behind
  // it, for this user: { refusal } or { claims, invocation }. A wrong owner, a
  // publication's token and an unknown invocation get the same refusal.
  const gatewayInvocation = async ({ invocationToken, user, installation = GRAFFITICODE }) => {
    let claims;
    try {
      ({ claims } = await verifyToken(jwks, "invocation", invocationToken));
    } catch {
      return { refusal: "bad-invocation" };
    }
    if (claims.pub || claims.sub !== user.uid || !isId(claims.inv)) return { refusal: "bad-invocation" };
    const invocation = await invocations.get(claims.inv);
    // I2.1: only within the invocation's own installation.
    if (!invocation || invocation.uid !== user.uid || invocation.connectionId !== claims.conn || !belongsTo(invocation, installation)) return { refusal: "bad-invocation" };
    // I2.2: and the token's own claim agrees with it.
    if (claimedInstallation(claims) !== installationOf(invocation)) return { refusal: "bad-invocation" };
    return { claims, invocation };
  };

  // Before resolving any compiler URL, a retry asks for its invocation's plan
  // (W4 decision 3): with one, it preflights the pinned revisions; without,
  // the revisions serving now.
  const planLookup = async ({ caller, user, invocationToken, installation = GRAFFITICODE }) => {
    const record = { event: "plan-lookup", uid: user?.uid, callerRole: caller?.role };
    if (caller?.role !== "gateway") return deny("caller-not-entry-point", record);
    if (!user?.uid) return deny("no-user", record);
    if (typeof invocationToken !== "string") return deny("bad-request", record);
    const found = await gatewayInvocation({ invocationToken, user, installation });
    if (found.refusal) return deny(found.refusal, record);
    const { invocation } = found;
    Object.assign(record, { invocationId: invocation.invocationId, connectionId: invocation.connectionId });
    if (!invocation.planDigest) {
      await audit({ ...record, outcome: "allowed" });
      return { contract: invocation.contract, plan: null };
    }
    const plan = await invocations.getPlan(invocation.planDigest);
    const stages = await Promise.all(plan.stages.map(async s => {
      const current = approvals ? await approvals.current(s.lang, s.revision) : null;
      return { stage: s.stage, lang: s.lang, revision: s.revision, tagUrl: current?.tagUrl ?? null, available: current?.status === "approved" };
    }));
    await audit({ ...record, planDigest: invocation.planDigest, outcome: "allowed" });
    return { contract: invocation.contract, plan: { planDigest: invocation.planDigest, stages } };
  };

  // Chain admission (W4, ADMIT-01/02): one decision for every stage, before
  // any executes. `taskIds` is the chain in order; `stages[i]` is the
  // preflight manifest of task i, stage `s<i>`, from its compiler. Every stage
  // is pinned: its revision must be approved for its language at one
  // consistent read, together with the connection and grants.
  const admit = async ({ caller, user, invocationToken, taskIds, stages, installation = GRAFFITICODE }) => {
    const record = { event: "admission", uid: user?.uid, callerRole: caller?.role, registryVersion };
    if (caller?.role !== "gateway") return deny("caller-not-entry-point", record);
    if (!user?.uid) return deny("no-user", record);
    if (typeof invocationToken !== "string") return deny("bad-request", record);
    const found = await gatewayInvocation({ invocationToken, user, installation });
    if (found.refusal) return deny(found.refusal, record);
    const admitted = await admitChain({ record, uid: user.uid, invocation: found.invocation, taskIds, stages });
    const { invocationId, connectionId } = found.invocation;
    const admissionToken = await issueToken(signer, "admission", { sub: user.uid, conn: connectionId, inv: invocationId, pld: admitted.planDigest, cv: CONTRACT_VERSION, ...installationClaim(installationOf(found.invocation)) });
    await audit({ ...record, ownerUid: admitted.ownerUid, outcome: "allowed", reason: admitted.created ? "new" : "reused" });
    return { planDigest: admitted.planDigest, admissionToken, stages: admitted.stages };
  };

  // The body of chain admission, shared by the gateway's admit (a user's
  // invocation token) and a command's (its stored principal, B5): one
  // decision for every stage at one consistent read, and the plan written.
  // Returns { planDigest, plan, stages, ownerUid, created }, or denies.
  // C5: a chain any of whose stages requires an item-scoped (service)
  // function is admitted under a v3 plan (admitScopedChain); a command's
  // `models` declare its intents and `scopes` is its worker's capability.
  // Every other chain is admitted exactly as before.
  const admitChain = async ({ record, uid, invocation, taskIds, stages, models = null, scopes = 0 }) => {
    const { invocationId, connectionId } = invocation;
    Object.assign(record, { invocationId, connectionId });
    await requireProtectedExecution(record, { uid, connectionId });
    if (!approvals || !fence) return deny("unavailable", record);
    if (invocation.contract !== 2) return deny("invocation-incompatible", record);
    if (!Array.isArray(taskIds) || !taskIds.length || !taskIds.every(t => typeof t === "string" && t.length > 0) ||
        !Array.isArray(stages) || stages.length !== taskIds.length || stages.some((m, i) => manifestProblems(m, `s${i}`).length)) {
      return deny("bad-request", record);
    }
    // The chain is the invocation's own (by its canonical task list).
    let invocationChain;
    try {
      invocationChain = decodeChainId(invocation.taskId);
    } catch {
      return deny("plan-binding-mismatch", record);
    }
    if (JSON.stringify(invocationChain) !== JSON.stringify(taskIds)) return deny("plan-binding-mismatch", record);
    // A stage reports the registry version its language's declarations were
    // written for, or 0 for a language with none (L0000), which needs no
    // redeploy when the registry changes. A plan has one version (P1b): a
    // retry keeps the one its plan was admitted under; a new plan takes its
    // protected stages' version, which must be accepted and shared by all of
    // them, or the instance's when it has none.
    const isProtectedLang = lang => Object.keys(protectedFunctionsForLang(lang) || {}).length > 0;
    if (stages.some(m => !isProtectedLang(m.lang) && m.registryVersion !== 0)) return deny("registry-version-mismatch", record);
    const reported = stages.filter(m => isProtectedLang(m.lang)).map(m => m.registryVersion);
    const stored = invocation.planDigest ? await invocations.getPlan(invocation.planDigest) : null;
    let planRegistry;
    if (stored) {
      // A retry keeps its plan's version even after it leaves the window: its
      // sessions are then replay-only (snapshot), so nothing new executes,
      // but its writes' recorded outcomes can still be returned.
      planRegistry = stored.registryVersion;
    } else {
      planRegistry = reported.length ? reported[0] : registryVersion;
      if (!acceptedRegistry(planRegistry)) return deny("registry-version-mismatch", record);
    }
    if (reported.some(v => v !== planRegistry)) return deny("registry-version-mismatch", record);
    Object.assign(record, { registryVersion: planRegistry });
    // A function the registry doesn't list for the stage's language can't be
    // admitted; a language without protected functions requires none.
    for (const m of stages) {
      const registered = protectedFunctionsForLang(m.lang) || {};
      if (m.requiredFunctions.some(fn => !Object.prototype.hasOwnProperty.call(registered, fn))) return deny("bad-request", record);
    }
    if (stages.some(m => m.requiredFunctions.some(fn => credentialFor(m.lang, fn) === "service"))) {
      return admitScopedChain({ record, uid, invocation, taskIds, stages, models, scopes, planRegistry });
    }
    // A chain with no item scope needs its connection.
    if (connectionId === null) return deny("connection-required", record);
    const plan = {
      contractVersion: CONTRACT_VERSION as 2,
      invocationId,
      taskIds,
      connectionId,
      inputDigest: invocation.inputDigest,
      registryVersion: planRegistry,
      stages: stages.map(pinnedStage),
    };
    const digest = digestOf(plan);
    Object.assign(record, { planDigest: digest });
    const retry = Boolean(invocation.planDigest);
    if (retry && invocation.planDigest !== digest) return deny("plan-mismatch", record);

    // The fence (W4 section A): the lease first, then every read at a time no
    // earlier than it, then the plan write that consumes it.
    const { lease, approved } = await pinnedRevisions({ record, plan, retry, accepts: () => [CONTRACT_VERSION] });
    const connection = await connections.get(connectionId, { readTime: lease.readTime });
    const access = await accessFor(connection, uid, { readTime: lease.readTime, installation: installationOf(invocation) });
    if (access.refusal) return deny(access.refusal, { ...record, ownerUid: connection?.ownerUid });
    for (const m of plan.stages) {
      const registered = protectedFunctionsForLang(m.lang) || {};
      for (const fn of m.requiredFunctions) {
        if (registered[fn].backend !== connection.backend || !mayUse(access, m.lang, fn)) {
          return deny("not-granted", { ...record, ownerUid: connection.ownerUid });
        }
      }
    }
    const committed = await commitAdmission({ record: { ...record, ownerUid: connection.ownerUid }, lease, invocationId, digest, plan });
    return {
      planDigest: digest,
      plan,
      ownerUid: connection.ownerUid,
      backend: connection.backend,
      created: committed.created,
      stages: plan.stages.map((m, i) => ({ stage: m.stage, lang: m.lang, revision: m.revision, tagUrl: approved[i].record.tagUrl })),
    };
  };

  const credentialFor = (lang, fn) => credentialOf((protectedFunctionsForLang(lang) || {})[fn]);
  // The backend an operation of `fn` runs against: its own for a service
  // function (C5), the connection's otherwise.
  const backendFor = (lang, fn, connectionBackend) => (credentialFor(lang, fn) === "service" ? protectedFunctionsForLang(lang)[fn].backend : connectionBackend);

  // The fence's lease, and every stage's pinned revision read at its time:
  // approved for its language, the image the stage reported, and declaring a
  // contract version `accepts(stage)` lists. Denies, or returns both.
  const pinnedRevisions = async ({ record, plan, retry, accepts }) => {
    const revisions = [...new Set<string>(plan.stages.map(s => s.revision))];
    const lease = await fence.register(revisions);
    const approved = await approvals.read(plan.stages.map(s => ({ lang: s.lang, revision: s.revision })), lease.readTime);
    for (const [i, { record: rev, languageKnown }] of approved.entries()) {
      const m = plan.stages[i];
      if (!languageKnown) return deny("stage-not-pinnable", record);
      if (!rev || rev.lang !== m.lang) return deny(retry ? "pinned-revision-unavailable" : "revision-not-approved", record);
      if (rev.status !== "approved") {
        return deny(retry ? "pinned-revision-unavailable" : rev.status === "retiring" ? "revision-retiring" : "revision-not-approved", record);
      }
      if (rev.imageDigest !== m.imageDigest) return deny("plan-binding-mismatch", record);
      if (!(rev.contractVersions ?? []).some(v => accepts(m).includes(v))) return deny("contract-version-unsupported", record);
    }
    return { lease, approved, revisions };
  };
  // The plan write that consumes the lease.
  const commitAdmission = async ({ record, lease, invocationId, digest, plan }) => {
    const revisions = [...new Set<string>(plan.stages.map(s => s.revision))];
    try {
      return await invocations.commitPlan({ leaseId: lease.id, invocationId, planDigest: digest, plan, revisions, readTime: lease.readTime, maxAgeMs: admissionMaxAgeMs, now });
    } catch (e) {
      if (e instanceof AdmissionRefused) return deny(e.reason, record);
      throw e;
    }
  };

  // A v3 admission (C5, docs/c5-l0013-commands-plan.md decisions 1, 3, 6, 10).
  // Only a command's: its models declare the intents, and item-scoped
  // functions never run outside one (`not-supported`). Its worker must run v3
  // commands (`worker-unsupported`).
  //   - The plan holds a connection only when some stage requires a
  //     connection function, and then the connection must be there
  //     (`connection-required`) and the intents' connection scopes must be
  //     it. Its `scopes` are the static scopes, canonical, in the digest.
  //   - Each stage's pinned revision must declare contract 3 when the stage
  //     has an item-scoped intent, and 2 or 3 otherwise (decision 10).
  //   - The connection is authorized as for v2, for its own functions. Each
  //     static item is authorized by item authority (decision 3): its owner,
  //     or anyone under the function's public-capture exception, recorded.
  //     A bound item is authorized at its reservation.
  const admitScopedChain = async ({ record, uid, invocation, taskIds, stages, models, scopes, planRegistry }) => {
    const { invocationId, connectionId } = invocation;
    if (!models) return deny("not-supported", record);
    // Another worker, one that runs v3 commands, can admit it.
    if (scopes !== 1) return unavailable("worker-unsupported", record);
    const pinned = stages.map(pinnedStage);
    const needsConnection = pinned.some(m => m.requiredFunctions.some(fn => credentialFor(m.lang, fn) === "connection"));
    if (needsConnection && connectionId === null) return deny("connection-required", record);
    // The connection's backend, which its intents are checked against (a
    // connection's backend never changes); authorized below at the fence.
    const current = needsConnection ? await connections.get(connectionId) : null;
    if (needsConnection && !current) return deny("connection-not-found", record);
    const backend = current?.backend ?? null;
    const intents: Record<string, any[]> = {};
    const staticScopes: { kind: "connection" | "item", id: string }[] = needsConnection ? [{ kind: "connection", id: connectionId }] : [];
    // Each static item, with a function that acts on it, to authorize.
    const itemUses = new Map<string, { lang: string, fn: string }>();
    for (const [i, m] of pinned.entries()) {
      const declared = modelIntents({ modelText: models.get(`s${i}`).text, lang: m.lang, requiredFunctions: m.requiredFunctions, backend });
      if (declared.refusal) return deny(declared.refusal, record);
      for (const intent of declared.intents) {
        const scope = admittedScope(intent);
        if (scope?.kind === "connection" && scope.id !== connectionId) return deny("intent-mismatch", record);
        if (scope?.kind === "item" && scope.id !== undefined) {
          staticScopes.push({ kind: "item", id: scope.id });
          if (!itemUses.has(scope.id)) itemUses.set(scope.id, { lang: m.lang, fn: intent.fn });
        }
      }
      intents[m.stage] = declared.intents;
    }
    const plan = {
      contractVersion: CONTRACT_VERSION_SCOPED as 3,
      invocationId,
      taskIds,
      ...(needsConnection ? { connectionId } : {}),
      inputDigest: invocation.inputDigest,
      registryVersion: planRegistry,
      scopes: canonicalScopes(staticScopes),
      stages: pinned,
    };
    const digest = digestOf(plan);
    Object.assign(record, { planDigest: digest });
    const retry = Boolean(invocation.planDigest);
    if (retry && invocation.planDigest !== digest) return deny("plan-mismatch", record);
    const itemScoped = m => (intents[m.stage] ?? []).some(i => admittedScope(i)?.kind === "item");
    const { lease, approved } = await pinnedRevisions({ record, plan, retry, accepts: m => (itemScoped(m) ? [CONTRACT_VERSION_SCOPED] : [CONTRACT_VERSION, CONTRACT_VERSION_SCOPED]) });
    let connection = null;
    if (needsConnection) {
      connection = await connections.get(connectionId, { readTime: lease.readTime });
      const access = await accessFor(connection, uid, { readTime: lease.readTime, installation: installationOf(invocation) });
      if (access.refusal) return deny(access.refusal, { ...record, ownerUid: connection?.ownerUid });
      for (const m of plan.stages) {
        for (const fn of m.requiredFunctions.filter(f => credentialFor(m.lang, f) === "connection")) {
          if (protectedFunctionsForLang(m.lang)[fn].backend !== connection.backend || !mayUse(access, m.lang, fn)) {
            return deny("not-granted", { ...record, ownerUid: connection.ownerUid });
          }
        }
      }
    }
    const items: Record<string, { publicCapture: boolean }> = {};
    for (const [itemId, use] of itemUses) {
      const access = await itemAccess(itemAuthorityFor(installationOf(invocation)), { itemId, uid, lang: use.lang, fn: use.fn });
      // Unreachable item authority never allows, and never fails the command.
      if (access.refusal === "item-authority-unavailable") return unavailable(access.refusal, { ...record, itemId });
      if (access.refusal) return deny(access.refusal, { ...record, itemId });
      items[itemId] = { publicCapture: access.publicCapture === true };
    }
    const committed = await commitAdmission({ record, lease, invocationId, digest, plan });
    return {
      planDigest: digest,
      plan,
      ownerUid: connection?.ownerUid ?? null,
      backend,
      created: committed.created,
      intents,
      items,
      stages: plan.stages.map((m, i) => ({ stage: m.stage, lang: m.lang, revision: m.revision, tagUrl: approved[i].record.tagUrl })),
    };
  };

  // Reconciliation (spec WRITE-02, W5 stage 3), asked from the console by the
  // signed-in user, for one save: the exact attempt, named by the idempotency
  // key it used (the user's own) or its invocation id. Allowed for the
  // connection's owner, or for the user who made the save while their grant
  // still covers a write. Broker then reads the provider and appends what it
  // found; nothing is written to the provider and nothing re-executes.
  const mayWrite = access => Object.entries(PROTECTED_FUNCTIONS).some(([lang, fns]) =>
    Object.entries(fns).some(([fn, spec]) => spec.kind === "write" && mayUse(access, lang, fn)));
  // B6 (decision 2): a command's applied, final verdicts go to its original's
  // ledger, an uncertain occurrence becoming `completed` with its output (or
  // `unavailable`). Never a `failed`. Best effort: the verdict stands at
  // Broker, and reconciling again records it then.
  const ledgerFromReconciliation = async ({ invocation, result, record }) => {
    if (!commandRecords || invocation.protocol !== "command" || typeof invocation.commandId !== "string") return;
    // D-3: a scoped command's verdicts are recorded only for operations its
    // scope allows; one outside is refused, not recorded. The binding is
    // never changed.
    // Fail closed: without the command, its scope can't be checked, so
    // nothing is recorded; reconciling again records it then.
    if (!commands) return;
    let command;
    try {
      command = await commands.get(invocation.commandId);
    } catch {
      return;
    }
    if (!command) return;
    for (const op of result?.operations ?? []) {
      if (op?.verdict !== "applied" || op.final !== true) continue;
      const [inv, stage, occurrenceId] = String(op.operationId).split("/");
      if (inv !== invocation.invocationId || !stage || !occurrenceId) continue;
      if (command.serviceScope) {
        let occurrence;
        try {
          occurrence = await commandRecords.getOccurrence(command.commandId, stage, occurrenceId);
        } catch {
          continue;
        }
        const admitted = command.admission?.stages?.[stage]?.intents?.find(i => i.id === occurrence?.intentId);
        if (!admitted || !command.serviceScope.actions.includes(admitted.op)) {
          await audit({ ...record, event: "command-ledger", commandId: command.commandId, stage, outcome: "denied", reason: "service-scope-exceeded" });
          continue;
        }
      }
      try {
        const out = await commandRecords.recordReconciliation({ commandId: invocation.commandId, stage, occurrenceId, operationId: op.operationId, result: op.result ?? null, resultSource: op.resultSource ?? null });
        if (out.recorded) await audit({ ...record, event: "command-ledger", commandId: invocation.commandId, stage, outcome: "allowed", reason: "reconciled" });
      } catch {
        // Recorded on the next reconciliation.
      }
    }
  };
  // I2.1: the console's installation, from its registry entry; the
  // connection and the invocation must both be that installation's. Broker
  // is told the installation (I2b), so it reconciles only that installation's
  // receipts; Graffiticode's requests are sent as before, without one.
  const reconcile = async ({ caller, user, connectionId, itemId = null, idempotencyKey = null, invocationId = null, installation = GRAFFITICODE }) => {
    const record = { event: "reconcile-request", uid: user?.uid, connectionId, callerRole: caller?.role, installation };
    if (caller?.role !== "console") return deny("caller-not-entry-point", record);
    if (!user?.uid) return deny("no-user", record);
    if (!brokerReconcile) return deny("unavailable", record);
    // A withdrawn installation reconciles nothing, by either scope (the
    // connection's access check says so too).
    if (!installations.registered(installation)) return deny("installation-unknown", record);
    if ((idempotencyKey === null) === (invocationId === null)) return deny("bad-request", record);
    if (idempotencyKey !== null && (typeof idempotencyKey !== "string" || idempotencyKey.length === 0 || idempotencyKey.length > 256)) return deny("bad-request", record);
    if (itemId !== null) return reconcileItem({ record, user, itemId, connectionId, idempotencyKey, invocationId, installation });
    const connection = typeof connectionId === "string" ? await connections.get(connectionId) : null;
    const access = await accessFor(connection, user.uid, { installation });
    if (access.refusal) return deny(access.refusal, { ...record, ownerUid: connection?.ownerUid });
    const invocation = idempotencyKey !== null ? await invocations.findByKey(user.uid, idempotencyKey, installation) : await invocations.get(invocationId);
    if (!invocation || invocation.connectionId !== connectionId || !belongsTo(invocation, installation)) return deny("invocation-not-found", { ...record, ownerUid: connection.ownerUid });
    if (!access.owner && !(invocation.uid === user.uid && mayWrite(access))) return deny("not-granted", { ...record, ownerUid: connection.ownerUid });
    const decisionId = randomUUID();
    const live = { ...record, ownerUid: connection.ownerUid, invocationId: invocation.invocationId, decisionId };
    let result;
    try {
      result = await brokerReconcile({ connectionId, ...brokerInstallation(installation), invocationId: invocation.invocationId, decisionId });
    } catch (e) {
      return deny(typeof e?.reason === "string" ? e.reason : "unavailable", live);
    }
    await audit({ ...live, outcome: "allowed" });
    await ledgerFromReconciliation({ invocation, result, record: live });
    return result;
  };

  // C5 (decision 5): one user's own captures of one item, reconciled by the
  // item scope. Only the user whose invocation it is may ask; Broker reads the
  // published object, and nothing is written or re-executed.
  const reconcileItem = async ({ record, user, itemId, connectionId, idempotencyKey, invocationId, installation }) => {
    Object.assign(record, { itemId });
    if (connectionId !== undefined && connectionId !== null) return deny("bad-request", record);
    if (typeof itemId !== "string" || !ITEM_ID_RE.test(itemId)) return deny("bad-request", record);
    const invocation = idempotencyKey !== null ? await invocations.findByKey(user.uid, idempotencyKey, installation) : await invocations.get(invocationId);
    if (!invocation || invocation.uid !== user.uid || !belongsTo(invocation, installation)) return deny("invocation-not-found", record);
    const decisionId = randomUUID();
    const live = { ...record, invocationId: invocation.invocationId, decisionId };
    let result;
    try {
      result = await brokerReconcile({ scope: { kind: "item", id: itemId }, ...brokerInstallation(installation), invocationId: invocation.invocationId, decisionId });
    } catch (e) {
      return deny(typeof e?.reason === "string" ? e.reason : "unavailable", live);
    }
    await audit({ ...live, outcome: "allowed" });
    await ledgerFromReconciliation({ invocation, result, record: live });
    return result;
  };

  // For the operator and candidate checks: on or off, and why. Never the flag's
  // other fields.
  const protectedExecution = async () => {
    const { enabled, source } = await protectedSwitch.state();
    return { enabled, source };
  };

  return { allocateInvocation, allocateCommand, submitSave, claimSaveRetry, resolveSave, validateSaveExecution, saveExecutionState, allocateRepair, leaseCommand, getCommand, commandWrite, settleCommand, commandRead, transitionCommand, admitCommand, commandSession, commandBind, commandObserve, commandReserve, commandStage, dueCommands, createPublication, deletePublication, authorizeView, snapshot, previewSession, issuePreviewContext, issuePreviewGrant, mint, authorizeExecution, planLookup, admit, reconcile, protectedExecution };
};
