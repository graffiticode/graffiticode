#!/usr/bin/env node
import { mkdir, mkdtemp, open, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { parseArgs, loadConfig, loadEnvironment, requireValue } from "./config.js";
import { planImageTags, applyImageTags } from "./image-tags.js";
import { createGit } from "./git.js";
import { snapshot } from "./snapshot.js";
import { run, streamOutput } from "./process.js";
import { release, rollback, readReceipt, retireTags, staleTags, releaseCheck, approveReleased, promote, evidenceProblems, traffic } from "./release.js";
import { createFirestoreRest, createRevisionClient, retainedTags } from "./revisions.js";
import { coordinationFor, takeReleaseLock, lockForRollback, finishRollback, resumeRollback, completeRelease, stoppedExecutions } from "./completion.js";
import { acquisitionDigest } from "./release-lock.js";
import { fetchProfile, profileAware, selectedProfile, validateProfile, writeProfile } from "./profile.js";

// gcloud, scoped to a project (and, for Cloud Build and Cloud Run, its region).
function gcloud({ project, region, root }) {
  const scope = args => {
    const scoped = [...args, `--project=${project}`, "--quiet"];
    if (["builds", "run"].includes(args[0])) scoped.push(`--region=${region}`);
    return scoped;
  };
  const cloud = async (args, { json = true, stream = false } = {}) => {
    const scoped = scope(args);
    if (json) scoped.push("--format=json");
    // @ts-expect-error TS-MIGRATE: checkJs infers a destructured parameter's type from its default; optional fields read as missing
    const output = await run("gcloud", scoped, { cwd: root, stream });
    return json ? JSON.parse(output) : output;
  };
  return { scope, cloud };
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    console.log(`gc-deploy [deploy|rollback|retire-tags|release-check|approve|promote|complete] [service] [--env production] [--config deploy.json]
gc-deploy reconcile-image-tags [--env production] [--plan]
gc-deploy lock status | lock clear --holder <holder> [--acquisition <digest>] --reason <text> [--env production]
  --plan                 Preview locally; no cloud calls or mutations (retire-tags --plan
                         reads the service to list its stale tags, and reconcile-image-tags
                         --plan reads the project to list its changes; neither changes anything)
  --allow-dirty          Deploy uncommitted workspace contents with a snapshot hash
  --stage                For a release: deploy and check the candidate, then stop with it
                         tagged and no traffic (receipt status staged) until promote
  --release <id>         For rollback: restore the traffic preceding this release; for
                         approve: record this released revision of a pinnable service
                         (--staged: a staged one, with no traffic change); for
                         promote: the staged release to promote
  --evidence <file>      For promote: the reviewed inventory evidence (README, "Staging")
  --below-baseline       For rollback: allow a target below the service's milestone baseline
                         (only with protected execution switched off)
  --json                 For release-check: print the result as JSON

release-check (read-only) exits non-zero if the service still has stale tags or
serves a revision below its baseline; protected-execution enable runs it. For a
pinnable service it checks every reachable revision (serving or tagged): each must
be approved in the revisions store, not mid-retirement, support the required
contract version, and meet the baseline. Releases of a pinnable service record
their revision as approved before promotion; approve does it for one released
earlier. Retirement is scripts/revisions.js.

reconcile-image-tags keeps the registry's serving-<revision> tags (which the
cleanup policy keeps) equal to every revision Cloud Run can reach in the project,
whoever deployed it, and warns of tagged revisions kept warm while serving nothing.

A service with a pinned profile (deploy.json "profile") fetches it from its Git
host on every release and --plan, so both need access to that repository (SSH
access for an SSH URL).

With deploy.json releaseCompletion { project, region, job } (#634), a release is
complete only after its release-triggered canary: release with --stage, then
promote (which takes the shared release/canary lock and keeps it), then
complete --release <id> (which runs the canary job as the release's one child,
verifies its result and the restoration of its permission changes, records them
on the receipt and releases the lock). A failed completion blocks the lock until
lock clear, with a reason. rollback runs under the release's own lock, or takes it.

Requires Node 22+, git, tar, gcloud, and an existing provisioned Cloud Run service.`);
    return;
  }
  if (options.command === "lock") {
    const target = await loadEnvironment(options);
    requireValue(target.releaseCompletion, `Environment ${options.env} has no releaseCompletion; there is no shared lock`);
    const coordination = coordinationFor({ releaseCompletion: target.releaseCompletion }, createFirestoreRest({ project: target.releaseCompletion.project, accessToken: async () => String(await run("gcloud", ["auth", "print-access-token"])).trim() }));
    if (options.action === "status") {
      const current = await coordination.readLock();
      // The acquisition token is ownership: never printed. Its digest identifies the lease (lock clear --acquisition).
      const { token, ...shown } = current?.record ?? {};
      if (current) console.log(JSON.stringify({ ...shown, acquisition: acquisitionDigest(token), stale: shown.state === "held" && Number(shown.expiresAt) <= Date.now() }, null, 2));
      else {
        const previous = (await coordination.readLockDocument())?.record.previous;
        console.log(`The release/canary lock is free.${previous ? ` Last: ${previous.holder} (acquisition ${previous.acquisition}), ${previous.how}.` : ""}`);
      }
      return;
    }
    // Every execution that may still run under the lock must have finished; the shared audit record (lock-clears/<id>)
    // is written before the lease is replaced by a free record. The local line is a convenience copy, appended before and after.
    const current = await coordination.readLock();
    requireValue(current, "The release/canary lock is not held.");
    const jobCloud = gcloud({ project: target.releaseCompletion.project, region: target.releaseCompletion.region, root: target.root }).cloud;
    const stopped = await stoppedExecutions(current.record, { cloud: jobCloud });
    const by = String(await run("gcloud", ["config", "get-value", "account"])).trim() || null;
    const record = path.join(target.root, ".gc-deploy", "lock-clears.jsonl");
    await mkdir(path.dirname(record), { recursive: true });
    await writeFile(record, `${JSON.stringify({ holder: options.holder, acquisition: options.acquisition, reason: options.reason, stopped, outcome: "attempting", at: Date.now() })}\n`, { flag: "a", mode: 0o600 });
    const cleared = await coordination.clear({ holder: options.holder, reason: options.reason, by, stopped, acquisition: options.acquisition });
    await writeFile(record, `${JSON.stringify({ ...cleared, outcome: "cleared" })}\n`, { flag: "a", mode: 0o600 });
    console.log(`Cleared the release/canary lock held by ${cleared.holder} (${cleared.state}): ${options.reason}\nAudit: lock-clears/${cleared.audit}${cleared.auditOutcomeRecorded ? "" : " (outcome update failed; the record says pending)"}; local copy ${record}.`);
    return;
  }
  if (options.command === "reconcile-image-tags") {
    const target = await loadEnvironment(options);
    const { cloud } = gcloud(target);
    const plan = await planImageTags({ cloud });
    console.log(`${target.project}: ${plan.reachable} reachable revision(s), ${plan.tags} serving- tag(s); ${plan.add.length} to add, ${plan.remove.length} to remove.`);
    for (const w of plan.warm) console.log(`WARNING: ${w.revision} serves no traffic but is kept warm (revision min ${w.minInstances}) by a traffic tag; retire its tag, or release ${w.service} with minInstances 0.`);
    for (const o of plan.outside) console.log(`  not protected (image outside this project's registry): ${o.revision} ${o.image}`);
    if (options.plan) {
      console.log(JSON.stringify({ action: "reconcile-image-tags", project: target.project, add: plan.add, remove: plan.remove }, null, 2));
      return;
    }
    await applyImageTags(plan, { cloud, log: console.log });
    return;
  }
  const context = await loadConfig(options);
  const { root, config } = context;
  const receiptDir = path.join(root, ".gc-deploy", "releases");
  const save = async receipt => {
    await mkdir(receiptDir, { recursive: true });
    const filename = path.join(receiptDir, `${receipt.id}.json`);
    await writeFile(`${filename}.tmp`, `${JSON.stringify(receipt, null, 2)}\n`, { mode: 0o600 });
    await rename(`${filename}.tmp`, filename);
  };
  const { scope, cloud } = gcloud({ project: config.project, region: config.region, root });
  const streamLog = buildId => streamOutput("gcloud", scope(["builds", "log", buildId, "--stream"]), { cwd: root });
  const git = createGit(root);
  // The approved-revisions store (capability plan W4), over Firestore's REST
  // API as the operator.
  const firestore = createFirestoreRest({ project: config.project, accessToken: async () => String(await run("gcloud", ["auth", "print-access-token"])).trim() });
  const revisions = config.pinnable ? createRevisionClient(config, firestore) : undefined;
  // #634: the shared release/canary lock (its own database) and the canary job's gcloud.
  const completion = config.releaseCompletion
    ? {
        coordination: coordinationFor(config, createFirestoreRest({ project: config.releaseCompletion.project, accessToken: async () => String(await run("gcloud", ["auth", "print-access-token"])).trim() })),
        cloud: gcloud({ project: config.releaseCompletion.project, region: config.releaseCompletion.region, root }).cloud,
      }
    : null;
  requireValue(!completion || options.command !== "deploy" || options.stage || options.plan,
    `${config.service} completes releases with a canary (releaseCompletion): release with --stage, then promote, then complete`);
  // Policy's and Broker's own report of the switch (GET /v1/protected-execution),
  // with the operator's identity for Cloud Run IAM. true means on.
  const switchState = async () => {
    requireValue(config.protectedExecution, "deploy.json has no protectedExecution { policyUrl, brokerUrl } to check the switch with");
    const token = String(await cloud(["auth", "print-identity-token"], { json: false })).trim();
    const read = async url => {
      const res = await fetch(`${url}/v1/protected-execution`, { headers: { Authorization: `Bearer ${token}` } });
      /** @type {any} */
      const body = await res.json().catch(() => null);
      requireValue(res.ok && typeof body?.enabled === "boolean", `${url}/v1/protected-execution answered ${res.status}`);
      return body.enabled;
    };
    return { policy: await read(config.protectedExecution.policyUrl), broker: await read(config.protectedExecution.brokerUrl) };
  };
  if (options.command === "release-check") {
    const result = await releaseCheck(context, { cloud, git, revisions });
    if (options.json) console.log(JSON.stringify(result));
    else {
      console.log(`${result.service}: ${result.ok ? "ok" : "NOT READY"}; serving ${result.serving.join(", ")}`);
      if (result.staleTags.length) console.log(`  stale tags: ${result.staleTags.join(", ")}`);
      if (result.belowBaseline.length) console.log(`  below the ${result.baseline.milestone} milestone (${result.baseline.commit.slice(0, 12)}): ${result.belowBaseline.join(", ")}`);
      const labels = { unapproved: "not in the revisions store", retiring: "mid-retirement (scripts/revisions.js retire --resume or --cancel)", retired: "retired but still reachable", unsupportedContract: "without the required contract version" };
      for (const [key, label] of Object.entries(labels)) {
        if (result.revisions?.[key]?.length) console.log(`  reachable and ${label}: ${result.revisions[key].join(", ")}`);
      }
      for (const p of result.contractMinimum ?? []) {
        console.log(`  reachable with ${config.contractMinimum.env} ${p.problem === "missing" ? "unset" : p.problem === "unreadable" ? "unreadable" : `=${p.value}`} (${p.problem}): ${p.revision}`);
      }
      for (const p of result.requires ?? []) console.log(`  requires ${p.service} at ${p.milestone}, but reachable below it: ${p.below.join(", ")}`);
      for (const p of result.agreements ?? []) console.log(`  ${p.service} reachable with ${p.variable} from ${p.runs}, not the agreed ${p.expected} (I-1): ${p.revision}`);
      for (const p of result.network ?? []) console.log(`  reachable without the network controls (${p.problems.join(", ")}): ${p.revision}`);
      for (const p of result.profiles ?? []) {
        if (p.state !== "bound" && p.state !== "none") console.log(`  reachable with a${p.state === "partial" ? " partial profile binding" : "n unreadable environment"}: ${p.revision}`);
      }
      for (const p of result.forbiddenEnv ?? []) {
        console.log(`  reachable ${p.problem === "unreadable" ? "with an unreadable environment" : `carrying forbidden ${p.env.join(", ")}`}: ${p.revision}`);
      }
    }
    if (!result.ok) process.exitCode = 1;
    return;
  }
  if (options.command === "retire-tags" && options.plan) {
    const service = await cloud(["run", "services", "describe", config.service]);
    const keep = revisions ? retainedTags(service, await revisions.list()) : [];
    console.log(JSON.stringify({ action: "retire-tags", target: `${config.project}/${config.region}/${config.service}`, staleTags: staleTags(service, keep), retained: keep }, null, 2));
    return;
  }
  if (options.command === "approve" && options.plan) {
    const receipt = await readReceipt(root, options.release);
    console.log(JSON.stringify({ action: "approve", target: `${config.project}/${config.region}/${config.service}`, release: receipt.id, revision: receipt.revision, pinnable: config.pinnable ?? null }, null, 2));
    return;
  }
  if (options.command === "promote" && options.plan) {
    const receipt = await readReceipt(root, options.release);
    const evidence = JSON.parse(await readFile(path.resolve(options.evidence), "utf8"));
    console.log(JSON.stringify({ action: "promote", target: `${config.project}/${config.region}/${config.service}`, release: receipt.id, revision: receipt.revision, status: receipt.status, networkHash: receipt.networkHash ?? null, ...(receipt.profile !== undefined ? { profile: receipt.profile } : {}), evidenceProblems: evidenceProblems(evidence, receipt, config) }, null, 2));
    return;
  }
  if (options.command === "rollback" && options.plan) {
    const receipt = await readReceipt(root, options.release);
    console.log(JSON.stringify({ action: "rollback", target: `${config.project}/${config.region}/${config.service}`, release: receipt.id, restoreTraffic: receipt.previousTraffic }, null, 2));
    return;
  }
  let source;
  let lock;
  let profileTemp;
  const lockPath = path.join(root, ".gc-deploy", `${config.project}-${config.region}-${config.service}.lock`);
  try {
    if (!options.plan) {
      await mkdir(path.dirname(lockPath), { recursive: true });
      lock = await open(lockPath, "wx", 0o600).catch(err => {
        if (err.code === "EEXIST") throw new Error(`A local release is already running (${lockPath}). If interrupted, verify its cloud status before removing this lock.`);
        throw err;
      });
      await lock.writeFile(String(process.pid));
    }
    if (options.command === "retire-tags") {
      const retired = await retireTags(context, { cloud, log: console.log, revisions });
      console.log(retired.length
        ? `Retired ${retired.length} tag(s) on ${config.service}; removal verified at ${new Date().toISOString()}.`
        : `Retired 0 tag(s) on ${config.service}.`);
      return;
    }
    if (options.command === "approve") {
      const receipt = await approveReleased(context, await readReceipt(root, options.release), { cloud, revisions, staged: Boolean(options.staged) });
      await save(receipt);
      console.log(`Approved ${receipt.revision} (${receipt.approval.tagUrl}).`);
      return;
    }
    if (options.command === "promote") {
      const evidence = JSON.parse(await readFile(path.resolve(options.evidence), "utf8"));
      let staged = await readReceipt(root, options.release);
      // Taken before traffic changes, and kept until complete (or cleared): expiry is not completion.
      if (completion) staged = await takeReleaseLock({ coordination: completion.coordination, config, receipt: staged, save, log: console.log });
      const receipt = await promote(context, staged, evidence, { cloud, log: console.log, save, git, revisions });
      console.log(`Released ${receipt.revision}: ${receipt.url}\nReceipt: ${path.join(receiptDir, `${receipt.id}.json`)}\nRollback: npm run rollback -- ${context.service} --env ${context.environment} --release ${receipt.id}`);
      if (completion) console.log(`Not complete until its canary passes: npm run deploy -- complete ${context.service} --env ${context.environment} --release ${receipt.id}`);
      if (receipt.tagRetirementError) process.exitCode = 1;
      return;
    }
    if (options.command === "complete") {
      const receipt = await completeRelease({ config, receipt: await readReceipt(root, options.release), coordination: completion?.coordination, cloud: completion?.cloud, save, log: console.log, sleep: ms => new Promise(resolve => setTimeout(resolve, ms)) });
      console.log(`Complete: ${receipt.id}, canary ${receipt.canary.execution} passed; the release/canary lock is released.`);
      return;
    }
    if (options.command === "rollback") {
      let receipt = await readReceipt(root, options.release);
      // A rollback interrupted after its traffic change (unfreeze failed, or the receipt save after it): verify the live
      // traffic against the lock's durable rollback intent, record the receipt, lift the freeze. Changes no traffic.
      if (completion) {
        const resumed = await resumeRollback({ coordination: completion.coordination, receipt, save, liveTraffic: async () => traffic(await cloud(["run", "services", "describe", config.service])), log: console.log });
        if (resumed) return;
      }
      if (completion) receipt = await lockForRollback({ coordination: completion.coordination, config, receipt, save, cloud: completion.cloud, log: console.log });
      const rolledBack = await rollback(context, receipt, { cloud, log: console.log, git, switchState, allowBelowBaseline: Boolean(options["below-baseline"]) });
      await save(rolledBack);
      // The traffic is restored: lift the freeze so the rolled-back release can be completed (or the lock cleared).
      if (completion) await finishRollback({ coordination: completion.coordination, receipt: rolledBack });
      console.log(`Restored the traffic preceding ${receipt.id}.`);
      return;
    }
    // The pinned profile, fetched at its commit and checked against the
    // reviewed digest, then validated by the app's own validator.
    let profile = null;
    const pinned = selectedProfile(config);
    if (pinned) {
      profileTemp = await mkdtemp(path.join(tmpdir(), "gc-deploy-profile-"));
      profile = await fetchProfile(pinned, { temp: profileTemp, log: console.log });
      const dir = path.join(profileTemp, "profile");
      await writeProfile(dir, profile.files);
      await validateProfile(config, dir, { root, log: console.log });
    }
    source = await snapshot(root, config, options.plan || options["allow-dirty"], profile?.files ?? null);
    source.profile = profile?.binding ?? null;
    console.log(JSON.stringify({
      action: "deploy",
      target: `${config.project}/${config.region}/${config.service}`,
      environment: context.environment,
      commit: source.commit,
      dirty: source.dirty,
      changes: source.changes || undefined,
      sourceHash: source.sourceHash,
      files: source.files.length,
      configHash: context.configHash,
      ...(profileAware(config) ? { profile: source.profile } : {}),
      config,
      requiredVariables: context.unresolved
    }, null, 2));
    if (options.plan) return;
    const receipt = await release(context, source, { cloud, streamLog, log: console.log, save, temp: source.dir, revisions, git, stage: Boolean(options.stage) });
    if (receipt.status === "staged") {
      console.log(`Staged ${receipt.revision} with no traffic: ${receipt.url}\nNetwork hash: ${receipt.networkHash ?? "(no network)"}\nReceipt: ${path.join(receiptDir, `${receipt.id}.json`)}\nPromote: npm run deploy -- promote ${context.service} --env ${context.environment} --release ${receipt.id} --evidence <file>`);
      return;
    }
    console.log(`Released ${receipt.revision}: ${receipt.url}\nReceipt: ${path.join(receiptDir, `${receipt.id}.json`)}\nRollback: npm run rollback -- ${context.service} --env ${context.environment} --release ${receipt.id}`);
    // Released, but not ready for protected execution: make that a failed run.
    if (receipt.tagRetirementError) process.exitCode = 1;
  } finally {
    if (source) await rm(source.dir, { recursive: true, force: true });
    if (profileTemp) await rm(profileTemp, { recursive: true, force: true });
    if (lock) {
      await lock.close();
      await rm(lockPath, { force: true });
    }
  }
}
main().catch(error => {
  console.error(`gc-deploy: ${error.message}`);
  process.exitCode = 1;
});
