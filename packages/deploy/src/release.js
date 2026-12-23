import { createHash, randomBytes } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { hash, requireValue } from "./config.js";
import { approvalRecord, reachableProblems, retainedTags } from "./revisions.js";
import { PROFILE_ENV, PROFILE_LABEL, bindingEnv, bindingLabel, describeBinding, hasProfileEvidence, profileAware, profileCheck, revisionBinding, sameBinding, selectedProfile, templateBinding } from "./profile.js";

export function traffic(service) {
  const totals = {};
  for (const entry of service.status?.traffic || []) {
    if (entry.percent > 0) {
      requireValue(entry.revisionName, "Traffic has no resolved revision name");
      totals[entry.revisionName] = (totals[entry.revisionName] || 0) + entry.percent;
    }
  }
  requireValue(Object.values(totals).reduce((a, b) => a + b, 0) === 100, "Expected an existing service with 100% resolved traffic; bootstrap it separately");
  return Object.fromEntries(Object.entries(totals).sort());
}
const fingerprint = service => JSON.stringify([service.metadata?.generation, service.spec, traffic(service)]);

// JSON with object keys sorted at every level, so equal values hash equally.
export const canonicalJson = value => JSON.stringify(value, (key, v) =>
  v && typeof v === "object" && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) : v);
// The identity of a service's resolved `network` configuration (ISOLATE-01):
// a staged candidate records it, and promotion's evidence must name it, so an
// inventory review approves exactly the allow list the candidate ran with.
export const networkHash = network => (network ? hash(canonicalJson(network)) : null);
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const pairs = values => Object.entries(values).map(([k, v]) => `${k}=${v}`).join(",");
const envFlag = values => {
  let delimiter = "|";
  while (Object.values(values).some(v => v.includes(delimiter))) delimiter += "|";
  return `^${delimiter}^${Object.entries(values).map(([k, v]) => `${k}=${v}`).join(delimiter)}`;
};

export function buildConfig(config, image) {
  return {
    steps: [...config.steps, { name: "gcr.io/cloud-builders/docker", args: ["build", "-t", image, "-f", config.dockerfile, "."] }],
    images: [image],
    serviceAccount: `projects/${config.project}/serviceAccounts/${config.buildServiceAccount}`,
    options: {
      requestedVerifyOption: "VERIFIED",
      logging: "GCS_ONLY",
      defaultLogsBucketBehavior: "REGIONAL_USER_OWNED_BUCKET",
      ...(config.build?.machineType ? { machineType: config.build.machineType } : {}),
    },
    timeout: `${config.build?.timeoutSeconds ?? 1800}s`,
  };
}

// The registry tag that keeps a revision's image from the cleanup policy.
export const servingTag = (config, revision) => `${config.image}:serving-${revision}`;

// PINNED_SECRETS (installation boundary, decision A): a non-secret JSON map
// from each secret-mounted variable in deploy.json's `secrets` to the
// reference it pins, keys sorted. The CLI alone writes it, on every release of
// every service, overwriting any value already there: `{}` for a service with
// no secrets, so a map an earlier release wrote never outlives the secrets it
// named (a mount kept on the template stays unpinned). A service reads
// it to know which reference each variable holds (common's
// pinnedSecretResolver). candidateChecks verifies it against the candidate's
// actual mounts before any traffic.
export const PINNED_SECRETS = "PINNED_SECRETS";
export const pinnedSecretsValue = config =>
  JSON.stringify(Object.fromEntries(Object.entries(config.secrets || {}).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))));

export function deployArgs(config, receipt) {
  const args = ["run", "deploy", config.service, `--image=${receipt.image}`, `--port=${config.port}`,
    `--service-account=${config.runtimeServiceAccount}`, "--no-traffic", `--tag=${receipt.id}`,
    `--revision-suffix=${receipt.id}`, `--labels=gc-release=${receipt.id},commit-sha=${receipt.commit},gc-dirty=${receipt.dirty ? "true" : "false"}`];
  // The revision's own identity, for a compiler to report in its preflight
  // manifest (capability plan W4): its release, and the digest it runs (known
  // before the revision exists, since every release deploys by digest).
  const imageDigest = receipt.image?.split("@")[1];
  // A profile-aware service's revision is bound to its profile (profile.js):
  // the binding variables and label, or, released without one, none of them.
  const aware = profileAware(config);
  const binding = aware ? receipt.profile ?? null : null;
  if (binding) args[args.findIndex(a => a.startsWith("--labels="))] += `,${PROFILE_LABEL}=${bindingLabel(binding)}`;
  const env = {
    ...(config.env || {}),
    GC_RELEASE: receipt.id,
    ...(imageDigest ? { GC_IMAGE_DIGEST: imageDigest } : {}),
    ...networkEnv(config.network),
    ...(binding ? bindingEnv(binding) : {}),
    [PINNED_SECRETS]: pinnedSecretsValue(config)
  };
  args.push(`--update-env-vars=${envFlag(env)}`);
  const secrets = { ...(config.secrets || {}), ...(config.network ? { [config.network.ca.path]: config.network.ca.secret } : {}) };
  if (Object.keys(secrets).length) args.push(`--update-secrets=${pairs(secrets)}`);
  if (config.network) {
    // All of the revision's traffic goes through the compiler network (ISOLATE-01).
    args.push(`--network=${config.network.network}`, `--subnet=${config.network.subnet}`, "--vpc-egress=all-traffic", `--network-tags=${config.network.tags.join(",")}`);
  }
  // --update-secrets only adds, so a secret mounted by an earlier release
  // carries into new revisions until it is removed explicitly.
  if (config.removeSecrets?.length) args.push(`--remove-secrets=${config.removeSecrets.join(",")}`);
  // Likewise --update-env-vars keeps variables it isn't given: removeEnv
  // removes them (no name is in both; config.js refuses that).
  const removeEnv = [...(config.removeEnv || []), ...(aware && !binding ? PROFILE_ENV : [])];
  if (removeEnv.length) args.push(`--remove-env-vars=${removeEnv.join(",")}`);
  if (aware && !binding) args.push(`--remove-labels=${PROFILE_LABEL}`);
  if (config.minInstances !== undefined) args.push(`--min-instances=${config.minInstances}`);
  if (config.maxInstances !== undefined) args.push(`--max-instances=${config.maxInstances}`);
  if (config.concurrency !== undefined) args.push(`--concurrency=${config.concurrency}`);
  return args;
}

// The tagged candidate's URL, and the headers that let the deployer invoke it
// (Cloud Run IAM only; application credentials are the verifier's business).
async function candidateAccess(config, service, id, cloud) {
  const target = service.status.traffic.find(entry => entry.tag === id);
  requireValue(target?.url && target.revisionName === `${config.service}-${id}`, "Candidate tag does not point to the expected revision");
  const base = new URL(target.url);
  requireValue(base.protocol === "https:" && base.hostname.endsWith(".run.app"), "Unexpected candidate URL");
  const headers = {};
  if (config.access === "private") {
    requireValue(config.smokeServiceAccount, "Private smoke checks require smokeServiceAccount");
    const token = await cloud(["auth", "print-identity-token", `--impersonate-service-account=${config.smokeServiceAccount}`, `--audiences=${service.status.url}`, "--include-email"], { json: false });
    headers["X-Serverless-Authorization"] = `Bearer ${token}`;
  }
  return { base, headers };
}

export async function smokeCheck(config, service, id, { cloud, fetch: request = fetch }) {
  const { base, headers } = await candidateAccess(config, service, id, cloud);
  for (const check of config.smoke) {
    const url = new URL(check.path, base);
    requireValue(url.origin === base.origin, "Smoke check must stay on the candidate origin");
    // @ts-expect-error TS-MIGRATE: headers object built dynamically
    // The first check usually lands on a cold instance, so a slow-starting
    // service (Next.js) raises its own timeoutMs; the default stays 30s.
    const response = await request(url, { headers, redirect: "error", signal: AbortSignal.timeout(check.timeoutMs ?? 30000) });
    requireValue(response.status === check.status, `Smoke check ${check.path}: expected ${check.status}, got ${response.status}`);
    const body = await response.text();
    if (check.bodyIncludes) requireValue(body.includes(check.bodyIncludes), `Smoke check ${check.path}: response did not match`);
  }
  if (config.network) await egressCheck(config, base, headers, request);
}

// ISOLATE-01: a service on the compiler network must route its outbound HTTP through the
// proxy. Its `/egress` (the egress bootstrap's own report, @graffiticode/l0000/egress or
// l0000r's) must say the bootstrap is installed, with this service's proxy. Without it the
// candidate's requests would try a direct route the firewall drops.
export async function egressCheck(config, base, headers, request = fetch) {
  const url = new URL("/egress", base);
  const response = await request(url, { headers, redirect: "error", signal: AbortSignal.timeout(30000) });
  requireValue(response.status === 200, `Egress check: /egress answered ${response.status}; the candidate doesn't report its egress bootstrap (import @graffiticode/l0000/egress first)`);
  /** @type {any} */
  let report;
  try { report = await response.json(); } catch { requireValue(false, "Egress check: /egress isn't JSON"); }
  requireValue(report?.installed === true, "Egress check: the candidate's egress bootstrap isn't installed, so its outbound HTTP wouldn't go through the proxy");
  const proxy = report.httpsProxy ?? report.httpProxy;
  requireValue(proxy === config.network.proxy, `Egress check: the candidate uses proxy ${proxy}, not ${config.network.proxy}`);
}

// Runs the service's verify module against the candidate, before promotion.
// The module is loaded from the release's captured snapshot (the hashed copy
// that was built), never from the working tree, and its sha256 is recorded in
// the receipt before it runs. Its default export receives the candidate and
// must resolve; any rejection fails the release with traffic unchanged. It
// runs on the deployer's machine with the deployer's gcloud credentials
// (`cloud`), and can import only Node built-ins and other snapshot files.
export async function verifyCandidate(config, service, id, source, receipt, { cloud, fetch: request = fetch, log = () => {}, persist = async () => {} }) {
  const file = path.join(source.dir, "source", config.verify.module);
  const sha256 = createHash("sha256").update(await readFile(file)).digest("hex");
  receipt.verify = { module: config.verify.module, sha256 };
  await persist();
  const { default: verify } = await import(pathToFileURL(file).href);
  requireValue(typeof verify === "function", `Verify module ${config.verify.module} must export a default function`);
  const { base, headers } = await candidateAccess(config, service, id, cloud);
  // @ts-expect-error TS-MIGRATE: callee ignores the argument; checkJs infers no parameters
  log(`Verifying the candidate with ${config.verify.module} (${sha256.slice(0, 12)})…`);
  await verify({ candidateUrl: base, serviceUrl: service.status.url, headers, config, cloud, fetch: request, log });
}

async function checkService(config, cloud) {
  const service = await cloud(["run", "services", "describe", config.service]);
  traffic(service);
  requireValue(service.spec?.template?.spec?.serviceAccountName === config.runtimeServiceAccount, "Runtime identity differs from deploy.json; provision/migrate the service separately first");
  const policy = await cloud(["run", "services", "get-iam-policy", config.service]);
  const publicAccess = policy.bindings?.some(b => b.role === "roles/run.invoker" && b.members?.some(m => ["allUsers", "allAuthenticatedUsers"].includes(m)));
  const anonymous = policy.bindings?.some(b => b.role === "roles/run.invoker" && !b.condition && b.members?.includes("allUsers"));
  const disabled = service.metadata?.annotations?.["run.googleapis.com/invoker-iam-disabled"] === "true";
  requireValue(config.access === "private" ? !publicAccess && !disabled : anonymous || disabled, "Service invocation policy differs from deploy.json; manage IAM separately");
  return service;
}

// Cloud Build's own status decides when a build is done; the log stream only
// shows progress. `gcloud builds log --stream` can outlive the build (it once
// held a release for an hour after a successful build), so once the build
// finishes the stream gets a grace period to print its tail, then is stopped.
// A stream that fails or never closes never fails or holds a release.
const FINISHED = ["SUCCESS", "FAILURE", "INTERNAL_ERROR", "TIMEOUT", "CANCELLED", "EXPIRED"];
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

/**
 * @param {string} buildId
 * @param {{ cloud: Function, log?: (message: string) => void, streamLog?: (buildId: string) => { done: Promise<unknown>, stop: () => void }, sleep?: (ms: number) => Promise<unknown>, pollMs?: number, graceMs?: number }} deps
 */
export async function waitForBuild(buildId, { cloud, log = () => {}, streamLog, sleep = pause, pollMs = 10000, graceMs = 15000 }) {
  const stream = streamLog?.(buildId);
  const ended = stream?.done.then(() => {}, err => log(`(build log stream stopped: ${err.message})`));
  try {
    for (;;) {
      const build = await cloud(["builds", "describe", buildId]);
      if (FINISHED.includes(build.status)) {
        if (ended) await Promise.race([ended, sleep(graceMs)]);
        return build;
      }
      await sleep(pollMs);
    }
  } finally {
    stream?.stop();
  }
}

// The interpreter's activation flags (docs/graffiticode-interpreter-plan.md,
// "Rollback procedures"): turning a language's INTERPRETER_LNNNN or
// COMMANDS_LNNNN on or off always moves its COMPILE_GENERATION_LNNNN too, by
// a release or a rollback, so results cached under one setting are never
// served under the other. `before` and `after` are environments.
const FLAG_RE = /^(INTERPRETER|COMMANDS)_L(\d{4})$/;
export function flagGenerationProblems(before, after) {
  const langs = new Set();
  for (const env of [before, after]) {
    for (const name of Object.keys(env)) {
      const match = FLAG_RE.exec(name);
      if (match) langs.add(match[2]);
    }
  }
  const problems = [];
  for (const lang of [...langs].sort()) {
    const flags = ["INTERPRETER", "COMMANDS"].map(f => `${f}_L${lang}`).filter(f => (before[f] ?? "") !== (after[f] ?? ""));
    const generation = `COMPILE_GENERATION_L${lang}`;
    if (flags.length && (before[generation] ?? "") === (after[generation] ?? "")) problems.push({ lang, flags, generation });
  }
  return problems;
}
// A flag the serving revision carries but deploy.json no longer names: a release
// keeps it (--update-env-vars keeps every variable it isn't given), so deleting
// the line doesn't turn the flag off. The B5 rehearsal (2026-11-06) found this:
// "removing" INTERPRETER_L0179 left it on in production. A flag is turned off by
// value ("off"), or removed explicitly with removeEnv. B6's REPAIR_LNNNN is
// such a flag too (the owner's review of #389); it changes no compiled
// result, so it isn't tied to a compile generation (flagGenerationProblems).
const MANAGED_FLAG_RE = /^(INTERPRETER|COMMANDS|REPAIR)_L\d{4}$/;
export function unmanagedFlagProblems(before, config) {
  const env = config.env || {};
  const removed = new Set(config.removeEnv || []);
  return Object.keys(before).filter(name => MANAGED_FLAG_RE.test(name) && !(name in env) && !removed.has(name)).sort();
}
const describeFlagProblems = problems => problems.map(p => `${p.flags.join(" and ")} change${p.flags.length > 1 ? "" : "s"} but ${p.generation} doesn't`).join("; ");

// A revision's plain environment variables.
async function revisionEnv(cloud, name) {
  const revision = await cloud(["run", "revisions", "describe", name]);
  const container = revision.spec?.containers?.[0];
  return Object.fromEntries((container?.env ?? []).filter(e => typeof e?.value === "string").map(e => [e.name, e.value]));
}

// What a release does to the activation flags: each serving revision's
// environment against the one the new revision will have (Cloud Run merges
// --update-env-vars into the template and drops removeEnv).
async function releaseFlagProblems(config, service, cloud) {
  const problems = [];
  const unmanaged = new Set();
  for (const name of Object.keys(traffic(service))) {
    const before = await revisionEnv(cloud, name);
    for (const flag of unmanagedFlagProblems(before, config)) unmanaged.add(flag);
    const after = { ...before, ...(config.env || {}) };
    for (const removed of config.removeEnv || []) delete after[removed];
    problems.push(...flagGenerationProblems(before, after));
  }
  return { problems, unmanaged: [...unmanaged].sort() };
}

export async function release(context, source, deps) {
  const { config, configHash, environment } = context;
  const { cloud, log, save, temp } = deps;
  requireValue(!config.blocked, config.blocked);
  requireValue(!context.unresolved.length, `Set required variables: ${context.unresolved.join(", ")}`);
  requireValue(!config.verify || source.files.includes(config.verify.module), `Verify module ${config.verify?.module} is missing from the source snapshot`);
  // The profile the snapshot carries is exactly the one deploy.json pins.
  const pinned = selectedProfile(config);
  const binding = source.profile ?? null;
  requireValue(pinned ? binding && binding.repo === pinned.repo && binding.ref === pinned.ref && binding.digest === pinned.digest : binding === null,
    "The snapshot's profile isn't the one deploy.json pins");
  // A floor (`baselines` marked `floor: true`; B5's D2b, B6, C5a) is never
  // released below, as it is never rolled back below: the source must be a
  // clean commit, the floor's or a descendant of it, by the same provenance
  // test a rollback target meets. No override, --allow-dirty included. The
  // candidate is checked again, by its own provenance, before it is promoted
  // (candidateChecks).
  const floors = (config.baselines ?? []).filter(b => b.floor === true);
  if (floors.length) {
    requireValue(deps.git, "Checking the release floor needs the local Git history");
    requireValue(!source.dirty, `${config.service} has a floor (${floors.map(f => f.milestone).join(", ")}): it is released only from a clean commit, never with --allow-dirty. Nothing built.`);
    for (const { milestone, commit } of floors) {
      requireValue(await meetsMilestone(deps.git, { commit: source.commit, dirty: "false" }, commit),
        `Source ${source.commit} is below the ${milestone} floor; refusing to release it, with no override. Release from ${commit} or later. Nothing built.`);
    }
  }
  log("Checking existing service, identity, and secret versions…");
  const initial = await checkService(config, cloud);
  // A service that was bound to a profile keeps its binding in the template,
  // which a release that isn't profile-aware would carry into an image
  // without the profile. It is unbound only by a profile-aware release.
  if (!profileAware(config)) {
    const inherited = templateBinding(initial);
    // An unreadable template is legacy-compatible only if the reachable
    // revisions also provide no evidence of profiles.
    const reachable = inherited.state === "unreadable"
      ? await profileBindings(reachableRevisions(initial), { cloud })
      : [];
    const known = hasProfileEvidence(inherited) || reachable.some(hasProfileEvidence);
    requireValue(inherited.state === "none" || (inherited.state === "unreadable" && !known),
      `${config.service}'s template carries a profile binding (${inherited.state === "bound" ? describeBinding(inherited.binding) : inherited.state}). Keep profileHealth and release with "profile": null to unbind it. Nothing built.`);
  }
  const { problems: flagProblems, unmanaged } = await releaseFlagProblems(config, initial, cloud);
  requireValue(unmanaged.length === 0, `${unmanaged.join(", ")} ${unmanaged.length > 1 ? "are" : "is"} set on the serving revision but not in deploy.json: a release keeps ${unmanaged.length > 1 ? "them" : "it"} as ${unmanaged.length > 1 ? "they are" : "it is"}. Set ${unmanaged.length > 1 ? "each" : "it"} explicitly ("on" or "off"), or list ${unmanaged.length > 1 ? "them" : "it"} in removeEnv. Nothing built.`);
  requireValue(flagProblems.length === 0, `${describeFlagProblems(flagProblems)}: an interpreter flag never changes without its language's compile generation. Nothing built.`);
  for (const account of [config.buildServiceAccount, config.runtimeServiceAccount]) {
    await cloud(["iam", "service-accounts", "describe", account]);
  }
  for (const reference of [...Object.values(config.secrets || {}), ...(config.network ? [config.network.ca.secret] : [])]) {
    const [secret, version] = reference.split(":");
    const result = await cloud(["secrets", "versions", "describe", version, `--secret=${secret}`]);
    requireValue(result.state === "ENABLED", `Secret version ${reference} is not enabled`);
  }
  const id = `r${Date.now().toString(36)}-${randomBytes(3).toString("hex")}`;
  const receipt = {
    version: 1,
    id,
    service: config.service,
    project: config.project,
    region: config.region,
    environment,
    createdAt: new Date().toISOString(),
    commit: source.commit,
    sourceHash: source.sourceHash,
    dirty: source.dirty,
    configHash,
    config,
    files: source.files,
    previousTraffic: traffic(initial),
    status: "building",
  };
  if (profileAware(config)) receipt.profile = binding;
  const persist = async () => save(receipt);
  await persist();
  try {
    const imageTag = `${config.image}:${id}`;
    const filename = path.join(temp, "build.json");
    await writeFile(filename, JSON.stringify(buildConfig(config, imageTag), null, 2));
    log(`Building ${id} from snapshot ${source.sourceHash.slice(0, 12)}…`);
    const submitted = await cloud(["builds", "submit", source.archive, `--config=${filename}`, "--async"]);
    requireValue(submitted.id, "Cloud Build did not return a build ID");
    receipt.buildId = submitted.id;
    await persist();
    const build = await waitForBuild(receipt.buildId, deps);
    requireValue(build.status === "SUCCESS", `Build ${receipt.buildId} finished with ${build.status}; nothing deployed`);
    const artifact = build.results?.images?.find(image => image.name === imageTag);
    requireValue(artifact && /^sha256:[a-f0-9]{64}$/.test(artifact.digest), "Build returned no matching image digest");
    receipt.image = `${config.image}@${artifact.digest}`;
    receipt.buildSource = build.source;
    receipt.status = "built";
    await persist();
    const beforeDeploy = await cloud(["run", "services", "describe", config.service]);
    requireValue(fingerprint(beforeDeploy) === fingerprint(initial), "Service changed during build; refusing to deploy");
    // The registry's cleanup policy deletes images by age and keeps any tagged
    // serving-*, so the image is protected before a revision can run it. Age is
    // the image's, not the revision's: a configuration release of an old image
    // would otherwise lose it while it serves.
    receipt.imageTag = servingTag(config, `${config.service}-${id}`);
    await cloud(["artifacts", "docker", "tags", "add", receipt.image, receipt.imageTag], { json: false });
    await persist();
    log(`Deploying ${receipt.image} with no traffic…`);
    await cloud(deployArgs(config, receipt));
    receipt.revision = `${config.service}-${id}`;
    receipt.status = "candidate";
    await persist();
    const candidate = await cloud(["run", "services", "describe", config.service]);
    requireValue(candidate.status?.latestReadyRevisionName === receipt.revision, "Candidate is not the latest ready revision");
    requireValue(same(traffic(candidate), receipt.previousTraffic), "Traffic changed during candidate deployment; refusing promotion");
    log("Checking the candidate revision…");
    await (deps.smoke || smokeCheck)(config, candidate, id, deps);
    if (config.verify) await verifyCandidate(config, candidate, id, source, receipt, { ...deps, persist });
    if (profileAware(config)) {
      await profileCheck(config, await candidateAccess(config, candidate, id, cloud), receipt.revision, receipt.profile, { fetch: deps.fetch });
      log(`  profile: ${describeBinding(receipt.profile)}`);
    }
    await candidateChecks(context, receipt.revision, deps, receipt);
    const beforePromotion = await cloud(["run", "services", "describe", config.service]);
    requireValue(fingerprint(beforePromotion) === fingerprint(candidate), "Service changed during verification; refusing promotion");
    if (deps.stage) {
      // Staged: the candidate keeps its tag and no traffic until `promote`
      // (ISOLATE-01 inventory). What promotion must find unchanged is recorded.
      receipt.status = "staged";
      receipt.stagedAt = new Date().toISOString();
      receipt.stagedFingerprint = fingerprint(beforePromotion);
      receipt.networkHash = networkHash(config.network);
      receipt.url = candidateUrl(beforePromotion, id);
      await persist();
      return receipt;
    }
    await promoteCandidate(context, receipt, beforePromotion, { ...deps, persist });
    return receipt;
  } catch (error) {
    receipt.failedAt = receipt.status;
    receipt.status = "failed";
    receipt.error = error.message;
    await persist();
    throw error;
  }
}

const candidateUrl = (service, id) => (service.status?.traffic || []).find(entry => entry.tag === id)?.url ?? null;

// What a candidate must pass before any traffic reaches it, at release and
// again at `promote`: the network controls, no forbidden variable, and the
// cross-service requirements both ways.
async function candidateChecks(context, revision, deps, receipt) {
  const { cloud } = deps;
  // The candidate runs bound to the receipt's profile, by its own environment:
  // for a receipt that recorded one (null included), whatever deploy.json says now.
  if (profileAware(context.config) || receipt?.profile !== undefined) {
    const found = revisionBinding(await cloud(["run", "revisions", "describe", revision]));
    const expected = receipt.profile ?? null;
    requireValue((found.state === "bound" || found.state === "none") && sameBinding(found.binding, expected),
      `Candidate ${revision} isn't bound to ${describeBinding(expected)} (${found.state === "bound" || found.state === "none" ? describeBinding(found.binding) : `${found.state} binding`}). Not promoted.`);
  }
  // Every current floor, by the candidate's own provenance (its commit-sha
  // and gc-dirty labels): a candidate staged before a floor was added, or
  // built dirty, is never promoted below it.
  if ((context.config.baselines ?? []).some(b => b.floor === true)) {
    requireValue(deps.git, "Checking the release floor needs the local Git history");
    const below = await belowFloors(context, [revision], deps);
    requireValue(below.length === 0, `Candidate ${below.map(f => `${f.revision} is below the ${f.milestone} floor`).join("; ")}; refusing, with no override. Not promoted.`);
  }
  // ISOLATE-01: the candidate itself runs with the network's controls.
  const uncontrolled = await networkProblems(context, [revision], { cloud });
  requireValue(uncontrolled.length === 0, `Candidate ${describeNetwork(uncontrolled)} doesn't run with the network controls. Not promoted.`);
  // PINNED_SECRETS is the one this release wrote, and each variable it names
  // is mounted from exactly the reference it pins: a user-set, stale or
  // inherited map never establishes a binding (decision A).
  const pinned = await pinnedSecretsProblems(context, revision, { cloud });
  requireValue(pinned.length === 0, `Candidate ${revision} ${pinned.join("; ")}. Not promoted.`);
  // I-1: the candidate mounts each agreement's agreed version. Only the
  // candidate: the other members are released one at a time, so they may
  // still run the previous version (release-check reports that).
  if (context.agreements?.length) {
    const described = await cloud(["run", "revisions", "describe", revision]);
    const unagreed = context.agreements
      .map(a => ({ a, runs: mountedReference(described, a) }))
      .filter(({ a, runs }) => runs !== `${a.secret}:${a.version}`);
    requireValue(unagreed.length === 0, `Candidate ${revision} ${unagreed.map(({ a, runs }) =>
      `mounts ${a.variable} from ${runs}, not ${a.secret}:${a.version}, the version ${a.members.map(m => m.service).join(", ")} agree on (I-1)`).join("; ")}. Not promoted.`);
  }
  // A candidate that inherited a forbidden variable from the service's
  // template (one not listed in removeEnv) is never promoted.
  const forbidden = await forbiddenEnvProblems(context, [revision], { cloud });
  requireValue(forbidden.length === 0, `Candidate ${describeForbidden(forbidden)}; add it to removeEnv. Not promoted.`);
  // Cross-service requirements, both ways: every reachable revision of each
  // service this one requires meets the milestone, and the candidate meets
  // every milestone of this service that another requires.
  if (context.requires?.length || context.requiredBy?.length) {
    requireValue(deps.git, "Checking cross-service requirements needs the local Git history");
    const unmet = await requirementProblems(context, deps);
    requireValue(unmet.length === 0, `${describeRequirements(unmet)}. Not promoted.`);
    const breaks = await requiredByProblems(context, [revision], deps);
    requireValue(breaks.length === 0, `Candidate ${describeRequiredBy(breaks)}. Not promoted.`);
  }
}

// Moves all traffic to a checked candidate (`service` is the describe the
// checks were made against): approval first for a pinnable service, then the
// traffic update, its verification, and tag retirement.
async function promoteCandidate(context, receipt, service, deps) {
  const { config } = context;
  const { cloud, log, persist } = deps;
  // A pinnable revision is approved before it serves, so admission never sees
  // a serving revision without a record. If approval fails, nothing is
  // promoted.
  if (config.pinnable) {
    requireValue(deps.revisions, "A pinnable service needs the revisions store");
    const record = await deps.revisions.approve(approvalRecord(config, receipt, service));
    receipt.approval = { ...record, approvedAt: record.approvedAt.toISOString() };
    await persist();
  }
  receipt.status = "promoting";
  await persist();
  log(`Promoting ${receipt.revision}…`);
  await cloud(["run", "services", "update-traffic", config.service, `--to-revisions=${receipt.revision}=100`]);
  const final = await cloud(["run", "services", "describe", config.service]);
  requireValue(same(traffic(final), { [receipt.revision]: 100 }), "Promotion could not be verified; inspect service traffic before retrying");
  receipt.status = "released";
  receipt.url = final.status.url;
  await persist();
  // Released either way; a failure here is reported, not undone.
  if (config.retireTags) {
    try {
      receipt.retiredTags = await retireTags(context, { cloud, log, keep: [receipt.id], revisions: deps.revisions });
      // When the removal was verified: no later than the old tags stopped
      // answering, so a wait measured from it (the W4 cutover's T) is safe.
      if (receipt.retiredTags.length) receipt.tagsRetiredAt = new Date().toISOString();
    } catch (error) {
      receipt.tagRetirementError = error.message;
      log(`WARNING: released, but stale tags remain (${error.message}). Run: npm run deploy -- retire-tags ${config.service}`);
    }
    await persist();
  }
}

const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;
const utc = value => (typeof value === "string" && ISO_TIME.test(value) ? Date.parse(value) : NaN);
const text = value => typeof value === "string" && value.trim().length > 0;

// The inventory evidence a staged candidate's promotion needs (ISOLATE-01,
// step 3): who reviewed it, the corpus run against the candidate's tag, and
// every refused destination with what was decided about it. Returns the
// problems; none means it may promote.
export function evidenceProblems(evidence, receipt, config) {
  if (!evidence || typeof evidence !== "object" || Array.isArray(evidence)) return ["evidence must be a JSON object"];
  const problems = [];
  if (evidence.version !== 1) problems.push("version must be 1");
  if (evidence.service !== receipt.service) problems.push(`service must be ${receipt.service}`);
  if (evidence.release !== receipt.id) problems.push(`release must be ${receipt.id}`);
  if (evidence.revision !== receipt.revision) problems.push(`revision must be ${receipt.revision}`);
  if (evidence.networkHash !== receipt.networkHash) problems.push(`networkHash must be the staged candidate's (${receipt.networkHash})`);
  if (!text(evidence.reviewer)) problems.push("reviewer is required");
  const corpus = evidence.corpus ?? {};
  if (!(Number.isInteger(corpus.tasks) && corpus.tasks > 0)) problems.push("corpus.tasks must be a positive integer");
  if (corpus.failures !== 0) problems.push("corpus.failures must be 0");
  const ran = utc(corpus.ranAt);
  if (!(ran >= Date.parse(receipt.stagedAt))) problems.push("corpus.ranAt must be a UTC time after the candidate was staged");
  if (!(utc(evidence.reviewedAt) >= ran)) problems.push("reviewedAt must be a UTC time after the corpus run");
  if (!Array.isArray(evidence.refusals)) problems.push("refusals must be a list (empty if there were none)");
  const allow = config.network?.allow ?? [];
  for (const [i, r] of (Array.isArray(evidence.refusals) ? evidence.refusals : []).entries()) {
    const at = `refusals[${i}]`;
    if (!text(r?.destination)) problems.push(`${at}.destination is required`);
    if (!["added", "not-needed"].includes(r?.decision)) problems.push(`${at}.decision must be added or not-needed`);
    if (!text(r?.note)) problems.push(`${at}.note must explain the decision`);
    const host = typeof r?.destination === "string" ? r.destination.replace(/:\d+$/, "") : "";
    if (r?.decision === "added" && !allow.includes(host)) problems.push(`${at}: ${host} is marked added but isn't in network.allow`);
  }
  return problems;
}

// Promotes a staged candidate (`deploy --stage`) once its evidence is
// reviewed. The candidate checks run again, and anything that changed the
// service since it was staged (another release, a tag retired, traffic moved)
// refuses. A refusal leaves the receipt staged; a failure while promoting is
// recorded in the receipt, as for a release.
/** @param {{ cloud: any, log: any, save: any, git?: any, revisions?: any }} deps */
export async function promote(context, receipt, evidence, deps) {
  const { config, environment } = context;
  const { cloud, save } = deps;
  requireValue(receipt.version === 1 && receipt.project === config.project && receipt.region === config.region && receipt.service === config.service && receipt.environment === environment, "Release receipt does not match the deployment target");
  requireValue(receipt.status === "staged", `Release ${receipt.id} is ${receipt.status}, not staged; only a staged candidate can be promoted`);
  requireValue(receipt.networkHash === networkHash(config.network), "deploy.json's network configuration changed since this candidate was staged; stage a new candidate");
  // The profile deploy.json pins now is the one the candidate was staged with
  // (no fetch: the receipt and the revision carry the binding).
  if (profileAware(config) || receipt.profile !== undefined) {
    const pinned = selectedProfile(config);
    const staged = receipt.profile ?? null;
    requireValue(pinned ? staged && staged.repo === pinned.repo && staged.ref === pinned.ref && staged.digest === pinned.digest : staged === null,
      `deploy.json's profile changed since this candidate was staged (staged with ${describeBinding(staged)}); stage a new candidate`);
  }
  const problems = evidenceProblems(evidence, receipt, config);
  requireValue(problems.length === 0, `Evidence refused: ${problems.join("; ")}`);
  const current = await cloud(["run", "services", "describe", config.service]);
  requireValue(fingerprint(current) === receipt.stagedFingerprint, "Service changed since the candidate was staged; refusing promotion");
  // The staged candidate's receipt is read again at the path it was staged
  // with, even if deploy.json no longer names one.
  if (profileAware(config) || receipt.profile !== undefined) {
    const profileHealth = receipt.config?.profileHealth ?? config.profileHealth;
    requireValue(profileHealth, "The staged receipt records a profile binding but no profileHealth to check it at");
    await profileCheck({ ...config, profileHealth }, await candidateAccess(config, current, receipt.id, cloud), receipt.revision, receipt.profile ?? null, { fetch: /** @type {any} */ (deps).fetch });
  }
  await candidateChecks(context, receipt.revision, deps, receipt);
  const beforePromotion = await cloud(["run", "services", "describe", config.service]);
  requireValue(fingerprint(beforePromotion) === receipt.stagedFingerprint, "Service changed during verification; refusing promotion");
  const promoted = { ...receipt, promotedWith: { reviewer: evidence.reviewer, reviewedAt: evidence.reviewedAt, evidenceHash: hash(canonicalJson(evidence)) } };
  const persist = async () => save(promoted);
  try {
    await promoteCandidate(context, promoted, beforePromotion, { ...deps, persist });
    return promoted;
  } catch (error) {
    promoted.failedAt = promoted.status;
    promoted.status = "failed";
    promoted.error = error.message;
    await persist();
    throw error;
  }
}

// Tags on revisions that serve no traffic, except those in `keep`. A tag URL
// reaches its revision directly, so an old revision of a protected service
// stays callable through its tag after promotion (capability plan W0).
export function staleTags(service, keep = []) {
  const serving = new Set(Object.keys(traffic(service)));
  return (service.status?.traffic || [])
    .filter(entry => entry.tag && !keep.includes(entry.tag) && !serving.has(entry.revisionName))
    .map(entry => entry.tag);
}

// Removes stale tags without touching traffic, and verifies both. Rollback
// targets revision names, not tags, so it keeps working.
export async function retireTags(context, { cloud, log, keep = [], revisions = undefined }) {
  const { config } = context;
  const before = await cloud(["run", "services", "describe", config.service]);
  // A pinnable service keeps the tags of approved revisions: admitted plans
  // route to them. Only `retire` (scripts/revisions.js) removes those.
  if (config.pinnable) {
    requireValue(revisions, "A pinnable service needs the revisions store");
    keep = [...keep, ...retainedTags(before, await revisions.list())];
  }
  const tags = staleTags(before, keep);
  if (!tags.length) {
    log("No stale tags.");
    return [];
  }
  log(`Retiring ${tags.length} tag(s) on revisions that serve no traffic: ${tags.join(", ")}`);
  await cloud(["run", "services", "update-traffic", config.service, `--remove-tags=${tags.join(",")}`]);
  const after = await cloud(["run", "services", "describe", config.service]);
  requireValue(same(traffic(after), traffic(before)), "Traffic changed while retiring tags; inspect the service");
  const left = staleTags(after, keep).filter(tag => tags.includes(tag));
  requireValue(left.length === 0, `Tags could not be retired: ${left.join(", ")}`);
  return tags;
}

// A revision's provenance, from the labels every release puts on it: the Git
// commit it was built from and whether the workspace was dirty. A revision
// without them was not made by this CLI (or predates provenance labels).
export async function provenanceOf(cloud, revisionName) {
  const revision = await cloud(["run", "revisions", "describe", revisionName]);
  const labels = revision.metadata?.labels ?? {};
  return { revision: revisionName, commit: labels["commit-sha"] ?? null, dirty: labels["gc-dirty"] ?? null };
}

// Does this revision carry the security guarantees of the milestone whose code
// is `commit`? Only if it was built cleanly from that commit or a descendant of
// it (capability plan W0). Neither the revision name nor its age counts: an
// old commit redeployed under a new release id does not qualify. `git` answers
// ancestry from the local history (fetch first).
export async function meetsMilestone(git, provenance, commit) {
  if (provenance.dirty !== "false" || !/^[0-9a-f]{40}$/.test(provenance.commit ?? "")) return false;
  return provenance.commit === commit || git.isAncestor(commit, provenance.commit);
}

// The revisions (of `names`) that do not meet the given baseline: "current" is
// the latest milestone, "first" the earliest (for a service that enforces the
// protected-execution switch, the one that introduced it).
export async function belowBaseline(context, names, { cloud, git }, which = "current") {
  const baselines = context.config.baselines ?? [];
  if (!baselines.length) return [];
  const { commit } = which === "first" ? baselines[0] : baselines[baselines.length - 1];
  const below = [];
  for (const name of names) {
    if (!(await meetsMilestone(git, await provenanceOf(cloud, name), commit))) below.push(name);
  }
  return below;
}

// The revisions (of `names`) below any baseline marked `floor: true`, each with
// the floor it is below.
export async function belowFloors(context, names, { cloud, git }) {
  const floors = (context.config.baselines ?? []).filter(b => b.floor === true);
  const below = [];
  for (const name of names) {
    const provenance = await provenanceOf(cloud, name);
    for (const { milestone, commit } of floors) {
      if (!(await meetsMilestone(git, provenance, commit))) below.push({ revision: name, milestone });
    }
  }
  return below;
}

// ISOLATE-01 (W5 stage 4): what every revision of a networked compiler runs
// with. The proxy is its only route out; NO_PROXY exempts only the metadata
// server, which the runtime uses for its own identity and tokens; the proxy's
// private CA (public certificate only) is mounted from Secret Manager and
// trusted by Node. NODE_USE_ENV_PROXY=1 makes Node's own http/https (Node
// 22.21+) honour HTTPS_PROXY and NO_PROXY too: the egress bootstrap's global
// dispatcher covers only fetch, and libraries on node:https (jose's JWKS
// fetch, Google's clients) would otherwise go direct and be dropped. Found in
// step 3: L0000's staged candidate couldn't fetch Google's certs for
// /preflight, and the proxy never saw the request.
export const METADATA_ONLY = "169.254.169.254,metadata.google.internal";
export const NETWORK_ENV = Object.freeze(["HTTPS_PROXY", "HTTP_PROXY", "NO_PROXY", "NODE_EXTRA_CA_CERTS", "NODE_USE_ENV_PROXY"]);
export function networkEnv(network) {
  if (!network) return {};
  return { HTTPS_PROXY: network.proxy, HTTP_PROXY: network.proxy, NO_PROXY: METADATA_ONLY, NODE_EXTRA_CA_CERTS: network.ca.path, NODE_USE_ENV_PROXY: "1" };
}

// The revisions among `names` that don't run with the network's settings, and
// why: wrong or missing network interface, egress not all-traffic, any proxy
// variable different (including NO_PROXY exempting more than the metadata
// server), or the CA not mounted from the configured secret at its path.
// Read from each revision itself, since an older revision keeps the settings
// it was deployed with.
export async function networkProblems(context, names, { cloud }) {
  const network = context.config.network;
  if (!network) return [];
  const want = networkEnv(network);
  const [secretName, secretVersion] = network.ca.secret.split(":");
  const caDir = path.posix.dirname(network.ca.path);
  const caFile = path.posix.basename(network.ca.path);
  const problems = [];
  for (const name of names) {
    const revision = await cloud(["run", "revisions", "describe", name]);
    const why = [];
    const annotations = revision.metadata?.annotations ?? {};
    let interfaces = [];
    try { interfaces = JSON.parse(annotations["run.googleapis.com/network-interfaces"] ?? "[]"); } catch { interfaces = []; }
    const nic = interfaces[0];
    if (!nic || nic.network !== network.network || nic.subnetwork !== network.subnet ||
        !network.tags.every(t => (nic.tags ?? []).includes(t))) why.push("network");
    if (annotations["run.googleapis.com/vpc-access-egress"] !== "all-traffic") why.push("egress");
    const container = revision.spec?.containers?.[0];
    const env = Object.fromEntries((container?.env ?? []).filter(e => typeof e?.value === "string").map(e => [e.name, e.value]));
    for (const [k, v] of Object.entries(want)) if (env[k] !== v) why.push(k);
    // Any volume carrying the CA, mounted at the CA's directory. A revision built from a
    // template that already had the mount (a second release, or a re-stage) carries the old
    // volume too, unmounted, beside the new one: found in step 3's re-stage of L0000, where
    // taking the first matching volume refused a correctly mounted candidate.
    const volumes = (revision.spec?.volumes ?? []).filter(v => v.secret?.secretName === secretName &&
      (v.secret.items ?? []).some(i => i.path === caFile && i.key === secretVersion));
    const mounted = volumes.some(volume => (container?.volumeMounts ?? []).some(m => m.name === volume.name && m.mountPath === caDir));
    if (!mounted) why.push("ca");
    if (why.length) problems.push({ revision: name, problems: why });
  }
  return problems;
}
const describeNetwork = problems => problems.map(p => `${p.revision} (${p.problems.join(", ")})`).join(", ");

// What's wrong with a revision's PINNED_SECRETS: it must be a plain value
// equal to deploy.json's map (`{}` for a service without secrets, so a map
// left by an earlier release is refused), and each variable it names must be
// mounted from the very reference it pins (Cloud Run's
// valueFrom.secretKeyRef { name, key }). Returns problem strings; empty when
// it holds.
export async function pinnedSecretsProblems(context, name, { cloud }) {
  const config = context.config;
  const revision = await cloud(["run", "revisions", "describe", name]);
  const containers = revision.spec?.containers;
  if (!Array.isArray(containers) || containers.length === 0) return ["has no readable environment"];
  const problems = [];
  const expected = pinnedSecretsValue(config);
  for (const [index, container] of containers.entries()) {
    const env = container.env ?? [];
    const entry = env.find(e => e?.name === PINNED_SECRETS);
    const where = containers.length > 1 ? ` (container ${index})` : "";
    if (!entry || typeof entry.value !== "string") {
      problems.push(`has no ${PINNED_SECRETS} value${where}`);
      continue;
    }
    if (entry.value !== expected) problems.push(`has a ${PINNED_SECRETS} that isn't deploy.json's${where}`);
    let map;
    try {
      map = JSON.parse(entry.value);
    } catch {
      problems.push(`has an unreadable ${PINNED_SECRETS}${where}`);
      continue;
    }
    for (const [variable, ref] of Object.entries(map ?? {})) {
      const mount = env.find(e => e?.name === variable)?.valueFrom?.secretKeyRef;
      const actual = mount ? `${mount.name}:${mount.key}` : null;
      if (actual !== ref) problems.push(`mounts ${variable} from ${actual ?? "no secret"}, not the pinned ${ref}${where}`);
    }
  }
  return problems;
}

// The revisions among `names` that carry a variable in `forbiddenEnv`, set
// to anything (a value or a secret reference) in any container, or whose
// environment can't be read. Read from each revision itself: an older
// revision keeps the variables it was made with, whatever its commit, so this
// applies to every reachable revision, not only those past a milestone.
export async function forbiddenEnvProblems(context, names, { cloud }) {
  const forbidden = context.config.forbiddenEnv ?? [];
  if (!forbidden.length) return [];
  const problems = [];
  for (const name of names) {
    const revision = await cloud(["run", "revisions", "describe", name]);
    const containers = revision.spec?.containers;
    if (!Array.isArray(containers) || containers.length === 0) {
      problems.push({ revision: name, problem: "unreadable" });
      continue;
    }
    const carried = forbidden.filter(v => containers.some(c => (c.env ?? []).some(e => e?.name === v)));
    if (carried.length) problems.push({ revision: name, problem: "forbidden", env: carried });
  }
  return problems;
}
const describeForbidden = problems => problems.map(p =>
  `${p.revision} ${p.problem === "unreadable" ? "has no readable environment" : `carries forbidden ${p.env.join(", ")}`}`).join("; ");

// The version of an agreement's secret a revision mounts as its variable
// (installation boundary, I-1), read from the mount itself
// (valueFrom.secretKeyRef), which is what the service reads: a revision made
// before PINNED_SECRETS (decision A) is read the same way. "<secret>:<key>",
// or why there is none: "no mount", "unreadable", or "containers disagree".
export function mountedReference(revision, { variable }) {
  const containers = revision?.spec?.containers;
  if (!Array.isArray(containers) || containers.length === 0) return "unreadable";
  const found = new Set(containers.map(c => {
    const ref = (c.env ?? []).find(e => e?.name === variable)?.valueFrom?.secretKeyRef;
    return ref ? `${ref.name}:${ref.key}` : "no mount";
  }));
  return found.size === 1 ? [...found][0] : "containers disagree";
}

// Every reachable revision, serving or tagged, of every member of each of this
// service's agreements, that doesn't mount the agreed version: the services
// pinned in deploy.json (which loadConfig holds to one version) and the
// versions their reachable revisions run must not differ (I-1). During a
// coordinated rollout this is expected, and reported, until the last member
// is released and older tags retired.
export async function agreementProblems(context, { cloud }) {
  const problems = [];
  for (const agreement of context.agreements ?? []) {
    const expected = `${agreement.secret}:${agreement.version}`;
    for (const member of agreement.members) {
      const service = await cloud(["run", "services", "describe", member.cloudService]);
      for (const name of reachableRevisions(service)) {
        const runs = mountedReference(await cloud(["run", "revisions", "describe", name]), agreement);
        if (runs !== expected) problems.push({ service: member.service, revision: name, variable: agreement.variable, expected, runs });
      }
    }
  }
  return problems;
}
export const describeAgreements = problems => problems.map(p =>
  `${p.service} ${p.revision} runs ${p.variable} from ${p.runs}, not the agreed ${p.expected}`).join("; ");

// Every revision a service's traffic can reach: serving, or kept by a tag.
export const reachableRevisions = service => [...new Set((service.status?.traffic || []).map(t => t.revisionName).filter(Boolean))];

// Cross-service requirements (`requires`, resolved by loadConfig into
// context.requires): each reachable revision of each required service, serving
// or tagged, must meet the named milestone by the same provenance test as
// `baselines`. Returns the unmet ones, with the revisions below them.
export async function requirementProblems(context, { cloud, git }) {
  const problems = [];
  for (const r of context.requires ?? []) {
    const service = await cloud(["run", "services", "describe", r.cloudService]);
    const below = [];
    for (const name of reachableRevisions(service)) {
      if (!(await meetsMilestone(git, await provenanceOf(cloud, name), r.commit))) below.push(name);
    }
    if (below.length) problems.push({ service: r.service, milestone: r.milestone, below });
  }
  return problems;
}
const describeRequirements = problems => problems.map(p =>
  `Requires ${p.service} at its ${p.milestone} milestone, but ${p.below.join(", ")} ${p.below.length === 1 ? "is" : "are"} reachable below it`).join("; ");

// The other direction (context.requiredBy): revisions of this service, among
// `names`, below a milestone another service requires of it.
export async function requiredByProblems(context, names, { cloud, git }) {
  const problems = [];
  for (const r of context.requiredBy ?? []) {
    const below = [];
    for (const name of names) {
      if (!(await meetsMilestone(git, await provenanceOf(cloud, name), r.commit))) below.push(name);
    }
    if (below.length) problems.push({ requiredBy: r.service, milestone: r.milestone, below });
  }
  return problems;
}
const describeRequiredBy = problems => problems.map(p =>
  `${p.below.join(", ")} ${p.below.length === 1 ? "is" : "are"} below the ${p.milestone} milestone, which ${p.requiredBy} requires`).join("; ");

// The contract minimum each revision actually runs with (capability plan W4,
// RELEASE-01): `contractMinimum: { env, floor? }` names the variable Policy
// or Broker reads (POLICY_/BROKER_MIN_CONTRACT_VERSION) and, from the
// cutover, the floor. Read from each revision's own environment, since a
// configuration release of the same commit meets every baseline. Returns the
// revisions that fail, with why:
//   unreadable   no container environment, or the value comes from a secret
//   invalid      not 1 or 2 (the service would refuse to start)
//   missing      unset (the service's default, 1) while a floor applies
//   below-floor  set lower than the floor
export async function contractMinimumProblems(context, names, { cloud }) {
  const minimum = context.config.contractMinimum;
  if (!minimum) return [];
  const problems = [];
  for (const name of names) {
    const revision = await cloud(["run", "revisions", "describe", name]);
    const containers = revision.spec?.containers;
    if (!Array.isArray(containers) || containers.length === 0) {
      problems.push({ revision: name, problem: "unreadable" });
      continue;
    }
    const entry = (containers[0].env ?? []).find(e => e?.name === minimum.env);
    if (entry && (entry.valueFrom || typeof entry.value !== "string")) {
      problems.push({ revision: name, problem: "unreadable" });
      continue;
    }
    const value = entry?.value ?? "";
    if (value !== "" && value !== "1" && value !== "2") problems.push({ revision: name, value, problem: "invalid" });
    else if (minimum.floor && value === "") problems.push({ revision: name, problem: "missing" });
    else if (minimum.floor && Number(value) < minimum.floor) problems.push({ revision: name, value, problem: "below-floor" });
  }
  return problems;
}
const describeMinimum = (context, problems) => problems.map(p =>
  `${p.revision} (${context.config.contractMinimum.env} ${p.problem === "missing" ? "unset" : p.problem === "unreadable" ? "unreadable" : `=${p.value}`}${p.problem === "below-floor" ? `, below the floor ${context.config.contractMinimum.floor}` : ""})`).join(", ");

// What must hold before protected execution is switched back on: no tag still
// reaches a non-serving revision (when the service retires tags), and nothing
// serving is below the current milestone. Read-only.
// For a pinnable service, every REACHABLE revision counts, serving or kept by
// its tag (capability plan W4): each must be approved, not mid-retirement,
// support the required contract version, and meet the milestone.
export async function releaseCheck(context, { cloud, git, revisions = undefined }) {
  const { config } = context;
  const service = await cloud(["run", "services", "describe", config.service]);
  const serving = Object.keys(traffic(service));
  const baselines = config.baselines ?? [];
  let pinned = null;
  let keep = [];
  if (config.pinnable) {
    requireValue(revisions, "A pinnable service needs the revisions store");
    const records = await revisions.list();
    pinned = reachableProblems(service, records, { minContractVersion: config.pinnable.minContractVersion ?? 1 });
    keep = retainedTags(service, records);
  }
  const result = {
    service: config.service,
    serving,
    staleTags: config.retireTags ? staleTags(service, keep) : [],
    baseline: baselines.length ? baselines[baselines.length - 1] : null,
    belowBaseline: await belowBaseline(context, pinned ? pinned.reachable : serving, { cloud, git }),
    ...(pinned ? { revisions: pinned } : {}),
    // Every reachable revision, retained tags included.
    ...(config.contractMinimum ? { contractMinimum: await contractMinimumProblems(context, reachableRevisions(service), { cloud }) } : {}),
    // ISOLATE-01: every reachable revision, retained tags included, runs on the network.
    ...(config.network ? { network: await networkProblems(context, reachableRevisions(service), { cloud }) } : {}),
    // Every reachable revision, retained tags included, is free of forbiddenEnv.
    ...(config.forbiddenEnv ? { forbiddenEnv: await forbiddenEnvProblems(context, reachableRevisions(service), { cloud }) } : {}),
    // Each required service's reachable revisions meet the milestone this one needs.
    ...(context.requires?.length ? { requires: await requirementProblems(context, { cloud, git }) } : {}),
    // I-1: every member's reachable revisions mount the agreed version.
    ...(context.agreements?.length ? { agreements: await agreementProblems(context, { cloud }) } : {}),
    // Each reachable revision's own profile binding, read from Cloud Run.
    // Read for every service: a binding stays enforced if profileHealth is removed.
    profiles: await profileBindings(reachableRevisions(service), { cloud }),
  };
  // The template or any reachable binding establishes profile context for
  // every reading. Removing profileHealth cannot make unreadable peers safe.
  const profiled = profileAware(config) || hasProfileEvidence(templateBinding(service)) || result.profiles.some(hasProfileEvidence);
  if (!profiled) delete result.profiles;
  const pinnedOk = !pinned || ["unapproved", "retiring", "retired", "unsupportedContract"].every(k => pinned[k].length === 0);
  const minimumOk = (result.contractMinimum ?? []).length === 0;
  const networkOk = (result.network ?? []).length === 0;
  const forbiddenOk = (result.forbiddenEnv ?? []).length === 0;
  const requiresOk = (result.requires ?? []).length === 0;
  const agreementsOk = (result.agreements ?? []).length === 0;
  const profilesOk = (result.profiles ?? []).every(p => p.state === "bound" || p.state === "none" || (p.state === "unreadable" && !profiled));
  return { ...result, ok: result.staleTags.length === 0 && result.belowBaseline.length === 0 && pinnedOk && minimumOk && networkOk && forbiddenOk && requiresOk && agreementsOk && profilesOk };
}

// Approves an already-released revision of a pinnable service from its
// receipt: for a revision released before the service was pinnable.
// With `staged` (approve --staged), a staged release is approved too, without
// moving traffic: a tagged revision that commands are to pin before it
// serves, such as C6's fault-test compiler (docs/c6-l0176-commands-plan.md §6).
// Its tag is kept like any approved revision's, and the record says it was
// staged. Never implied: a staged receipt without --staged is refused.
export async function approveReleased(context, receipt, { cloud, revisions, staged = false }) {
  const { config } = context;
  requireValue(config.pinnable, `${config.service} is not pinnable`);
  const accepted = staged ? ["staged"] : ["released"];
  requireValue(receipt.service === config.service && accepted.includes(receipt.status),
    `Release ${receipt.id} is not a ${staged ? "staged" : "released"} ${config.service} revision${staged ? "" : " (approve a staged one with --staged)"}`);
  const service = await cloud(["run", "services", "describe", config.service]);
  const record = await revisions.approve({ ...approvalRecord(config, receipt, service), ...(staged ? { staged: true } : {}) });
  return { ...receipt, approval: { ...record, approvedAt: record.approvedAt.toISOString() } };
}

// Rolling back below the current milestone is refused unless
// `allowBelowBaseline`, and even then only after `switchState` (Policy's and
// Broker's own /v1/protected-execution) confirms protected execution is off in
// both. A service that enforces the switch itself is never rolled back below
// its first milestone: older code ignores the switch, so there would be no way
// to keep protected execution off.
/** @param {{ cloud: any, log: any, git?: any, switchState?: () => Promise<{ policy: boolean, broker: boolean }>, allowBelowBaseline?: boolean }} deps */
export async function rollback(context, receipt, deps) {
  const { cloud, log, git, switchState, allowBelowBaseline = false } = deps;
  const { config, environment } = context;
  requireValue(receipt.version === 1 && receipt.project === config.project && receipt.region === config.region && receipt.service === config.service && receipt.environment === environment, "Release receipt does not match the deployment target");
  requireValue(receipt.revision && receipt.previousTraffic, "Receipt has no rollback target");
  const sum = Object.values(receipt.previousTraffic).reduce((a, b) => a + b, 0);
  requireValue(sum === 100 && Object.entries(receipt.previousTraffic).every(([k, v]) => /^[a-z][a-z0-9-]+$/.test(k) && Number.isInteger(v) && v > 0), "Invalid rollback traffic in receipt");
  const current = await cloud(["run", "services", "describe", config.service]);
  requireValue(same(traffic(current), { [receipt.revision]: 100 }), "Traffic no longer belongs exclusively to this release; refusing to overwrite a newer deployment");
  const targets = Object.keys(receipt.previousTraffic);
  // Nor to a revision with other interpreter flags under the same compile
  // generation: it would serve what the current one cached. No override.
  const currentEnv = await revisionEnv(cloud, receipt.revision);
  const flagProblems = [];
  for (const target of targets) flagProblems.push(...flagGenerationProblems(currentEnv, await revisionEnv(cloud, target)));
  requireValue(flagProblems.length === 0,
    `Rollback target ${describeFlagProblems(flagProblems)}; refusing, with no override. Roll forward with a new generation.`);
  // ISOLATE-01: never put traffic back on a revision without the network's
  // controls. No override: roll forward, or back to a controlled revision.
  const uncontrolled = await networkProblems(context, targets, { cloud });
  requireValue(uncontrolled.length === 0,
    `Rollback target ${describeNetwork(uncontrolled)} doesn't run with this service's network controls (ISOLATE-01); refusing, with no override. Roll forward, or roll back to a revision that has them.`);
  // Nor on one carrying a forbidden variable: a revision of the current commit
  // can still carry one from its release's configuration. No override.
  const forbidden = await forbiddenEnvProblems(context, targets, { cloud });
  requireValue(forbidden.length === 0,
    `Rollback target ${describeForbidden(forbidden)} (forbiddenEnv); refusing, with no override. Roll forward, or roll back to a revision without it.`);
  // Nor below a milestone another service requires of this one: that service
  // would fail closed. No override, --below-baseline included.
  const required = await requiredByProblems(context, targets, { cloud, git });
  requireValue(required.length === 0,
    `Rollback target ${describeRequiredBy(required)}; refusing, with no override. Roll forward; the requirement stays until ${[...new Set(required.map(p => p.requiredBy))].join(", ")}'s requires entry is removed from deploy.json, once no reachable revision of it needs the milestone.`);
  // Nor below a floor (B5's D2b): the first release that understands command
  // records. Rolling the service below it would drop command handling, and
  // with it the record of commands already run. No override, --below-baseline
  // included: activation and rollback are flag flips above the floor.
  const floors = await belowFloors(context, targets, { cloud, git });
  requireValue(floors.length === 0,
    `Rollback target ${floors.map(f => `${f.revision} is below the ${f.milestone} floor`).join("; ")}; refusing, with no override. Turn the language's flags off by a forward release instead.`);
  const below = await belowBaseline(context, targets, { cloud, git });
  // A configuration rollback from the same commit meets every baseline, but
  // can lower the contract minimum: guarded the same way.
  const belowFloor = await contractMinimumProblems(context, targets, { cloud });
  if (belowFloor.length) {
    requireValue(allowBelowBaseline,
      `Rollback target ${describeMinimum(context, belowFloor)} doesn't keep the contract minimum. ` +
      "Pass --below-baseline only with protected execution switched off; it cannot be switched back on until every reachable revision keeps it again.");
  }
  if (below.length) {
    const baselines = config.baselines;
    const milestone = baselines[baselines.length - 1].milestone;
    requireValue(allowBelowBaseline,
      `Rollback target ${below.join(", ")} is below the ${milestone} milestone. ` +
      "Pass --below-baseline only with protected execution switched off; it cannot be switched back on until the service meets the milestone again.");
    if (config.enforcesSwitch) {
      const beforeSwitch = await belowBaseline(context, targets, { cloud, git }, "first");
      requireValue(beforeSwitch.length === 0,
        `Rollback target ${beforeSwitch.join(", ")} predates the ${baselines[0].milestone} milestone, whose code honours the protected-execution switch; refusing, since nothing could keep protected execution off. Roll forward instead.`);
    }
  }
  if (below.length || belowFloor.length) {
    requireValue(typeof switchState === "function", "Cannot verify that protected execution is off");
    const state = await switchState();
    requireValue(state.policy === false && state.broker === false,
      `Protected execution must be off before rolling back below a milestone or the contract minimum (policy ${state.policy ? "on" : "off"}, broker ${state.broker ? "on" : "off"})`);
  }
  // Each target keeps its own profile binding, whatever deploy.json pins or
  // names today (no fetch). Read for every service, so removing profileHealth
  // doesn't stop it: a partial binding is always refused, with no override,
  // and an unreadable environment wherever profiles are in play. A target
  // released before profiles has none.
  const bindings = {};
  // Read the entire set before deciding whether the legacy exception applies:
  // the current revision, template or any target can establish profile context.
  const readings = await profileBindings([...new Set([receipt.revision, ...targets])], { cloud });
  const profiled = profileAware(config) || receipt.profile !== undefined || hasProfileEvidence(templateBinding(current)) || readings.some(hasProfileEvidence);
  for (const target of targets) {
    const found = readings.find(r => r.revision === target);
    requireValue(found.state !== "partial", `Rollback target ${target} has a partial profile binding (${found.present?.join(", ")}); refusing, with no override. Roll forward instead.`);
    requireValue(found.state !== "unreadable" || !profiled, `Rollback target ${target} has an unreadable environment; refusing, with no override. Roll forward instead.`);
    if (found.state !== "unreadable") bindings[target] = found.binding;
  }
  const recordBindings = profiled;
  log(`Restoring traffic to ${pairs(receipt.previousTraffic)}…`);
  await cloud(["run", "services", "update-traffic", config.service, `--to-revisions=${pairs(receipt.previousTraffic)}`]);
  const final = await cloud(["run", "services", "describe", config.service]);
  requireValue(same(traffic(final), receipt.previousTraffic), "Rollback traffic could not be verified");
  return {
    ...receipt,
    status: "rolled-back",
    rolledBackAt: new Date().toISOString(),
    ...(recordBindings ? { rolledBackToProfiles: bindings } : {}),
    ...(below.length ? { rolledBackBelowBaseline: below } : {}),
    ...(belowFloor.length ? { rolledBackBelowContractMinimum: belowFloor } : {}),
  };
}

// The profile binding of each revision in `names` (profile.js, revisionBinding).
export async function profileBindings(names, { cloud }) {
  const out = [];
  for (const name of names) {
    const found = revisionBinding(await cloud(["run", "revisions", "describe", name]));
    out.push({ revision: name, ...found, binding: found.binding ?? null });
  }
  return out;
}

export async function readReceipt(root, id) {
  return JSON.parse(await readFile(path.join(root, ".gc-deploy", "releases", `${id}.json`), "utf8"));
}
