// Service-job grants (docs/m1-w6-service-worker-design.md §4): issuance,
// renewal, reauthorization and revocation, and the exchange check that
// /internal/act-as runs for the two service-job purposes.
//
// Issuance, reauthorization and revocation are called by a frontend (the MCP
// server) presenting the user's own verified credential; the uid is the one
// that credential proves, never one the caller names, and a delegated token
// (any `act` claim) is refused. Renewal and the exchange are called by the
// service-job worker (the registry's `service-job` actAs caller, jobs-run@).
// Every request is audited, refusals included, with the uid pseudonymized
// and no grant or credential in the record.

import { canonicalDigest } from "@graffiticode/common/canonical";
import {
  ConflictError, InvalidArgumentError, NotFoundError, UnauthenticatedError, UnauthorizedError, UnavailableError,
} from "@graffiticode/common/errors";
import { issuanceRecordId } from "../storage/service-job-grants.js";
import { judgeUnsettled, judgeValidation } from "./policy-reader.js";
import { ServiceJobGrantError, signServiceJobGrant, verifyServiceJobGrant } from "./grant.js";

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
export const WRITE_GRACE = 15 * MINUTE; // write grant: deadlineAt + 15 minutes
export const OBSERVE_TERM = 24 * HOUR; // each observe grant
export const PERIOD_CAP = 30 * DAY; // an observation period's cap
export const TOKEN_LIFE = 5 * MINUTE; // an exchanged token, at most
// How far ahead a save's deadline may be. Not fixed by the design: an upper
// bound so a write grant can't be made long-lived by its request.
export const MAX_DEADLINE_AHEAD = 7 * DAY;
export const SAVE_ACTION = "learnosity.write-items";

const STEP_ID_RE = /^[A-Za-z0-9_.-]{1,128}$/;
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

// An execution reference, as Policy names one (#599), or null.
export const normalizeReference = r => {
  if (!r || typeof r !== "object" || Array.isArray(r)) return null;
  if (r.protocol === "command" && Object.keys(r).length === 2 && ID_RE.test(r.commandId ?? "")) return { protocol: "command", commandId: r.commandId };
  if (r.protocol === "legacy" && Object.keys(r).length === 2 && ID_RE.test(r.invocationId ?? "")) return { protocol: "legacy", invocationId: r.invocationId };
  return null;
};
const sameReference = (a, b) => canonicalDigest(a) === canonicalDigest(b);

/**
 * @param {{
 *   key: string,
 *   store: import("../storage/service-job-grants.js").IssuanceStore,
 *   policy: import("./policy-reader.js").PolicyReader,
 *   identifyIssuer: (req: any) => Promise<{ email: string, installation: string }>,
 *   identifyWorker: (req: any) => Promise<{ email: string, installation: string, role: string }>,
 *   verifyCredential: (token: string) => Promise<any>,
 *   createAccessToken: (args: { uid: string, additionalClaims: object, expiresAt?: number }) => Promise<string>,
 *   audit: (record: object) => void,
 *   pseudonymize: (value: unknown) => string | null,
 *   now: () => number,
 * }} deps
 */
export const createServiceJobGrants = ({ key, store, policy, identifyIssuer, identifyWorker, verifyCredential, createAccessToken, audit, pseudonymize, now }) => {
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

  // The user's own credential: the uid it proves. A delegated token is
  // refused; an outage is 503, never a refusal of the user.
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
    record.uid = pseudonymize(claims.uid);
    return claims.uid;
  };

  const stepOf = (body, record) => {
    const { jobId, stepId } = body;
    if (!STEP_ID_RE.test(jobId ?? "") || !STEP_ID_RE.test(stepId ?? "")) throw refusal(400, "bad-request");
    record.jobId = jobId;
    record.stepId = stepId;
    return { jobId, stepId };
  };

  // The execution reference, checked against the record's, or validated by
  // Policy and bound in one transaction if the record has none. Returns the
  // record as it stands after.
  const bindReference = async (id, rec, ref) => {
    const principal = { installation: rec.installation, uid: rec.uid, authorization: rec.authorization, ref };
    if (rec.executionRef) {
      if (!sameReference(rec.executionRef, ref)) throw refusal(409, "grant-request-mismatch");
      return rec;
    }
    const verdict = await judgeValidation(policy, principal);
    if (verdict === "unavailable") throw refusal(503, "policy-unavailable");
    if (verdict !== "valid") throw refusal(409, "execution-mismatch");
    return store.transact(id, current => {
      if (!current) throw refusal(404, "unknown-issuance");
      if (current.revokedAt) throw refusal(403, "revoked");
      if (current.executionRef) {
        // Bound concurrently: this request is judged against that one.
        if (!sameReference(current.executionRef, ref)) throw refusal(409, "grant-request-mismatch");
        return { result: current };
      }
      const next = { ...current, executionRef: ref, updatedAt: now() };
      return { write: next, result: next };
    });
  };

  const respond = (rec, extra = {}) => ({
    record: issuanceRecordId(rec.key),
    authz: rec.authz,
    period: rec.period,
    periodCap: rec.periodCap,
    observeGrant: rec.observeGrant,
    observeNotAfter: rec.observeNotAfter,
    ...extra,
  });

  // POST /internal/service-job-grants
  const issue = (req) => run("service-job-grant-issue", req.body, async (record, body) => {
    const issuer = await caller(identifyIssuer, req, record);
    const uid = await user(body.credential, record);
    const { jobId, stepId } = stepOf(body, record);
    const authorization = normalizeAuthorization(body.authorization);
    if (!authorization) throw refusal(400, "bad-request");
    const t = now();
    if (authorization.deadlineAt <= t || authorization.deadlineAt > t + MAX_DEADLINE_AHEAD) throw refusal(400, "bad-deadline");
    const key = `${issuer.installation}:${jobId}:${stepId}`;
    const id = issuanceRecordId(key);
    const authz = canonicalDigest(authorization);
    const periodCap = t + PERIOD_CAP;
    const writeNotAfter = Math.min(authorization.deadlineAt + WRITE_GRACE, periodCap);
    const observeNotAfter = Math.min(t + OBSERVE_TERM, periodCap);
    const fresh = {
      key,
      installation: issuer.installation,
      uid,
      jobId,
      stepId,
      authorization,
      authz,
      writeNotAfter,
      period: 1,
      periodCap,
      seq: 0,
      observeNotAfter,
      executionRef: null,
      revokedAt: null,
      createdAt: t,
      updatedAt: t,
    };
    const writeGrant = sign(fresh, "service-job", { period: 1, seq: 0, issuedAt: t, notAfter: writeNotAfter });
    const observeGrant = sign(fresh, "service-job-observe", { period: 1, seq: 0, issuedAt: t, notAfter: observeNotAfter });
    const out = await store.transact(id, current => {
      if (current) {
        // The key is never rebound: the same principal, authorization and
        // write expiry get the original grants back, expired or not.
        if (current.installation !== fresh.installation || current.uid !== uid || current.authz !== authz || current.writeNotAfter !== writeNotAfter) {
          throw refusal(409, "grant-request-mismatch");
        }
        return { result: { rec: current, repeat: true } };
      }
      const rec = { ...fresh, issued: { writeGrant, observeGrant, observeNotAfter }, observeGrant };
      return { write: rec, result: { rec, repeat: false } };
    });
    record.repeat = out.repeat;
    const { rec } = out;
    return {
      record: id,
      authz: rec.authz,
      writeGrant: rec.issued.writeGrant,
      writeNotAfter: rec.writeNotAfter,
      observeGrant: rec.issued.observeGrant,
      observeNotAfter: rec.issued.observeNotAfter,
    };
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
        `${rec.jobId}:${rec.stepId}` !== grant.subject) throw refusal(403, "grant-record-mismatch");
    if (rec.revokedAt) throw refusal(403, "revoked");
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
    if (grant.notAfter >= rec.periodCap || now() >= rec.periodCap) throw refusal(409, "observation-expired");
    const bound = await bindReference(grant.record, rec, ref);
    const state = await judgeUnsettled(policy, { installation: bound.installation, uid: bound.uid, authorization: bound.authorization, ref: bound.executionRef });
    if (state === "unavailable") throw refusal(503, "policy-unavailable");
    if (state === "settled") throw refusal(409, "execution-settled");
    if (state === "mismatch") throw refusal(409, "execution-mismatch");
    if (state !== "unsettled") throw refusal(409, "execution-state-unknown");
    const t = now();
    const out = await store.transact(grant.record, current => {
      if (!current) throw refusal(404, "unknown-issuance");
      if (current.revokedAt) throw refusal(403, "revoked");
      if (current.period !== grant.period) throw refusal(403, "grant-superseded");
      // A repeat of a renewal already made (its answer lost) gets that one.
      if (current.seq === grant.seq + 1) return { result: current };
      if (current.seq !== grant.seq) throw refusal(403, "grant-superseded");
      const observeNotAfter = Math.min(t + OBSERVE_TERM, current.periodCap);
      const seq = current.seq + 1;
      const observeGrant = sign(current, "service-job-observe", { period: current.period, seq, issuedAt: t, notAfter: observeNotAfter });
      const next = { ...current, seq, observeGrant, observeNotAfter, updatedAt: t };
      return { write: next, result: next };
    });
    return respond(out, { seq: out.seq });
  });

  // POST /internal/service-job-grants/reauthorize
  //   { credential, jobId, stepId, authorization, executionRef }
  // A new observation period, from fresh user authentication. Never a write
  // grant; the deadline, the authorization and the reference unchanged.
  const reauthorize = (req) => run("service-job-grant-reauthorize", req.body, async (record, body) => {
    const issuer = await caller(identifyIssuer, req, record);
    const uid = await user(body.credential, record);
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
    const bound = await bindReference(id, rec, ref);
    const t = now();
    const out = await store.transact(id, current => {
      if (!current) throw refusal(404, "unknown-issuance");
      if (current.revokedAt) throw refusal(403, "revoked");
      if (!current.executionRef || !sameReference(current.executionRef, bound.executionRef)) throw refusal(409, "grant-request-mismatch");
      const period = current.period + 1;
      const periodCap = t + PERIOD_CAP;
      const observeNotAfter = Math.min(t + OBSERVE_TERM, periodCap);
      const observeGrant = sign(current, "service-job-observe", { period, seq: 0, issuedAt: t, notAfter: observeNotAfter });
      const next = { ...current, period, periodCap, seq: 0, observeGrant, observeNotAfter, updatedAt: t };
      return { write: next, result: next };
    });
    record.period = out.period;
    return respond(out);
  });

  // POST /internal/service-job-grants/revoke { credential, jobId, stepId }
  // The user stops the job's delegated authority. One-way; idempotent.
  const revoke = (req) => run("service-job-grant-revoke", req.body, async (record, body) => {
    const issuer = await caller(identifyIssuer, req, record);
    const uid = await user(body.credential, record);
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
    if (purpose === "service-job" && grant.notAfter !== rec.writeNotAfter) throw refusal(403, "grant-record-mismatch");
    const t = now();
    const expiresAt = Math.min(t + TOKEN_LIFE, grant.notAfter);
    const accessToken = await createAccessToken({
      uid,
      additionalClaims: { act: { sub: worker.email, purpose, subject, installation: grant.installation, authz: grant.authz } },
      expiresAt,
    });
    return { accessToken, expiresIn: Math.max(0, Math.floor((expiresAt - t) / 1000)) };
  };

  return { issue, renew, reauthorize, revoke, exchange };
};
