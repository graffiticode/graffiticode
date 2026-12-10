// Service-job grants (docs/m1-w6-service-worker-design.md §4): issuance,
// renewal, reauthorization and revocation, and the exchange check that
// /internal/act-as runs for the two service-job purposes.
//
// Issuance, reauthorization and revocation are called by an installation's
// listed issuer (the registry's `serviceJobGrants` callers: Graffiticode's
// mcp-run@) presenting the user's own verified credential; the uid is the one
// that credential proves, never one the caller names, and a delegated token
// (any `act` claim) is refused. Renewal and the exchange are called by the
// service-job worker (the registry's `service-job` actAs caller, jobs-run@).
// Every request is audited, refusals included, with the uid pseudonymized
// and no grant or credential in the record.
//
// The issuance record (storage/service-job-grants.js):
//   { key, installation, uid, jobId, stepId, authorization, authz,
//     writeNotAfter, issued: { writeGrant, observeGrant, observeNotAfter },
//     createdAt, updatedAt, revokedAt, executionRef, admittedAt,
//     period, seq, observeGrant, observeNotAfter,
//     periods: { "<n>": { startedAt, cap, provisional, source } } }
//
// Observation periods and their caps. Period 1's cap is the execution's
// admission (Policy's admittedAt) + 30 days. Until the execution reference is
// bound, admission is unknown: the job's own save is admitted after issuance,
// but an adopted execution may have been admitted long before. So until then
// period 1's cap is provisional, issuance + 24 hours (the first observe
// grant's own term, so nothing longer is ever signed without an admission
// time), and an observe grant can't be exchanged at all: the exchange refuses
// `execution-unbound`, so no read token exists before the cap is
// authoritative. The worker binds by renewing, which it may do at any time
// after submitting. The binding is written only in the transaction that
// issues the renewed grant, after both of Policy's answers; a refused renewal
// binds nothing. Binding sets the cap to admittedAt + 30 days, which for an
// older, adopted execution can be well short of issuance + 30 days, or
// already past; a renewal is refused only once the cap has passed, and every
// grant and token is clipped to it. Each reauthorization starts period
// n + 1, capped 30 days after it.
//
// Reaching a cap ends observation authority; it never settles the execution.
// Policy alone says whether an execution is settled.

import { canonicalDigest } from "@graffiticode/common/canonical";
import {
  ConflictError, InvalidArgumentError, NotFoundError, UnauthenticatedError, UnauthorizedError, UnavailableError,
} from "@graffiticode/common/errors";
import { issuanceRecordId } from "../storage/service-job-grants.js";
import { judgeUnsettled, judgeValidation } from "./policy-reader.js";
import { STEP_ID_RE, ServiceJobGrantError, UID_RE, signServiceJobGrant, verifyServiceJobGrant } from "./grant.js";

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
export const WRITE_GRACE = 15 * MINUTE; // write grant: deadlineAt + 15 minutes
export const OBSERVE_TERM = 24 * HOUR; // each observe grant
export const PERIOD_CAP = 30 * DAY; // an observation period's cap
export const TOKEN_LIFE = 5 * MINUTE; // an exchanged token, at most
// A new save's deadline, at most this far ahead: D-3's admission horizon
// (owner decision, 2026-12-10). A repeated issuance keeps its original one.
export const DEADLINE_HORIZON = 24 * HOUR;
export const SAVE_ACTION = "learnosity.write-items";

const DIGEST_RE = /^[a-f0-9]{64}$/;
const ID_RE = /^[A-Za-z0-9_:.-]{1,256}$/;

// A refusal with a stable reason (the error message), mapped to its status
// by common's error handler.
const STATUS = {
  400: InvalidArgumentError,
  401: UnauthenticatedError,
  403: UnauthorizedError,
  404: NotFoundError,
  409: ConflictError,
  503: UnavailableError,
};
export class Refusal extends Error {
  constructor(status, reason) {
    super(reason);
    this.status = status;
    this.reason = reason;
  }
}
const refusal = (status, reason) => new Refusal(status, reason);
export const toHttpError = r => new STATUS[r.status](r.reason);

// The save authorization, exactly the fields the grant binds, or null.
export const normalizeAuthorization = a => {
  if (!a || typeof a !== "object" || Array.isArray(a)) return null;
  const { identity, connectionId, taskId, inputDigest, definitionDigest, action, maxOperations, deadlineAt } = a;
  const keys = Object.keys(a).sort().join(",");
  if (keys !== "action,connectionId,deadlineAt,definitionDigest,identity,inputDigest,maxOperations,taskId") return null;
  if (!DIGEST_RE.test(identity ?? "") || !ID_RE.test(connectionId ?? "") || !ID_RE.test(taskId ?? "") ||
      !DIGEST_RE.test(inputDigest ?? "") || !DIGEST_RE.test(definitionDigest ?? "") ||
      action !== SAVE_ACTION || maxOperations !== 1 || !Number.isSafeInteger(deadlineAt) || deadlineAt <= 0) return null;
  return { identity, connectionId, taskId, inputDigest, definitionDigest, action, maxOperations, deadlineAt };
};

// An execution reference, as Policy names one (#599, #603), or null.
export const normalizeReference = r => {
  if (!r || typeof r !== "object" || Array.isArray(r)) return null;
  if (r.protocol === "command" && Object.keys(r).length === 2 && ID_RE.test(r.commandId ?? "")) return { protocol: "command", commandId: r.commandId };
  if (r.protocol === "legacy" && Object.keys(r).length === 2 && ID_RE.test(r.invocationId ?? "")) return { protocol: "legacy", invocationId: r.invocationId };
  return null;
};
const sameReference = (a, b) => canonicalDigest(a) === canonicalDigest(b);

// The credential a verified token came from, as revocation.js checks it: the
// `src` claim auth's own access tokens carry (an API key or a session), and a
// Firebase ID token's auth_time. Null: nothing names it, and nothing could
// tell when it's revoked.
export const sourceOf = claims => {
  const src = claims?.src;
  let source = null;
  if (src && typeof src === "object" && (src.kind === "api-key" || src.kind === "session") && ID_RE.test(src.id ?? "")) {
    source = { kind: src.kind, id: src.id };
  }
  if (claims?.firebase && typeof claims.firebase === "object" && Number.isSafeInteger(claims.auth_time)) {
    source = { ...(source ?? { kind: "firebase" }), authTime: claims.auth_time };
  }
  return source;
};

/**
 * @param {{
 *   key: string,
 *   store: import("../storage/service-job-grants.js").IssuanceStore,
 *   policy: import("./policy-reader.js").PolicyReader,
 *   revocation: { check(args: { installation: string, uid: string, source: any, createdAt: number }): Promise<string | null> },
 *   identifyIssuer: (req: any) => Promise<{ email: string, installation: string }>,
 *   identifyWorker: (req: any) => Promise<{ email: string, installation: string, role: string }>,
 *   verifyCredential: (token: string) => Promise<any>,
 *   createAccessToken: (args: { uid: string, additionalClaims: object, expiresAt?: number }) => Promise<string>,
 *   audit: (record: object) => void,
 *   pseudonymize: (value: unknown) => string | null,
 *   now: () => number,
 * }} deps
 */
export const createServiceJobGrants = ({ key, store, policy, revocation, identifyIssuer, identifyWorker, verifyCredential, createAccessToken, audit, pseudonymize, now }) => {
  const sign = (record, purpose, { period, seq, issuedAt, notAfter }) => signServiceJobGrant(key, {
    purpose,
    installation: record.installation,
    uid: record.uid,
    subject: `${record.jobId}:${record.stepId}`,
    authz: record.authz,
    record: issuanceRecordId(record.key),
    period,
    seq,
    issuedAt,
    notAfter,
  });

  // Each operation: audit the outcome, refusals included, then answer.
  const run = async (event, body, fn) => {
    const record = { event };
    try {
      const result = await fn(record, body ?? {});
      audit({ ...record, outcome: "allowed" });
      return result;
    } catch (err) {
      if (err instanceof Refusal) {
        audit({ ...record, outcome: "denied", reason: err.reason });
        throw toHttpError(err);
      }
      audit({ ...record, outcome: "error" });
      throw err;
    }
  };

  const caller = async (identify, req, record) => {
    try {
      const c = await identify(req);
      record.caller = c.email;
      record.installation = c.installation;
      return c;
    } catch (err) {
      // As the act-as route answers: 403 for an identity not listed, 401 otherwise.
      throw refusal(err instanceof UnauthorizedError ? 403 : 401, "caller-rejected");
    }
  };

  // The user's own credential: the uid it proves, and the credential it came
  // from. A delegated token is refused; an outage is 503, never a refusal of
  // the user.
  const user = async (credential, record) => {
    if (typeof credential !== "string" || !credential || credential.length > 8192) throw refusal(400, "bad-request");
    let claims;
    try {
      claims = await verifyCredential(credential);
    } catch (err) {
      if (err instanceof UnauthenticatedError || /^auth\//.test(String(err?.code ?? ""))) throw refusal(401, "credential-rejected");
      throw refusal(503, "credential-unavailable");
    }
    if (!claims || typeof claims !== "object" || typeof claims.uid !== "string" || !claims.uid) throw refusal(503, "credential-unavailable");
    if (claims.act !== undefined) throw refusal(401, "delegated-credential");
    if (!UID_RE.test(claims.uid)) throw refusal(400, "unsupported-uid");
    record.uid = pseudonymize(claims.uid);
    const source = sourceOf(claims);
    if (!source) throw refusal(401, "credential-source-unknown");
    return { uid: claims.uid, source };
  };

  const stepOf = (body, record) => {
    const { jobId, stepId } = body;
    if (typeof jobId !== "string" || !STEP_ID_RE.test(jobId) || typeof stepId !== "string" || !STEP_ID_RE.test(stepId)) throw refusal(400, "bad-request");
    record.jobId = jobId;
    record.stepId = stepId;
    return { jobId, stepId };
  };

  // The revocation checks (./revocation.js); a store that can't be read is 503.
  const unrevoked = async ({ installation, uid, source, createdAt }) => {
    let reason;
    try {
      reason = await revocation.check({ installation, uid, source, createdAt });
    } catch {
      throw refusal(503, "revocation-unavailable");
    }
    if (reason) throw refusal(403, reason);
  };
  const recordUnrevoked = (rec, period) => {
    if (rec.revokedAt) throw refusal(403, "revoked");
    return unrevoked({ installation: rec.installation, uid: rec.uid, source: rec.periods?.[String(period)]?.source ?? null, createdAt: rec.createdAt });
  };

  // What Policy must establish before any observation authority is issued
  // beyond the first grant: the execution reference (checked against the
  // record's, or validated and bound if it has none, with its admission
  // time), and that the execution is still unsettled. Anything else refuses.
  // Asks Policy both questions and writes nothing. A refusal or failure
  // here leaves the record exactly as it was: no reference, no cap, and no
  // change to whether an observe grant may be exchanged. The answer is
  // committed by bind(), inside the transaction that issues the grant.
  const judge = async (rec, ref) => {
    let admittedAt;
    if (rec.executionRef) {
      if (!sameReference(rec.executionRef, ref)) throw refusal(409, "grant-request-mismatch");
      admittedAt = rec.admittedAt;
    } else {
      const v = await judgeValidation(policy, { installation: rec.installation, uid: rec.uid, authorization: rec.authorization, ref });
      if (v.verdict === "unavailable") throw refusal(503, "policy-unavailable");
      if (v.verdict === "admission-unknown") throw refusal(409, "admission-unknown");
      if (v.verdict !== "valid") throw refusal(409, "execution-mismatch");
      admittedAt = v.admittedAt;
    }
    const executionRef = rec.executionRef ?? ref;
    const u = await judgeUnsettled(policy, { installation: rec.installation, uid: rec.uid, authorization: rec.authorization, ref: executionRef });
    if (u.verdict === "unavailable") throw refusal(503, "policy-unavailable");
    if (u.verdict === "settled") throw refusal(409, "execution-settled");
    if (u.verdict === "mismatch") throw refusal(409, "execution-mismatch");
    if (u.verdict === "admission-unknown") throw refusal(409, "admission-unknown");
    if (u.verdict !== "unsettled") throw refusal(409, "execution-state-unknown");
    // Policy's two answers must agree on when it admitted the execution.
    if (u.admittedAt !== admittedAt) throw refusal(409, "admission-unknown");
    return { executionRef, admittedAt };
  };

  // The cap a period has once the judged execution is bound: period 1's
  // provisional cap becomes admission + 30 days.
  const capOnceBound = (rec, period, judged) => {
    const p = rec.periods[String(period)];
    return p.provisional ? judged.admittedAt + PERIOD_CAP : p.cap;
  };

  // Inside a transaction: the record with the judged execution bound. A
  // record bound meanwhile must name the same reference (the concurrent
  // bind race); a record already bound is returned as it is.
  const bind = (current, judged) => {
    if (current.executionRef) {
      if (!sameReference(current.executionRef, judged.executionRef)) throw refusal(409, "grant-request-mismatch");
      return current;
    }
    const periods = { ...current.periods };
    if (periods["1"]?.provisional) periods["1"] = { ...periods["1"], cap: judged.admittedAt + PERIOD_CAP, provisional: false };
    return { ...current, executionRef: judged.executionRef, admittedAt: judged.admittedAt, periods };
  };

  const respond = (rec, extra = {}) => ({
    record: issuanceRecordId(rec.key),
    authz: rec.authz,
    period: rec.period,
    periodCap: rec.periods[String(rec.period)].cap,
    observeGrant: rec.observeGrant,
    observeNotAfter: rec.observeNotAfter,
    ...extra,
  });
  const issued = (id, rec) => ({
    record: id,
    authz: rec.authz,
    writeGrant: rec.issued.writeGrant,
    writeNotAfter: rec.writeNotAfter,
    observeGrant: rec.issued.observeGrant,
    observeNotAfter: rec.issued.observeNotAfter,
  });

  // POST /internal/service-job-grants
  //   { credential, jobId, stepId, authorization }
  const issue = (req) => run("service-job-grant-issue", req.body, async (record, body) => {
    const issuer = await caller(identifyIssuer, req, record);
    const { uid, source } = await user(body.credential, record);
    const { jobId, stepId } = stepOf(body, record);
    const authorization = normalizeAuthorization(body.authorization);
    if (!authorization) throw refusal(400, "bad-request");
    const key = `${issuer.installation}:${jobId}:${stepId}`;
    const id = issuanceRecordId(key);
    const authz = canonicalDigest(authorization);
    const writeNotAfter = authorization.deadlineAt + WRITE_GRACE;
    // The key is never rebound: the same principal, authorization and write
    // expiry get the original grants back, even past the deadline and their
    // expiry; any other field is a mismatch.
    const same = current => {
      if (current.installation !== issuer.installation || current.uid !== uid || current.authz !== authz || current.writeNotAfter !== writeNotAfter) {
        throw refusal(409, "grant-request-mismatch");
      }
      if (current.revokedAt) throw refusal(403, "revoked");
    };
    const existing = await store.get(id);
    if (existing) same(existing);
    const t = now();
    await unrevoked({ installation: issuer.installation, uid, source, createdAt: existing?.createdAt ?? t });
    if (existing) {
      record.repeat = true;
      return issued(id, existing);
    }
    const out = await store.transact(id, current => {
      if (current) {
        same(current);
        return { result: { rec: current, repeat: true } };
      }
      // Only a new issuance is held to the horizon.
      if (authorization.deadlineAt <= t || authorization.deadlineAt > t + DEADLINE_HORIZON) throw refusal(400, "bad-deadline");
      const provisionalCap = t + OBSERVE_TERM;
      const observeNotAfter = provisionalCap;
      const fresh = {
        key,
        installation: issuer.installation,
        uid,
        jobId,
        stepId,
        authorization,
        authz,
        writeNotAfter,
        createdAt: t,
        updatedAt: t,
        revokedAt: null,
        executionRef: null,
        admittedAt: null,
        period: 1,
        seq: 0,
        observeNotAfter,
        periods: { 1: { startedAt: t, cap: provisionalCap, provisional: true, source } },
      };
      const writeGrant = sign(fresh, "service-job", { period: 1, seq: 0, issuedAt: t, notAfter: writeNotAfter });
      const observeGrant = sign(fresh, "service-job-observe", { period: 1, seq: 0, issuedAt: t, notAfter: observeNotAfter });
      const rec = { ...fresh, observeGrant, issued: { writeGrant, observeGrant, observeNotAfter } };
      return { write: rec, result: { rec, repeat: false } };
    });
    record.repeat = out.repeat;
    return issued(id, out.rec);
  });

  // The worker's grant, and the issuance record it names, both still good.
  const presented = async (token, record) => {
    let grant;
    try {
      grant = verifyServiceJobGrant(key, token, now());
    } catch (err) {
      if (err instanceof ServiceJobGrantError) throw refusal(403, `grant-${err.reason}`);
      throw err;
    }
    record.uid = pseudonymize(grant.uid);
    const rec = await store.get(grant.record);
    if (!rec) throw refusal(403, "unknown-issuance");
    if (rec.installation !== grant.installation || rec.uid !== grant.uid || rec.authz !== grant.authz ||
        `${rec.jobId}:${rec.stepId}` !== grant.subject || !rec.periods?.[String(grant.period)]) throw refusal(403, "grant-record-mismatch");
    await recordUnrevoked(rec, grant.period);
    return { grant, rec };
  };

  // POST /internal/service-job-grants/renew { grant, executionRef }
  const renew = (req) => run("service-job-grant-renew", req.body, async (record, body) => {
    const worker = await caller(identifyWorker, req, record);
    if (worker.role !== "service-job") throw refusal(403, "caller-not-permitted");
    const { grant, rec } = await presented(body.grant, record);
    if (grant.purpose !== "service-job-observe") throw refusal(403, "grant-wrong-purpose");
    if (grant.installation !== worker.installation) throw refusal(403, "grant-installation-mismatch");
    record.period = grant.period;
    record.seq = grant.seq;
    const ref = normalizeReference(body.executionRef);
    if (!ref) throw refusal(400, "bad-request");
    if (grant.period !== rec.period || (grant.seq !== rec.seq && grant.seq !== rec.seq - 1)) throw refusal(403, "grant-superseded");
    const judged = await judge(rec, ref);
    // Refused only once the period's cap has passed. A grant whose
    // provisional expiry lies past the authoritative cap is renewed, and the
    // new grant is clipped to the window that remains.
    if (now() >= capOnceBound(rec, grant.period, judged)) throw refusal(409, "observation-expired");
    const t = now();
    const out = await store.transact(grant.record, found => {
      if (!found) throw refusal(404, "unknown-issuance");
      if (found.revokedAt) throw refusal(403, "revoked");
      if (found.period !== grant.period) throw refusal(403, "grant-superseded");
      const current = bind(found, judged);
      // A repeat of a renewal already made (its answer lost) gets that one.
      if (current.seq === grant.seq + 1) return { result: current };
      if (current.seq !== grant.seq) throw refusal(403, "grant-superseded");
      const periodCap = current.periods[String(current.period)].cap;
      if (t >= periodCap) throw refusal(409, "observation-expired");
      const observeNotAfter = Math.min(t + OBSERVE_TERM, periodCap);
      const seq = current.seq + 1;
      const observeGrant = sign(current, "service-job-observe", { period: current.period, seq, issuedAt: t, notAfter: observeNotAfter });
      const next = { ...current, seq, observeGrant, observeNotAfter, updatedAt: t };
      return { write: next, result: next };
    });
    return respond(out, { seq: out.seq });
  });

  // POST /internal/service-job-grants/reauthorize
  //   { credential, jobId, stepId, authorization, executionRef }
  // A new observation period, from fresh user authentication, and only while
  // Policy reports the execution unsettled. Never a write grant; the
  // deadline, the authorization and the reference unchanged.
  const reauthorize = (req) => run("service-job-grant-reauthorize", req.body, async (record, body) => {
    const issuer = await caller(identifyIssuer, req, record);
    const { uid, source } = await user(body.credential, record);
    const { jobId, stepId } = stepOf(body, record);
    const authorization = normalizeAuthorization(body.authorization);
    const ref = normalizeReference(body.executionRef);
    if (!authorization || !ref) throw refusal(400, "bad-request");
    const id = issuanceRecordId(`${issuer.installation}:${jobId}:${stepId}`);
    const rec = await store.get(id);
    if (!rec) throw refusal(404, "unknown-issuance");
    if (rec.uid !== uid) throw refusal(403, "uid-mismatch");
    if (rec.revokedAt) throw refusal(403, "revoked");
    if (rec.authz !== canonicalDigest(authorization)) throw refusal(409, "grant-request-mismatch");
    // The fresh credential is the new period's source.
    await unrevoked({ installation: rec.installation, uid, source, createdAt: rec.createdAt });
    const judged = await judge(rec, ref);
    const t = now();
    const out = await store.transact(id, found => {
      if (!found) throw refusal(404, "unknown-issuance");
      if (found.revokedAt) throw refusal(403, "revoked");
      const current = bind(found, judged);
      const period = current.period + 1;
      const periodCap = t + PERIOD_CAP;
      const observeNotAfter = Math.min(t + OBSERVE_TERM, periodCap);
      const observeGrant = sign(current, "service-job-observe", { period, seq: 0, issuedAt: t, notAfter: observeNotAfter });
      const periods = { ...current.periods, [String(period)]: { startedAt: t, cap: periodCap, provisional: false, source } };
      const next = { ...current, period, seq: 0, periods, observeGrant, observeNotAfter, updatedAt: t };
      return { write: next, result: next };
    });
    record.period = out.period;
    return respond(out);
  });

  // POST /internal/service-job-grants/revoke { credential, jobId, stepId }
  // The user stops the job's delegated authority. One-way; idempotent.
  const revoke = (req) => run("service-job-grant-revoke", req.body, async (record, body) => {
    const issuer = await caller(identifyIssuer, req, record);
    const { uid } = await user(body.credential, record);
    const { jobId, stepId } = stepOf(body, record);
    const id = issuanceRecordId(`${issuer.installation}:${jobId}:${stepId}`);
    const t = now();
    const out = await store.transact(id, current => {
      if (!current) throw refusal(404, "unknown-issuance");
      if (current.uid !== uid) throw refusal(403, "uid-mismatch");
      if (current.revokedAt) return { result: current };
      const next = { ...current, revokedAt: t, updatedAt: t };
      return { write: next, result: next };
    });
    return { record: id, revokedAt: out.revokedAt };
  });

  // The /internal/act-as exchange for a service-job purpose. `caller` is the
  // act-as caller, already identified and allowed this purpose by its role.
  // Returns { accessToken, expiresIn } or throws a Refusal.
  const exchange = async ({ caller: worker, purpose, uid, subject, token, record }) => {
    const { grant, rec } = await presented(token, record);
    if (grant.purpose !== purpose) throw refusal(403, "grant-wrong-purpose");
    if (grant.uid !== uid) throw refusal(403, "grant-uid-mismatch");
    if (grant.subject !== subject) throw refusal(403, "grant-subject-mismatch");
    if (grant.installation !== worker.installation) throw refusal(403, "grant-installation-mismatch");
    const t = now();
    let expiresAt = Math.min(t + TOKEN_LIFE, grant.notAfter);
    if (purpose === "service-job") {
      if (grant.period !== 1 || grant.seq !== 0 || grant.notAfter !== rec.writeNotAfter) throw refusal(403, "grant-record-mismatch");
    } else {
      // No read token before the cap is authoritative, and none past it.
      if (!rec.executionRef) throw refusal(409, "execution-unbound");
      const cap = rec.periods[String(grant.period)].cap;
      if (t >= cap) throw refusal(409, "observation-expired");
      expiresAt = Math.min(expiresAt, cap);
    }
    const accessToken = await createAccessToken({
      uid,
      additionalClaims: { act: { sub: worker.email, purpose, subject, installation: grant.installation, authz: grant.authz } },
      expiresAt,
    });
    return { accessToken, expiresIn: Math.max(0, Math.floor((expiresAt - t) / 1000)) };
  };

  return { issue, renew, reauthorize, revoke, exchange };
};
