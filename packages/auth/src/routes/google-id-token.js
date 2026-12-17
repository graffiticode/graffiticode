import { UnauthenticatedError } from "@graffiticode/common/errors";

// The Firebase Admin Auth error codes that describe the presented ID token or its account, each refused as 401.
// Every other failure, among them auth/insufficient-permission, auth/project-not-found, auth/invalid-credential,
// auth/internal-error and non-auth errors (backend, configuration, network), is a server error: rethrown, never
// reported as a bad token. https://firebase.google.com/docs/auth/admin/errors
export const TOKEN_ERRORS = Object.freeze({
  "auth/id-token-revoked": "Google ID token revoked; sign in again",
  "auth/user-disabled": "Account disabled",
  "auth/id-token-expired": "Google ID token expired",
  "auth/invalid-id-token": "Invalid Google ID token",
  "auth/argument-error": "Invalid Google ID token", // malformed, or for another project's audience or issuer
  "auth/user-not-found": "Invalid Google ID token", // its account no longer exists (the revocation lookup)
});

// Verify a Google (Firebase) ID token, checking revocation: a token issued before the account's refresh sessions
// were revoked, or for a disabled account, is refused even while its signature and expiry are valid. Signing out
// does not revoke a copied ID token; revoking refresh sessions does, only where every entry point checks this.
export async function verifyGoogleIdToken(firebaseAuth, idToken) {
  try {
    return await firebaseAuth.verifyIdToken(idToken, true);
  } catch (err) {
    const message = Object.hasOwn(TOKEN_ERRORS, err?.code) ? TOKEN_ERRORS[err.code] : null;
    if (message) throw new UnauthenticatedError(message);
    throw err;
  }
}
