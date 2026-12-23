import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, realpath, writeFile, mkdir, rm, symlink, chmod, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { gunzipSync } from "node:zlib";
import { pathToFileURL } from "node:url";
import { parseArgs, loadConfig, SETTINGS } from "../src/config.js";
import { archiveSource, included, snapshot } from "../src/snapshot.js";
import { run, streamOutput } from "../src/process.js";
import { release, rollback, flagGenerationProblems, unmanagedFlagProblems, traffic, buildConfig, deployArgs, smokeCheck, verifyCandidate, waitForBuild, staleTags, retireTags, meetsMilestone, belowBaseline, releaseCheck, approveReleased, networkProblems, networkEnv, METADATA_ONLY, NETWORK_ENV, forbiddenEnvProblems, promote, networkHash, pinnedSecretsValue, pinnedSecretsProblems, agreementProblems, mountedReference } from "../src/release.js";
import { createRevisionClient, decodeFields, encodeFields, reachableProblems, retainedTags } from "../src/revisions.js";
import { bindingEnv, bindingLabel, revisionBinding } from "../src/profile.js";

const digest = `sha256:${"a".repeat(64)}`;
const config = {
  service: "api",
  project: "graffiticode",
  region: "us-central1",
  access: "public",
  port: 3100,
  runtimeServiceAccount: "api-run@graffiticode.iam.gserviceaccount.com",
  buildServiceAccount: "build@graffiticode.iam.gserviceaccount.com",
  image: "us-central1-docker.pkg.dev/graffiticode/services/api",
  dockerfile: "Dockerfile",
  steps: [{ name: "node:22", entrypoint: "npm", args: ["ci"] }],
  env: { AUTH_URL: "https://example.com/a,b" },
  secrets: { KEY: "key:3" },
  smoke: [{ path: "/", status: 200, bodyIncludes: "OK" }],
};
const context = { config, environment: "production", configHash: "config", unresolved: [] };
const source = { commit: "b".repeat(40), sourceHash: "source", dirty: false, archive: "/tmp/archive.tar.gz", files: ["Dockerfile"] };
const oldService = () => ({
  metadata: { generation: 1 },
  spec: { template: { spec: { serviceAccountName: config.runtimeServiceAccount } } },
  status: {
    latestReadyRevisionName: "api-old", url: "https://api-example.run.app", traffic: [{ revisionName: "api-old", percent: 100 }],
  }
});

/**
 * @param {any} t
 * @param {{ buildFailure?: boolean, smokeFailure?: boolean, drift?: number, promotionFailure?: boolean, tags?: string[], tagFailure?: boolean, imageTagFailure?: boolean }} [options]
 */
async function harness(t, { buildFailure, smokeFailure, drift, promotionFailure, tags = [], tagFailure, imageTagFailure } = {}) {
  const temp = await mkdtemp(path.join(tmpdir(), "deploy-test-"));
  t.after(() => rm(temp, { recursive: true, force: true }));
  /** @type {any} */
  const service = oldService();
  // Tags left by earlier releases, on revisions that no longer serve.
  for (const tag of tags) service.status.traffic.push({ tag, revisionName: `api-${tag}`, url: `https://${tag}---api-example.run.app` });
  let build;
  let receipt;
  let described = 0;
  // Revisions' labels, as `run revisions describe` reports them. api-old was
  // not made by this CLI.
  /** @type {Map<string, any>} */
  const revisions = new Map([["api-old", { metadata: { labels: {} } }]]);
  // The service template's environment: like Cloud Run, --update-env-vars
  // merges into it, and each new revision runs with the result.
  const templateEnv = {};
  // Its secret-mounted variables: --update-secrets adds to them, and
  // --remove-secrets removes, as Cloud Run does.
  const templateSecrets = {};
  const calls = [];
  const cloud = async args => {
    calls.push(args);
    if (args[0] === "iam") return {};
    if (args[0] === "secrets") return { state: "ENABLED" };
    if (args[0] === "artifacts") {
      if (imageTagFailure) throw new Error("tag add denied");
      return "";
    }
    if (args.includes("get-iam-policy")) return { bindings: [{ role: "roles/run.invoker", members: ["allUsers"] }] };
    if (args[0] === "builds") {
      if (args[1] === "submit") {
        build = JSON.parse(await readFile(args.find(a => a.startsWith("--config=")).slice(9), "utf8"));
        return { id: "build-1" };
      }
      if (args[1] === "log") return "";
      return { status: buildFailure ? "FAILURE" : "SUCCESS", results: { images: [{ name: build.images[0], digest }] } };
    }
    if (args[1] === "deploy") {
      const id = args.find(a => a.startsWith("--tag=")).slice(6);
      const labels = Object.fromEntries(args.find(a => a.startsWith("--labels=")).slice(9).split(",").map(kv => kv.split("=")));
      const update = args.find(a => a.startsWith("--update-env-vars="))?.slice(18);
      if (update) {
        const [, delimiter, rest] = update.match(/^\^([^^]+)\^(.*)$/);
        for (const kv of rest.split(delimiter)) {
          const at = kv.indexOf("=");
          templateEnv[kv.slice(0, at)] = kv.slice(at + 1);
        }
      }
      for (const name of (args.find(a => a.startsWith("--remove-env-vars="))?.slice(18) ?? "").split(",").filter(Boolean)) delete templateEnv[name];
      // Like Cloud Run: network flags become the revision's annotations, and a
      // secret keyed by a path is mounted as a file there.
      const flag = name => args.find(a => a.startsWith(`--${name}=`))?.slice(name.length + 3);
      const annotations = {};
      if (flag("network")) {
        annotations["run.googleapis.com/network-interfaces"] = JSON.stringify([{ network: flag("network"), subnetwork: flag("subnet"), tags: flag("network-tags").split(",") }]);
        annotations["run.googleapis.com/vpc-access-egress"] = flag("vpc-egress");
      }
      const volumes = [];
      const volumeMounts = [];
      for (const kv of (flag("update-secrets") ?? "").split(",").filter(Boolean)) {
        const [key, ref] = kv.split("=");
        if (!key.startsWith("/")) {
          templateSecrets[key] = ref;
          continue;
        }
        const [secretName, version] = ref.split(":");
        const name = `secret-${volumes.length}`;
        volumes.push({ name, secret: { secretName, items: [{ key: version, path: path.posix.basename(key) }] } });
        volumeMounts.push({ name, mountPath: path.posix.dirname(key) });
      }
      for (const name of (flag("remove-secrets") ?? "").split(",").filter(Boolean)) delete templateSecrets[name];
      const secretEnv = Object.entries(templateSecrets).map(([name, ref]) => {
        const [secretName, key] = ref.split(":");
        return { name, valueFrom: { secretKeyRef: { name: secretName, key } } };
      });
      revisions.set(`api-${id}`, {
        metadata: { labels, annotations },
        spec: { volumes, containers: [{ env: [...Object.entries(templateEnv).map(([name, value]) => ({ name, value })), ...secretEnv], volumeMounts }] },
      });
      service.metadata.generation++;
      service.status.latestReadyRevisionName = `api-${id}`;
      service.status.traffic.push({ tag: id, revisionName: `api-${id}`, url: `https://${id}---api-example.run.app` });
      return {};
    }
    if (args[1] === "revisions" && args[2] === "describe") return structuredClone(revisions.get(args[3]) ?? { metadata: {} });
    if (args.includes("update-traffic")) {
      const remove = args.find(a => a.startsWith("--remove-tags="));
      if (remove) {
        if (tagFailure) throw new Error("tag update failed");
        const gone = remove.slice(14).split(",");
        service.status.traffic = service.status.traffic.filter(entry => !gone.includes(entry.tag));
        return {};
      }
      if (promotionFailure) throw new Error("promotion response lost");
      const targets = args.find(a => a.startsWith("--to-revisions=")).slice(15);
      // Like Cloud Run, promotion keeps every tag and moves only the percentages.
      service.status.traffic = [
        ...service.status.traffic.filter(entry => entry.tag).map(({ percent, ...entry }) => entry),
        ...targets.split(",").map(target => {
          const [revisionName, percent] = target.split("=");
          return { revisionName, percent: Number(percent) };
        })
      ];
      return {};
    }
    described++;
    if (drift === described) service.metadata.generation++;
    return structuredClone(service);
  };
  const deps = { temp, cloud, log: () => {}, save: async r => { receipt = structuredClone(r); }, smoke: async () => { if (smokeFailure) throw new Error("smoke failed"); } };
  return { deps, calls, revisions, getReceipt: () => receipt, getBuild: () => build };
}

test("argument parsing rejects ambiguity and missing values", () => {
  assert.deepEqual(parseArgs(["broker", "--plan"]), { command: "deploy", env: "production", config: "deploy.json", service: "broker", plan: true });
  assert.throws(() => parseArgs(["--wat"]), /Unknown/);
  assert.throws(() => parseArgs(["--env", "--plan"]), /requires a value/);
  assert.throws(() => parseArgs(["rollback", "api", "--release", "../oops"]), /requires --release/);
});

test("configuration resolves environment inputs and rejects latest secret versions", async t => {
  const root = await mkdtemp(path.join(tmpdir(), "deploy-config-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  // eslint-disable-next-line no-template-curly-in-string
  const raw = { version: 1, environments: { production: { project: "graffiticode", region: "us-central1" } }, services: { api: { ...config, secrets: { KEY: "key:${KEY_VERSION}" } } } };
  await writeFile(path.join(root, "deploy.json"), JSON.stringify(raw));
  const options = parseArgs(["--plan"]);
  const missing = await loadConfig(options, root, {});
  assert.deepEqual(missing.unresolved, ["KEY_VERSION"]);
  assert.equal((await loadConfig(options, root, { KEY_VERSION: "7" })).config.secrets.KEY, "key:7");
  await assert.rejects(loadConfig(options, root, { KEY_VERSION: "latest" }), /numbered version/);
});

test("build publishes with provenance and never deploys; deploy preserves unmanaged configuration", () => {
  const build = buildConfig(config, "image:release");
  assert.equal(build.options.requestedVerifyOption, "VERIFIED");
  assert.ok(!JSON.stringify(build.steps).includes("\"push\""));
  assert.ok(!JSON.stringify(build.steps).includes("\"deploy\""));
  const args = deployArgs(config, { id: "release", commit: source.commit, image: `image@${digest}` });
  assert.ok(args.includes("--no-traffic"));
  // The revision's identity rides with its configuration (capability plan W4).
  assert.ok(args.includes(`--update-env-vars=^|^AUTH_URL=https://example.com/a,b|GC_RELEASE=release|GC_IMAGE_DIGEST=${digest}|PINNED_SECRETS={"KEY":"key:3"}`));
  assert.ok(!args.some(a => a.startsWith("--set-") || a.includes("allow-unauthenticated")));
  assert.ok(!args.some(a => a.startsWith("--remove-secrets")));
});

test("build timeout and machine type default, and a service's build setting overrides them", async t => {
  const plain = buildConfig(config, "image:release");
  assert.equal(plain.timeout, "1800s");
  assert.equal(plain.options.machineType, undefined);
  const sized = buildConfig({ ...config, build: { timeoutSeconds: 3600, machineType: "E2_HIGHCPU_8" } }, "image:release");
  assert.equal(sized.timeout, "3600s");
  assert.equal(sized.options.machineType, "E2_HIGHCPU_8");
  assert.equal(sized.options.requestedVerifyOption, "VERIFIED");
  const root = await mkdtemp(path.join(tmpdir(), "deploy-build-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const load = build => writeFile(path.join(root, "deploy.json"), JSON.stringify({
    version: 1, environments: { production: { project: "graffiticode", region: "us-central1" } }, services: { api: { ...config, build } }
  })).then(() => loadConfig(parseArgs(["--plan"]), root, {}));
  assert.deepEqual((await load({ timeoutSeconds: 3600, machineType: "E2_HIGHCPU_8" })).config.build, { timeoutSeconds: 3600, machineType: "E2_HIGHCPU_8" });
  await assert.rejects(load({ timeoutSeconds: 30 }), /timeoutSeconds must be an integer from 600 to 7200/);
  await assert.rejects(load({ timeoutSeconds: "3600" }), /timeoutSeconds must be an integer/);
  await assert.rejects(load({ machineType: "E2_HIGHCPU_64" }), /machineType must be one of/);
  await assert.rejects(load({ timeout: 3600 }), /Unknown build setting\(s\): timeout/);
  await assert.rejects(load([]), /build must be an object/);
});

test("deploy removes listed secrets explicitly, and refuses a secret both mounted and removed", async t => {
  const args = deployArgs({ ...config, removeSecrets: ["OLD_KEY", "OTHER"] }, { id: "release", commit: source.commit, image: `image@${digest}` });
  assert.ok(args.includes("--remove-secrets=OLD_KEY,OTHER"));
  const root = await mkdtemp(path.join(tmpdir(), "deploy-config-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const write = service => writeFile(path.join(root, "deploy.json"), JSON.stringify({
    version: 1, environments: { production: { project: "graffiticode", region: "us-central1" } }, services: { api: { ...config, ...service } }
  }));
  const options = parseArgs(["--plan"]);
  await write({ removeSecrets: ["OLD_KEY"] });
  assert.deepEqual((await loadConfig(options, root, {})).config.removeSecrets, ["OLD_KEY"]);
  await write({ secrets: { OLD_KEY: "old:1" }, removeSecrets: ["OLD_KEY"] });
  await assert.rejects(loadConfig(options, root, {}), /both mounted and removed/);
  await write({ removeSecrets: [] });
  await assert.rejects(loadConfig(options, root, {}), /removeSecrets/);
  await write({ removeSecrets: ["bad-name"] });
  await assert.rejects(loadConfig(options, root, {}), /removeSecrets/);
});

test("successful release deploys the returned digest and promotes only after verification", async t => {
  const h = await harness(t);
  const receipt = await release(context, source, h.deps);
  assert.equal(receipt.status, "released");
  assert.equal(receipt.image, `${config.image}@${digest}`);
  assert.deepEqual(receipt.previousTraffic, { "api-old": 100 });
  assert.equal(receipt.buildId, "build-1");
  assert.ok(h.calls.find(c => c[1] === "deploy").includes(`--image=${receipt.image}`));
  assert.equal(h.calls.filter(c => c.includes("update-traffic")).length, 1);
  assert.equal(h.getBuild().images.length, 1);
  // The image is tagged serving-<revision> before the revision exists, so the
  // registry's cleanup policy keeps it for as long as it can serve.
  const tagAt = h.calls.findIndex(c => c[0] === "artifacts");
  assert.deepEqual(h.calls[tagAt], ["artifacts", "docker", "tags", "add", receipt.image, `${config.image}:serving-${receipt.revision}`]);
  assert.ok(tagAt < h.calls.findIndex(c => c[1] === "deploy"));
  assert.equal(receipt.imageTag, `${config.image}:serving-${receipt.revision}`);
  const reverted = await rollback(context, receipt, h.deps);
  assert.equal(reverted.status, "rolled-back");
});

for (const [label, settings, message, mayDeploy] of [
  ["failed build", { buildFailure: true }, /FAILURE/, false],
  ["failed smoke", { smokeFailure: true }, /smoke failed/, true],
  ["drift during build", { drift: 2 }, /changed during build/, false],
  ["drift during verification", { drift: 4 }, /changed during verification/, true],
  ["failed image tag", { imageTagFailure: true }, /tag add denied/, false],
]) {
  test(`${label} never promotes traffic`, async t => {
    const h = await harness(t, /** @type {any} */ (settings));
    // @ts-expect-error TS-MIGRATE: test double or fixture does not match the type checkJs infers for the real dependency
    await assert.rejects(release(context, source, h.deps), message);
    assert.ok(!h.calls.some(c => c.includes("update-traffic")));
    assert.equal(h.calls.some(c => c[1] === "deploy"), mayDeploy);
    assert.equal(h.getReceipt().status, "failed");
  });
}

test("ambiguous promotion failure retains a receipt with its revision and previous traffic", async t => {
  const h = await harness(t, { promotionFailure: true });
  await assert.rejects(release(context, source, h.deps), /response lost/);
  assert.equal(h.getReceipt().failedAt, "promoting");
  assert.ok(h.getReceipt().revision);
  assert.deepEqual(h.getReceipt().previousTraffic, { "api-old": 100 });
});

test("unresolved prerequisites fail before cloud calls", async t => {
  const h = await harness(t);
  await assert.rejects(release({ ...context, unresolved: ["ACCOUNT"] }, source, h.deps), /ACCOUNT/);
  await assert.rejects(release({ ...context, config: { ...config, blocked: "IAM review" } }, source, h.deps), /IAM review/);
  assert.equal(h.calls.length, 0);
});

test("rollback refuses other targets and newer traffic", async t => {
  const h = await harness(t);
  const receipt = await release(context, source, h.deps);
  await assert.rejects(rollback(context, { ...receipt, project: "other" }, h.deps), /does not match/);
  await assert.rejects(rollback(context, { ...receipt, revision: "api-stale" }, h.deps), /newer deployment/);
});

test("private smoke uses the service audience and candidate URL without following redirects", async () => {
  const service = oldService();
  // @ts-expect-error TS-MIGRATE: test double or fixture does not match the type checkJs infers for the real dependency
  service.status.traffic.push({ tag: "release", revisionName: "api-release", url: "https://release---api-example.run.app" });
  let authArgs;
  await smokeCheck({ ...config, access: "private", smokeServiceAccount: "smoke@example.com" }, service, "release", {
    cloud: async args => { authArgs = args; return "token"; },
    fetch: async (url, options) => {
      // @ts-expect-error TS-MIGRATE: test double or fixture does not match the type checkJs infers for the real dependency
      assert.equal(url.hostname, "release---api-example.run.app");
      assert.equal(options.headers["X-Serverless-Authorization"], "Bearer token");
      assert.equal(options.redirect, "error");
      return new Response("OK");
    },
  });
  // @ts-expect-error TS-MIGRATE: test double or fixture does not match the type checkJs infers for the real dependency
  assert.ok(authArgs.includes("--audiences=https://api-example.run.app"));
  // @ts-expect-error TS-MIGRATE: test double or fixture does not match the type checkJs infers for the real dependency
  await assert.rejects(smokeCheck(config, service, "release", { fetch: async () => new Response("bad", { status: 500 }) }), /got 500/);
});

test("smoke timeoutMs defaults to 30s, is per check, and is bounded", async t => {
  const service = oldService();
  /** @type {any[]} */ (service.status.traffic).push({ tag: "release", revisionName: "api-release", url: "https://release---api-example.run.app" });
  const timeouts = [];
  const realTimeout = AbortSignal.timeout;
  AbortSignal.timeout = ms => { timeouts.push(ms); return realTimeout.call(AbortSignal, ms); };
  t.after(() => { AbortSignal.timeout = realTimeout; });
  const smoke = [{ path: "/", status: 200, timeoutMs: 240000 }, { path: "/health", status: 200 }];
  await smokeCheck({ ...config, smoke }, service, "release", { cloud: async () => "", fetch: async () => new Response("OK") });
  assert.deepEqual(timeouts, [240000, 30000]);

  const root = await mkdtemp(path.join(tmpdir(), "deploy-config-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const write = check => writeFile(path.join(root, "deploy.json"), JSON.stringify({
    version: 1, environments: { production: { project: "graffiticode", region: "us-central1" } }, services: { api: { ...config, smoke: [check] } }
  }));
  const options = parseArgs(["--plan"]);
  await write({ path: "/", status: 200, timeoutMs: 240000 });
  assert.equal((await loadConfig(options, root, {})).config.smoke[0].timeoutMs, 240000);
  for (const timeoutMs of [999, 600001, 1.5, "60000"]) {
    await write({ path: "/", status: 200, timeoutMs });
    await assert.rejects(loadConfig(options, root, {}), /timeoutMs/);
  }
});

test("traffic merges tagged entries and rejects incomplete allocations", () => {
  assert.deepEqual(traffic({ status: { traffic: [{ revisionName: "a", percent: 20 }, { revisionName: "b", percent: 80 }, { revisionName: "a", tag: "old" }] } }), { a: 20, b: 80 });
  assert.throws(() => traffic({ status: { traffic: [] } }), /100%/);
});

/** Entry names from a ustar archive's headers, PAX extension records excluded. @param {Buffer} tar */
function rawTarNames(tar) {
  const names = [];
  for (let at = 0; at + 512 <= tar.length;) {
    const header = tar.subarray(at, at + 512);
    if (header.every(b => b === 0)) break;
    const field = (/** @type {number} */ from, /** @type {number} */ len) => header.subarray(from, from + len).toString("latin1").replace(/\0.*$/s, "");
    const size = parseInt(field(124, 12).trim() || "0", 8);
    const type = field(156, 1);
    const prefix = field(345, 155);
    if (type !== "x" && type !== "g") names.push(prefix ? `${prefix}/${field(0, 100)}` : field(0, 100));
    at += 512 + Math.ceil(size / 512) * 512;
  }
  return names;
}

test("the source archive carries no macOS AppleDouble sidecars", { skip: process.platform !== "darwin" && "macOS tar only" }, async t => {
  const dir = await mkdtemp(path.join(tmpdir(), "deploy-archive-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const source = path.join(dir, "source");
  await mkdir(source);
  await writeFile(path.join(source, "generate.ts"), "export {};\n");
  // An extended attribute is what makes bsdtar emit `._generate.ts`.
  await run("xattr", ["-w", "com.example.test", "1", path.join(source, "generate.ts")]);
  const archive = path.join(dir, "source.tar.gz");
  await archiveSource(source, archive);
  // Read the raw headers: macOS `tar -t` folds AppleDouble entries back into their
  // files and never lists them, so it cannot see the bug this guards against.
  const entries = rawTarNames(gunzipSync(await readFile(archive)));
  assert.ok(entries.some(e => e.endsWith("generate.ts")));
  assert.deepEqual(entries.filter(e => path.basename(e).startsWith("._")), []);
});

test("snapshot excludes credentials, captures dirty files and executable bits, and rejects symlinks", async t => {
  const root = await mkdtemp(path.join(tmpdir(), "deploy-source-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  // @ts-expect-error TS-MIGRATE: test double or fixture does not match the type checkJs infers for the real dependency
  const git = args => run("git", args, { cwd: root });
  await git(["init"]);
  await git(["config", "user.email", "test@example.com"]);
  await git(["config", "user.name", "Test"]);
  await writeFile(path.join(root, "Dockerfile"), "FROM node:22\n");
  await writeFile(path.join(root, ".env"), "secret");
  await writeFile(path.join(root, "server.key"), "secret");
  await writeFile(path.join(root, ".gitignore"), ".gc-deploy/\n");
  await git(["add", "."]);
  await git(["commit", "-m", "fixture"]);
  await mkdir(path.join(root, ".claude", "worktrees"), { recursive: true });
  await writeFile(path.join(root, ".claude", "settings.local.json"), "{}");
  const first = await snapshot(root, config);
  assert.equal(first.dirty, false, "untracked always-excluded paths do not dirty a release");
  t.after(() => rm(first.dir, { recursive: true, force: true }));
  assert.ok(!first.files.includes("server.key"));
  assert.ok(!first.files.includes(".env"));
  await writeFile(path.join(root, "new file.txt"), "dirty");
  await assert.rejects(snapshot(root, config), /uncommitted/);
  const second = await snapshot(root, config, true);
  t.after(() => rm(second.dir, { recursive: true, force: true }));
  assert.notEqual(second.sourceHash, first.sourceHash);
  assert.equal(await readFile(path.join(second.dir, "source", "new file.txt"), "utf8"), "dirty");
  await chmod(path.join(root, "new file.txt"), 0o755);
  const executable = await snapshot(root, config, true);
  t.after(() => rm(executable.dir, { recursive: true, force: true }));
  assert.notEqual(executable.sourceHash, second.sourceHash);
  assert.equal((await stat(path.join(executable.dir, "source", "new file.txt"))).mode & 0o111, 0o111);
  await mkdir(path.join(root, ".gc-deploy"));
  await writeFile(path.join(root, ".gc-deploy", "release.json"), "{}");
  await symlink("Dockerfile", path.join(root, "link"));
  await assert.rejects(snapshot(root, config, true), /symlinks/);
  assert.equal(included("node_modules/foo.js"), false);
  assert.equal(included(".claude/worktrees/agent/link"), false);
  assert.equal(included("docs/readme.md", ["docs"]), false);
  assert.equal(included("languages/l0176/src/a.ts", [], ["languages/l0176", "configs/Dockerfile.l0176.yaml"]), true);
  assert.equal(included("configs/Dockerfile.l0176.yaml", [], ["languages/l0176", "configs/Dockerfile.l0176.yaml"]), true);
  assert.equal(included("languages/l0176x/a.ts", [], ["languages/l0176"]), false);
  assert.equal(included("packages/api/a.js", [], ["languages/l0176"]), false);
  assert.equal(included("languages/l0176/docs/a.md", ["languages/l0176/docs"], ["languages/l0176"]), false);
  assert.equal(included("languages/l0176/.env", [], ["languages/l0176"]), false);
});

test("wrong runtime identity and public invocation on private services fail before building", async t => {
  const h = await harness(t);
  await assert.rejects(release({ ...context, config: { ...config, runtimeServiceAccount: "other@graffiticode.iam.gserviceaccount.com" } }, source, h.deps), /Runtime identity differs/);
  await assert.rejects(release({ ...context, config: { ...config, access: "private" } }, source, h.deps), /invocation policy differs/);
  assert.ok(!h.calls.some(c => c[0] === "builds"));
});

// Installation boundary, decision A: the CLI writes PINNED_SECRETS, and a
// candidate whose map isn't deploy.json's, or whose mounts don't match it,
// never serves.
test("PINNED_SECRETS is deploy.json's secrets, keys sorted, and {} for a service without any", () => {
  const withTwo = { ...config, secrets: { ZED: "zed:2", ALPHA: "alpha:1" } };
  assert.equal(pinnedSecretsValue(withTwo), "{\"ALPHA\":\"alpha:1\",\"ZED\":\"zed:2\"}");
  const args = deployArgs(withTwo, { id: "release", commit: source.commit, image: `image@${digest}` });
  assert.ok(args.find(a => a.startsWith("--update-env-vars=")).endsWith("|PINNED_SECRETS={\"ALPHA\":\"alpha:1\",\"ZED\":\"zed:2\"}"));
  for (const secrets of [undefined, {}]) {
    const none = deployArgs({ ...config, secrets }, { id: "release", commit: source.commit, image: `image@${digest}` });
    assert.ok(none.find(a => a.startsWith("--update-env-vars=")).endsWith("|PINNED_SECRETS={}"), JSON.stringify(secrets));
  }
});

test("deploy.json can't set, remove or forbid PINNED_SECRETS", async t => {
  const root = await mkdtemp(path.join(tmpdir(), "deploy-config-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const write = service => writeFile(path.join(root, "deploy.json"), JSON.stringify({
    version: 1, environments: { production: { project: "graffiticode", region: "us-central1" } }, services: { api: { ...config, ...service } }
  }));
  const options = parseArgs(["--plan"]);
  for (const service of [
    { env: { ...config.env, PINNED_SECRETS: "{}" } },
    { secrets: { ...config.secrets, PINNED_SECRETS: "pinned:1" } },
    { removeEnv: ["PINNED_SECRETS"] },
    { forbiddenEnv: ["PINNED_SECRETS"] },
  ]) {
    await write(service);
    await assert.rejects(loadConfig(options, root), /PINNED_SECRETS is set by the deploy CLI/, JSON.stringify(service));
  }
});

test("a released candidate carries PINNED_SECRETS matching its mounts; an inherited extra mount isn't pinned and doesn't block it", async t => {
  const h = await harness(t);
  // A secret an earlier release mounted stays on the template (--update-secrets only adds).
  await h.deps.cloud(["run", "deploy", "api", "--tag=earlier", "--labels=gc-release=earlier", "--update-secrets=OLD_KEY=old:1"]);
  const receipt = await release(context, source, h.deps);
  assert.equal(receipt.status, "released");
  const env = (await h.deps.cloud(["run", "revisions", "describe", receipt.revision])).spec.containers[0].env;
  assert.equal(env.find(e => e.name === "PINNED_SECRETS").value, "{\"KEY\":\"key:3\"}");
  assert.deepEqual(env.find(e => e.name === "KEY").valueFrom.secretKeyRef, { name: "key", key: "3" });
  assert.ok(env.some(e => e.name === "OLD_KEY"));
  assert.deepEqual(await pinnedSecretsProblems(context, receipt.revision, h.deps), []);
});

// Review of #581: removing the last secret must not leave the earlier map
// trusted. The next release overwrites it with {}, which pins nothing, so the
// mount the template keeps can't be resolved through the map; a candidate
// still carrying the earlier map is refused.
test("removing the last secret overwrites PINNED_SECRETS with {}; the kept mount is no longer pinned", async t => {
  const h = await harness(t);
  const envOf = async revision => (await h.deps.cloud(["run", "revisions", "describe", revision])).spec.containers[0].env;
  const first = await release(context, source, h.deps);
  assert.equal((await envOf(first.revision)).find(e => e.name === "PINNED_SECRETS").value, "{\"KEY\":\"key:3\"}");
  const bare = { ...context, config: { ...config, secrets: undefined } };
  const second = await release(bare, source, h.deps);
  assert.equal(second.status, "released");
  const env = await envOf(second.revision);
  assert.equal(env.find(e => e.name === "PINNED_SECRETS").value, "{}");
  // The template still mounts KEY (no removeSecrets), but nothing pins key:3.
  assert.deepEqual(env.find(e => e.name === "KEY").valueFrom.secretKeyRef, { name: "key", key: "3" });
  assert.ok(!Object.values(JSON.parse(env.find(e => e.name === "PINNED_SECRETS").value)).includes("key:3"));
  assert.deepEqual(await pinnedSecretsProblems(bare, second.revision, h.deps), []);
});

test("after the last secret is removed, a candidate still carrying the earlier map, or none, is never promoted", async t => {
  /** @type {Array<[string, (env: any[]) => any[], RegExp]>} */
  const cases = [
    ["the earlier map", env => env.map(e => (e.name === "PINNED_SECRETS" ? { ...e, value: "{\"KEY\":\"key:3\"}" } : e)), /PINNED_SECRETS that isn't deploy.json's/],
    ["no map", env => env.filter(e => e.name !== "PINNED_SECRETS"), /has no PINNED_SECRETS value/],
  ];
  for (const [label, tamper, message] of cases) {
    const h = await harness(t);
    await release(context, source, h.deps);
    const original = h.deps.cloud;
    const before = h.calls.length;
    h.deps.cloud = async args => {
      const answer = await original(args);
      if (args[1] === "revisions" && args[2] === "describe" && answer?.spec?.containers) {
        answer.spec.containers[0].env = tamper(answer.spec.containers[0].env);
      }
      return answer;
    };
    await assert.rejects(release({ ...context, config: { ...config, secrets: undefined } }, source, /** @type {any} */ (h.deps)), message, label);
    assert.ok(!h.calls.slice(before).some(c => c.includes("update-traffic") && c.some(a => a.startsWith("--to-revisions="))), label);
  }
});

/** @type {Array<[string, (env: any[]) => any[], RegExp]>} */
const pinnedTampers = [
  ["a map that isn't deploy.json's", env => env.map(e => (e.name === "PINNED_SECRETS" ? { ...e, value: "{\"KEY\":\"key:2\"}" } : e)), /PINNED_SECRETS that isn't deploy.json's/],
  ["a variable mounted from another version", env => env.map(e => (e.name === "KEY" ? { ...e, valueFrom: { secretKeyRef: { name: "key", key: "2" } } } : e)), /mounts KEY from key:2, not the pinned key:3/],
  ["a pinned variable that isn't mounted", env => env.filter(e => e.name !== "KEY"), /mounts KEY from no secret, not the pinned key:3/],
  ["a pinned variable set as a plain value", env => env.map(e => (e.name === "KEY" ? { name: "KEY", value: "a-value" } : e)), /mounts KEY from no secret/],
  ["no PINNED_SECRETS at all", env => env.filter(e => e.name !== "PINNED_SECRETS"), /has no PINNED_SECRETS value/],
  ["PINNED_SECRETS from a secret", env => env.map(e => (e.name === "PINNED_SECRETS" ? { name: e.name, valueFrom: { secretKeyRef: { name: "x", key: "1" } } } : e)), /has no PINNED_SECRETS value/],
];
for (const [label, tamper, message] of pinnedTampers) {
  test(`a candidate with ${label} is never promoted`, async t => {
    const h = await harness(t);
    const original = h.deps.cloud;
    h.deps.cloud = async args => {
      const answer = await original(args);
      if (args[1] === "revisions" && args[2] === "describe" && args[3] !== "api-old" && answer?.spec?.containers) {
        answer.spec.containers[0].env = tamper(answer.spec.containers[0].env);
      }
      return answer;
    };
    await assert.rejects(release(context, source, /** @type {any} */ (h.deps)), message);
    assert.ok(!h.calls.some(c => c.includes("update-traffic") && c.some(a => a.startsWith("--to-revisions="))));
  });
}

test("disabled secret versions fail before source upload", async t => {
  const h = await harness(t);
  const original = h.deps.cloud;
  h.deps.cloud = async args => args[0] === "secrets" ? { state: "DISABLED" } : original(args);
  await assert.rejects(release(context, source, h.deps), /not enabled/);
  assert.ok(!h.calls.some(c => c[0] === "builds"));
});

// A snapshot directory holding a verify module, as snapshot() would leave it.
async function verifySource(t, body) {
  const dir = await mkdtemp(path.join(tmpdir(), "deploy-verify-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(path.join(dir, "source", "verify"), { recursive: true });
  await writeFile(path.join(dir, "source", "verify", "check.js"), body);
  return { ...source, dir, files: ["Dockerfile", "verify/check.js"] };
}
const verifyContext = { ...context, config: { ...config, verify: { module: "verify/check.js" } } };

test("verify runs the snapshot's module against the candidate before promotion, and records its hash", async t => {
  const body = "export default async ({ candidateUrl, serviceUrl, headers, log }) => log(JSON.stringify({ at: import.meta.url, candidate: candidateUrl.href, serviceUrl, headers }));\n";
  const snapshotSource = await verifySource(t, body);
  const h = await harness(t);
  const logs = [];
  h.deps.log = line => logs.push(line);
  const receipt = await release(verifyContext, snapshotSource, h.deps);
  assert.equal(receipt.status, "released");
  assert.deepEqual(receipt.verify, { module: "verify/check.js", sha256: createHash("sha256").update(body).digest("hex") });
  const seen = JSON.parse(logs.find(line => line.startsWith("{")));
  assert.ok(seen.at.startsWith(pathToFileURL(await realpath(snapshotSource.dir)).href), "module must load from the snapshot");
  assert.equal(seen.candidate, `https://${receipt.id}---api-example.run.app/`);
  assert.equal(seen.serviceUrl, "https://api-example.run.app");
  assert.deepEqual(seen.headers, {});
  const verifiedAt = logs.findIndex(line => line.startsWith("Verifying"));
  assert.ok(verifiedAt >= 0 && verifiedAt < logs.findIndex(line => line.startsWith("Promoting")));
});

test("a failing verify never promotes traffic and leaves the receipt at candidate", async t => {
  const h = await harness(t);
  const snapshotSource = await verifySource(t, "export default async () => { throw new Error(\"expected 403 unknown caller, got 200\"); };\n");
  await assert.rejects(release(verifyContext, snapshotSource, h.deps), /unknown caller, got 200/);
  assert.ok(!h.calls.some(c => c.includes("update-traffic")));
  assert.ok(h.calls.some(c => c[1] === "deploy"));
  assert.equal(h.getReceipt().status, "failed");
  assert.equal(h.getReceipt().failedAt, "candidate");
  assert.ok(h.getReceipt().verify.sha256);
  assert.deepEqual(h.getReceipt().previousTraffic, { "api-old": 100 });
});

test("verify modules must export a function and be in the snapshot", async t => {
  const h = await harness(t);
  await assert.rejects(release(verifyContext, await verifySource(t, "export const nope = 1;\n"), h.deps), /default function/);
  assert.ok(!h.calls.some(c => c.includes("update-traffic")));
  const fresh = await harness(t);
  await assert.rejects(release(verifyContext, { ...(await verifySource(t, "")), files: ["Dockerfile"] }, fresh.deps), /missing from the source snapshot/);
  assert.equal(fresh.calls.length, 0);
});

test("private verify gets the deployer's invocation header, not application credentials", async t => {
  const snapshotSource = await verifySource(t, "export default async ({ headers }) => { if (headers[\"X-Serverless-Authorization\"] !== \"Bearer token\") throw new Error(JSON.stringify(headers)); };\n");
  const service = oldService();
  // @ts-expect-error TS-MIGRATE: test double or fixture does not match the type checkJs infers for the real dependency
  service.status.traffic.push({ tag: "release", revisionName: "api-release", url: "https://release---api-example.run.app" });
  const privateConfig = { ...config, access: "private", smokeServiceAccount: "smoke@example.com", verify: { module: "verify/check.js" } };
  await verifyCandidate(privateConfig, service, "release", snapshotSource, {}, { cloud: async () => "token" });
});

test("verify.module must be a relative .js path", async t => {
  const root = await mkdtemp(path.join(tmpdir(), "deploy-config-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const write = verify => writeFile(path.join(root, "deploy.json"), JSON.stringify({ version: 1, environments: { production: { project: "graffiticode", region: "us-central1" } }, services: { api: { ...config, verify } } }));
  for (const bad of [{ module: "../x.js" }, { module: "/abs/x.js" }, { module: "x.ts" }, "x.js", { path: "x.js" }]) {
    await write(bad);
    await assert.rejects(loadConfig(parseArgs([]), root, {}), /verify.module/);
  }
  await write({ module: "packages/api/verify/index.js" });
  assert.equal((await loadConfig(parseArgs([]), root, {})).config.verify.module, "packages/api/verify/index.js");
});

test("a release with retireTags removes tags on non-serving revisions, keeps its own, and leaves traffic alone", async t => {
  const h = await harness(t, { tags: ["old-1", "old-2"] });
  const receipt = await release({ ...context, config: { ...config, retireTags: true } }, source, h.deps);
  assert.equal(receipt.status, "released");
  assert.deepEqual(receipt.retiredTags, ["old-1", "old-2"]);
  // When the removal was verified (the W4 cutover's T), after the last describe.
  assert.ok(Date.parse(receipt.tagsRetiredAt) >= Date.parse(receipt.createdAt));
  assert.ok(Date.parse(receipt.tagsRetiredAt) <= Date.now());
  assert.equal(h.getReceipt().tagsRetiredAt, receipt.tagsRetiredAt);
  /** @type {any} */
  const final = await h.deps.cloud(["run", "services", "describe", "api"]);
  assert.deepEqual(final.status.traffic.filter(e => e.tag).map(e => e.tag), [receipt.id]);
  assert.deepEqual(traffic(final), { [receipt.revision]: 100 });
});

test("a release without retireTags leaves tags alone", async t => {
  const h = await harness(t, { tags: ["old-1"] });
  const receipt = await release(context, source, h.deps);
  assert.equal(receipt.retiredTags, undefined);
  assert.equal(receipt.tagsRetiredAt, undefined);
  assert.ok(!h.calls.some(c => c.some(a => String(a).startsWith("--remove-tags"))));
});

test("a release stays released when tag retirement fails, and records why", async t => {
  const h = await harness(t, { tags: ["old-1"], tagFailure: true });
  const receipt = await release({ ...context, config: { ...config, retireTags: true } }, source, h.deps);
  assert.equal(receipt.status, "released");
  assert.match(receipt.tagRetirementError, /tag update failed/);
  assert.equal(h.getReceipt().status, "released");
});

test("stale tags are those on revisions that serve nothing; retiring them is verified and idempotent", async t => {
  const service = {
    status: {
      traffic: [
        { revisionName: "api-new", percent: 100 },
        { tag: "new", revisionName: "api-new" },
        { tag: "old", revisionName: "api-old" },
        { tag: "keep-me", revisionName: "api-older" }
      ]
    }
  };
  assert.deepEqual(staleTags(service), ["old", "keep-me"]);
  assert.deepEqual(staleTags(service, ["keep-me"]), ["old"]);
  const h = await harness(t, { tags: ["old-1"] });
  assert.deepEqual(await retireTags(context, h.deps), ["old-1"]);
  assert.deepEqual(await retireTags(context, h.deps), []);
});

test("retire-tags parses as a command, and retireTags must be a boolean", async t => {
  assert.equal(parseArgs(["retire-tags", "policy"]).command, "retire-tags");
  const root = await mkdtemp(path.join(tmpdir(), "deploy-config-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(path.join(root, "deploy.json"), JSON.stringify({
    version: 1, environments: { production: { project: "graffiticode", region: "us-central1" } }, services: { api: { ...config, retireTags: "yes" } }
  }));
  await assert.rejects(loadConfig(parseArgs(["--plan"]), root, {}), /retireTags must be a boolean/);
});

// Commit history for the provenance tests: A <- B <- C, and an unrelated X.
const A = "a".repeat(40);
const B = source.commit;
const C = "c".repeat(40);
const X = "e".repeat(40);
const parents = { [B]: A, [C]: B };
const git = {
  isAncestor: async (base, commit) => {
    for (let at = commit; at; at = parents[at]) if (at === base) return true;
    return false;
  }
};

test("each release labels its revision with its commit and whether the workspace was dirty", () => {
  assert.ok(deployArgs(config, { id: "r1-abc123", commit: B, dirty: false }).includes(`--labels=gc-release=r1-abc123,commit-sha=${B},gc-dirty=false`));
  assert.ok(deployArgs(config, { id: "r1-abc123", commit: B, dirty: true }).some(a => a.endsWith("gc-dirty=true")));
});

test("a revision meets a milestone only if built cleanly from its commit or a descendant", async () => {
  assert.equal(await meetsMilestone(git, { commit: B, dirty: "false" }, B), true);
  assert.equal(await meetsMilestone(git, { commit: C, dirty: "false" }, B), true);
  // Old code redeployed under a new release id: its commit predates the milestone.
  assert.equal(await meetsMilestone(git, { commit: A, dirty: "false" }, B), false);
  assert.equal(await meetsMilestone(git, { commit: X, dirty: "false" }, B), false);
  assert.equal(await meetsMilestone(git, { commit: C, dirty: "true" }, B), false);
  assert.equal(await meetsMilestone(git, { commit: C, dirty: null }, B), false);
  assert.equal(await meetsMilestone(git, { commit: null, dirty: "false" }, B), false);
});

const switchOff = async () => ({ policy: false, broker: false });
const withBaselines = (baselines, extra = {}) => ({ ...context, config: { ...config, baselines, ...extra } });

test("rollback below the current milestone needs --below-baseline and a verified-off switch", async t => {
  const h = await harness(t);
  const receipt = await release(context, source, h.deps);
  const guarded = withBaselines([{ milestone: "W0", commit: B }]);
  await assert.rejects(rollback(guarded, receipt, { ...h.deps, git, switchState: switchOff }), /below the W0 milestone/);
  await assert.rejects(rollback(guarded, receipt, { ...h.deps, git, allowBelowBaseline: true, switchState: async () => ({ policy: false, broker: true }) }), /must be off/);
  await assert.rejects(rollback(guarded, receipt, { ...h.deps, git, allowBelowBaseline: true }), /Cannot verify/);
  const reverted = await rollback(guarded, receipt, { ...h.deps, git, allowBelowBaseline: true, switchState: switchOff });
  assert.deepEqual(reverted.rolledBackBelowBaseline, ["api-old"]);
});

// B5's D2b: a floor is never rolled back below, --below-baseline or not.
test("rollback below a floor is refused with no override", async t => {
  const h = await harness(t);
  const receipt = await release(context, source, h.deps);
  const floored = withBaselines([{ milestone: "W0", commit: A }, { milestone: "B5", commit: B, floor: true }]);
  for (const allowBelowBaseline of [false, true]) {
    await assert.rejects(rollback(floored, receipt, { ...h.deps, git, allowBelowBaseline, switchState: switchOff }), /below the B5 floor; refusing, with no override/);
  }
  // A target that meets the floor rolls back as before.
  const second = await release(context, { ...source, commit: C }, h.deps);
  const third = await release(context, { ...source, commit: C }, h.deps);
  assert.equal((await rollback(withBaselines([{ milestone: "B5", commit: C, floor: true }]), third, { ...h.deps, git })).status, "rolled-back");
  assert.ok(second.revision);
});

// B6 slice 2: Policy's guard is all that keeps a worker that doesn't record
// outputs from owning a recording command, so Policy is never rolled back
// below it (docs/b6-command-repair-plan.md, slice 2).
test("the repository's deploy.json keeps Policy's B6 recording floor", async () => {
  const raw = JSON.parse(await readFile(new URL("../../../deploy.json", import.meta.url), "utf8"));
  const floor = raw.services.policy.baselines.find(b => b.milestone === "B6-recording");
  assert.deepEqual(floor, { milestone: "B6-recording", commit: "d322c227a019abbe10d50108398764aee8e5d2d0", floor: true });
});

// C5 (COMMAND_SCOPES): the env is applied with --update-env-vars, which keeps
// any variable a release doesn't name, so an api entry that doesn't set
// COMMAND_SCOPES must list it in removeEnv, or a revision that once carried
// it would keep running v3 commands. An entry that turns on L0013 commands
// needs it on: without it, Policy never hands that api a v3 command.
test("every api entry in the repository's deploy.json sets COMMAND_SCOPES or removes it, and L0013 commands need it", async () => {
  const raw = JSON.parse(await readFile(new URL("../../../deploy.json", import.meta.url), "utf8"));
  const apis = Object.entries(raw.services).filter(([, s]) => /\/services\/api(-[a-z0-9-]+)?$/.test(s.image ?? ""));
  assert.ok(apis.some(([name]) => name === "api"), "the production api is checked");
  for (const [name, s] of apis) {
    const set = Object.prototype.hasOwnProperty.call(s.env ?? {}, "COMMAND_SCOPES");
    assert.ok(set || (s.removeEnv ?? []).includes("COMMAND_SCOPES"), `${name}: COMMAND_SCOPES is neither set nor in removeEnv`);
    if (s.env?.COMMANDS_L0013 === "on") assert.equal(s.env.COMMAND_SCOPES, "on", `${name}: COMMANDS_L0013=on needs COMMAND_SCOPES=on`);
  }
  // C5d activation step 1 (docs/c5d-snapshot-commands-plan.md): production's L0013 commands
  // come on together with scopes, the interpreter and its compile generation, and only above
  // the C5d-v9 floor (decision 4). D4 (owner decision 2026-12-05, Step 35) then turns L0013's
  // compile bridge off: captures only through POST /command, signed in.
  const api = raw.services.api;
  assert.deepEqual(
    [api.env.COMMANDS_L0013, api.env.COMMAND_SCOPES, api.env.INTERPRETER_L0013, api.env.COMPILE_GENERATION_L0013, api.env.BRIDGE_L0013],
    ["on", "on", "on", "c5d-1", "off"]);
  assert.equal(api.removeEnv, undefined);
  assert.ok(api.baselines.some(b => b.milestone === "C5d-v9" && b.commit === "3b6b4a50d25d5d7ed8f510c51b68483c71202f78" && b.floor === true),
    "the api's L0013 commands need the C5d-v9 floor");
});

// C7 activation (docs/c7-l0000-interpreter-plan.md, D3): L0000's interpreter comes on with
// its own generation, interp-1, never without one; the manifest declares 0000, and the api
// keeps its JSON data-task shape and `use` programs on the legacy path.
test("deploy.json: production interprets L0000 under interp-1", async () => {
  const raw = JSON.parse(await readFile(new URL("../../../deploy.json", import.meta.url), "utf8"));
  const api = raw.services.api;
  assert.deepEqual([api.env.INTERPRETER_L0000, api.env.COMPILE_GENERATION_L0000], ["on", "interp-1"]);
});

// B6 slice 5 (the owner's review of #389): before any repair exists, Policy's
// floor is slice 4's merge, the first Policy that guards and settles repairs.
// Rolling back to slice 3's or slice 2's Policy is refused, with or without
// --below-baseline. The commits are the real ones, in their real order.
const SLICE2 = "d5b0e8ab5c96bd41c27f36a6ad3983169ca29ef1";
const SLICE3 = "0f1483b71bcf5cf5b8f89bc802ac1cced35db93c";
const SLICE4 = "2ce1433542edc995787dede3683a5527a5218171";
const RECORDING = "d322c227a019abbe10d50108398764aee8e5d2d0";
const history = {
  git: {
    isAncestor: async (base, commit) => {
      const parents = { [SLICE4]: SLICE3, [SLICE3]: SLICE2, [SLICE2]: RECORDING };
      for (let at = commit; at; at = parents[at]) if (at === base) return true;
      return false;
    }
  }
};
test("Policy's floor is B6 slice 4's merge: a rollback to slice 3's or slice 2's Policy is refused", async t => {
  const raw = JSON.parse(await readFile(new URL("../../../deploy.json", import.meta.url), "utf8"));
  const floors = raw.services.policy.baselines.filter(b => b.floor === true);
  assert.deepEqual(floors.map(b => [b.milestone, b.commit]), [["B6-recording", RECORDING], ["B6-repairs", SLICE4], ["C5a-scopes", C5A], ["C5d-hold", C5D_HOLD], ["I-installations", I_INSTALLATIONS], ["I-installations-2", I_INSTALLATIONS_2], ["I-preview-context", I_PREVIEW_CONTEXT]]);
  // B6's floors alone here: C5a's and C5d's are tested below.
  const policyFloors = withBaselines(floors.filter(b => b.milestone.startsWith("B6-")));
  for (const older of [SLICE3, SLICE2]) {
    const h = await harness(t);
    await release(context, { ...source, commit: older }, h.deps);
    const latest = await release(context, { ...source, commit: SLICE4 }, h.deps);
    for (const allowBelowBaseline of [false, true]) {
      await assert.rejects(rollback(policyFloors, latest, { ...h.deps, ...history, allowBelowBaseline, switchState: switchOff }), /below the B6-repairs floor; refusing, with no override/);
    }
  }
  // A target at the floor rolls back as before.
  const h = await harness(t);
  await release(context, { ...source, commit: SLICE4 }, h.deps);
  const latest = await release(context, { ...source, commit: SLICE4 }, h.deps);
  assert.equal((await rollback(policyFloors, latest, { ...h.deps, ...history })).status, "rolled-back");
});

// C5a slice 5 (docs/c5-l0013-commands-plan.md §3): once Policy and Broker
// accept v3 tokens and records, neither may return to code that doesn't,
// before the gate creates the first v3 record. The floor is slice 3's merge
// (#404), for both. The commits are the real ones, in their real order.
const C5A = "3ecebcb0d7c70ba73fd0e7d968fec14b9d60fc4a";
const SLICE3B = "76175e79e3ea0cebcd9365bc56f1cfe63dbdff84";
const SLICE3A = "e4a61e7d040cb28d6d22b6249f5137d2fc3c1b5f";
const c5History = {
  git: {
    isAncestor: async (base, commit) => {
      const parents = { [C5A]: SLICE3B, [SLICE3B]: SLICE3A, [SLICE3A]: SLICE4, [SLICE4]: SLICE3, [SLICE3]: SLICE2, [SLICE2]: RECORDING };
      for (let at = commit; at; at = parents[at]) if (at === base) return true;
      return false;
    }
  }
};
test("Policy's and Broker's floor is C5a slice 3's merge: rolling back, or releasing, below it is refused", async t => {
  const raw = JSON.parse(await readFile(new URL("../../../deploy.json", import.meta.url), "utf8"));
  for (const service of ["policy", "broker"]) {
    const floor = raw.services[service].baselines.find(b => b.milestone === "C5a-scopes");
    assert.deepEqual(floor, { milestone: "C5a-scopes", commit: C5A, floor: true }, service);
    // The floors up to C5a's: C5d's and I2.1's are tested below.
    const floored = withBaselines(raw.services[service].baselines.filter(b => b.floor === true && !b.milestone.startsWith("C5d-") && !b.milestone.startsWith("I-")));
    for (const older of [SLICE3B, SLICE3A]) {
      // A rollback to Policy or Broker from before slice 3's merge.
      const h = await harness(t);
      await release(context, { ...source, commit: older }, h.deps);
      const latest = await release(context, { ...source, commit: C5A }, h.deps);
      for (const allowBelowBaseline of [false, true]) {
        await assert.rejects(rollback(floored, latest, { ...h.deps, ...c5History, allowBelowBaseline, switchState: switchOff }), /below the C5a-scopes floor; refusing, with no override/);
      }
      // A release from that older commit, refused before anything is built.
      const fresh = await harness(t);
      await assert.rejects(release(floored, { ...source, commit: older }, { ...fresh.deps, ...c5History }), /below the C5a-scopes floor; refusing to release it, with no override.*Nothing built/);
      assert.deepEqual(fresh.calls, []);
    }
    // At the floor, both work as before.
    const h = await harness(t);
    await release(floored, { ...source, commit: C5A }, { ...h.deps, ...c5History });
    const latest = await release(floored, { ...source, commit: C5A }, { ...h.deps, ...c5History });
    assert.equal((await rollback(floored, latest, { ...h.deps, ...c5History })).status, "rolled-back");
  }
});

// C5d (docs/c5d-refusal-and-hold-plan.md decision 12, rollout steps 1–2):
// Broker's floor is the atomic refusal's merge (#466), Policy's the hold's
// (#467), which descends from it; and Policy requires Broker's milestone, so
// Policy can't be released while a reachable Broker is below it, nor Broker
// rolled back below it. The commits are the real ones, in their real order.
const C5D_REFUSAL = "769d8e9e27fdeb2adcb2f6c4db4ea17319c80c3d";
const C5D_HOLD = "33d662d03b1a052ac6d4700914d5b0579537725b";
const C5D_PLAN = "01ef7368e68d4a61da4ac132865d53471d435970";
const C5D_REFUSAL_TIP = "cd9227618d6358706f060de1dd79c4530702234c";
const C5D_DEPS = "824bc161500622b60dd079c1ee49d9b28724f1ab";
const c5dHistory = {
  git: {
    isAncestor: async (base, commit) => {
      const parents = { [C5D_HOLD]: [C5D_REFUSAL, C5D_DEPS], [C5D_REFUSAL]: [C5D_PLAN, C5D_REFUSAL_TIP], [C5D_REFUSAL_TIP]: [C5D_PLAN], [C5D_DEPS]: [C5D_PLAN], [C5D_PLAN]: [C5A], [C5A]: [SLICE3B], [SLICE3B]: [SLICE3A], [SLICE3A]: [SLICE4], [SLICE4]: [SLICE3], [SLICE3]: [SLICE2], [SLICE2]: [RECORDING] };
      const seen = new Set();
      const walk = at => at === base || (!seen.has(at) && (seen.add(at), (parents[at] ?? []).some(walk)));
      return walk(commit);
    }
  }
};
test("C5d's floors: Broker's at the refusal's merge, Policy's at the hold's; releasing or rolling back below either is refused", async t => {
  const raw = JSON.parse(await readFile(new URL("../../../deploy.json", import.meta.url), "utf8"));
  const cases = [
    { service: "broker", expected: { milestone: "C5d-refusal", commit: C5D_REFUSAL, floor: true }, olders: [C5D_PLAN, C5D_REFUSAL_TIP] },
    // A Policy with the refusal but not the hold is below Policy's floor.
    { service: "policy", expected: { milestone: "C5d-hold", commit: C5D_HOLD, floor: true }, olders: [C5D_REFUSAL, C5D_DEPS, C5D_PLAN] },
  ];
  for (const { service, expected, olders } of cases) {
    const baselines = raw.services[service].baselines;
    assert.deepEqual(baselines.find(b => b.milestone === expected.milestone), expected, service);
    // The floors up to C5d's: I2.1's is tested below.
    const floored = withBaselines(baselines.filter(b => b.floor === true && !b.milestone.startsWith("I-")));
    for (const older of olders) {
      const h = await harness(t);
      await release(context, { ...source, commit: older }, h.deps);
      const latest = await release(context, { ...source, commit: expected.commit }, h.deps);
      for (const allowBelowBaseline of [false, true]) {
        await assert.rejects(rollback(floored, latest, { ...h.deps, ...c5dHistory, allowBelowBaseline, switchState: switchOff }), new RegExp(`below the ${expected.milestone} floor; refusing, with no override`));
      }
      const fresh = await harness(t);
      await assert.rejects(release(floored, { ...source, commit: older }, { ...fresh.deps, ...c5dHistory }), new RegExp(`below the ${expected.milestone} floor; refusing to release it, with no override.*Nothing built`));
      assert.deepEqual(fresh.calls, []);
    }
    const h = await harness(t);
    await release(floored, { ...source, commit: expected.commit }, { ...h.deps, ...c5dHistory });
    const latest = await release(floored, { ...source, commit: expected.commit }, { ...h.deps, ...c5dHistory });
    assert.equal((await rollback(floored, latest, { ...h.deps, ...c5dHistory })).status, "rolled-back");
  }
});

// I2.1 (docs/installation-boundary-plan.md, I-7): Policy's installation
// enforcement may not be rolled back, or released, below #557's merge: a
// Policy without it would serve another installation's records unscoped. The
// floor is the merge; its branch commits and main before it are below it.
// The commits are the real ones, in their real order (main's history between
// #554's merge and the C5d hold collapsed).
const I_INSTALLATIONS = "ba8f487d3610f6c79c2340b53a52f93f28c70de7";
const I_MAIN = "96a6a4d36854b3e16663cf58a19007963bd71e5b";
const I_TIP = "a2f6afe12a7b9205d79bd2ee9785cc851bba670f";
const I_FIX = "fd3541cd9fabb818120b2c5f90aea7d53d3c207b";
const I_FIRST = "78e297df125d10f8dff198e4bb107c3aaa67958f";
const I_PLAN = "d899a93013c1c714befc40f3c12bb86b8544a8ac";
const iHistory = {
  git: {
    isAncestor: async (base, commit) => {
      const parents = { [I_INSTALLATIONS]: [I_MAIN, I_TIP], [I_TIP]: [I_FIX], [I_FIX]: [I_FIRST], [I_FIRST]: [I_PLAN], [I_MAIN]: [I_PLAN], [I_PLAN]: [C5D_HOLD] };
      const seen = new Set();
      const walk = at => at === base || (!seen.has(at) && (seen.add(at), (parents[at] ?? []).some(walk)));
      if (walk(commit)) return true;
      // Below #554's merge, C5d's history.
      return seen.has(C5D_HOLD) && c5dHistory.git.isAncestor(base, C5D_HOLD);
    }
  }
};
test("Policy's I-installations floor is #557's merge: releasing or rolling back below it is refused", async t => {
  const raw = JSON.parse(await readFile(new URL("../../../deploy.json", import.meta.url), "utf8"));
  const baselines = raw.services.policy.baselines;
  assert.deepEqual(baselines.find(b => b.milestone === "I-installations"), { milestone: "I-installations", commit: I_INSTALLATIONS, floor: true });
  // The floors up to I2.1's: I2.2's is tested below.
  const floored = withBaselines(baselines.filter(b => b.floor === true && b.milestone !== "I-installations-2" && b.milestone !== "I-preview-context"));
  for (const older of [I_MAIN, I_TIP, I_FIX, I_FIRST, I_PLAN]) {
    const h = await harness(t);
    await release(context, { ...source, commit: older }, h.deps);
    const latest = await release(context, { ...source, commit: I_INSTALLATIONS }, h.deps);
    for (const allowBelowBaseline of [false, true]) {
      await assert.rejects(rollback(floored, latest, { ...h.deps, ...iHistory, allowBelowBaseline, switchState: switchOff }), /below the I-installations floor; refusing, with no override/);
    }
    const fresh = await harness(t);
    await assert.rejects(release(floored, { ...source, commit: older }, { ...fresh.deps, ...iHistory }), /below the I-installations floor; refusing to release it, with no override.*Nothing built/);
    assert.deepEqual(fresh.calls, []);
  }
  // At the floor, both work as before.
  const h = await harness(t);
  await release(floored, { ...source, commit: I_INSTALLATIONS }, { ...h.deps, ...iHistory });
  const latest = await release(floored, { ...source, commit: I_INSTALLATIONS }, { ...h.deps, ...iHistory });
  assert.equal((await rollback(floored, latest, { ...h.deps, ...iHistory })).status, "rolled-back");
});

// I2.2 (docs/installation-boundary-plan.md, decision 6): Policy's item,
// publication and token enforcement may not be rolled back, or released,
// below #563's merge, while I2.1's floor alone would allow it. The floor is
// the merge; its branch commits and main before it are below it. The commits
// are the real ones, in their real order (main's history between #556's
// merge and I2.1's floor collapsed).
const I_INSTALLATIONS_2 = "a080e724e17c6f092a49f575c1e8dd50bd6f13d6";
const I2_MAIN = "a806ffa2573d39ac81761e09a501c92c376d3290";
const I2_TIP = "8e1ea95010667bb48fd53e439771d10d17a20d98";
const I2_FIRST = "3ea90a1619759e8f0f85083444b5bddd01d8cb53";
const I2_BASE = "e1708eef4e175cefadcb0e24f7222d0b487d2724";
const i2History = {
  git: {
    isAncestor: async (base, commit) => {
      const parents = { [I_INSTALLATIONS_2]: [I2_MAIN, I2_TIP], [I2_TIP]: [I2_FIRST], [I2_FIRST]: [I2_BASE], [I2_MAIN]: [I2_BASE], [I2_BASE]: [I_INSTALLATIONS] };
      const seen = new Set();
      const walk = at => at === base || (!seen.has(at) && (seen.add(at), (parents[at] ?? []).some(walk)));
      if (walk(commit)) return true;
      // Below I2.1's merge, its history.
      return seen.has(I_INSTALLATIONS) && iHistory.git.isAncestor(base, I_INSTALLATIONS);
    }
  }
};
test("Policy's I-installations-2 floor is #563's merge: releasing or rolling back below it is refused", async t => {
  const raw = JSON.parse(await readFile(new URL("../../../deploy.json", import.meta.url), "utf8"));
  const baselines = raw.services.policy.baselines;
  assert.deepEqual(baselines.find(b => b.milestone === "I-installations-2"), { milestone: "I-installations-2", commit: I_INSTALLATIONS_2, floor: true });
  // The floors up to I2.2's: I3p's is tested below.
  const floored = withBaselines(baselines.filter(b => b.floor === true && b.milestone !== "I-preview-context"));
  // I2.1's floor's merge is below I2.2's too: I2.1's floor alone would allow it.
  for (const older of [I2_MAIN, I2_TIP, I2_FIRST, I2_BASE, I_INSTALLATIONS]) {
    const h = await harness(t);
    await release(context, { ...source, commit: older }, h.deps);
    const latest = await release(context, { ...source, commit: I_INSTALLATIONS_2 }, h.deps);
    for (const allowBelowBaseline of [false, true]) {
      await assert.rejects(rollback(floored, latest, { ...h.deps, ...i2History, allowBelowBaseline, switchState: switchOff }), /below the I-installations-2 floor; refusing, with no override/);
    }
    const fresh = await harness(t);
    await assert.rejects(release(floored, { ...source, commit: older }, { ...fresh.deps, ...i2History }), /below the I-installations-2 floor; refusing to release it, with no override.*Nothing built/);
    assert.deepEqual(fresh.calls, []);
  }
  // At the floor, both work as before.
  const h = await harness(t);
  await release(floored, { ...source, commit: I_INSTALLATIONS_2 }, { ...h.deps, ...i2History });
  const latest = await release(floored, { ...source, commit: I_INSTALLATIONS_2 }, { ...h.deps, ...i2History });
  assert.equal((await rollback(floored, latest, { ...h.deps, ...i2History })).status, "rolled-back");
});

// I2b (docs/installation-boundary-plan.md, I-7): Broker's I-installations
// floor is #566's merge, so no Broker release or rollback returns to shared
// object names and the narrower item pattern once Policy relies on them.
// The commits are the real ones, in their real order: the merge, its main
// parent (#568's merge), its branch commit, their base (#565's merge), and
// Broker's previous floor below them (history between collapsed).
const B_INSTALLATIONS = "356df6bae438d4453a8e860e7beca57a71db4f25";
const IB_MAIN = "35d2878ea55d145e61b8aecc893f26d7dc8f836f";
const IB_TIP = "caaef4a7b437f88117f1c62c1c8882ac36e8421c";
const IB_BASE = "bd227835da69b5bd7029a38495559ea707cc1213";
const ibHistory = {
  git: {
    isAncestor: async (base, commit) => {
      const parents = { [B_INSTALLATIONS]: [IB_MAIN, IB_TIP], [IB_MAIN]: [IB_BASE], [IB_TIP]: [IB_BASE], [IB_BASE]: [C5D_REFUSAL] };
      const seen = new Set();
      const walk = at => at === base || (!seen.has(at) && (seen.add(at), (parents[at] ?? []).some(walk)));
      if (walk(commit)) return true;
      // Below C5d's refusal, its history.
      return seen.has(C5D_REFUSAL) && c5dHistory.git.isAncestor(base, C5D_REFUSAL);
    }
  }
};
test("Broker's I-installations floor is #566's merge: releasing or rolling back below it is refused", async t => {
  const raw = JSON.parse(await readFile(new URL("../../../deploy.json", import.meta.url), "utf8"));
  const baselines = raw.services.broker.baselines;
  assert.deepEqual(baselines.map(b => b.milestone).slice(-3), ["C5a-scopes", "C5d-refusal", "I-installations"]);
  assert.deepEqual(baselines.at(-1), { milestone: "I-installations", commit: B_INSTALLATIONS, floor: true });
  const floored = withBaselines(baselines.filter(b => b.floor === true));
  // C5d-refusal's merge is below it too: Broker's earlier floor alone would allow it.
  for (const older of [IB_MAIN, IB_TIP, IB_BASE, C5D_REFUSAL]) {
    const h = await harness(t);
    await release(context, { ...source, commit: older }, h.deps);
    const latest = await release(context, { ...source, commit: B_INSTALLATIONS }, h.deps);
    for (const allowBelowBaseline of [false, true]) {
      await assert.rejects(rollback(floored, latest, { ...h.deps, ...ibHistory, allowBelowBaseline, switchState: switchOff }), /below the I-installations floor; refusing, with no override/);
    }
    const fresh = await harness(t);
    await assert.rejects(release(floored, { ...source, commit: older }, { ...fresh.deps, ...ibHistory }), /below the I-installations floor; refusing to release it, with no override.*Nothing built/);
    assert.deepEqual(fresh.calls, []);
  }
  // At the floor, both work as before.
  const h = await harness(t);
  await release(floored, { ...source, commit: B_INSTALLATIONS }, { ...h.deps, ...ibHistory });
  const latest = await release(floored, { ...source, commit: B_INSTALLATIONS }, { ...h.deps, ...ibHistory });
  assert.equal((await rollback(floored, latest, { ...h.deps, ...ibHistory })).status, "rolled-back");
});

// I3 (docs/installation-boundary-plan.md, I-2 and I-8): the api's
// I-attestation floor is #571's merge, so no api release or rollback returns
// to an api that takes any X-Caller-Identity on trust, attests nothing to
// Policy, or serves a connection's artifacts and publishes before Policy
// agrees. The commits are the real ones, in their real order: the merge, its
// main parent (#561's merge), its branch commits, and Broker's I-installations
// merge below them (history between collapsed).
const I_ATTESTATION = "073e78f9a316070793e60276eb31f7f000b0c76a";
const I3_MAIN = "c6cac2f8d97606cbc3749604b72da8e6ffd26a04";
const I3_TIP = "1a88437ec3162fb988573349b49d8132e4d96b0d";
const I3_READS = "0027f0aed4930da2de2a8998452c446d5c1c6f84";
const I3_FIRST = "715c3980054b61d8bf58710561316637089d6196";
const i3History = {
  git: {
    isAncestor: async (base, commit) => {
      const parents = { [I_ATTESTATION]: [I3_MAIN, I3_TIP], [I3_TIP]: [I3_READS], [I3_READS]: [I3_FIRST], [I3_FIRST]: [I3_MAIN], [I3_MAIN]: [B_INSTALLATIONS] };
      const seen = new Set();
      const walk = at => at === base || (!seen.has(at) && (seen.add(at), (parents[at] ?? []).some(walk)));
      if (walk(commit)) return true;
      // Below Broker's I-installations merge, its history.
      return seen.has(B_INSTALLATIONS) && ibHistory.git.isAncestor(base, B_INSTALLATIONS);
    }
  }
};
test("the api's I-attestation floor is #571's merge: releasing or rolling back below it is refused", async t => {
  const raw = JSON.parse(await readFile(new URL("../../../deploy.json", import.meta.url), "utf8"));
  const baselines = raw.services.api.baselines;
  assert.deepEqual(baselines.find(b => b.milestone === "I-attestation"), { milestone: "I-attestation", commit: I_ATTESTATION, floor: true });
  // The api's earlier floors (B5, C5d-v9) are tested with their own histories.
  const floored = withBaselines(baselines.filter(b => b.floor === true && b.milestone === "I-attestation"));
  for (const older of [I3_MAIN, I3_TIP, I3_READS, I3_FIRST, B_INSTALLATIONS]) {
    const h = await harness(t);
    await release(context, { ...source, commit: older }, h.deps);
    const latest = await release(context, { ...source, commit: I_ATTESTATION }, h.deps);
    for (const allowBelowBaseline of [false, true]) {
      await assert.rejects(rollback(floored, latest, { ...h.deps, ...i3History, allowBelowBaseline, switchState: switchOff }), /below the I-attestation floor; refusing, with no override/);
    }
    const fresh = await harness(t);
    await assert.rejects(release(floored, { ...source, commit: older }, { ...fresh.deps, ...i3History }), /below the I-attestation floor; refusing to release it, with no override.*Nothing built/);
    assert.deepEqual(fresh.calls, []);
  }
  // At the floor, both work as before.
  const h = await harness(t);
  await release(floored, { ...source, commit: I_ATTESTATION }, { ...h.deps, ...i3History });
  const latest = await release(floored, { ...source, commit: I_ATTESTATION }, { ...h.deps, ...i3History });
  assert.equal((await rollback(floored, latest, { ...h.deps, ...i3History })).status, "rolled-back");
});

// I3p (docs/installation-boundary-plan.md, decision 3): Policy's and the
// api's I-preview-context floors are #572's merge. Below it, Policy takes no
// preview context and signs any system preview as Graffiticode's, and the api
// sends none. The commits are the real ones, in their real order: the merge,
// its main parent (#571's merge, the api's I-attestation floor) and its branch
// commits, which sit on #571's branch tip.
const I_PREVIEW_CONTEXT = "3d2f2851b0509e71fa8fa0677fb498e7c15864a3";
const I3P_TIP = "53c30a67295569277c7c73f723ae338521fe5d95";
const I3P_FIRST = "d724faa3abe49e32b31f269fad88d163784a439c";
const i3pHistory = {
  git: {
    isAncestor: async (base, commit) => {
      const parents = { [I_PREVIEW_CONTEXT]: [I_ATTESTATION, I3P_TIP], [I3P_TIP]: [I3P_FIRST], [I3P_FIRST]: [I3_TIP] };
      const seen = new Set();
      const walk = at => at === base || (!seen.has(at) && (seen.add(at), (parents[at] ?? []).some(walk)));
      if (walk(commit)) return true;
      // Below #571, its history.
      for (const at of [I_ATTESTATION, I3_TIP]) {
        if (seen.has(at) && await i3History.git.isAncestor(base, at)) return true;
      }
      return false;
    }
  }
};
test("Policy's and the api's I-preview-context floors are #572's merge: releasing or rolling back below them is refused", async t => {
  const raw = JSON.parse(await readFile(new URL("../../../deploy.json", import.meta.url), "utf8"));
  for (const service of ["policy", "api"]) {
    const baselines = raw.services[service].baselines;
    // Found by name. Policy's D-3-code and D-4-code, after it, are no floors;
    // the api's D-4-wake, after it, is (D-4's activation, tested below).
    assert.deepEqual(baselines.find(b => b.milestone === "I-preview-context"), { milestone: "I-preview-context", commit: I_PREVIEW_CONTEXT, floor: true }, service);
    const later = baselines.slice(baselines.findIndex(b => b.milestone === "I-preview-context") + 1).filter(b => b.floor === true).map(b => b.milestone);
    assert.deepEqual(later, service === "api" ? ["D-4-wake"] : [], service);
    // Each service's earlier floors are tested with their own histories.
    const floored = withBaselines(baselines.filter(b => b.floor === true && b.milestone === "I-preview-context"));
    for (const older of [I_ATTESTATION, I3P_TIP, I3P_FIRST, I3_TIP]) {
      const h = await harness(t);
      await release(context, { ...source, commit: older }, h.deps);
      const latest = await release(context, { ...source, commit: I_PREVIEW_CONTEXT }, h.deps);
      for (const allowBelowBaseline of [false, true]) {
        await assert.rejects(rollback(floored, latest, { ...h.deps, ...i3pHistory, allowBelowBaseline, switchState: switchOff }), /below the I-preview-context floor; refusing, with no override/, `${service} ${older}`);
      }
      const fresh = await harness(t);
      await assert.rejects(release(floored, { ...source, commit: older }, { ...fresh.deps, ...i3pHistory }), /below the I-preview-context floor; refusing to release it, with no override.*Nothing built/);
      assert.deepEqual(fresh.calls, []);
    }
    const h = await harness(t);
    await release(floored, { ...source, commit: I_PREVIEW_CONTEXT }, { ...h.deps, ...i3pHistory });
    const latest = await release(floored, { ...source, commit: I_PREVIEW_CONTEXT }, { ...h.deps, ...i3pHistory });
    assert.equal((await rollback(floored, latest, { ...h.deps, ...i3pHistory })).status, "rolled-back");
  }
});

// I3p: the api sends preview contexts, which a Policy below I-preview-context
// doesn't issue, so it requires Policy at that milestone.
test("the api requires Policy's I-preview-context, and isn't promoted while a reachable Policy is below it", async t => {
  const root = new URL("../../../", import.meta.url).pathname;
  const policy = await loadConfig({ ...parseArgs(["--plan"]), service: "policy" }, root, {});
  assert.deepEqual(policy.requiredBy.filter(r => r.milestone === "I-preview-context").map(r => r.service), ["api"]);
  const requiring = { ...context, requires: [{ service: "policy", cloudService: "policy", project: "graffiticode", region: "us-central1", milestone: "I-preview-context", commit: I_PREVIEW_CONTEXT }] };
  const h = await harness(t);
  const services = { policy: { "policy-i3p": { commit: I_PREVIEW_CONTEXT, percent: 100 }, "policy-old": { commit: I_ATTESTATION, tag: "old" } } };
  const cloud = withServices(h, services);
  await assert.rejects(release(requiring, source, { ...h.deps, cloud, ...i3pHistory }), /Requires policy at its I-preview-context milestone, but policy-old is reachable below it\. Not promoted/);
  delete services.policy["policy-old"];
  assert.equal((await release(requiring, source, { ...h.deps, cloud, ...i3pHistory })).status, "released");
});

// D-3 (docs/service-scope-contract.md): Policy's D-3-code milestone is #582's
// merge, the inert scoped route. It is no floor, but the api requires it
// (#585 sends scoped requests there), and that requirement holds Policy at it
// from the moment deploy.json carries it, before any new api is released: a
// Policy candidate below it isn't promoted, and no rollback below it is made,
// --below-baseline or not. Recovery is forward, at or above D-3-code.
// Activation's D-3-scopes floors and SERVICE_SCOPES come later, with their
// own approval.
const D3_CODE = "4be1e8e10ce5e4a47c02d26276505485194bec32";
const d3History = {
  git: {
    isAncestor: async (base, commit) => commit === base || (commit === D3_CODE && await i3pHistory.git.isAncestor(base, I_PREVIEW_CONTEXT)) || (commit !== D3_CODE && await i3pHistory.git.isAncestor(base, commit)),
  },
};
test("Policy's D-3-code milestone is #582's merge, no floor; the api requires it; SERVICE_SCOPES and D-3-scopes wait for activation", async () => {
  const raw = JSON.parse(await readFile(new URL("../../../deploy.json", import.meta.url), "utf8"));
  assert.deepEqual(raw.services.policy.baselines.filter(b => b.milestone === "D-3-code"), [{ milestone: "D-3-code", commit: D3_CODE }]);
  for (const [name, service] of Object.entries(raw.services)) {
    assert.ok(!(service.baselines ?? []).some(b => b.milestone.startsWith("D-3-scopes")), name);
    assert.equal(service.env?.SERVICE_SCOPES, undefined, name);
  }
  const root = new URL("../../../", import.meta.url).pathname;
  const policy = await loadConfig({ ...parseArgs(["--plan"]), service: "policy" }, root, {});
  assert.deepEqual(policy.requiredBy.filter(r => r.milestone === "D-3-code"), [{ service: "api", milestone: "D-3-code", commit: D3_CODE }]);
  assert.ok(!policy.config.baselines.some(b => b.milestone === "D-3-code" && b.floor === true));
});

// Policy as the repository's deploy.json loads it: its D-3-code baseline and
// the api's requirement of it, with the fixture's service and the histories.
const d3Policy = async () => {
  const root = new URL("../../../", import.meta.url).pathname;
  const loaded = await loadConfig({ ...parseArgs(["--plan"]), service: "policy" }, root, {});
  return { ...withBaselines(loaded.config.baselines.filter(b => b.milestone === "D-3-code")), requiredBy: loaded.requiredBy.filter(r => r.milestone === "D-3-code") };
};
test("the api's D-3-code requirement holds Policy at it: no promotion below, no rollback below, --below-baseline or not", async t => {
  const required = await d3Policy();
  // A rollback target below D-3-code (Policy's live revision before it).
  const h = await harness(t);
  const first = await release(context, { ...source, commit: I_PREVIEW_CONTEXT }, h.deps);
  const latest = await release(required, { ...source, commit: D3_CODE }, { ...h.deps, ...d3History });
  assert.equal(latest.previousTraffic[first.revision], 100);
  const before = h.calls.length;
  for (const allowBelowBaseline of [false, true]) {
    await assert.rejects(rollback(required, latest, { ...h.deps, ...d3History, allowBelowBaseline, switchState: switchOff }),
      new RegExp(`${first.revision} is below the D-3-code milestone, which api requires; refusing, with no override\\. Roll forward`));
  }
  assert.ok(!h.calls.slice(before).some(c => c.includes("update-traffic")));
  // A fresh Policy below it is built but never promoted.
  const fresh = await harness(t);
  await assert.rejects(release(required, { ...source, commit: I_PREVIEW_CONTEXT }, { ...fresh.deps, ...d3History }), /is below the D-3-code milestone, which api requires\. Not promoted/);
  assert.equal(promotions(fresh).length, 0);
  assert.equal(fresh.getReceipt().failedAt, "candidate");
  // Forward recovery: a release at or above D-3-code is promoted, and a
  // rollback to a revision at it goes ahead.
  const again = await release(required, { ...source, commit: D3_CODE }, { ...h.deps, ...d3History });
  assert.equal(again.status, "released");
  assert.equal((await rollback(required, again, { ...h.deps, ...d3History })).status, "rolled-back");
});

// The api isn't promoted while a reachable Policy is below D-3-code.
test("the api isn't promoted while a reachable Policy is below D-3-code", async t => {
  const requiring = { ...context, requires: [{ service: "policy", cloudService: "policy", project: "graffiticode", region: "us-central1", milestone: "D-3-code", commit: D3_CODE }] };
  const h = await harness(t);
  const services = { policy: { "policy-d3": { commit: D3_CODE, percent: 100 }, "policy-old": { commit: I_PREVIEW_CONTEXT, tag: "old" } } };
  const cloud = withServices(h, services);
  await assert.rejects(release(requiring, source, { ...h.deps, cloud, ...d3History }), /Requires policy at its D-3-code milestone, but policy-old is reachable below it\. Not promoted/);
  delete services.policy["policy-old"];
  assert.equal((await release(requiring, source, { ...h.deps, cloud, ...d3History })).status, "released");
});

// D-4 (docs/execution-observation-plan.md, packages/api/docs/command.md): Policy's
// D-4-code milestone is #592's merge, where Policy allocates a deferred
// command with its dispatch intent. It is no floor, but the api requires it,
// so a Policy that ignores `dispatch` is never what an api reaches: Policy is
// released first, and recovery is forward, at or above D-4-code, as for
// D-3-code. Version 2 is on only on the api, from D-4's activation
// (docs/d4-wake-rollout-plan.md §6).
const D4_CODE = "b4bb7b086ef548d90c454ee72912d9c412167277";
const d4History = {
  git: {
    isAncestor: async (base, commit) => commit === base || (commit === D4_CODE && await d3History.git.isAncestor(base, D3_CODE)) || (commit !== D4_CODE && await d3History.git.isAncestor(base, commit)),
  },
};
test("Policy's D-4-code milestone is #592's merge, no floor, after D-3-code; the api requires it; NONBLOCKING_COMMANDS on the api only", async () => {
  const raw = JSON.parse(await readFile(new URL("../../../deploy.json", import.meta.url), "utf8"));
  const baselines = raw.services.policy.baselines;
  const d4 = baselines.findIndex(b => b.milestone === "D-4-code");
  assert.deepEqual(baselines[d4], { milestone: "D-4-code", commit: D4_CODE });
  assert.equal(baselines[d4 - 1].milestone, "D-3-code");
  for (const [name, service] of Object.entries(raw.services)) assert.equal(service.env?.NONBLOCKING_COMMANDS, name === "api" ? "on" : undefined, name);
  const root = new URL("../../../", import.meta.url).pathname;
  const policy = await loadConfig({ ...parseArgs(["--plan"]), service: "policy" }, root, {});
  assert.deepEqual(policy.requiredBy.filter(r => r.milestone === "D-4-code"), [{ service: "api", milestone: "D-4-code", commit: D4_CODE }]);
  assert.ok(!policy.config.baselines.some(b => b.milestone === "D-4-code" && b.floor === true));
  const api = await loadConfig({ ...parseArgs(["--plan"]), service: "api" }, root, {});
  assert.deepEqual(api.requires.filter(r => r.service === "policy").map(r => r.milestone).slice(-2), ["D-3-code", "D-4-code"]);
});

const d4Policy = async () => {
  const root = new URL("../../../", import.meta.url).pathname;
  const loaded = await loadConfig({ ...parseArgs(["--plan"]), service: "policy" }, root, {});
  return { ...withBaselines(loaded.config.baselines.filter(b => b.milestone === "D-4-code")), requiredBy: loaded.requiredBy.filter(r => r.milestone === "D-4-code") };
};
test("the api's D-4-code requirement holds Policy at it: no promotion below, no rollback below, --below-baseline or not", async t => {
  const required = await d4Policy();
  // A rollback target below D-4-code: Policy at D-3-code, live before it.
  const h = await harness(t);
  const first = await release(context, { ...source, commit: D3_CODE }, { ...h.deps, ...d3History });
  const latest = await release(required, { ...source, commit: D4_CODE }, { ...h.deps, ...d4History });
  assert.equal(latest.previousTraffic[first.revision], 100);
  const before = h.calls.length;
  for (const allowBelowBaseline of [false, true]) {
    await assert.rejects(rollback(required, latest, { ...h.deps, ...d4History, allowBelowBaseline, switchState: switchOff }),
      new RegExp(`${first.revision} is below the D-4-code milestone, which api requires; refusing, with no override\\. Roll forward`));
  }
  assert.ok(!h.calls.slice(before).some(c => c.includes("update-traffic")));
  // A fresh Policy below it is built but never promoted.
  const fresh = await harness(t);
  await assert.rejects(release(required, { ...source, commit: D3_CODE }, { ...fresh.deps, ...d4History }), /is below the D-4-code milestone, which api requires\. Not promoted/);
  assert.equal(promotions(fresh).length, 0);
  // Forward recovery: a release at D-4-code is promoted, and a rollback to a
  // revision at it goes ahead.
  const again = await release(required, { ...source, commit: D4_CODE }, { ...h.deps, ...d4History });
  assert.equal(again.status, "released");
  assert.equal((await rollback(required, again, { ...h.deps, ...d4History })).status, "rolled-back");
});

test("the api isn't promoted while a reachable Policy is below D-4-code", async t => {
  const requiring = { ...context, requires: [{ service: "policy", cloudService: "policy", project: "graffiticode", region: "us-central1", milestone: "D-4-code", commit: D4_CODE }] };
  const h = await harness(t);
  const services = { policy: { "policy-d4": { commit: D4_CODE, percent: 100 }, "policy-d3": { commit: D3_CODE, tag: "d3" } } };
  const cloud = withServices(h, services);
  await assert.rejects(release(requiring, source, { ...h.deps, cloud, ...d4History }), /Requires policy at its D-4-code milestone, but policy-d3 is reachable below it\. Not promoted/);
  delete services.policy["policy-d3"];
  assert.equal((await release(requiring, source, { ...h.deps, cloud, ...d4History })).status, "released");
});

// D-4's wake, stage 1 (docs/d4-wake-rollout-plan.md §4): the api's WAKE_*
// settings mount POST /internal/commands/wake with version 2 still off, so
// nothing is enqueued yet. They are what the api's startup parse
// (packages/api/src/commands/wake-tasks.js parseWakeConfig) accepts: all four,
// an https URL of the route, a dedicated invoker (never api-run@), an https
// audience. The invoker is its own account, not the sweep's caller, so each
// route accepts only its own. D-4-wake is #602's merge. At activation (§6)
// version 2 is turned on, on the api only (it refuses to start without all
// four WAKE_*), and D-4-wake becomes a floor: no api below the wake code once
// deferred commands may exist.
const D4_WAKE = "a7a1554eca9ebf13cd2ec0acb0dea1bb54c47827";
const WAKE_URL = "https://api-sja7fatcta-uc.a.run.app/internal/commands/wake";
test("D-4's wake: the api's WAKE_* settings, a dedicated invoker, the D-4-wake floor (in commit order), and version 2 on the api only", async () => {
  const raw = JSON.parse(await readFile(new URL("../../../deploy.json", import.meta.url), "utf8"));
  const api = raw.services.api;
  assert.deepEqual(
    Object.fromEntries(Object.entries(api.env).filter(([k]) => k.startsWith("WAKE_"))),
    {
      WAKE_QUEUE: "projects/graffiticode/locations/us-central1/queues/command-wake",
      WAKE_URL,
      WAKE_INVOKER: "command-waker@graffiticode.iam.gserviceaccount.com",
      WAKE_AUDIENCE: WAKE_URL,
    },
  );
  const url = new URL(api.env.WAKE_URL);
  assert.equal(url.protocol, "https:");
  assert.equal(url.pathname, "/internal/commands/wake");
  assert.equal(url.search + url.hash, "");
  // The same host the scheduler's sweep reaches.
  assert.equal(url.host, new URL(api.env.SWEEP_AUDIENCE).host);
  assert.notEqual(api.env.WAKE_INVOKER, api.runtimeServiceAccount);
  assert.doesNotMatch(api.env.WAKE_INVOKER, /^api-run@/);
  assert.ok(!api.env.SWEEP_CALLERS.split(",").map(c => c.trim()).includes(api.env.WAKE_INVOKER));
  // Only the api has them, and only the api has version 2 on (with all four).
  for (const [name, service] of Object.entries(raw.services)) {
    if (name !== "api") assert.deepEqual(Object.keys(service.env ?? {}).filter(k => k.startsWith("WAKE_")), [], name);
    assert.equal(service.env?.NONBLOCKING_COMMANDS, name === "api" ? "on" : undefined, name);
  }
  assert.deepEqual(Object.keys(api.env).filter(k => k.startsWith("WAKE_")).sort(), ["WAKE_AUDIENCE", "WAKE_INVOKER", "WAKE_QUEUE", "WAKE_URL"]);
  // Found by name, in commit order (oldest first): right after
  // I-preview-context, which a7a1554e descends from. A later milestone
  // (W6-step3, e15f7880, descends from a7a1554e) stays after it, so the api's
  // current milestone never falls back to D-4-wake.
  const at = api.baselines.findIndex(b => b.milestone === "D-4-wake");
  assert.deepEqual(api.baselines[at], { milestone: "D-4-wake", commit: D4_WAKE, floor: true });
  assert.equal(api.baselines[at - 1].milestone, "I-preview-context");
  assert.deepEqual(api.baselines.slice(at + 1).map(b => b.milestone).filter(m => m !== "W6-step3"), []);
  const root = new URL("../../../", import.meta.url).pathname;
  const loaded = await loadConfig({ ...parseArgs(["--plan"]), service: "api" }, root, {});
  assert.deepEqual(loaded.config.baselines.filter(b => b.floor === true && b.milestone === "D-4-wake"), [{ milestone: "D-4-wake", commit: D4_WAKE, floor: true }]);
  assert.equal(loaded.config.env.WAKE_INVOKER, "command-waker@graffiticode.iam.gserviceaccount.com");
});

// The D-4-wake floor holds the api at the wake code, as the real config gives
// it: an api below a7a1554e (stage 0's rollback target, a76ccc15) is never
// rolled back to, --below-baseline or not; the stage-1 revision (fc00cf43,
// which contains it, without the flag) is the activation's rollback target.
const BELOW_WAKE = "a76ccc15517d5c6f710dd98352aa4d7b8e5523b0";
const STAGE1 = "fc00cf43c611d96a54ef73462f8b8f38bd922696";
const wakeHistory = { git: { isAncestor: async (base, commit) => commit === base || (base === D4_WAKE && commit === STAGE1) } };
test("the D-4-wake floor: no api rollback below the wake code, --below-baseline or not; the stage-1 revision is a valid target", async t => {
  const root = new URL("../../../", import.meta.url).pathname;
  const loaded = await loadConfig({ ...parseArgs(["--plan"]), service: "api" }, root, {});
  const floored = withBaselines(loaded.config.baselines.filter(b => b.milestone === "D-4-wake"));
  const h = await harness(t);
  const old = await release(context, { ...source, commit: BELOW_WAKE }, { ...h.deps, ...wakeHistory });
  const stage1 = await release(floored, { ...source, commit: STAGE1 }, { ...h.deps, ...wakeHistory });
  assert.equal(stage1.previousTraffic[old.revision], 100);
  const before = h.calls.length;
  for (const allowBelowBaseline of [false, true]) {
    await assert.rejects(rollback(floored, stage1, { ...h.deps, ...wakeHistory, allowBelowBaseline, switchState: switchOff }),
      new RegExp(`${old.revision} is below the D-4-wake floor; refusing, with no override`));
  }
  assert.ok(!h.calls.slice(before).some(c => c.includes("update-traffic")));
  // Nothing below it is released either.
  const fresh = await harness(t);
  await assert.rejects(release(floored, { ...source, commit: BELOW_WAKE }, { ...fresh.deps, ...wakeHistory }), /is below the D-4-wake floor; refusing to release it, with no override/);
  // The activation's own rollback target, the stage-1 revision, is above it.
  const activation = await release(floored, { ...source, commit: STAGE1 }, { ...h.deps, ...wakeHistory });
  assert.equal((await rollback(floored, activation, { ...h.deps, ...wakeHistory })).status, "rolled-back");
});

test("Policy requires Broker's C5d-refusal and I-installations, resolved both ways from the repository's deploy.json", async () => {
  const root = new URL("../../../", import.meta.url).pathname;
  const policy = await loadConfig({ ...parseArgs(["--plan"]), service: "policy" }, root, {});
  assert.deepEqual(policy.requires.map(r => [r.service, r.milestone, r.commit]), [["broker", "C5d-refusal", C5D_REFUSAL], ["broker", "I-installations", B_INSTALLATIONS]]);
  const broker = await loadConfig({ ...parseArgs(["--plan"]), service: "broker" }, root, {});
  // Policy's requirement (the api, l0013r and l0176r add theirs for C5d activation, below).
  assert.deepEqual(broker.requiredBy.filter(r => r.service === "policy").map(r => [r.service, r.milestone, r.commit]), [["policy", "C5d-refusal", C5D_REFUSAL], ["policy", "I-installations", B_INSTALLATIONS]]);
  // Only Policy requires Broker's I-installations.
  assert.deepEqual(broker.requiredBy.filter(r => r.milestone === "I-installations").map(r => r.service), ["policy"]);
  // Broker's own requirement on Policy is unchanged.
  assert.deepEqual(broker.requires.map(r => [r.service, r.milestone]), [["policy", "sexp"]]);
});

// C5d activation (docs/capability-policy-iam-review.md, Step 34): the api, l0013r and l0176r run
// snap commands through Policy's hold and Broker's atomic refusal, so each requires both
// milestones. None of them is released while a reachable Policy or Broker is below its
// milestone, and neither of those is rolled back below it.
const C5D_REQUIRERS = ["api", "l0013r", "l0176r"];
test("the api, l0013r and l0176r require Policy's C5d-hold and Broker's C5d-refusal, resolved both ways from the repository's deploy.json", async () => {
  const root = new URL("../../../", import.meta.url).pathname;
  for (const service of C5D_REQUIRERS) {
    const loaded = await loadConfig({ ...parseArgs(["--plan"]), service }, root, {});
    // C5d's two (the api also requires Policy's I-installations-2, below).
    assert.deepEqual(loaded.requires.filter(r => r.milestone.startsWith("C5d-")).map(r => [r.service, r.milestone, r.commit]),
      [["policy", "C5d-hold", C5D_HOLD], ["broker", "C5d-refusal", C5D_REFUSAL]], service);
  }
  const policy = await loadConfig({ ...parseArgs(["--plan"]), service: "policy" }, root, {});
  const broker = await loadConfig({ ...parseArgs(["--plan"]), service: "broker" }, root, {});
  const by = (loaded, milestone) => loaded.requiredBy.filter(r => r.milestone === milestone).map(r => r.service).sort();
  assert.deepEqual(by(policy, "C5d-hold"), [...C5D_REQUIRERS].sort());
  assert.deepEqual(by(broker, "C5d-refusal"), [...C5D_REQUIRERS, "policy"].sort());
});

const C5D_REQUIRES = [
  { service: "policy", cloudService: "policy", project: "graffiticode", region: "us-central1", milestone: "C5d-hold", commit: C5D_HOLD },
  { service: "broker", cloudService: "broker", project: "graffiticode", region: "us-central1", milestone: "C5d-refusal", commit: C5D_REFUSAL },
];
const c5dRequiring = { ...context, requires: C5D_REQUIRES };
// services: { policy: { name: { commit, percent?, tag? } }, broker: { ... } }
const withServices = (h, services) => async (args, ...rest) => {
  const revisions = services[args[3]];
  if (args[1] === "services" && args[2] === "describe" && revisions) {
    return { status: { traffic: Object.entries(revisions).map(([revisionName, r]) => ({ revisionName, ...(r.percent ? { percent: r.percent } : {}), ...(r.tag ? { tag: r.tag } : {}) })) } };
  }
  if (args[1] === "revisions" && args[2] === "describe") {
    for (const revs of Object.values(services)) {
      if (revs[args[3]]) return { metadata: { labels: { "commit-sha": revs[args[3]].commit, "gc-dirty": "false" } } };
    }
  }
  return h.deps.cloud(args, ...rest);
};

test("a C5d requirer isn't promoted while a reachable Policy is below C5d-hold or a reachable Broker is below C5d-refusal", async t => {
  const cases = [
    // A Policy with the refusal but not the hold is below C5d-hold.
    { below: "policy", old: { "policy-old": { commit: C5D_REFUSAL, tag: "old" } }, message: /Requires policy at its C5d-hold milestone, but policy-old is reachable below it\. Not promoted/ },
    { below: "broker", old: { "broker-old": { commit: C5D_PLAN, tag: "old" } }, message: /Requires broker at its C5d-refusal milestone, but broker-old is reachable below it\. Not promoted/ },
  ];
  for (const { below, old, message } of cases) {
    const h = await harness(t);
    const services = {
      policy: { "policy-hold": { commit: C5D_HOLD, percent: 100 } },
      broker: { "broker-refusal": { commit: C5D_REFUSAL, percent: 100 } },
    };
    Object.assign(services[below], old);
    const cloud = withServices(h, services);
    await assert.rejects(release(c5dRequiring, source, { ...h.deps, cloud, ...c5dHistory }), message, below);
    assert.equal(h.getReceipt().failedAt, "candidate", below);
    assert.equal(promotions(h).length, 0, below);
    const check = await releaseCheck(c5dRequiring, { ...h.deps, cloud, ...c5dHistory });
    assert.equal(check.ok, false, below);
    assert.deepEqual(check.requires, [{ service: below, milestone: below === "policy" ? "C5d-hold" : "C5d-refusal", below: Object.keys(old) }], below);
    // With the old revision gone, both requirements hold: released, and release-check passes.
    for (const name of Object.keys(old)) delete services[below][name];
    assert.equal((await release(c5dRequiring, source, { ...h.deps, cloud, ...c5dHistory })).status, "released", below);
    const after = await releaseCheck(c5dRequiring, { ...h.deps, cloud, ...c5dHistory });
    assert.deepEqual([after.requires, after.ok], [[], true], below);
  }
});

// The Policy slice after I2b: Policy lifts its item-scope refusal outside
// Graffiticode only while every reachable Broker names item objects per
// installation. A Policy candidate isn't promoted, and release-check fails,
// while a reachable Broker is below I-installations.
test("Policy isn't promoted while a reachable Broker is below I-installations", async t => {
  const requiring = {
    ...context,
    requires: [
      { service: "broker", cloudService: "broker", project: "graffiticode", region: "us-central1", milestone: "C5d-refusal", commit: C5D_REFUSAL },
      { service: "broker", cloudService: "broker", project: "graffiticode", region: "us-central1", milestone: "I-installations", commit: B_INSTALLATIONS },
    ]
  };
  // The Broker serving before I2b's release was above C5d-refusal and below I-installations.
  for (const older of [IB_BASE, IB_TIP, C5D_REFUSAL]) {
    const h = await harness(t);
    const services = { broker: { "broker-i2b": { commit: B_INSTALLATIONS, percent: 100 }, "broker-old": { commit: older, tag: "old" } } };
    const cloud = withServices(h, services);
    await assert.rejects(release(requiring, source, { ...h.deps, cloud, ...ibHistory }), /Requires broker at its I-installations milestone, but broker-old is reachable below it\. Not promoted/, older);
    assert.equal(promotions(h).length, 0, older);
    const check = await releaseCheck(requiring, { ...h.deps, cloud, ...ibHistory });
    assert.deepEqual([check.ok, check.requires], [false, [{ service: "broker", milestone: "I-installations", below: ["broker-old"] }]], older);
    delete services.broker["broker-old"];
    assert.equal((await release(requiring, source, { ...h.deps, cloud, ...ibHistory })).status, "released", older);
    const after = await releaseCheck(requiring, { ...h.deps, cloud, ...ibHistory });
    assert.deepEqual([after.requires, after.ok], [[], true], older);
  }
});

// I3: the api attests installations to Policy, so it requires Policy's
// I-installations-2 (I2.2's item, publication and token enforcement, over
// I2.1's attestation intake). It isn't promoted, and release-check fails,
// while a reachable Policy is below it.
test("the api requires Policy's I-installations-2, resolved both ways from the repository's deploy.json", async () => {
  const root = new URL("../../../", import.meta.url).pathname;
  const api = await loadConfig({ ...parseArgs(["--plan"]), service: "api" }, root, {});
  assert.deepEqual(api.requires.map(r => [r.service, r.milestone, r.commit]), [
    ["policy", "C5d-hold", C5D_HOLD], ["broker", "C5d-refusal", C5D_REFUSAL], ["policy", "I-installations-2", I_INSTALLATIONS_2],
    ["policy", "I-preview-context", I_PREVIEW_CONTEXT], ["policy", "D-3-code", D3_CODE], ["policy", "D-4-code", D4_CODE],
  ]);
  const policy = await loadConfig({ ...parseArgs(["--plan"]), service: "policy" }, root, {});
  assert.deepEqual(policy.requiredBy.filter(r => r.milestone === "I-installations-2").map(r => r.service), ["api"]);
  // The registry is pinned and lenient identity is on, for I3–I6 only.
  const raw = JSON.parse(await readFile(new URL("../../../deploy.json", import.meta.url), "utf8"));
  assert.equal(raw.services.api.secrets.INSTALLATION_REGISTRY, "installation-registry:2");
  assert.equal(raw.services.api.env.INSTALLATION_IDENTITY_LENIENT, "1");
  // I3p: Policy reads a system preview with no preview context as
  // Graffiticode's only while lenient; every pinned L0176 sends none.
  assert.equal(raw.services.policy.env.INSTALLATION_IDENTITY_LENIENT, "1");
});

test("the api isn't promoted while a reachable Policy is below I-installations-2", async t => {
  const requiring = { ...context, requires: [{ service: "policy", cloudService: "policy", project: "graffiticode", region: "us-central1", milestone: "I-installations-2", commit: I_INSTALLATIONS_2 }] };
  for (const older of [I_INSTALLATIONS, I2_TIP]) {
    const h = await harness(t);
    const services = { policy: { "policy-i22": { commit: I_INSTALLATIONS_2, percent: 100 }, "policy-old": { commit: older, tag: "old" } } };
    const cloud = withServices(h, services);
    await assert.rejects(release(requiring, source, { ...h.deps, cloud, ...i2History }), /Requires policy at its I-installations-2 milestone, but policy-old is reachable below it\. Not promoted/, older);
    assert.equal(promotions(h).length, 0, older);
    delete services.policy["policy-old"];
    assert.equal((await release(requiring, source, { ...h.deps, cloud, ...i2History })).status, "released", older);
    assert.deepEqual((await releaseCheck(requiring, { ...h.deps, cloud, ...i2History })).ok, true, older);
  }
});

// The owner's review of #405: a floor governs promotion of a candidate staged
// before it was added, by the candidate's own provenance; and a floored
// service is never released dirty.
test("a candidate staged below a floor installed since is never promoted", async t => {
  const h = await harness(t);
  const staged = await release(context, { ...source, commit: SLICE3B }, { ...h.deps, stage: true });
  const floored = withBaselines([{ milestone: "C5a-scopes", commit: C5A, floor: true }]);
  await assert.rejects(promote(floored, staged, stagedEvidence(staged), { ...h.deps, ...c5History }), /api-[^ ]+ is below the C5a-scopes floor; refusing, with no override. Not promoted/);
  assert.equal(h.calls.filter(c => c.includes("update-traffic")).length, 0);
  // A candidate at the floor promotes as before.
  const ok = await harness(t);
  const atFloor = await release(floored, { ...source, commit: C5A }, { ...ok.deps, ...c5History, stage: true });
  assert.equal((await promote(floored, atFloor, stagedEvidence(atFloor), { ...ok.deps, ...c5History })).status, "released");
});

test("a floored service is released only from a clean commit, --allow-dirty or not", async t => {
  const h = await harness(t);
  const floored = withBaselines([{ milestone: "C5a-scopes", commit: C5A, floor: true }]);
  await assert.rejects(release(floored, { ...source, commit: C5A, dirty: true }, { ...h.deps, ...c5History }), /released only from a clean commit.*Nothing built/);
  assert.deepEqual(h.calls, []);
  // A service without a floor may still release dirty, as before.
  const free = await harness(t);
  assert.ok((await release(context, { ...source, dirty: true }, free.deps)).revision);
});

test("a release of a floored service needs the Git history to check the floor", async t => {
  const h = await harness(t);
  await assert.rejects(release(withBaselines([{ milestone: "B5", commit: B, floor: true }]), source, h.deps), /needs the local Git history/);
});

test("a service that enforces the switch never rolls back below its first milestone", async t => {
  const h = await harness(t);
  const receipt = await release(context, source, h.deps);
  const guarded = withBaselines([{ milestone: "W0", commit: B }], { enforcesSwitch: true });
  await assert.rejects(rollback(guarded, receipt, { ...h.deps, git, allowBelowBaseline: true, switchState: switchOff }), /predates the W0 milestone/);
});

test("a switch-enforcing service may roll back between milestones, below-baseline and switched off", async t => {
  const h = await harness(t);
  const first = await release(context, source, h.deps);
  const second = await release(context, { ...source, commit: C }, h.deps);
  assert.equal(second.previousTraffic[first.revision], 100);
  const guarded = withBaselines([{ milestone: "W0", commit: B }, { milestone: "W2", commit: C }], { enforcesSwitch: true });
  await assert.rejects(rollback(guarded, second, { ...h.deps, git, switchState: switchOff }), /below the W2 milestone/);
  const reverted = await rollback(guarded, second, { ...h.deps, git, allowBelowBaseline: true, switchState: switchOff });
  assert.deepEqual(reverted.rolledBackBelowBaseline, [first.revision]);
});

test("release-check fails on stale tags and on old code redeployed under a new release id", async t => {
  const h = await harness(t, { tags: ["old-1"] });
  const receipt = await release(context, source, h.deps);
  const guarded = withBaselines([{ milestone: "W0", commit: B }], { retireTags: true });
  const dirty = await releaseCheck(guarded, { ...h.deps, git });
  assert.equal(dirty.ok, false);
  assert.deepEqual(dirty.staleTags, ["old-1"]);
  assert.deepEqual(dirty.belowBaseline, []);
  await retireTags(guarded, { ...h.deps, keep: [receipt.id] });
  assert.equal((await releaseCheck(guarded, { ...h.deps, git })).ok, true);
  // A fresh release of an older commit: new release id, old code.
  await release(context, { ...source, commit: A }, h.deps);
  const old = await releaseCheck(guarded, { ...h.deps, git });
  assert.equal(old.ok, false);
  assert.equal(old.belowBaseline.length, 1);
  assert.deepEqual(await belowBaseline(guarded, ["api-old"], { ...h.deps, git }), ["api-old"]);
});

test("baselines, enforcesSwitch and protectedExecution are validated, and the new flags parse", async t => {
  assert.equal(parseArgs(["release-check", "policy", "--json"]).command, "release-check");
  assert.equal(parseArgs(["rollback", "api", "--release", "r1-abc123", "--below-baseline"])["below-baseline"], true);
  const root = await mkdtemp(path.join(tmpdir(), "deploy-config-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const write = service => writeFile(path.join(root, "deploy.json"), JSON.stringify({
    version: 1, environments: { production: { project: "graffiticode", region: "us-central1" } }, services: { api: { ...config, ...service } }
  }));
  await write({ baselines: [{ milestone: "W0", commit: B }], enforcesSwitch: true, protectedExecution: { policyUrl: "https://policy.example", brokerUrl: "https://broker.example" } });
  assert.equal((await loadConfig(parseArgs(["--plan"]), root, {})).config.baselines[0].milestone, "W0");
  await write({ baselines: [{ milestone: "B5", commit: B, floor: true }] });
  assert.equal((await loadConfig(parseArgs(["--plan"]), root, {})).config.baselines[0].floor, true);
  for (const bad of [
    { baselines: [] },
    { baselines: [{ milestone: "W0", commit: "rmuqbq6tq-d97b10" }] },
    { baselines: [{ milestone: "W0", commit: B }, { milestone: "W0", commit: C }] },
    { baselines: { milestone: "W0", commit: B } },
    { baselines: [{ milestone: "B5", commit: B, floor: "yes" }] },
    { enforcesSwitch: "yes" },
    { protectedExecution: { policyUrl: "http://policy.example", brokerUrl: "https://broker.example" } }
  ]) {
    await write(bad);
    await assert.rejects(loadConfig(parseArgs(["--plan"]), root, {}), /baselines must be|enforcesSwitch must be|protectedExecution must be/);
  }
});

// The build's status, not its log stream, decides when a build is done
// (a `gcloud builds log --stream` once outlived its successful build by an hour).
const neverEnds = () => {
  const stream = { stopped: false, done: new Promise(() => {}), stop: () => { stream.stopped = true; } };
  return stream;
};
const describing = statuses => {
  const asked = [];
  return { asked, cloud: async args => { asked.push(args); return { status: statuses[Math.min(asked.length - 1, statuses.length - 1)] }; } };
};
const noWait = async () => {};

test("a build is done when Cloud Build says so, polling until then", async () => {
  const { asked, cloud } = describing(["QUEUED", "WORKING", "WORKING", "SUCCESS"]);
  const slept = [];
  const build = await waitForBuild("build-1", { cloud, sleep: async ms => { slept.push(ms); }, pollMs: 7 });
  assert.equal(build.status, "SUCCESS");
  assert.deepEqual(asked, Array(4).fill(["builds", "describe", "build-1"]));
  assert.deepEqual(slept, [7, 7, 7]);
});

test("a log stream that never closes is stopped after the grace period, and holds nothing", async () => {
  const stream = neverEnds();
  const { cloud } = describing(["WORKING", "SUCCESS"]);
  const slept = [];
  const build = await waitForBuild("build-1", { cloud, streamLog: () => stream, sleep: async ms => { slept.push(ms); }, pollMs: 7, graceMs: 2000 });
  assert.equal(build.status, "SUCCESS");
  assert.deepEqual(slept, [7, 2000]);
  assert.equal(stream.stopped, true);
});

test("a log stream that ends lets the release go on at once; one that fails is only reported", async () => {
  const { cloud } = describing(["SUCCESS"]);
  const forever = () => new Promise(() => {});
  const ended = { done: Promise.resolve(), stop: () => {} };
  assert.equal((await waitForBuild("build-1", { cloud, streamLog: () => ended, sleep: forever })).status, "SUCCESS");
  const logged = [];
  const failing = { done: Promise.reject(new Error("gcloud builds log failed (1)")), stop: () => {} };
  const build = await waitForBuild("build-1", { cloud, streamLog: () => failing, sleep: forever, log: m => logged.push(m) });
  assert.equal(build.status, "SUCCESS");
  assert.deepEqual(logged, ["(build log stream stopped: gcloud builds log failed (1))"]);
});

test("a failed build stops its stream and deploys nothing, however the stream behaves", async t => {
  const h = await harness(t, { buildFailure: true });
  const stream = neverEnds();
  await assert.rejects(release(context, source, { ...h.deps, streamLog: () => stream, sleep: noWait }), /FAILURE; nothing deployed/);
  assert.equal(stream.stopped, true);
  assert.ok(!h.calls.some(c => c[1] === "deploy"));
});

test("a release completes past a log stream that never closes", async t => {
  const h = await harness(t);
  const stream = neverEnds();
  const receipt = await release(context, source, { ...h.deps, streamLog: () => stream, sleep: noWait });
  assert.equal(receipt.status, "released");
  assert.equal(stream.stopped, true);
  assert.ok(!h.calls.some(c => c[0] === "builds" && c[1] === "log"));
});

test("streamOutput reports a stopped command as ended, and a failing one as failed", async () => {
  const sleeper = streamOutput(process.execPath, ["-e", "setTimeout(() => {}, 60000)"]);
  sleeper.stop();
  await sleeper.done;
  await assert.rejects(streamOutput(process.execPath, ["-e", "process.exit(3)"]).done, /failed \(3\)/);
});

// Approved revisions (capability plan W4, section A): a pinnable service's
// releases are recorded as approved before they serve, its approved tags stay,
// and release-check covers every reachable revision.
const pinnable = { ...context, config: { ...config, pinnable: { lang: "0176" }, retireTags: true } };
const memoryRevisions = (calls = []) => {
  const records = new Map();
  return {
    records,
    fail: false,
    async approve(record) {
      calls.push(["approve", record.revision]);
      if (this.fail) throw new Error("revisions store unavailable");
      if (records.has(record.revision)) throw new Error(`Approving ${record.revision} failed: 409`);
      records.set(record.revision, structuredClone(record));
      return record;
    },
    async list() { return new Map(records); },
  };
};

test("a pinnable release is approved before it serves, with its tag, digest and commit", async t => {
  const h = await harness(t);
  const revisions = memoryRevisions(h.calls);
  const receipt = await release(pinnable, source, { ...h.deps, revisions });
  const approvedAt = h.calls.findIndex(c => c[0] === "approve");
  const promotedAt = h.calls.findIndex(c => c.some(a => String(a).startsWith("--to-revisions=")));
  assert.ok(approvedAt >= 0 && approvedAt < promotedAt, "approved before promotion");
  const record = revisions.records.get(receipt.revision);
  assert.deepEqual({ ...record, approvedAt: undefined }, {
    lang: "0176",
    service: "api",
    revision: receipt.revision,
    tag: receipt.id,
    tagUrl: `https://${receipt.id}---api-example.run.app`,
    imageDigest: digest,
    commit: source.commit,
    releaseId: receipt.id,
    contractVersions: [1],
    status: "approved",
    approvedAt: undefined,
  });
  assert.equal(receipt.approval.revision, receipt.revision);
  // Its own tag is kept; an unknown old tag is not.
  assert.deepEqual(receipt.retiredTags, []);
  // Nothing retired, so no retirement time.
  assert.equal(receipt.tagsRetiredAt, undefined);
});

test("a pinnable release whose approval fails is never promoted", async t => {
  const h = await harness(t);
  const revisions = memoryRevisions(h.calls);
  revisions.fail = true;
  await assert.rejects(release(pinnable, source, { ...h.deps, revisions }), /revisions store unavailable/);
  assert.ok(!h.calls.some(c => c.some(a => String(a).startsWith("--to-revisions="))));
  assert.equal(h.getReceipt().status, "failed");
  await assert.rejects(release(pinnable, source, h.deps), /needs the revisions store/);
});

// A retired revision keeps its tag through retirement's wait for proofs issued
// before it (and after an interruption there): only retirement removes it.
const retirementRecords = revisions => {
  revisions.records.set("api-kept-1", { revision: "api-kept-1", status: "approved" });
  revisions.records.set("api-going-1", { revision: "api-going-1", status: "retiring" });
  revisions.records.set("api-waiting-1", { revision: "api-waiting-1", status: "retired", retiredAt: new Date().toISOString() });
  revisions.records.set("api-gone-1", { revision: "api-gone-1", status: "retired", tagRemovedAt: new Date().toISOString() });
};

test("tag retirement keeps the tags retirement still owns, and removes the rest", async t => {
  const h = await harness(t, { tags: ["kept-1", "going-1", "waiting-1", "gone-1", "unknown-1"] });
  const revisions = memoryRevisions();
  retirementRecords(revisions);
  const retired = await retireTags(pinnable, { ...h.deps, revisions });
  assert.deepEqual(retired.sort(), ["gone-1", "unknown-1"]);
  await assert.rejects(retireTags(pinnable, h.deps), /needs the revisions store/);
});

test("a release's own tag cleanup never cuts a retirement's wait short", async t => {
  const h = await harness(t, { tags: ["kept-1", "going-1", "waiting-1", "gone-1"] });
  const revisions = memoryRevisions();
  retirementRecords(revisions);
  const receipt = await release(pinnable, source, { ...h.deps, revisions });
  assert.deepEqual(receipt.retiredTags, ["gone-1"]);
});

test("release-check for a pinnable service covers every reachable revision", async t => {
  const h = await harness(t, { tags: ["held-1"] });
  const revisions = memoryRevisions();
  // Released without retiring tags, so the unknown held-1 is still reachable.
  const receipt = await release({ ...pinnable, config: { ...pinnable.config, retireTags: false } }, source, { ...h.deps, revisions });
  const guarded = { ...pinnable, config: { ...pinnable.config, baselines: [{ milestone: "W4", commit: B }] } };
  // api-held-1 is reachable by its tag and unknown to the store; api-old
  // stopped serving at promotion and has no tag, so it's unreachable.
  const first = await releaseCheck(guarded, { ...h.deps, git, revisions });
  assert.equal(first.ok, false);
  assert.deepEqual(first.revisions.reachable, ["api-held-1", receipt.revision].sort());
  assert.deepEqual(first.revisions.unapproved, ["api-held-1"]);
  assert.deepEqual(first.staleTags, ["held-1"]);
  // Approved but built from old code: a retained tag is checked against the milestone too.
  revisions.records.set("api-held-1", { revision: "api-held-1", status: "approved", contractVersions: [1] });
  const tagged = await releaseCheck(guarded, { ...h.deps, git, revisions });
  assert.deepEqual(tagged.staleTags, []);
  assert.deepEqual(tagged.belowBaseline, ["api-held-1"]);
  assert.equal(tagged.ok, false);
  for (const [status, key] of [["retiring", "retiring"], ["retired", "retired"]]) {
    revisions.records.set("api-held-1", { revision: "api-held-1", status, contractVersions: [1] });
    assert.deepEqual((await releaseCheck(guarded, { ...h.deps, git, revisions })).revisions[key], ["api-held-1"]);
  }
  const v2 = { ...guarded, config: { ...guarded.config, pinnable: { lang: "0176", minContractVersion: 2 } } };
  assert.ok((await releaseCheck(v2, { ...h.deps, git, revisions })).revisions.unsupportedContract.includes(receipt.revision));
});

// C5a slice 6 (decision 10): a revision meets the contract floor when it
// declares the floor or any later version, so l0013r's v3-only revisions are
// never reported unsupported at a floor of 2; one declaring only versions
// below the floor is.
test("a revision meets the contract floor with the floor or a later version", async () => {
  const service = { status: { traffic: [{ revisionName: "v3-only", percent: 100 }, { revisionName: "v1-only", tag: "old" }, { revisionName: "both", tag: "both" }] } };
  const records = new Map([
    ["v3-only", { status: "approved", contractVersions: [3] }],
    ["v1-only", { status: "approved", contractVersions: [1] }],
    ["both", { status: "approved", contractVersions: [1, 2] }],
  ]);
  assert.deepEqual(reachableProblems(service, records, { minContractVersion: 2 }).unsupportedContract, ["v1-only"]);
  assert.deepEqual(reachableProblems(service, records, { minContractVersion: 3 }).unsupportedContract, ["both", "v1-only"]);
  // The repository's l0013r is pinnable at [3] only, with Policy and Broker
  // configured, and no other compiler declares 3 (decision 10).
  const raw = JSON.parse(await readFile(new URL("../../../deploy.json", import.meta.url), "utf8"));
  assert.deepEqual(raw.services.l0013r.pinnable, { lang: "0013", contractVersions: [3] });
  assert.equal(raw.services.l0013r.env.POLICY_URL, raw.services.l0176r.env.POLICY_URL);
  assert.equal(raw.services.l0013r.env.BROKER_URL, raw.services.l0176r.env.BROKER_URL);
  assert.equal(raw.services.l0013r.env.PREFLIGHT_GATEWAYS, raw.services.l0176r.env.PREFLIGHT_GATEWAYS);
  // C5d's drive twin was the one other until its teardown (IAM review Step 32, 2026-11-21; Step 32a's fresh drive restored it for run d1ca6da0 only).
  for (const [name, service] of Object.entries(raw.services)) {
    if (name !== "l0013r" && service.pinnable) assert.ok(!(service.pinnable.contractVersions ?? [1]).includes(3), name);
  }
});

test("reachable problems and retained tags are judged per revision", () => {
  const service = { status: { traffic: [{ revisionName: "s-a", percent: 100 }, { revisionName: "s-b", tag: "b" }, { revisionName: "s-c", tag: "c" }] } };
  const records = new Map([["s-a", { status: "approved", contractVersions: [1, 2] }], ["s-b", { status: "retiring", contractVersions: [1] }]]);
  assert.deepEqual(reachableProblems(service, records, { minContractVersion: 2 }), { reachable: ["s-a", "s-b", "s-c"], unapproved: ["s-c"], retiring: ["s-b"], retired: [], unsupportedContract: [] });
  assert.deepEqual(retainedTags(service, records), ["b"]);
  const retiring = new Map([["s-b", { status: "retired" }], ["s-c", { status: "retired", tagRemovedAt: "t" }]]);
  assert.deepEqual(retainedTags(service, retiring), ["b"]);
});

test("approve records a revision released before its service was pinnable, once", async t => {
  const h = await harness(t);
  const revisions = memoryRevisions();
  const receipt = await release(context, source, h.deps);
  const approved = await approveReleased(pinnable, receipt, { ...h.deps, revisions });
  assert.equal(approved.approval.status, "approved");
  assert.equal(revisions.records.get(receipt.revision).tag, receipt.id);
  await assert.rejects(approveReleased(pinnable, receipt, { ...h.deps, revisions }), /409/);
  await assert.rejects(approveReleased(pinnable, { ...receipt, status: "failed" }, { ...h.deps, revisions }), /not a released api revision/);
  await assert.rejects(approveReleased(context, receipt, { ...h.deps, revisions }), /not pinnable/);
});

// C6: a staged revision commands pin before it serves (the fault-test
// compiler) is approved explicitly, with no traffic change.
test("approve --staged records a staged revision, moves no traffic, and is never implied", async t => {
  const h = await harness(t);
  const revisions = memoryRevisions();
  const staged = await release(pinnable, source, { ...h.deps, revisions, stage: true });
  assert.equal(staged.status, "staged");
  const before = traffic(await h.deps.cloud(["run", "services", "describe", "api"]));
  await assert.rejects(approveReleased(pinnable, staged, { ...h.deps, revisions }), /not a released api revision \(approve a staged one with --staged\)/);
  const approved = await approveReleased(pinnable, staged, { ...h.deps, revisions, staged: true });
  assert.equal(approved.status, "staged");
  assert.equal(approved.approval.status, "approved");
  const record = revisions.records.get(staged.revision);
  assert.equal(record.staged, true);
  assert.equal(record.tag, staged.id);
  assert.match(record.tagUrl, new RegExp(staged.id));
  // Traffic is exactly what it was.
  assert.deepEqual(traffic(await h.deps.cloud(["run", "services", "describe", "api"])), before);
  // --staged takes only a staged receipt.
  const released = await release(pinnable, source, { ...h.deps, revisions });
  await assert.rejects(approveReleased(pinnable, released, { ...h.deps, revisions, staged: true }), /not a staged api revision/);
  assert.equal(parseArgs(["approve", "l0176r", "--release", "r1-abc", "--staged"]).staged, true);
  assert.throws(() => parseArgs(["l0176r", "--staged"]), /--staged applies only to approve/);
});

test("the revisions client creates a record only if absent, and reads every page", async () => {
  const sent = [];
  const pages = [
    { documents: [{ fields: encodeFields({ revision: "l0176-a", status: "approved", contractVersions: [1] }) }], nextPageToken: "p2" },
    { documents: [{ fields: encodeFields({ revision: "l0176-b", status: "retired", contractVersions: [1, 2] }) }] },
  ];
  const firestore = async (method, resource, body) => {
    sent.push([method, resource, body]);
    return method === "GET" ? { status: 200, json: pages.shift() } : { status: 200, json: {} };
  };
  const client = createRevisionClient({ project: "graffiticode", pinnable: { lang: "0176" } }, firestore);
  await client.approve({ revision: "l0176-a", status: "approved", contractVersions: [1], approvedAt: new Date("2026-10-06T00:00:00Z") });
  assert.equal(sent[0][0], "PATCH");
  assert.equal(sent[0][1], "projects/graffiticode/databases/revisions/documents/languages/0176/revisions/l0176-a?currentDocument.exists=false");
  assert.deepEqual(decodeFields(sent[0][2].fields), { revision: "l0176-a", status: "approved", contractVersions: [1], approvedAt: "2026-10-06T00:00:00.000Z" });
  const records = await client.list();
  assert.deepEqual([...records.keys()], ["l0176-a", "l0176-b"]);
  assert.match(sent.at(-1)[1], /\?pageToken=p2$/);
  const refused = createRevisionClient({ project: "graffiticode", pinnable: { lang: "0176" } }, async () => ({ status: 409, json: { error: "exists" } }));
  await assert.rejects(refused.approve({ revision: "l0176-a" }), /409/);
});

test("pinnable is validated, and approve needs a release", async t => {
  assert.throws(() => parseArgs(["approve", "l0176"]), /approve requires --release/);
  assert.equal(parseArgs(["approve", "l0176", "--release", "r1-abc"]).command, "approve");
  const root = await mkdtemp(path.join(tmpdir(), "deploy-pinnable-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const write = async extra => writeFile(path.join(root, "deploy.json"), JSON.stringify({
    version: 1,
    environments: { production: { project: "graffiticode", region: "us-central1" } },
    services: { l0176: { ...config, service: undefined, ...extra } },
  }));
  const options = parseArgs(["l0176"]);
  for (const bad of [{ lang: "176" }, { lang: "0176", contractVersions: [] }, { lang: "0176", minContractVersion: 0 }, { lang: "0176", database: "Bad_Name" }, "0176"]) {
    await write({ pinnable: bad });
    await assert.rejects(loadConfig(options, root, {}), /pinnable must be/);
  }
  await write({ pinnable: { lang: "0176", contractVersions: [1, 2], minContractVersion: 2 } });
  assert.deepEqual((await loadConfig(options, root, {})).config.pinnable, { lang: "0176", contractVersions: [1, 2], minContractVersion: 2 });
});

// W4 (RELEASE-01): the contract minimum each reachable revision runs with.
const MIN = "POLICY_MIN_CONTRACT_VERSION";
const withMinimum = (env, minimum, extra = {}) => ({ ...context, config: { ...config, env: { ...config.env, ...env }, contractMinimum: minimum, ...extra } });

test("contractMinimum is validated, and from the floor this file's own value must keep it", async t => {
  const root = await mkdtemp(path.join(tmpdir(), "deploy-min-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const load = async entry => {
    await writeFile(path.join(root, "deploy.json"), JSON.stringify({
      version: 1, environments: { production: { project: "graffiticode", region: "us-central1" } }, services: { api: { ...config, ...entry } }
    }));
    return loadConfig(parseArgs(["--plan"]), root, {});
  };
  await load({ contractMinimum: { env: MIN } });
  await load({ contractMinimum: { env: MIN, floor: 2 }, env: { ...config.env, [MIN]: "2" } });
  await assert.rejects(load({ contractMinimum: { env: "lower" } }), /contractMinimum must be/);
  await assert.rejects(load({ contractMinimum: { env: MIN, floor: 3 } }), /contractMinimum must be/);
  await assert.rejects(load({ contractMinimum: { env: MIN, floor: 2 } }), /must be set in env to at least the contract floor 2/);
  await assert.rejects(load({ contractMinimum: { env: MIN, floor: 2 }, env: { ...config.env, [MIN]: "1" } }), /at least the contract floor 2/);
});

test("release-check reads the contract minimum of every reachable revision, retained tags included", async t => {
  const h = await harness(t);
  // Before the cutover: unset is the default (1), and fine.
  const before = withMinimum({}, { env: MIN });
  const old = await release(before, source, h.deps);
  assert.deepEqual((await releaseCheck(before, { ...h.deps, git })).contractMinimum, []);
  // The cutover release serves at 2, but the pre-cutover revision is still reachable by its tag.
  const cutover = withMinimum({ [MIN]: "2" }, { env: MIN, floor: 2 });
  const receipt = await release(cutover, source, h.deps);
  const after = await releaseCheck(cutover, { ...h.deps, git });
  assert.deepEqual(after.serving, [receipt.revision]);
  assert.equal(after.ok, false);
  assert.deepEqual(after.contractMinimum, [{ revision: old.revision, problem: "missing" }]);
  // Each kind of problem, on that tagged revision.
  const at = env => h.revisions.set(old.revision, { metadata: { labels: {} }, spec: { containers: [{ env }] } });
  const problemOf = async () => (await releaseCheck(cutover, { ...h.deps, git })).contractMinimum;
  at([{ name: MIN, value: "1" }]);
  assert.deepEqual(await problemOf(), [{ revision: old.revision, value: "1", problem: "below-floor" }]);
  at([{ name: MIN, value: "3" }]);
  assert.deepEqual(await problemOf(), [{ revision: old.revision, value: "3", problem: "invalid" }]);
  at([{ name: MIN, valueFrom: { secretKeyRef: { name: "s", key: "1" } } }]);
  assert.deepEqual(await problemOf(), [{ revision: old.revision, problem: "unreadable" }]);
  h.revisions.set(old.revision, { metadata: { labels: {} } });
  assert.deepEqual(await problemOf(), [{ revision: old.revision, problem: "unreadable" }]);
  at([{ name: MIN, value: "2" }]);
  assert.deepEqual(await problemOf(), []);
  assert.equal((await releaseCheck(cutover, { ...h.deps, git })).ok, true);
});

test("a configuration rollback from the same commit can't lower the contract minimum unnoticed", async t => {
  const h = await harness(t);
  // Both releases are built from one commit, so both meet the W4 baseline.
  const w4 = [{ milestone: "W4", commit: B }];
  const preCutover = withMinimum({ [MIN]: "1" }, { env: MIN }, { baselines: w4 });
  const cutover = withMinimum({ [MIN]: "2" }, { env: MIN, floor: 2 }, { baselines: w4, retireTags: true });
  const first = await release(preCutover, source, h.deps);
  const second = await release(cutover, source, h.deps);
  assert.equal(second.previousTraffic[first.revision], 100);
  assert.deepEqual(await belowBaseline(cutover, [first.revision], { ...h.deps, git }), []);
  await assert.rejects(rollback(cutover, second, { ...h.deps, git, switchState: switchOff }), new RegExp(`${first.revision} \\(${MIN} =1, below the floor 2\\) doesn't keep the contract minimum`));
  await assert.rejects(rollback(cutover, second, { ...h.deps, git, allowBelowBaseline: true, switchState: async () => ({ policy: true, broker: false }) }), /must be off/);
  const reverted = await rollback(cutover, second, { ...h.deps, git, allowBelowBaseline: true, switchState: switchOff });
  assert.deepEqual(reverted.rolledBackBelowContractMinimum, [{ revision: first.revision, value: "1", problem: "below-floor" }]);
  assert.equal(reverted.rolledBackBelowBaseline, undefined);
  // And protected execution can't be switched back on while it serves.
  const check = await releaseCheck(cutover, { ...h.deps, git });
  assert.equal(check.ok, false);
  assert.deepEqual(check.belowBaseline, []);
  assert.ok(check.contractMinimum.some(p => p.revision === first.revision && p.problem === "below-floor"));
});

// ISOLATE-01 (W5 stage 4): a compiler's network, proxy and CA, on every
// revision its traffic can reach, and never rolled back onto one without them.
const NETWORK = {
  network: "compilers",
  subnet: "compilers-us-central1",
  tags: ["compiler"],
  proxy: "http://10.10.0.2:3128",
  ca: { secret: "proxy-inspection-ca:1", path: "/etc/gc-proxy/ca.pem" },
  allow: ["policy-example.a.run.app"],
};
const networked = { ...context, config: { ...config, network: NETWORK } };

test("network is validated, and the proxy variables come only from it", async t => {
  const root = await mkdtemp(path.join(tmpdir(), "deploy-config-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const load = over => writeFile(path.join(root, "deploy.json"), JSON.stringify({ version: 1, environments: { production: { project: "graffiticode", region: "us-central1" } }, services: { api: { ...config, ...over } } }))
    .then(() => loadConfig(parseArgs([]), root, {}));
  assert.deepEqual((await load({ network: NETWORK })).config.network, NETWORK);
  for (const bad of [
    { ...NETWORK, ca: { ...NETWORK.ca, secret: "proxy-inspection-ca:latest" } },
    { ...NETWORK, proxy: "proxy.example" },
    { ...NETWORK, tags: [] },
    { ...NETWORK, allow: ["*.run.app"] },
    { ...NETWORK, ca: { ...NETWORK.ca, path: "relative/ca.pem" } },
  ]) await assert.rejects(load({ network: bad }), /network must be/);
  await assert.rejects(load({ network: NETWORK, env: { ...config.env, NO_PROXY: "*" } }), /NO_PROXY comes from network/);
});

test("a networked release deploys on the compiler network, through the proxy, trusting its CA", async t => {
  const h = await harness(t);
  const receipt = await release(networked, source, h.deps);
  const deploy = h.calls.find(c => c[1] === "deploy");
  for (const flag of ["--network=compilers", "--subnet=compilers-us-central1", "--vpc-egress=all-traffic", "--network-tags=compiler"]) assert.ok(deploy.includes(flag), flag);
  assert.ok(deploy.find(a => a.startsWith("--update-secrets=")).includes("/etc/gc-proxy/ca.pem=proxy-inspection-ca:1"));
  assert.deepEqual(networkEnv(NETWORK), { HTTPS_PROXY: NETWORK.proxy, HTTP_PROXY: NETWORK.proxy, NO_PROXY: METADATA_ONLY, NODE_EXTRA_CA_CERTS: "/etc/gc-proxy/ca.pem", NODE_USE_ENV_PROXY: "1" });
  assert.deepEqual(await networkProblems(networked, [receipt.revision], h.deps), []);
  // The secret check covers the CA too.
  assert.ok(h.calls.some(c => c[0] === "secrets" && c.includes("--secret=proxy-inspection-ca")));
});

test("release-check fails while any reachable revision lacks the network controls, retained tags included", async t => {
  const h = await harness(t, { tags: ["held-1"] });
  const receipt = await release(networked, source, h.deps);
  const check = await releaseCheck(networked, { ...h.deps, git });
  // The old serving revision is gone from traffic; the tagged one isn't.
  assert.equal(check.ok, false);
  assert.deepEqual(check.network.map(p => p.revision), ["api-held-1"]);
  assert.deepEqual(check.network[0].problems, ["network", "egress", ...NETWORK_ENV, "ca"]);
  assert.ok(!check.network.some(p => p.revision === receipt.revision));
});

test("each control is checked: a revision missing any one of them is reported for it", async t => {
  const h = await harness(t);
  const receipt = await release(networked, source, h.deps);
  const good = h.revisions.get(receipt.revision);
  const variant = (name, change) => { const r = structuredClone(good); change(r); h.revisions.set(name, r); return name; };
  const env = (r, k, v) => { r.spec.containers[0].env = r.spec.containers[0].env.map(e => (e.name === k ? { ...e, value: v } : e)); };
  const cases = {
    [variant("api-wide", r => env(r, "NO_PROXY", `${METADATA_ONLY},*.googleapis.com`))]: ["NO_PROXY"],
    [variant("api-direct", r => { r.metadata.annotations["run.googleapis.com/vpc-access-egress"] = "private-ranges-only"; })]: ["egress"],
    [variant("api-othernet", r => { r.metadata.annotations["run.googleapis.com/network-interfaces"] = JSON.stringify([{ network: "default", subnetwork: "default", tags: ["compiler"] }]); })]: ["network"],
    [variant("api-noca", r => { r.spec.containers[0].volumeMounts = []; })]: ["ca"],
    [variant("api-oldca", r => { r.spec.volumes[0].secret.items[0].key = "0"; })]: ["ca"],
  };
  const found = await networkProblems(networked, Object.keys(cases), h.deps);
  assert.deepEqual(Object.fromEntries(found.map(p => [p.revision, p.problems])), cases);
});

test("rollback refuses a target without the network controls, before moving traffic, with no override", async t => {
  const h = await harness(t);
  // api-old (serving before) predates the controls.
  const receipt = await release(networked, source, h.deps);
  const before = h.calls.length;
  for (const allowBelowBaseline of [false, true]) {
    await assert.rejects(rollback(networked, receipt, { ...h.deps, allowBelowBaseline, switchState: async () => ({ policy: false, broker: false }) }), /network controls \(ISOLATE-01\); refusing, with no override/);
  }
  assert.ok(!h.calls.slice(before).some(c => c.includes("update-traffic")));
});

test("rollback to an earlier controlled revision is allowed", async t => {
  const h = await harness(t);
  const first = await release(networked, source, h.deps);
  const second = await release(networked, { ...source, commit: "c".repeat(40) }, h.deps);
  assert.equal(second.previousTraffic[first.revision], 100);
  const rolled = await rollback(networked, second, h.deps);
  assert.equal(rolled.status, "rolled-back");
});

// removeEnv, forbiddenEnv and instance limits (system preview rate limits,
// release steps 5 and 6: a variable removed for good, and never reachable again).
const loader = async t => {
  const root = await mkdtemp(path.join(tmpdir(), "deploy-env-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return over => writeFile(path.join(root, "deploy.json"), JSON.stringify({ version: 1, environments: { production: { project: "graffiticode", region: "us-central1" } }, services: { api: { ...config, ...over } } }))
    .then(() => loadConfig(parseArgs(["--plan"]), root, {}));
};
const DIRECT = "SYSTEM_PREVIEW_DIRECT";
const carries = (h, revision) => h.revisions.get(revision).spec.containers[0].env.some(e => e.name === DIRECT);

test("removeEnv removes variables explicitly, and a name can't be both set and removed", async t => {
  const args = deployArgs({ ...config, removeEnv: [DIRECT, "OTHER"] }, { id: "release", commit: source.commit, image: `image@${digest}` });
  assert.ok(args.includes(`--remove-env-vars=${DIRECT},OTHER`));
  // Beside --update-env-vars, which still carries env.
  assert.ok(args.some(a => a.startsWith("--update-env-vars=") && a.includes("AUTH_URL=")));
  assert.ok(!deployArgs(config, { id: "release", commit: source.commit }).some(a => a.startsWith("--remove-env-vars")));
  const load = await loader(t);
  // --plan prints the resolved config, so removeEnv shows there.
  assert.deepEqual((await load({ removeEnv: [DIRECT] })).config.removeEnv, [DIRECT]);
  await assert.rejects(load({ removeEnv: ["AUTH_URL"] }), /AUTH_URL cannot be both set in env and listed in removeEnv/);
  await assert.rejects(load({ removeEnv: ["KEY"] }), /KEY is a secret mount; remove it with removeSecrets/);
  await assert.rejects(load({ removeEnv: ["GC_RELEASE"] }), /set by the deploy CLI/);
  await assert.rejects(load({ network: NETWORK, removeEnv: ["HTTPS_PROXY"] }), /set by the deploy CLI/);
  for (const bad of [[], ["bad-name"], [DIRECT, DIRECT], DIRECT, [1]]) await assert.rejects(load({ removeEnv: bad }), /removeEnv must be/);
});

test("a release with removeEnv deploys a revision without the variable", async t => {
  const h = await harness(t);
  const rollout = await release({ ...context, config: { ...config, env: { ...config.env, [DIRECT]: "1" } } }, source, h.deps);
  assert.ok(carries(h, rollout.revision));
  // Dropping it from env alone keeps it: --update-env-vars only adds.
  const kept = await release(context, source, h.deps);
  assert.ok(carries(h, kept.revision));
  const removed = await release({ ...context, config: { ...config, removeEnv: [DIRECT] } }, source, h.deps);
  assert.ok(!carries(h, removed.revision));
  assert.ok(h.revisions.get(removed.revision).spec.containers[0].env.some(e => e.name === "AUTH_URL"));
});

test("forbiddenEnv is validated, and this file can't set what it forbids", async t => {
  const load = await loader(t);
  assert.deepEqual((await load({ forbiddenEnv: [DIRECT], removeEnv: [DIRECT] })).config.forbiddenEnv, [DIRECT]);
  await assert.rejects(load({ forbiddenEnv: ["AUTH_URL"] }), /AUTH_URL is in forbiddenEnv; it can't be set in env/);
  await assert.rejects(load({ forbiddenEnv: ["KEY"] }), /KEY is in forbiddenEnv; it can't be mounted/);
  await assert.rejects(load({ forbiddenEnv: ["GC_IMAGE_DIGEST"] }), /set by the deploy CLI/);
  for (const bad of [[], ["no-dash"], {}]) await assert.rejects(load({ forbiddenEnv: bad }), /forbiddenEnv must be/);
});

const forbidding = (extra = {}) => ({ ...context, config: { ...config, forbiddenEnv: [DIRECT], ...extra } });
const withDirect = (extra = {}) => ({ ...context, config: { ...config, env: { ...config.env, [DIRECT]: "1" }, ...extra } });

test("release-check fails while any reachable revision carries a forbidden variable, tagged ones included", async t => {
  const h = await harness(t);
  // The rollout revision (with the variable), then the gateway-only release:
  // the rollout one no longer serves, but its tag still reaches it.
  const rollout = await release(withDirect(), source, h.deps);
  const final = await release(forbidding({ removeEnv: [DIRECT] }), source, h.deps);
  const check = await releaseCheck(forbidding(), { ...h.deps, git });
  assert.deepEqual(check.serving, [final.revision]);
  assert.equal(check.ok, false);
  assert.deepEqual(check.forbiddenEnv, [{ revision: rollout.revision, problem: "forbidden", env: [DIRECT] }]);
  // Set to anything counts: an empty value, or a secret reference.
  for (const entry of [{ name: DIRECT, value: "" }, { name: DIRECT, valueFrom: { secretKeyRef: { name: "s", key: "1" } } }]) {
    h.revisions.get(rollout.revision).spec.containers[0].env = [entry];
    assert.deepEqual((await releaseCheck(forbidding(), { ...h.deps, git })).forbiddenEnv.map(p => p.revision), [rollout.revision]);
  }
  // In any container; and an unreadable revision fails too.
  h.revisions.get(rollout.revision).spec.containers = [{ env: [] }, { env: [{ name: DIRECT, value: "1" }] }];
  assert.equal((await releaseCheck(forbidding(), { ...h.deps, git })).forbiddenEnv.length, 1);
  h.revisions.set(rollout.revision, { metadata: { labels: {} } });
  assert.deepEqual((await releaseCheck(forbidding(), { ...h.deps, git })).forbiddenEnv, [{ revision: rollout.revision, problem: "unreadable" }]);
  // Once its tag is retired, the service passes.
  await retireTags(forbidding({ retireTags: true }), { ...h.deps, keep: [final.id] });
  const after = await releaseCheck(forbidding(), { ...h.deps, git });
  assert.deepEqual(after.forbiddenEnv, []);
  assert.equal(after.ok, true);
  // Without forbiddenEnv nothing is checked or reported.
  assert.equal((await releaseCheck(context, { ...h.deps, git })).forbiddenEnv, undefined);
});

test("with a gateway-only milestone: old code fails on the milestone, new code with the variable on forbiddenEnv, new code without it passes", async t => {
  const h = await harness(t);
  const guarded = forbidding({ baselines: [{ milestone: "W4", commit: A }, { milestone: "gateway-only", commit: B }], removeEnv: [DIRECT] });
  const retire = keep => retireTags(forbidding({ retireTags: true }), { ...h.deps, keep });
  // Old code, variable absent: below the milestone, nothing forbidden.
  await release(context, { ...source, commit: A }, h.deps);
  const old = await releaseCheck(guarded, { ...h.deps, git });
  assert.equal(old.ok, false);
  assert.equal(old.belowBaseline.length, 1);
  assert.deepEqual(old.forbiddenEnv, []);
  // New code with the variable (the rollout release): meets the milestone, fails on forbiddenEnv.
  const rollout = await release(withDirect(), source, h.deps);
  await retire([rollout.id]);
  const set = await releaseCheck(guarded, { ...h.deps, git });
  assert.deepEqual(set.belowBaseline, []);
  assert.deepEqual(set.forbiddenEnv.map(p => p.revision), [rollout.revision]);
  assert.equal(set.ok, false);
  // New code without it.
  const final = await release(guarded, source, h.deps);
  await retire([final.id]);
  const ok = await releaseCheck(guarded, { ...h.deps, git });
  assert.deepEqual([ok.belowBaseline, ok.forbiddenEnv, ok.ok], [[], [], true]);
});

test("a candidate that inherits a forbidden variable is never promoted", async t => {
  const h = await harness(t);
  await release(withDirect(), source, h.deps);
  // forbiddenEnv without removeEnv: the template still carries the variable.
  await assert.rejects(release(forbidding(), source, h.deps), /carries forbidden SYSTEM_PREVIEW_DIRECT; add it to removeEnv\. Not promoted/);
  assert.equal(h.getReceipt().failedAt, "candidate");
  assert.equal(h.calls.filter(c => c.includes("update-traffic") && c.some(a => a.startsWith("--to-revisions="))).length, 1);
  assert.equal((await release(forbidding({ removeEnv: [DIRECT] }), source, h.deps)).status, "released");
});

test("rollback refuses a same-commit target carrying a forbidden variable, before moving traffic, with no override", async t => {
  const h = await harness(t);
  const baselines = [{ milestone: "gateway-only", commit: B }];
  // Both from one commit: the target meets every baseline.
  const rollout = await release(withDirect({ baselines }), source, h.deps);
  const final = await release(forbidding({ removeEnv: [DIRECT], baselines }), source, h.deps);
  assert.equal(final.previousTraffic[rollout.revision], 100);
  assert.deepEqual(await belowBaseline(forbidding({ baselines }), [rollout.revision], { ...h.deps, git }), []);
  const before = h.calls.length;
  for (const allowBelowBaseline of [false, true]) {
    await assert.rejects(rollback(forbidding({ baselines }), final, { ...h.deps, git, allowBelowBaseline, switchState: switchOff }),
      new RegExp(`${rollout.revision} carries forbidden ${DIRECT} \\(forbiddenEnv\\); refusing, with no override`));
  }
  assert.ok(!h.calls.slice(before).some(c => c.includes("update-traffic")));
  assert.deepEqual(traffic(await h.deps.cloud(["run", "services", "describe", "api"])), { [final.revision]: 100 });
  // The same target without it rolls back.
  const container = h.revisions.get(rollout.revision).spec.containers[0];
  container.env = container.env.filter(e => e.name !== DIRECT);
  assert.deepEqual(await forbiddenEnvProblems(forbidding(), [rollout.revision], h.deps), []);
  assert.equal((await rollback(forbidding({ baselines }), final, { ...h.deps, git })).status, "rolled-back");
});

test("minInstances and maxInstances become deploy flags and are validated", async t => {
  const args = deployArgs({ ...config, minInstances: 0, maxInstances: 20 }, { id: "release", commit: source.commit });
  assert.ok(args.includes("--min-instances=0"));
  assert.ok(args.includes("--max-instances=20"));
  assert.ok(!deployArgs(config, { id: "release", commit: source.commit }).some(a => /--(min|max)-instances/.test(a)));
  const load = await loader(t);
  assert.equal((await load({ maxInstances: 20 })).config.maxInstances, 20);
  assert.equal((await load({ minInstances: 1, maxInstances: 1 })).config.minInstances, 1);
  for (const bad of [{ maxInstances: 0 }, { maxInstances: "20" }, { maxInstances: 2.5 }, { minInstances: -1 }]) await assert.rejects(load(bad), /Instances must be/);
  await assert.rejects(load({ minInstances: 5, maxInstances: 2 }), /minInstances cannot exceed maxInstances/);
});

test("concurrency becomes a deploy flag and is validated", async t => {
  assert.ok(deployArgs({ ...config, concurrency: 400 }, { id: "release", commit: source.commit }).includes("--concurrency=400"));
  assert.ok(!deployArgs(config, { id: "release", commit: source.commit }).some(a => a.startsWith("--concurrency")));
  const load = await loader(t);
  assert.equal((await load({ concurrency: 400 })).config.concurrency, 400);
  for (const bad of [{ concurrency: 0 }, { concurrency: 1001 }, { concurrency: "400" }, { concurrency: 2.5 }]) await assert.rejects(load(bad), /concurrency must be/);
});

test("an unknown setting is refused, not silently dropped", async t => {
  const load = await loader(t);
  await assert.rejects(load({ maxInstance: 20 }), /Unknown setting\(s\) for api: maxInstance/);
  await assert.rejects(load({ environments: { production: { minInstanecs: 1 } } }), /Unknown setting\(s\) for api: minInstanecs/);
  assert.ok(SETTINGS.includes("maxInstances") && SETTINGS.includes("minInstances"));
});

test("every service in this repository's deploy.json loads", async () => {
  const root = path.resolve(import.meta.dirname, "../../..");
  const raw = JSON.parse(await readFile(path.join(root, "deploy.json"), "utf8"));
  for (const service of Object.keys(raw.services)) {
    for (const env of Object.keys(raw.environments)) {
      assert.equal((await loadConfig({ ...parseArgs(["--plan"]), service, env }, root, {})).service, service);
    }
  }
});

// Cross-service requirements: broker refuses system-session tokens without
// Policy's `sexp` claim, so broker `requires` Policy's milestone. The harness
// service plays the requiring (or required) side; `policy` is a second fake
// service whose revisions carry provenance labels.
const SEXP = { service: "policy", cloudService: "policy", project: "graffiticode", region: "us-central1", milestone: "sexp", commit: B };
const requiring = { ...context, requires: [SEXP] };
const requiredBy = (extra = {}) => ({ ...context, config: { ...config, baselines: [{ milestone: "sexp", commit: B }], ...extra }, requiredBy: [{ service: "broker", milestone: "sexp", commit: B }] });
const withPolicy = (h, revisions) => {
  // revisions: { name: { commit, percent?, tag? } }
  const policy = () => ({ status: { traffic: Object.entries(revisions).map(([revisionName, r]) => ({ revisionName, ...(r.percent ? { percent: r.percent } : {}), ...(r.tag ? { tag: r.tag } : {}) })) } });
  return async (args, ...rest) => {
    if (args[1] === "services" && args[2] === "describe" && args[3] === "policy") return policy();
    if (args[1] === "revisions" && args[2] === "describe" && args[3].startsWith("policy-")) {
      return { metadata: { labels: { "commit-sha": revisions[args[3]].commit, "gc-dirty": "false" } } };
    }
    return h.deps.cloud(args, ...rest);
  };
};
const promotions = h => h.calls.filter(c => c.includes("update-traffic") && c.some(a => a.startsWith("--to-revisions=")));

test("a service that requires another's milestone isn't promoted while any reachable revision of it is below", async t => {
  const h = await harness(t);
  const policy = { "policy-new": { commit: C, percent: 100 }, "policy-old": { commit: A, tag: "old" } };
  const cloud = withPolicy(h, policy);
  await assert.rejects(release(requiring, source, { ...h.deps, cloud, git }),
    /Requires policy at its sexp milestone, but policy-old is reachable below it\. Not promoted/);
  assert.equal(h.getReceipt().failedAt, "candidate");
  assert.equal(promotions(h).length, 0);
  // It needs the Git history to check.
  await assert.rejects(release(requiring, source, { ...h.deps, cloud }), /needs the local Git history/);
  // Once the old tag is gone, it's promoted.
  delete policy["policy-old"];
  assert.equal((await release(requiring, source, { ...h.deps, cloud, git })).status, "released");
});

test("release-check reports a required service's reachable revisions below the milestone", async t => {
  const h = await harness(t);
  const policy = { "policy-new": { commit: B, percent: 100 }, "policy-old": { commit: A, tag: "old" } };
  const cloud = withPolicy(h, policy);
  const check = await releaseCheck(requiring, { ...h.deps, cloud, git });
  assert.equal(check.ok, false);
  assert.deepEqual(check.requires, [{ service: "policy", milestone: "sexp", below: ["policy-old"] }]);
  delete policy["policy-old"];
  const after = await releaseCheck(requiring, { ...h.deps, cloud, git });
  assert.deepEqual([after.requires, after.ok], [[], true]);
  assert.equal((await releaseCheck(context, { ...h.deps, cloud, git })).requires, undefined);
});

test("a required service is never released or rolled back below a milestone another requires, with no override", async t => {
  const h = await harness(t);
  // Policy's pre-sexp revision (nothing required it then), then the sexp release.
  const first = await release(context, { ...source, commit: A }, h.deps);
  const second = await release(requiredBy(), source, { ...h.deps, git });
  assert.equal(second.previousTraffic[first.revision], 100);
  const before = h.calls.length;
  for (const allowBelowBaseline of [false, true]) {
    await assert.rejects(rollback(requiredBy(), second, { ...h.deps, git, allowBelowBaseline, switchState: switchOff }),
      new RegExp(`${first.revision} is below the sexp milestone, which broker requires; refusing, with no override`));
  }
  assert.ok(!h.calls.slice(before).some(c => c.includes("update-traffic")));
  // A fresh release of the old code is refused before promotion too.
  const promoted = promotions(h).length;
  await assert.rejects(release(requiredBy(), { ...source, commit: A }, { ...h.deps, git }), /is below the sexp milestone, which broker requires\. Not promoted/);
  assert.equal(promotions(h).length, promoted);
  assert.equal(h.getReceipt().failedAt, "candidate");
  // When nothing requires it, the same rollback goes ahead.
  assert.equal((await rollback(context, second, { ...h.deps, git })).status, "rolled-back");
});

test("requires is validated against deploy.json, and resolved both ways", async t => {
  const root = await mkdtemp(path.join(tmpdir(), "deploy-requires-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const load = async (service, broker, policy = {}) => {
    await writeFile(path.join(root, "deploy.json"), JSON.stringify({
      version: 1,
      environments: { production: { project: "graffiticode", region: "us-central1" } },
      services: {
        policy: { ...config, service: "policy", baselines: [{ milestone: "W4", commit: A }, { milestone: "sexp", commit: B }], ...policy },
        broker: { ...config, service: "broker", ...broker },
        api: config,
      },
    }));
    return loadConfig({ ...parseArgs(["--plan"]), service }, root, {});
  };
  const ok = { requires: [{ service: "policy", milestone: "sexp" }] };
  assert.deepEqual((await load("broker", ok)).requires, [SEXP]);
  assert.deepEqual((await load("policy", ok)).requiredBy, [{ service: "broker", milestone: "sexp", commit: B }]);
  assert.deepEqual((await load("api", ok)).requiredBy, []);
  assert.deepEqual((await load("broker", {})).requires, []);
  for (const [broker, error] of [
    [{ requires: [] }, /requires must be a non-empty list/],
    [{ requires: { service: "policy", milestone: "sexp" } }, /requires must be a non-empty list/],
    [{ requires: [{ service: "policy" }] }, /requires must be a non-empty list/],
    [{ requires: [{ service: "policy", milestone: "sexp", commit: B }] }, /requires must be a non-empty list/],
    [{ requires: [{ service: "nope", milestone: "sexp" }] }, /requires nope, which is not a service in deploy.json/],
    [{ requires: [{ service: "policy", milestone: "W9" }] }, /requires the W9 milestone of policy, which is not in its baselines/],
    [{ requires: [{ service: "broker", milestone: "sexp" }] }, /broker cannot require itself/],
    [{ requires: [ok.requires[0], ok.requires[0]] }, /lists a milestone twice/],
  ]) await assert.rejects(load("broker", broker), error);
  await assert.rejects(load("broker", ok, { region: "europe-west1" }), /in another project or region/);
  // A broken requirement elsewhere fails the required service's own load too.
  await assert.rejects(load("policy", { requires: [{ service: "policy", milestone: "W9" }] }), /not in its baselines/);
});

// Stage and promote (ISOLATE-01 fix A21): an inventory candidate waits, with
// no traffic, for its reviewed evidence.
const stagedEvidence = (receipt, over = {}) => ({
  version: 1,
  service: receipt.service,
  release: receipt.id,
  revision: receipt.revision,
  networkHash: receipt.networkHash,
  reviewer: "jeff@example.com",
  reviewedAt: new Date(Date.parse(receipt.stagedAt) + 2000).toISOString(),
  corpus: { ranAt: new Date(Date.parse(receipt.stagedAt) + 1000).toISOString(), tasks: 40, failures: 0 },
  refusals: [{ destination: "storage.googleapis.com:443", decision: "not-needed", note: "a test fixture's thumbnail upload; off in this service" }],
  ...over,
});
const updateTraffic = calls => calls.filter(c => c.includes("update-traffic"));
const toRevisions = calls => updateTraffic(calls).filter(c => c.some(a => String(a).startsWith("--to-revisions=")));

test("--stage and promote parse; promote needs --release and --evidence", () => {
  assert.deepEqual(parseArgs(["api", "--stage"]), { command: "deploy", env: "production", config: "deploy.json", service: "api", stage: true });
  assert.deepEqual(parseArgs(["promote", "api", "--release", "r1-abc", "--evidence", "e.json"]),
    { command: "promote", env: "production", config: "deploy.json", service: "api", release: "r1-abc", evidence: "e.json" });
  assert.throws(() => parseArgs(["promote", "api", "--evidence", "e.json"]), /requires --release/);
  assert.throws(() => parseArgs(["promote", "api", "--release", "r1-abc"]), /requires --evidence/);
  assert.throws(() => parseArgs(["rollback", "api", "--release", "r1-abc", "--stage"]), /--stage applies only/);
  assert.throws(() => parseArgs(["api", "--evidence", "e.json"]), /--evidence applies only/);
});

test("a staged release checks its candidate, then stops: no traffic update, traffic unchanged", async t => {
  const h = await harness(t);
  const receipt = await release(networked, source, { ...h.deps, stage: true });
  assert.equal(receipt.status, "staged");
  assert.equal(h.getReceipt().status, "staged");
  assert.equal(updateTraffic(h.calls).length, 0);
  const service = await h.deps.cloud(["run", "services", "describe", "api"]);
  assert.deepEqual(traffic(service), { "api-old": 100 });
  assert.ok(service.status.traffic.some(e => e.tag === receipt.id && e.revisionName === receipt.revision));
  assert.equal(receipt.url, `https://${receipt.id}---api-example.run.app`);
  assert.equal(receipt.networkHash, networkHash(NETWORK));
  assert.ok(receipt.stagedFingerprint && receipt.stagedAt);
});

test("networkHash is canonical: key order doesn't change it, any setting does", () => {
  const reordered = { allow: NETWORK.allow, ca: { path: NETWORK.ca.path, secret: NETWORK.ca.secret }, proxy: NETWORK.proxy, tags: NETWORK.tags, subnet: NETWORK.subnet, network: NETWORK.network };
  assert.equal(networkHash(reordered), networkHash(NETWORK));
  assert.notEqual(networkHash({ ...NETWORK, allow: [...NETWORK.allow, "storage.googleapis.com"] }), networkHash(NETWORK));
  assert.match(networkHash(NETWORK), /^[0-9a-f]{64}$/);
  assert.equal(networkHash(undefined), null);
});

test("promote with valid evidence moves traffic to exactly the staged revision", async t => {
  const h = await harness(t);
  const staged = await release(networked, source, { ...h.deps, stage: true });
  const receipt = await promote(networked, staged, stagedEvidence(staged), h.deps);
  assert.equal(receipt.status, "released");
  assert.equal(h.getReceipt().status, "released");
  assert.deepEqual(toRevisions(h.calls).map(c => c.find(a => a.startsWith("--to-revisions="))), [`--to-revisions=${staged.revision}=100`]);
  const service = await h.deps.cloud(["run", "services", "describe", "api"]);
  assert.deepEqual(traffic(service), { [staged.revision]: 100 });
  assert.equal(receipt.promotedWith.reviewer, "jeff@example.com");
  assert.match(receipt.promotedWith.evidenceHash, /^[0-9a-f]{64}$/);
  // A promoted release's receipt guards rollback like any other: api-old has
  // no network controls, so it isn't a target.
  await assert.rejects(rollback(networked, receipt, h.deps), /doesn't run with this service's network controls/);
});

test("promote refuses missing or mismatched evidence, and leaves the candidate staged with no traffic", async t => {
  const h = await harness(t);
  const staged = await release(networked, source, { ...h.deps, stage: true });
  const later = ms => new Date(Date.parse(staged.stagedAt) + ms).toISOString();
  /** @type {Array<[string, any, RegExp]>} */
  const cases = [
    ["no evidence", null, /must be a JSON object/],
    ["another revision", stagedEvidence(staged, { revision: "api-r0-other" }), /revision must be/],
    ["another release", stagedEvidence(staged, { release: "r0-other" }), /release must be/],
    ["a mismatched network hash", stagedEvidence(staged, { networkHash: "0".repeat(64) }), /networkHash must be/],
    ["no reviewer", stagedEvidence(staged, { reviewer: " " }), /reviewer is required/],
    ["no corpus run", stagedEvidence(staged, { corpus: undefined }), /corpus.tasks/],
    ["corpus failures", stagedEvidence(staged, { corpus: { ranAt: later(1000), tasks: 40, failures: 2 } }), /corpus.failures must be 0/],
    ["a corpus run before staging", stagedEvidence(staged, { corpus: { ranAt: later(-60000), tasks: 40, failures: 0 } }), /after the candidate was staged/],
    ["a review before the run", stagedEvidence(staged, { reviewedAt: later(500) }), /after the corpus run/],
    ["an unexplained refusal", stagedEvidence(staged, { refusals: [{ destination: "example.com:443", decision: "not-needed" }] }), /note must explain/],
    ["an undecided refusal", stagedEvidence(staged, { refusals: [{ destination: "example.com:443", note: "?" }] }), /decision must be/],
    ["an added host missing from allow", stagedEvidence(staged, { refusals: [{ destination: "example.com:443", decision: "added", note: "needed" }] }), /isn't in network.allow/],
  ];
  for (const [label, evidence, message] of cases) {
    await assert.rejects(promote(networked, staged, evidence, h.deps), message, label);
  }
  assert.equal(updateTraffic(h.calls).length, 0);
  assert.equal(h.getReceipt().status, "staged");
  // An added host that is in the allow list is accepted.
  const added = stagedEvidence(staged, { refusals: [{ destination: "policy-example.a.run.app:443", decision: "added", note: "Policy, for protected compiles" }] });
  assert.equal((await promote(networked, staged, added, h.deps)).status, "released");
});

test("promote refuses a receipt that isn't staged, or another target's", async t => {
  const h = await harness(t);
  const released = await release(networked, source, h.deps);
  await assert.rejects(promote(networked, released, stagedEvidence({ ...released, stagedAt: released.createdAt }), h.deps), /is released, not staged/);
  const h2 = await harness(t);
  const staged = await release(networked, source, { ...h2.deps, stage: true });
  await assert.rejects(promote({ ...networked, environment: "staging" }, staged, stagedEvidence(staged), h2.deps), /does not match the deployment target/);
  assert.equal(toRevisions(h2.calls).length, 0);
});

test("promote refuses once the service changed since staging, or deploy.json's network did", async t => {
  const h = await harness(t);
  const staged = await release(networked, source, { ...h.deps, stage: true });
  // Another release (staged too, so it serves nothing) changes the service.
  await release(networked, source, { ...h.deps, stage: true });
  await assert.rejects(promote(networked, staged, stagedEvidence(staged), h.deps), /changed since the candidate was staged/);
  assert.equal(toRevisions(h.calls).length, 0);
  const h2 = await harness(t);
  const staged2 = await release(networked, source, { ...h2.deps, stage: true });
  const widened = { ...networked, config: { ...networked.config, network: { ...NETWORK, allow: [...NETWORK.allow, "storage.googleapis.com"] } } };
  await assert.rejects(promote(widened, staged2, stagedEvidence(staged2), h2.deps), /network configuration changed since this candidate was staged/);
  assert.equal(toRevisions(h2.calls).length, 0);
});

test("promote re-runs the candidate checks: a candidate now carrying a forbidden variable isn't promoted", async t => {
  const h = await harness(t);
  const staged = await release(networked, source, { ...h.deps, stage: true });
  const forbidding = { ...networked, config: { ...networked.config, forbiddenEnv: ["AUTH_URL"] } };
  await assert.rejects(promote(forbidding, staged, stagedEvidence(staged), h.deps), /carries forbidden AUTH_URL/);
  assert.equal(toRevisions(h.calls).length, 0);
});

test("a candidate without the network controls is never promoted or staged", async t => {
  const h = await harness(t);
  // The revision as Cloud Run reports it, missing its egress setting.
  const cloud = async args => {
    const result = await h.deps.cloud(args);
    if (args[1] === "revisions" && args[2] === "describe") delete result.metadata?.annotations?.["run.googleapis.com/vpc-access-egress"];
    return result;
  };
  for (const stage of [false, true]) {
    await assert.rejects(release(networked, source, { ...h.deps, cloud, stage }), /doesn't run with the network controls/);
  }
  assert.equal(updateTraffic(h.calls).length, 0);
});

test("a pinnable staged candidate is approved only at promote, before it serves", async t => {
  const h = await harness(t);
  const revisions = memoryRevisions(h.calls);
  const pinnableNetworked = { ...pinnable, config: { ...pinnable.config, network: NETWORK } };
  const staged = await release(pinnableNetworked, source, { ...h.deps, revisions, stage: true });
  assert.equal(revisions.records.size, 0);
  assert.ok(!h.calls.some(c => c[0] === "approve"));
  const receipt = await promote(pinnableNetworked, staged, stagedEvidence(staged), { ...h.deps, revisions });
  const approvedAt = h.calls.findIndex(c => c[0] === "approve");
  const promotedAt = h.calls.findIndex(c => c.some(a => String(a).startsWith("--to-revisions=")));
  assert.ok(approvedAt >= 0 && approvedAt < promotedAt, "approved before promotion");
  assert.equal(receipt.approval.revision, staged.revision);
  assert.equal(revisions.records.get(staged.revision).tag, staged.id);
  // Its own tag is kept by the release's tag retirement.
  assert.deepEqual(receipt.retiredTags, []);
});

test("a promotion that fails after starting is recorded in the receipt", async t => {
  const h = await harness(t);
  const staged = await release(networked, source, { ...h.deps, stage: true });
  const cloud = async args => {
    if (args.some(a => String(a).startsWith("--to-revisions="))) throw new Error("promotion response lost");
    return h.deps.cloud(args);
  };
  await assert.rejects(promote(networked, staged, stagedEvidence(staged), { ...h.deps, cloud }), /response lost/);
  assert.equal(h.getReceipt().status, "failed");
  assert.equal(h.getReceipt().failedAt, "promoting");
});

test("a networked candidate must report its egress bootstrap installed, with its proxy (ISOLATE-01)", async () => {
  const service = oldService();
  /** @type {any[]} */ (service.status.traffic).push({ tag: "release", revisionName: "api-release", url: "https://release---api-example.run.app" });
  const network = { network: "compilers", subnet: "compilers-l0176", tags: ["compiler"], proxy: "http://10.8.0.2:3128", ca: { secret: "egress-proxy-ca-bundle:1", path: "/etc/egress-ca/ca.pem" }, allow: ["api.graffiticode.org"] };
  const answering = report => async url => new URL(url).pathname === "/egress"
    ? new Response(JSON.stringify(report), { status: 200, headers: { "content-type": "application/json" } })
    : new Response("OK");
  /** @param {any} fetch @param {any} [cfg] */
  const run = (fetch, cfg = { ...config, network }) => smokeCheck(cfg, service, "release", { cloud: async () => "", fetch });
  await run(answering({ installed: true, httpsProxy: "http://10.8.0.2:3128", httpProxy: null, noProxy: "metadata.google.internal,169.254.169.254" }));
  await assert.rejects(run(answering({ installed: false, httpsProxy: null })), /egress bootstrap isn't installed/);
  await assert.rejects(run(answering({ installed: true, httpsProxy: "http://10.9.9.9:3128" })), /uses proxy http:\/\/10\.9\.9\.9:3128, not http:\/\/10\.8\.0\.2:3128/);
  await assert.rejects(run(async url => new URL(url).pathname === "/egress" ? new Response("nope", { status: 404 }) : new Response("OK")), /\/egress answered 404/);
  // A service without network is never asked.
  const asked = [];
  await run(async url => { asked.push(new URL(url).pathname); return new Response("OK"); }, config);
  assert.ok(!asked.includes("/egress"));
});

test("NODE_USE_ENV_PROXY is CLI-managed for a networked service (ISOLATE-01 step 3)", async () => {
  // L0000's staged candidate couldn't fetch Google's certs for /preflight: jose uses node:https,
  // which ignores the egress bootstrap's global dispatcher. NODE_USE_ENV_PROXY=1 routes it too.
  assert.ok(NETWORK_ENV.includes("NODE_USE_ENV_PROXY"));
  assert.equal(networkEnv(NETWORK).NODE_USE_ENV_PROXY, "1");
});

test("a second CA volume left over from the template doesn't hide a correct mount (ISOLATE-01 step 3)", async t => {
  // L0000's re-stage: Cloud Run built the new revision from a template that already had the CA
  // volume, so it carries the old volume (unmounted) first and the new one (mounted) second.
  const h = await harness(t);
  const receipt = await release(networked, source, h.deps);
  const good = h.revisions.get(receipt.revision);
  const twice = structuredClone(good);
  const old = { ...structuredClone(twice.spec.volumes[0]), name: "egress-proxy-ca-bundle-old" };
  twice.spec.volumes = [old, ...twice.spec.volumes];
  h.revisions.set("api-twice", twice);
  // And one where only the leftover volume is mounted elsewhere: still a missing CA.
  const wrong = structuredClone(twice);
  wrong.spec.containers[0].volumeMounts = [{ name: "egress-proxy-ca-bundle-old", mountPath: "/elsewhere" }];
  h.revisions.set("api-wrong", wrong);
  const found = await networkProblems(networked, ["api-twice", "api-wrong"], h.deps);
  assert.deepEqual(Object.fromEntries(found.map(p => [p.revision, p.problems])), { "api-wrong": ["ca"] });
});

test("an interpreter flag never changes without its language's compile generation", () => {
  const base = { COMPILE_GENERATION_L0184: "rust-1" };
  assert.deepEqual(flagGenerationProblems(base, base), []);
  assert.deepEqual(flagGenerationProblems(base, { ...base, AUTH_URL: "x" }), []);
  // On without a new generation: refused; with one: allowed.
  assert.deepEqual(flagGenerationProblems(base, { ...base, INTERPRETER_L0184: "on" }),
    [{ lang: "0184", flags: ["INTERPRETER_L0184"], generation: "COMPILE_GENERATION_L0184" }]);
  assert.deepEqual(flagGenerationProblems(base, { INTERPRETER_L0184: "on", COMPILE_GENERATION_L0184: "interp-1" }), []);
  // Off again (a rollback or a forward release) must move it too.
  const on = { INTERPRETER_L0184: "on", COMPILE_GENERATION_L0184: "interp-1" };
  assert.equal(flagGenerationProblems(on, { COMPILE_GENERATION_L0184: "interp-1" }).length, 1);
  assert.deepEqual(flagGenerationProblems(on, base), []);
  // COMMANDS_LNNNN is held to the same rule; both changing names both.
  assert.deepEqual(flagGenerationProblems({}, { INTERPRETER_L0013: "on", COMMANDS_L0013: "on" }),
    [{ lang: "0013", flags: ["INTERPRETER_L0013", "COMMANDS_L0013"], generation: "COMPILE_GENERATION_L0013" }]);
});

test("a release that turns an interpreter on without a new generation is refused before anything is built", async t => {
  const h = await harness(t);
  h.revisions.set("api-old", { metadata: { labels: {} }, spec: { containers: [{ env: [{ name: "COMPILE_GENERATION_L0184", value: "rust-1" }] }] } });
  const flagged = { ...context, config: { ...config, env: { ...config.env, INTERPRETER_L0184: "on" } } };
  await assert.rejects(release(flagged, source, h.deps), /INTERPRETER_L0184 changes but COMPILE_GENERATION_L0184 doesn't/);
  assert.ok(!h.calls.some(c => c[0] === "builds"));
  const moved = { ...context, config: { ...config, env: { ...config.env, INTERPRETER_L0184: "on", COMPILE_GENERATION_L0184: "interp-1" } } };
  assert.equal((await release(moved, source, h.deps)).status, "released");
});

test("a flag the serving revision has but deploy.json doesn't name is refused: deleting it doesn't turn it off", async t => {
  const live = { INTERPRETER_L0179: "on", COMPILE_GENERATION_L0179: "interp-1", AUTH_URL: "x" };
  assert.deepEqual(unmanagedFlagProblems(live, { env: { COMPILE_GENERATION_L0179: "rust-2" } }), ["INTERPRETER_L0179"]);
  assert.deepEqual(unmanagedFlagProblems(live, { env: { INTERPRETER_L0179: "off", COMPILE_GENERATION_L0179: "rust-2" } }), []);
  assert.deepEqual(unmanagedFlagProblems(live, { env: {}, removeEnv: ["INTERPRETER_L0179"] }), []);
  assert.deepEqual(unmanagedFlagProblems({ COMMANDS_L0013: "on", INTERPRETER_L0013: "on" }, { env: {} }), ["COMMANDS_L0013", "INTERPRETER_L0013"]);
  // B6: a live REPAIR_LNNNN is kept by a release too, so deleting it is
  // refused; it is turned off by value or removed explicitly. It changes no
  // compiled result, so it needs no compile generation.
  assert.deepEqual(unmanagedFlagProblems({ REPAIR_L0176: "on" }, { env: {} }), ["REPAIR_L0176"]);
  assert.deepEqual(unmanagedFlagProblems({ REPAIR_L0176: "on" }, { env: { REPAIR_L0176: "off" } }), []);
  assert.deepEqual(unmanagedFlagProblems({ REPAIR_L0176: "on" }, { env: {}, removeEnv: ["REPAIR_L0176"] }), []);
  assert.deepEqual(flagGenerationProblems({ REPAIR_L0176: "off" }, { REPAIR_L0176: "on" }), []);
  // In a release: refused before anything is built, and allowed once the flag is set by value.
  const h = await harness(t);
  h.revisions.set("api-old", { metadata: { labels: {} }, spec: { containers: [{ env: [{ name: "COMPILE_GENERATION_L0179", value: "interp-1" }, { name: "INTERPRETER_L0179", value: "on" }] }] } });
  const dropped = { ...context, config: { ...config, env: { ...config.env, COMPILE_GENERATION_L0179: "rust-2" } } };
  await assert.rejects(release(dropped, source, h.deps), /INTERPRETER_L0179 is set on the serving revision but not in deploy.json/);
  assert.ok(!h.calls.some(c => c[0] === "builds"));
  const off = { ...context, config: { ...config, env: { ...config.env, INTERPRETER_L0179: "off", COMPILE_GENERATION_L0179: "rust-2" } } };
  assert.equal((await release(off, source, h.deps)).status, "released");
});

test("a rollback to other interpreter flags under the same generation is refused", async t => {
  const h = await harness(t);
  const env = (generation, flag) => ({
    metadata: { labels: {} },
    spec: { containers: [{ env: [{ name: "COMPILE_GENERATION_L0184", value: generation }, ...(flag ? [{ name: "INTERPRETER_L0184", value: "on" }] : [])] }] },
  });
  h.revisions.set("api-old", env("interp-0"));
  const on = { ...context, config: { ...config, env: { ...config.env, INTERPRETER_L0184: "on", COMPILE_GENERATION_L0184: "interp-1" } } };
  const receipt = await release(on, source, h.deps);
  // Rolling back to a revision without the flag under the very same generation would
  // serve what the interpreter cached; under its own generation it is fine.
  h.revisions.set("api-old", env("interp-1"));
  const before = h.calls.length;
  await assert.rejects(rollback(context, receipt, h.deps), /Rollback target INTERPRETER_L0184 changes but COMPILE_GENERATION_L0184 doesn't; refusing, with no override/);
  assert.ok(!h.calls.slice(before).some(c => c.includes("update-traffic")));
  h.revisions.set("api-old", env("interp-0"));
  assert.equal((await rollback(context, receipt, h.deps)).status, "rolled-back");
});

// C5d's drive was torn down (IAM review Step 32, 2026-11-21; again after Step 32a's run d1ca6da0): its four services and its bucket
// were deleted, so no entry may name them, and no compiler may still allow the drive Broker.
test("no deploy.json entry names the C5d drive after its teardown", async () => {
  const raw = JSON.parse(await readFile(new URL("../../../deploy.json", import.meta.url), "utf8"));
  for (const name of ["broker-c5d-drive", "l0013r-c5d-drive", "l0176r-c5d-drive", "api-c5d-drive"]) assert.equal(raw.services[name], undefined, name);
  const text = JSON.stringify(raw);
  assert.ok(!text.includes("c5d-drive"), "no service, URL, host or bucket of the drive");
});

// Installation profiles (src/profile.js): each revision is bound to the
// profile it was released with, and its own report is checked against it.
const PROFILE_A = { repo: "git@github.com:example/installation-a.git", ref: "1".repeat(40), digest: "a1".repeat(32), installationId: "alpha" };
const PROFILE_B = { repo: "git@github.com:example/installation-b.git", ref: "2".repeat(40), digest: "b2".repeat(32), installationId: "beta" };
const pinOf = b => ({ repo: b.repo, ref: b.ref, digest: b.digest });
// profile: a binding to pin, null for none (profile-aware either way).
const profiled = b => ({ ...context, config: { ...config, profileHealth: "/health", profile: b ? pinOf(b) : null } });
const sourceWith = b => ({ ...source, profile: b });
// A profile-aware harness: api-old is a readable revision from before profiles.
async function profileHarness(t, options) {
  const h = await harness(t, options);
  h.revisions.set("api-old", { metadata: { labels: {} }, spec: { containers: [{ env: [{ name: "AUTH_URL", value: "x" }] }] } });
  return h;
}
// The candidate, answering as the app's runtime does (core/src/profile/runtime.ts):
// appVersion is its revision (K_REVISION), the repo and ref come from its
// environment, and the installation and digest from the profile in its image
// (`image`, by default the one its binding names; null: no profile loaded).
/** @param {any} h @param {{ image?: { digest: string, installationId: string } | null, seen?: string[] }} [options] */
function appServer(h, { image, seen = [] } = {}) {
  return async url => {
    const revision = `api-${new URL(url).hostname.split("---")[0]}`;
    seen.push(revision);
    const env = Object.fromEntries(h.revisions.get(revision).spec.containers[0].env.map(e => [e.name, e.value]));
    const loaded = image !== undefined ? image : env.PROFILE_DIR ? { digest: env.GC_PROFILE_DIGEST, installationId: env.GC_PROFILE_INSTALLATION } : null;
    const body = loaded
      ? { status: "ok", installation: { appVersion: revision, installationId: loaded.installationId, profileVersion: 1, profileRepo: env.PROFILE_REPO ?? null, profileRef: env.PROFILE_REF ?? null, profileDigest: loaded.digest } }
      : { status: "ok" };
    return new Response(JSON.stringify(body), { status: 200 });
  };
}
const bindingOf = (h, revision) => revisionBinding(h.revisions.get(revision));

test("profile A, profile B, then no profile: each release binds its revision and its receipt to what it ran", async t => {
  const h = await profileHarness(t);
  const deps = { ...h.deps, fetch: appServer(h) };
  const a = await release(profiled(PROFILE_A), sourceWith(PROFILE_A), deps);
  assert.equal(a.status, "released");
  assert.deepEqual(a.profile, PROFILE_A);
  assert.deepEqual(bindingOf(h, a.revision), { state: "bound", binding: PROFILE_A });
  const b = await release(profiled(PROFILE_B), sourceWith(PROFILE_B), deps);
  assert.deepEqual(b.profile, PROFILE_B);
  assert.deepEqual(bindingOf(h, b.revision), { state: "bound", binding: PROFILE_B });
  assert.deepEqual(bindingOf(h, a.revision), { state: "bound", binding: PROFILE_A }, "an earlier revision keeps its own binding");
  const none = await release(profiled(null), sourceWith(null), deps);
  assert.equal(none.profile, null);
  assert.deepEqual(bindingOf(h, none.revision), { state: "none", binding: null }, "every managed variable is removed");
  const unbind = h.calls.filter(c => c[1] === "deploy").at(-1);
  assert.ok(unbind.includes("--remove-labels=gc-profile"));
  const check = await releaseCheck(profiled(null), { cloud: h.deps.cloud, git: undefined });
  assert.equal(check.ok, true);
  assert.deepEqual(check.profiles.find(p => p.revision === none.revision), { revision: none.revision, state: "none", binding: null });
});

test("a candidate whose own receipt differs from its binding is never promoted", async t => {
  /** @type {Array<[any, { digest: string, installationId: string } | null, RegExp]>} */
  const cases = [
    // The image holds other bytes than were reviewed (a Docker filter dropped README.md).
    [PROFILE_A, { digest: "c3".repeat(32), installationId: "alpha" }, /differs in profileDigest/],
    [PROFILE_A, { digest: PROFILE_A.digest, installationId: "beta" }, /differs in installationId/],
    [PROFILE_A, null, /reports no installation receipt/],
    [null, { digest: PROFILE_A.digest, installationId: "alpha" }, /released without a profile/],
  ];
  for (const [b, image, pattern] of cases) {
    const h = await profileHarness(t);
    await assert.rejects(release(profiled(b), sourceWith(b), { ...h.deps, fetch: appServer(h, { image }) }), pattern);
    assert.equal(toRevisions(h.calls).length, 0, "no traffic moved");
    assert.equal(h.getReceipt().status, "failed");
  }
});

test("a release refuses a snapshot whose profile isn't the pinned one", async t => {
  const h = await profileHarness(t);
  const deps = { ...h.deps, fetch: appServer(h) };
  await assert.rejects(release(profiled(PROFILE_A), sourceWith(PROFILE_B), deps), /isn't the one deploy.json pins/);
  await assert.rejects(release(profiled(PROFILE_A), sourceWith(null), deps), /isn't the one deploy.json pins/);
  await assert.rejects(release(profiled(null), sourceWith(PROFILE_A), deps), /isn't the one deploy.json pins/);
  assert.equal(h.calls.filter(c => c[0] === "builds").length, 0, "nothing built");
});

test("promote checks the staged binding without fetching the profile: a changed pin is refused, the same one promotes", async t => {
  const h = await profileHarness(t);
  const seen = [];
  const deps = { ...h.deps, fetch: appServer(h, { seen }) };
  const staged = await release(profiled(PROFILE_A), sourceWith(PROFILE_A), { ...deps, stage: true });
  assert.equal(staged.status, "staged");
  await assert.rejects(promote(profiled(PROFILE_B), staged, stagedEvidence(staged), deps), /profile changed since this candidate was staged/);
  await assert.rejects(promote(profiled(null), staged, stagedEvidence(staged), deps), /profile changed since this candidate was staged/);
  assert.equal(toRevisions(h.calls).length, 0);
  const before = seen.length;
  const promoted = await promote(profiled(PROFILE_A), staged, stagedEvidence(staged), deps);
  assert.equal(promoted.status, "released");
  assert.deepEqual(seen.slice(before), [staged.revision], "the candidate's receipt is read again before it serves");
});

test("promote refuses a candidate whose revision no longer carries the staged binding", async t => {
  const h = await profileHarness(t);
  // The image really holds A, so the candidate's own report still matches.
  const deps = { ...h.deps, fetch: appServer(h, { image: { digest: PROFILE_A.digest, installationId: "alpha" } }) };
  const staged = await release(profiled(PROFILE_A), sourceWith(PROFILE_A), { ...deps, stage: true });
  delete h.revisions.get(staged.revision).metadata.labels["gc-profile"];
  await assert.rejects(promote(profiled(PROFILE_A), staged, stagedEvidence(staged), deps), /isn't bound to alpha/);
  assert.equal(toRevisions(h.calls).length, 0);
});

test("rollback across profile changes keeps each target's own binding, whatever deploy.json pins now", async t => {
  const h = await profileHarness(t);
  const seen = [];
  const deps = { ...h.deps, fetch: appServer(h, { seen }) };
  const a = await release(profiled(PROFILE_A), sourceWith(PROFILE_A), deps);
  const b = await release(profiled(PROFILE_B), sourceWith(PROFILE_B), deps);
  const before = seen.length;
  // deploy.json now pins B; the rollback restores A's revision, bound to A.
  const rolled = await rollback(profiled(PROFILE_B), b, deps);
  assert.equal(rolled.status, "rolled-back");
  assert.deepEqual(rolled.rolledBackToProfiles, { [a.revision]: PROFILE_A });
  assert.deepEqual(bindingOf(h, a.revision), { state: "bound", binding: PROFILE_A });
  assert.equal(seen.length, before, "rollback reads Cloud Run only");
  // And back past the first profile, to a revision from before profiles.
  const h2 = await profileHarness(t);
  const first = await release(profiled(PROFILE_A), sourceWith(PROFILE_A), { ...h2.deps, fetch: appServer(h2) });
  const toOld = await rollback(profiled(PROFILE_A), first, h2.deps);
  assert.deepEqual(toOld.rolledBackToProfiles, { "api-old": null });
});

test("rollback refuses a target with a partial or unreadable profile binding, with no override", async t => {
  for (const [old, pattern] of [
    [{ metadata: { labels: {} }, spec: { containers: [{ env: [{ name: "PROFILE_DIR", value: "/somewhere" }] }] } }, /partial profile binding \(PROFILE_DIR\)/],
    [{ metadata: { labels: {} } }, /unreadable environment/],
  ]) {
    const h = await profileHarness(t);
    const r = await release(profiled(PROFILE_A), sourceWith(PROFILE_A), { ...h.deps, fetch: appServer(h) });
    h.revisions.set("api-old", old);
    await assert.rejects(rollback(profiled(PROFILE_A), r, h.deps), pattern);
    assert.equal(toRevisions(h.calls).length, 1, "only the release's own promotion moved traffic");
    const check = await releaseCheck(profiled(PROFILE_A), { cloud: h.deps.cloud, git: undefined });
    assert.equal(check.ok, true, "api-old isn't reachable; release-check judges reachable revisions only");
  }
});

test("release-check fails on a reachable revision with a partial binding", async t => {
  const h = await profileHarness(t);
  const staged = await release(profiled(PROFILE_A), sourceWith(PROFILE_A), { ...h.deps, fetch: appServer(h), stage: true });
  h.revisions.get(staged.revision).spec.containers[0].env = h.revisions.get(staged.revision).spec.containers[0].env.filter(e => e.name !== "GC_PROFILE_DIGEST");
  const check = await releaseCheck(profiled(PROFILE_A), { cloud: h.deps.cloud, git: undefined });
  assert.equal(check.ok, false);
  assert.equal(check.profiles.find(p => p.revision === staged.revision).state, "partial");
});

// Review findings (2026-11-20): a binding stays enforced when profileHealth is
// removed from deploy.json, and a staged receipt keeps its own health check.
test("with profileHealth removed, rollback still refuses a partial binding", async t => {
  // A release recorded with a profile, then deploy.json without profile settings.
  const h = await profileHarness(t);
  const r = await release(profiled(PROFILE_A), sourceWith(PROFILE_A), { ...h.deps, fetch: appServer(h) });
  h.revisions.set("api-old", { metadata: { labels: {} }, spec: { containers: [{ env: [{ name: "PROFILE_DIR", value: "/somewhere" }] }] } });
  await assert.rejects(rollback(context, r, h.deps), /partial profile binding \(PROFILE_DIR\)/);
  assert.equal(toRevisions(h.calls).length, 1, "only the release's own promotion moved traffic");
  // And for a service that never had profile settings at all.
  const h2 = await profileHarness(t);
  const plain = await release(context, source, h2.deps);
  h2.revisions.set("api-old", { metadata: { labels: { "gc-profile": "x" } }, spec: { containers: [{ env: [] }] } });
  await assert.rejects(rollback(context, plain, h2.deps), /partial profile binding \(label gc-profile\)/);
  assert.equal(toRevisions(h2.calls).length, 1);
});

test("with profileHealth removed, a rollback still records each target's own binding", async t => {
  const h = await profileHarness(t);
  const deps = { ...h.deps, fetch: appServer(h) };
  const a = await release(profiled(PROFILE_A), sourceWith(PROFILE_A), deps);
  const b = await release(profiled(PROFILE_B), sourceWith(PROFILE_B), deps);
  const rolled = await rollback(context, b, deps);
  assert.deepEqual(rolled.rolledBackToProfiles, { [a.revision]: PROFILE_A });
});

test("with profileHealth removed, release-check still fails on a reachable partial binding", async t => {
  const h = await profileHarness(t);
  const staged = await release(profiled(PROFILE_A), sourceWith(PROFILE_A), { ...h.deps, fetch: appServer(h), stage: true });
  const env = h.revisions.get(staged.revision).spec.containers[0].env;
  h.revisions.get(staged.revision).spec.containers[0].env = env.filter(e => e.name !== "GC_PROFILE_DIGEST");
  const check = await releaseCheck(context, { cloud: h.deps.cloud, git: undefined });
  assert.equal(check.ok, false);
  assert.equal(check.profiles.find(p => p.revision === staged.revision).state, "partial");
  // A service without any binding reports nothing new.
  const h2 = await harness(t);
  const clean = await releaseCheck(context, { cloud: h2.deps.cloud, git: undefined });
  assert.equal(clean.profiles, undefined);
});

test("promote keeps the staged receipt's profile check after profileHealth is removed", async t => {
  // Staged profile-aware without a profile: the candidate must report none.
  const h = await profileHarness(t);
  const wrong = appServer(h, { image: { digest: PROFILE_A.digest, installationId: "alpha" } });
  const staged = await release(profiled(null), sourceWith(null), { ...h.deps, fetch: appServer(h), stage: true });
  const wrongDeps = { ...h.deps, fetch: wrong };
  await assert.rejects(promote(context, staged, stagedEvidence(staged), wrongDeps), /released without a profile/);
  assert.equal(toRevisions(h.calls).length, 0);
  const seen = [];
  const rightDeps = { ...h.deps, fetch: appServer(h, { seen }) };
  const promoted = await promote(context, staged, stagedEvidence(staged), rightDeps);
  assert.equal(promoted.status, "released");
  assert.deepEqual(seen, [staged.revision], "read at the staged receipt's profileHealth");
});

test("a release that isn't profile-aware refuses a service whose template carries a binding", async t => {
  const h = await profileHarness(t);
  // Like Cloud Run, the template is what the latest revision was made from.
  const cloud = async args => {
    const result = await h.deps.cloud(args);
    if (args[1] === "services" && args[2] === "describe") {
      const latest = h.revisions.get(result.status.latestReadyRevisionName);
      result.spec.template.metadata = { labels: latest.metadata.labels };
      result.spec.template.spec.containers = latest.spec?.containers;
    }
    return result;
  };
  const deps = { ...h.deps, cloud, fetch: appServer(h) };
  await release(profiled(PROFILE_A), sourceWith(PROFILE_A), deps);
  const builds = h.calls.filter(c => c[0] === "builds" && c[1] === "submit").length;
  await assert.rejects(release(context, source, deps), /template carries a profile binding \(alpha /);
  assert.equal(h.calls.filter(c => c[0] === "builds" && c[1] === "submit").length, builds, "nothing built");
  // A profile-aware release without a profile unbinds it; after that, plain releases work.
  const unbound = await release(profiled(null), sourceWith(null), deps);
  assert.deepEqual(bindingOf(h, unbound.revision), { state: "none", binding: null });
  const plain = await release(context, source, deps);
  assert.equal(plain.status, "released");
});

// Unreadable metadata is legacy-compatible only without any profile evidence.
const revisionWithProfile = binding => ({
  metadata: { labels: { "gc-profile": bindingLabel(binding) } },
  spec: { containers: [{ env: Object.entries(bindingEnv(binding)).map(([name, value]) => ({ name, value })) }] },
});

test("rollback refuses an unreadable profile-labelled target without current profile settings", async t => {
  const h = await profileHarness(t);
  const r = await release(context, source, h.deps);
  h.revisions.set("api-old", { metadata: { labels: { "gc-profile": bindingLabel(PROFILE_A) } } });
  await assert.rejects(rollback(context, r, h.deps), /partial profile binding \(label gc-profile\)/);
  assert.equal(toRevisions(h.calls).length, 1, "rollback moved no traffic");
});

test("release-check retains a profile marker when its revision's containers are unreadable", async t => {
  const h = await profileHarness(t);
  h.revisions.set("api-old", { metadata: { labels: { "gc-profile": bindingLabel(PROFILE_A) } } });
  const result = await releaseCheck(context, { cloud: h.deps.cloud, git: undefined });
  assert.equal(result.ok, false);
  assert.equal(result.profiles.find(p => p.revision === "api-old").state, "partial");
});

test("a bound revision or template makes unreadable reachable peers fail release-check", async t => {
  for (const witness of ["revision", "template"]) {
    const h = await profileHarness(t, { tags: witness === "revision" ? ["bound-peer"] : [] });
    h.revisions.set("api-old", { metadata: { labels: {} } });
    if (witness === "revision") h.revisions.set("api-bound-peer", revisionWithProfile(PROFILE_A));
    const cloud = async args => {
      const result = await h.deps.cloud(args);
      if (witness === "template" && args[1] === "services" && args[2] === "describe") {
        const bound = revisionWithProfile(PROFILE_A);
        result.spec.template.metadata = bound.metadata;
        result.spec.template.spec.containers = bound.spec.containers;
      }
      return result;
    };
    const result = await releaseCheck(context, { cloud, git: undefined });
    assert.equal(result.ok, false, witness);
    assert.equal(result.profiles.find(p => p.revision === "api-old").state, "unreadable");
  }
});

test("a plain release refuses a labelled unreadable template before building", async t => {
  const h = await profileHarness(t);
  const cloud = async args => {
    const result = await h.deps.cloud(args);
    if (args[1] === "services" && args[2] === "describe") {
      result.spec.template.metadata = { labels: { "gc-profile": bindingLabel(PROFILE_A) } };
      delete result.spec.template.spec.containers;
    }
    return result;
  };
  await assert.rejects(release(context, source, { ...h.deps, cloud }), /template carries a profile binding/);
  assert.equal(h.calls.filter(c => c[0] === "builds" && c[1] === "submit").length, 0);
  assert.equal(toRevisions(h.calls).length, 0);
});

test("a plain release refuses an unreadable template when a reachable revision carries a profile", async t => {
  const h = await profileHarness(t);
  h.revisions.set("api-old", revisionWithProfile(PROFILE_A));
  await assert.rejects(release(context, source, h.deps), /template carries a profile binding/);
  assert.equal(h.calls.filter(c => c[0] === "builds" && c[1] === "submit").length, 0);
  assert.equal(toRevisions(h.calls).length, 0);
});

test("rollback scopes unreadable targets using the current revision and the complete target set", async t => {
  for (const witness of ["current", "target-first", "target-last"]) {
    const h = await profileHarness(t);
    const r = await release(context, source, h.deps);
    h.revisions.set("api-old", { metadata: { labels: {} } });
    if (witness === "current") h.revisions.set(r.revision, revisionWithProfile(PROFILE_A));
    else {
      h.revisions.set("api-profiled", revisionWithProfile(PROFILE_A));
      r.previousTraffic = witness === "target-first"
        ? { "api-profiled": 50, "api-old": 50 }
        : { "api-old": 50, "api-profiled": 50 };
    }
    await assert.rejects(rollback(context, r, h.deps), /unreadable environment/, witness);
    assert.equal(toRevisions(h.calls).length, 1, witness);
  }
});

test("legacy unreadable metadata keeps working when no profile evidence exists", async t => {
  const h = await harness(t);
  const r = await release(context, source, h.deps);
  const result = await releaseCheck(context, { cloud: h.deps.cloud, git: undefined });
  assert.equal(result.ok, true);
  assert.equal(result.profiles, undefined);
  const rolled = await rollback(context, r, h.deps);
  assert.equal(rolled.status, "rolled-back");
  assert.equal(rolled.rolledBackToProfiles, undefined);
});

// I-1 (docs/installation-boundary-plan.md): api, policy and auth pin one
// version of the installation registry. deploy.json's `agreements` names
// them; loadConfig refuses deploy.json that disagrees, each release refuses a
// candidate that doesn't mount the agreed version, and release-check fails
// while any reachable revision of any of them runs another.
const REGISTRY = { variable: "INSTALLATION_REGISTRY", secret: "installation-registry" };
const I_AUTH_INSTALLATIONS = "7047dd1012cce39b8678b478382a154c3bacbdb3";

test("the repository's api, policy and auth agree on installation-registry:2, and auth's floor is I5's merge", async () => {
  const root = new URL("../../../", import.meta.url).pathname;
  for (const service of ["api", "policy", "auth"]) {
    const loaded = await loadConfig({ ...parseArgs(["--plan"]), service }, root, {});
    assert.equal(loaded.config.secrets.INSTALLATION_REGISTRY, "installation-registry:2", service);
    assert.deepEqual(loaded.agreements.map(a => [a.variable, a.secret, a.version, a.members.map(m => m.service)]),
      [["INSTALLATION_REGISTRY", "installation-registry", "2", ["policy", "auth", "api"]]], service);
  }
  const auth = await loadConfig({ ...parseArgs(["--plan"]), service: "auth" }, root, {});
  assert.deepEqual(auth.config.baselines.filter(b => b.floor).at(-1), { milestone: "I-auth-installations", commit: I_AUTH_INSTALLATIONS, floor: true });
  // The registry's references are auth's own mounts (the act-as secret and
  // internal key auth already reads), so PINNED_SECRETS resolves them.
  assert.equal(auth.config.secrets.ACT_AS_GRANT_SECRET, "act-as-grant-secret:1");
  assert.equal(auth.config.secrets.INTERNAL_API_KEY, "auth-internal-api-key:2");
  const broker = await loadConfig({ ...parseArgs(["--plan"]), service: "broker" }, root, {});
  assert.deepEqual(broker.agreements, []);
});

// #596 §8 step 3, parser first: Policy, auth and the API are each released
// from e15f7880 before any registry uses the service-job parser. W6-step3 is
// each one's current milestone, and not yet a floor (the floors come with :4).
const W6_STEP3 = "e15f7880bcef6b3c8d3a7a394153c6dd02ebc00d";

test("the repository's Policy, auth and API are at W6-step3 (e15f7880), not yet a floor", async () => {
  const root = new URL("../../../", import.meta.url).pathname;
  for (const service of ["policy", "auth", "api"]) {
    const loaded = await loadConfig({ ...parseArgs(["--plan"]), service }, root, {});
    assert.deepEqual(loaded.config.baselines.at(-1), { milestone: "W6-step3", commit: W6_STEP3 }, service);
  }
});

// #596 §4: SERVICE_JOB_GRANT_KEY is auth's alone. Auth reads Policy's two
// save-execution reads (#603) as caller role "auth", so it requires W6-step3,
// and Policy's caller list is the version that names auth-run@.
test("the repository mounts the service-job grant key on auth only, and auth requires Policy's W6-step3", async () => {
  const root = new URL("../../../", import.meta.url).pathname;
  const raw = JSON.parse(await readFile(path.join(root, "deploy.json"), "utf8"));
  const holders = Object.entries(raw.services).filter(([, s]) =>
    Object.keys(s.secrets ?? {}).includes("SERVICE_JOB_GRANT_KEY") ||
    Object.values(s.secrets ?? {}).some(ref => String(ref).startsWith("service-job-grant-key:")) ||
    Object.keys(s.env ?? {}).includes("SERVICE_JOB_GRANT_KEY")).map(([name]) => name);
  assert.deepEqual(holders, ["auth"]);
  const auth = await loadConfig({ ...parseArgs(["--plan"]), service: "auth" }, root, {});
  assert.equal(auth.config.secrets.SERVICE_JOB_GRANT_KEY, "service-job-grant-key:1");
  assert.deepEqual(auth.config.requires, [{ service: "policy", milestone: "W6-step3" }]);
  assert.equal(auth.config.env.POLICY_URL, raw.services.api.env.POLICY_URL);
  const policy = await loadConfig({ ...parseArgs(["--plan"]), service: "policy" }, root, {});
  assert.equal(policy.config.secrets.POLICY_CALLERS, "policy-callers:8");
});

const agreementConfig = async (t, services, agreements = [{ ...REGISTRY, services: Object.keys(services) }]) => {
  const root = await mkdtemp(path.join(tmpdir(), "deploy-agreement-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const raw = {
    version: 1,
    environments: { production: { project: "graffiticode", region: "us-central1" } },
    agreements,
    services: Object.fromEntries(Object.entries(services).map(([name, secrets]) => [name, { ...config, service: name, secrets: { KEY: "key:3", ...secrets } }])),
  };
  await writeFile(path.join(root, "deploy.json"), JSON.stringify(raw));
  return service => loadConfig({ ...parseArgs(["--plan"]), service }, root, {});
};

test("deploy.json whose members pin different registry versions is refused for every member, naming each pin", async t => {
  const load = await agreementConfig(t, {
    policy: { INSTALLATION_REGISTRY: "installation-registry:2" },
    auth: { INSTALLATION_REGISTRY: "installation-registry:2" },
    api: { INSTALLATION_REGISTRY: "installation-registry:1" },
  });
  for (const service of ["policy", "auth", "api"]) {
    await assert.rejects(load(service), /policy, auth, api must pin the same version of installation-registry \(I-1\): policy pins installation-registry:2, auth pins installation-registry:2, api pins installation-registry:1/, service);
  }
});

test("an agreement's member must mount the variable from a numbered version of its secret; other services are unaffected", async t => {
  const missing = await agreementConfig(t, { policy: { INSTALLATION_REGISTRY: "installation-registry:2" }, auth: {}, api: { INSTALLATION_REGISTRY: "installation-registry:2" } });
  await assert.rejects(missing("api"), /auth must mount INSTALLATION_REGISTRY from a numbered version of installation-registry \(agreement, I-1\), not nothing/);
  const other = await agreementConfig(t, { policy: { INSTALLATION_REGISTRY: "other-registry:2" }, api: { INSTALLATION_REGISTRY: "installation-registry:2" } });
  await assert.rejects(other("api"), /policy must mount INSTALLATION_REGISTRY from a numbered version of installation-registry \(agreement, I-1\), not other-registry:2/);
  const outside = await agreementConfig(t, { policy: { INSTALLATION_REGISTRY: "installation-registry:2" }, api: { INSTALLATION_REGISTRY: "installation-registry:2" }, broker: {} },
    [{ ...REGISTRY, services: ["policy", "api"] }]);
  assert.deepEqual((await outside("broker")).agreements, []);
  assert.deepEqual((await outside("api")).agreements[0].version, "2");
  for (const agreements of [[], [{ ...REGISTRY, services: ["api"] }], [{ ...REGISTRY, services: ["api", "api"] }], [{ ...REGISTRY, services: ["api", "nobody"] }], [{ ...REGISTRY, services: ["api", "policy"], extra: 1 }]]) {
    const bad = await agreementConfig(t, { policy: { INSTALLATION_REGISTRY: "installation-registry:2" }, api: { INSTALLATION_REGISTRY: "installation-registry:2" } }, agreements);
    await assert.rejects(bad("api"), /agreement/, JSON.stringify(agreements));
  }
});

// Cloud Run as seen by release-check for the agreement's members: each
// revision mounts the registry at `ref` (or nothing), with PINNED_SECRETS
// only when `pinned` (revisions released before decision A carry none).
const registryRevision = ({ ref, pinned = true, containers = 1 }) => {
  /** @type {any[]} */
  const env = ref ? [{ name: "INSTALLATION_REGISTRY", valueFrom: { secretKeyRef: { name: ref.split(":")[0], key: ref.split(":")[1] } } }] : [];
  if (pinned && ref) env.push({ name: "PINNED_SECRETS", value: JSON.stringify({ INSTALLATION_REGISTRY: ref }) });
  return { metadata: { labels: {} }, spec: { containers: Array.from({ length: containers }, () => ({ env })) } };
};
const withRegistry = (base, services) => async (args, ...rest) => {
  if (args[1] === "services" && args[2] === "describe" && services[args[3]]) {
    return { status: { traffic: Object.entries(services[args[3]]).map(([revisionName, r]) => ({ revisionName, ...(r.percent ? { percent: r.percent } : {}), ...(r.tag ? { tag: r.tag } : {}) })) } };
  }
  if (args[1] === "revisions" && args[2] === "describe") {
    for (const revs of Object.values(services)) {
      if (revs[args[3]]) return revs[args[3]].revision ?? registryRevision(revs[args[3]]);
    }
  }
  return base(args, ...rest);
};
const agreed = (version = "2") => ({
  ...context,
  config: { ...config, secrets: { ...config.secrets, INSTALLATION_REGISTRY: `installation-registry:${version}` } },
  agreements: [{ ...REGISTRY, version, members: ["policy", "auth", "api"].map(service => ({ service, cloudService: service, version })) }],
});
const unreachable = async () => { throw new Error("no other cloud call expected"); };

test("release-check: every member's reachable revisions on the agreed version pass; a revision from before PINNED_SECRETS is read by its mount", async () => {
  const services = {
    policy: { "policy-2": { ref: "installation-registry:2", percent: 100 } },
    auth: { "auth-2": { ref: "installation-registry:2", percent: 100 } },
    api: { "api-2": { ref: "installation-registry:2", percent: 100 }, "api-2-early": { ref: "installation-registry:2", pinned: false, tag: "early" } },
  };
  assert.deepEqual(await agreementProblems(agreed(), { cloud: withRegistry(unreachable, services) }), []);
  assert.equal(mountedReference(registryRevision({ ref: "installation-registry:2", pinned: false }), REGISTRY), "installation-registry:2");
});

test("release-check, mixed rollout: Policy on :2 while the api still serves :1 and auth mounts no registry fails, naming each revision", async () => {
  const services = {
    policy: { "policy-2": { ref: "installation-registry:2", percent: 100 } },
    auth: { "auth-old": { percent: 100 } },
    api: { "api-1": { ref: "installation-registry:1", percent: 100 } },
  };
  const problems = await agreementProblems(agreed(), { cloud: withRegistry(unreachable, services) });
  assert.deepEqual(problems.map(p => [p.service, p.revision, p.runs]), [["auth", "auth-old", "no mount"], ["api", "api-1", "installation-registry:1"]]);
  assert.ok(problems.every(p => p.expected === "installation-registry:2" && p.variable === "INSTALLATION_REGISTRY"));
});

test("release-check: a tagged older revision on :1 fails while it stays reachable, and passes once its tag is retired", async () => {
  const services = {
    policy: { "policy-2": { ref: "installation-registry:2", percent: 100 }, "policy-1": { ref: "installation-registry:1", tag: "old" } },
    auth: { "auth-2": { ref: "installation-registry:2", percent: 100 } },
    api: { "api-2": { ref: "installation-registry:2", percent: 100 } },
  };
  const cloud = withRegistry(unreachable, services);
  assert.deepEqual((await agreementProblems(agreed(), { cloud })).map(p => [p.service, p.revision, p.runs]), [["policy", "policy-1", "installation-registry:1"]]);
  delete services.policy["policy-1"];
  assert.deepEqual(await agreementProblems(agreed(), { cloud }), []);
});

test("release-check: an unreadable revision, or containers mounting different versions, fails", async () => {
  const split = registryRevision({ ref: "installation-registry:2" });
  split.spec.containers.push({ env: [{ name: "INSTALLATION_REGISTRY", valueFrom: { secretKeyRef: { name: "installation-registry", key: "1" } } }] });
  const services = {
    policy: { "policy-split": { revision: split, percent: 100 } },
    auth: { "auth-blank": { revision: { metadata: {} }, percent: 100 } },
    api: { "api-2": { ref: "installation-registry:2", percent: 100 } },
  };
  const problems = await agreementProblems(agreed(), { cloud: withRegistry(unreachable, services) });
  assert.deepEqual(problems.map(p => [p.revision, p.runs]), [["policy-split", "containers disagree"], ["auth-blank", "unreadable"]]);
});

test("releaseCheck reports agreement problems and isn't ok until every member agrees", async t => {
  const h = await harness(t);
  /** @type {any} */
  const services = {
    policy: { "policy-2": { ref: "installation-registry:2", percent: 100 } },
    auth: { "auth-1": { ref: "installation-registry:1", percent: 100 } },
  };
  const ctx = { ...agreed(), agreements: [{ ...REGISTRY, version: "2", members: ["policy", "auth"].map(service => ({ service, cloudService: service, version: "2" })) }] };
  const check = await releaseCheck(ctx, { ...h.deps, git: undefined, cloud: withRegistry(h.deps.cloud, services) });
  assert.equal(check.ok, false);
  assert.deepEqual(check.agreements.map(p => [p.service, p.revision, p.runs]), [["auth", "auth-1", "installation-registry:1"]]);
  services.auth = { "auth-2": { ref: "installation-registry:2", percent: 100 } };
  const after = await releaseCheck(ctx, { ...h.deps, git: undefined, cloud: withRegistry(h.deps.cloud, services) });
  assert.deepEqual(after.agreements, []);
  assert.equal(after.ok, true);
});

test("a release is promoted in the mixed window: only the candidate must mount the agreed version", async t => {
  const h = await harness(t);
  // Policy and auth still run :1; this release moves the api to :2.
  const services = { policy: { "policy-1": { ref: "installation-registry:1", percent: 100 } }, auth: { "auth-1": { ref: "installation-registry:1", percent: 100 } } };
  const receipt = await release(agreed(), source, { ...h.deps, cloud: withRegistry(h.deps.cloud, services) });
  assert.equal(receipt.status, "released");
  assert.equal(mountedReference(await h.deps.cloud(["run", "revisions", "describe", receipt.revision]), REGISTRY), "installation-registry:2");
});

test("a candidate that doesn't mount the agreed version is never promoted, whatever its PINNED_SECRETS says", async t => {
  const h = await harness(t);
  // deploy.json mounts :2, but the agreement says :3 (as if the members had
  // moved on): the candidate is refused by the agreement itself.
  const ctx = { ...agreed("2"), agreements: [{ ...REGISTRY, version: "3", members: ["policy", "auth", "api"].map(service => ({ service, cloudService: service, version: "3" })) }] };
  await assert.rejects(release(ctx, source, h.deps), /mounts INSTALLATION_REGISTRY from installation-registry:2, not installation-registry:3, the version policy, auth, api agree on \(I-1\)\. Not promoted/);
  assert.equal(h.getReceipt().failedAt, "candidate");
});

test("a rollback to a revision on the previous registry version isn't refused (it stays strict), but release-check reports it", async t => {
  const h = await harness(t);
  const ctx = agreed();
  const services = { policy: { "policy-2": { ref: "installation-registry:2", percent: 100 } }, auth: { "auth-2": { ref: "installation-registry:2", percent: 100 } } };
  const cloud = withRegistry(h.deps.cloud, services);
  const receipt = await release(ctx, source, { ...h.deps, cloud });
  assert.equal(receipt.status, "released");
  // api-old, the rollback target, mounted :1.
  h.revisions.set("api-old", registryRevision({ ref: "installation-registry:1" }));
  assert.equal((await rollback(ctx, receipt, { ...h.deps, cloud })).status, "rolled-back");
  const check = await releaseCheck(ctx, { ...h.deps, git: undefined, cloud });
  assert.equal(check.ok, false);
  assert.ok(check.agreements.some(p => p.service === "api" && p.revision === "api-old" && p.runs === "installation-registry:1"), JSON.stringify(check.agreements));
});
