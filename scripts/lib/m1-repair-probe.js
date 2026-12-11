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

// The values the deploy CLI writes on every release (release.js
// deployArgs), which deploy.json can't carry: they aren't the plan's, so
// they are checked against the release itself rather than refused.
export const MANAGED_ENV = Object.freeze(["GC_RELEASE", "GC_IMAGE_DIGEST", "PINNED_SECRETS"]);
const sortedJson = map => JSON.stringify(Object.fromEntries(Object.entries(map ?? {}).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))));

// The managed values, against what the revision is: GC_RELEASE its
// `gc-release` label, GC_IMAGE_DIGEST the digest it runs (from the drive's
// own image repository), PINNED_SECRETS deploy.json's `secrets` for the drive
// exactly (release.js pinnedSecretsValue), and each pinned variable mounted
// from the very reference it pins, with no other secret mounted.
export const managedEnvProblems = ({ env, release, image, imageRepo, secretMounts, secrets }) => {
  const problems = [];
  if (!release) problems.push("the revision has no gc-release label");
  else if (env.GC_RELEASE !== release) problems.push(`GC_RELEASE is ${JSON.stringify(env.GC_RELEASE ?? null)}, not the revision's release ${release}`);
  const [repo, digest] = String(image ?? "").split("@");
  if (repo !== imageRepo) problems.push(`runs image ${image ?? "(none)"}, not from ${imageRepo}`);
  if (!/^sha256:[0-9a-f]{64}$/.test(digest ?? "")) problems.push(`runs ${image ?? "(no image)"}, not by digest`);
  else if (env.GC_IMAGE_DIGEST !== digest) problems.push(`GC_IMAGE_DIGEST is ${JSON.stringify(env.GC_IMAGE_DIGEST ?? null)}, not the digest it runs ${digest}`);
  const expected = sortedJson(secrets);
  if (env.PINNED_SECRETS !== expected) problems.push(`PINNED_SECRETS is ${JSON.stringify(env.PINNED_SECRETS ?? null)}, not deploy.json's ${expected}`);
  for (const [variable, ref] of Object.entries(secrets ?? {})) {
    const actual = secretMounts?.[variable] ?? null;
    if (actual !== ref) problems.push(`mounts ${variable} from ${actual ?? "no secret"}, not the pinned ${ref}`);
  }
  for (const variable of Object.keys(secretMounts ?? {})) if (!(variable in (secrets ?? {}))) problems.push(`mounts ${variable}, which deploy.json doesn't pin`);
  return problems;
};

// What the drive service must be before a run: read from `gcloud run
// services describe` (env, secret mounts, labels, image, service account,
// invokers) and compared with the plan and with deploy.json's drive entry
// (`config`: its image repository and secrets). Returns the problems, empty
// when it may run.
export const driveProblems = ({ described, invokers, productionEnv, config, commandId, sourceCommit, runtimeAccount, operator }) => {
  const problems = [];
  if (!described) return [`${DRIVE_SERVICE} doesn't exist`];
  const env = described.env ?? {};
  const want = driveEnv({ productionEnv, commandId, pauseMs: Number(env.API_COMMAND_FAULT_PAUSE_MS ?? PAUSE_MS) });
  for (const k of DRIVE_DROPPED) if (k in env) problems.push(`${k} is set; the drive must not carry it`);
  for (const [k, v] of Object.entries(want)) if (env[k] !== v) problems.push(`${k} is ${JSON.stringify(env[k] ?? null)}, not ${JSON.stringify(v)}`);
  for (const k of Object.keys(env)) if (!(k in want) && !MANAGED_ENV.includes(k)) problems.push(`${k} is set but isn't in the plan`);
  problems.push(...managedEnvProblems({ env, release: described.release, image: described.image, imageRepo: config?.image, secretMounts: described.secretMounts, secrets: config?.secrets }));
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

// Restore `saved` and read it back, retrying the write up to `attempts`
// times. After a read-back matches, wait `settleMs` and read again: a
// narrowing whose response was lost (the request failed here but committed
// at Policy later) shows up then, and the restore is written again. The one
// way permissions are restored: narrowedFor's cleanup and `recover` both use
// it.
export const restoreExactly = async ({ read, write, saved, attempts = 3, settleMs = 0, sleep = ms => new Promise(resolve => setTimeout(resolve, ms)), log = () => {} }) => {
  for (let i = 0; i < attempts; i++) {
    try {
      await write(saved);
      if (!same(await read(), saved)) continue;
      if (settleMs > 0) await sleep(settleMs);
      const later = await read();
      if (same(later, saved)) return true;
      log(`restore attempt ${i + 1}: read back ${JSON.stringify(later)} after ${settleMs} ms; restoring again`);
    } catch (e) {
      log(`restore attempt ${i + 1} failed: ${e?.message ?? e}`);
    }
  }
  return false;
};

export class Interrupted extends Error {
  constructor(reason) {
    super(`interrupted (${reason ?? "signal"}): the permissions were restored before exiting`);
    this.name = "Interrupted";
  }
}

// Narrow, run `during`, and restore exactly what was read, always, through
// one cleanup path. `persist` records the saved permissions before anything
// changes, so an interrupted run can be restored from its state file
// (`recover`).
//
// `signal` (an AbortSignal) is how an interruption reaches it: the signal
// handler only aborts, and never writes the permissions itself. Once
// aborted, nothing new is started; a permission write already in flight is
// awaited until it settles (it can't be withdrawn from Policy), and only then
// is the restore written, so no narrowing can commit after the restore.
// `during` is raced against the signal, since it only waits on the drive.
export const narrowedFor = async ({ read, write, persist, narrowed = NARROWED, during, signal, attempts = 3, settleMs = 0, sleep, log = () => {} }) => {
  const interrupted = () => (signal?.aborted ? new Interrupted(signal.reason) : null);
  if (interrupted()) throw interrupted();
  const saved = await read();
  await persist({ saved, at: new Date().toISOString(), phase: "narrowing" });
  let outcome;
  let failure = null;
  try {
    if (interrupted()) throw interrupted();
    // Awaited to settlement whatever happens, even when aborted meanwhile.
    await write(narrowed);
    if (interrupted()) throw interrupted();
    const now = await read();
    if (!same(now, narrowed)) throw new Error(`the narrowing reads back as ${JSON.stringify(now)}`);
    if (interrupted()) throw interrupted();
    let onAbort;
    const aborted = new Promise((_resolve, reject) => {
      onAbort = () => reject(interrupted());
      signal?.addEventListener("abort", onAbort, { once: true });
    });
    aborted.catch(() => {});
    try {
      outcome = await Promise.race([during({ narrowVerifiedAt: new Date().toISOString() }), aborted]);
    } finally {
      signal?.removeEventListener("abort", onAbort);
    }
  } catch (e) {
    failure = e;
  }
  // Always, whatever happened above, and only once every write above has
  // settled: restore, then read back.
  const restored = await restoreExactly({ read, write, saved, attempts, settleMs, sleep, log });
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

// A save's dispatch steps at Broker (learnosity.write-items: questions,
// then items), each once for one write.
export const SAVE_STEPS = Object.freeze(["questions", "items"]);
const exactlyOnce = (dispatches, steps = SAVE_STEPS) => {
  const got = dispatches ?? {};
  return Object.keys(got).length === steps.length && steps.every(s => got[s] === 1);
};
const sameAudit = (a, b) => (a?.claims ?? 0) === (b?.claims ?? 0) && (a?.replays ?? 0) <= (b?.replays ?? 0) && sortedJson(a?.dispatches) === sortedJson(b?.dispatches);

// The repair: admitted on the original (admittedRepairs, written by its
// admission because the original's key is a save attempt's), completed, and
// one write: the ledger's entry completed by it, one claim at Broker under
// the repair's operation with each of the save's steps dispatched exactly
// once and no other step, none under the original's; and the same key again
// answers the same repair and adds nothing at Broker: `audit` is read after
// the repair settles and before the retry, `retry.audit` after the retry,
// and they must hold the same claims and dispatches.
export const repairProblems = ({ original, repairId, repairState, ledger, audit, originalOpid, repairOpid, retry, steps = SAVE_STEPS }) => {
  const problems = [];
  if (!same(original?.admittedRepairs, [repairId])) problems.push(`the original's admittedRepairs is ${JSON.stringify(original?.admittedRepairs ?? null)}, not [${repairId}]`);
  if (repairState?.status !== "completed") problems.push(`the repair is ${repairState?.status}, not completed`);
  if ((ledger ?? []).length !== 1 || ledger[0].status !== "completed" || ledger[0].repairId !== repairId) problems.push(`ledger ${JSON.stringify(ledger)}`);
  const mine = audit?.get(repairOpid);
  if (!mine || mine.claims !== 1) problems.push(`Broker shows ${mine?.claims ?? 0} claims for the repair's write, not 1`);
  if (!exactlyOnce(mine?.dispatches, steps)) problems.push(`Broker shows dispatches ${JSON.stringify(mine?.dispatches ?? {})} for the repair's write, not ${JSON.stringify(Object.fromEntries(steps.map(s => [s, 1])))}`);
  const theirs = audit?.get(originalOpid);
  if (theirs && (theirs.claims || Object.keys(theirs.dispatches).length)) problems.push("Broker shows a claim or dispatch under the original's operation");
  if (!retry) problems.push("the repair's key wasn't sent again");
  else {
    if (retry.commandId !== repairId) problems.push(`the repair's key again answered ${retry.commandId}, not ${repairId}`);
    for (const [opid, label] of [[repairOpid, "the repair's"], [originalOpid, "the original's"]]) {
      const before = audit?.get(opid);
      const after = retry.audit?.get(opid);
      if (!after) problems.push(`no audit read after the retry for ${label} operation`);
      else if (!sameAudit(before, after)) problems.push(`the retry added to ${label} operation at Broker: ${JSON.stringify(before ?? null)} then ${JSON.stringify(after)}`);
    }
  }
  return problems;
};

// The reader's effective permissions on Policy's database, by request: each
// mutation is one whose IAM permission Firestore checks by the mutation
// requested (an update with exists=false needs datastore.entities.create,
// with exists=true .update; a delete .delete), sent with a precondition
// that can't hold, so even a reader that held the permission writes nothing
// (the create aims at a document that exists, the update and delete at one
// that doesn't). Each must be refused 403. A Broker read must be refused
// 403, and a Policy read answered.
export const readerMutations = ({ database, existing, absent }) => [
  { permission: "datastore.entities.create", body: { writes: [{ update: { name: `${database}/documents/${existing}`, fields: { m1ProbeCheck: { nullValue: "NULL_VALUE" } } }, updateMask: { fieldPaths: ["m1ProbeCheck"] }, currentDocument: { exists: false } }] } },
  { permission: "datastore.entities.update", body: { writes: [{ update: { name: `${database}/documents/${absent}`, fields: { m1ProbeCheck: { nullValue: "NULL_VALUE" } } }, updateMask: { fieldPaths: ["m1ProbeCheck"] }, currentDocument: { exists: true } }] } },
  { permission: "datastore.entities.delete", body: { writes: [{ delete: `${database}/documents/${absent}`, currentDocument: { exists: true } }] } },
];
export const readerProblems = ({ policyGet, brokerGet, existing, mutations }) => [
  ...(policyGet === 404 ? [] : [`policy GET of an absent command answered ${policyGet}, not 404`]),
  ...(brokerGet === 403 ? [] : [`broker GET answered ${brokerGet}, not 403`]),
  ...(existing ? [] : ["no existing Policy command to aim the create check at"]),
  ...(mutations ?? []).filter(m => m.status !== 403).map(m => `${m.permission}: answered ${m.status}, not 403 (it holds the permission, or the check is void)`),
  ...((mutations ?? []).length === 3 ? [] : [`${(mutations ?? []).length} of 3 mutation checks ran`]),
];

// The original's program: one save of a disposable item, tagged by the key,
// and the options for the canary env that parses it. The lexicon comes from
// the drive itself (the code it will compile), invoked as the operator: the
// drive is private, so `apiHeaders` carries the operator's invoker token.
export const ORIGINAL_ITEM = "item [questions [mcq []] {}]";
export const originalTag = key => `m1probe-${key.slice(5, 17)}`;
export const originalSource = key => `set-var "lrn-id" "${originalTag(key)}" save-to-itembank items [${ORIGINAL_ITEM}] {}..`;
export const probeEnvOptions = ({ authUrl, project, region, driveUrl, invokerHeaders }) => ({
  uid: CANARY_UID,
  project,
  region,
  authUrl,
  apiUrl: async () => {
    const url = await driveUrl();
    if (!url) throw new Error(`${DRIVE_SERVICE} has no URL: it must exist before the program is parsed`);
    return url;
  },
  apiHeaders: invokerHeaders,
});
// The parse refuses an ERROR tree rather than posting it.
export const originalTask = async ({ parse, key }) => {
  const code = await parse(originalSource(key));
  const root = code?.[code?.root];
  if (!root || root.tag === "ERROR") throw new Error(`the original's program didn't parse: ${JSON.stringify(code).slice(0, 300)}`);
  return { lang: "0176", code };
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
