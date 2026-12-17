import test from "node:test";
import assert from "node:assert/strict";
import { fakeFirestore } from "./fake-firestore.js";
import { createCoordination, releaseHolder, canaryHolder, permissionsHash, LockHeldError } from "../src/release-lock.js";
import { takeReleaseLock, lockForRollback, completeRelease, completionProblems, completionConfigProblems, RESULT_PREFIX } from "../src/completion.js";

const config = { service: "l0179r", releaseCompletion: { project: "graffiticode", region: "us-central1", job: "canary" } };
const BASE = [{ lang: "0176", fn: "save-to-itembank" }];

// A canary job that, when executed, behaves as a coordinated child run would: adopt, open, close, finish, print.
function world({ canary = "pass", logs = true, startFails = false, adoptAs = null, duplicate = false } = {}) {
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
      await coordination.adoptChild({ holder: env.CANARY_RELEASE_HOLDER, reservation: env.CANARY_CHILD_RESERVATION, execution });
      const lock = await coordination.readLock();
      await coordination.openRun({ token: lock.record.token, execution, baseline: BASE, parent: env.CANARY_RELEASE_HOLDER });
      const restored = canary !== "unrestored";
      if (restored) await coordination.closeRun({ execution, restoredBy: execution, verified: true });
      const passed = canary === "pass";
      await coordination.finishChild({ reservation: env.CANARY_CHILD_RESERVATION, execution, outcome: passed ? "passed" : "failed" });
      const result = {
        execution,
        runId: "r1",
        mode: "child",
        parent: env.CANARY_RELEASE_HOLDER,
        reservation: env.CANARY_CHILD_RESERVATION,
        verdict: passed ? "passed" : "FAILED",
        checks: [{ name: "a", ok: true }, { name: "b", ok: passed }],
        narrowed: true,
        restorationVerified: restored,
        permissionsStart: permissionsHash(BASE),
        permissionsEnd: permissionsHash(restored ? BASE : []),
      };
      executions.set(name, { result, polls: 0, ok: canary !== "crash" });
      return { metadata: { name } };
    }
    if (args[0] === "run" && args[2] === "executions") {
      const e = executions.get(args[4]);
      e.polls += 1;
      return e.polls < 2 ? { status: {} } : { status: { completionTime: "z", conditions: [{ type: "Completed", status: e.ok ? "True" : "False" }] } };
    }
    if (args[0] === "logging") {
      const name = args[2].match(/execution_name"="([^"]+)"/)[1];
      const e = executions.get(name);
      const entry = { textPayload: `${RESULT_PREFIX}${JSON.stringify(e.result)}` };
      return logs && e ? (duplicate ? [entry, entry] : [entry]) : [];
    }
    throw new Error(`unexpected gcloud ${args.join(" ")}`);
  };
  const saved = [];
  const save = async r => { saved.push(structuredClone(r)); };
  const sleep = async ms => { t += ms; };
  return { ...fs, coordination, cloud, calls, save, saved, sleep, now };
}
const released = () => ({ id: "rmx2", status: "released", revision: "l0179r-rmx2" });
const complete = (w, receipt) => completeRelease({ config, receipt, coordination: w.coordination, cloud: w.cloud, save: w.save, sleep: w.sleep, now: w.now, logWaitMs: 60_000 });

test("promote takes the lock and keeps its token on the receipt; a second promote is refused", async () => {
  const w = world();
  const receipt = await takeReleaseLock({ coordination: w.coordination, config, receipt: released(), save: w.save });
  assert.equal(receipt.releaseLock.holder, releaseHolder("l0179r", "rmx2"));
  assert.match(receipt.releaseLock.token, /^[0-9a-f]{32}$/);
  await assert.rejects(takeReleaseLock({ coordination: w.coordination, config: { ...config, service: "l0180r" }, receipt: { id: "rmx3" }, save: w.save }), LockHeldError);
  await assert.rejects(w.coordination.acquire({ holder: canaryHolder("e"), kind: "canary" }), LockHeldError, "a scheduled canary is refused (it SKIPs)");
});

test("complete: runs exactly one child canary, verifies it, records it on the receipt, and releases the lock", async () => {
  const w = world();
  const receipt = await takeReleaseLock({ coordination: w.coordination, config, receipt: released(), save: w.save });
  const done = await complete(w, receipt);
  assert.equal(done.canary.result, "passed");
  assert.equal(done.canary.execution, "canary-x1");
  assert.equal(done.canary.restoration, "verified");
  assert.equal(done.canary.permissionsStart, permissionsHash(BASE));
  assert.equal(await w.coordination.readLock(), null);
  assert.equal(w.calls.filter(a => a[2] === "execute").length, 1);
  const exec = w.calls.find(a => a[2] === "execute");
  assert.ok(exec.includes("--async"));
  // The next release can now take the lock; completing the same release again is refused.
  await assert.rejects(complete(w, done), /already complete/);
  await takeReleaseLock({ coordination: w.coordination, config: { ...config, service: "l0180r" }, receipt: { id: "rmx3" }, save: w.save });
});

for (const [name, opts, pattern] of [
  ["a FAILED canary", { canary: "fail" }, /verdict FAILED/],
  ["an unrestored canary", { canary: "unrestored" }, /restoration not verified/],
  ["a crashed execution", { canary: "crash" }, /did not succeed/],
  ["a missing result line", { logs: false }, /no canary-result line/],
  ["a job that cannot start", { startFails: true }, /starting the canary job failed/],
  ["a result from another execution", { adoptAs: "canary-other" }, /result names execution canary-other/],
  ["two result lines for one execution", { duplicate: true }, /2 canary-result lines/],
]) {
  test(`complete: ${name} fails, is recorded on the receipt, and blocks the lock`, async () => {
    const w = world(opts);
    const receipt = await takeReleaseLock({ coordination: w.coordination, config, receipt: released(), save: w.save });
    await assert.rejects(complete(w, receipt), pattern);
    assert.equal(w.saved.at(-1).canary.result, "FAILED");
    assert.ok(w.saved.at(-1).canary.problems.length > 0);
    const lock = (await w.coordination.readLock()).record;
    assert.equal(lock.state, "blocked");
    await assert.rejects(takeReleaseLock({ coordination: w.coordination, config: { ...config, service: "l0180r" }, receipt: { id: "rmx3" }, save: w.save }), /blocked/);
    await assert.rejects(complete(w, receipt), /blocked|already complete/);
  });
}

test("complete: never starts a second child for the same lease", async () => {
  const w = world();
  const receipt = await takeReleaseLock({ coordination: w.coordination, config, receipt: released(), save: w.save });
  await w.coordination.reserveChild({ token: receipt.releaseLock.token });
  await assert.rejects(complete(w, receipt), /already started child canary/);
  assert.equal(w.calls.filter(a => a[2] === "execute").length, 0);
});

test("complete: refused for a receipt whose lock token is not the current acquisition", async () => {
  const w = world();
  const receipt = await takeReleaseLock({ coordination: w.coordination, config, receipt: released(), save: w.save });
  const stale = { ...receipt, releaseLock: { ...receipt.releaseLock, token: "f".repeat(32) } };
  await assert.rejects(complete(w, stale), /not held by .* under this release's acquisition/);
  await assert.rejects(complete(w, { ...receipt, status: "staged" }), /only a released or rolled-back/);
  await assert.rejects(completeRelease({ config: { service: "x" }, receipt, coordination: w.coordination }), /no releaseCompletion/);
});

test("rollback proceeds under the release's own lock even when blocked, and refuses someone else's", async () => {
  const w = world({ canary: "fail" });
  const receipt = await takeReleaseLock({ coordination: w.coordination, config, receipt: released(), save: w.save });
  await assert.rejects(complete(w, receipt));
  await lockForRollback({ coordination: w.coordination, config, receipt, save: w.save });
  await assert.rejects(lockForRollback({ coordination: w.coordination, config: { ...config, service: "l0180r" }, receipt: { id: "rmx9" }, save: w.save }), /blocked/);
  const w2 = world();
  const fresh = await lockForRollback({ coordination: w2.coordination, config, receipt: released(), save: w2.save });
  assert.ok(fresh.releaseLock.token);
});

test("completionProblems: the persisted baseline must match the reported start", () => {
  const holder = releaseHolder("l0179r", "rmx2");
  const result = { execution: "e1", mode: "child", parent: holder, reservation: "res", verdict: "passed", checks: [{ name: "a", ok: true }], narrowed: true, restorationVerified: true, permissionsStart: permissionsHash(BASE), permissionsEnd: permissionsHash(BASE) };
  const lock = { record: { holder, child: { reservation: "res", execution: "e1", state: "passed" } } };
  const run = { record: { state: "restored-verified", parent: holder, baseline: JSON.stringify(BASE) } };
  const args = { result, execution: "e1", executionSucceeded: true, holder, reservation: "res", lock, run };
  assert.deepEqual(completionProblems(args), []);
  assert.match(completionProblems({ ...args, run: { record: { ...run.record, baseline: "[]" } } }).join(), /persisted baseline differs/);
  assert.match(completionProblems({ ...args, result: { ...result, narrowed: false } }).join(), /did not exercise/);
  assert.match(completionProblems({ ...args, lock: { record: { ...lock.record, openRun: "e1" } } }).join(), /still open/);
  assert.match(completionProblems({ ...args, run: null }).join(), /no coordination run record/);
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
