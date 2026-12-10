// The revocation checks every service-job exchange, renewal, reauthorization
// and issuance runs (docs/m1-w6-service-worker-design.md §4, "Revocation"),
// beside the issuance record's own `revokedAt`. Each reads auth's existing
// stores, read only:
//
//   installation-wide  service-job-revocations/<installation>.revokedBefore
//                      (storage/service-job-grants.js): a record created at or
//                      before it is revoked.
//   account disabled   Firebase Auth's user record (getUser(uid)): `disabled`,
//                      or no such user.
//   source credential  the credential the grant's period came from, named
//                      when it was verified (the `src` claim auth's own access
//                      tokens carry, and a Firebase ID token's auth_time):
//                        api-key  api-keys/<id> (apiKeyStorer.findById): gone
//                                 (removed or deleted), or another uid's;
//                        session  refresh-tokens/<id> (refreshTokenStorer.findSession):
//                                 gone (revoked, signed out), ended (expired or
//                                 idle), or another uid's;
//                        a Firebase ID token's auth_time: before the user's
//                                 tokensValidAfterTime (refresh tokens revoked).
//
// Each check answers a reason or null. A store that can't be read throws,
// and the request is refused 503: never allowed on a guess. A revoked job
// keeps its state: nothing here touches the job, Policy or the provider.

import { NotFoundError } from "@graffiticode/common/errors";

/**
 * @param {{ firebaseAuth: any, apiKeyStorer: any, refreshTokenStorer: any,
 *   installationRevocations: import("../storage/service-job-grants.js").InstallationRevocations }} deps
 */
export const createRevocationChecks = ({ firebaseAuth, apiKeyStorer, refreshTokenStorer, installationRevocations }) => {
  const installation = async (id, createdAt) => {
    const revokedBefore = await installationRevocations.get(id);
    return revokedBefore !== null && createdAt <= revokedBefore ? "installation-revoked" : null;
  };

  const account = async (uid, source) => {
    let user;
    try {
      user = await firebaseAuth.getUser(uid);
    } catch (err) {
      if (err?.code === "auth/user-not-found") return "account-not-found";
      throw err;
    }
    if (user.disabled) return "account-disabled";
    if (source && Number.isFinite(source.authTime) && user.tokensValidAfterTime) {
      const validAfter = Date.parse(user.tokensValidAfterTime) / 1000;
      if (Number.isFinite(validAfter) && source.authTime < Math.floor(validAfter)) return "credential-revoked";
    }
    return null;
  };

  const credential = async (uid, source) => {
    if (!source) return "credential-source-unknown";
    if (source.kind === "api-key") {
      try {
        const key = await apiKeyStorer.findById(source.id);
        return key?.uid === uid ? null : "credential-revoked";
      } catch (err) {
        if (err instanceof NotFoundError) return "credential-revoked";
        throw err;
      }
    }
    if (source.kind === "session") {
      const session = await refreshTokenStorer.findSession(source.id);
      return session && !session.ended && session.uid === uid ? null : "credential-revoked";
    }
    // A Firebase ID token with no auth-issued source: its auth_time, checked
    // against the account above, is all there is to check.
    return source.kind === "firebase" && Number.isFinite(source.authTime) ? null : "credential-source-unknown";
  };

  /**
   * The first reason the principal's authority has ended, or null.
   * @param {{ installation: string, uid: string, source: any, createdAt: number }} args
   */
  const check = async ({ installation: id, uid, source, createdAt }) =>
    (await installation(id, createdAt)) ?? (await account(uid, source)) ?? (await credential(uid, source));

  return { check };
};
