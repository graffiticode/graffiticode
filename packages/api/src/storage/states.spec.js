// Instance states in Firestore (form-state plan Phase 3). Emulator only:
// clearFirestore refuses without FIRESTORE_EMULATOR_HOST.
import { clearFirestore } from "../testing/firestore.js";
import { admin } from "./firebase.js";
import { buildMemoryStateStorer, buildStateStorer, stateIdFor } from "./states.js";

const STATE = { v: 1, sheets: { s1: { cells: { A1: { text: "10" } } } }, derived: null };

describe.each([
  ["firestore", () => buildStateStorer()],
  ["memory", () => buildMemoryStateStorer()],
])("storage/states (%s)", (_name, build) => {
  beforeEach(async () => {
    await clearFirestore();
  });

  it("stores a state for its program and reads it back for a user on its ACL", async () => {
    const states = build();
    const id = await states.create({ programId: "p1", lang: "0179", state: STATE, uid: "u1" });
    expect(id).toBe(stateIdFor({ programId: "p1", state: STATE }));
    await expect(states.get({ id, uid: "u1" })).resolves.toStrictEqual({ programId: "p1", lang: "0179", state: STATE });
  });

  it("refuses a reader not on the ACL, an anonymous one and a missing state alike", async () => {
    const states = build();
    const id = await states.create({ programId: "p1", lang: "0179", state: STATE, uid: "u1" });
    // Another user, an anonymous reader and a missing state.
    for (const args of [{ id, uid: "u2" }, { id, uid: null }, { id: "0".repeat(64), uid: "u1" }]) {
      await expect(states.get(args)).rejects.toMatchObject({ reason: "state-not-found", statusCode: 403 });
    }
  });

  it("creates no anonymous state", async () => {
    await expect(build().create({ programId: "p1", lang: "0179", state: STATE, uid: null })).rejects.toMatchObject({ reason: "state-not-found" });
  });

  it("keys a state by its exact text and its program", async () => {
    const reordered = { derived: null, sheets: STATE.sheets, v: 1 };
    expect(stateIdFor({ programId: "p1", state: reordered })).not.toBe(stateIdFor({ programId: "p1", state: STATE }));
    expect(stateIdFor({ programId: "p2", state: STATE })).not.toBe(stateIdFor({ programId: "p1", state: STATE }));
  });

  it("adds every user who saves the same state to its ACL, even at once", async () => {
    const states = build();
    const uids = ["u1", "u2", "u3", "u4", "u5"];
    const ids = await Promise.all(uids.map(uid => states.create({ programId: "p1", lang: "0179", state: STATE, uid })));
    expect(new Set(ids).size).toBe(1);
    for (const uid of uids) await expect(states.get({ id: ids[0], uid })).resolves.toMatchObject({ programId: "p1" });
    // The emulator settles contended transactions slowly.
  }, 30000);
});

describe("storage/states in Firestore", () => {
  beforeEach(async () => {
    await clearFirestore();
  });

  it("keeps the state as its JSON text, with no public ACL", async () => {
    const id = await buildStateStorer().create({ programId: "p1", lang: "0179", state: STATE, uid: "u1" });
    const doc = (await admin.firestore().doc(`states/${id}`).get()).data();
    expect(doc).toMatchObject({ programId: "p1", lang: "0179", state: JSON.stringify(STATE), acls: { uids: { u1: true } } });
    expect(doc.acls.public).toBeUndefined();
  });
});
