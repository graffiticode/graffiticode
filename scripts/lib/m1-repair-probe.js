// M1's production repair probe (docs/m1-repair-probe-plan.md): the rules,
// kept apart from scripts/m1-repair-probe.js so they are tested without a
// cloud. Nothing here calls a service: every function takes what was read.

import { createHash, randomBytes } from "node:crypto";

export const CANARY_UID = "995cc0bc98105563168b7fbee7b1e59a4256331c";
export const CANARY_CONNECTION = "conn-686c62bc-b447-4dd8-bba8-60fd2b7a3cfd";
export const DRIVE_SERVICE = "api-m1-probe";
export const PRODUCTION_API = "api";
// The deploy CLI's smoke checks invoke a private service as this account.
export const SMOKE_ACCOUNT = "deploy-smoke@graffiticode.iam.gserviceaccount.com";
// The pause, and how much of it must remain once the narrowing is verified.
export const PAUSE_MS = 90_000;
export const MARGIN_MS = 20_000;
// What the probe narrows the canary connection's own use to: everything but
// the save. `init` (sign-questions-preview) is a read; B6's narrowing used it.
export const NARROWED = Object.freeze([{ lang: "0176", fn: "init" }]);
export const SAVE_FN = "save-to-itembank";
const SAVE_KEY_RE = /^save:[a-f0-9]{64}$/;

// A fresh key in the console's form (`save:<64 hex>`, as saveWriteKey makes
// from sha256(itemId|taskId|connectionId)): attempt 1 of a save, so Policy
// records the repair's admission on it (SAVE_ATTEMPT_KEY_RE).
export const freshSaveKey = (bytes = randomBytes(32)) => `save:${createHash("sha256").update(bytes).digest("hex")}`;
export const isSaveKey = key => SAVE_KEY_RE.test(key ?? "");
// Policy's command id for (uid, key), as allocate derives it.
export const commandIdFor = (uid, key) => `c:${createHash("sha256").update(JSON.stringify([uid, key])).digest("hex")}`;
export const repairKeyFor = key => `m1-probe-repair:${key.slice("save:".length, "save:".length + 16)}`;

// The drive api's literal settings: production's api settings with these
// changed. Everything not listed is copied from deploy.json's api entry,
// except the keys in DRIVE_DROPPED, which the drive must not carry.
export const DRIVE_DROPPED = Object.freeze([
  // No sweeper: production's api sweeps; unset, the drive mounts no sweep route.
  "SWEEP_AUDIENCE", "SWEEP_CALLERS",
  // D-4 and M1 activation stay off.
  "NONBLOCKING_COMMANDS", "WAKE_QUEUE", "WAKE_URL", "WAKE_INVOKER", "WAKE_AUDIENCE", "SAVE_HEADS",
  // The principal-wide faults: the probe uses only its target.
  "API_COMMAND_FAULTS",
]);
export const driveEnv = ({ productionEnv, commandId, pauseMs = PAUSE_MS, uid = CANARY_UID }) => {
  const env = Object.fromEntries(Object.entries(productionEnv).filter(([k]) => !DRIVE_DROPPED.includes(k) && k !== "API_COMMAND_FAULT_PRINCIPALS"));
  return {
    ...env,
    API_COMMAND_FAULT_TARGETS: JSON.stringify({ [commandId]: "pause-after-session" }),
    API_COMMAND_FAULT_PRINCIPALS: uid,
    API_COMMAND_FAULT_PAUSE_MS: String(pauseMs),
  };
};

// What the drive service must be before a run: read from `gcloud run
// services describe` (env, service account, ingress, invokers) and compared
// with the plan. Returns the problems, empty when it may run.
export const driveProblems = ({ described, invokers, productionEnv, commandId, sourceCommit, runtimeAccount, operator }) => {
  const problems = [];
  if (!described) return [`${DRIVE_SERVICE} doesn't exist`];
  const env = described.env ?? {};
  const want = driveEnv({ productionEnv, commandId, pauseMs: Number(env.API_COMMAND_FAULT_PAUSE_MS ?? PAUSE_MS) });
  for (const k of DRIVE_DROPPED) if (k in env) problems.push(`${k} is set; the drive must not carry it`);
  for (const [k, v] of Object.entries(want)) if (env[k] !== v) problems.push(`${k} is ${JSON.stringify(env[k] ?? null)}, not ${JSON.stringify(v)}`);
  for (const k of Object.keys(env)) if (!(k in want)) problems.push(`${k} is set but isn't in the plan`);
  const pause = Number(env.API_COMMAND_FAULT_PAUSE_MS);
  if (!(pause >= MARGIN_MS * 3 && pause <= 240_000)) problems.push(`API_COMMAND_FAULT_PAUSE_MS ${env.API_COMMAND_FAULT_PAUSE_MS} isn't in [${MARGIN_MS * 3}, 240000]`);
  if (described.serviceAccount !== runtimeAccount) problems.push(`runs as ${described.serviceAccount}, not ${runtimeAccount}`);
  if (described.sourceCommit !== sourceCommit) problems.push(`built from ${described.sourceCommit ?? "an unknown commit"}, not ${sourceCommit}`);
  if (described.allowUnauthenticated) problems.push("allows unauthenticated invocation");
  const named = [`user:${operator}`, `serviceAccount:${SMOKE_ACCOUNT}`];
  const others = (invokers ?? []).filter(m => !named.includes(m));
  if (others.length) problems.push(`invokers beyond the operator and the smoke account: ${others.join(", ")}`);
  if (!(invokers ?? []).includes(`user:${operator}`)) problems.push(`the operator ${operator} isn't a named invoker`);
  // The pause, then the save, inside one request.
  if (!(described.timeoutSeconds >= 300)) problems.push(`request timeout ${described.timeoutSeconds}s is under 300s`);
  if (described.maxInstances !== 1) problems.push(`max instances ${described.maxInstances}, not 1`);
  return problems;
};

// The pause, as the drive's log lines time it, and the narrowing within it.
// The narrowing must be verified with MARGIN_MS of the pause left, or the run
// is void (restored at once, and nothing is claimed of it).
export const pauseProblems = ({ pausedAt, narrowVerifiedAt, pauseMs, marginMs = MARGIN_MS }) => {
  if (!pausedAt) return ["the drive never logged its pause"];
  if (!narrowVerifiedAt) return ["the narrowing was never verified"];
  const left = Date.parse(pausedAt) + pauseMs - Date.parse(narrowVerifiedAt);
  return left >= marginMs ? [] : [`the narrowing was verified with ${left} ms of the pause left, under ${marginMs}`];
};

const same = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

// Narrow, run `during`, and restore exactly what was read, always: `finally`
// restores and then reads back, retrying the write up to `attempts` times.
// `persist` records the saved permissions before anything changes, so an
// interrupted run can be restored from its state file (`recover`).
export const narrowedFor = async ({ read, write, persist, narrowed = NARROWED, during, attempts = 3, log = () => {} }) => {
  const saved = await read();
  await persist({ saved, at: new Date().toISOString(), phase: "narrowing" });
  let outcome;
  let failure = null;
  try {
    await write(narrowed);
    const now = await read();
    if (!same(now, narrowed)) throw new Error(`the narrowing reads back as ${JSON.stringify(now)}`);
    outcome = await during({ narrowVerifiedAt: new Date().toISOString() });
  } catch (e) {
    failure = e;
  }
  // Always, whatever happened above: restore, then read back.
  let restored = false;
  for (let i = 0; i < attempts && !restored; i++) {
    try {
      await write(saved);
      restored = same(await read(), saved);
    } catch (e) {
      log(`restore attempt ${i + 1} failed: ${e?.message ?? e}`);
    }
  }
  await persist({ saved, at: new Date().toISOString(), phase: restored ? "restored" : "restore-failed" });
  if (!restored) {
    const e = new Error(`the canary connection's permissions were NOT restored to ${JSON.stringify(saved)}: run \`node scripts/m1-repair-probe.js recover\``);
    e.cause = failure;
    throw e;
  }
  if (failure) throw failure;
  return { saved, outcome };
};

// The original, once settled: one occurrence, final and failed, refused at
// its mint by the narrowing, and nothing written: no claim and no dispatch
// at Broker for its operation, and no ledger entry yet.
export const originalProblems = ({ state, outcomes, refusals, ledger, audit, opid }) => {
  const problems = [];
  if (state?.status !== "failed") problems.push(`status ${state?.status}, not failed`);
  const failed = (outcomes ?? []).filter(o => o.outcome === "failed");
  if ((outcomes ?? []).length !== 1 || failed.length !== 1) problems.push(`outcomes ${JSON.stringify((outcomes ?? []).map(o => o.outcome))}, not one failed`);
  if (!(refusals ?? []).some(r => r.reason === "not-granted")) problems.push(`no not-granted refusal (${JSON.stringify((refusals ?? []).map(r => r.reason))})`);
  if ((ledger ?? []).length) problems.push(`${ledger.length} ledger entries before any repair`);
  const at = audit?.get(opid);
  if (!at) problems.push(`no audit read for ${opid}`);
  else if (at.claims || Object.keys(at.dispatches).length) problems.push(`Broker shows ${at.claims} claims and dispatches ${JSON.stringify(at.dispatches)} for the failed occurrence`);
  return problems;
};

// The repair: admitted on the original (admittedRepairs, written by its
// admission because the original's key is a save attempt's), completed, and
// one write: the ledger's entry completed by it, one claim and its dispatch
// at Broker under the repair's operation only, none under the original's,
// and the same key again answers the same repair with nothing new.
export const repairProblems = ({ original, repairId, repairState, ledger, audit, originalOpid, repairOpid, retry }) => {
  const problems = [];
  if (!same(original?.admittedRepairs, [repairId])) problems.push(`the original's admittedRepairs is ${JSON.stringify(original?.admittedRepairs ?? null)}, not [${repairId}]`);
  if (repairState?.status !== "completed") problems.push(`the repair is ${repairState?.status}, not completed`);
  if ((ledger ?? []).length !== 1 || ledger[0].status !== "completed" || ledger[0].repairId !== repairId) problems.push(`ledger ${JSON.stringify(ledger)}`);
  const mine = audit?.get(repairOpid);
  if (!mine || mine.claims !== 1) problems.push(`Broker shows ${mine?.claims ?? 0} claims for the repair's write, not 1`);
  else if (!Object.keys(mine.dispatches).length) problems.push("Broker shows no dispatch for the repair's write");
  const theirs = audit?.get(originalOpid);
  if (theirs && (theirs.claims || Object.keys(theirs.dispatches).length)) problems.push("Broker shows a claim or dispatch under the original's operation");
  if (retry && retry.commandId !== repairId) problems.push(`the repair's key again answered ${retry.commandId}, not ${repairId}`);
  if (retry?.audit && retry.audit.claims !== 1) problems.push(`after the retry, ${retry.audit.claims} claims for the repair's write`);
  return problems;
};

// What an interrupted run left, from its state file: whether the
// permissions must be restored, and the drive service retired.
export const recoveryPlan = state => {
  const steps = [];
  if (state?.permissions && state.permissions.phase !== "restored") steps.push({ act: "restore-permissions", to: state.permissions.saved });
  if (state?.drive?.created && !state.drive.deleted) steps.push({ act: "delete-service", service: DRIVE_SERVICE });
  for (const g of state?.grants ?? []) if (!g.removed) steps.push({ act: "remove-grant", grant: g });
  return steps;
};

// The scheduled canary (Cloud Scheduler `canary`, `23 */6 * * *` UTC) uses the
// same connection: a narrowing must not overlap it. The probe starts only
// when no canary run begins within `marginMin` minutes either side of it,
// and runs at most `runMin` minutes.
export const canaryWindowProblems = (now = new Date(), { marginMin = 15, runMin = 15 } = {}) => {
  const t = now.getTime();
  for (let h = -6; h <= 12; h += 6) {
    const base = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), Math.floor(now.getUTCHours() / 6) * 6 + h, 23));
    const start = base.getTime() - (marginMin + runMin) * 60_000;
    const end = base.getTime() + marginMin * 60_000;
    if (t >= start && t <= end) return [`the scheduled canary runs at ${base.toISOString()}; start outside ${new Date(start).toISOString()}..${new Date(end).toISOString()}`];
  }
  return [];
};
