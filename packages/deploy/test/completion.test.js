import test from "node:test";
import assert from "node:assert/strict";
import { fakeFirestore, failFreeWrite } from "./fake-firestore.js";
import { EpochError, createCoordination, releaseHolder, canaryHolder, permissionsHash, acquisitionDigest, LockHeldError } from "../src/release-lock.js";
import { takeReleaseLock, lockForRollback, finishRollback, resumeRollback, completeRelease, completionProblems, completionConfigProblems, RESULT_PREFIX } from "../src/completion.js";
import { REQUIRED_CHECKS, RESTORE_CHECKS, END_EQUALS_START } from "../src/canary-checks.js";

const config = { service: "l0179r", releaseCompletion: { project: "graffiticode", region: "us-central1", job: "canary" } };
const BASE = [{ lang: "0176", fn: "save-to-itembank" }];
const CONN = "conn-A";
const allChecks = (ok = true) => REQUIRED_CHECKS.map(name => ({ name, ok }));

// A canary job that, when executed, behaves as a coordinated child run would: adopt, open, close, finish, print.
// `running: true` leaves the child adopted and narrowing, its execution unfinished.
/** @param {{ canary?: string, logs?: boolean, startFails?: boolean, adoptAs?: string | null, duplicate?: boolean, checks?: Array<{ name: string, ok: boolean }> | null, running?: boolean, noName?: boolean, noAdopt?: boolean }} [options] */
function world({ canary = "pass", logs = true, startFails = false, adoptAs = null, duplicate = false, checks = null, running = false, noName = false, noAdopt = false } = {}) {
  const fs = fakeFirestore();
  let t = 1_000_000;
  const now = () => t;
  const coordination = createCoordination({ project: "graffiticode", firestore: fs.firestore, now });
  const executions = new Map();
  const calls = [];
  const cloud = async args => {
    calls.push(args);
    if (args[0] === "run" && args[2] === "execute") {
      if (startFails) throw new Error("PERMISSION_DENIED");
      const env = Object.fromEntries(args.find(a => a.startsWith("--update-env-vars=")).slice(18).split(",").map(kv => kv.split("=")));
      const name = `canary-x${executions.size + 1}`;
      const execution = adoptAs ?? name;
      if (noAdopt) return { metadata: { name } };
      const parentToken = await coordination.adoptChild({ holder: env.CANARY_RELEASE_HOLDER, reservation: env.CANARY_CHILD_RESERVATION, execution });
      await coordination.openRun({ token: parentToken, execution, connectionId: CONN, baseline: BASE, parent: env.CANARY_RELEASE_HOLDER });
      if (running) {
        executions.set(name, { running: true, polls: 0 });
        return { metadata: { name } };
      }
      const restored = canary !== "unrestored";
      const passed = canary === "pass";
      const reported = checks ?? allChecks().map(c => ({ ...c, ok: c.ok && (passed || !c.name.startsWith("revocation probe: ")) && (restored || !RESTORE_CHECKS.includes(c.name)) }));
      if (restored) await coordination.closeRun({ execution, connectionId: CONN, restoredBy: execution, verified: true, restoreChecks: Object.fromEntries([...RESTORE_CHECKS, END_EQUALS_START].map(n => [n, true])) });
      await coordination.finishChild({ reservation: env.CANARY_CHILD_RESERVATION, execution, outcome: passed && restored ? "passed" : "failed" });
      const result = {
        execution,
        connectionId: CONN,
        runId: "r1",
        mode: "child",
        parent: env.CANARY_RELEASE_HOLDER,
        reservation: env.CANARY_CHILD_RESERVATION,
        verdict: passed && restored ? "passed" : "FAILED",
        checks: reported,
        narrowed: true,
        restorationVerified: restored,
        permissionsStart: permissionsHash(BASE),
        permissionsEnd: permissionsHash(restored ? BASE : []),
      };
      executions.set(execution, { result, polls: 0, ok: canary !== "crash" });
      return noName ? {} : { metadata: { name } };
    }
    if (args[0] === "run" && args[2] === "executions") {
      const e = executions.get(args[4]);
      if (!e) return { status: { completionTime: "z" } };
      if (e.running) return { status: {} };
      e.polls += 1;
      return e.polls < 2 ? { status: {} } : { status: { completionTime: "z", conditions: [{ type: "Completed", status: e.ok ? "True" : "False" }] } };
    }
    if (args[0] === "logging") {
      const name = args[2].match(/execution_name"="([^"]+)"/)[1];
      const e = executions.get(name);
      if (!logs || !e?.result) return [];
      const entry = { textPayload: `${RESULT_PREFIX}${JSON.stringify(e.result)}` };
      return duplicate ? [entry, entry] : [entry];
    }
    throw new Error(`unexpected gcloud ${args.join(" ")}`);
  };
  const saved = [];
  const save = async r => { saved.push(structuredClone(r)); };
  const sleep = async ms => { t += ms; };
  return { ...fs, coordination, cloud, calls, executions, save, saved, sleep, now };
}
const released = () => ({ id: "rmx2", status: "released", revision: "l0179r-rmx2" });
const complete = (w, receipt, extra = {}) => completeRelease({ config, receipt, coordination: w.coordination, cloud: w.cloud, save: w.save, sleep: w.sleep, now: w.now, logWaitMs: 60_000, ...extra });
const promoted = async w => takeReleaseLock({ coordination: w.coordination, config, receipt: released(), save: w.save });

test("promote takes the lock and keeps its token on the receipt; a second promote is refused", async () => {
  const w = world();
  const receipt = await promoted(w);
  assert.equal(receipt.releaseLock.holder, releaseHolder("l0179r", "rmx2"));
  assert.match(receipt.releaseLock.token, /^[0-9a-f]{32}$/);
  await assert.rejects(takeReleaseLock({ coordination: w.coordination, config: { ...config, service: "l0180r" }, receipt: { id: "rmx3" }, save: w.save }), LockHeldError);
  await assert.rejects(w.coordination.acquire({ holder: canaryHolder("e"), kind: "canary" }), LockHeldError, "a scheduled canary is refused (it SKIPs)");
});

test("complete: runs exactly one child canary, verifies it, records it on the receipt, and releases the lock", async () => {
  const w = world();
  const done = await complete(w, await promoted(w));
  assert.equal(done.canary.result, "passed");
  assert.equal(done.canary.execution, "canary-x1");
  assert.equal(done.canary.restoration, "verified");
  assert.equal(done.canary.permissionsStart, permissionsHash(BASE));
  assert.equal(await w.coordination.readLock(), null);
  assert.equal(w.calls.filter(a => a[2] === "execute").length, 1);
  assert.ok(w.calls.find(a => a[2] === "execute").includes("--async"));
  await assert.rejects(complete(w, done), /already complete/);
  await takeReleaseLock({ coordination: w.coordination, config: { ...config, service: "l0180r" }, receipt: { id: "rmx3" }, save: w.save });
});

/** @type {Array<[string, Parameters<typeof world>[0], RegExp]>} */
const failureCases = [
  ["a FAILED canary", { canary: "fail" }, /verdict FAILED/],
  ["an unrestored canary", { canary: "unrestored" }, /restoration not verified/],
  ["a crashed execution", { canary: "crash" }, /did not succeed/],
  ["a missing result line", { logs: false }, /no canary-result line/],
  ["a job that cannot start", { startFails: true }, /starting the canary job failed/],
  ["gcloud naming another execution than the one that adopted", { adoptAs: "canary-other" }, /gcloud reported execution canary-x1, but canary-other adopted/],
  ["no execution adopting the reservation", { noAdopt: true }, /no execution adopted the child reservation within 5 min \(gcloud reported canary-x1\)/],
  ["two result lines for one execution", { duplicate: true }, /2 canary-result lines/],
  // Review gap 3: a "passed" result with only an unrelated check, and none of the restoration checks.
  ["a result with only an unrelated passing check", { checks: [{ name: "token replay", ok: true }] }, /required checks missing or failed: owner permissions baseline recorded, denied final stage, revocation probe: replay after narrowing/],
];
for (const [name, opts, pattern] of failureCases) {
  test(`complete: ${name} fails, is recorded on the receipt, and blocks the lock`, async () => {
    const w = world(opts);
    const receipt = await promoted(w);
    await assert.rejects(complete(w, receipt), pattern);
    assert.equal(w.saved.at(-1).canary.result, "FAILED");
    assert.ok(w.saved.at(-1).canary.problems.length > 0);
    assert.equal((await w.coordination.readLock()).record.state, "blocked");
    await assert.rejects(takeReleaseLock({ coordination: w.coordination, config: { ...config, service: "l0180r" }, receipt: { id: "rmx3" }, save: w.save }), /blocked/);
    await assert.rejects(complete(w, receipt), /blocked|already complete/);
  });
}

test("complete: identifies the execution by its adoption when gcloud's --async output names none", async () => {
  const w = world({ noName: true });
  const done = await complete(w, await promoted(w));
  assert.equal(done.canary.result, "passed");
  assert.equal(done.canary.execution, "canary-x1");
  const logRead = w.calls.find(a => a[0] === "logging");
  assert.match(logRead[2], /logName="projects\/graffiticode\/logs\/run.googleapis.com%2Fstdout"/);
});

test("complete: never starts a second child for the same lease", async () => {
  const w = world();
  const receipt = await promoted(w);
  await w.coordination.reserveChild({ token: receipt.releaseLock.token });
  await assert.rejects(complete(w, receipt), /already started child canary/);
  assert.equal(w.calls.filter(a => a[2] === "execute").length, 0);
});

test("complete: refused for a receipt whose lock token is not the current acquisition", async () => {
  const w = world();
  const receipt = await promoted(w);
  const stale = { ...receipt, releaseLock: { ...receipt.releaseLock, token: "f".repeat(32) } };
  await assert.rejects(complete(w, stale), /not held by .* under this release's acquisition/);
  await assert.rejects(complete(w, { ...receipt, status: "staged" }), /only a released or rolled-back/);
  await assert.rejects(completeRelease({ config: { service: "x" }, receipt, coordination: w.coordination }), /no releaseCompletion/);
});

test("review gap 1: rollback under its own lock waits while the child is still running, and clear refuses too", async () => {
  const w = world({ running: true });
  const receipt = await promoted(w);
  // complete times out on the still-running child, and blocks the lock.
  await assert.rejects(complete(w, receipt, { timeoutMs: 60_000 }), /did not finish/);
  const lock = (await w.coordination.readLock()).record;
  assert.equal(lock.child.state, "running");
  await assert.rejects(lockForRollback({ coordination: w.coordination, config, receipt, save: w.save, cloud: w.cloud }), /still running under this release's lock/);
  // The run is still open (it narrowed), so clear is refused on that ground, and also without stopped evidence.
  await assert.rejects(w.coordination.clear({ holder: lock.holder, reason: "x", stopped: [] }), /recover it first|may still be running/);
  // Once the execution has stopped, the rollback proceeds and leaves the open run for recovery.
  w.executions.get("canary-x1").running = false;
  w.executions.get("canary-x1").ok = false;
  w.executions.get("canary-x1").polls = 5;
  await lockForRollback({ coordination: w.coordination, config, receipt, save: w.save, cloud: w.cloud });
  assert.equal((await w.coordination.readLock()).record.openRun, "canary-x1");
});

test("review gap 1: rollback revokes an unadopted reservation, so no execution can adopt it afterwards", async () => {
  const w = world();
  const receipt = await promoted(w);
  const reservation = await w.coordination.reserveChild({ token: receipt.releaseLock.token });
  await lockForRollback({ coordination: w.coordination, config, receipt, save: w.save, cloud: w.cloud });
  assert.equal((await w.coordination.readLock()).record.child.state, "revoked");
  await assert.rejects(w.coordination.adoptChild({ holder: receipt.releaseLock.holder, reservation, execution: "canary-late" }), /revoked/);
});

test("review gap 5: rollback retires the old canary evidence; the rolled-back release completes again under a fresh lock", async () => {
  const w = world();
  const done = await complete(w, await promoted(w));
  const rolled = await lockForRollback({ coordination: w.coordination, config, receipt: done, save: w.save, cloud: w.cloud });
  assert.equal(rolled.canary, undefined);
  assert.equal(rolled.canaryHistory.length, 1);
  assert.equal(rolled.canaryHistory[0].result, "passed");
  rolled.status = "rolled-back";
  await finishRollback({ coordination: w.coordination, receipt: rolled });
  const again = await complete(w, rolled);
  assert.equal(again.canary.result, "passed");
  assert.equal(again.canary.execution, "canary-x2");
  assert.equal(await w.coordination.readLock(), null);
});

test("rolled-back after a failed completion: cleared with stopped evidence, then completed under a fresh lock", async () => {
  const w = world({ canary: "fail" });
  const receipt = await promoted(w);
  const firstToken = receipt.releaseLock.token;
  await assert.rejects(complete(w, receipt));
  const rolled = await lockForRollback({ coordination: w.coordination, config, receipt, save: w.save, cloud: w.cloud });
  rolled.status = "rolled-back";
  await assert.rejects(complete(w, rolled), /blocked/);
  const { audit } = await w.coordination.clear({ holder: rolled.releaseLock.holder, reason: "rolled back; canary failure understood" });
  assert.equal((await w.coordination.readClear(audit)).record.outcome, "cleared");
  await assert.rejects(complete(w, rolled), /verdict FAILED/, "a fresh lock and a fresh child, which this world fails again");
  assert.notEqual(w.saved.at(-1).releaseLock.token, firstToken);
});

test("rollback refuses someone else's lock; with no lock it takes one", async () => {
  const w = world({ canary: "fail" });
  const receipt = await promoted(w);
  await assert.rejects(complete(w, receipt));
  await assert.rejects(lockForRollback({ coordination: w.coordination, config: { ...config, service: "l0180r" }, receipt: { id: "rmx9" }, save: w.save, cloud: w.cloud }), /blocked/);
  const w2 = world();
  const fresh = await lockForRollback({ coordination: w2.coordination, config, receipt: released(), save: w2.save, cloud: w2.cloud });
  assert.ok(fresh.releaseLock.token);
});

test("completionProblems: evidence must bind the connection, the acquisition and the required checks", () => {
  const holder = releaseHolder("l0179r", "rmx2");
  const lockToken = "a".repeat(32);
  const result = { execution: "e1", connectionId: CONN, mode: "child", parent: holder, reservation: "res", verdict: "passed", checks: allChecks(), narrowed: true, restorationVerified: true, permissionsStart: permissionsHash(BASE), permissionsEnd: permissionsHash(BASE) };
  const lock = { record: { holder, child: { reservation: "res", execution: "e1", state: "passed" } } };
  const restoreChecks = Object.fromEntries([...RESTORE_CHECKS, END_EQUALS_START].map(n => [n, true]));
  const run = { record: { state: "restored-verified", parent: holder, connectionId: CONN, acquisition: acquisitionDigest(lockToken), restoreChecks, baseline: JSON.stringify(BASE) } };
  const args = { result, execution: "e1", executionSucceeded: true, holder, reservation: "res", lockToken, lock, run };
  assert.deepEqual(completionProblems(args), []);
  const with_ = (over, runOver = {}) => completionProblems({ ...args, ...over, run: { record: { ...run.record, ...runOver } } }).join("; ");
  assert.match(with_({}, { baseline: "[]" }), /persisted baseline differs/);
  assert.match(with_({ result: { ...result, narrowed: false } }), /did not exercise/);
  assert.match(with_({ lock: { record: { ...lock.record, openRun: "e1" } } }), /still open/);
  assert.match(completionProblems({ ...args, run: null }).join(), /no coordination run record/);
  assert.match(with_({}, { connectionId: "conn-B" }), /narrowed connection conn-B, result names conn-A/);
  assert.match(with_({ result: { ...result, connectionId: undefined } }), /names no connection/);
  assert.match(with_({ lockToken: "b".repeat(32) }), /not made under this release's acquisition/);
  assert.match(with_({}, { restoreChecks: { recovery: true } }), /lacks passed restoration checks/);
  for (const name of REQUIRED_CHECKS) {
    assert.match(with_({ result: { ...result, checks: allChecks().filter(c => c.name !== name) } }), new RegExp(`required checks missing or failed: ${name}`), name);
  }
});

test("releaseCompletion config is validated", () => {
  assert.deepEqual(completionConfigProblems(undefined), []);
  assert.deepEqual(completionConfigProblems(config.releaseCompletion), []);
  assert.ok(completionConfigProblems({ project: "graffiticode", job: "canary" }).length);
  assert.ok(completionConfigProblems({ ...config.releaseCompletion, extra: 1 }).length);
});

test("the CLI's complete and lock commands parse, and refuse misplaced options", async () => {
  const { parseArgs } = await import("../src/config.js");
  assert.equal(parseArgs(["complete", "l0179r", "--release", "rmx2"]).command, "complete");
  assert.throws(() => parseArgs(["complete", "l0179r"]), /requires --release/);
  assert.deepEqual(parseArgs(["lock", "status"]).action, "status");
  assert.throws(() => parseArgs(["lock", "clear", "--holder", "release:a:b"]), /--reason/);
  assert.throws(() => parseArgs(["lock", "open"]), /status or clear/);
  assert.throws(() => parseArgs(["lock", "status", "api"]), /takes no service/);
  assert.throws(() => parseArgs(["promote", "api", "--release", "r1", "--evidence", "e", "--reason", "x"]), /only to lock clear/);
});

// Review 3, finding 1: rollback cannot overlap a child that adopts while rollback is deciding.
test("review 3: an adoption landing between rollback's read and its freeze is seen; rollback waits for that child", async () => {
  const w = world();
  const receipt = await promoted(w);
  const reservation = await w.coordination.reserveChild({ token: receipt.releaseLock.token });
  let adopted = false;
  // The rollback's coordination: the first freeze write is preceded by the child's adoption (another process).
  const racing = createCoordination({
    project: "graffiticode",
    now: w.now,
    firestore: async (method, resource, body) => {
      if (method === "PATCH" && resource.includes("/locks/") && !adopted) {
        adopted = true;
        await w.coordination.adoptChild({ holder: receipt.releaseLock.holder, reservation, execution: "canary-late" });
      }
      return w.firestore(method, resource, body);
    }
  });
  const cloud = async args => (args[2] === "executions" ? { status: {} } : w.cloud(args)); // canary-late is still running
  await assert.rejects(lockForRollback({ coordination: racing, config, receipt, save: w.save, cloud }), /canary-late is still running/);
  const lock = (await w.coordination.readLock()).record;
  assert.deepEqual([lock.child.execution, lock.child.state, Boolean(lock.rollback)], ["canary-late", "running", true]);
});

test("review 3: after the freeze, no reservation, adoption, run or narrowing can start under the lease", async () => {
  const w = world();
  const receipt = await promoted(w);
  const { token, holder } = receipt.releaseLock;
  const reservation = await w.coordination.reserveChild({ token });
  // A child adopted just before the freeze, that has not opened its run yet.
  const r2 = await w.coordination.acquire({ holder: releaseHolder("l0180r", "x"), kind: "release" }).catch(e => e);
  assert.ok(r2 instanceof LockHeldError);
  const frozen = await w.coordination.freezeForRollback({ token });
  assert.equal(frozen.child.state, "revoked", "the unadopted reservation is revoked in the same write");
  await assert.rejects(w.coordination.adoptChild({ holder, reservation, execution: "canary-late" }), /revoked|rolling back/);
  await assert.rejects(w.coordination.reserveChild({ token }), /rolling back|already reserved/);
  // A lease frozen with a running child: that child can neither open a run nor narrow again.
  const w2 = world({ running: true });
  const rc2 = await promoted(w2);
  await assert.rejects(complete(w2, rc2, { timeoutMs: 1 }), /did not finish/);
  const t2 = rc2.releaseLock.token;
  const lock2 = (await w2.coordination.readLock()).record;
  // complete blocked it; the freeze still applies to a blocked lock (rollback under a blocked own lock).
  await w2.coordination.freezeForRollback({ token: t2 });
  await assert.rejects(w2.coordination.assertNarrowAllowed({ token: t2, execution: lock2.child.execution }), /blocked|rolling back/);
  await assert.rejects(w2.coordination.openRun({ token: t2, execution: "canary-x9", connectionId: CONN, baseline: [] }), /rolling back/);
});

test("review 3: a held, frozen lease refuses narrowing because of the freeze itself", async () => {
  const w = world();
  const receipt = await promoted(w);
  const { token, holder } = receipt.releaseLock;
  const reservation = await w.coordination.reserveChild({ token });
  const parent = await w.coordination.adoptChild({ holder, reservation, execution: "canary-c1" });
  await w.coordination.openRun({ token: parent, execution: "canary-c1", connectionId: CONN, baseline: [] });
  await w.coordination.assertNarrowAllowed({ token: parent, execution: "canary-c1" });
  await w.coordination.freezeForRollback({ token });
  await assert.rejects(w.coordination.assertNarrowAllowed({ token: parent, execution: "canary-c1" }), /rolling back; not narrowing/);
});

test("review 3: a successful rollback lifts the freeze, and the rolled-back release then completes", async () => {
  const w = world();
  const receipt = await promoted(w);
  const rolled = await lockForRollback({ coordination: w.coordination, config, receipt, save: w.save, cloud: w.cloud });
  assert.ok((await w.coordination.readLock()).record.rollback);
  await assert.rejects(w.coordination.reserveChild({ token: rolled.releaseLock.token }), /rolling back/);
  rolled.status = "rolled-back";
  await finishRollback({ coordination: w.coordination, receipt: rolled });
  assert.equal((await w.coordination.readLock()).record.rollback, undefined);
  const done = await complete(w, rolled);
  assert.equal(done.canary.result, "passed");
});

// Review 3, finding 2: a failed unlock after "passed" is resumed, never re-run.
test("review 3: a failed unlock is finished by completing again, without another canary", async () => {
  const w = world();
  const receipt = await promoted(w);
  w.inject(failFreeWrite({ status: 503, json: null }));
  await assert.rejects(complete(w, receipt), /passed and is recorded on the receipt, but releasing the lock failed .*run complete again/);
  w.inject(null);
  const saved = w.saved.at(-1);
  assert.equal(saved.canary.result, "passed");
  assert.equal(saved.releaseLock.releasedAt, undefined);
  assert.equal((await w.coordination.readLock()).record.state, "held", "the held lock is what blocked later releases");
  const executes = w.calls.filter(a => a[2] === "execute").length;
  const done = await complete(w, saved);
  assert.equal(done.releaseLock.unlockResumed, true);
  assert.ok(done.releaseLock.releasedAt);
  assert.equal(w.calls.filter(a => a[2] === "execute").length, executes, "no second canary");
  assert.equal(await w.coordination.readLock(), null);
  await assert.rejects(complete(w, done), /already complete/);
  await takeReleaseLock({ coordination: w.coordination, config: { ...config, service: "l0180r" }, receipt: { id: "rmx3" }, save: w.save });
});

test("review 3: an unlock that did happen (lock free) is recorded as found done", async () => {
  const w = world();
  const receipt = await promoted(w);
  const done = await complete(w, receipt);
  const unsaved = { ...done, releaseLock: { ...done.releaseLock, releasedAt: undefined } };
  const again = await complete(w, unsaved);
  assert.equal(again.releaseLock.unlockFound, "lock already free");
  assert.equal(w.calls.filter(a => a[2] === "execute").length, 1);
});

test("review 3: resuming an unlock refuses a lock that does not record this passed child", async () => {
  const w = world();
  const receipt = await promoted(w);
  const forged = { ...receipt, canary: { result: "passed", execution: "canary-x1", epoch: 0 } };
  await assert.rejects(complete(w, forged), /does not record canary-x1 as this release's passed child/);
  assert.equal((await w.coordination.readLock()).record.state, "held");
  assert.equal(w.calls.filter(a => a[2] === "execute").length, 0);
});

// Review 4, gap 1: a fresh rollback lock is frozen from its creation.
test("review 4: rollback's fresh lock is created frozen; completion cannot reserve or release it before the traffic change", async () => {
  const w = world();
  const done = await complete(w, await promoted(w));
  const rolled = await lockForRollback({ coordination: w.coordination, config, receipt: done, save: w.save, cloud: w.cloud });
  const lock = (await w.coordination.readLock()).record;
  assert.ok(lock.rollback?.fresh, "frozen in the same create");
  // The receipt still says released (traffic not yet changed): completing it now is refused, and runs nothing.
  assert.equal(rolled.status, "released");
  await assert.rejects(complete(w, rolled), /rolling back; complete it after the rollback has finished/);
  await assert.rejects(w.coordination.reserveChild({ token: rolled.releaseLock.token }), /rolling back/);
  await assert.rejects(w.coordination.release({ token: rolled.releaseLock.token }), /rolling back/);
  assert.equal(w.calls.filter(a => a[2] === "execute").length, 1, "only the original release's canary");
  assert.equal((await w.coordination.readLock()).record.token, rolled.releaseLock.token);
});

// Review 4, gap 2: completion evidence from before a rollback never unlocks.
test("review 4: a saved passed receipt from before the rollback cannot release the frozen lease, nor unlock after the unfreeze", async () => {
  const w = world();
  const receipt = await promoted(w);
  w.inject(failFreeWrite({ status: 503, json: null }));
  await assert.rejects(complete(w, receipt), /releasing the lock failed/);
  w.inject(null);
  const stale = structuredClone(w.saved.at(-1)); // passed at epoch 0, unlock unfinished
  assert.equal(stale.canary.epoch, 0);
  const rolled = await lockForRollback({ coordination: w.coordination, config, receipt: structuredClone(stale), save: w.save, cloud: w.cloud });
  assert.equal((await w.coordination.readLock()).record.epoch, 1);
  await assert.rejects(complete(w, structuredClone(stale)), /rolling back; its earlier canary does not unlock/);
  await assert.rejects(w.coordination.release({ token: stale.releaseLock.token, epoch: 0 }), /rolling back/);
  rolled.status = "rolled-back";
  await finishRollback({ coordination: w.coordination, receipt: rolled });
  await assert.rejects(complete(w, structuredClone(stale)), /from lease epoch 0, not the current epoch 1/);
  await assert.rejects(w.coordination.release({ token: stale.releaseLock.token, epoch: 0 }), /epoch 0 does not unlock epoch 1/);
  assert.ok(await w.coordination.readLock(), "the lease survives the stale evidence");
  // The rolled-back release completes with a new canary under the current epoch.
  const again = await complete(w, rolled);
  assert.deepEqual([again.canary.result, again.canary.epoch, again.canary.execution], ["passed", 1, "canary-x2"]);
  assert.equal(await w.coordination.readLock(), null);
});

// Review 4, gap 3: a failed unfreeze is retried through rollback, which verifies traffic and changes none.
test("review 4: a failed unfreeze is resumed by verifying the live traffic, without changing it", async () => {
  const w = world();
  const receipt = { ...(await promoted(w)), previousTraffic: { "l0179r-old": 100 } };
  const rolled = await lockForRollback({ coordination: w.coordination, config, receipt, save: w.save, cloud: w.cloud });
  rolled.status = "rolled-back"; // traffic changed; endRollback then failed
  await assert.rejects(complete(w, rolled), /rolling back/);
  await assert.rejects(resumeRollback({ coordination: w.coordination, receipt: rolled, liveTraffic: async () => ({ "l0179r-new": 100 }) }), /is not the restored traffic \{"l0179r-old":100\}; not lifting/);
  assert.ok((await w.coordination.readLock()).record.rollback);
  await resumeRollback({ coordination: w.coordination, receipt: rolled, liveTraffic: async () => ({ "l0179r-old": 100 }) });
  assert.equal((await w.coordination.readLock()).record.rollback, undefined);
  assert.equal(await resumeRollback({ coordination: w.coordination, receipt: { ...rolled, status: "released" }, liveTraffic: async () => ({}) }), null, "nothing to resume");
  const done = await complete(w, rolled);
  assert.equal(done.canary.result, "passed");
});

// Review 5, gap 1: a stale rollback finalizer cannot lift a newer freeze.
test("review 5: an older rollback receipt cannot lift a newer freeze, retire its running child, or let another start", async () => {
  const w = world({ running: true });
  const receipt = { ...(await promoted(w)), previousTraffic: { "l0179r-old": 100 } };
  // Rollback 1 (epoch 1), finished; its receipt copy is kept.
  const r1 = await lockForRollback({ coordination: w.coordination, config, receipt: structuredClone(receipt), save: w.save, cloud: w.cloud });
  r1.status = "rolled-back";
  await finishRollback({ coordination: w.coordination, receipt: r1 });
  const stale = structuredClone(r1);
  // Completion starts a child at epoch 1 that keeps running; a second rollback freezes epoch 2 and waits for it.
  await assert.rejects(complete(w, structuredClone(r1), { timeoutMs: 1 }), /did not finish|superseded/);
  const lockBefore = (await w.coordination.readLock()).record;
  const runningChild = lockBefore.child.execution;
  // (complete blocked the lock on its timeout; a second rollback still freezes its own lock)
  const frozen2 = await w.coordination.freezeForRollback({ token: r1.releaseLock.token, intent: { release: r1.id, restoreTraffic: r1.previousTraffic } });
  assert.equal(frozen2.epoch, 2);
  await assert.rejects(finishRollback({ coordination: w.coordination, receipt: stale }), /freeze is at epoch 2, not 1/);
  await assert.rejects(resumeRollback({ coordination: w.coordination, receipt: stale, save: w.save, liveTraffic: async () => ({ "l0179r-old": 100 }) }), /frozen at epoch 2, not this receipt's rollback epoch 1/);
  const lock = (await w.coordination.readLock()).record;
  assert.ok(lock.rollback, "still frozen");
  assert.equal(lock.child.execution, runningChild, "its running child is not retired");
  await assert.rejects(w.coordination.reserveChild({ token: r1.releaseLock.token }), /blocked|rolling back/);
  await assert.rejects(w.coordination.endRollback({ token: r1.releaseLock.token }), /names its epoch/);
});

// Review 5, gap 2: an old completion's failure cannot block the newer epoch's lease.
test("review 5: a completion superseded by a rollback neither blocks the new epoch's lease nor changes the receipt", async () => {
  const w = world({ logs: false });
  const receipt = { ...(await promoted(w)), previousTraffic: { "l0179r-old": 100 } };
  /** @type {any} */
  let rolled;
  // While the completion waits for its result line, the release is rolled back and its freeze lifted.
  const sleep = async ms => {
    await w.sleep(ms);
    if (rolled) return;
    const lock = (await w.coordination.readLock()).record;
    if (!lock.child?.execution) return;
    rolled = await lockForRollback({ coordination: w.coordination, config, receipt: structuredClone(receipt), save: async () => {}, cloud: async a => (a[2] === "executions" ? { status: { completionTime: "z" } } : w.cloud(a)) });
    rolled.status = "rolled-back";
    await finishRollback({ coordination: w.coordination, receipt: rolled });
  };
  const savedBefore = w.saved.length;
  await assert.rejects(completeRelease({ config, receipt, coordination: w.coordination, cloud: w.cloud, save: w.save, sleep, now: w.now, pollMs: 1000, timeoutMs: 60_000, logWaitMs: 60_000 }), /superseded/);
  const lock = (await w.coordination.readLock()).record;
  assert.deepEqual([lock.state, lock.epoch], ["held", 1], "the newer epoch's lease is not blocked");
  assert.ok(w.saved.slice(savedBefore).every(r => r.canary?.result !== "FAILED"), "no FAILED written by the superseded completion");
  assert.ok(rolled, "the rollback ran while the completion waited");
  await assert.rejects(w.coordination.block({ token: rolled.releaseLock.token, epoch: 0, reason: "x" }), EpochError);
});

// Review 5, gap 3: traffic restored, receipt save failed: recovered from the lock's durable intent.
test("review 5: a rollback whose receipt save failed after the traffic change is recovered from the durable intent", async () => {
  const w = world();
  const receipt = { ...(await promoted(w)), previousTraffic: { "l0179r-old": 100 } };
  const onDisk = await lockForRollback({ coordination: w.coordination, config, receipt, save: w.save, cloud: w.cloud });
  const lock = (await w.coordination.readLock()).record;
  assert.deepEqual(lock.rollback.restoreTraffic, { "l0179r-old": 100 });
  assert.equal(lock.rollback.release, receipt.id);
  // Traffic changed; the rolled-back receipt was never saved: the receipt on disk still says released.
  assert.equal(onDisk.status, "released");
  await assert.rejects(complete(w, structuredClone(onDisk)), /rolling back/);
  // Before the traffic change, resume has nothing to do: the rollback runs normally.
  assert.equal(await resumeRollback({ coordination: w.coordination, receipt: structuredClone(onDisk), save: w.save, liveTraffic: async () => ({ [receipt.revision]: 100 }) }), null);
  const recovered = await resumeRollback({ coordination: w.coordination, receipt: structuredClone(onDisk), save: w.save, now: w.now, liveTraffic: async () => ({ "l0179r-old": 100 }) });
  assert.equal(recovered.status, "rolled-back");
  assert.match(recovered.rolledBackRecovered, /rollback intent/);
  assert.equal(w.saved.at(-1).status, "rolled-back");
  assert.equal((await w.coordination.readLock()).record.rollback, undefined);
  const done = await complete(w, recovered);
  assert.equal(done.canary.result, "passed");
});

// Review 5 interleavings, each at the write it fences.
const interposed = (coordination, method, before) => {
  let done = false;
  return new Proxy(coordination, {
    get(target, prop) {
      const real = target[prop];
      if (prop !== method || typeof real !== "function") return typeof real === "function" ? real.bind(target) : real;
      return async (...args) => { if (!done) { done = true; await before(); } return real.apply(target, args); };
    }
  });
};

test("review 5: a rollback (freeze and unfreeze) between completion's read and its reservation stops the reservation", async () => {
  const w = world();
  const receipt = { ...(await promoted(w)), previousTraffic: { "l0179r-old": 100 } };
  const coordination = interposed(w.coordination, "reserveChild", async () => {
    const r = await lockForRollback({ coordination: w.coordination, config, receipt: structuredClone(receipt), save: async () => {}, cloud: w.cloud });
    await w.coordination.endRollback({ token: r.releaseLock.token, epoch: r.rollbackEpoch });
  });
  await assert.rejects(completeRelease({ config, receipt, coordination, cloud: w.cloud, save: w.save, sleep: w.sleep, now: w.now }), /superseded by epoch 1/);
  const lock = (await w.coordination.readLock()).record;
  assert.equal(lock.child, undefined, "no child reserved under the newer epoch");
  assert.equal(w.calls.filter(a => a[2] === "execute").length, 0);
});

test("review 5: a freeze after adoption stops the completion before it writes the receipt", async () => {
  const w = world();
  const receipt = { ...(await promoted(w)), previousTraffic: { "l0179r-old": 100 } };
  const coordination = interposed(w.coordination, "assertEpoch", async () => {
    await w.coordination.freezeForRollback({ token: receipt.releaseLock.token, intent: { release: receipt.id, restoreTraffic: receipt.previousTraffic } });
  });
  const before = w.saved.length;
  await assert.rejects(completeRelease({ config, receipt: structuredClone(receipt), coordination, cloud: w.cloud, save: w.save, sleep: w.sleep, now: w.now }), EpochError);
  assert.equal(w.saved.length, before, "the receipt is not written");
});

test("review 5: a lease frozen at the caller's own epoch still refuses its fenced writes", async () => {
  const w = world();
  const rolled = await lockForRollback({ coordination: w.coordination, config, receipt: released(), save: w.save, cloud: w.cloud }); // fresh, frozen, epoch 0
  const lock = (await w.coordination.readLock()).record;
  assert.equal(lock.epoch, 0);
  await assert.rejects(w.coordination.assertEpoch({ token: rolled.releaseLock.token, epoch: 0 }), /rolling back/);
  await assert.rejects(w.coordination.block({ token: rolled.releaseLock.token, epoch: 0, reason: "x" }), /rolling back/);
});

test("review 5: the rollback intent must name the receipt's own release", async () => {
  const w = world();
  const receipt = { ...(await promoted(w)), previousTraffic: { "l0179r-old": 100 } };
  const r = await lockForRollback({ coordination: w.coordination, config, receipt, save: w.save, cloud: w.cloud });
  const other = { ...structuredClone(r), id: "rmx9", status: "rolled-back" };
  await assert.rejects(resumeRollback({ coordination: w.coordination, receipt: other, save: w.save, liveTraffic: async () => ({ "l0179r-old": 100 }) }), /freeze is for a rollback of rmx2, not rmx9/);
  assert.ok((await w.coordination.readLock()).record.rollback);
});

// Review 6, gap 1: receipts from before coordination (no releaseLock) still roll back, under a fresh frozen lock.
test("review 6: a receipt without releaseLock passes the resume preflight and rolls back under a fresh frozen lock", async () => {
  const w = world();
  const legacy = { ...released(), previousTraffic: { "l0179r-old": 100 } };
  assert.equal(await resumeRollback({ coordination: w.coordination, receipt: legacy, save: w.save, liveTraffic: async () => { throw new Error("not read"); } }), null);
  const rolled = await lockForRollback({ coordination: w.coordination, config, receipt: legacy, save: w.save, cloud: w.cloud });
  const lock = (await w.coordination.readLock()).record;
  assert.deepEqual([lock.rollback?.release, lock.rollback?.epoch, rolled.rollbackEpoch], [legacy.id, 0, 0]);
  await assert.rejects(resumeRollback({ coordination: w.coordination, receipt: { ...released(), status: "rolled-back" }, save: w.save, liveTraffic: async () => ({}) }), /already rolled back and holds no release\/canary lock/);
});

// Review 6, gap 2: the freeze succeeded but the receipt save of rollbackEpoch failed; traffic unchanged: retry rolls back.
test("review 6: a failed pre-traffic receipt save is retried through the normal rollback path", async () => {
  const w = world();
  const receipt = { ...(await promoted(w)), previousTraffic: { "l0179r-old": 100 } };
  const onDisk = structuredClone(receipt);
  await assert.rejects(lockForRollback({ coordination: w.coordination, config, receipt: structuredClone(receipt), save: async () => { throw new Error("disk full"); }, cloud: w.cloud }), /disk full/);
  assert.ok((await w.coordination.readLock()).record.rollback, "frozen");
  assert.equal(onDisk.rollbackEpoch, undefined);
  // Retry: traffic still on the release, so resume steps aside even without rollbackEpoch ...
  assert.equal(await resumeRollback({ coordination: w.coordination, receipt: onDisk, save: w.save, liveTraffic: async () => ({ [receipt.revision]: 100 }) }), null);
  // ... and the normal path reuses the same freeze and saves its epoch.
  const again = await lockForRollback({ coordination: w.coordination, config, receipt: onDisk, save: w.save, cloud: w.cloud });
  assert.equal(again.rollbackEpoch, 1);
  assert.equal(w.saved.at(-1).rollbackEpoch, 1);
  // If traffic had changed with no epoch on the receipt, resume still refuses to finish someone's freeze.
  await assert.rejects(resumeRollback({ coordination: w.coordination, receipt: { ...onDisk, rollbackEpoch: undefined }, save: w.save, liveTraffic: async () => ({ "l0179r-old": 100 }) }), /not this receipt's rollback epoch undefined/);
});

// 6a (2026-12-18): the IAM deny policy refuses every document DELETE. Completion and its unlock retry free the lock
// with a conditional free-record write, and the next release takes it from that record.
test("deny policy: a release-child completion, and a failed unlock's retry, free the lock without any DELETE", async () => {
  const w = world();
  let deletes = 0;
  const spy = extra => (method, path, body) => { if (method === "DELETE") deletes += 1; return extra?.(method, path, body) ?? null; };
  w.inject(spy());
  const done = await complete(w, await promoted(w));
  assert.equal(done.canary.result, "passed");
  assert.ok(done.releaseLock.releasedAt);
  assert.equal(await w.coordination.readLock(), null);
  assert.equal((await w.coordination.readLockDocument()).record.state, "free");
  // The next release reacquires the free record; its completion's unlock fails once, and the retry finishes it.
  const next = await takeReleaseLock({ coordination: w.coordination, config: { ...config, service: "l0180r" }, receipt: { ...released(), id: "rmx3" }, save: w.save });
  w.inject(spy(failFreeWrite({ status: 503, json: null })));
  await assert.rejects(complete(w, next), /releasing the lock failed .*run complete again/);
  w.inject(spy());
  const executes = w.calls.filter(a => a[2] === "execute").length;
  const resumed = await complete(w, w.saved.at(-1));
  assert.equal(resumed.releaseLock.unlockResumed, true);
  assert.equal(w.calls.filter(a => a[2] === "execute").length, executes, "no second canary");
  assert.equal((await w.coordination.readLockDocument()).record.previous.how, "released");
  assert.equal(deletes, 0);
});
