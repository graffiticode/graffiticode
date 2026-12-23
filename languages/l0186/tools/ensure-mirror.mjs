// Installs the TypeScript mirror (packages/core, its own npm project with its own lockfile, outside
// this directory's workspaces) when it is missing or does not match its lockfile. The corpus gate
// (`npm run check-corpus`) compiles with the mirror, and callers outside this repo (the console's
// embedding script) run the gate in a checkout prepared with only `npm ci` and `npm run build` here,
// which install no mirror. A current install is left alone.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const core = join(dirname(fileURLToPath(import.meta.url)), "..", "packages", "core");
const read = (p) => {
  try {
    return JSON.parse(readFileSync(join(core, p), "utf8")).packages;
  } catch {
    return null;
  }
};

/** Why the install is not current, or null when it is. */
export function staleReason(lock, installed) {
  if (!installed) return "not installed";
  for (const [k, v] of Object.entries(lock)) {
    if (!k) continue;
    const got = installed[k];
    // npm skips optional packages for other platforms; they have no entry once installed.
    if (!got) {
      if (v.optional) continue;
      return `${k.slice(13)} missing`;
    }
    if (got.version !== v.version) return `${k.slice(13)} ${got.version}, lockfile ${v.version}`;
  }
  for (const k of Object.keys(installed)) if (!lock[k]) return `${k.slice(13)} not in the lockfile`;
  return null;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const reason = staleReason(read("package-lock.json"), read("node_modules/.package-lock.json"));
  if (reason) {
    console.error(`packages/core: ${reason}; running npm ci there`);
    execFileSync("npm", ["ci", "--no-audit", "--no-fund"], { cwd: core, stdio: ["ignore", 2, 2] });
  }
}
