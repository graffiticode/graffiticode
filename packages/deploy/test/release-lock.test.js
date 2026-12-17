import test from "node:test";
import assert from "node:assert/strict";
import { fakeFirestore } from "./fake-firestore.js";
import { createCoordination, LockHeldError, NotOwnerError, releaseHolder, canaryHolder, TTL_MS } from "../src/release-lock.js";

function setup() {
  const fs = fakeFirestore();
  let t = 1_000_000;
  const clock = { now: () => t, advance: ms => { t += ms; } };
  const make = () => createCoordination({ project: "graffiticode", firestore: fs.firestore, now: clock.now });
  return { ...fs, clock, c: make(), make };
}

const R1 = releaseHolder("l0180r", "rmx1");
const R2 = releaseHolder("l0179r", "rmx2");
const C1 = canaryHolder("canary-abc12");

test("one holder at a time; the lock lives in the coordination database", async () => {
  const { c, docs } = setup();
  const { token } = await c.acquire({ holder: R1, kind: "release" });
  assert.match([...docs.keys()][0], /\/databases\/coordination\/documents\/locks\/release-canary$/);
  await assert.rejects(c.acquire({ holder: R2, kind: "release" }), e => e instanceof LockHeldError && e.record.holder === R1);
  await assert.rejects(c.acquire({ holder: C1, kind: "canary" }), LockHeldError);
  assert.equal(await c.holds(token), true);
  await c.release({ token });
  await c.acquire({ holder: C1, kind: "canary" });
});

test("review repro 1: expiry is not completion; a stale lease is never taken over", async () => {
  const { c, clock } = setup();
  const { token } = await c.acquire({ holder: R1, kind: "release" });
  clock.advance(TTL_MS.release * 5);
  await assert.rejects(c.acquire({ holder: R2, kind: "release" }), e => e instanceof LockHeldError && /stale/.test(e.message) && /needs recovery/.test(e.message));
  await assert.rejects(c.acquire({ holder: C1, kind: "canary" }), /stale/);
  assert.equal(await c.holds(token), true, "the stale holder may still complete");
  await assert.rejects(c.clear({ holder: R1 }), /needs a reason/);
  await c.clear({ holder: R1, reason: "release abandoned; restoration checked" });
  await c.acquire({ holder: R2, kind: "release" });
});

test("a live lease cannot be cleared; a blocked one only with a reason", async () => {
  const { c } = setup();
  const { token } = await c.acquire({ holder: R1, kind: "release" });
  await assert.rejects(c.clear({ holder: R1, reason: "x" }), /live until/);
  await c.block({ token, reason: "canary FAILED" });
  await assert.rejects(c.release({ token }), LockHeldError);
  await assert.rejects(c.acquire({ holder: R2, kind: "release" }), /blocked/);
  await assert.rejects(c.clear({ holder: R2, reason: "x" }), /held by/);
  assert.equal((await c.clear({ holder: R1, reason: "rerun passed; owner approved" })).clearReason, "rerun passed; owner approved");
});

test("review repro 2: an old process with the same holder name cannot act on a newer lease", async () => {
  const { c, make } = setup();
  const old = await c.acquire({ holder: R1, kind: "release" });
  await c.block({ token: old.token, reason: "first attempt failed" });
  await c.clear({ holder: R1, reason: "cleared for retry" });
  const fresh = await make().acquire({ holder: R1, kind: "release" });
  assert.notEqual(fresh.token, old.token);
  await assert.rejects(c.release({ token: old.token }), NotOwnerError);
  await assert.rejects(c.block({ token: old.token, reason: "stale" }), NotOwnerError);
  await assert.rejects(c.reserveChild({ token: old.token }), NotOwnerError);
  await assert.rejects(c.openRun({ token: old.token, execution: "e1", baseline: [] }), NotOwnerError);
  assert.equal(await c.holds(old.token), false);
  assert.equal(await c.holds(fresh.token), true);
});

test("review repro 3: one child canary per release, reserved and adopted exactly once", async () => {
  const { c, make } = setup();
  const { token } = await c.acquire({ holder: R1, kind: "release" });
  const second = make();
  const [a, b] = await Promise.allSettled([c.reserveChild({ token }), second.reserveChild({ token })]);
  assert.equal([a, b].filter(x => x.status === "fulfilled").length, 1, "exactly one completion reserves");
  const reservation = (a.status === "fulfilled" ? a : b).value;
  await assert.rejects(c.reserveChild({ token }), /already reserved/);
  const [x, y] = await Promise.allSettled([
    c.adoptChild({ holder: R1, reservation, execution: "canary-e1" }),
    second.adoptChild({ holder: R1, reservation, execution: "canary-e2" }),
  ]);
  assert.equal([x, y].filter(r => r.status === "fulfilled").length, 1, "exactly one execution adopts");
  await assert.rejects(c.adoptChild({ holder: R1, reservation, execution: "canary-e3" }), /already adopted/);
  await assert.rejects(c.adoptChild({ holder: R1, reservation: "guess", execution: "canary-e3" }), /No matching/);
  const winner = x.status === "fulfilled" ? "canary-e1" : "canary-e2";
  await assert.rejects(c.finishChild({ reservation, execution: winner === "canary-e1" ? "canary-e2" : "canary-e1", outcome: "passed" }), /does not own/);
  await c.finishChild({ reservation, execution: winner, outcome: "passed", summary: "ok" });
  assert.equal((await c.readLock()).record.child.state, "passed");
});

test("a canary-held lock cannot reserve a child", async () => {
  const { c } = setup();
  const { token } = await c.acquire({ holder: C1, kind: "canary" });
  await assert.rejects(c.reserveChild({ token }), /Only a release/);
});

test("the baseline is persisted before narrowing, and an unrestored run blocks release and clear", async () => {
  const { c, clock } = setup();
  const { token } = await c.acquire({ holder: C1, kind: "canary" });
  const baseline = [{ lang: "0176", fn: "save" }, { lang: "0176", fn: "init" }];
  await c.openRun({ token, execution: "canary-e1", baseline });
  const run = await c.readRun("canary-e1");
  assert.deepEqual(JSON.parse(run.record.baseline), baseline);
  assert.equal(run.record.state, "narrowing");
  assert.equal((await c.readLock()).record.openRun, "canary-e1");
  await assert.rejects(c.release({ token }), /not verified its permissions restored/);
  clock.advance(TTL_MS.canary * 2);
  await assert.rejects(c.clear({ holder: C1, reason: "process died" }), /recover it first/);
  await assert.rejects(c.closeRun({ execution: "canary-e1", restoredBy: "x", verified: false }), /only with verified/);
  // Recovery: restored and read back equal (by the recovery run), then the lock can be cleared.
  await c.closeRun({ execution: "canary-e1", restoredBy: "canary-recover-1", verified: true });
  assert.equal((await c.readRun("canary-e1")).record.state, "restored-verified");
  assert.equal((await c.readLock()).record.openRun, undefined);
  await c.clear({ holder: C1, reason: "recovered by canary-recover-1" });
});

test("a failed baseline write is an error, and nothing is marked open", async () => {
  const { c, inject } = setup();
  const { token } = await c.acquire({ holder: C1, kind: "canary" });
  inject((method, path) => (method === "PATCH" && path.includes("/canary-runs/") ? { status: 503, json: null } : null));
  await assert.rejects(c.openRun({ token, execution: "canary-e1", baseline: [] }), /baseline failed: 503/);
  inject(null);
  assert.equal((await c.readLock()).record.openRun, undefined);
});

test("Firestore failures are errors, never contention", async () => {
  const { c, inject } = setup();
  inject(() => ({ status: 503, json: null }));
  await assert.rejects(c.acquire({ holder: R1, kind: "release" }), e => !(e instanceof LockHeldError) && /503/.test(e.message));
  inject((method) => (method === "PATCH" ? { status: 403, json: { error: { status: "PERMISSION_DENIED" } } } : null));
  await assert.rejects(c.acquire({ holder: R1, kind: "release" }), e => !(e instanceof LockHeldError) && /403 PERMISSION_DENIED/.test(e.message));
  inject(null);
  const { token } = await c.acquire({ holder: R1, kind: "release" });
  // A precondition failure while the lock is still ours (nobody else's token) is an error, not someone else holding it.
  inject((method) => (method === "DELETE" ? { status: 400, json: { error: { status: "FAILED_PRECONDITION" } } } : null));
  await assert.rejects(c.release({ token }), e => !(e instanceof LockHeldError) && /FAILED_PRECONDITION/.test(e.message));
});

test("a lost create race is contention, named by the winner", async () => {
  const { c, make, firestore, docs } = setup();
  const racing = createCoordination({
    project: "graffiticode",
    now: () => 1_000_000,
    firestore: async (method, resource, body) => {
      if (method === "PATCH" && !docs.size) await make().acquire({ holder: R2, kind: "release" });
      return firestore(method, resource, body);
    }
  });
  await assert.rejects(racing.acquire({ holder: R1, kind: "release" }), e => e instanceof LockHeldError && e.record.holder === R2);
  assert.equal((await c.readLock()).record.holder, R2);
});

test("holder names must match their kind", async () => {
  const { c } = setup();
  await assert.rejects(c.acquire({ holder: C1, kind: "release" }), /does not name a release/);
  await assert.rejects(c.acquire({ holder: R1, kind: "deploy" }), /Unknown lock kind/);
});
