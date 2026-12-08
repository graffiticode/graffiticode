// D-3: the service-scope claim and admission deadline
// (docs/service-scope-contract.md). One parser, shared by Policy, which binds
// and enforces them, and the API, which passes them on.
//
//   serviceScope: {
//     serviceId,           a token naming the registered service
//     definitionVersion,   the service definition's digest (64 lowercase hex)
//     serviceJobId,        a token naming the job, for evidence only
//     actions: [op, ...],  registered write operations; non-empty, unique
//     limits: { maxOperations }   a positive integer: logical occurrences
//   }
//   deadline: an ISO-8601 instant
//
// A scope and a deadline come together: either without the other is refused.
// The claim's canonical form sorts `actions`; its digest is the canonical
// digest of that form. The deadline is normalized to UTC with milliseconds
// before it is bound, so two spellings of one instant bind identically.
// Unknown fields are refused, never dropped.

import { canonicalDigest } from "./canonical.js";
import { OPERATIONS } from "./protected-registry.js";

// The horizon (owner decision 3): at most 24 hours after Policy's clock when
// the admission is created.
export const SERVICE_SCOPE_HORIZON_MS = 24 * 60 * 60 * 1000;
export const MAX_SCOPE_ACTIONS = 16;
export const MAX_SCOPE_OPERATIONS = 10_000;

export type ServiceScope = Readonly<{
  serviceId: string;
  definitionVersion: string;
  serviceJobId: string;
  actions: readonly string[];
  limits: Readonly<{ maxOperations: number }>;
}>;

export type ParsedServiceScope = Readonly<{ scope: ServiceScope; scopeDigest: string; deadline: string }>;

// Which field is wrong, as `service-scope-invalid`'s `field` detail.
export type ScopeProblem = Readonly<{ field: string }>;

const TOKEN_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const DIGEST_RE = /^[0-9a-f]{64}$/;
// An RFC 3339 instant with an explicit offset; parsed, then normalized.
const INSTANT_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;

// A JSON object: from a request body, or a stored record (whose objects may
// come from another realm).
const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  Object.prototype.toString.call(v) === "[object Object]";
const onlyKeys = (v: Record<string, unknown>, keys: readonly string[]) => Object.keys(v).every(k => keys.includes(k)) && keys.every(k => k in v);
const isToken = (v: unknown): v is string => typeof v === "string" && v.length <= 64 && TOKEN_RE.test(v);

// A write operation the protected registry knows. Signing never needs a
// scope: a preview never carries one.
export const isScopeAction = (op: unknown): op is string =>
  typeof op === "string" && Object.prototype.hasOwnProperty.call(OPERATIONS, op) && (OPERATIONS as Record<string, { kind: string }>)[op].kind === "write";

// The normalized deadline, or null.
export const normalizeDeadline = (value: unknown): string | null => {
  if (typeof value !== "string" || !INSTANT_RE.test(value)) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
};

// The canonical claim, or the field that's wrong. The deadline's horizon is
// not checked here: it depends on Policy's clock, and only when an admission
// is created (deadlineProblem).
export const parseServiceScope = (scope: unknown, deadline: unknown): ParsedServiceScope | ScopeProblem => {
  if (scope === undefined || scope === null) return { field: "service-scope" };
  if (!isPlainObject(scope) || !onlyKeys(scope, ["serviceId", "definitionVersion", "serviceJobId", "actions", "limits"])) return { field: "service-scope" };
  if (!isToken(scope.serviceId)) return { field: "service-id" };
  if (typeof scope.definitionVersion !== "string" || !DIGEST_RE.test(scope.definitionVersion)) return { field: "definition-version" };
  if (!isToken(scope.serviceJobId)) return { field: "service-job-id" };
  const actions = scope.actions;
  if (!Array.isArray(actions) || actions.length === 0 || actions.length > MAX_SCOPE_ACTIONS || !actions.every(isScopeAction) || new Set(actions).size !== actions.length) {
    return { field: "actions" };
  }
  const limits = scope.limits;
  if (!isPlainObject(limits) || !onlyKeys(limits, ["maxOperations"])) return { field: "limits" };
  const max = limits.maxOperations;
  if (!Number.isInteger(max) || (max as number) < 1 || (max as number) > MAX_SCOPE_OPERATIONS) return { field: "limits" };
  const normalized = normalizeDeadline(deadline);
  if (normalized === null) return { field: "deadline" };
  const canonical: ServiceScope = Object.freeze({
    serviceId: scope.serviceId,
    definitionVersion: scope.definitionVersion,
    serviceJobId: scope.serviceJobId,
    actions: Object.freeze([...(actions as string[])].sort()),
    limits: Object.freeze({ maxOperations: max as number }),
  });
  return Object.freeze({ scope: canonical, scopeDigest: canonicalDigest(canonical), deadline: normalized });
};

export const isScopeProblem = (v: ParsedServiceScope | ScopeProblem): v is ScopeProblem => "field" in v;

// Whether a deadline may bind a new admission now: after `now`, and within
// the horizon. "passed" and "horizon" are different refusals.
export const deadlineProblem = (deadline: string, now: number): "passed" | "horizon" | null => {
  const ms = Date.parse(deadline);
  if (!(ms > now)) return "passed";
  if (ms - now > SERVICE_SCOPE_HORIZON_MS) return "horizon";
  return null;
};

// Whether the deadline has passed, by Policy's clock.
export const deadlinePassed = (deadline: string | null | undefined, now: number): boolean =>
  typeof deadline === "string" && !(Date.parse(deadline) > now);

// Whether `narrower` only narrows `wider` (a repair's scope): the same service
// and definition, a subset of its actions, and no larger budget.
export const narrowsScope = (wider: ServiceScope, narrower: ServiceScope): boolean =>
  narrower.serviceId === wider.serviceId &&
  narrower.definitionVersion === wider.definitionVersion &&
  narrower.actions.every(op => wider.actions.includes(op)) &&
  narrower.limits.maxOperations <= wider.limits.maxOperations;
