// Installs the TypeScript mirror (packages/core, its own npm project with its own lockfile, outside
// this directory's workspaces) when it is missing or does not match its lockfile. The corpus gate
// (`npm run check-corpus`) compiles with the mirror, and callers outside this repo (the console's
// embedding script) run the gate in a checkout prepared with only `npm ci` and `npm run build` here,
// which install no mirror. A current install is left alone.
//
// The check reads each package's own package.json on disk, not npm's hidden lockfile
// (node_modules/.package-lock.json), which can still list a package whose directory is gone.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const core = join(dirname(fileURLToPath(import.meta.url)), "..", "packages", "core");
const readJson = (p) => {
  try {
    return JSON.parse(readFileSync(p, "utf8"));
  } catch {
    return null;
  }
};

/**
 * Why the install is not current, or null when it is. `lock` is the lockfile's `packages`;
 * `installedVersion(key)` is the version in `<key>/package.json` on disk, or null when it is absent.
 * The packages the gate imports (the parser and the kernel) must be on disk whatever the lockfile
 * marks them.
 */
export function staleReason(lock, installedVersion, required = []) {
  if (!lock) return "no package-lock.json";
  for (const name of required) {
    if (!lock[`node_modules/${name}`]) return `${name} not in the lockfile`;
  }
  for (const [k, v] of Object.entries(lock)) {
    if (!k.startsWith("node_modules/") || v.link) continue;
    const got = installedVersion(k);
    if (got == null) {
      // npm skips optional packages for other platforms, so they may be absent.
      if (v.optional && !required.includes(k.slice(13))) continue;
      return `${k.slice(13)} missing`;
    }
    if (got !== v.version) return `${k.slice(13)} ${got}, lockfile ${v.version}`;
  }
  return null;
}

/** The version in `<dir>/<key>/package.json`, or null when that manifest is absent. */
export const versionOnDisk = (dir) => (k) =>
  readJson(join(dir, k, "package.json"))?.version ?? null;

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const lock = readJson(join(core, "package-lock.json"))?.packages ?? null;
  const reason = staleReason(lock, versionOnDisk(core), [
    "@graffiticode/parser",
    "@graffiticode/l0000",
  ]);
  if (reason) {
    console.error(`packages/core: ${reason}; running npm ci there`);
    execFileSync("npm", ["ci", "--no-audit", "--no-fund"], { cwd: core, stdio: ["ignore", 2, 2] });
  }
}
