# Keeping the TypeScript mirrors out of the Rust release images: plan for the remaining ten

Status: **implemented**, all four waves (wave 1 #656, wave 2 #663, wave 3 #665, wave 4 in the
PR that adds its status note below); proposed 2026-12-22. Owner decision when proposed: L0184 first (#652, merged), then the
seven languages whose mirror is test-only (wave 1: L0003, L0010, L0174, L0177, L0178, L0181,
L0186, with their retired TypeScript servers deleted), and a plan before touching the other ten.
Scope is the **Rust release images**. L0000's and L0176's TypeScript services, the last ones,
were retired on 2026-12-22 (IAM review Step 36, #658), so no release image builds from any mirror
any more.

Policy: `docs/typescript-reference-compilers.md` makes each TypeScript compiler a test mirror,
and says the release build must not depend on it. Pattern: the mirror (`packages/core`) is its
own npm project with its own lockfile, not one of the language's workspaces, so the image's
`npm ci` never installs it. CI's `release-image` job then builds the image and fails if the
mirror is installed.

## Why these ten are different

In the ten languages below, production still takes something from the mirror. Each of those
dependencies has to move before the mirror can leave the workspaces:

| Language | Static assets from the mirror | Other production use of the mirror |
|---|---|---|
| L0000 | `build-static.js` | Published kernel `@graffiticode/l0000` that every mirror depends on |
| L0013 | `build-static.js` | none |
| L0014 | `build-static.js` | The image's TransLaTeX worker stage installs the mirror's runtime dependencies (`npm ci --omit=dev --workspace packages/core`) |
| L0175 | `build-static.js`, plus `targets.json` and the spec's task-model table generated from `src/targets.ts` | none |
| L0176 | `build-static.js` | none |
| L0179 | `build-static.js` | none (the integrations workspace imports only the View and `@graffiticode/learnosity-cqt`) |
| L0180 | `build-static.js` | The `/form` View imports `@graffiticode/l0180/matching` (answer normalization for scoring) |
| L0182 | `build-static.js` | `crates/core/build.rs` embeds `packages/core/data/*.json` (the installed surveys) in the binary |
| L0183 | `build-static.js` | none (the integrations workspace imports only the View and `@graffiticode/learnosity-cqt`) |
| L0185 | `build-static.js`, plus the sample data in `packages/core/data`, served at `/data/<file>` | none |

In all ten, `tools/assemble-static.mjs` runs the mirror's `build` and `build-static` and copies
`packages/core/dist/static` into the image. That directory holds:

- `lexicon.json`, written from the compiled TypeScript lexicon. The Rust server serves
  `/lexicon.json` from a route over the lexicon in its binary (`l0000/crates/server`, ahead of the
  static fallback), so this file is **shadowed: it is in the image but never served**.
- `spec.html`, `spec.md`, `instructions.md`, `language-info.json`, `usage-guide.md`, `scope.json`,
  `schema.json`, `template.gc`, and per-language extras (`examples.md`, `stems.md`,
  `targets.json`, `unparse-hints.json`). These are made from `spec/` and the published L0000 spec;
  only L0175's `targets.json` and task-model table need compiled code.

L0003, L0010, L0174, L0177, L0178, L0181, L0184 and L0186 already build these from `spec/` alone
(`tools/build-static.mjs` at the language root, which imports no compiler).

## The change, per dependency

1. **Static assets (all ten).** Replace `packages/core/tools/build-static.js` with a root
   `tools/build-static.mjs` that reads `spec/` only, as L0186's does, and stop writing
   `lexicon.json`. Before merging, show for each language that the old and new `static/` are
   byte-identical apart from the removed `lexicon.json`. Comparing the live service's
   `/lexicon.json` with the old file can't show which one served it, since the two can be
   byte-identical. Instead, for each language, build the release image from the branch, confirm
   `lexicon.json` is absent from its `static/`, run the image locally, and check that
   `GET /lexicon.json` returns 200 with exactly the Rust lexicon,
   the JSON of the lexicon its server passes to `serve` (`graffiticode_lNNNN::lexicon()`), printed by a test-path example in the
   language's crates. With no file to fall back on, a match shows the binary served it. If any
   language returns 404 or a different body, stop and decide that one separately.
2. **L0175 targets.** `src/targets.ts` holds both data and the code that renders the task-model
   table. Move the data to `spec/targets.json` as the source of record. The static build and the
   mirror both read it, and the mirror keeps its own types over it. The Rust crate checks it
   already, through its fixtures; confirm, and add a test if not.
3. **L0180 matching.** Production View code must not import the mirror. Move `matching.ts` (with
   its tests) into `packages/view/src/scoring/`. The mirror keeps its own copy for its compiler,
   and a test compares the two on a shared case table. The Rust side has its own matching, which
   the existing fixtures check. Publishing a new `@graffiticode/l0180-view` follows the usual
   process.
4. **L0014 worker.** Give `tools/` a small npm project of its own (`tools/package.json` with
   `@graffiticode/translatex` and its lockfile) that the worker stage installs. The mirror
   declares TransLaTeX separately, so the two can drift. To keep them together, a test checks the
   pinned versions are equal.
5. **L0182 survey data.** Move `packages/core/data/` to the language root (`data/`).
   `crates/core/build.rs` and the mirror both read it there. The data is shared content, which the
   policy allows to be shared, not an implementation.
6. **Retired TypeScript servers.** As in wave 1, delete `packages/api`, the language-level
   `Dockerfile`, `configs/Dockerfile.lNNNN.yaml`, and the `dev`, `start` and `assemble` scripts.
   Every TypeScript service is now retired, so this covers all ten.
7. **L0000's kernel stays published.** `@graffiticode/l0000` is what every mirror extends, so
   L0000's mirror, once it is its own npm project, keeps its version and stays publishable. It
   had no publish script (the kernel was published by hand); wave 4 adds `publish:kernel`
   (build the mirror, then `npm publish ./packages/core`) and `publish:view`. The kernel upgrade tool's consumer detection
   already reads each mirror's own `package.json`. L0176 needs nothing beyond items 1 and 6.

## Order

Each wave is one PR. Each PR passes the `release-image` job (Docker), `npm test` (mirror,
differential, View), and a byte-for-byte static comparison against `main`.

- **Wave 2: static only.** Items 1 and 6 for L0013, L0179, L0183 and L0185 (no other coupling).
  Before this wave, check L0179's and L0183's `packages/integrations/learnosity` workspaces for
  imports of the mirror.

  **Wave 2 status:** implemented in this PR. Three findings the plan did not anticipate or had
  open:
  - In all four languages `spec/` lived inside the mirror (`packages/core/spec`). It moved to the
    language root, so the static build reads nothing from the mirror.
  - L0185's static build also copied the mirror's `packages/core/data` into `static/`, served at
    `/data/<file>` (the table above said "none"). It moved to `data/` at the language root, with
    the test-only `fixtures/` beside it, following item 5's precedent for L0182. The mirror's
    harness and the Rust tests read both from there.
  - L0179's and L0183's `packages/integrations/learnosity` workspaces import only
    `@graffiticode/lNNNN-view` and `@graffiticode/learnosity-cqt`, never the mirror.
- **Wave 3: shared data and code.** Items 1–6 for L0175, L0180, L0182 and L0014, one language a
  commit. L0180 needs no View publish and no consumer move: the published View already bundles
  its matching code (see the status note below).

  **Wave 3 status:** implemented in this PR. Findings the plan did not anticipate or got wrong:
  - In all four languages `spec/` lived inside the mirror (`packages/core/spec`). It moved to the
    language root, so the static build reads nothing from the mirror.
  - L0175's `targets.ts` carried the rationale for its values as comments beside the data. JSON
    holds no comments, so with `spec/targets.json` as the source of record those notes moved,
    verbatim, to `spec/targets-notes.md` (not served).
  - L0180's published View (`@graffiticode/l0180-view` 0.2.0) already bundled the matching code
    and imports only React and `@graffiticode/l0000-view` at run time. Its dependency on
    `@graffiticode/l0180` was declared but unused, so the wave needs no View publish and no
    consumer move, which item 3 and this section had assumed. The next routine View release drops
    the dependency.
  - L0180's Tailwind content scan read the words in the new non-UI files (the matching tests and
    the scorer's `matching.ts`) and emitted utility classes for them. Those files are now excluded
    from the scan, and the `/form` bundle is byte-identical to `main`'s.
  - L0182 also moved `published-surveys.json`, which `crates/core/tests/published.rs` reads, to the
    language root beside `data/`. Its conformance generator now runs the mirror's suite with the
    mirror's own vitest and parser (from `packages/core/node_modules`).
- **Wave 4: L0000 and L0176.** Items 1, 6 and 7. Both TypeScript services are retired (#658), so
  this is the same change as the other waves.

  **Wave 4 status:** implemented in this PR. Findings the plan did not anticipate or got wrong:
  - L0000's spec stays in `packages/core/spec`, unlike every other language's (moved to the
    language root). The published kernel ships it (`files` and the `./spec/*` export), and every
    dialect's static build reads its parent `instructions.md` from there
    (`require.resolve("@graffiticode/l0000/spec/instructions.md")`). L0000's own static build
    (`tools/build-static.mjs`) reads it as source, and the release image copies only
    `packages/core/spec`, never installing the package. L0176's spec moved to its root as in
    waves 2 and 3.
  - L0000 had no publish script, which item 7 assumed: the kernel was published by hand. Root
    scripts `publish:kernel` (build the mirror, then `npm publish ./packages/core`) and
    `publish:view` (build the View, then `npm publish -w packages/view`) are added; publishing
    stays a manual owner step. The next kernel publish packs the same files as before except
    `dist/static/*` (8 files, written by the deleted `build-static.js` and never in `exports`),
    which nothing reads.
  - The upgrade tool bumped only each mirror's `@graffiticode/l0000`, not the language root's own
    devDependency, which waves 1–3 added for the parent instructions. So after a kernel upgrade,
    production's parent `instructions.md` stayed on the old kernel. Found and fixed here:
    `installCommands` in `scripts/lib/upgrade-and-deploy.js` also bumps the root's when it
    declares one, and `scripts/test/upgrade-and-deploy.test.js` checks every isolated language's
    root and mirror declare the same kernel range.
  - L0187 is the one known exception to that check: its root declares `^0.10.1` and its mirror
    `^0.8.0`. Aligning them belongs to its own phase 2.
  - `@graffiticode/l0176` was never published (npm answers 404). Its mirror no longer lists
    `spec` in `files` or `exports`, and the root `publish` script publishes the View only.

## Not changed

- The differential test, the fixtures and the mirror suites. Each language's
  `mirror:install`/`test:mirror` follow L0184's layout as its wave lands.
- The upgrade tool, except for the root devDependency bump found in wave 4 (see its status
  note). Its gate already runs `mirror:install` (#652). A kernel upgrade still bumps
  each mirror's `@graffiticode/l0000` and redeploys the language, even though production doesn't
  use the mirror. Whether a mirror-only bump should skip the redeploy is a separate decision.
