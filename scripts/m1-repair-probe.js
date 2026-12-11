// M1's production repair probe (docs/m1-repair-probe-plan.md): one real
// failed occurrence, after admission, from the canary connection's own
// permission narrowed while the drive api holds the save between its session
// and its start; the permission restored exactly; then a repair through the
// production api, admitted on the original and writing once.
//
//   node scripts/m1-repair-probe.js plan [--key save:<64 hex>]   offline: the dry run
//   node scripts/m1-repair-probe.js preflight                     read-only checks
//   node scripts/m1-repair-probe.js run                           the probe
//   node scripts/m1-repair-probe.js recover                       an interrupted run
//
// Options: --state <file> (default .gc-deploy/m1-repair-probe/state.json),
// --operator <email>, --source-commit <sha>, --project, --region.
//
// Who acts: the operator, locally, with the canary's API key (Secret Manager
// `canary-api-key`), ID tokens for console-run (the canary's own console
// routes) and api-run (Policy's gateway reads), an access token for the
// read-only reader account (Policy's database, `commands/<original>` only),
// and the operator's own identity token to invoke the private drive service.
// Nothing here creates, changes or deletes a service or a grant: those are
// the owner's steps in the plan.

import * as fsp from "node:fs/promises";
import { randomBytes } from "node:crypto";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createCanaryEnv, loadDeployServices, http, serviceEnv } from "./lib/canary-env.js";
import { auditByOperation } from "./lib/b6-drive-checks.js";
import {
  CANARY_UID, CANARY_CONNECTION, DRIVE_SERVICE, SMOKE_ACCOUNT, PAUSE_MS, MARGIN_MS, NARROWED,
  freshSaveKey, isSaveKey, commandIdFor, repairKeyFor, driveEnv, driveProblems, pauseProblems,
  narrowedFor, restoreAndConfirm, requestEnded, Interrupted, originalProblems, repairProblems, recoveryPlan, canaryWindowProblems,
  readerIamProblems, readerBindings, readerReads, policyVersionProblems, POLICY_COMMIT, runSteps, writeStateAtomically, readState, probeEnvOptions, originalTask,
} from "./lib/m1-repair-probe.js";

const args = process.argv.slice(2);
const flag = (name, fallback) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : fallback;
};
const PHASES = ["plan", "preflight", "run", "recover"];
const phase = args[0];
if (!PHASES.includes(phase)) {
  console.error(`usage: node scripts/m1-repair-probe.js ${PHASES.join("|")} [options]`);
  process.exit(2);
}
const project = flag("--project", "graffiticode");
const region = flag("--region", "us-central1");
const operator = flag("--operator", null);
if (phase !== "plan" && phase !== "recover" && !operator) throw new Error("--operator <email> is required: the one user named as the drive's invoker");
const sourceCommit = flag("--source-commit", null);
const stateFile = flag("--state", new URL("../.gc-deploy/m1-repair-probe/state.json", import.meta.url).pathname);
const RUNTIME = "api-run@graffiticode.iam.gserviceaccount.com";
const GATEWAY = "api-run@graffiticode.iam.gserviceaccount.com";
const CONSOLE = "console-run@graffiticode-app.iam.gserviceaccount.com";
const READER = `m1-probe-reader@${project}.iam.gserviceaccount.com`;

// The recovery record: read strictly (a file that doesn't parse stops the
// helper), replaced atomically.
const state = await readState(stateFile, fsp);
const save = () => writeStateAtomically(stateFile, state, fsp, path.dirname);
const results = [];
const record = (name, problems) => {
  results.push({ name, ok: problems.length === 0, problems });
  console.log(`${problems.length ? "FAILED" : "ok    "} ${name}${problems.length ? `: ${problems.join("; ")}` : ""}`);
};
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const gcloudFree = async ([cmd, ...rest]) => (await promisify(execFile)(cmd, rest, { cwd: new URL("..", import.meta.url).pathname, maxBuffer: 1 << 24 })).stdout;

const deploy = await loadDeployServices();
const productionEnv = deploy.api.env;
const policyUrl = productionEnv.POLICY_URL;

// ------------------------------------------------------------------ plan

if (phase === "plan") {
  const key = flag("--key", state.key ?? freshSaveKey());
  if (!isSaveKey(key)) throw new Error(`--key must be save:<64 hex>, not ${key}`);
  const commandId = commandIdFor(CANARY_UID, key);
  const env = driveEnv({ productionEnv, commandId });
  console.log(JSON.stringify({
    dryRun: true,
    canary: { uid: CANARY_UID, connectionId: CANARY_CONNECTION },
    original: { key, commandId, program: "one save-to-itembank of a disposable item, tag m1probe-<key prefix>" },
    repair: { key: repairKeyFor(key), through: "the production api" },
    drive: {
      service: DRIVE_SERVICE,
      sourceCommit: sourceCommit ?? "(the plan's pin)",
      runtimeAccount: RUNTIME,
      ingress: "all",
      allowUnauthenticated: false,
      invokers: [`user:${operator ?? "<operator>"}`, `serviceAccount:${SMOKE_ACCOUNT}`],
      timeoutSeconds: 300,
      maxInstances: 1,
      env,
    },
    pause: { ms: PAUSE_MS, narrowingVerifiedWithAtLeastMs: MARGIN_MS },
    narrowing: { from: "the connection's ownerPermissions, as read", to: NARROWED, restoredIn: "finally, then read back" },
    reads: { gateway: GATEWAY, console: CONSOLE, policyDatabase: `${READER} (datastore.viewer on database policy only)`, broker: "Cloud Logging security_audit" },
  }, null, 2));
  if (args.includes("--write-state")) {
    Object.assign(state, { key, commandId, repairKey: repairKeyFor(key), plannedAt: new Date().toISOString() });
    await save();
  }
  process.exit(0);
}

// --------------------------------------------------------- identities

if (!state.key) throw new Error("run `plan --write-state` first: the drive's fault target is the key's command");
const { key, commandId, repairKey } = state;
// `drive` is read below (describeDrive); the lexicon is fetched from it, as
// the operator, only when the original's program is parsed.
let drive = null;
const { gcloud, accessToken, idToken, parse } = createCanaryEnv(probeEnvOptions({
  authUrl: deploy.l0176r.env.AUTH_URL, project, region, driveUrl: async () => drive?.url ?? null, invokerHeaders: () => asOperator(),
}));
const tokens = new Map();
const tokenFor = async (account, audience) => {
  const k = `${account} ${audience}`;
  if (!tokens.has(k)) tokens.set(k, await idToken(account, audience));
  return tokens.get(k);
};
const asPolicyCaller = async account => ({
  "X-Serverless-Authorization": `Bearer ${await tokenFor(account, policyUrl)}`,
  "X-Caller-Identity": await tokenFor(account, "urn:graffiticode:policy"),
});
let userToken = null;
let userTokenAt = 0;
const asUser = async () => {
  if (Date.now() - userTokenAt > 2 * 60_000) [userToken, userTokenAt] = [await accessToken(), Date.now()];
  return { Authorization: userToken };
};
let operatorIdToken = null;
const asOperator = async () => {
  operatorIdToken ??= await gcloud(["auth", "print-identity-token"]);
  return { "X-Serverless-Authorization": `Bearer ${operatorIdToken}` };
};

const policyRead = async (id, what) => {
  const res = await http({ method: "GET", url: `${policyUrl}/v1/commands/${encodeURIComponent(id)}/records/${what}`, headers: await asPolicyCaller(GATEWAY) });
  if (res.status !== 200) throw new Error(`policy read ${what} of ${id}: ${res.status} ${JSON.stringify(res.json?.error ?? null)}`);
  return res.json.data;
};
// The one Firestore read: Policy's `commands/<id>`, GET only, as the reader.
let readerToken = null;
const policyCommandDoc = async id => {
  readerToken ??= await gcloud(["auth", "print-access-token", `--impersonate-service-account=${READER}`]);
  const res = await http({ method: "GET", url: `https://firestore.googleapis.com/v1/projects/${project}/databases/policy/documents/commands/${encodeURIComponent(id)}`, headers: { Authorization: `Bearer ${readerToken}` } });
  if (res.status !== 200) throw new Error(`Firestore policy/commands/${id}: ${res.status}`);
  const fields = res.json.fields ?? {};
  return { admittedRepairs: fields.admittedRepairs ? (fields.admittedRepairs.arrayValue.values ?? []).map(v => v.stringValue) : null, idempotencyKey: fields.idempotencyKey?.stringValue ?? null };
};
const consoleCall = async (method, p, body) => http({ method, url: `${policyUrl}${p}`, headers: { ...(await asPolicyCaller(CONSOLE)), ...(await asUser()) }, body });
const readPermissions = async () => {
  const listed = await consoleCall("GET", "/v1/connections");
  const mine = Array.isArray(listed.json?.data) ? listed.json.data.find(c => c.connectionId === CANARY_CONNECTION) : null;
  if (!mine) throw new Error(`GET /v1/connections: ${listed.status}, ${CANARY_CONNECTION} not listed`);
  return mine.ownerPermissions ?? null;
};
// Each write carries its own trace, which Cloud Run records on Policy's
// request log entry, so its end can be found (requestEnded). Answers the
// status; throws when no answer came (the lib counts that ambiguous).
const traceHeaders = trace => ({ "X-Cloud-Trace-Context": `${trace}/1;o=1`, traceparent: `00-${trace}-${randomBytes(8).toString("hex")}-01` });
const writePermissions = async (list, { trace }) => {
  const res = await http({
    method: "PUT",
    url: `${policyUrl}/v1/connections/${encodeURIComponent(CANARY_CONNECTION)}/owner-permissions`,
    headers: { ...(await asPolicyCaller(CONSOLE)), ...(await asUser()), ...traceHeaders(trace) },
    body: { permissions: list },
  });
  if (res.status !== 200) console.log(`  PUT owner-permissions (trace ${trace}): ${res.status} ${JSON.stringify(res.json?.error ?? null)}`);
  return { status: res.status };
};
const policyRequests = async trace => logs([
  "resource.type=\"cloud_run_revision\"", "resource.labels.service_name=\"policy\"", "httpRequest.requestMethod:*",
  `trace="projects/${project}/traces/${trace}"`,
].join(" AND "), 10);
// The ambiguous writes still open: those whose request Policy's log doesn't
// show as ended.
const settleOpen = async open => {
  const still = [];
  for (const w of open) if (!requestEnded(await policyRequests(w.trace))) still.push(w);
  return still;
};
const persistPermissions = async p => {
  state.permissions = p;
  await save();
};
const logs = async (filter, limit = 1000) => {
  const out = await gcloud(["logging", "read", filter, `--limit=${limit}`, "--format=json"]);
  return out ? JSON.parse(out) : [];
};
const brokerAudit = async (opids, from) => auditByOperation(await logs([
  "resource.type=\"cloud_run_revision\"", "resource.labels.service_name=\"broker\"", "jsonPayload.logName=\"security_audit\"",
  `(${opids.map(o => `jsonPayload.opid="${o}"`).join(" OR ")})`, `timestamp>="${from}"`,
].join(" AND ")), opids);

const describeDrive = async () => {
  const out = await gcloud(["run", "services", "describe", DRIVE_SERVICE, `--region=${region}`, "--format=json"]).catch(() => null);
  if (!out) return { described: null, url: null, invokers: [] };
  const s = JSON.parse(out);
  const policy = JSON.parse(await gcloud(["run", "services", "get-iam-policy", DRIVE_SERVICE, `--region=${region}`, "--format=json"]));
  const invokers = (policy.bindings ?? []).filter(b => b.role === "roles/run.invoker").flatMap(b => b.members);
  const tpl = s.spec.template;
  const container = tpl.spec.containers?.[0] ?? {};
  const secretMounts = Object.fromEntries((container.env ?? []).filter(e => e.valueFrom?.secretKeyRef).map(e => [e.name, `${e.valueFrom.secretKeyRef.name}:${e.valueFrom.secretKeyRef.key}`]));
  return {
    url: s.status.url,
    invokers,
    described: {
      env: serviceEnv(s),
      secretMounts,
      image: container.image ?? null,
      release: tpl.metadata?.labels?.["gc-release"] ?? null,
      serviceAccount: tpl.spec.serviceAccountName,
      sourceCommit: tpl.metadata?.labels?.["commit-sha"] ?? null,
      allowUnauthenticated: invokers.includes("allUsers") || invokers.includes("allAuthenticatedUsers"),
      timeoutSeconds: tpl.spec.timeoutSeconds,
      maxInstances: Number(tpl.metadata?.annotations?.["autoscaling.knative.dev/maxScale"] ?? 0),
    },
  };
};

// ----------------------------------------------------------- recover

if (phase === "recover") {
  const steps = recoveryPlan(state);
  console.log(JSON.stringify({ steps }, null, 2));
  for (const s of steps.filter(x => x.act === "restore-permissions")) {
    // The same restore as the run's: confirmed only once every ambiguous
    // write it left is shown ended in Policy's request log.
    const result = await restoreAndConfirm({ read: readPermissions, write: writePermissions, saved: s.to, pending: s.open, settle: settleOpen, log: line => console.log(`  ${line}`) });
    const phase = result.confirmed ? "restored" : result.restored ? "restore-unconfirmed" : "restore-failed";
    await persistPermissions({ ...state.permissions, phase, ambiguous: result.open, at: new Date().toISOString() });
    record("the canary connection's permissions restored and confirmed from the state file", result.confirmed ? [] : [`${phase}; open: ${JSON.stringify(result.open.map(w => w.trace))}`]);
  }
  for (const s of steps.filter(x => x.act !== "restore-permissions")) console.log(`owner step left: ${s.act} ${JSON.stringify(s.service ?? s.grant)} (docs/m1-repair-probe-plan.md, cleanup)`);
  process.exit(results.every(r => r.ok) ? 0 : 1);
}

// --------------------------------------------------------- preflight

drive = await describeDrive();
// In order, stopping at the first failure: nothing after a failed
// prerequisite runs. Every step only reads.
const preflightSteps = () => [
  { name: "--source-commit is given", check: async () => (sourceCommit ? [] : ["--source-commit is required"]) },
  { name: `${DRIVE_SERVICE} is the plan's service`, check: async () => driveProblems({ ...drive, productionEnv, config: deploy[DRIVE_SERVICE], commandId, sourceCommit, runtimeAccount: RUNTIME, operator }) },
  // The drive runs the api's code, so the api's requirements hold for it:
  // live Policy and Broker at the api's milestones (the drive's entry has no
  // `requires` of its own, so Policy's rollback rules don't name it).
  {
    name: "the api's release check passes (its required Policy and Broker milestones are live)",
    check: async () => {
      const check = JSON.parse((await gcloudFree(["node", "packages/deploy/src/cli.js", "release-check", "api", "--env", "production", "--json"])).trim().split("\n").at(-1));
      return check.ok ? [] : [JSON.stringify({ belowBaseline: check.belowBaseline, requires: check.requires })];
    },
  },
  // The api's release check still requires only D-3-code of Policy while
  // #595 is held: the version the probe tests is checked here directly.
  {
    name: `every revision Policy serves contains ${POLICY_COMMIT} (#599: the repair admission's recording)`,
    check: async () => {
      const policy = JSON.parse(await gcloud(["run", "services", "describe", "policy", `--region=${region}`, "--format=json"]));
      const serving = [];
      for (const t of policy.status?.traffic ?? []) {
        if (!(t.percent > 0)) continue;
        const revision = t.revisionName;
        const described = JSON.parse(await gcloud(["run", "revisions", "describe", revision, `--region=${region}`, "--format=json"]));
        serving.push({ revision, percent: t.percent, commit: described.metadata?.labels?.["commit-sha"] ?? null });
      }
      const ancestry = new Map();
      for (const { commit } of serving) {
        if (!commit || ancestry.has(commit)) continue;
        ancestry.set(commit, await gcloudFree(["git", "merge-base", "--is-ancestor", POLICY_COMMIT, commit]).then(() => true, e => (e.code === 1 ? false : null)));
      }
      console.log(`  serving: ${JSON.stringify(serving)}`);
      return policyVersionProblems({ serving, contains: c => ancestry.get(c) ?? null });
    },
  },
  {
    name: "the key is fresh: Policy has no command for it",
    check: async () => {
      const original = await policyRead(commandId, "state").catch(e => (String(e.message).includes(" 404 ") || String(e.message).includes("command-not-found") ? null : Promise.reject(e)));
      return original ? [`${commandId} exists (${original.status})`] : [];
    },
  },
  // The reader's permissions, evaluated from IAM without a Firestore request:
  // its one binding, read-only and scoped to Policy's database, and no role
  // that reaches it grants a write.
  {
    name: "the reader is read-only on Policy's database (IAM, evaluated without a request)",
    check: async () => {
      const policies = JSON.parse(await gcloud(["projects", "get-ancestors-iam-policy", project, "--format=json"]));
      // Only the roles that could reach the reader are read and judged.
      const roles = [...new Set(readerBindings(policies, READER).map(b => b.role))];
      const rolePermissions = {};
      for (const role of roles) {
        const described = JSON.parse(await gcloud(role.startsWith("projects/") || role.startsWith("organizations/")
          ? ["iam", "roles", "describe", role.split("/").at(-1), `--${role.split("/")[0].slice(0, -1)}=${role.split("/")[1]}`, "--format=json"]
          : ["iam", "roles", "describe", role, "--format=json"]));
        rolePermissions[role] = described.includedPermissions ?? [];
      }
      return readerIamProblems({ policies, rolePermissions, reader: READER, project });
    },
  },
  {
    name: "the reader reads Policy's database and is refused Broker's (GETs only)",
    check: async () => {
      readerToken ??= await gcloud(["auth", "print-access-token", `--impersonate-service-account=${READER}`]);
      return readerReads(async db => (await http({ method: "GET", url: `https://firestore.googleapis.com/v1/projects/${project}/databases/${db}/documents/${db === "policy" ? "commands/c:m1-probe-absent" : "receipts/m1-probe-absent"}`, headers: { Authorization: `Bearer ${readerToken}` } })).status);
    },
  },
  {
    name: "the canary connection's permissions read through its console routes",
    check: async () => {
      console.log(`  ownerPermissions now: ${JSON.stringify(await readPermissions())}`);
      return [];
    },
  },
  // The ambiguity check depends on Policy's request log carrying the trace
  // the helper sends: proven here with a read.
  {
    name: "Policy's request log records the helper's trace",
    check: async () => {
      const trace = randomBytes(16).toString("hex");
      await http({ method: "GET", url: `${policyUrl}/v1/connections`, headers: { ...(await asPolicyCaller(CONSOLE)), ...(await asUser()), ...traceHeaders(trace) } });
      for (let i = 0; i < 12; i++) {
        if (requestEnded(await policyRequests(trace))) return [];
        await sleep(5000);
      }
      return [`no request log entry for trace ${trace} within 60 s`];
    },
  },
  {
    name: "the operator can reach the drive",
    check: async () => {
      const ok = await http({ method: "GET", url: `${drive.url}/`, headers: await asOperator() }).catch(() => ({ status: null }));
      return ok.status !== null && ok.status !== 403 && ok.status !== 401 ? [] : [`GET / answered ${ok.status}`];
    },
  },
];
const pre = await runSteps(preflightSteps(), record);
if (!pre.ok) console.log("stopped at the failed prerequisite; nothing after it ran");
if (phase === "preflight" || !pre.ok) process.exit(pre.ok ? 0 : 1);

// --------------------------------------------------------------- run

record("clear of the scheduled canary", canaryWindowProblems());
if (results.some(r => !r.ok)) process.exit(1);
// Interrupted: the handler only aborts. While narrowed, narrowedFor is the
// one cleanup path: it lets a permission write already in flight settle,
// restores, reads back, and then the run exits. Before or after the
// narrowing, nothing is narrowed and the run exits at once. `recover` is the
// fallback when the restore can't complete (the state file says what to
// restore).
const interrupt = new AbortController();
let narrowing = false;
const onSignal = signal => {
  if (!narrowing) process.exit(130);
  if (interrupt.signal.aborted) {
    console.error(`${signal}: still restoring the canary connection's permissions; the run exits when they read back`);
    return;
  }
  console.error(`${signal}: stopping; the canary connection's permissions are restored before exiting`);
  interrupt.abort(signal);
};
process.on("SIGINT", onSignal);
process.on("SIGTERM", onSignal);
const from = new Date().toISOString();
state.run = { from };
await save();
const postTask = async (url, task) => {
  const res = await http({ method: "POST", url: `${url}/task`, headers: { ...(await asOperator()), ...(await asUser()) }, body: { task } });
  if (res.status !== 200 || typeof res.json?.data?.id !== "string") throw new Error(`POST /task: ${res.status}`);
  return res.json.data.id;
};
const chain = await postTask(drive.url, await originalTask({ parse, key }));
state.run.chain = chain;
await save();
// The original, through the drive. Its answer comes after the pause.
const answer = http({ method: "POST", url: `${drive.url}/command`, headers: { ...(await asOperator()), ...(await asUser()) }, body: { id: chain, connectionId: CANARY_CONNECTION, idempotencyKey: key } })
  .catch(e => ({ status: null, error: String(e?.message ?? e) }));
// The pause, from the drive's own line.
const pauseLine = async () => {
  for (let i = 0; i < 60; i++) {
    const hit = (await logs([`resource.labels.service_name="${DRIVE_SERVICE}"`, `textPayload:"command ${commandId}: fault pause-after-session at s0 for"`, `timestamp>="${from}"`].join(" AND "), 5))[0];
    if (hit) return hit.timestamp;
    await sleep(1000);
  }
  return null;
};
const pausedAt = await pauseLine();
state.run.pausedAt = pausedAt;
await save();
if (!pausedAt) {
  record("the drive paused the original after its session", ["no pause line within 60 s; nothing was narrowed"]);
  process.exit(1);
}
const pauseMs = Number(drive.described.env.API_COMMAND_FAULT_PAUSE_MS);
narrowing = true;
let outcome;
try {
  ({ outcome } = await narrowedFor({
    read: readPermissions,
    write: writePermissions,
    persist: persistPermissions,
    signal: interrupt.signal,
    settle: settleOpen,
    log: line => console.log(`  ${line}`),
    during: async ({ narrowVerifiedAt }) => {
      const problems = pauseProblems({ pausedAt, narrowVerifiedAt, pauseMs });
      state.run.narrowVerifiedAt = narrowVerifiedAt;
      await save();
      // Void: restore at once and say so; the save then runs granted.
      if (problems.length) return { void: problems };
      return { answer: await answer };
    },
  }));
} catch (e) {
  if (e instanceof Interrupted) {
    console.error(e.message);
    process.exit(130);
  }
  throw e;
} finally {
  narrowing = false;
}
if (outcome.void) {
  record("the narrowing landed within the pause", outcome.void);
  process.exit(1);
}
record("the canary connection's permissions restored exactly, before the repair", state.permissions.phase === "restored" ? [] : [state.permissions.phase]);
const original = await policyRead(commandId, "state");
const [{ outcomes }, { refusals }, { ledger }] = await Promise.all(["outcomes", "refusals", "ledger"].map(w => policyRead(commandId, w)));
const opid = `${original.invocationId}/s0/${outcomes[0]?.occurrenceId}`;
record("the original: one final failed occurrence after admission, refused at its mint, nothing written",
  originalProblems({ state: original, outcomes, refusals, ledger, audit: await brokerAudit([opid], from), opid }));
state.run.original = { status: original.status, opid, outcomes, refusals };
await save();

// The repair, through the production api.
const apiUrl = (await gcloud(["run", "services", "describe", "api", `--region=${region}`, "--format=value(status.url)"])).trim();
const postRepair = async () => {
  const res = await http({ method: "POST", url: `${apiUrl}/command/${encodeURIComponent(commandId)}/repair`, headers: await asUser(), body: { idempotencyKey: repairKey } });
  return { status: res.status, data: res.json?.data ?? null, error: res.json?.error ?? null };
};
const repaired = await postRepair();
const repairId = repaired.data?.commandId ?? null;
let repairState = repairId ? await policyRead(repairId, "state") : null;
for (let i = 0; repairState && repairState.status === "pending" && i < 60; i++) {
  await sleep(5000);
  repairState = await policyRead(repairId, "state");
}
const repairOpid = repairState ? `${repairState.invocationId}/s0/${opid.split("/").at(-1)}` : null;
const opids = [opid, repairOpid].filter(Boolean);
// Broker's audit lines land in Cloud Logging within seconds; read after a
// wait, once before the retry and once after it.
await sleep(30_000);
const audit = await brokerAudit(opids, from);
const retried = await postRepair();
await sleep(30_000);
const after = await brokerAudit(opids, from);
record("the repair: admitted on the original, completed, each save step dispatched once, and its key again adds nothing", repairProblems({
  original: await policyCommandDoc(commandId),
  repairId,
  repairState,
  ledger: (await policyRead(commandId, "ledger")).ledger,
  audit,
  originalOpid: opid,
  repairOpid,
  retry: { commandId: retried.data?.commandId ?? null, audit: after },
}));
state.run.repair = { repairId, status: repairState?.status, repairOpid, httpStatus: repaired.status, retryStatus: retried.status };
state.run.results = results;
await save();
process.exit(results.every(r => r.ok) ? 0 : 1);
