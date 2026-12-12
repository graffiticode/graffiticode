// Installation-wide revocation of service-job grants: an operator's act
// (owner's decision, 2026-12-11; docs/m1-w6-service-worker-design.md §4,
// "Revocation"). Only an authenticated human operator revokes, the owner or
// an operator the owner names, on the owner's approval, through
// scripts/service-job-revoke.js. No frontend or worker has a revocation
// endpoint, and nothing in a request path writes here.
//
//   service-job-revocations/<installation>
//     { revokedBefore, updatedAt, lastAct }
//   service-job-revocation-audit/<actId>
//     { schema, actId, event, installation, previousCutoff, newCutoff,
//       reason, operator: { email, verifiedVia, azp }, at }
//
// `revokedBefore` is the cutoff: every issuance record of the installation
// created at or before it is revoked at its next exchange, renewal or
// reauthorization (../service-job/revocation.js). It only moves forward.
//
// An act is one transaction. It reads the watermark and the act's audit
// record, then either refuses and writes nothing, or advances the watermark
// and creates the audit record together. The audit names the operator, the
// reason, the time, the installation and the previous and new cutoffs, and
// nothing else: no credential, grant, token, uid or job.
//
// The guards, each a refusal (OperatorRevocationRefused.reason):
//   previous-changed   the watermark isn't the `expectPrevious` the operator
//                      previewed (another act landed in between);
//   not-advancing      the cutoff isn't after the current watermark;
//   cutoff-in-future   the cutoff is after the act's own time;
//   act-conflict       the act id was used for a different act.
// A retry of a committed act (same id, same act) answers `replayed: true`
// and writes nothing.

import { isInstallationId } from "@graffiticode/common/installations";
import { SERVICE_JOB_GRANTS, SERVICE_JOB_REVOCATIONS } from "./service-job-collections.js";

export const SERVICE_JOB_REVOCATION_AUDIT = "service-job-revocation-audit";
export const REVOCATION_AUDIT_SCHEMA = 1;
export const REVOCATION_EVENT = "service-job-installation-revocation";
export const REASON_MAX = 500;

// What a retry under the same act id must repeat exactly (with the operator's
// email); anything else is act-conflict.
const IMMUTABLE_ACT_FIELDS = Object.freeze(["schema", "event", "installation", "previousCutoff", "newCutoff", "reason"]);

const ACT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const EMAIL = /^[^\s@]{1,200}@[^\s@]{1,120}$/;

export class OperatorRevocationRefused extends Error {
  constructor(reason, message = reason) {
    super(message);
    this.reason = reason;
  }
}

const refuse = (reason, message) => { throw new OperatorRevocationRefused(reason, message); };

const isCutoff = v => Number.isSafeInteger(v) && v > 0;
const watermarkOf = snap => {
  const at = snap.exists ? snap.get("revokedBefore") : null;
  return Number.isSafeInteger(at) ? at : null;
};

// The operator as the CLI verified them (token-info): a user, never a
// service account.
const checkOperator = operator => {
  if (!operator || typeof operator !== "object") refuse("operator-invalid", "the act needs the verified operator");
  const { email, verifiedVia, azp } = operator;
  if (typeof email !== "string" || !EMAIL.test(email)) refuse("operator-invalid", "the operator's email is malformed");
  if (/\.gserviceaccount\.com$/i.test(email)) refuse("operator-invalid", `${email} is a service account: revocation is a human operator's act`);
  if (verifiedVia !== "tokeninfo" || typeof azp !== "string" || !azp) refuse("operator-invalid", "the operator must be verified through token-info");
  return { email, verifiedVia, azp };
};

/**
 * @param {{ db: any }} deps  a Firestore client for auth's database: the
 *   CLI's is built with the operator's verified auth client, a test's is the
 *   emulator's.
 */
export const createOperatorRevocations = ({ db }) => {
  const watermarkRef = installation => db.collection(SERVICE_JOB_REVOCATIONS).doc(installation);
  const auditRef = actId => db.collection(SERVICE_JOB_REVOCATION_AUDIT).doc(actId);

  /**
   * What an act at `cutoff` would do, read only: the current watermark and
   * counts of the installation's issuance records. Counts only: no record,
   * uid, job or grant is returned.
   * @param {{ installation: string, cutoff: number }} args
   */
  const preview = async ({ installation, cutoff }) => {
    if (!isInstallationId(installation)) refuse("installation-invalid", "not an installation id");
    if (!isCutoff(cutoff)) refuse("cutoff-invalid", "the cutoff is a positive integer of epoch milliseconds");
    const previous = watermarkOf(await watermarkRef(installation).get());
    const records = await db.collection(SERVICE_JOB_GRANTS).where("installation", "==", installation).select("createdAt", "revokedAt").get();
    const counts = { records: 0, alreadyRevoked: 0, coveredByCurrent: 0, newlyCovered: 0, after: 0 };
    for (const doc of records.docs) {
      counts.records++;
      const createdAt = doc.get("createdAt");
      if (doc.get("revokedAt")) counts.alreadyRevoked++;
      else if (previous !== null && createdAt <= previous) counts.coveredByCurrent++;
      else if (createdAt <= cutoff) counts.newlyCovered++;
      else counts.after++;
    }
    return { installation, previousCutoff: previous, newCutoff: cutoff, advances: previous === null || cutoff > previous, counts };
  };

  /**
   * The act: advance the installation's watermark to `cutoff` and record the
   * audit event, in one transaction.
   * @param {{ actId: string, installation: string, cutoff: number, expectPrevious: number | null,
   *   reason: string, operator: { email: string, verifiedVia: string, azp: string }, at: number }} act
   */
  const revoke = async ({ actId, installation, cutoff, expectPrevious, reason, operator, at }) => {
    if (typeof actId !== "string" || !ACT_ID.test(actId)) refuse("act-invalid", "the act id is a UUID");
    if (!isInstallationId(installation)) refuse("installation-invalid", "not an installation id");
    if (!isCutoff(cutoff)) refuse("cutoff-invalid", "the cutoff is a positive integer of epoch milliseconds");
    if (expectPrevious !== null && !isCutoff(expectPrevious)) refuse("expect-previous-invalid", "the expected previous cutoff is epoch milliseconds or null");
    if (typeof reason !== "string" || !reason.trim() || reason.length > REASON_MAX) refuse("reason-invalid", `the reason is required, at most ${REASON_MAX} characters`);
    if (!isCutoff(at)) refuse("time-invalid", "the act's time is epoch milliseconds");
    if (cutoff > at) refuse("cutoff-in-future", "the cutoff is after the act's time: it would revoke grants not yet issued");
    const by = checkOperator(operator);
    const audit = {
      schema: REVOCATION_AUDIT_SCHEMA,
      actId,
      event: REVOCATION_EVENT,
      installation,
      previousCutoff: expectPrevious,
      newCutoff: cutoff,
      reason,
      operator: by,
      at,
    };
    return db.runTransaction(async tx => {
      const [mark, prior] = await Promise.all([tx.get(watermarkRef(installation)), tx.get(auditRef(actId))]);
      if (prior.exists) {
        const p = prior.data();
        // A replay is the same act: every field the operator chose, and the
        // operator. Only the attempt's own time (`at`) may differ.
        if (IMMUTABLE_ACT_FIELDS.every(k => p[k] === audit[k]) && p.operator?.email === by.email) {
          return { replayed: true, audit: p, revokedBefore: watermarkOf(mark) };
        }
        refuse("act-conflict", `act ${actId} was recorded for a different act`);
      }
      const previous = watermarkOf(mark);
      if (previous !== expectPrevious) refuse("previous-changed", `the current cutoff is ${previous ?? "none"}, not the expected ${expectPrevious ?? "none"}: preview again`);
      if (previous !== null && cutoff <= previous) refuse("not-advancing", `the cutoff ${cutoff} doesn't advance the current ${previous}`);
      tx.set(watermarkRef(installation), { revokedBefore: cutoff, updatedAt: at, lastAct: actId });
      tx.create(auditRef(actId), audit);
      return { replayed: false, audit, revokedBefore: cutoff };
    });
  };

  return { preview, revoke };
};
