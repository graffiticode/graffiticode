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

const defaultSleep = ms => new Promise(resolve => setTimeout(resolve, ms));

// A permission write as the helper sends it, with its own trace id so its
// end can be found in Policy's request log. `write(list, { trace })` answers
// Policy's HTTP status, or throws when no answer came.
//   200: committed (Policy writes, then answers);
//   4xx: refused, nothing written (Policy refuses before it writes; the
//        front end's 4xx never reached it);
//   anything else, or no answer: AMBIGUOUS. It may have committed, or may
//        still commit: Policy's write has no precondition (manage.ts reads
//        the connection and puts it back whole), so nothing orders it after
//        a later restore. It stays open until Policy's request log shows its
//        request ended (`settled`).
//
// Write-ahead: the write is entered in `pending` and `persist`ed (its trace
// and intent) BEFORE it is sent, so a crash at any point after leaves it in
// the state file as open. It leaves `pending` only on definite evidence: a
// 200 or a 4xx answer (persisted again then). With no answer, or an
// ambiguous one, it stays, for restoreAndConfirm to settle from Policy's
// request log. A write recorded but never sent stays open too: nothing can
// show it ended, so it is never assumed away.
export const newTrace = (bytes = randomBytes(16)) => bytes.toString("hex");
export const sendWrite = async ({ write, list, newTraceId = newTrace, pending, persist = async () => {} }) => {
  const entry = { trace: newTraceId(), sentAt: new Date().toISOString(), permissions: list, why: "sent; no answer yet" };
  pending.push(entry);
  await persist();
  let status;
  try {
    status = (await write(list, { trace: entry.trace }))?.status ?? null;
  } catch (e) {
    entry.why = `no answer: ${e?.message ?? e}`;
    await persist();
    throw e;
  }
  if (status === 200 || (status >= 400 && status < 500)) {
    pending.splice(pending.indexOf(entry), 1);
    await persist();
    if (status === 200) return { trace: entry.trace, status };
    throw new Error(`the permission write was refused: ${status}`);
  }
  entry.why = `answered ${status}`;
  await persist();
  throw new Error(`the permission write's outcome is unknown: ${status}`);
};

// Whether an ambiguous write's request has ended, from Policy's request log
// entries for its trace (Cloud Run's httpRequest records, which carry the
// trace the helper sent). Ended means the handler answered: any status the
// container itself returns, after which nothing of that request runs. A 502,
// 503 or 504, or no entry, isn't proof: the front end answers those, and the
// handler may still be running (a timed-out request isn't stopped), so the
// write could yet land.
export const UNPROVEN_STATUSES = Object.freeze([502, 503, 504]);
export const requestEnded = entries => (entries ?? []).some(e => {
  const status = Number(e?.httpRequest?.status);
  return Number.isInteger(status) && status > 0 && !UNPROVEN_STATUSES.includes(status);
});

// Restore `saved` and confirm it. Restored: written and read back. Confirmed:
// restored, and no write that could narrow it is still open, so nothing can
// land after it. `pending` are the ambiguous writes; `settle(pending)` answers
// those still open (by requestEnded). While any is open, every `pollMs` the
// permissions are read again and restored if a late write landed, for at
// most `watchMs`. Once none is open, a final read must match (restoring once
// more if a write landed just before it ended). Ends with
// { restored, confirmed, open }: open lists what kept it unconfirmed. The one
// way permissions are restored: narrowedFor's cleanup and `recover` use it.
export const restoreAndConfirm = async ({ read, write, saved, pending = [], settle = async open => open, attempts = 3, pollMs = 10_000, watchMs = 15 * 60_000, sleep = defaultSleep, now = Date.now, log = () => {} }) => {
  const put = async () => {
    const res = await write(saved, { trace: newTrace() });
    // A restore that is lost and lands late writes `saved` again: harmless.
    if (res?.status !== 200) throw new Error(`restore answered ${res?.status}`);
  };
  // `force`: write even when it already reads as saved (the first restore is
  // always written); later ones write only when a late write changed it.
  const restoreOnce = async (force = false) => {
    for (let i = 0; i < attempts; i++) {
      try {
        if (!(force && i === 0) && same(await read(), saved)) return true;
        await put();
        if (same(await read(), saved)) return true;
      } catch (e) {
        log(`restore attempt ${i + 1} failed: ${e?.message ?? e}`);
      }
    }
    return false;
  };
  if (!(await restoreOnce(true))) return { restored: false, confirmed: false, open: pending };
  let open = [...pending];
  const start = now();
  while (open.length) {
    if (now() - start >= watchMs) {
      log(`${open.length} ambiguous write(s) still open after ${watchMs} ms: restoration is NOT confirmed`);
      return { restored: same(await read().catch(() => undefined), saved), confirmed: false, open };
    }
    await sleep(pollMs);
    try {
      open = await settle(open);
    } catch (e) {
      log(`couldn't read whether the ambiguous writes ended: ${e?.message ?? e}`);
    }
    const current = await read().catch(() => undefined);
    if (!same(current, saved)) {
      log(`read ${JSON.stringify(current)} while ${open.length} write(s) open: a late write landed; restoring again`);
      if (!(await restoreOnce())) return { restored: false, confirmed: false, open };
    }
  }
  // Nothing can land any more: what is read now stays.
  const restored = await restoreOnce();
  return { restored, confirmed: restored, open: [] };
};

export class Interrupted extends Error {
  constructor(reason) {
    super(`interrupted (${reason ?? "signal"}): the permissions were restored before exiting`);
    this.name = "Interrupted";
  }
}

// Narrow, run `during`, and restore exactly what was read, always, through
// one cleanup path. `persist` records the saved permissions before anything
// changes, and each narrowing write before it is sent (sendWrite), so an
// interrupted or crashed run can
// be restored and confirmed from its state file (`recover`).
//
// `signal` (an AbortSignal) is how an interruption reaches it: the signal
// handler only aborts, and never writes the permissions itself. Once
// aborted, nothing new is started; a permission write already in flight is
// awaited until it settles, and only then is the restore written. A write
// that settled without an answer is ambiguous: restoration then stays
// unconfirmed (phase `restore-unconfirmed`, never `restored`) until Policy's
// request log shows that request ended (restoreAndConfirm).
// `during` is raced against the signal, since it only waits on the drive.
export const narrowedFor = async ({ read, write, persist, narrowed = NARROWED, during, signal, settle, attempts = 3, pollMs, watchMs, sleep, now, log = () => {}, newTraceId = newTrace }) => {
  const interrupted = () => (signal?.aborted ? new Interrupted(signal.reason) : null);
  if (interrupted()) throw interrupted();
  const saved = await read();
  const ambiguous = [];
  const record = phase => persist({ saved, at: new Date().toISOString(), phase, ambiguous: [...ambiguous] });
  await record("narrowing");
  let outcome;
  let failure = null;
  try {
    if (interrupted()) throw interrupted();
    // Awaited to settlement whatever happens, even when aborted meanwhile.
    await sendWrite({ write, list: narrowed, newTraceId, pending: ambiguous, persist: () => record("narrowing") });
    if (interrupted()) throw interrupted();
    const now2 = await read();
    if (!same(now2, narrowed)) throw new Error(`the narrowing reads back as ${JSON.stringify(now2)}`);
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
  // settled: restore, read back, and confirm.
  const result = await restoreAndConfirm({ read, write, saved, pending: ambiguous, settle, attempts, pollMs, watchMs, sleep, now, log });
  const phase = result.confirmed ? "restored" : result.restored ? "restore-unconfirmed" : "restore-failed";
  ambiguous.splice(0, ambiguous.length, ...result.open);
  await record(phase);
  if (!result.confirmed) {
    const e = new Error(result.restored
      ? `the canary connection's permissions read back as restored, but ${result.open.length} ambiguous write(s) could still land: restoration is NOT confirmed; run \`node scripts/m1-repair-probe.js recover\``
      : `the canary connection's permissions were NOT restored to ${JSON.stringify(saved)}: run \`node scripts/m1-repair-probe.js recover\``);
    e.cause = failure;
    throw e;
  }
  if (failure) throw failure;
  return { saved, outcome };
};

// The original, once settled: one occurrence, final and failed, refused at
// its mint by the narrowing, and nothing written: no claim and no dispatch
// at Broker for its operation, and no ledger entry yet.
//
// A mint's refusal is recorded by Policy's settleRefusal as the occurrence's
// OUTCOME (recordRefusal: { outcome: "failed", source: "policy-refusal",
// final: true, reason }), never in `refusals`, which holds only refusals at
// bind (bindOccurrence). So the refusal is read from the outcome, and
// `refusals` must be empty: a bind refusal would mean the save never reached
// its mint, which isn't this probe.
export const originalProblems = ({ state, outcomes, refusals, ledger, audit, opid, generation = 1 }) => {
  const problems = [];
  if (state?.status !== "failed") problems.push(`status ${state?.status}, not failed`);
  const all = outcomes ?? [];
  if (all.length !== 1) problems.push(`${all.length} outcomes, not one`);
  const [o] = all;
  if (o) {
    if (o.outcome !== "failed") problems.push(`the outcome is ${o.outcome}, not failed`);
    if (o.source !== "policy-refusal") problems.push(`the outcome's source is ${o.source}, not policy-refusal (a refusal at its mint)`);
    if (o.reason !== "not-granted") problems.push(`the outcome's reason is ${o.reason}, not not-granted`);
    if (o.final !== true) problems.push("the outcome isn't final");
    if (o.receipt !== null && o.receipt !== undefined) problems.push(`the outcome has a receipt (${o.receipt}): Broker decided it, not the refusal`);
    if (o.generation !== generation) problems.push(`the outcome is from generation ${o.generation}, not ${generation} (a takeover is void for the probe)`);
  }
  if ((refusals ?? []).length) problems.push(`refused at bind (${JSON.stringify(refusals.map(r => r.reason))}): the save never reached its mint`);
  if ((ledger ?? []).length) problems.push(`${ledger.length} ledger entries before any repair`);
  const at = audit?.get(opid);
  if (!at) problems.push(`no audit read for ${opid}`);
  else if (at.claims || at.replays || Object.keys(at.dispatches).length) problems.push(`Broker shows ${at.claims} claims, ${at.replays} replays and dispatches ${JSON.stringify(at.dispatches)} for the failed occurrence`);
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

// The reader's effective permissions, evaluated without sending a request
// to Firestore that could change anything: from the IAM policies of the
// project and its ancestors (`gcloud projects get-ancestors-iam-policy`) and
// the permissions of each role that could reach the reader (`gcloud iam roles
// describe`). `policies`: [{ id, type, policy: { bindings } }].
// `rolePermissions`: { role: [permission] } for every role read.
//
// A binding reaches the reader if it names it, or allUsers or
// allAuthenticatedUsers; a group or principal set might, and isn't
// resolvable here, so a write-capable role bound to one fails the check
// rather than being assumed away. `domain:` members are Google accounts of a
// domain, never a service account.
export const READER_ROLE = "roles/datastore.viewer";
const READ_VERBS = ["get", "list", "getMetadata", "listEffectiveTags", "listTagBindings", "search"];
const mightReach = (member, reader) => member === `serviceAccount:${reader}` || member === "allUsers" || member === "allAuthenticatedUsers" || member.startsWith("group:") || member.startsWith("principalSet:");
export const readerBindings = (policies, reader) => (policies ?? []).flatMap(p => (p.policy?.bindings ?? [])
  .filter(b => (b.members ?? []).some(m => mightReach(m, reader)))
  .map(b => ({ on: `${p.type}/${p.id}`, role: b.role, condition: b.condition?.expression ?? null, members: b.members.filter(m => mightReach(m, reader)) })));
export const readerIamProblems = ({ policies, rolePermissions, reader, project, database = "policy" }) => {
  const problems = [];
  const bindings = readerBindings(policies, reader);
  const own = bindings.filter(b => b.members.includes(`serviceAccount:${reader}`));
  const scope = `resource.name == "projects/${project}/databases/${database}"`;
  if (own.length !== 1) problems.push(`the reader is named in ${own.length} bindings, not 1: ${JSON.stringify(own.map(b => `${b.on} ${b.role}`))}`);
  for (const b of own) {
    if (b.role !== READER_ROLE) problems.push(`the reader holds ${b.role} on ${b.on}, not only ${READER_ROLE}`);
    if (b.on !== `project/${project}`) problems.push(`the reader's binding is on ${b.on}, not project/${project}`);
    if (!b.condition?.includes(scope)) problems.push(`the reader's ${b.role} isn't conditioned on ${scope}`);
    else if (/\|\|/.test(b.condition)) problems.push(`the reader's condition has an alternative (||): ${b.condition}`);
    if (!b.condition?.includes("request.time <")) problems.push(`the reader's ${b.role} has no expiry (request.time <)`);
  }
  for (const b of bindings) {
    const perms = rolePermissions?.[b.role];
    if (!Array.isArray(perms)) {
      problems.push(`${b.role}'s permissions weren't read`);
      continue;
    }
    const writes = perms.filter(x => !READ_VERBS.includes(x.split(".").at(-1)));
    for (const w of ["datastore.entities.create", "datastore.entities.update", "datastore.entities.delete"]) {
      if (perms.includes(w)) problems.push(`${b.role} on ${b.on} (members ${b.members.join(", ")}) grants ${w}`);
    }
    if (writes.length) problems.push(`${b.role} on ${b.on} (members ${b.members.join(", ")}) grants more than reads: ${writes.slice(0, 5).join(", ")}${writes.length > 5 ? ", ..." : ""}`);
  }
  return problems;
};

// The command that reads a role's permissions, scoped as the role is: a
// predefined role (roles/...) takes no --project or --organization (gcloud
// refuses one), a custom role takes its own project or organization only.
export const roleDescribeArgs = role => {
  const custom = /^(projects|organizations)\/([^/]+)\/roles\/([^/]+)$/.exec(role);
  if (custom) return ["gcloud", "iam", "roles", "describe", custom[3], `--${custom[1] === "projects" ? "project" : "organization"}=${custom[2]}`, "--format=json"];
  if (!/^roles\/[A-Za-z0-9_.]+$/.test(role)) throw new Error(`not a role name: ${role}`);
  return ["gcloud", "iam", "roles", "describe", role, "--format=json"];
};

// The reader's reads, which change nothing: an absent Policy command reads
// as 404 (read, and nothing there), Broker's database is refused 403.
export const readerReadProblems = ({ policyGet, brokerGet }) => [
  ...(policyGet === 404 ? [] : [`policy GET of an absent command answered ${policyGet}, not 404`]),
  ...(brokerGet === 403 ? [] : [`broker GET answered ${brokerGet}, not 403`]),
];

// The reads, in order, and none after a failure: if the absent command
// isn't 404, nothing more is sent. `get(db)` answers an HTTP status.
export const readerReads = async get => {
  const policyGet = await get("policy");
  if (policyGet !== 404) return [`policy GET of an absent command answered ${policyGet}, not 404: stopping`];
  return readerReadProblems({ policyGet, brokerGet: await get("broker") });
};

// Preflight's steps, in order, stopping at the first that fails: nothing
// after a failed prerequisite runs. Each step is { name, check: async () =>
// [problems] }; `report(name, problems)` prints it.
export const runSteps = async (steps, report) => {
  for (const { name, check } of steps) {
    let problems;
    try {
      problems = await check();
    } catch (e) {
      problems = [`couldn't check: ${e?.message ?? e}`];
    }
    report(name, problems);
    if (problems.length) return { ok: false, failed: name };
  }
  return { ok: true, failed: null };
};

// The state file is the recovery record: it is replaced atomically (written
// whole to a temporary file beside it, flushed, then renamed over it), so a
// crash leaves either the last complete record or the new one, never a torn
// file. `fs` is node:fs/promises, or a stand-in in tests.
export const writeStateAtomically = async (file, value, fs, dirname) => {
  const tmp = `${file}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  const text = JSON.stringify(value, null, 2) + "\n";
  JSON.parse(text);
  await fs.mkdir(dirname(file), { recursive: true });
  let handle;
  try {
    handle = await fs.open(tmp, "w", 0o600);
    await handle.writeFile(text);
    await handle.sync();
    await handle.close();
    handle = null;
    await fs.rename(tmp, file);
  } catch (e) {
    await handle?.close().catch(() => {});
    await fs.rm(tmp, { force: true }).catch(() => {});
    throw e;
  }
  // The rename itself, flushed with its directory (best effort: not every
  // platform opens a directory).
  const dir = await fs.open(dirname(file), "r").catch(() => null);
  await dir?.sync().catch(() => {});
  await dir?.close().catch(() => {});
};
// No file: a fresh state. A file that doesn't parse is never taken for an
// empty state: it stops the helper, which names the file.
export const readState = async (file, fs) => {
  let text;
  try {
    text = await fs.readFile(file, "utf8");
  } catch (e) {
    if (e?.code === "ENOENT") return {};
    throw e;
  }
  try {
    return JSON.parse(text);
  } catch (e) {
    throw new Error(`the state file ${file} doesn't parse (${e.message}): it is the recovery record; restore it from its last complete copy before going on`);
  }
};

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

// The Policy the probe needs: #599's merge (3679c47f), which introduced the
// repair admission's recording on the original (admittedRepairs). Not a
// rollback requirement (deploy.json is unchanged: #595, held, is what would
// require D-4-code), only the helper's own read-only check that every
// revision Policy serves contains it. `serving`: [{ revision, percent,
// commit }] for each traffic target with percent > 0; `contains(commit)`
// answers whether that commit has POLICY_COMMIT as an ancestor (git
// merge-base --is-ancestor), or null when it can't tell.
export const POLICY_COMMIT = "3679c47f";
export const policyVersionProblems = ({ serving, contains }) => {
  const live = (serving ?? []).filter(t => t.percent > 0);
  if (!live.length) return ["Policy serves no revision"];
  const problems = [];
  for (const t of live) {
    if (!t.commit) problems.push(`${t.revision} (${t.percent}%) has no commit-sha label`);
    else {
      const has = contains(t.commit);
      if (has === null) problems.push(`can't tell whether ${t.revision}'s commit ${t.commit} contains ${POLICY_COMMIT} (fetch origin)`);
      else if (!has) problems.push(`${t.revision} (${t.percent}%) at ${t.commit} doesn't contain ${POLICY_COMMIT} (#599)`);
    }
  }
  return problems;
};

// What an interrupted run left, from its state file: whether the
// permissions must be restored, and the drive service retired.
export const recoveryPlan = state => {
  const steps = [];
  // Anything but `restored` (narrowing, restore-unconfirmed, restore-failed)
  // is restored and confirmed again, with the ambiguous writes it left open.
  if (state?.permissions && state.permissions.phase !== "restored") steps.push({ act: "restore-permissions", to: state.permissions.saved, open: state.permissions.ambiguous ?? [] });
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
