// The canary's part in release completion (#634; docs/i4-language-release-plan.md).
//
// A canary run is one of:
//   - scheduled or manual: it takes the shared release/canary lock as canary:<execution>. If someone else holds it, the
//     run is SKIPPED: it runs no checks, exits 0, and prints "canary SKIPPED (...)". SKIPPED is neither a pass nor a
//     failure; monitoring counts it apart, and it never resets the no-pass alert.
//   - a release's child: CANARY_RELEASE_HOLDER and CANARY_CHILD_RESERVATION are set by `gc-deploy complete`. It adopts that
//     release's one child reservation (exactly once) and runs under the release's lease.
// Before anything narrows its owner permissions, the run's baseline is persisted (canary-runs/<execution>) and marked open
// on the lock. The run closes it only when restoration is verified: both restore checks that ran passed, and the
// permissions read at the end equal the baseline. An unverified run leaves the lock unreleasable until recovered.
// Coordination failures are failures (exit 1), never SKIPPED.
import { canaryHolder, LockHeldError, permissionsHash } from "../../packages/deploy/src/release-lock.js";
import { RESULT_PREFIX } from "../../packages/deploy/src/completion.js";
import { BASELINE_CHECK, END_EQUALS_START, RESTORE_CHECKS } from "./canary.js";

export { RESULT_PREFIX, permissionsHash };

// True when the run narrowed nothing, or narrowed and verifiably put the baseline back.
export const restorationVerified = out => {
  const byName = new Map((out.results ?? []).map(r => [r.name, r.ok]));
  if (!byName.has(BASELINE_CHECK) || byName.get(BASELINE_CHECK) !== true) return !RESTORE_CHECKS.some(n => byName.has(n));
  return byName.get(END_EQUALS_START) === true &&
    RESTORE_CHECKS.every(n => !byName.has(n) || byName.get(n) === true) &&
    JSON.stringify(out.permissionsStart) === JSON.stringify(out.permissionsEnd);
};

// -> { verdict: "passed" | "FAILED" | "SKIPPED", result } ; `print` writes the result line and the verdict line.
export async function coordinatedRun({ coordination, execution, connectionId, env = {}, run, runId, print = console.log }) {
  if (!execution) throw new Error("A coordinated canary run needs its Cloud Run execution name (CLOUD_RUN_EXECUTION).");
  if (!connectionId) throw new Error("A coordinated canary run needs its connection.");
  const parent = env.CANARY_RELEASE_HOLDER || null;
  const reservation = env.CANARY_CHILD_RESERVATION || null;
  const emit = result => {
    print(`${RESULT_PREFIX}${JSON.stringify(result)}`);
    const failed = (result.checks ?? []).filter(c => !c.ok).length;
    print(result.verdict === "SKIPPED"
      ? `canary SKIPPED (${result.reason})`
      : result.verdict === "passed" ? `canary passed (${result.checks.length} checks)` : `canary FAILED (${failed || 1} of ${result.checks.length || 1} checks)`);
    return { verdict: result.verdict, result };
  };
  const base = { execution, connectionId, runId, mode: parent ? "child" : "scheduled", parent, reservation };
  if (Boolean(parent) !== Boolean(reservation)) throw new Error("CANARY_RELEASE_HOLDER and CANARY_CHILD_RESERVATION go together.");

  let token;
  if (parent) {
    token = await coordination.adoptChild({ holder: parent, reservation, execution });
  } else {
    try {
      ({ token } = await coordination.acquire({ holder: canaryHolder(execution), kind: "canary" }));
    } catch (e) {
      if (!(e instanceof LockHeldError)) throw e;
      return emit({ ...base, verdict: "SKIPPED", reason: `lock held by ${e.record.holder}${e.record.state === "blocked" ? " (blocked)" : ""}`, checks: [] });
    }
  }

  let opened = false;
  const onBaseline = async baseline => {
    await coordination.openRun({ token, execution, connectionId, baseline, parent });
    opened = true;
  };
  const beforeNarrow = () => coordination.assertNarrowAllowed({ token, execution });
  let out;
  try {
    out = await run({ onBaseline, beforeNarrow });
  } catch (e) {
    out = { ok: false, results: [{ name: "canary", ok: false, detail: String(e?.message ?? e) }], permissionsStart: null, permissionsEnd: null };
  }
  const restored = opened ? restorationVerified(out) : true;
  const restoreChecks = Object.fromEntries((out.results ?? []).filter(r => RESTORE_CHECKS.includes(r.name) || r.name === END_EQUALS_START).map(r => [r.name, r.ok]));
  if (opened && restored) await coordination.closeRun({ execution, connectionId, restoredBy: execution, verified: true, restoreChecks });
  const verdict = out.ok && restored ? "passed" : "FAILED";
  const checks = (out.results ?? []).map(r => ({ name: r.name, ok: r.ok }));
  const result = {
    ...base,
    verdict,
    checks,
    narrowed: opened,
    restorationVerified: opened ? restored : null,
    permissionsStart: opened ? permissionsHash(out.permissionsStart) : null,
    permissionsEnd: opened && out.permissionsEnd !== undefined ? permissionsHash(out.permissionsEnd) : null,
  };
  if (parent) {
    await coordination.finishChild({ reservation, execution, outcome: verdict === "passed" ? "passed" : "failed", summary: `${checks.filter(c => !c.ok).length} of ${checks.length} checks failed; restoration ${restored ? "verified" : "NOT verified"}` });
  } else if (restored) {
    await coordination.release({ token });
  } else {
    await coordination.block({ token, reason: `canary ${execution} did not verify its owner permissions restored; recover it (scripts/canary.js --recover ${execution})` });
  }
  return emit(result);
}

// Recovery of a run that narrowed and never verified restoration. Only once its execution has stopped (a live run could
// narrow again), and only on the connection the run narrowed: put the persisted baseline back, read it back equal, and
// close the run. An interrupted earlier recovery (run closed, open run not cleared) is finished. The lock itself (stale or
// blocked) is then cleared by an operator with a reason.
export async function recoverRun({ coordination, execution, connectionId, recoveredBy, executionStopped, setPermissions, readPermissions }) {
  const run = await coordination.readRun(execution);
  if (!run) throw new Error(`No canary run record ${execution}.`);
  if (run.record.connectionId !== connectionId) throw new Error(`Run ${execution} narrowed connection ${run.record.connectionId}, not ${connectionId}; recover it with that connection.`);
  if (!(await executionStopped(execution))) throw new Error(`Execution ${execution} has not stopped; recovery waits for it.`);
  if (run.record.state === "restored-verified") {
    await coordination.closeRun({ execution, connectionId, restoredBy: run.record.restoredBy, verified: true });
    return { alreadyRestored: true };
  }
  const lock = await coordination.readLock();
  if (lock?.record.openRun !== execution) throw new Error(`The lock does not name ${execution} as its open run.`);
  const baseline = JSON.parse(run.record.baseline);
  await setPermissions(baseline);
  const now = await readPermissions();
  if (JSON.stringify(now) !== JSON.stringify(baseline)) throw new Error(`Owner permissions ${JSON.stringify(now)} after recovery, expected ${JSON.stringify(baseline)}; not closed.`);
  await coordination.closeRun({ execution, connectionId, restoredBy: recoveredBy, verified: true, restoreChecks: { recovery: true } });
  return { alreadyRestored: false, baseline: permissionsHash(baseline) };
}
