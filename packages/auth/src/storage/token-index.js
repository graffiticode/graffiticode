import { createHash } from "node:crypto";

// Index documents that find a record by a secret token (an API key, a refresh
// token, an OAuth access or refresh token) are named by the token's SHA-256,
// never by the token. A document's name isn't secret: Firestore's audit logs,
// exports and the console all show it.
//
// Entries written before this were named by the raw token. They are still
// found, and each is moved to its hashed name when it is (best effort; auth
// runs as auth-run, which may delete). Removals delete both names.
//
// Only a token that could have been a raw name is looked up by it. A token in
// the hashed names' own form (`h:...`) would otherwise find the hashed entry
// by name, so a hash would work as the credential, and the move would then
// take that entry away from the real token. A token with a `/` was never a
// document name and would address another document.

export const hashedTokenId = token => `h:${createHash("sha256").update(String(token)).digest("hex")}`;

// `base` is the index collection, e.g. "api-keys/-indexes-/token-to-id".
export const tokenIndexRef = (db, base, token) => db.doc(`${base}/${hashedTokenId(token)}`);
const mayBeLegacyName = token => !String(token).startsWith("h:") && !String(token).includes("/");
const legacyTokenIndexRef = (db, base, token) => db.doc(`${base}/${token}`);

// The index entry's data for `token`, or null.
export const readTokenIndex = async (db, base, token) => {
  const hashed = tokenIndexRef(db, base, token);
  const found = await hashed.get();
  if (found.exists) return found.data();
  if (!mayBeLegacyName(token)) return null;
  const legacy = legacyTokenIndexRef(db, base, token);
  const old = await legacy.get();
  if (!old.exists) return null;
  const data = old.data();
  try {
    await db.runTransaction(async t => {
      const [stillOld, already] = await Promise.all([t.get(legacy), t.get(hashed)]);
      if (!stillOld.exists) return;
      if (!already.exists) t.create(hashed, stillOld.data());
      t.delete(legacy);
    });
  } catch (err) {
    console.warn(`token index: could not move a legacy entry in ${base}: ${err.message}`);
  }
  return data;
};

// Deletes both names of `token`'s index entry in `writer` (a batch or a
// transaction): writes 2 documents (1 for a token that can't have a raw name).
export const deleteTokenIndex = (writer, db, base, token) => {
  writer.delete(tokenIndexRef(db, base, token));
  if (mayBeLegacyName(token)) writer.delete(legacyTokenIndexRef(db, base, token));
  return writer;
};
