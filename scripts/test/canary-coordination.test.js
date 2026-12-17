import test from "node:test";
import assert from "node:assert/strict";
import { fakeFirestore } from "../../packages/deploy/test/fake-firestore.js";
import { createCoordination, releaseHolder, canaryHolder } from "../../packages/deploy/src/release-lock.js";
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
const narrowingRun = ({ restore = true, checksOk = true } = {}) => async ({ onBaseline }) => {
  await onBaseline(BASE);
  const end = restore ? BASE : [{ lang: "0176", fn: "init" }];
  return {
    ok: checksOk && restore,
    results: [
      { name: BASELINE_CHECK, ok: true }, { name: "direct path", ok: checksOk },
      { name: RESTORE_CHECKS[1], ok: restore }, { name: END_EQUALS_START, ok: restore },
    ],
    permissionsStart: BASE,
    permissionsEnd: end,
  };
};
const resultOf = lines => JSON.parse(lines.find(l => l.startsWith(RESULT_PREFIX)).slice(RESULT_PREFIX.length));

test("scheduled: takes the lock, persists the baseline, closes the run and releases; prints the result and verdict", async () => {
  const { c, lines, print } = setup();
  const { verdict } = await coordinatedRun({ coordination: c, execution: "canary-e1", runId: "r1", run: narrowingRun(), print });
  assert.equal(verdict, "passed");
  const result = resultOf(lines);
  assert.equal(result.execution, "canary-e1");
  assert.equal(result.mode, "scheduled");
  assert.equal(result.restorationVerified, true);
  assert.equal(result.permissionsStart, permissionsHash(BASE));
  assert.equal(result.permissionsEnd, result.permissionsStart);
  assert.match(lines.at(-1), /^canary passed \(4 checks\)$/);
  assert.equal((await c.readRun("canary-e1")).record.state, "restored-verified");
  assert.equal(await c.readLock(), null);
});

test("scheduled: SKIPPED while a release holds the lock, distinct from passed and FAILED, and runs nothing", async () => {
  const { c, lines, print } = setup();
  await c.acquire({ holder: releaseHolder("l0180r", "rmx1"), kind: "release" });
  let ran = false;
  const { verdict } = await coordinatedRun({ coordination: c, execution: "canary-e2", run: async () => { ran = true; }, print });
  assert.equal(verdict, "SKIPPED");
  assert.equal(ran, false);
  assert.match(lines.at(-1), /^canary SKIPPED \(lock held by release:l0180r:rmx1\)$/);
  assert.doesNotMatch(lines.at(-1), /^canary (passed|FAILED) /);
  assert.equal(resultOf(lines).verdict, "SKIPPED");
});

test("scheduled: a Firestore failure fails the run; it is never SKIPPED", async () => {
  const { c, inject, print, lines } = setup();
  inject(() => ({ status: 503, json: null }));
  await assert.rejects(coordinatedRun({ coordination: c, execution: "canary-e3", run: narrowingRun(), print }), /503/);
  assert.equal(lines.some(l => /SKIPPED/.test(l)), false);
});

test("scheduled: unverified restoration blocks the lock and leaves the run open for recovery", async () => {
  const { c, print } = setup();
  const { verdict, result } = await coordinatedRun({ coordination: c, execution: "canary-e4", run: narrowingRun({ restore: false }), print });
  assert.equal(verdict, "FAILED");
  assert.equal(result.restorationVerified, false);
  const lock = (await c.readLock()).record;
  assert.equal(lock.state, "blocked");
  assert.equal(lock.openRun, "canary-e4");
  await assert.rejects(c.clear({ holder: canaryHolder("canary-e4"), reason: "x" }), /recover it first/);
  // Recovery puts the persisted baseline back, reads it back, and closes the run; then the lock can be cleared.
  let perms = [{ lang: "0176", fn: "init" }];
  const out = await recoverRun({ coordination: c, execution: "canary-e4", recoveredBy: "canary-r1", setPermissions: async p => { perms = p; }, readPermissions: async () => perms });
  assert.equal(out.alreadyRestored, false);
  assert.deepEqual(perms, BASE);
  await c.clear({ holder: canaryHolder("canary-e4"), reason: "recovered by canary-r1" });
});

test("recovery that does not read back the baseline does not close the run", async () => {
  const { c, print } = setup();
  await coordinatedRun({ coordination: c, execution: "canary-e5", run: narrowingRun({ restore: false }), print });
  await assert.rejects(recoverRun({ coordination: c, execution: "canary-e5", recoveredBy: "r", setPermissions: async () => {}, readPermissions: async () => [] }), /not closed/);
  assert.equal((await c.readRun("canary-e5")).record.state, "narrowing");
});

test("scheduled: failed checks with verified restoration release the lock (alerts report the failure)", async () => {
  const { c, print } = setup();
  const { verdict } = await coordinatedRun({ coordination: c, execution: "canary-e6", run: narrowingRun({ checksOk: false }), print });
  assert.equal(verdict, "FAILED");
  assert.equal(await c.readLock(), null);
});

test("child: adopts the release's reservation once, runs under its lease, and records the outcome on it", async () => {
  const { c, print } = setup();
  const holder = releaseHolder("l0179r", "rmx2");
  const { token } = await c.acquire({ holder, kind: "release" });
  const reservation = await c.reserveChild({ token });
  const env = { CANARY_RELEASE_HOLDER: holder, CANARY_CHILD_RESERVATION: reservation };
  const { verdict } = await coordinatedRun({ coordination: c, execution: "canary-c1", env, run: narrowingRun(), print });
  assert.equal(verdict, "passed");
  const lock = (await c.readLock()).record;
  assert.equal(lock.holder, holder, "the release keeps its lock until gc-deploy complete");
  assert.deepEqual([lock.child.execution, lock.child.state], ["canary-c1", "passed"]);
  assert.equal(lock.openRun, undefined);
  await assert.rejects(coordinatedRun({ coordination: c, execution: "canary-c2", env, run: narrowingRun(), print }), /already adopted/);
});

test("child: needs both variables", async () => {
  const { c, print } = setup();
  await assert.rejects(coordinatedRun({ coordination: c, execution: "e", env: { CANARY_RELEASE_HOLDER: "release:x:y" }, run: narrowingRun(), print }), /go together/);
});

test("restorationVerified: no narrowing is trivially restored; any failed restore or changed end is not", () => {
  assert.equal(restorationVerified({ results: [{ name: "x", ok: true }] }), true);
  const good = { results: [{ name: BASELINE_CHECK, ok: true }, { name: RESTORE_CHECKS[0], ok: true }, { name: END_EQUALS_START, ok: true }], permissionsStart: BASE, permissionsEnd: BASE };
  assert.equal(restorationVerified(good), true);
  assert.equal(restorationVerified({ ...good, permissionsEnd: [] }), false);
  assert.equal(restorationVerified({ ...good, results: [...good.results.slice(0, 1), { name: RESTORE_CHECKS[0], ok: false }, good.results[2]] }), false);
  assert.equal(restorationVerified({ ...good, results: good.results.slice(0, 2) }), false, "end check missing");
});
