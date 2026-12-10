// Security audit records. One record per decision — allowed or denied — with
// principals pseudonymized: Graffiticode uids can be wallet addresses, which
// must never be logged. Records never carry tokens, secrets, request bodies or
// argument values; an args digest is the most a record says about a request.
//
// The field allowlist is not enough on its own (spec AUDIT-01): a refused
// request can put an email or payload text in a field a record copies, such
// as `op`. So every field also has a validator. Names come from the registry,
// identifiers must have their bounded server-side form, enumerations their
// listed values; anything else is recorded as "invalid", never as given.

import { createHmac } from "node:crypto";
import { OPERATIONS, operationSteps, protectedFunctionsForLang, MAX_CONDITIONAL_ATTEMPTS } from "@graffiticode/common/protected-registry";
import { REASON_CATEGORIES, FAILURE_CATEGORIES, underlyingReason, classify } from "@graffiticode/common/failures";
import { currentRequestId, requestContextMiddleware } from "@graffiticode/common/request-context";
import { isInstallationId } from "@graffiticode/common/installations";

// One JSON line on stdout per record. On Cloud Run that is the
// run.googleapis.com/stdout log, with `jsonPayload.logName="security_audit"`.
export const auditSink = record => {
  console.log(JSON.stringify({ logName: "security_audit", ...record }));
};

export const createPseudonymizer = ({ secret }) => {
  if (typeof secret !== "string" || secret.length < 16) {
    throw new Error("audit pseudonymization secret must be at least 16 characters");
  }
  return value =>
    value == null ? null : createHmac("sha256", secret).update(String(value)).digest("hex").slice(0, 24);
};

// The request a record belongs to (spec AUDIT-01 correlation). Each HTTP
// request runs inside its own context with a server-generated id
// (requestContextMiddleware); a record written within it carries that id, so
// even a refusal before any invocation or verified token is traceable. The
// context lives in common (request-context.ts), so a public error made in the
// same request carries the same id; it is re-exported here for its importers.
export { currentRequestId, requestContextMiddleware };

const INVALID = "invalid";
const match = re => v => (typeof v === "string" && re.test(v) ? v : INVALID);
const oneOf = values => v => (values.includes(v) ? v : INVALID);
const SLUG = /^[a-z][a-z0-9-]{0,47}$/;
const UUIDISH = /^[A-Za-z0-9-]{8,64}$/;
// The gateway's request id (X-Graffiticode-Request-Id): exactly a UUID, as the
// API mints them (randomUUID), and nothing else of an otherwise accepted length.
export const GATEWAY_REQUEST_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// Ids as servers mint them: never an address, an email or free text.
const ID = /^[A-Za-z0-9_.:-]{1,128}$/;
const notAnAddress = v => (typeof v === "string" && /^0x[0-9a-fA-F]{6,}/.test(v) ? INVALID : v);
const id = v => notAnAddress(match(ID)(v));
// D-3: a service account the gateway attested, as the registry lists it, or
// the fixed marker for one it doesn't (installations.ts attestedCaller).
// Only a service account's address is ever recorded: anything else is
// "invalid", never its value.
const SERVICE_ACCOUNT = /^[a-z][a-z0-9-]{4,62}@[a-z][a-z0-9-]{4,62}\.iam\.gserviceaccount\.com$/;
const attestedCaller = v => (v === "unrecognized" || (typeof v === "string" && SERVICE_ACCOUNT.test(v)) ? v : INVALID);

// Reasons a record may carry: every classified refusal (possibly wrapped by
// Broker), and the annotations of allowed or recorded outcomes.
const ANNOTATIONS = [
  "canary-during-maintenance", "system-preview", "publication", "new", "reused", "outcome-not-recorded",
  "unclassified-reason", "succeeded", "failed", "partial", "uncertain",
  // Reconciliation's verdicts and findings (WRITE-02, W5).
  "applied", "unresolved", "no-evidence", "evidence-format-unknown", "read-failed", "resolution-conflict",
  // C5d: a receipt that records a definite staging refusal (final, never read).
  "refused",
  // Commands (B5): a key the legacy path holds, and a lease taken over.
  "legacy-key", "takeover",
  // Save heads (M1/W6): an attempt adopted (the same save, another scope or
  // deadline), and an execution reference validated for a save.
  "adoptable", "validated",
];
const reason = v => {
  if (typeof v !== "string") return INVALID;
  if (ANNOTATIONS.includes(v) || REASON_CATEGORIES[underlyingReason(v)]) return v;
  return INVALID;
};

// Registry-derived names, checked against the record's own context.
const op = v => (typeof v === "string" && Object.prototype.hasOwnProperty.call(OPERATIONS, v) ? v : INVALID);

const VALIDATORS = {
  event: match(SLUG),
  outcome: oneOf(["allowed", "denied", "succeeded", "failed", "partial", "uncertain", "replayed"]),
  reason,
  category: oneOf([...FAILURE_CATEGORIES]),
  lang: match(/^\d{4}$/),
  op,
  // `record` from registry v10: a step that records an outcome and sends nothing.
  purpose: oneOf(["dispatch", "sign", "replay", "record"]),
  connectionId: v => notAnAddress(match(/^conn-[A-Za-z0-9_-]{1,120}$/)(v)),
  registryVersion: v => (Number.isInteger(v) ? v : INVALID),
  decisionId: match(UUIDISH),
  jti: match(UUIDISH),
  opid: v => notAnAddress(match(/^[A-Za-z0-9_.:-]{1,128}\/[A-Za-z0-9_.:-]{1,64}\/[A-Za-z0-9_.:-]{1,128}$/)(v)),
  invocationId: v => notAnAddress(match(/^(inv|sys)-[A-Za-z0-9-]{1,64}$/)(v)),
  stage: id,
  publicationId: v => notAnAddress(match(/^pub-[A-Za-z0-9_-]{1,120}$/)(v)),
  requestId: match(UUIDISH),
  attemptId: match(UUIDISH),
  provenance: oneOf(["user", "publication", "system", "anonymous"]),
  callerRole: oneOf(["broker", "compiler", "console", "gateway", "policy"]),
  // The installation a record acts in (I2.1), recorded since the D-3 audit
  // change; before it, records named only the caller's role.
  installation: v => (isInstallationId(v) ? v : INVALID),
  // D-3: on a scoped allocation's or repair's records, the API caller the
  // authenticated gateway attested (labelled as such: Policy saw the header,
  // it didn't verify the caller itself), and the gateway's own request id.
  gatewayAttestedCaller: attestedCaller,
  gatewayRequestId: match(GATEWAY_REQUEST_ID),
  // Contract v2 (W4): the admitted plan, by its digest.
  planDigest: match(/^[a-f0-9]{64}$/),
  // Commands (B5): `c:` and a key digest, never the key itself.
  commandId: match(/^c:[a-f0-9]{64}$/),
  // C5: the item an item-scoped execution acts on, and which attempt of a
  // conditional step a decision is for (decision 5).
  itemId: v => notAnAddress(match(/^[A-Za-z0-9_:.-]{1,200}$/)(v)),
  attempt: v => (Number.isInteger(v) && v >= 1 && v <= MAX_CONDITIONAL_ATTEMPTS ? v : INVALID),
  // C5 (decision 4): a capture under the public-capture exception.
  publicCapture: v => (typeof v === "boolean" ? v : INVALID),
};
// `fn` and `step` need the record's lang and op to be checked.
const fnFor = (fn, lang) => (typeof fn === "string" && Object.prototype.hasOwnProperty.call(protectedFunctionsForLang(lang) || {}, fn) ? fn : INVALID);
const stepFor = (step, recordOp) => (typeof step === "string" && (operationSteps(recordOp) || []).some(s => s.id === step) ? step : INVALID);
const stepsFor = (steps, recordOp) => (Array.isArray(steps) ? steps.map(s => stepFor(s, recordOp)) : INVALID);

export const AUDIT_FIELDS = Object.freeze([...Object.keys(VALIDATORS), "fn", "step", "failedStep", "steps"]);

// `validate` exposes the per-field checks for tests.
export const validateAuditRecord = record => {
  const out: Record<string, unknown> = {};
  for (const [field, check] of Object.entries(VALIDATORS)) {
    // A command with no connection (C5) records none, rather than `invalid`.
    if (field === "connectionId" && record[field] === null) continue;
    if (record[field] !== undefined) out[field] = check(record[field]);
  }
  const recordOp = record.op;
  if (record.fn !== undefined) out.fn = fnFor(record.fn, record.lang);
  if (record.step !== undefined) out.step = stepFor(record.step, recordOp);
  if (record.failedStep !== undefined) out.failedStep = stepFor(record.failedStep, recordOp);
  if (record.steps !== undefined) out.steps = stepsFor(record.steps, recordOp);
  return out;
};

// Outcomes that are failures, so carry a category (spec AUDIT-01): the
// category of the record's reason, as responses report it (FAIL-01), unless
// the record gives one. Monitoring and the audit read the same category.
// Required: a failure whose category can't be determined (no reason, or one
// that isn't classified) is recorded with category "invalid", like any other
// field that fails its check. It is still written, so it still counts by
// outcome, and the uncategorized_failures metric shows the gap.
const FAILURE_OUTCOMES = ["denied", "failed", "partial", "uncertain"];
const withCategory = record => {
  if (!FAILURE_OUTCOMES.includes(record.outcome)) return record;
  if (record.category !== undefined) return record;
  const { category, classified } = classify(record.reason);
  return { ...record, category: classified ? category : INVALID };
};

export const createAudit = ({ sink, pseudonymize }) => record => {
  const requestId = record.requestId ?? currentRequestId();
  const out: Record<string, unknown> = { at: new Date().toISOString(), ...validateAuditRecord({ ...withCategory(record), requestId }) };
  if (record.uid !== undefined) out.user = pseudonymize(record.uid);
  if (record.ownerUid !== undefined) out.owner = pseudonymize(record.ownerUid);
  return sink(out);
};
