import test from "node:test";
import assert from "node:assert/strict";
import { createReleaseLock, LockHeldError, releaseHolder, canaryHolder, TTL_MS } from "../src/release-lock.js";

// A Firestore REST stand-in for one document that enforces the preconditions the lock relies on.
function fakeFirestore() {
  const docs = new Map();
  let clock = 0;
  const calls = [];
  const firestore = async (method, resource, body) => {
    calls.push(method);
    const [path, query = ""] = resource.split("?");
    const params = new URLSearchParams(query);
    const doc = docs.get(path);
    const err = (status, s) => ({ status, json: { error: { status: s } } });
    if (method === "GET") return doc ? { status: 200, json: doc } : err(404, "NOT_FOUND");
    if (params.get("currentDocument.exists") === "false" && doc) return err(409, "ALREADY_EXISTS");
    const ut = params.get("currentDocument.updateTime");
    if (ut !== null && (!doc || doc.updateTime !== ut)) return err(doc ? 400 : 404, doc ? "FAILED_PRECONDITION" : "NOT_FOUND");
    if (method === "DELETE") { docs.delete(path); return { status: 200, json: {} }; }
    const next = { fields: body.fields, updateTime: `t${++clock}` };
    docs.set(path, next);
    return { status: 200, json: next };
  };
  return { firestore, docs, calls };
}

function setup(start = 1_000_000) {
  const fs = fakeFirestore();
  let t = start;
  const clock = { now: () => t, advance: ms => { t += ms; } };
  return { ...fs, clock, lock: createReleaseLock({ project: "graffiticode", firestore: fs.firestore, now: clock.now }) };
}

const R1 = releaseHolder("l0180r", "rmx1");
const R2 = releaseHolder("l0179r", "rmx2");
const C1 = canaryHolder("canary-abc12");

test("one holder at a time: a second release or a canary is refused while it is held", async () => {
  const { lock } = setup();
  await lock.acquire({ holder: R1, kind: "release" });
  await assert.rejects(lock.acquire({ holder: R2, kind: "release" }), e => e instanceof LockHeldError && e.record.holder === R1);
  await assert.rejects(lock.acquire({ holder: C1, kind: "canary" }), LockHeldError);
  assert.equal(await lock.heldBy(R1), true);
  assert.equal(await lock.heldBy(R2), false);
});

test("release frees it for the next holder; only the holder can release", async () => {
  const { lock } = setup();
  await lock.acquire({ holder: R1, kind: "release" });
  await assert.rejects(lock.release({ holder: R2 }), LockHeldError);
  await lock.release({ holder: R1 });
  assert.equal((await lock.acquire({ holder: C1, kind: "canary" })).record.holder, C1);
});

test("an expired lease can be taken over, and the takeover is recorded", async () => {
  const { lock, clock } = setup();
  await lock.acquire({ holder: C1, kind: "canary" });
  clock.advance(TTL_MS.canary - 1);
  await assert.rejects(lock.acquire({ holder: R1, kind: "release" }), LockHeldError);
  clock.advance(2);
  const { record } = await lock.acquire({ holder: R1, kind: "release" });
  assert.equal(record.tookOverFrom, C1);
  assert.equal(await lock.heldBy(C1), false);
});

test("a blocked lock never expires and refuses everyone until cleared with a reason", async () => {
  const { lock, clock } = setup();
  await lock.acquire({ holder: R1, kind: "release" });
  await lock.block({ holder: R1, reason: "canary FAILED" });
  clock.advance(TTL_MS.release * 10);
  await assert.rejects(lock.acquire({ holder: R2, kind: "release" }), e => e.record.state === "blocked" && /blocked/.test(e.message));
  await assert.rejects(lock.acquire({ holder: C1, kind: "canary" }), LockHeldError);
  await assert.rejects(lock.release({ holder: R1 }), LockHeldError, "a blocked lock is not released by its holder, only cleared");
  assert.equal(await lock.heldBy(R1), false);
  await assert.rejects(lock.clear({ holder: R1 }), /needs a reason/);
  await assert.rejects(lock.clear({ holder: R2, reason: "x" }), /held by/);
  const cleared = await lock.clear({ holder: R1, reason: "canary rerun passed; owner approved" });
  assert.equal(cleared.clearReason, "canary rerun passed; owner approved");
  await lock.acquire({ holder: R2, kind: "release" });
});

test("a lost race is reported as held, never as acquired", async () => {
  const { lock, firestore, docs } = setup();
  // Another machine creates the lock between this one's read and its conditional create.
  const racing = createReleaseLock({
    project: "graffiticode",
    firestore: async (method, resource, body) => {
      if (method === "PATCH" && !docs.size) await createReleaseLock({ project: "graffiticode", firestore, now: () => 1_000_000 }).acquire({ holder: R2, kind: "release" });
      return firestore(method, resource, body);
    },
    now: () => 1_000_000
  });
  await assert.rejects(racing.acquire({ holder: R1, kind: "release" }), e => e instanceof LockHeldError && e.record.holder === R2);
  assert.equal(await lock.heldBy(R2), true);
});

test("an expired-lease takeover that loses a race is refused", async () => {
  const { lock, clock, firestore } = setup();
  await lock.acquire({ holder: C1, kind: "canary" });
  clock.advance(TTL_MS.canary + 1);
  let raced = false;
  const racing = createReleaseLock({
    project: "graffiticode",
    now: clock.now,
    firestore: async (method, resource, body) => {
      if (method === "PATCH" && !raced) { raced = true; await lock.acquire({ holder: R2, kind: "release" }); }
      return firestore(method, resource, body);
    }
  });
  await assert.rejects(racing.acquire({ holder: R1, kind: "release" }), e => e.record.holder === R2);
});

test("holder names must match their kind", async () => {
  const { lock } = setup();
  await assert.rejects(lock.acquire({ holder: C1, kind: "release" }), /does not name a release/);
  await assert.rejects(lock.acquire({ holder: R1, kind: "deploy" }), /Unknown lock kind/);
});

test("unexpected Firestore failures are errors, not acquisitions", async () => {
  const lock = createReleaseLock({ project: "graffiticode", firestore: async () => ({ status: 503, json: null }) });
  await assert.rejects(lock.acquire({ holder: R1, kind: "release" }), /failed: 503/);
});
