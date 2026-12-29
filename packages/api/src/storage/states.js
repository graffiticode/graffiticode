// Instance states (docs/form-state-and-instances.md §3.4, plan Phase 3): what
// one copy of a program has been changed to, apart from the program. One
// document per (program, state) in the `states` collection:
//
//   states/<stateId>  { programId, lang, state: <JSON text>, acls: { uids: { <uid>: true } }, created }
//
// `stateId` is a digest of the program and the state's exact JSON text, so the
// same save by two users is one document with both on its ACL. There are no
// anonymous or public states (unlike tasks/): a state is created by a
// signed-in user and read only by a user on its ACL. Clients never reach the
// collection (firestore.rules).
//
//   create({ programId, lang, state, uid }) -> stateId
//     a transaction: creates the document, or adds `uid` to an existing one's ACL
//   get({ id, uid }) -> { programId, lang, state }
//     refused (state-not-found) when there is no such state or `uid` isn't on
//     its ACL, alike, so a reader learns nothing about states it can't read

import { createHash } from "node:crypto";
import { canonicalDigest } from "@graffiticode/common/canonical";
import { stateRefusal } from "../instance-state-refusal.js";
import { admin } from "./firebase.js";

const COLLECTION = "states";

// The state's exact JSON text, key order included: L0179's overlay follows the
// state's order, so two states equal up to key order are different states.
const exactText = value => JSON.stringify(value ?? null);
export const stateIdFor = ({ programId, state }) =>
  canonicalDigest({ v: 1, programId, state: createHash("sha256").update(exactText(state)).digest("hex") });

const requireUid = uid => {
  if (typeof uid !== "string" || !uid) throw stateRefusal("state-not-found", "a state is saved and read only by a signed-in user");
  return uid;
};
const notFound = () => stateRefusal("state-not-found", "the handle names no state you can read");

export const buildStateStorer = () => {
  const db = admin.firestore();
  return {
    async create({ programId, lang, state, uid }) {
      requireUid(uid);
      const id = stateIdFor({ programId, state });
      const ref = db.doc(`${COLLECTION}/${id}`);
      await db.runTransaction(async tx => {
        const doc = await tx.get(ref);
        if (doc.exists) {
          tx.update(ref, new admin.firestore.FieldPath("acls", "uids", uid), true);
        } else {
          tx.create(ref, {
            programId,
            lang,
            // As compiles/ and stage-results/ do: not every JSON value is a Firestore value.
            state: exactText(state),
            acls: { uids: { [uid]: true } },
            created: admin.firestore.FieldValue.serverTimestamp(),
          });
        }
      });
      return id;
    },
    async get({ id, uid }) {
      if (typeof uid !== "string" || !uid) throw notFound();
      const doc = await db.doc(`${COLLECTION}/${id}`).get();
      if (!doc.exists || doc.get("acls")?.uids?.[uid] !== true) throw notFound();
      return { programId: doc.get("programId"), lang: doc.get("lang"), state: JSON.parse(doc.get("state")) };
    },
  };
};

// For tests and local servers: the same contract in memory.
export const buildMemoryStateStorer = () => {
  const entries = new Map();
  return {
    entries,
    async create({ programId, lang, state, uid }) {
      requireUid(uid);
      const id = stateIdFor({ programId, state });
      const entry = entries.get(id) ?? { programId, lang, state: exactText(state), uids: new Set() };
      entry.uids.add(uid);
      entries.set(id, entry);
      return id;
    },
    async get({ id, uid }) {
      const entry = entries.get(id);
      if (typeof uid !== "string" || !uid || !entry || !entry.uids.has(uid)) throw notFound();
      return { programId: entry.programId, lang: entry.lang, state: JSON.parse(entry.state) };
    },
  };
};
