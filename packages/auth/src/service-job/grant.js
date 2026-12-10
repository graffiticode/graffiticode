// svc-grant.v1: the service-job grant format (docs/m1-w6-service-worker-design.md
// §4, owner decision 6). Only auth signs and verifies these, with
// SERVICE_JOB_GRANT_KEY, a key no app service holds.
//
//   svc-grant.v1.<base64url(json)>.<base64url(hmac-sha256(key, "svc-grant.v1." + payload))>
//
// Four dot-separated parts, so an act-as.v1/v2 verifier (two parts) refuses
// one as malformed; and those formats can't carry a service-job purpose
// (common's act-as.ts), so neither format can stand for the other.
//
// A grant names its purpose, principal (installation, uid), job step
// (`${jobId}:${stepId}`), the digest of its save authorization, its issuance
// record, its observation period and sequence number, and its expiry. It is
// worth nothing alone: only the `service-job` act-as caller (jobs-run@) can
// exchange it, and only while its issuance record is unrevoked.

import { createHmac, timingSafeEqual } from "node:crypto";
import { SERVICE_JOB_PURPOSES } from "@graffiticode/common/act-as";

export const SVC_GRANT_PREFIX = "svc-grant.v1.";
export const MIN_SERVICE_JOB_GRANT_KEY_LENGTH = 32;

const INSTALLATION_RE = /^[a-z][a-z0-9-]{1,62}$/;
const DIGEST_RE = /^[a-f0-9]{64}$/;

export class ServiceJobGrantError extends Error {
  /** @param {string} reason */
  constructor(reason) {
    super(`service-job grant refused: ${reason}`);
    this.name = "ServiceJobGrantError";
    this.reason = reason;
  }
}

/** @param {unknown} key */
export const checkServiceJobGrantKey = key => {
  if (typeof key !== "string" || key.length < MIN_SERVICE_JOB_GRANT_KEY_LENGTH) {
    throw new Error(`SERVICE_JOB_GRANT_KEY must be at least ${MIN_SERVICE_JOB_GRANT_KEY_LENGTH} characters`);
  }
};

const mac = (key, payload) => createHmac("sha256", key).update(`${SVC_GRANT_PREFIX}${payload}`).digest();

const isCount = n => Number.isSafeInteger(n) && n >= 0;
const isTime = n => Number.isSafeInteger(n) && n > 0;
const isText = s => typeof s === "string" && s.length > 0 && s.length <= 512;

const wellFormed = g => !!g && (SERVICE_JOB_PURPOSES).includes(g.purpose) && INSTALLATION_RE.test(g.installation ?? "") &&
  isText(g.uid) && isText(g.subject) && DIGEST_RE.test(g.authz ?? "") && DIGEST_RE.test(g.record ?? "") &&
  isCount(g.period) && g.period >= 1 && isCount(g.seq) && isTime(g.issuedAt) && isTime(g.notAfter) && g.notAfter > g.issuedAt;

/**
 * @typedef {{ purpose: "service-job" | "service-job-observe", installation: string, uid: string, subject: string,
 *   authz: string, record: string, period: number, seq: number, issuedAt: number, notAfter: number }} ServiceJobGrant
 */

/**
 * @param {string} key
 * @param {ServiceJobGrant} grant
 * @returns {string}
 */
export const signServiceJobGrant = (key, grant) => {
  checkServiceJobGrantKey(key);
  if (!wellFormed(grant)) throw new Error("a service-job grant needs every field, well formed");
  const payload = Buffer.from(JSON.stringify({
    p: grant.purpose,
    i: grant.installation,
    u: grant.uid,
    s: grant.subject,
    a: grant.authz,
    k: grant.record,
    r: grant.period,
    q: grant.seq,
    t: grant.issuedAt,
    n: grant.notAfter,
  })).toString("base64url");
  return `${SVC_GRANT_PREFIX}${payload}.${mac(key, payload).toString("base64url")}`;
};

/**
 * The signature first, then the shape, then the expiry. Whether the grant is
 * for what the request names is the caller's check. Throws ServiceJobGrantError.
 * @param {string} key
 * @param {unknown} token
 * @param {number} now
 * @returns {ServiceJobGrant}
 */
export const verifyServiceJobGrant = (key, token, now) => {
  checkServiceJobGrantKey(key);
  if (typeof token !== "string" || !token.startsWith(SVC_GRANT_PREFIX)) throw new ServiceJobGrantError("wrong-format");
  const parts = token.slice(SVC_GRANT_PREFIX.length).split(".");
  if (parts.length !== 2 || !parts[0] || !parts[1]) throw new ServiceJobGrantError("malformed");
  const [payload, signature] = parts;
  const given = Buffer.from(signature, "base64url");
  const wanted = mac(key, payload);
  if (given.length !== wanted.length || !timingSafeEqual(given, wanted)) throw new ServiceJobGrantError("bad-signature");
  let body;
  try {
    body = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
  } catch {
    throw new ServiceJobGrantError("malformed");
  }
  const grant = {
    purpose: body?.p,
    installation: body?.i,
    uid: body?.u,
    subject: body?.s,
    authz: body?.a,
    record: body?.k,
    period: body?.r,
    seq: body?.q,
    issuedAt: body?.t,
    notAfter: body?.n,
  };
  if (!wellFormed(grant)) throw new ServiceJobGrantError("malformed");
  if (now >= grant.notAfter) throw new ServiceJobGrantError("expired");
  return /** @type {ServiceJobGrant} */ (grant);
};
