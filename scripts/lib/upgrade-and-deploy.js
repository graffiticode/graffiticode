// Upgrades every language in languages/ that depends on a shared package (@graffiticode/l0000,
// @graffiticode/l0000-view), then releases each one with the deploy CLI
// (`npm run deploy -- lNNNN`). The entry points in scripts/ name the package:
//
//   npm run upgrade-l0000-and-deploy [-- --lang 0177 0184] [--no-force] [--plan] [--verbose]
//   npm run upgrade-l0000-view-and-deploy [-- ...same flags]
//
//   --lang 0177 0184   only these languages
//   --no-force         don't redeploy languages that were already up to date
//   --plan             upgrade nothing; run each deploy as `--plan` (no cloud calls)
//   --verbose          stream command output
//
// The languages share this one Git workspace, so the work runs in three phases:
//   1. upgrade + test each language in parallel (separate directories and lockfiles);
//   2. commit each passing upgrade one at a time (one Git index), then push once;
//   3. deploy in batches (the deploy CLI locks per service, so languages can run at once).
// A language whose upgrade fails its tests is reverted and neither committed nor deployed.
//
// A language switched to Rust (interpreter plan Track A: the api's BASE_URL_LNNNN names its
// lNNNNr service) serves production from lNNNNr, whose static assets come from the same
// npm packages, so lNNNNr is released too. The TypeScript lNNNN is still released: it stays
// deployed as the switch's rollback target until the language's A6/A7.

import { spawn } from "child_process";
import { existsSync, readFileSync, readdirSync } from "fs";
import { dirname, resolve } from "path";
import { fileURLToPath } from "url";

const BATCH_SIZE = 5;
const FORCE_DEPLOY = !process.argv.includes("--no-force");
const PLAN = process.argv.includes("--plan");
const VERBOSE = process.argv.includes("--verbose");
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const LANGUAGES_DIR = resolve(ROOT, "languages");

function parseLangs() {
  const idx = process.argv.indexOf("--lang");
  if (idx === -1) return null;
  const langs = [];
  for (let i = idx + 1; i < process.argv.length; i++) {
    if (process.argv[i].startsWith("--")) break;
    langs.push(process.argv[i].replace(/^l/i, ""));
  }
  return langs.length > 0 ? langs : null;
}
const LANGS = parseLangs();

function run(cmd, cwd, timeoutMs = 10 * 60 * 1000) {
  return new Promise((resolve, reject) => {
    // ALWAYS pipe, and tee to our own streams when verbose. `stdio: "inherit"` hands the
    // child our terminal directly, so nothing reaches the `data` handlers and the output
    // resolves as the empty string -- and callers branch on what they read back:
    // `git status --porcelain` returning "" reads as "clean".
    const child = spawn("bash", ["-c", cmd], { cwd, stdio: "pipe" });
    const timer = setTimeout(() => { child.kill(); reject(new Error("Timed out")); }, timeoutMs);
    let output = "";
    child.stdout.on("data", d => { output += d; if (VERBOSE) process.stdout.write(d); });
    child.stderr.on("data", d => { output += d; if (VERBOSE) process.stderr.write(d); });
    child.on("close", code => {
      clearTimeout(timer);
      if (code !== 0) reject(new Error(output.slice(-500) || `Exit code ${code}`));
      else resolve(output);
    });
  });
}

// The languages a release of PKG_NAME reaches, from `languagesDir`:
//   consumers  languages whose TARGET_PKG depends on PKG_NAME: upgraded, then deployed;
//   owners     the language whose TARGET_PKG IS PKG_NAME (L0000 for both shared packages):
//              never upgraded (it would install the package into itself), but deployed,
//              since its own services serve what it just published.
export function selectLanguages({ languagesDir = LANGUAGES_DIR, langs = LANGS, services, PKG_NAME, TARGET_PKG, log = console.log }) {
  const consumers = [];
  const owners = [];
  const names = readdirSync(languagesDir)
    .filter(name => /^l\d{4}$/.test(name))
    .filter(name => !langs || langs.includes(name.slice(1)))
    .sort();
  for (const name of names) {
    const manifest = resolve(languagesDir, name, TARGET_PKG, "package.json");
    if (!existsSync(manifest)) continue;
    const pkg = JSON.parse(readFileSync(manifest, "utf-8"));
    const owner = pkg.name === PKG_NAME;
    if (!owner && !pkg.dependencies?.[PKG_NAME]) continue;
    // A language whose TypeScript service is retired (A7) has only its lNNNNr entry.
    if (!services[name] && !services[`${name}r`]) {
      log(`[${name}] No deploy.json entry, skipping`);
      continue;
    }
    // A blocked TypeScript service whose language runs on lNNNNr (A6 removed its source) is
    // still upgraded: only lNNNNr is released (deployTargets).
    if (services[name]?.blocked && !deployTargets([name], services).includes(`${name}r`)) {
      log(`[${name}] Blocked in deploy.json, skipping: ${services[name].blocked}`);
      continue;
    }
    // A Rust-only entry the api doesn't route to yet has nothing to release.
    if (!deployTargets([name], services).length) {
      log(`[${name}] Nothing to release, skipping`);
      continue;
    }
    (owner ? owners : consumers).push(name);
  }
  return { consumers, owners };
}

// The upgrade's local gate: the language's tests (or its build). A TypeScript mirror that is its
// own npm project (not a workspace, so release images never install it) is installed first
// (`mirror:install`), because the language-root install doesn't and `test` runs its suite.
export function gateCommands(scripts) {
  const gate = scripts.test ? "test" : scripts.build ? "build" : null;
  if (!gate) return [];
  return [...(scripts["mirror:install"] ? ["npm run mirror:install"] : []), `npm run ${gate}`];
}

// Where an upgrade installs the new version, relative to the language's directory: TARGET_PKG,
// which depends on it, and the language root too when the root's own package.json declares it.
// A language whose mirror is its own npm project builds its static assets at the root, reading
// the parent's instructions from a root devDependency on @graffiticode/l0000
// (docs/mirror-release-isolation-plan.md); bumping only the mirror would leave production
// serving the old kernel's instructions.
export function installCommands(dir, { PKG_NAME, TARGET_PKG, version }) {
  const commands = [{ cwd: TARGET_PKG, command: `npm i ${PKG_NAME}@${version}` }];
  const root = JSON.parse(readFileSync(resolve(dir, "package.json"), "utf-8"));
  if (TARGET_PKG !== "." && root.devDependencies?.[PKG_NAME]) {
    commands.push({ cwd: ".", command: `npm i -D ${PKG_NAME}@${version}` });
  } else if (TARGET_PKG !== "." && root.dependencies?.[PKG_NAME]) {
    commands.push({ cwd: ".", command: `npm i ${PKG_NAME}@${version}` });
  }
  return commands;
}

async function upgrade(name, version, { PKG_NAME, TARGET_PKG }) {
  const dir = resolve(LANGUAGES_DIR, name);
  try {
    console.log(`[${name}] Upgrading to ${PKG_NAME}@${version}...`);
    for (const { cwd, command } of installCommands(dir, { PKG_NAME, TARGET_PKG, version })) {
      await run(command, resolve(dir, cwd));
    }
    const changed = Boolean((await run("git status --porcelain -- .", dir)).trim());
    if (changed) {
      // Gate locally so a breaking upgrade is never committed. Cloud Build runs the
      // language's tests again before anything is deployed.
      const scripts = JSON.parse(readFileSync(resolve(dir, "package.json"), "utf-8")).scripts ?? {};
      for (const command of gateCommands(scripts)) await run(command, dir, 15 * 60 * 1000);
    }
    console.log(`[${name}] ${changed ? "Upgraded" : "Already up to date"}`);
    return { name, ok: true, changed };
  } catch (err) {
    console.error(`[${name}] Upgrade FAILED, reverting`);
    await run("git checkout -- . && git clean -fdq -- .", dir).catch(() => {});
    return { name, ok: false, error: (err.message || "").slice(-500) };
  }
}

// The services to release for these languages: each lNNNN (unless blocked or retired), and its lNNNNr when the api
// routes the language there: BASE_URL_LNNNN names lNNNNr's run.app host, or the language's
// own domain, which serves lNNNNr once the language is switched (its domain mapping is
// repointed with the switch).
export function deployTargets(langs, services) {
  const apiEnv = services.api?.env ?? {};
  const targets = [];
  for (const name of langs) {
    if (services[name] && !services[name].blocked) targets.push(name);
    const rust = `${name}r`;
    const routed = apiEnv[`BASE_URL_L${name.slice(1)}`];
    const host = typeof routed === "string" ? new URL(routed).hostname : "";
    if (services[rust] && (host.startsWith(`${rust}-`) || host === `${name}.graffiticode.org`)) targets.push(rust);
  }
  return targets;
}

async function deploy(name, service) {
  try {
    // The deploy CLI refuses a dirty workspace unless --allow-dirty. Uncommitted files
    // elsewhere in the repo never enter this language's snapshot, so allow them only once
    // the language's own snapshot paths are verified clean.
    const paths = service.include ?? [`languages/${name}`];
    const dirty = (await run(`git status --porcelain --untracked-files=all -- ${paths.join(" ")}`, ROOT)).trim();
    if (dirty && !PLAN) throw new Error(`Uncommitted changes in ${paths.join(", ")}:\n${dirty}`);
    console.log(`[${name}] ${PLAN ? "Planning" : "Deploying"}...`);
    // Generous: a timeout kills the local deploy mid-release, leaving its lock and possibly
    // a candidate revision unpromoted, which is worse than waiting.
    await run(`npm run deploy -- ${name} --allow-dirty${PLAN ? " --plan" : ""}`, ROOT, 60 * 60 * 1000);
    console.log(`[${name}] Done`);
    return { name, ok: true };
  } catch (err) {
    console.error(`[${name}] Deploy FAILED`);
    return { name, ok: false, error: (err.message || "").slice(-500) };
  }
}

async function inBatches(names, fn) {
  const results = [];
  for (let i = 0; i < names.length; i += BATCH_SIZE) {
    const batch = names.slice(i, i + BATCH_SIZE);
    console.log(`--- Batch: ${batch.join(" ")} ---`);
    results.push(...await Promise.all(batch.map(fn)));
    console.log("");
  }
  return results;
}

// `pkg` is the package to upgrade; `targetPkg` is the package, in each language, that depends on
// it: a workspace member, whose install updates the language's root package-lock.json, or a
// mirror that is its own npm project with its own lockfile. installCommands adds the language
// root when it declares the package itself.
export async function upgradeAndDeploy({ pkg, targetPkg }) {
  const PKG_NAME = pkg;
  const TARGET_PKG = targetPkg;
  const SHORT_NAME = pkg.replace(/^@graffiticode\//, "");
  const services = JSON.parse(readFileSync(resolve(ROOT, "deploy.json"), "utf-8")).services;
  const { consumers: langs, owners } = selectLanguages({ services, PKG_NAME, TARGET_PKG });
  console.log(`Found ${langs.length} languages that depend on ${PKG_NAME}`);
  langs.forEach(l => console.log(`  ${l}`));
  if (owners.length) console.log(`Deployed without an upgrade (they own ${PKG_NAME}): ${owners.join(" ")}`);
  console.log("");

  const failed = [];
  let toDeploy = langs;

  if (!PLAN) {
    const version = (await run(`npm view ${PKG_NAME} version`, ROOT)).trim();
    const upgraded = await inBatches(langs, l => upgrade(l, version, { PKG_NAME, TARGET_PKG }));
    failed.push(...upgraded.filter(r => !r.ok));

    const changed = upgraded.filter(r => r.ok && r.changed).map(r => r.name);
    for (const name of changed) {
      // Commit only this language's directory: the repo may hold unrelated work.
      await run(`git add -- languages/${name} && git commit -q -m "${name}: upgrade ${SHORT_NAME} to ${version}" -- languages/${name}`, ROOT);
    }
    if (changed.length > 0) {
      await run("git pull --rebase -q && git push -q", ROOT);
      console.log(`Committed and pushed: ${changed.join(" ")}\n`);
    }
    toDeploy = upgraded.filter(r => r.ok && (r.changed || FORCE_DEPLOY)).map(r => r.name);
  }

  const targets = deployTargets([...owners, ...toDeploy], services);
  const deployed = await inBatches(targets, l => deploy(l, services[l]));
  failed.push(...deployed.filter(r => !r.ok));

  if (failed.length > 0) {
    console.error(`FAILED (${failed.length}):`);
    for (const f of failed) {
      console.error(`  ${f.name}`);
      if (f.error) console.error(`    ${f.error.split("\n").slice(-3).join("\n    ")}`);
    }
    process.exit(1);
  } else {
    console.log(`All ${toDeploy.length + owners.length} languages ${PLAN ? "planned" : "upgraded and deployed"} successfully (${targets.length} services)`);
  }
}
