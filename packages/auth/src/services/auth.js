import { NotFoundError, UnauthenticatedError } from "@graffiticode/common/errors";
import { redactError } from "@graffiticode/common/redact";
import { createLocalJWKSet, importJWK, jwtVerify, SignJWT } from "jose";

const ISSUER = "urn:graffiticode:auth";

export const buildVerifyAccessToken = ({ JWKS }) => async (token) => {
  const { payload, protectedHeader } = await jwtVerify(token, JWKS, { issuer: ISSUER });
  return { payload, protectedHeader };
};

const buildVerifyToken = ({ firebaseAuth, keysService }) => async ({ token }) => {
  try {
    const decodedToken = await firebaseAuth.verifyIdToken(token, true);
    return decodedToken;
  } catch (err) {
    if (err.code !== "auth/argument-error") {
      console.warn(`Failed to verify token with firebase: ${err.code}`);
      throw err;
    }
  }

  try {
    const certs = await keysService.getPublicCerts();
    const JWKS = createLocalJWKSet({ keys: certs });
    const verifyAccessToken = buildVerifyAccessToken({ JWKS });
    const { payload, protectedHeader } = await verifyAccessToken(token);
    return { ...payload, ...protectedHeader, uid: payload.sub };
  } catch (err) {
    console.warn(`Failed to verify token with JOSE: ${err.code}`);
  }

  throw new UnauthenticatedError();
};

const buildGenerateRefreshToken = ({ refreshTokenStorer }) => async ({ uid, additionalClaims, meta }) => {
  // The token and its session id, which the session's access tokens name.
  const { token, id } = await refreshTokenStorer.createRefreshToken({ uid, additionalClaims, meta });
  return { token, id };
};

const buildGetRefreshToken = ({ refreshTokenStorer }) => async ({ refreshToken }) => {
  try {
    return await refreshTokenStorer.getRefreshToken(refreshToken);
  } catch (err) {
    if (err instanceof NotFoundError) {
      throw new UnauthenticatedError("Unauthorized");
    }
    throw err;
  }
};

const buildRevokeRefreshToken = ({ refreshTokenStorer }) => async ({ refreshToken }) => {
  await refreshTokenStorer.deleteRefreshToken(refreshToken);
};

// Five minutes, or sooner: `expiresAt` (milliseconds since the epoch) can
// only shorten it, as a service-job token's grant expiry does.
const ACCESS_TOKEN_LIFE_SECONDS = 5 * 60;
/** @param {{ keysService: any }} deps */
const buildCreateAccessToken = ({ keysService }) => async ({ uid, additionalClaims, expiresAt = undefined }) => {
  const { kid, alg, privateJwk } = await keysService.getCurrentKey();

  const privateKey = await importJWK(privateJwk, alg);
  const issuedAt = Math.floor(Date.now() / 1000);
  let exp = issuedAt + ACCESS_TOKEN_LIFE_SECONDS;
  if (expiresAt !== undefined) {
    if (!Number.isFinite(expiresAt)) throw new Error("expiresAt must be a time");
    exp = Math.min(exp, Math.floor(expiresAt / 1000));
  }
  const jwt = await new SignJWT({ ...additionalClaims })
    .setProtectedHeader({ typ: "JWT", alg, kid })
    .setIssuer(ISSUER)
    .setSubject(uid)
    .setIssuedAt(issuedAt)
    .setExpirationTime(exp)
    .sign(privateKey);

  return jwt;
};

// An access token from a session names it (`src`), so a service-job grant
// issued from it ends when the session does (service-job/revocation.js).
const sessionClaims = (additionalClaims, id) => (id ? { ...additionalClaims, src: { kind: "session", id } } : additionalClaims);

const buildGenerateAccessToken = ({ getRefreshToken, createAccessToken }) => async ({ refreshToken }) => {
  const { id, uid, additionalClaims } = await getRefreshToken({ refreshToken });
  return createAccessToken({ uid, additionalClaims: sessionClaims(additionalClaims, id) });
};

const buildCreateFirebaseCustomToken = ({ firebaseAuth }) => async ({ uid, additionalClaims }) => {
  const firebaseCustomToken = await firebaseAuth.createCustomToken(uid, additionalClaims);
  return firebaseCustomToken;
};

const buildGenerateFirebaseCustomToken = ({ getRefreshToken, createFirebaseCustomToken }) => async ({ refreshToken }) => {
  const { uid, additionalClaims } = await getRefreshToken({ refreshToken });
  return createFirebaseCustomToken({ uid, additionalClaims });
};

export const buildGenerateTokens = ({ refreshTokenStorer, generateRefreshToken, createAccessToken, createFirebaseCustomToken }) => async ({ uid, additionalClaims, meta }) => {
  // meta ({ method, userAgent }) describes the session for the sessions page; it isn't a claim.
  // The token, or { token, id }: its session id, which the access token names.
  const created = await generateRefreshToken({ uid, additionalClaims, meta });
  const refreshToken = typeof created === "string" ? created : created.token;
  const sessionId = typeof created === "string" ? null : created.id;

  try {
    const [accessToken, firebaseCustomToken] = await Promise.all([
      createAccessToken({ uid, additionalClaims: sessionClaims(additionalClaims, sessionId) }),
      createFirebaseCustomToken({ uid, additionalClaims }),
    ]);
    return { refreshToken, accessToken, firebaseCustomToken };
  } catch (err) {
    // The refresh token is opaque: no pattern recognizes it, so it is named
    // as a secret to remove, and never put in a message.
    console.log(redactError(err, { secrets: [refreshToken] }));
    console.warn("Failed to generate ephemeral tokens, removing refreshToken");
    refreshTokenStorer.deleteRefreshToken(refreshToken)
      .catch(cleanupErr => console.error(`Failed to remove the new refreshToken: ${redactError(cleanupErr, { secrets: [refreshToken] })}`));
    throw err;
  }
};

export const buildAuthService = ({ firebaseAuth, refreshTokenStorer, keysService }) => {
  const verifyToken = buildVerifyToken({ firebaseAuth, keysService });

  const generateRefreshToken = buildGenerateRefreshToken({ refreshTokenStorer });
  const getRefreshToken = buildGetRefreshToken({ refreshTokenStorer });
  const revokeRefreshToken = buildRevokeRefreshToken({ refreshTokenStorer });

  const createAccessToken = buildCreateAccessToken({ keysService });
  const generateAccessToken = buildGenerateAccessToken({ getRefreshToken, createAccessToken });

  const createFirebaseCustomToken = buildCreateFirebaseCustomToken({ firebaseAuth });
  const generateFirebaseCustomToken = buildGenerateFirebaseCustomToken({ getRefreshToken, createFirebaseCustomToken });

  const generateTokens = buildGenerateTokens({ refreshTokenStorer, generateRefreshToken, createAccessToken, createFirebaseCustomToken });

  const cleanExpiredRefreshTokens = () => refreshTokenStorer.cleanExpiredRefreshTokens();
  const listSessions = ({ uid, currentToken }) => refreshTokenStorer.listSessions({ uid, currentToken });
  const revokeSession = ({ uid, id }) => refreshTokenStorer.deleteSession({ uid, id });
  const revokeAllSessions = ({ uid, exceptToken }) => refreshTokenStorer.deleteAllSessions({ uid, exceptToken });

  return { verifyToken, getRefreshToken, revokeRefreshToken, createFirebaseCustomToken, createAccessToken, generateAccessToken, generateFirebaseCustomToken, generateTokens, cleanExpiredRefreshTokens, listSessions, revokeSession, revokeAllSessions };
};
