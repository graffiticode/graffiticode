import { NotFoundError } from "@graffiticode/common/errors";
import admin from "firebase-admin";
import { v4 } from "uuid";
import { getFirestore } from "../firebase.js";
import { generateNonce } from "../utils.js";
import { deleteTokenIndex, readTokenIndex, tokenIndexRef } from "./token-index.js";

const INDEX = "refresh-tokens/-indexes-/token-to-id";

const DAY = 24 * 60 * 60 * 1000;
const THIRTY_DAYS = 30 * DAY;
// A session unused this long has ended, even inside its 30 days.
export const IDLE_TIMEOUT = 14 * DAY;
// lastUsedAt is rewritten at most this often, so a busy session costs one write an hour.
const LAST_USED_RESOLUTION = 60 * 60 * 1000;
const MAX_USER_AGENT_LENGTH = 512;
export const SESSION_METHODS = ["wallet", "email", "google"];

// What the sessions page shows about a session: how it signed in, and from which browser.
/** @param {{ method?: string, userAgent?: unknown }} [meta] */
const sessionMeta = ({ method, userAgent } = {}) => ({
  method: SESSION_METHODS.includes(method) ? method : null,
  userAgent: typeof userAgent === "string" && userAgent ? userAgent.slice(0, MAX_USER_AGENT_LENGTH) : null,
});

// A session ends at expiresAt, or IDLE_TIMEOUT after its last use. Sessions made before use was
// recorded count from when they were created.
const isEnded = (data, now = Date.now()) => {
  if (data.expiresAt && data.expiresAt.toMillis() <= now) {
    return true;
  }
  const lastActive = data.lastUsedAt ?? data.createdAt;
  return Boolean(lastActive) && lastActive.toMillis() + IDLE_TIMEOUT <= now;
};

const buildCreateRefreshToken = ({ db }) => async ({ uid, additionalClaims = {}, meta = {} }) => {
  const id = v4();
  const token = await generateNonce(64);
  const createdAt = admin.firestore.FieldValue.serverTimestamp();
  const expiresAt = admin.firestore.Timestamp.fromMillis(Date.now() + THIRTY_DAYS);

  const batchWriter = db.batch();

  const refreshTokenRef = db.doc(`refresh-tokens/${id}`);
  batchWriter.create(refreshTokenRef, { uid, additionalClaims, createdAt, expiresAt, lastUsedAt: createdAt, ...sessionMeta(meta) });

  const refreshTokenPrivateRef = db.doc(`refresh-tokens/${id}/private/key`);
  batchWriter.create(refreshTokenPrivateRef, { token });

  batchWriter.create(tokenIndexRef(db, INDEX, token), { id });

  await batchWriter.commit();

  return { id, uid, additionalClaims, token };
};

const buildGetRefreshToken = ({ db }) => async (token) => {
  const index = await readTokenIndex(db, INDEX, token);
  if (!index) {
    throw new NotFoundError("token does not exist");
  }

  const id = index.id;
  const refreshTokenRef = db.doc(`refresh-tokens/${id}`);
  const refreshTokenDoc = await refreshTokenRef.get();
  const data = refreshTokenDoc.data();
  // An ended session is refused here rather than left to the cleanup job, which deletes it later.
  if (!data || isEnded(data)) {
    throw new NotFoundError("token does not exist");
  }
  const { uid, additionalClaims, expiresAt, lastUsedAt } = data;
  // Every exchange reads the token, so this is where its last use is recorded. Throttled, and
  // a failed write is only logged: recording use never fails the exchange.
  if (!lastUsedAt || Date.now() - lastUsedAt.toMillis() > LAST_USED_RESOLUTION) {
    await refreshTokenRef.update({ lastUsedAt: admin.firestore.FieldValue.serverTimestamp() })
      .catch(err => console.warn(`Failed to record refresh token use: ${err.message}`));
  }
  return { id, uid, additionalClaims, expiresAt };
};

// A session by its id, as service-job revocation reads it: its uid and
// whether it has ended (expired, idle, or deleted: null). Reads only.
const buildFindSession = ({ db }) => async (id) => {
  if (typeof id !== "string" || !id || id.includes("/")) return null;
  const doc = await db.doc(`refresh-tokens/${id}`).get();
  const data = doc.exists ? doc.data() : null;
  if (!data) return null;
  return { uid: data.uid, ended: isEnded(data) };
};

const buildDeleteRefreshToken = ({ db }) => async (token) => {
  const db = getFirestore();
  const index = await readTokenIndex(db, INDEX, token);
  if (!index) {
    return;
  }

  const id = index.id;
  const refreshTokenRef = db.doc(`refresh-tokens/${id}`);
  const refreshTokenPrivateRef = db.doc(`refresh-tokens/${id}/private/key`);

  await deleteTokenIndex(db.batch(), db, INDEX, token)
    .delete(refreshTokenPrivateRef)
    .delete(refreshTokenRef)
    .commit();
};

// Each token's removal is four deletes (main, private key, and both names of
// its index entry); stay under the 500-write batch limit.
const DELETE_CHUNK_SIZE = 120;

const deleteTokensById = async ({ db, ids }) => {
  for (let i = 0; i < ids.length; i += DELETE_CHUNK_SIZE) {
    const chunk = ids.slice(i, i + DELETE_CHUNK_SIZE);
    const privateKeyDocs = await Promise.all(
      chunk.map(id => db.doc(`refresh-tokens/${id}/private/key`).get())
    );
    const batch = db.batch();
    chunk.forEach((id, index) => {
      const token = privateKeyDocs[index].get("token");
      if (token) {
        deleteTokenIndex(batch, db, INDEX, token);
      }
      batch.delete(db.doc(`refresh-tokens/${id}/private/key`));
      batch.delete(db.doc(`refresh-tokens/${id}`));
    });
    await batch.commit();
  }
};

// Deletes sessions past expiresAt, and idle ones. An idle session was created more than
// IDLE_TIMEOUT ago, so only those are read and checked.
const buildCleanExpiredRefreshTokens = ({ db }) => async () => {
  const now = Date.now();
  const [expiredDocs, olderDocs] = await Promise.all([
    db.collection("refresh-tokens")
      .where("expiresAt", "<", admin.firestore.Timestamp.fromMillis(now))
      .get(),
    db.collection("refresh-tokens")
      .where("createdAt", "<", admin.firestore.Timestamp.fromMillis(now - IDLE_TIMEOUT))
      .get(),
  ]);
  const ids = new Set(expiredDocs.docs.map(doc => doc.id));
  olderDocs.docs.filter(doc => isEnded(doc.data(), now)).forEach(doc => ids.add(doc.id));
  await deleteTokensById({ db, ids: [...ids] });
};

const toIso = ts => (ts && typeof ts.toDate === "function" ? ts.toDate().toISOString() : null);

// Active sessions (not idle past IDLE_TIMEOUT), most recently used first. `currentToken` (the caller's own refresh token)
// marks its row `current`. Sessions made before metadata was recorded have null method,
// userAgent and lastUsedAt, except that a Google sign-in is known from its claims.
const buildListSessions = ({ db }) => async ({ uid, currentToken }) => {
  const now = admin.firestore.Timestamp.now();
  const [sessionsSnapshot, currentIndex] = await Promise.all([
    db.collection("refresh-tokens")
      .where("uid", "==", uid)
      .where("expiresAt", ">", now)
      .get(),
    currentToken ? readTokenIndex(db, INDEX, currentToken) : null,
  ]);
  const currentId = currentIndex?.id ?? null;

  const sessions = sessionsSnapshot.docs.filter(doc => !isEnded(doc.data())).map(doc => {
    const data = doc.data();
    const method = data.method ?? (data.additionalClaims?.oauthProvider === "google" ? "google" : null);
    return {
      id: doc.id,
      createdAt: toIso(data.createdAt),
      expiresAt: toIso(data.expiresAt),
      lastUsedAt: toIso(data.lastUsedAt),
      method,
      userAgent: data.userAgent ?? null,
      additionalClaims: data.additionalClaims,
      current: doc.id === currentId,
    };
  });
  const recency = s => s.lastUsedAt ?? s.createdAt ?? "";
  return sessions.sort((a, b) => recency(b).localeCompare(recency(a)));
};

const buildDeleteSession = ({ db }) => async ({ uid, id }) => {
  const sessionDoc = await db.doc(`refresh-tokens/${id}`).get();
  // Another user's session is reported as missing so ids can't be probed.
  if (!sessionDoc.exists || sessionDoc.get("uid") !== uid) {
    throw new NotFoundError("session does not exist");
  }
  await deleteTokensById({ db, ids: [id] });
};

const buildDeleteAllSessions = ({ db }) => async ({ uid, exceptToken }) => {
  let exceptId = null;
  if (exceptToken) {
    const index = await readTokenIndex(db, INDEX, exceptToken);
    if (index) {
      exceptId = index.id;
    }
  }
  const sessionsSnapshot = await db.collection("refresh-tokens")
    .where("uid", "==", uid)
    .get();
  const ids = sessionsSnapshot.docs
    .map(doc => doc.id)
    .filter(id => id !== exceptId);
  await deleteTokensById({ db, ids });
};

export const buildRefreshTokenStorer = () => {
  const db = getFirestore();
  const createRefreshToken = buildCreateRefreshToken({ db });
  const deleteRefreshToken = buildDeleteRefreshToken({ db });
  const getRefreshToken = buildGetRefreshToken({ db });
  const cleanExpiredRefreshTokens = buildCleanExpiredRefreshTokens({ db });
  const listSessions = buildListSessions({ db });
  const deleteSession = buildDeleteSession({ db });
  const deleteAllSessions = buildDeleteAllSessions({ db });
  const findSession = buildFindSession({ db });
  return {
    findSession,
    createRefreshToken,
    deleteRefreshToken,
    getRefreshToken,
    cleanExpiredRefreshTokens,
    listSessions,
    deleteSession,
    deleteAllSessions,
  };
};
