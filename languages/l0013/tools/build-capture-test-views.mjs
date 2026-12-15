// SPDX-License-Identifier: MIT
//
// Builds a language's real /form View bundle (`languages/<lang>/packages/view`, `build:embed`)
// twice, for the capture crate's real-View tests:
//
//   l0179 (crates/capture/tests/l0179.rs), the display-only context (C5):
//     target/capture-test-views/released        with @graffiticode/l0000-view 0.5.0, pinned
//     target/capture-test-views/fixed           with this checkout's languages/l0000/packages/view
//
//   l0187 (crates/capture/tests/l0187.rs), the readiness protocol:
//     target/capture-test-views/l0187-released  with @graffiticode/l0000-view 0.6.2, pinned
//     target/capture-test-views/l0187-fixed     with this checkout's languages/l0000/packages/view
//
// Each released build is a regression control, fetched from the registry and checked against
// its published integrity, not taken from whatever the language has installed: once the
// language upgrades to the fixed View, the control still reproduces the bug.
//
//   0.5.0: under a render grant L0179's first update posts a compile, which the stand-in api
//          refuses as production's does.
//   0.6.2: the View C-1 (i4-l0013r, 2026-12-15) photographed. It never signals readiness, so
//          the camera falls back to pixels and takes the "Loading…" placeholder for content.
//
//   node languages/l0013/tools/build-capture-test-views.mjs [l0179|l0187 ...]   # default: both
//   L0179_VIEW_DIR=$PWD/languages/l0013/target/capture-test-views/fixed \
//     cargo test -p l0013-capture --test l0179
//   L0187_VIEW_DIR=$PWD/languages/l0013/target/capture-test-views/l0187-fixed \
//   L0187_RELEASED_VIEW_DIR=$PWD/languages/l0013/target/capture-test-views/l0187-released \
//     cargo test -p l0013-capture --test l0187
//
// Needs `npm ci` in the language and languages/l0000 (it runs them when node_modules is
// missing). The language's node_modules is restored afterwards.
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const languages = join(here, "..", "..");
const l0000 = join(languages, "l0000");
const out = join(here, "..", "target", "capture-test-views");
const run = (cwd, ...args) => execFileSync("npm", args, { cwd, stdio: "inherit" });

// Per language: its released control View, and where each build is written.
const LANGUAGES = {
  l0179: {
    control: { version: "0.5.0", integrity: "sha512-4027mTJqcnHosW0HOW1lDL+uW+Ya1BZTVrtgYw2g10XGM4fpEDjywh8mY+nL7khHagscR0T0cxAjFfQVAfrYTA==" },
    names: { released: "released", fixed: "fixed" },
  },
  l0187: {
    control: { version: "0.6.2", integrity: "sha512-mWcuCDkeefu/41gaQg9RsiorkMLsdcnKATn5u7djPBhMr32RHCq9ovoRloG10HnU872f9vLOQ3CnOgjVm4+JxA==" },
    names: { released: "l0187-released", fixed: "l0187-fixed" },
  },
};

const controlDist = (scratch, { version, integrity }) => {
  const spec = `@graffiticode/l0000-view@${version}`;
  const [packed] = JSON.parse(execFileSync("npm", ["pack", spec, "--json", "--pack-destination", scratch], { encoding: "utf8" }));
  if (packed.integrity !== integrity) throw new Error(`${spec}: integrity ${packed.integrity}, expected ${integrity}`);
  const into = join(scratch, version);
  mkdirSync(into, { recursive: true });
  execFileSync("tar", ["-xzf", join(scratch, packed.filename), "-C", into]);
  const unpacked = JSON.parse(readFileSync(join(into, "package", "package.json"), "utf8")).version;
  if (unpacked !== version) throw new Error(`${spec}: unpacked version ${unpacked}`);
  return join(into, "package", "dist");
};

const requested = process.argv.slice(2);
const langs = requested.length ? requested : Object.keys(LANGUAGES);
for (const lang of langs) if (!LANGUAGES[lang]) throw new Error(`unknown language ${lang}; one of ${Object.keys(LANGUAGES).join(", ")}`);

if (!existsSync(join(l0000, "node_modules"))) run(l0000, "ci");
run(l0000, "run", "-w", "packages/view", "build");

const scratch = mkdtempSync(join(tmpdir(), "capture-test-views-"));
try {
  for (const lang of langs) {
    const dir = join(languages, lang);
    const { control, names } = LANGUAGES[lang];
    if (!existsSync(join(dir, "node_modules"))) run(dir, "ci");
    // Each build swaps its View's dist into the language's installed package, then restores it.
    const installed = join(dir, "node_modules/@graffiticode/l0000-view/dist");
    const saved = `${installed}.installed`;
    renameSync(installed, saved);
    try {
      for (const [kind, dist] of [["released", controlDist(scratch, control)], ["fixed", join(l0000, "packages/view/dist")]]) {
        rmSync(installed, { recursive: true, force: true });
        cpSync(dist, installed, { recursive: true });
        run(dir, "run", "-w", "packages/view", "build:embed");
        const target = join(out, names[kind]);
        rmSync(target, { recursive: true, force: true });
        mkdirSync(out, { recursive: true });
        cpSync(join(dir, "packages/view/dist-embed"), target, { recursive: true });
        console.log(`build-capture-test-views: wrote ${target}`);
      }
    } finally {
      rmSync(installed, { recursive: true, force: true });
      renameSync(saved, installed);
    }
  }
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
