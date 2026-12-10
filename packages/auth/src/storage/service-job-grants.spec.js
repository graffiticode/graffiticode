import { cleanUpFirebase } from "../testing/firebase.js";
import { createFirestoreIssuanceStore, createMemoryIssuanceStore, issuanceRecordId } from "./service-job-grants.js";

// The issuance store's one primitive, transact, against Firestore (emulator)
// and the memory store the route tests use: the same answers.
describe.each([
  ["firestore", () => createFirestoreIssuanceStore()],
  ["memory", () => createMemoryIssuanceStore()],
])("storage/service-job-grants (%s)", (_name, make) => {
  let store;
  beforeEach(() => { store = make(); });
  afterEach(cleanUpFirebase);

  const id = issuanceRecordId(`graffiticode:job-${Math.random()}:save`);

  it("names a record by the SHA-256 of its issuance key", () => {
    expect(issuanceRecordId("graffiticode:job-1:save")).toMatch(/^[a-f0-9]{64}$/);
    expect(issuanceRecordId("graffiticode:job-1:save")).not.toBe(issuanceRecordId("artcompiler:job-1:save"));
  });

  it("creates once, then hands the stored record to every later transaction", async () => {
    expect(await store.get(id)).toBeNull();
    const create = current => (current ? { result: "existing" } : { write: { key: "k", executionRef: null }, result: "created" });
    expect(await store.transact(id, create)).toBe("created");
    expect(await store.transact(id, create)).toBe("existing");
    expect(await store.get(id)).toEqual({ key: "k", executionRef: null });
  });

  it("writes nothing when the function throws", async () => {
    await store.transact(id, () => ({ write: { key: "k", n: 1 }, result: null }));
    await expect(store.transact(id, () => { throw new Error("refused"); })).rejects.toThrow("refused");
    expect(await store.get(id)).toEqual({ key: "k", n: 1 });
  });

  it("serializes two concurrent binds: one reference bound, the other sees it", async () => {
    await store.transact(id, () => ({ write: { key: "k", executionRef: null }, result: null }));
    const bind = ref => store.transact(id, current => (current.executionRef
      ? { result: { bound: current.executionRef, mine: false } }
      : { write: { ...current, executionRef: ref }, result: { bound: ref, mine: true } }));
    const [a, b] = await Promise.all([bind("cmd-1"), bind("inv-1")]);
    expect([a.mine, b.mine].sort()).toEqual([false, true]);
    expect(a.bound).toBe(b.bound);
    expect((await store.get(id)).executionRef).toBe(a.bound);
  });
});
