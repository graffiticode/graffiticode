// Which @graffiticode/l0000-view each language's View ships (I4,
// docs/i4-rollout-plan.md §4.1). A language's Docker build runs `npm ci` in its
// own directory, so the version in its own package-lock.json is the one its
// /form bundle carries. The relay (installation boundary I4) needs 0.6.2 or
// later: 0.6.0 loses `generation`/`generations` on a relayed URL and sends
// recompiles to the api directly.
import fs from "node:fs";
import path from "node:path";

export const VIEW_PACKAGE = "@graffiticode/l0000-view";
export const MINIMUM = "0.6.2";

const parse = v => {
  const m = /^(\d+)\.(\d+)\.(\d+)$/.exec(String(v));
  return m ? m.slice(1).map(Number) : null;
};

// Whether a published version is at least `min`. A prerelease or anything
// unparseable is not.
export const atLeast = (version, min = MINIMUM) => {
  const a = parse(version);
  const b = parse(min);
  if (!a || !b) return false;
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] > b[i];
  return true;
};

// The lowest version a caret range admits, for `^X.Y.Z` only.
export const caretFloor = range => {
  const m = /^\^(\d+\.\d+\.\d+)$/.exec(String(range ?? ""));
  return m ? m[1] : null;
};

// What `packages/view` resolves, as Node would from that package: its own
// nested copy first, else the hoisted one at the language's root.
export const viewResolution = lock => {
  const pkgs = lock?.packages ?? {};
  const nested = pkgs[`packages/view/node_modules/${VIEW_PACKAGE}`];
  const hoisted = pkgs[`node_modules/${VIEW_PACKAGE}`];
  const entry = nested ?? hoisted ?? null;
  return entry ? { version: entry.version, resolved: entry.resolved ?? null, link: entry.link === true, from: nested ? "nested" : "hoisted" } : null;
};

// Every language directory whose View declares l0000-view, except l0000,
// which builds its own source.
export const languageViews = (languagesDir) => fs.readdirSync(languagesDir, { withFileTypes: true })
  .filter(d => d.isDirectory() && d.name !== "l0000")
  .map(d => {
    const dir = path.join(languagesDir, d.name);
    const viewPkgPath = path.join(dir, "packages", "view", "package.json");
    if (!fs.existsSync(viewPkgPath)) return null;
    const viewPkg = JSON.parse(fs.readFileSync(viewPkgPath, "utf8"));
    const range = viewPkg.dependencies?.[VIEW_PACKAGE] ?? viewPkg.peerDependencies?.[VIEW_PACKAGE] ?? null;
    if (range === null) return null;
    const lockPath = path.join(dir, "package-lock.json");
    const lock = fs.existsSync(lockPath) ? JSON.parse(fs.readFileSync(lockPath, "utf8")) : null;
    return { lang: d.name, viewName: viewPkg.name, range, resolution: lock ? viewResolution(lock) : null };
  })
  .filter(Boolean)
  .sort((a, b) => a.lang.localeCompare(b.lang));

// The problems with one language's View: none means it ships >= MINIMUM.
export const problems = ({ range, resolution }) => {
  const out = [];
  const floor = caretFloor(range);
  if (!floor || !atLeast(floor)) out.push(`declares ${range}, not ^${MINIMUM} or later`);
  if (!resolution) out.push("its lockfile doesn't resolve the View's l0000-view");
  else if (resolution.link) out.push("its lockfile links l0000-view instead of a published version");
  else if (!atLeast(resolution.version)) out.push(`its lockfile resolves ${resolution.version} (${resolution.from})`);
  return out;
};
