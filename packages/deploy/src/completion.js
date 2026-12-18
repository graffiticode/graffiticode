// Release completion (#634; docs/i4-language-release-plan.md, "Canary as part of release completion").
//
// With deploy.json `releaseCompletion` set (environment-wide: { project, region, job }), a release is complete only when
// its release-triggered canary has passed and restoration of the canary's temporary permission changes is verified:
//   1. promote (or rollback) takes the shared release/canary lock as release:<service>:<release id> and keeps it; the
//      lock's acquisition token is kept on the receipt (releaseLock);
//   2. `complete` reserves the release's one child canary, executes the canary job as that child, waits for it, reads
//      that execution's `canary-result` line, checks it against the coordination records, writes `canary` to the
//      receipt, and releases the lock;
//   3. any failure records the problems on the receipt and blocks the lock: nothing releases until an operator clears
//      it with a reason (gc-deploy lock clear).
// Without `releaseCompletion` nothing here runs and releases behave as before. `cloud` here is gcloud for
// releaseCompletion's project and region (the canary job's), not the service's.
import { EpochError, createCoordination, releaseHolder, permissionsHash, acquisitionDigest, activeExecutions, LockHeldError } from "./release-lock.js";
import { REQUIRED_CHECKS, RESTORE_CHECKS, END_EQUALS_START } from "./canary-checks.js";
import { requireValue } from "./config.js";

export const RESULT_PREFIX = "canary-result ";
/** @param {string} _line */
const quiet = _line => {};
const NAME = /^[a-z][a-z0-9-]{0,62}$/;

export const completionConfigProblems = rc => {
  if (rc === undefined) return [];
  if (!rc || typeof rc !== "object" || Array.isArray(rc)) return ["releaseCompletion must be { project, region, job }"];
  const problems = [];
  for (const key of ["project", "region", "job"]) if (typeof rc[key] !== "string" || !NAME.test(rc[key])) problems.push(`releaseCompletion.${key} must be a name`);
  const extra = Object.keys(rc).filter(k => !["project", "region", "job"].includes(k));
  if (extra.length) problems.push(`releaseCompletion has unknown key(s): ${extra.join(", ")}`);
  return problems;
};

export const coordinationFor = (config, firestore) => createCoordination({ project: config.releaseCompletion.project, firestore });

// promote: before traffic changes. Refuses if anyone holds the lock (held, stale or blocked).
export async function takeReleaseLock({ coordination, config, receipt, save, log = quiet, frozen = /** @type {false | { release: string, restoreTraffic: object }} */ (false) }) {
  const holder = releaseHolder(config.service, receipt.id);
  const { token, record } = await coordination.acquire({ holder, kind: "release", note: `${frozen ? "rollback" : "promote"} ${receipt.revision ?? receipt.id}`, frozen });
  receipt.releaseLock = { holder, token, acquiredAt: record.acquiredAt };
  await save(receipt);
  log(`Took the release/canary lock as ${holder}.`);
  return receipt;
}

// Which of the executions that may still run under a lock record have finished (Cloud Run: completionTime set).
export async function stoppedExecutions(record, { cloud }) {
  const stopped = [];
  for (const name of activeExecutions(record)) {
    const described = await cloud(["run", "jobs", "executions", "describe", name]);
    if (described?.status?.completionTime) stopped.push(name);
  }
  return stopped;
}

// A receipt's canary evidence belongs to the traffic it was checked against: a rollback moves it to canaryHistory.
const retireCanaryEvidence = receipt => {
  if (receipt.canary) receipt.canaryHistory = [...(receipt.canaryHistory ?? []), { ...receipt.canary, retiredBy: "rollback" }];
  delete receipt.canary;
  return receipt;
};

// rollback: under the release's own lock in any state (held, stale or blocked: a failed completion must never prevent
// rolling that release back). It first freezes the lease in one conditional write (freezeForRollback): from then on no
// child canary can be reserved, adopted, opened or narrowed, and an unadopted reservation is revoked. Only then are the
// executions the frozen record names checked; an adopted, unfinished child must have stopped. An open (unrestored) run is
// left for recovery. Otherwise the lock is taken afresh; someone else's lock refuses. Either way the receipt's old canary
// evidence is retired. After the traffic change succeeds, finishRollback lifts the freeze.
export async function lockForRollback({ coordination, config, receipt, save, cloud, log = quiet }) {
  const current = await coordination.readLock();
  if (current && receipt.releaseLock && current.record.token === receipt.releaseLock.token) {
    // The durable intent (this release, the traffic it restores, the freeze's epoch) is in the lock before any traffic
    // changes, so a rollback whose receipt save fails can be recovered (resumeRollback).
    const frozen = await coordination.freezeForRollback({ token: receipt.releaseLock.token, intent: rollbackIntent(receipt) });
    requireValue(frozen.rollback.release === receipt.id, `The lease is frozen for a rollback of ${frozen.rollback.release}, not ${receipt.id}`);
    if (frozen.child?.state === "revoked") log("Revoked this release's unadopted child canary reservation.");
    const live = activeExecutions(frozen);
    const stopped = live.length ? await stoppedExecutions(frozen, { cloud }) : [];
    const running = live.filter(e => !stopped.includes(e));
    requireValue(running.length === 0, `Child canary ${running.join(", ")} is still running under this release's lock; rollback waits for it to stop (the lock stays frozen: nothing new starts).`);
    log(`Rolling back under this release's own lock (${frozen.state}${frozen.openRun ? `; run ${frozen.openRun} still needs recovery` : ""}).`);
    retireCanaryEvidence(receipt);
    receipt.rollbackEpoch = frozen.epoch;
    await save(receipt);
    return receipt;
  }
  if (current) throw new LockHeldError(current.record);
  retireCanaryEvidence(receipt);
  receipt.rollbackEpoch = 0;
  // Taken frozen in the same create, with the intent: no completion can reserve a child or release it before the
  // traffic change.
  return takeReleaseLock({ coordination, config, receipt, save, log, frozen: rollbackIntent(receipt) });
}

const rollbackIntent = receipt => ({ release: receipt.id, restoreTraffic: receipt.previousTraffic });

// After rollback's traffic change: lift exactly this rollback's freeze (its epoch), so the release can be completed.
export async function finishRollback({ coordination, receipt }) {
  if (receipt.releaseLock?.token) await coordination.endRollback({ token: receipt.releaseLock.token, epoch: receipt.rollbackEpoch });
}

// A rollback interrupted after its traffic change: the unfreeze failed, or the rolled-back receipt was never saved.
// Its own lease must still be frozen for this release at the receipt's rollback epoch, with the intent recorded before
// the traffic change; the live traffic must be exactly that intent's restored traffic. Then the receipt is marked
// rolled back (if it was not) and the freeze lifted. Never changes traffic. -> the receipt, or null when there is
// nothing to resume (the rollback has not changed traffic yet: run it normally). `liveTraffic` reads the service.
/** @param {{ coordination: any, receipt: any, liveTraffic: () => Promise<Record<string, number>>, save?: (receipt: any) => Promise<void>, now?: () => number, log?: (line: string) => void }} args */
export async function resumeRollback({ coordination, receipt, liveTraffic, save, now = () => Date.now(), log = quiet }) {
  const token = receipt.releaseLock?.token;
  // A receipt from before coordination (no lock of its own) has no rollback to resume: a released one rolls back
  // normally (under a fresh, frozen lock); a rolled-back one has nothing left to do here.
  if (!token) {
    requireValue(receipt.status !== "rolled-back", `Release ${receipt.id} is already rolled back and holds no release/canary lock; nothing to resume`);
    return null;
  }
  const current = await coordination.readLock();
  const mine = current?.record.token === token;
  if (receipt.status !== "rolled-back" && !(mine && current.record.rollback)) return null;
  requireValue(mine, "The release/canary lock is not this rollback's acquisition; nothing to unfreeze");
  const record = current.record;
  if (!record.rollback) {
    requireValue(record.rolledBack?.epoch === receipt.rollbackEpoch, `The lease's last rollback is epoch ${record.rolledBack?.epoch}, not this receipt's ${receipt.rollbackEpoch}`);
    log("The rollback freeze was already lifted.");
    return receipt;
  }
  requireValue(record.rollback.release === receipt.id, `The freeze is for a rollback of ${record.rollback.release}, not ${receipt.id}`);
  const target = record.rollback.restoreTraffic;
  const live = await liveTraffic();
  const restored = JSON.stringify(sortKeys(live)) === JSON.stringify(sortKeys(target));
  // Traffic not changed yet (e.g. the receipt save before the traffic change failed, so it may lack rollbackEpoch):
  // the rollback runs normally; lockForRollback returns this same freeze and saves its epoch.
  if (receipt.status !== "rolled-back" && !restored) return null;
  requireValue(Number.isInteger(receipt.rollbackEpoch) && record.epoch === receipt.rollbackEpoch && record.rollback.epoch === receipt.rollbackEpoch,
    `The lease is frozen at epoch ${record.epoch}, not this receipt's rollback epoch ${receipt.rollbackEpoch}; an older rollback does not finish it`);
  requireValue(restored, `Live traffic ${JSON.stringify(live)} is not the restored traffic ${JSON.stringify(target)}; not lifting the freeze`);
  if (receipt.status !== "rolled-back") {
    Object.assign(receipt, { status: "rolled-back", rolledBackAt: new Date(now()).toISOString(), rolledBackRecovered: "receipt save after the traffic change did not finish; traffic verified against the lock's rollback intent" });
    await save(receipt);
    log(`Live traffic is the rollback's restored traffic; recorded ${receipt.id} as rolled back.`);
  }
  await coordination.endRollback({ token, epoch: receipt.rollbackEpoch });
  log(`Lifted the rollback freeze (epoch ${receipt.rollbackEpoch}) on ${receipt.releaseLock.holder}.`);
  return receipt;
}
const sortKeys = o => Object.fromEntries(Object.entries(o ?? {}).sort(([a], [b]) => a.localeCompare(b)));

// The problems with a completed child canary, from its result line, its execution and the coordination records.
export function completionProblems({ result, execution, executionSucceeded, holder, reservation, lockToken, lock, run }) {
  const p = [];
  if (!executionSucceeded) p.push(`execution ${execution} did not succeed`);
  if (!result) return [...p, `no canary-result line for ${execution}`];
  if (result.execution !== execution) p.push(`result names execution ${result.execution}, not ${execution}`);
  if (result.mode !== "child" || result.parent !== holder || result.reservation !== reservation) p.push("result is not this release's child canary");
  if (result.verdict !== "passed") p.push(`verdict ${result.verdict}`);
  const failed = (result.checks ?? []).filter(c => !c.ok).map(c => c.name);
  if (!result.checks?.length) p.push("no checks reported");
  if (failed.length) p.push(`failed checks: ${failed.join(", ")}`);
  const passedChecks = new Set((result.checks ?? []).filter(c => c.ok).map(c => c.name));
  const missing = REQUIRED_CHECKS.filter(n => !passedChecks.has(n));
  if (missing.length) p.push(`required checks missing or failed: ${missing.join(", ")}`);
  if (!result.connectionId) p.push("result names no connection");
  if (result.narrowed !== true) p.push("the run did not exercise the permission narrowing");
  if (result.restorationVerified !== true) p.push("restoration not verified by the run");
  if (!result.permissionsStart || result.permissionsStart !== result.permissionsEnd) p.push(`owner permissions at end (${result.permissionsEnd}) differ from start (${result.permissionsStart})`);
  const child = lock?.record.child;
  if (lock?.record.holder !== holder) p.push("the lock is no longer held by this release");
  if (child?.reservation !== reservation || child?.execution !== execution) p.push("the lock's child reservation does not name this execution");
  if (child?.state !== "passed") p.push(`the lock records the child as ${child?.state ?? "missing"}`);
  if (lock?.record.openRun) p.push(`canary run ${lock.record.openRun} is still open`);
  if (!run) p.push(`no coordination run record for ${execution}`);
  else {
    if (run.record.state !== "restored-verified") p.push(`run record state ${run.record.state}`);
    if (run.record.parent !== holder) p.push("run record names another parent");
    if (!run.record.connectionId || run.record.connectionId !== result.connectionId) p.push(`run record narrowed connection ${run.record.connectionId ?? "(none)"}, result names ${result.connectionId ?? "(none)"}`);
    if (!lockToken || run.record.acquisition !== acquisitionDigest(lockToken)) p.push("run record was not made under this release's acquisition");
    const durable = run.record.restoreChecks ?? {};
    const unrecorded = [...RESTORE_CHECKS, END_EQUALS_START].filter(n => durable[n] !== true);
    if (unrecorded.length) p.push(`run record lacks passed restoration checks: ${unrecorded.join(", ")}`);
    let baseline = null;
    try { baseline = permissionsHash(JSON.parse(run.record.baseline)); } catch { p.push("run record baseline unreadable"); }
    if (baseline && baseline !== result.permissionsStart) p.push("persisted baseline differs from the reported start");
  }
  return p;
}

const succeeded = described => (described?.status?.conditions ?? []).some(c => c.type === "Completed" && c.status === "True");
const finished = described => Boolean(described?.status?.completionTime);

/** @param {{ config: any, receipt: any, coordination: any, cloud?: (args: string[]) => Promise<any>, save?: (receipt: any) => Promise<void>, log?: (line: string) => void, sleep?: (ms: number) => Promise<void>, now?: () => number, pollMs?: number, timeoutMs?: number, logWaitMs?: number, adoptWaitMs?: number }} args */
export async function completeRelease({ config, receipt, coordination, cloud, save, log = quiet, sleep, now = () => Date.now(), pollMs = 15_000, timeoutMs = 25 * 60_000, logWaitMs = 3 * 60_000, adoptWaitMs = 5 * 60_000 }) {
  const rc = requireValue(config.releaseCompletion, "deploy.json has no releaseCompletion; nothing to complete");
  requireValue(["released", "rolled-back"].includes(receipt.status), `Release ${receipt.id} is ${receipt.status}; only a released or rolled-back release is completed`);
  let current = await coordination.readLock();
  // A passed canary whose unlock did not finish (the free-record write failed after "passed" was saved): finish the unlock,
  // never start another canary. The lock must still be this acquisition's, recording that execution as its passed child
  // with no open run; if it is already free (or another lease's), the unlock is recorded as found done and nothing
  // touches that other lease.
  if (receipt.canary?.result === "passed") {
    if (receipt.releaseLock?.releasedAt) throw new Error(`Release ${receipt.id} is already complete (canary ${receipt.canary.execution})`);
    if (current && current.record.token === receipt.releaseLock?.token) {
      const child = current.record.child;
      requireValue(!current.record.rollback, `Release ${receipt.id} is rolling back; its earlier canary does not unlock the lease`);
      const epoch = current.record.epoch ?? 0;
      requireValue(receipt.canary.epoch === epoch,
        `The passed canary ${receipt.canary.execution} is from lease epoch ${receipt.canary.epoch ?? "(none)"}, not the current epoch ${epoch}; a rollback came between, so it does not unlock`);
      requireValue(child?.execution === receipt.canary.execution && child.epoch === epoch && child.state === "passed" && !current.record.openRun,
        `The lock does not record ${receipt.canary.execution} as this release's passed child with no open run; not unlocking`);
      await coordination.release({ token: receipt.releaseLock.token, epoch });
      receipt.releaseLock = { ...receipt.releaseLock, releasedAt: now(), unlockResumed: true };
    } else {
      receipt.releaseLock = { ...receipt.releaseLock, releasedAt: now(), unlockFound: current ? `lock now held by ${current.record.holder}` : "lock already free" };
    }
    await save(receipt);
    log(`Release ${receipt.id} complete: canary ${receipt.canary.execution} passed earlier; unlock finished now.`);
    return receipt;
  }
  // A rolled-back release whose own lock was cleared (after a failed completion) takes the lock afresh to complete.
  if (receipt.status === "rolled-back" && !current && receipt.releaseLock?.token) {
    await takeReleaseLock({ coordination, config, receipt, save, log });
    current = await coordination.readLock();
  }
  const lockRef = requireValue(receipt.releaseLock, `Release ${receipt.id} holds no release/canary lock (released before releaseCompletion?)`);
  requireValue(current?.record.token === lockRef.token, `The release/canary lock is not held by ${lockRef.holder} under this release's acquisition`);
  requireValue(current.record.state === "held", `The release/canary lock is ${current.record.state} (${current.record.reason ?? ""}); clear it with a reason before completing again`);
  requireValue(!current.record.rollback, `Release ${receipt.id} is rolling back; complete it after the rollback has finished`);
  // Every write below is fenced to this lease epoch: if a rollback comes between, this completion's writes (the
  // receipt included) stop, and it never blocks, unlocks or records against the later epoch.
  const leaseEpoch = current.record.epoch ?? 0;
  const fence = () => coordination.assertEpoch({ token: lockRef.token, epoch: leaseEpoch });
  requireValue(!current.record.child, `This release already started child canary ${current.record.child?.execution ?? "(not adopted)"}; a second one is never started. Inspect it, then block or clear the lock.`);

  const fail = async problems => {
    try {
      await coordination.block({ token: lockRef.token, epoch: leaseEpoch, reason: `release completion failed: ${problems.slice(0, 3).join("; ")}` });
    } catch (e) {
      if (e instanceof EpochError) throw new Error(`Release completion superseded (${e.message}); not blocking the lock or changing the receipt. Problems seen: ${problems.join("; ")}`);
      receipt.canary = { ...(receipt.canary ?? {}), result: "FAILED", problems, at: new Date(now()).toISOString() };
      await save(receipt);
      throw new Error(`Release completion failed, and blocking the lock failed too (${e.message}): ${problems.join("; ")}`);
    }
    receipt.canary = { ...(receipt.canary ?? {}), result: "FAILED", problems, at: new Date(now()).toISOString() };
    await save(receipt);
    throw new Error(`Release completion failed (lock blocked): ${problems.join("; ")}`);
  };

  const reservation = await coordination.reserveChild({ token: lockRef.token, epoch: leaseEpoch });
  // The execution is identified by the lock: the child records its CLOUD_RUN_EXECUTION when it adopts the reservation.
  // gcloud's --async output is used only as a cross-check when it names an execution; the two must agree.
  let started;
  try {
    started = await cloud(["run", "jobs", "execute", rc.job, "--async", `--update-env-vars=CANARY_RELEASE_HOLDER=${lockRef.holder},CANARY_CHILD_RESERVATION=${reservation}`]);
  } catch (e) {
    return fail([`starting the canary job failed: ${e.message}`]);
  }
  const reported = typeof started?.metadata?.name === "string" ? started.metadata.name : null;
  let execution = null;
  let epoch = null;
  const adoptDeadline = now() + adoptWaitMs;
  for (;;) {
    const child = (await coordination.readLock())?.record.child;
    if (child?.reservation === reservation && child.execution) { execution = child.execution; epoch = child.epoch ?? 0; break; }
    if (now() > adoptDeadline) return fail([`no execution adopted the child reservation within ${Math.round(adoptWaitMs / 60000)} min${reported ? ` (gcloud reported ${reported})` : ""}`]);
    await sleep(pollMs);
  }
  if (reported && reported !== execution) return fail([`gcloud reported execution ${reported}, but ${execution} adopted the child reservation`]);
  receipt.canary = { execution, reservation, epoch, startedAt: new Date(now()).toISOString() };
  await fence();
  await save(receipt);
  log(`Canary execution ${execution} started as ${lockRef.holder}'s child.`);

  let described;
  const deadline = now() + timeoutMs;
  for (;;) {
    described = await cloud(["run", "jobs", "executions", "describe", execution]);
    if (finished(described)) break;
    if (now() > deadline) return fail([`execution ${execution} did not finish in ${Math.round(timeoutMs / 60000)} min`]);
    await sleep(pollMs);
  }

  // Its one result line, from Cloud Logging (allowing for ingestion delay).
  const filter = [
    "resource.type=\"cloud_run_job\"",
    `resource.labels.job_name="${rc.job}"`,
    `labels."run.googleapis.com/execution_name"="${execution}"`,
    `logName="projects/${rc.project}/logs/run.googleapis.com%2Fstdout"`,
    `textPayload:"${RESULT_PREFIX.trim()}"`,
  ].join(" AND ");
  let lines = [];
  const logDeadline = now() + logWaitMs;
  for (;;) {
    const entries = await cloud(["logging", "read", filter, "--limit=10", "--freshness=1d"]);
    lines = (entries ?? []).map(e => String(e.textPayload ?? "")).filter(t => t.startsWith(RESULT_PREFIX));
    if (lines.length || now() > logDeadline) break;
    await sleep(pollMs);
  }
  if (lines.length > 1) return fail([`${lines.length} canary-result lines for ${execution}`]);
  let result = null;
  try { result = lines.length ? JSON.parse(lines[0].slice(RESULT_PREFIX.length)) : null; } catch { return fail(["unreadable canary-result line"]); }

  const problems = completionProblems({
    result,
    execution,
    executionSucceeded: succeeded(described),
    holder: lockRef.holder,
    reservation,
    lockToken: lockRef.token,
    lock: await coordination.readLock(),
    run: await coordination.readRun(execution),
  });
  if (problems.length) return fail(problems);

  receipt.canary = {
    execution,
    reservation,
    epoch,
    runId: result.runId,
    result: "passed",
    checks: result.checks.length,
    permissionsStart: result.permissionsStart,
    permissionsEnd: result.permissionsEnd,
    restoration: "verified",
    startedAt: receipt.canary.startedAt,
    completedAt: new Date(now()).toISOString(),
  };
  await fence();
  await save(receipt);
  try {
    await coordination.release({ token: lockRef.token, epoch });
  } catch (e) {
    throw new Error(`Canary ${execution} passed and is recorded on the receipt, but releasing the lock failed (${e.message}); run complete again to finish the unlock.`);
  }
  receipt.releaseLock = { ...lockRef, releasedAt: now() };
  await save(receipt);
  log(`Release ${receipt.id} complete: canary ${execution} passed (${result.checks.length} checks), restoration verified; lock released.`);
  return receipt;
}
