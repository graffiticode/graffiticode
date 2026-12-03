// The public shape of a failure (error handling proposal, step 2): what a
// caller may see of any error, whatever produced it. Nothing imports it yet
// (PR 2a); the translators adopt it additively (PR 2b, withPublicFields
// below).
//
//   version      the contract version of this shape
//   reason       the specific reason, when it is registered; otherwise null
//   category     its broad classification (FAIL-01)
//   message      a safe explanation: the reason's own, the error's public
//                message, or its category's; never an internal message
//   details      only the fields the reason's spec allows
//   context      language, stage, function or step, when known
//   recovery     { action, operation }: what may safely be done next
//   requestRef   the request's id, for support and correlation
//   retryable    compatibility only: true exactly when the action is
//                retry-same-key
//
// Stack traces, causes, credentials and upstream bodies never appear: every
// field is chosen here, nothing is copied through.
import { categoryForStatus, classify, canonicalReason, DETAIL_KINDS, FAILURE_CATEGORIES, ownEntry, recoveryFor, specOf, type FailureCategory, type RecoveryAction } from "./failures.js";
import { contextOf, type FailureContext } from "./failure-error.js";
import { currentRequestId } from "./request-context.js";

export const PUBLIC_ERROR_VERSION = 1;

export type PublicError = {
  version: number;
  reason: string | null;
  category: FailureCategory;
  message: string;
  details?: Record<string, unknown>;
  context?: FailureContext;
  recovery: { action: RecoveryAction, operation: string | null };
  requestRef?: string;
  retryable: boolean;
};

export const CATEGORY_MESSAGES: Readonly<Record<FailureCategory, string>> = Object.freeze({
  authentication: "The request's credentials weren't accepted.",
  permission: "The request isn't allowed.",
  malformed: "The request isn't valid.",
  conflict: "The request conflicts with what is already recorded.",
  unavailable: "The service couldn't handle the request now.",
});
// A public message is cut to at most this many UTF-16 code units, never
// inside a character: a pair the limit would split is dropped whole, so the
// message is always well-formed text (and Rust's port, which can't hold a lone
// surrogate, cuts it the same way).
export const PUBLIC_MESSAGE_LIMIT = 500;
const capped = (text: string): string => {
  if (text.length <= PUBLIC_MESSAGE_LIMIT) return text;
  const last = text.charCodeAt(PUBLIC_MESSAGE_LIMIT - 1);
  return text.slice(0, last >= 0xd800 && last <= 0xdbff ? PUBLIC_MESSAGE_LIMIT - 1 : PUBLIC_MESSAGE_LIMIT);
};

const isCategory = (value: unknown): value is FailureCategory =>
  typeof value === "string" && (FAILURE_CATEGORIES as readonly string[]).includes(value);

// A reason an error carries: `reason`, or a diagnostic's string `code`.
const reasonOf = (err: Record<string, unknown>): string | null => {
  if (typeof err.reason === "string" && err.reason) return err.reason;
  if (typeof err.code === "string" && err.code) return err.code;
  return null;
};

export type PublicErrorOptions = {
  // "read" (no effects) or "write"; decides recovery for reasons whose rule
  // depends on it.
  operation?: string | null;
  // The operation's recorded state, when known ("uncertain" means reconcile).
  recordedState?: string | null;
  // Defaults to the current request's id (request-context.ts).
  requestRef?: string;
  // The thrower established that nothing ran and the refusal ends
  // (recoveryFor): retry-same-key when no recorded state or reason rule
  // decides otherwise.
  temporary?: boolean;
};

export const toPublicError = (error: unknown, { operation = null, recordedState = null, requestRef = currentRequestId(), temporary = false }: PublicErrorOptions = {}): PublicError => {
  const err = (error && typeof error === "object" ? error : {}) as Record<string, unknown>;
  const given = reasonOf(err);
  const spec = specOf(given);
  // An unregistered reason is another component's text: it isn't echoed.
  const reason = spec && given ? canonicalReason(given) : null;
  const statusCode = typeof err.statusCode === "number" ? err.statusCode : typeof err.status === "number" ? err.status : null;
  const category: FailureCategory = isCategory(err.category)
    ? err.category
    : given ? classify(given).category : statusCode ? categoryForStatus(statusCode) : "unavailable";
  const publicMessage = typeof err.publicMessage === "string" && err.publicMessage ? capped(err.publicMessage) : null;
  const message = spec?.message ?? publicMessage ?? CATEGORY_MESSAGES[category];
  const rawDetails = (err.details ?? err.detail) as Record<string, unknown> | undefined;
  let details: Record<string, unknown> | undefined;
  if (spec?.details && rawDetails && typeof rawDetails === "object") {
    for (const [field, kind] of Object.entries(spec.details)) {
      const value = ownEntry(rawDetails, field);
      // Only a value of the field's kind: a nested or malformed one is dropped.
      const check = ownEntry(DETAIL_KINDS, kind);
      if (check && check(value)) (details ??= {})[field] = value;
    }
  }
  const context = contextOf(err.context ?? err);
  const recovery = recoveryFor(reason, { operation, recordedState, temporary });
  return {
    version: PUBLIC_ERROR_VERSION,
    reason,
    category,
    message,
    ...(details ? { details } : {}),
    ...(context ? { context } : {}),
    recovery,
    ...(requestRef ? { requestRef } : {}),
    retryable: recovery.action === "retry-same-key",
  };
};

// An existing error body with the public fields it doesn't carry yet (PR 2b).
// Every field the body already has keeps its value and its type: `message`
// stays the text callers read today, `details` an existing body's own, and a
// `reason` it already reports stays even when it is unregistered. Only the
// fields it lacks are added: version, recovery and requestRef and, when
// absent, category, details, context and a registered reason (a body with no
// reason gains none, not a null one). `retryable` is never added:
// a consumer may read its presence (the api reads Policy's `retryable: true`
// as temporary), so only a body that has it keeps it; `recovery` is the new
// field. `error` is what the public fields are decided from; by default the
// body itself.
const NEVER_ADDED: readonly string[] = ["retryable"];
export const withPublicFields = <T extends Record<string, unknown>>(body: T, error: unknown = body, options: PublicErrorOptions = {}): T & Partial<PublicError> => {
  const out: Record<string, unknown> = { ...body };
  for (const [field, value] of Object.entries(toPublicError(error, options))) {
    if (NEVER_ADDED.includes(field) || value === null || value === undefined) continue;
    if (!Object.prototype.hasOwnProperty.call(out, field)) out[field] = value;
  }
  return out as T & Partial<PublicError>;
};

// A compiler diagnostic's public fields (PR 2b): its reason, when its `code`
// is registered (otherwise null), and what may be done next. `code` and
// `category` stay as they are; the diagnostic's category decides nothing here
// but is passed so the two agree.
export const diagnosticFields = (code: unknown, { category, ...options }: PublicErrorOptions & { category?: FailureCategory } = {}): Pick<PublicError, "reason" | "recovery"> => {
  const { reason, recovery } = toPublicError({ reason: code, category }, options);
  return { reason, recovery };
};

// A compile diagnostic that names why it failed (spec FAIL-01; step 4c): the
// one builder the gateway's diagnostics use. `message` is the text callers
// already read; `code` and `category` say which kind of failure; `reason` and
// `recovery` are its public fields. `category`, when given, was decided where
// the failure was read and is kept. `operation` ("read" for a call with no
// effects) and `recordedState` (a command's recorded status, or "uncertain"
// for an effect that may have happened) are what the failing call's own
// situation tells the shared recovery rule; without them it is a write with
// no record.
export type DiagnosticOptions = { category?: FailureCategory; operation?: string | null; recordedState?: string | null };
export const diagnosticFor = (message: string, code: string, { category = classify(code).category, operation = null, recordedState = null }: DiagnosticOptions = {}) =>
  ({ message, from: -1, to: -1, code, category, ...diagnosticFields(code, { category, operation, recordedState }) });
