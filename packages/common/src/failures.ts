// One vocabulary for why a request failed (spec FAIL-01): every refusal a
// caller can see carries a category beside its reason.
//
//   authentication  who is asking isn't established (no or bad credentials)
//   permission      who is asking is known, and isn't allowed
//   malformed       the request itself is wrong
//   conflict        it collides with recorded state (replays, reused ids, versions)
//   unavailable     a dependency or the service can't decide now; try again later
//
// A category describes the failure only. It never decides whether anything
// is retried: retry behavior stays where it is (idempotency keys, receipts).

export const FAILURE_CATEGORIES = Object.freeze(["authentication", "permission", "malformed", "conflict", "unavailable"] as const);
export type FailureCategory = typeof FAILURE_CATEGORIES[number];

const cat = (category: FailureCategory, reasons: string[]) => reasons.map(r => [r, category] as const);

// A table's own entry for a key, never an inherited property: a reason or
// state named "constructor", "toString" or "__proto__" is simply unknown.
export const ownEntry = <T>(table: Readonly<Record<string, T>>, key: unknown): T | undefined =>
  (typeof key === "string" && Object.prototype.hasOwnProperty.call(table, key) ? table[key] : undefined);

// Every refusal reason Policy, Broker and api emit. A reason missing here is a
// test failure (scripts/test/failures-inventory.test.js), not a silent
// category.
export const REASON_CATEGORIES: Readonly<Record<string, FailureCategory>> = Object.freeze(Object.fromEntries([
  ...cat("authentication", [
    "bad-token", "token-expired", "bad-session", "bad-invocation", "no-user", "caller-rejected",
  ]),
  ...cat("permission", [
    "not-granted", "not-owner", "not-publisher", "self-grant", "publish-not-granted",
    "fn-not-in-session", "not-view-safe", "not-system-preview",
    "operation-not-allowed", "bad-provenance",
    // At Policy, a step the registry doesn't list for this operation; at Broker,
    // a step its own definition doesn't register. Refused either way.
    "step-not-registered",
    "caller-language-mismatch", "caller-not-broker", "caller-not-entry-point", "route-not-allowed-for-caller",
    "connection-disabled", "connection-not-found", "owner-changed", "backend-changed",
    "system-connection", "not-system-connection", "publication-not-found", "publication-mismatch",
    "no-credential", "credential-binding-mismatch",
  ]),
  ...cat("malformed", [
    "bad-request", "args-mismatch", "payload-rejected", "operation-mismatch", "bad-permissions",
    // Broker's receipt reads (B5): they act on Policy's authority alone, and
    // read only the named invocation's own operations.
    "token-not-accepted", "bad-invocation-id", "bad-operation-ids", "operation-not-in-invocation",
    "bad-credential", "unknown-backend", "grant-not-found",
  ]),
  ...cat("conflict", [
    "token-replayed", "token-expiring", "operation-id-reused", "idempotency-key-reused",
    "provider-account-changed", "registry-version-changed", "registry-version-mismatch",
    "receipt-registry-version-mismatch",
    // P1b: a replay-only token or session asked for more than a recorded
    // outcome, or for a write that has none.
    "replay-only", "replay-not-found",
  ]),
  ...cat("unavailable", [
    "maintenance", "authorization-unavailable", "deadline-exceeded", "unavailable",
    "no-system-connection", "no-system-preview-functions",
    // Broker has no preview consumer for the backend (AT-10 A3,
    // registry v8), so it signs no Questions preview.
    "preview-consumer-unconfigured",
  ]),
  // Contract v2 (W4): chain admission and plan binding.
  ...cat("permission", ["revision-not-approved", "stage-not-pinnable"]),
  ...cat("conflict", [
    "plan-required", "plan-mismatch", "plan-binding-mismatch", "pinned-revision-unavailable", "revision-retiring",
    "invocation-incompatible", "contract-version-unsupported",
  ]),
  ...cat("unavailable", ["admission-stale", "preflight-unavailable", "compile-response-lost"]),
  // A language call that provably never reached the transport (the request's
  // budget was gone before it was sent): nothing ran, unlike a lost answer.
  ...cat("unavailable", ["compile-not-sent"]),
  // An admitted stage that could have acted was refused (error handling 1c):
  // what it did is uncertain until its receipts are read.
  ...cat("unavailable", ["compile-refused"]),
  // graffiticode-app's generation jobs (error handling step 4, owner decision
  // 4): canonical reasons for the app's codes that have no fitting one. Each
  // app code keeps its own public code, message and `retryable`; its reason is
  // carried beside them, and decides no recovery (none of these has a rule, so
  // each recovers as none: a terminal generation is never retried
  // automatically, and starting another generation is a separate action).
  // credentials_refused: the act-as grant for the generation's principal was
  // refused definitively, so who it acts for isn't established.
  ...cat("authentication", ["credentials-refused"]),
  // generation_failed: the generated program didn't compile and named no
  // diagnostic code; the program is wrong, nothing temporary.
  ...cat("malformed", ["generation-failed"]),
  // out_of_scope: the request fits none of the installation's languages, so
  // nothing was generated. The request is what has to change.
  ...cat("malformed", ["out-of-scope"]),
  // compiler-output-invalid: repair stopped because the compiler's own output
  // failed its schema; verification-failed: repair stopped on a failure that
  // isn't the program's, with no diagnostic code. Neither is the caller's.
  ...cat("unavailable", ["compiler-output-invalid", "verification-failed"]),
  // Commands (B5, docs/b5-commands-plan.md): a key the other protocol holds
  // (D2a), an owner request that isn't the current owner's, a takeover of a
  // live lease, and a command that is over or unknown.
  ...cat("conflict", ["command-protocol", "stale-generation", "lease-expired", "lease-live", "command-finished"]),
  // The durable command hold (C5d, docs/c5d-refusal-and-hold-plan.md
  // decisions 6–11): a held command, refused to every owner, takeover and
  // renewal; and an operator's hold act refused: the command isn't pending,
  // is already held, isn't held, is held by another act than the lift names,
  // or the act id was used for a different act.
  ...cat("conflict", ["command-held", "not-pending", "already-held", "not-held", "hold-mismatch", "act-id-reused"]),
  // Commands' records (B5 slice 2): writes out of order, a bind outside its
  // admitted intent or bounds, a close that doesn't match what was bound, a
  // finish while an occurrence is unsettled, and a Track E intent in B5.
  ...cat("conflict", ["command-admitted", "not-admitted", "stage-closed", "close-mismatch", "occurrences-unsettled", "nothing-to-publish", "observation-not-recorded", "occurrence-not-bound"]),
  ...cat("permission", ["intent-not-admitted", "occurrence-mismatch", "bounds-exceeded"]),
  ...cat("malformed", ["not-supported"]),
  // Capability declarations (execution observation plan W1; design §9): new
  // work in an interpreter protocol operation a stage's language doesn't
  // declare (POST /command and the compile bridge are implicitly `start`),
  // refused before anything is allocated.
  ...cat("malformed", ["event-not-understood"]),
  // The /command HTTP contract (execution observation plan W1; design §9,
  // "Versions"): a version the api doesn't serve, refused before anything is
  // allocated and never downgraded. Not Policy's `contract-version-unsupported`
  // (its token and admission versions, `conflict`), whose class is unchanged.
  ...cat("malformed", ["command-version-unsupported"]),
  // B6 slice 2 (docs/b6-command-repair-plan.md decision 5 and 2): a pinned
  // input that isn't the output recorded below it, a stage output that
  // differs from the one installed, a lease asked by a worker that doesn't
  // record outputs for a command that does, and a reconciled write whose
  // recorded outcome and evidence disagree about its result.
  ...cat("conflict", ["input-not-output", "output-conflict", "worker-unsupported", "result-conflict"]),
  // B6 slice 3: repairs. An occurrence another repair holds, one that isn't
  // failed now, nothing to repair, a command the gates refuse (its revision
  // can't replay, it wasn't recorded, a revision it needs is retired, it is
  // still running), a repair's bind of an occurrence it didn't select or
  // with other arguments, a repair's token without its claim, and a repair
  // named where an original is needed.
  ...cat("conflict", [
    "occurrence-claimed", "not-eligible", "nothing-to-repair", "revision-unsupported", "not-recorded", "revision-retired",
    "command-pending", "not-selected", "binding-mismatch", "occurrence-not-claimed",
    // A repair pinning an input other than the stage's canonical one.
    "input-conflict",
    // M1/W6: an original a save head's retry claim has superseded. Its save
    // moved on to a later attempt, so repairing it could write twice.
    "command-superseded",
  ]),
  ...cat("malformed", ["not-original", "kind-mismatch"]),
  // B6 slice 4, the api's repair and materialize routes: repairs off for the
  // language (REPAIR_LNNNN), a command with an occurrence not completed or a
  // stage not reached, a completed one whose output can't be established,
  // and a stage the kernel couldn't rebuild from its records.
  ...cat("conflict", ["repair-unavailable", "not-complete", "output-unavailable", "materialize-failed"]),
  // The C6 bridge: a compile that ran as a command, answered with an outcome
  // other than completed (its status URL names it).
  ...cat("conflict", ["command-not-completed"]),
  // POST /command: a chain with no write, a language whose new commands
  // aren't enabled, and a key the legacy path holds.
  ...cat("malformed", ["no-effects"]),
  ...cat("permission", ["commands-not-enabled"]),
  ...cat("conflict", ["legacy-protocol"]),
  // D4: the language's compile-to-command bridge is retired (BRIDGE_LNNNN=off);
  // its writes are sent as POST /command.
  ...cat("malformed", ["bridge-retired"]),
  // Command authority (B5 slice 3): admission before every stage's model is
  // installed; an intent the registry or the stage doesn't allow; a token
  // for a command's invocation without its claims; an operation outside its
  // admitted intent; a step under a token Policy never logged.
  ...cat("conflict", ["models-missing"]),
  ...cat("permission", ["intent-not-registered", "intent-mismatch", "command-claims-required", "token-not-logged"]),
  ...cat("permission", ["command-not-found"]),
  ...cat("malformed", ["input-too-large"]),
  // Instance state (docs/form-state-and-instances.md §3.4-§3.5): a language
  // that declares no changes, a change or derived cache its interpreter
  // refuses, a snapshot or folded state past its bounds, a compound chain
  // (the pilot is standalone only), and a handle or snapshot for another
  // program. A state the caller isn't on reads as not found. A handle whose
  // head this request won't interpret is unavailable, never shown as the
  // template. A save this server won't take now (the feature or the head's
  // interpreter is off, or the program calls a protected function) is
  // refused definitively before anything is stored: the host releases it.
  ...cat("malformed", ["changes-not-understood", "change-refused", "derived-refused", "snapshot-too-large", "state-too-large", "compound-state-unsupported", "state-program-mismatch"]),
  ...cat("permission", ["state-not-found"]),
  ...cat("unavailable", ["state-unavailable"]),
  ...cat("conflict", ["state-not-saveable"]),
  // System preview signing limits: Policy's per-instance bucket on
  // system-session mints (and the api's per-client 429s), and Broker's
  // per-session signature allowance. Busy, not denied: a later request, or a
  // new session, may succeed.
  ...cat("unavailable", ["rate-limited", "session-exhausted"]),
  ...cat("permission", ["language-override-refused"]),
  // api: artifacts and reads through a connection or publication.
  // (`signed-content` and `storage-failed` detail why an artifact wasn't stored.)
  ...cat("unavailable", ["artifact-storage-unavailable", "connections-unavailable", "publications-unavailable", "policy-unavailable", "storage-failed"]),
  // Policy and api: the auth service couldn't be asked about a user token
  // (a call that never arrived, or a 5xx); answered 503, retry.
  ...cat("unavailable", ["auth-unreachable"]),
  // Broker's write outcomes without a refusal: the provider refused the
  // request (its content or the connection's credential), its response was
  // lost (the write may have applied), or a completed step couldn't be
  // recorded.
  ...cat("malformed", ["provider-rejected"]),
  // Reconciliation (WRITE-02, W5): no write receipt for that invocation on
  // that connection.
  ...cat("malformed", ["receipt-not-found", "invocation-not-found"]),
  ...cat("unavailable", ["provider-response-lost", "step-not-persisted"]),
  ...cat("conflict", ["artifact-rejected", "artifact-incompatible", "published-artifact-unavailable", "signed-content"]),
  ...cat("malformed", ["artifact-not-found", "publication-other-item"]),
  // api, interpreter pass (B3): a declared stage's no-store result would have
  // fed another stage, or its compiler returned no model.
  ...cat("conflict", ["no-store-intermediate"]),
  ...cat("unavailable", ["model-unavailable"]),
  // C5 (docs/c5-l0013-commands-plan.md): a token whose scope doesn't match
  // its operation's credential, or whose item isn't the payload's (decision
  // 5); a publish whose staged bytes are missing or don't match, with no
  // claim, so nothing was written (decision 9); and a publish whose every
  // attempt found the object changed, so nothing was written (decision 8).
  ...cat("permission", ["credential-scope-mismatch"]),
  // C5 slice 3 (decisions 1 and 3): a chain whose connection-scoped effects
  // have no connection; an item the console doesn't know, or holds under two
  // owners; and item authority that couldn't be asked (temporary, never
  // allowing).
  ...cat("malformed", ["connection-required"]),
  ...cat("permission", ["item-not-found"]),
  ...cat("conflict", ["item-ambiguous"]),
  ...cat("unavailable", ["item-authority-unavailable"]),
  // Installation boundary I2.1 (docs/installation-boundary-plan.md): a
  // connection or grant from another installation; an attested installation
  // the registry doesn't list; an anonymous allocation outside Graffiticode
  // (owner decision 1, 2026-12-07); a capability not yet scoped by
  // installation, refused for every other one until its own slice (item
  // resources until I2b).
  ...cat("permission", ["connection-installation-mismatch", "installation-unknown", "anonymous-not-allowed"]),
  // I3p: a system preview with no preview context once leniency has ended,
  // or one that doesn't verify or is for another language.
  ...cat("authentication", ["preview-context-missing", "bad-preview-context"]),
  ...cat("unavailable", ["item-scope-unavailable"]),
  // C5 slice 3b: a bound item's occurrence minted before its reservation.
  ...cat("conflict", ["occurrence-not-reserved"]),
  ...cat("conflict", ["staging-unavailable", "precondition-contention"]),
  // C5 render grants: a private item with no task to render, or one whose
  // task is no longer the one its reservation pinned.
  ...cat("conflict", ["render-target-missing", "render-target-changed"]),
  // A compiler refused a preflight without naming a reason (error handling
  // proposal, PR 1c). Listed so the reason is known; a refusal carries the
  // category read from its answer (its status's), and that is never replaced
  // by this one.
  ...cat("permission", ["preflight-refused"]),
  // Why a command's stage failed, as its worker records it (error handling
  // proposal, PR 2f): a stage answered with errors of its program's (or gave
  // no model), and a preflight whose manifest isn't the stored task's.
  ...cat("malformed", ["stage-failed"]),
  ...cat("conflict", ["preflight-mismatch"]),
  // ...and, when Policy's own reason for refusing a command's admission or a
  // stage's session isn't registered, the refusal itself.
  ...cat("permission", ["admission-refused", "session-refused"]),
  // D-3 (docs/service-scope-contract.md): a service scope and its admission
  // deadline. Malformed, from no `serviceRuntime` caller, wider than the scope
  // it narrows or than the operation allows, refused while Policy's
  // SERVICE_SCOPES is off, and a deadline past.
  ...cat("malformed", ["service-scope-invalid"]),
  ...cat("permission", ["service-scope-unverified", "service-scope-exceeded", "service-scopes-disabled"]),
  ...cat("conflict", ["admission-deadline-passed"]),
  // M1/W6 save heads (docs/m1-w6-service-worker-design.md §4, §6): refused
  // while Policy's SAVE_HEADS is off; an attempt that can't be retried (a
  // partial, uncertain, pending, repaired or legacy one); and an execution
  // that isn't this save's, for this user.
  ...cat("permission", ["save-heads-disabled"]),
  ...cat("conflict", ["attempt-not-retryable", "execution-mismatch"]),
]));

// What a caller may safely do next (error handling proposal, step 2). An
// action is decided from the reason together with the operation that failed
// and its recorded state, never from the category alone: `unavailable` by
// itself grants no retry.
export const RECOVERY_ACTIONS = Object.freeze([
  "retry-same-key", // send the same request again, with the same idempotency key
  "read-existing", // read the existing command or job before deciding anything
  "reauthenticate", // sign in again, then retry
  "change-connection", // reconnect, or choose another connection
  "edit-source", // the program needs changing
  "supply-input", // input is missing
  "reconcile", // an effect is uncertain: check it from its receipts
  "repair", // eligible failed occurrences may be repaired
  "none", // nothing to do automatically
] as const);
export type RecoveryAction = typeof RECOVERY_ACTIONS[number];
// A rule names one action, or one for a read and one for a write: an operation
// that may have acted is never simply sent again.
export type RecoveryRule = RecoveryAction | Readonly<{ read: RecoveryAction, write: RecoveryAction }>;

// The values a public detail may hold. Each is a scalar checked here: a
// nested or malformed value is dropped, never passed through.
export const DETAIL_KINDS = Object.freeze({
  // Whole seconds, at most a week (Retry-After).
  seconds: (v: unknown): v is number => Number.isInteger(v) && (v as number) >= 0 && (v as number) <= 7 * 24 * 3600,
  // A registered-style token: lowercase words joined by hyphens.
  token: (v: unknown): v is string => typeof v === "string" && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(v) && v.length <= 64,
  // A Broker operation name (learnosity.write-items): lowercase words joined
  // by hyphens or dots.
  operation: (v: unknown): v is string => typeof v === "string" && /^[a-z0-9]+(?:[-.][a-z0-9]+)*$/.test(v) && v.length <= 128,
  flag: (v: unknown): v is boolean => typeof v === "boolean",
});
export type DetailKind = keyof typeof DETAIL_KINDS;

export type FailureSpec = Readonly<{
  category: FailureCategory;
  // The HTTP status when the reason is a request's whole answer; by default
  // its category's (STATUS_FOR_CATEGORY).
  status: number;
  // A safe public explanation, shown instead of any internal message.
  message?: string;
  // The detail fields a caller may see, each with the kind of value it must
  // hold (DETAIL_KINDS). Any other field, and any value not of its kind, is
  // dropped.
  details?: Readonly<Record<string, DetailKind>>;
  recovery?: RecoveryRule;
}>;

export const STATUS_FOR_CATEGORY: Readonly<Record<FailureCategory, number>> = Object.freeze({
  authentication: 401, permission: 403, malformed: 400, conflict: 409, unavailable: 503,
});

// What a reason adds to its category. Only registered reasons appear here
// (failures.spec.ts checks it); every other reason has its category's
// defaults and no recovery.
const SPEC_EXTRAS: Readonly<Record<string, Omit<Partial<FailureSpec>, "category">>> = Object.freeze({
  // Credentials: sign in again.
  "bad-token": { recovery: "reauthenticate" },
  "token-expired": { recovery: "reauthenticate" },
  "bad-session": { recovery: "reauthenticate" },
  "no-user": { recovery: "reauthenticate" },
  // A connection that doesn't allow it, or is gone.
  "not-granted": { recovery: "change-connection" },
  "connection-disabled": { recovery: "change-connection" },
  "connection-not-found": { recovery: "change-connection" },
  // Nothing ran: the same request may be sent again.
  "preflight-unavailable": { recovery: "retry-same-key" },
  "policy-unavailable": { recovery: "retry-same-key" },
  maintenance: { details: { retryAfter: "seconds" }, recovery: "retry-same-key" },
  "rate-limited": { status: 429, details: { retryAfter: "seconds" }, recovery: "retry-same-key" },
  // A lost answer: a read has no effects and may be asked again; a write may
  // have acted, so its existing record is read first.
  "compile-response-lost": { recovery: { read: "retry-same-key", write: "read-existing" } },
  // Never sent: nothing ran, read or write, so the same request may be sent
  // again (an operation's recorded state still decides first).
  "compile-not-sent": { recovery: "retry-same-key" },
  // A refusal from a stage that could have acted (PR 1c): its receipts say.
  "compile-refused": { recovery: { read: "none", write: "reconcile" } },
  // A compile whose effects happened but whose artifact wasn't stored (spec
  // RECOVER-01, api data.js): the same request with the same idempotency key
  // replays the receipts and stores it, writing nothing again. Without a key
  // a retry is a new invocation, so the caller offers none (data.js).
  "artifact-storage-unavailable": { recovery: "retry-same-key" },
  "command-not-found": { status: 404 },
  // The language (four digits) and the operation it doesn't declare. Nothing
  // was allocated, and the chain won't run as it is: the same request is
  // refused again until the language implements the operation.
  "event-not-understood": { details: { lang: "token", operation: "token" }, recovery: "none" },
  // The version asked for, when it is a plain number. Nothing was done; the
  // request is refused again until it names a supported version.
  "command-version-unsupported": { details: { version: "token" }, recovery: "none" },
  // D-3: none of these is helped by sending the same request again, and none
  // advises a new one. Which field of the claim is wrong; which operation the
  // scope doesn't allow.
  "service-scope-invalid": { details: { field: "token" }, recovery: "none" },
  "service-scope-unverified": { recovery: "none" },
  "service-scope-exceeded": { details: { operation: "operation" }, recovery: "none" },
  "service-scopes-disabled": { recovery: "none" },
  "admission-deadline-passed": { recovery: "none" },
  // M1/W6: nothing was allocated or bound. A retry needs a cleanly failed
  // attempt; the status says what the attempt is instead.
  "save-heads-disabled": { recovery: "none" },
  "attempt-not-retryable": { details: { status: "token" }, recovery: "read-existing" },
  "execution-mismatch": { recovery: "none" },
});

// Legacy spellings of a reason, resolved before lookup. None are known yet;
// one is added here, never by renaming a reason in the table.
export const REASON_ALIASES: Readonly<Record<string, string>> = Object.freeze({});
export const canonicalReason = (reason: string, aliases: Readonly<Record<string, string>> = REASON_ALIASES): string =>
  ownEntry(aliases, reason) ?? reason;

// Every registered reason's spec: its category from the table above, with its
// extras. REASON_CATEGORIES stays the source of categories.
export const FAILURE_SPECS: Readonly<Record<string, FailureSpec>> = Object.freeze(Object.fromEntries(
  Object.entries(REASON_CATEGORIES).map(([reason, category]) => {
    const extras = ownEntry(SPEC_EXTRAS, reason) ?? {};
    return [reason, Object.freeze({ category, status: STATUS_FOR_CATEGORY[category], ...extras })];
  })
));
export const SPEC_EXTRA_REASONS: readonly string[] = Object.freeze(Object.keys(SPEC_EXTRAS));

// The spec of a registered reason (wrapped or aliased), or undefined.
export const specOf = (reason: unknown): FailureSpec | undefined =>
  (typeof reason === "string" ? ownEntry(FAILURE_SPECS, canonicalReason(underlyingReason(reason))) : undefined);

// What an operation's recorded outcome decides before any reason's rule: an
// operation that has a record is never simply sent again on a reason's
// default. Uncertain is reconciled from receipts; one that completed, partly
// completed or is still running is read; `failed` (nothing took effect) and
// no record leave the decision to the reason, except that a failed record's
// key is never sent again (recoveryFor).
export const RECORDED_STATE_RECOVERY: Readonly<Record<string, RecoveryAction>> = Object.freeze({
  uncertain: "reconcile",
  partial: "read-existing",
  completed: "read-existing",
  pending: "read-existing",
});

// The recovery for a reason in an operation. `operation` is "read" (no
// effects) or "write"; an unknown operation is taken as a write. A recorded
// state (RECORDED_STATE_RECOVERY) decides first; an unknown recorded state is
// read before anything, never retried. `temporary` says the refusal's thrower
// established that nothing was decided or run and that it ends (Policy's
// PolicyUnavailable): the same request may be sent again, unless a recorded
// state or the reason's own rule says otherwise.
export const recoveryFor = (reason: unknown, { operation = null, recordedState = null, temporary = false }: { operation?: string | null, recordedState?: string | null, temporary?: boolean } = {}): { action: RecoveryAction, operation: string | null } => {
  if (recordedState !== null && recordedState !== undefined && recordedState !== "failed") {
    return { action: ownEntry(RECORDED_STATE_RECOVERY, recordedState) ?? "read-existing", operation };
  }
  const rule = specOf(reason)?.recovery;
  let action: RecoveryAction;
  if (!rule) action = temporary === true ? "retry-same-key" : "none";
  else if (typeof rule === "string") action = rule;
  else action = operation === "read" ? rule.read : rule.write;
  // A record that failed is terminal: its key now names that failed record,
  // so sending the same key again only returns it (review of #518). The
  // reason's other guidance stands; a same-key retry becomes none. As
  // graffiticode-app's generation jobs record a terminal failure.
  if (recordedState === "failed" && action === "retry-same-key") action = "none";
  return { action, operation };
};

// Broker wraps Policy's reason (`authorization-denied:<reason>`); the category
// is the underlying reason's, so a wrapped `token-expired` is authentication
// and a wrapped `maintenance` unavailable, not a blanket permission denial.
export const REASON_WRAPPERS: readonly string[] = Object.freeze(["authorization-denied:"]);
export const underlyingReason = (reason: string): string => {
  for (const prefix of REASON_WRAPPERS) {
    if (reason.startsWith(prefix)) return underlyingReason(reason.slice(prefix.length));
  }
  return reason;
};

// A reason a record may hold (error handling proposal, PR 2f): a token of
// lowercase words joined by hyphens, optionally wrapped (`a:b`), at most
// RECORDED_REASON_MAX characters. Policy refuses any other, so a writer checks
// first (worker.js) and never sends one Policy would refuse.
export const RECORDED_REASON_MAX = 128;
const RECORDED_REASON_RE = /^[a-z0-9]+(?:[-:][a-z0-9]+)*$/;
export const isRecordableReason = (reason: unknown): reason is string =>
  typeof reason === "string" && reason.length <= RECORDED_REASON_MAX && RECORDED_REASON_RE.test(reason);

// The category of a reason. An unknown reason is `unavailable`, never a
// permission denial that would hide an outage, and `classified: false` asks
// the caller to report it (without echoing the value, which may be untrusted).
export const classify = (reason: unknown): { category: FailureCategory, classified: boolean } => {
  if (typeof reason === "string") {
    const category = ownEntry(REASON_CATEGORIES, underlyingReason(reason));
    if (category) return { category, classified: true };
  }
  return { category: "unavailable", classified: false };
};

// For responses without a reason: the HTTP status's category.
// The HTTP status of a refusal whose reason and category are known (step 4c):
// the one place a route turns them into a status. `category`, when it is a
// valid one, was decided where the failure was read and is kept; otherwise the
// reason's (unavailable for an unregistered reason). A registered reason's own
// status (rate-limited 429, command-not-found 404) applies when that is still
// its category: a reason reclassified upstream gets its category's status.
export const statusFor = (reason: unknown, category?: unknown): number => {
  const kept = typeof category === "string" && (FAILURE_CATEGORIES as readonly string[]).includes(category) ? category as FailureCategory : classify(reason).category;
  const spec = specOf(reason);
  return spec && spec.category === kept ? spec.status : STATUS_FOR_CATEGORY[kept];
};

export const categoryForStatus = (status: number): FailureCategory => {
  if (status === 401) return "authentication";
  if (status === 403) return "permission";
  if (status === 409) return "conflict";
  if (status >= 400 && status < 500 && status !== 429) return "malformed";
  return "unavailable";
};

// A request body the JSON parser rejected (express.json / body-parser) is the
// caller's malformed request, whatever status the handler answers with.
export const isMalformedBody = (err: unknown): boolean => {
  const type = (err as { type?: unknown })?.type;
  return type === "entity.parse.failed" || type === "entity.too.large" || type === "encoding.unsupported" || type === "charset.unsupported";
};
