# CLAUDE.md

Guidance for Claude Code when working in this directory.

## What L0189 is

L0189 is a Graffiticode dialect for **software visualization**: a snapshot of a codebase's modules, functions (with repository path and line) and calls, supplied by a coding agent that has read the code. The compiler checks it, resolves the view (which modules are open, which calls are drawn between which visible owners) and lays it out for the Graffiticode Figma plugin (Figma Design) and the form. The program's input (upstream `data`) adjusts the view without changing the program: the view shown, shared overrides, pins and a baseline to compare with, which adds a change list (contract §10–§11, R1 slice 1).

- Brief: `docs/l0189-software-visualization.md`. Plan: `docs/l0189-implementation-plan.md` (R0 shipped compile-only; R1 is in six slices: input and changes, interpretation, the app's acceptance log and frame records, plugin reconciliation, form panels, ship hygiene).
- Contract: `docs/l0189-language-design.md`. It is what the TypeScript mirror is written from. A rule it does not state goes into it first.

Like L0187, it is Rust-only in production: there is no `packages/api`.

## The TypeScript mirror

`packages/core` (`@graffiticode/l0189`, never released) is an independent TypeScript implementation used only as a test (`docs/typescript-reference-compilers.md`). It was written from the contract and `spec/spec.md`, never from the Rust. It covers evaluation (`src/evaluate.ts`, `src/values.ts`), the whole-program checks and the resolved view (`src/model.ts`), and the input and change list (§10–§11). Layout, including how pins place boxes, is Rust-only.

- `npm run rust:fixtures` builds it and runs `crates/core/tests/conformance/generate.mjs`. That writes `cases.json` (the mirror's errors by code and position, or its view, for every program), `inputs.json` (the same for every case in `tests/inputs.json`, with the exact input given) and `negatives.json` (the Rust's rejections, from `examples/negatives.rs`). `PROVENANCE.md` there says who writes what.
- `tests/conformance.rs` compares the Rust's `resolved(code)` with `cases.json`, and `resolved_with(code, input)` with `inputs.json` on the recorded input, only under `LANG_DIFFERENTIAL=1`, so a plain `cargo test` (and the deploy) never reads a mirror fixture. The mirror's `src/negatives.test.ts` rejects each Rust negative with the same errors.
- `npm run test:differential` (`scripts/lang-differential.sh l0189`) regenerates the fixtures, fails if they differ from the committed ones, and runs the Rust tests against them. It needs `npm ci` in `languages/l0000` and here, and `npm run mirror:install`.
- Messages are compared by neither side; `tests/expected.json` pins them.
- A language change goes into the Rust, the contract and the mirror in one PR. Probe new rules with both implementations and pin each disagreement as a program in `tests/programs/`.

## Layout

- `crates/core` (`graffiticode-l0189`), which implements `Dialect` on `graffiticode-l0000`:
  - `src/vocab.rs`: the vocabulary as data, the source of truth for every word.
  - `src/lexicon.rs`: the lexicon derived from it.
  - `src/words.rs`: property, member and container handlers. Each mistake is reported once, at its word. Members and containers carry their node id under `_at` until output.
  - `src/model.rs`: whole-program checks (contract §6) and the resolved view (§7).
  - `src/input.rs`: the input's checks (§10). `src/changes.rs`: the change list against a baseline (§11).
  - `src/layout.rs`: the deterministic layout (§9), pins included. It is Rust-only and the mirror does not compare it.
  - `src/lib.rs`: dispatch, `PROG` (which reads the input), and `resolved(code)` / `resolved_with(code, input)` (the view without layout, for the mirror). Every program is a plan model, so once L0189 is interpreted the input reaches it.
- `crates/server` (binary `l0189`): `l0000r_server::serve_with(L0189, …)`.
- `spec/`: `spec.md` (its tables are compared with `vocab.rs` by `tests/vocabulary.rs`), `instructions.md` (for the generator; it insists on copying facts and keeping ids), `usage-guide.md`, `examples.md`, `template.gc`, `scope.json`, `language-info.json`. Every ```gc block and the template are compiled by `tests/docs.rs`.
- `packages/view` (`@graffiticode/l0189-view`, private, never published): the `/form` bundle. The shared View from `@graffiticode/l0000-view` loads the compiled data (parent grant, relay, origin checks); L0189's `Form` paints the compiled layout as an SVG with the snapshot header and lays out nothing. `Panels.tsx` holds the brief's form panels (R1 slice 5), and `frames.ts` is the form side of the frame protocol with the console's item preview (`l0189-frames/1`, docs/l0189-r1-slice5-design.md). There, the form paints the selected frame's display, kept in its own state and never passed to `apply`, and sends settings changes that the host enforces. Elsewhere the panels are read-only. `build:embed` writes `dist-embed/`; `Form.test.tsx` paints every compiled view in `tests/expected.json`, and `frames.test.tsx` covers the protocol and panels.
- `crates/core/examples/`: `negatives` (the mirror's `negatives.json`), `check_corpus` (the corpus gate), `fixtures` (`/compile` answers for the Figma plugin's tests and dev fixture loader: `cargo run -q --example fixtures -- <name …>`).
- `tools/check-example-facts.mjs` (`npm run check-example-facts`): parses `spec/examples.md` as the corpus seeder does (numbered entries, `**Turn N**` conversations) and checks every example that names graffiticode/graffiticode against git at its pinned revision (452bf8c2): each `<id> "<name>" at <path>:<line>` defines the name there, and each call not marked inferred is in the caller's body. The other examples' repositories are fictional. Requests stay in English; labels may be in any language (slice 6, docs/l0189-r1-slice6-design.md).
- `tools/assemble-static.mjs`: builds `./static` (served by the server; `/form` is its `index.html`) from `generated/`, `spec/` and the view bundle. `tools/check-corpus.mjs` with `examples/check_corpus.rs` is the corpus gate (`npm run check-corpus -- <examples.json>`): every program must compile to a software view.
- `crates/core/tests/programs/*.gc`: one program per file; `invalid-*` must be rejected. `npm run cases` parses them (and the doc blocks) with `@graffiticode/parser` into `cases.json` and `doc-cases.json`. There is no Rust parser.
- `crates/core/tests/inputs.rs`: the cases in `inputs.json` (a program, an input, optionally a `baseline` program) against the reviewed snapshot `expected-inputs.json` (`UPDATE_EXPECT=1 cargo test --test inputs`), the rules of §10–§11, and the geometry of pinned layouts.
- `crates/core/tests/compile.rs`: the reviewed snapshot `expected.json` (`UPDATE_EXPECT=1 cargo test --test compile`, then review the diff). It also checks that the resolved stage equals the compile minus `layout`, and that a moved function keeps its id and call endpoints.

## Commands

```bash
export PATH="$HOME/.cargo/bin:$PATH"
npm ci                 # the parser, for `npm run cases`
cargo test             # needs no Node and no network
npm run emit           # regenerate generated/ after changing vocab.rs
npm run cases          # re-parse the test programs and doc blocks
npm run rust:lint      # clippy -D warnings
npm run test:view      # the /form view's tests
npm run rust:static    # build the view and assemble ./static
npm run rust:dev       # the server on :50189
```

Adding or changing a word: edit `vocab.rs` and `spec/spec.md` (and the contract), then `npm run emit && npm run cases`.

## Deploying

`deploy.json` has an `l0189` entry: Cloud Run service `l0189` (no `r`: there is no TypeScript service), runtime `l0189-run@graffiticode.iam.gserviceaccount.com`, image from `configs/Dockerfile.l0189.yaml`, snapshot this directory and `languages/l0000`, build step `cargo test --locked`, env `AUTH_URL` only, on the `compilers` network behind the egress proxy (allowed: `api` and `auth`). The image runs `emit --check` in its Rust stage, and `parse-cases --check` and `assemble-static` in its Node stage. The api reaches it through `BASE_URL_L0189`, and sends browsers to `PUBLIC_URL_L0189` (`l0189.graffiticode.org`, on l0013r's allowlist for captures). L0189 is **declared** an interpreter in `packages/common/src/interpreter-manifest.ts` (manifest v16, R1 slice 2: immutable caps, `get` only), but a declaration turns nothing on. It is **activated** only while the api has `INTERPRETER_L0189=on` (with `COMPILE_GENERATION_L0189` moving the cache generation), a separately approved api release. Until then the api compiles it as in R0, through the language's `POST /compile` (the legacy adapter), and nothing in R1's input path is exercised in production. It is hidden from the catalog (plan). Release from the repository root with `npm run deploy -- l0189`, each release separately approved.
