import test from "node:test";
import assert from "node:assert/strict";
import { fakeFirestore } from "../../packages/deploy/test/fake-firestore.js";
import { createCoordination, releaseHolder, canaryHolder } from "../../packages/deploy/src/release-lock.js";
import { completionProblems } from "../../packages/deploy/src/completion.js";
import { coordinatedRun, recoverRun, restorationVerified, RESULT_PREFIX, permissionsHash } from "../lib/canary-coordination.js";
import { BASELINE_CHECK, END_EQUALS_START, RESTORE_CHECKS } from "../lib/canary.js";

const BASE = [{ lang: "0176", fn: "save-to-itembank" }];
const setup = () => {
  const fs = fakeFirestore();
  const c = createCoordination({ project: "graffiticode", firestore: fs.firestore, now: () => 1_000_000 });
  const lines = [];
  return { ...fs, c, lines, print: l => lines.push(l) };
};
// A run that narrows (persisting the baseline first) and restores, as runCanary does; `restore` false leaves it narrowed.
const narrowingRun = ({ restore = true, checksOk = true } = {}) => async ({ onBaseline, beforeNarrow }) => {
  await onBaseline(BASE);
  await beforeNarrow();
  const end = restore ? BASE : [{ lang: "0176", fn: "init" }];
  return {
    ok: checksOk && restore,
    results: [
      { name: BASELINE_CHECK, ok: true }, { name: "denied final stage", ok: checksOk }, { name: "revocation probe: replay after narrowing", ok: checksOk }, { name: "revocation probe: minted, then narrowed", ok: checksOk },
      { name: RESTORE_CHECKS[0], ok: restore }, { name: RESTORE_CHECKS[1], ok: restore }, { name: END_EQUALS_START, ok: restore },
    ],
    permissionsStart: BASE,
    permissionsEnd: end,
  };
};
const resultOf = lines => JSON.parse(lines.find(l => l.startsWith(RESULT_PREFIX)).slice(RESULT_PREFIX.length));

test("scheduled: takes the lock, persists the baseline, closes the run and releases; prints the result and verdict", async () => {
  const { c, lines, print } = setup();
  const { verdict } = await coordinatedRun({ coordination: c, connectionId: "conn-A", execution: "canary-e1", runId: "r1", run: narrowingRun(), print });
  assert.equal(verdict, "passed");
  const result = resultOf(lines);
  assert.equal(result.execution, "canary-e1");
  assert.equal(result.mode, "scheduled");
  assert.equal(result.restorationVerified, true);
  assert.equal(result.permissionsStart, permissionsHash(BASE));
  assert.equal(result.permissionsEnd, result.permissionsStart);
  assert.match(lines.at(-1), /^canary passed \(7 checks\)$/);
  assert.equal((await c.readRun("canary-e1")).record.state, "restored-verified");
  assert.equal(await c.readLock(), null);
});

test("scheduled: SKIPPED while a release holds the lock, distinct from passed and FAILED, and runs nothing", async () => {
  const { c, lines, print } = setup();
  await c.acquire({ holder: releaseHolder("l0180r", "rmx1"), kind: "release" });
  let ran = false;
  const { verdict } = await coordinatedRun({ coordination: c, connectionId: "conn-A", execution: "canary-e2", run: async () => { ran = true; }, print });
  assert.equal(verdict, "SKIPPED");
  assert.equal(ran, false);
  assert.match(lines.at(-1), /^canary SKIPPED \(lock held by release:l0180r:rmx1\)$/);
  assert.doesNotMatch(lines.at(-1), /^canary (passed|FAILED) /);
  assert.equal(resultOf(lines).verdict, "SKIPPED");
});

test("scheduled: a Firestore failure fails the run; it is never SKIPPED", async () => {
  const { c, inject, print, lines } = setup();
  inject(() => ({ status: 503, json: null }));
  await assert.rejects(coordinatedRun({ coordination: c, connectionId: "conn-A", execution: "canary-e3", run: narrowingRun(), print }), /503/);
  assert.equal(lines.some(l => /SKIPPED/.test(l)), false);
});

test("scheduled: unverified restoration blocks the lock and leaves the run open for recovery", async () => {
  const { c, print } = setup();
  const { verdict, result } = await coordinatedRun({ coordination: c, connectionId: "conn-A", execution: "canary-e4", run: narrowingRun({ restore: false }), print });
  assert.equal(verdict, "FAILED");
  assert.equal(result.restorationVerified, false);
  const lock = (await c.readLock()).record;
  assert.equal(lock.state, "blocked");
  assert.equal(lock.openRun, "canary-e4");
  await assert.rejects(c.clear({ holder: canaryHolder("canary-e4"), reason: "x" }), /recover it first/);
  // Recovery puts the persisted baseline back, reads it back, and closes the run; then the lock can be cleared.
  let perms = [{ lang: "0176", fn: "init" }];
  const out = await recoverRun({ coordination: c, execution: "canary-e4", connectionId: "conn-A", executionStopped: async () => true, recoveredBy: "canary-r1", setPermissions: async p => { perms = p; }, readPermissions: async () => perms });
  assert.equal(out.alreadyRestored, false);
  assert.deepEqual(perms, BASE);
  await c.clear({ holder: canaryHolder("canary-e4"), reason: "recovered by canary-r1", stopped: ["canary-e4"] });
});

test("recovery that does not read back the baseline does not close the run", async () => {
  const { c, print } = setup();
  await coordinatedRun({ coordination: c, connectionId: "conn-A", execution: "canary-e5", run: narrowingRun({ restore: false }), print });
  await assert.rejects(recoverRun({ coordination: c, execution: "canary-e5", connectionId: "conn-A", executionStopped: async () => true, recoveredBy: "r", setPermissions: async () => {}, readPermissions: async () => [] }), /not closed/);
  assert.equal((await c.readRun("canary-e5")).record.state, "narrowing");
});

test("scheduled: failed checks with verified restoration release the lock (alerts report the failure)", async () => {
  const { c, print } = setup();
  const { verdict } = await coordinatedRun({ coordination: c, connectionId: "conn-A", execution: "canary-e6", run: narrowingRun({ checksOk: false }), print });
  assert.equal(verdict, "FAILED");
  assert.equal(await c.readLock(), null);
});

test("child: adopts the release's reservation once, runs under its lease, and records the outcome on it", async () => {
  const { c, print } = setup();
  const holder = releaseHolder("l0179r", "rmx2");
  const { token } = await c.acquire({ holder, kind: "release" });
  const reservation = await c.reserveChild({ token });
  const env = { CANARY_RELEASE_HOLDER: holder, CANARY_CHILD_RESERVATION: reservation };
  const { verdict, result } = await coordinatedRun({ coordination: c, connectionId: "conn-A", execution: "canary-c1", env, run: narrowingRun(), print });
  assert.equal(verdict, "passed");
  // What this run leaves behind is exactly what gc-deploy complete accepts.
  const run = await c.readRun("canary-c1");
  assert.deepEqual(run.record.restoreChecks, { [RESTORE_CHECKS[0]]: true, [RESTORE_CHECKS[1]]: true, [END_EQUALS_START]: true });
  assert.deepEqual(completionProblems({ result, execution: "canary-c1", executionSucceeded: true, holder, reservation, lockToken: token, lock: await c.readLock(), run }), []);
  const lock = (await c.readLock()).record;
  assert.equal(lock.holder, holder, "the release keeps its lock until gc-deploy complete");
  assert.deepEqual([lock.child.execution, lock.child.state], ["canary-c1", "passed"]);
  assert.equal(lock.openRun, undefined);
  await assert.rejects(coordinatedRun({ coordination: c, connectionId: "conn-A", execution: "canary-c2", env, run: narrowingRun(), print }), /already adopted/);
});

test("child: needs both variables", async () => {
  const { c, print } = setup();
  await assert.rejects(coordinatedRun({ coordination: c, connectionId: "conn-A", execution: "e", env: { CANARY_RELEASE_HOLDER: "release:x:y" }, run: narrowingRun(), print }), /go together/);
});

test("restorationVerified: no narrowing is trivially restored; any failed restore or changed end is not", () => {
  assert.equal(restorationVerified({ results: [{ name: "x", ok: true }] }), true);
  const good = { results: [{ name: BASELINE_CHECK, ok: true }, { name: RESTORE_CHECKS[0], ok: true }, { name: END_EQUALS_START, ok: true }], permissionsStart: BASE, permissionsEnd: BASE };
  assert.equal(restorationVerified(good), true);
  assert.equal(restorationVerified({ ...good, permissionsEnd: [] }), false);
  assert.equal(restorationVerified({ ...good, results: [...good.results.slice(0, 1), { name: RESTORE_CHECKS[0], ok: false }, good.results[2]] }), false);
  assert.equal(restorationVerified({ ...good, results: good.results.slice(0, 2) }), false, "end check missing");
});

test("review gap 1: recovery waits for the run's execution to stop", async () => {
  const { c, print } = setup();
  await coordinatedRun({ coordination: c, connectionId: "conn-A", execution: "canary-e7", run: narrowingRun({ restore: false }), print });
  let set = 0;
  await assert.rejects(recoverRun({ coordination: c, execution: "canary-e7", connectionId: "conn-A", executionStopped: async () => false, recoveredBy: "r", setPermissions: async () => { set += 1; }, readPermissions: async () => BASE }), /has not stopped/);
  assert.equal(set, 0);
  assert.equal((await c.readLock()).record.openRun, "canary-e7");
});

test("review gap 1: a child whose lease was recovered and cleared cannot narrow again under the next release", async () => {
  const { c, print } = setup();
  const holder = releaseHolder("l0179r", "rmx2");
  const { token } = await c.acquire({ holder, kind: "release" });
  const reservation = await c.reserveChild({ token });
  let secondNarrow = null;
  // The child narrows once, then (while an operator recovers and a new release takes the lock) tries to narrow again.
  const run = async ({ onBaseline, beforeNarrow }) => {
    await onBaseline(BASE);
    await beforeNarrow();
    await c.closeRun({ execution: "canary-c9", connectionId: "conn-A", restoredBy: "recovery", verified: true });
    await c.block({ token, reason: "operator intervention" });
    await c.clear({ holder, reason: "recovered", stopped: ["canary-c9"] });
    await c.acquire({ holder: releaseHolder("l0180r", "rmx3"), kind: "release" });
    secondNarrow = await beforeNarrow().then(() => "narrowed", e => e.message);
    return { ok: false, results: [{ name: "x", ok: false }], permissionsStart: BASE, permissionsEnd: BASE };
  };
  await coordinatedRun({ coordination: c, connectionId: "conn-A", execution: "canary-c9", env: { CANARY_RELEASE_HOLDER: holder, CANARY_CHILD_RESERVATION: reservation }, run, print }).catch(() => {});
  assert.match(secondNarrow, /under another acquisition/);
  assert.equal((await c.readLock()).record.holder, releaseHolder("l0180r", "rmx3"));
});

test("review gap 2: recovery refuses a connection other than the one the run narrowed", async () => {
  const { c, print } = setup();
  await coordinatedRun({ coordination: c, connectionId: "conn-A", execution: "canary-e8", run: narrowingRun({ restore: false }), print });
  let touched = null;
  await assert.rejects(recoverRun({ coordination: c, execution: "canary-e8", connectionId: "conn-B", executionStopped: async () => true, recoveredBy: "r", setPermissions: async () => { touched = "conn-B"; }, readPermissions: async () => BASE }), /narrowed connection conn-A, not conn-B/);
  assert.equal(touched, null);
  assert.equal((await c.readRun("canary-e8")).record.state, "narrowing");
});

test("review gap 4: recovery finishes an interrupted close instead of reporting 'already restored' forever", async () => {
  const { c, print, inject } = setup();
  await coordinatedRun({ coordination: c, connectionId: "conn-A", execution: "canary-e9", run: narrowingRun({ restore: false }), print });
  let perms = [];
  const recover = () => recoverRun({ coordination: c, execution: "canary-e9", connectionId: "conn-A", executionStopped: async () => true, recoveredBy: "r", setPermissions: async p => { perms = p; }, readPermissions: async () => perms });
  inject((method, path) => (method === "PATCH" && path.endsWith("/locks/release-canary") ? { status: 503, json: null } : null));
  await assert.rejects(recover(), /503/);
  inject(null);
  assert.equal((await c.readRun("canary-e9")).record.state, "restored-verified");
  assert.equal((await c.readLock()).record.openRun, "canary-e9");
  assert.deepEqual(await recover(), { alreadyRestored: true });
  assert.equal((await c.readLock()).record.openRun, undefined);
  await c.clear({ holder: canaryHolder("canary-e9"), reason: "recovered", stopped: ["canary-e9"] });
});

// 6a (2026-12-18): canary-qkb5v passed every check and then failed releasing the lock, because the IAM deny policy
// refuses document deletes. A coordinated run frees the lock with a conditional free-record write, never a DELETE,
// and the next run takes the lock from that record.
test("deny policy: a scheduled run releases without DELETE, and the next run reacquires the free record", async () => {
  const { c, lines, print, inject } = setup();
  let deletes = 0;
  inject(method => { if (method === "DELETE") deletes += 1; return null; });
  for (const execution of ["canary-e1", "canary-e2"]) {
    const { verdict } = await coordinatedRun({ coordination: c, connectionId: "conn-A", execution, runId: "r1", run: narrowingRun(), print });
    assert.equal(verdict, "passed", lines.at(-1));
    assert.equal(await c.readLock(), null);
    assert.equal((await c.readLockDocument()).record.previous.holder, canaryHolder(execution));
  }
  assert.equal(deletes, 0);
});
