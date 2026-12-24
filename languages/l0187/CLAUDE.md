# CLAUDE.md

Guidance for Claude Code when working in this directory.

## What L0187 is

L0187 is a Graffiticode dialect for **declarative FigJam boards**. It refines L0186 by making
geometry the compiler's job: a program declares content, membership, connections and meaningful
order, and the compiler measures, arranges, routes and validates the board, returning it
positioned. Coordinates, sizes, spacing and connector routes are compiled output, never source.
The language contract is `docs/l0187-language-design.md` (repo root); the implementation plan
is tracked in phases (skeleton → evaluation → measurement → layout → routing/validation → view
and docs → plugin → deploy → ecosystem).

L0187 was the **first language whose backend was written in Rust first**. Production is Rust,
and there is no `packages/api` and no TypeScript service. `crates/core/src/vocab.rs` is the
source of truth for every word, and everything else in the Rust is derived from it. npm here
holds the frontend view (`packages/view`), dev tools (`tools/`) and the TypeScript mirror
(`packages/core`).

## The TypeScript mirror

`packages/core` (`@graffiticode/l0187`, never released) is an **independent TypeScript
implementation used only as a test** (`docs/typescript-reference-compilers.md`; plan and history in
`docs/l0187-typescript-mirror-plan.md`, #647). It was written from `spec/spec.md`,
`docs/l0187-language-design.md`, the shared profile constants and the reviewed snapshots, never
from the Rust (nor from the FigJam plugin or this file): a rule the docs don't state is written
into the docs, not copied. It covers every stage but layout and routing:

| Stage | Mirror | Rust entry point | Fixture | Compared by |
|---|---|---|---|---|
| S: evaluation, resolution, the semantic board | `evaluate.ts`, `values.ts`, `suggest.ts`, `semantic.ts` | `semantic(code)` | `cases.json` (shape: `semantic-board.md`) | `tests/conformance.rs` |
| R, M: resource limits, measurement, sizing | `text.ts`, `measure.ts` (harfbuzzjs, linebreak, `Intl.Segmenter`) | `measured(code)` | `measure.json` (shape: `measurement.md`), `allowlist.json` | `tests/measure.rs` |
| Validation | `validate.ts`, from design §8 "Validator obligations" | the compile's `report` | `verdicts.json`, `negatives.json` | `tests/verdicts.rs`, the mirror's suite |

All in `crates/core/tests/conformance/`; `PROVENANCE.md` there says who writes each file. Layout
and routing stay Rust-only (plan option A; option B, phase 7, needs its own decision).

- **Never in the release path.** The mirror is its own npm project, not a workspace, so the
  release image's `npm ci` never installs it (`npm run mirror:install` does). The comparisons run
  only under the differential (`LANG_DIFFERENTIAL=1`, set by `scripts/lang-differential.sh`): a
  plain `cargo test`, the deploy's `--locked` run included, skips them and never reads a mirror
  fixture. `tests/stages.rs`, which needs no mirror, stays in the deploy gate: `evaluated`,
  `semantic` and `measured` report exactly the compile's errors at their stage.
- **Live geometry check.** `npm run rust:fixtures` has the current Rust compile the corpus
  (`examples/boards.rs`, to a temporary file) and the mirror judge every board; it fails, and the
  differential reports `GEN-FAIL`, if the mirror rejects a board the Rust accepted.
- **Rejections are shared.** `tests/validate.rs` records every broken candidate it builds (with
  `L0187_NEGATIVES` set) into `negatives.json`; the mirror must reject each on the same check. A
  new validator obligation goes into §8, `validate.rs` and the mirror together.
- **Allowlist.** `allowlist.json` (owner-reviewed) sets aside only the marks whose line breaks
  differ by Unicode version (Rust 15.0, mirror 18.0), with the rule and both versions; an entry
  that stops differing fails.
- **Probing.** A `same` proves only what the corpus exercises. Each phase probed rules with both
  implementations and pinned every disagreement as a reviewed program in `tests/programs/`;
  do the same before trusting a new comparison.
- **A language change** goes into the Rust, the docs and the mirror in one PR: review the
  `expected.json` diff, then `npm run rust:fixtures`.

## Layout

- `crates/core` (`graffiticode-l0187`) — `L0187` implements `Dialect` from `graffiticode-l0000`
  (by Cargo path, as every Rust language does).
  - `src/vocab.rs` — the vocabulary as data: properties (with value types), members,
    containers, tag sets, legal locations, required properties, the removed geometry words,
    and the spelling rules (`font-size` → field `fontSize`, node tag `FONT_SIZE`).
  - `src/lexicon.rs` — the lexicon derived from the vocabulary, merged over L0000's (shadowing
    nothing).
  - `src/check.rs` — value checks (`check_value`): ids, tags, colours, counts, opacity, id
    lists. Every value is checked when evaluated, wherever it came from.
  - `src/eval.rs` — the handlers: a property checks its value and extends its chain; a member
    checks its description (keys ⊆ its properties, values valid, required present) and yields
    `{sticky: …}`; a container checks its items and settings (and the layout rules: `columns`
    only with GRID, which needs it; `direction` only with FLOW) and yields
    `{section: {settings, children}}`. Items that did not come from a handler (records, bindings,
    upstream data) are re-checked the same way, so forbidden fields can't slip in. Errors are
    positioned at the word, carry `code` and `category` (`src/diag.rs`), and are product
    surface: `tests/expected.json` pins every one.
  - `src/ir.rs` — the semantic board (pages → region tree of marks/sections/groups, page
    connectors), defaults filled. `src/resolve.rs` — board-wide ids, one tier of sections,
    same-page mark endpoints, `before` legality and strict-cycle detection, positioned through a
    source map of `id "…"` literals.
  - `src/lib.rs` — `Dialect`: dispatch, `PROG` (one board, at most one `save-to-figjam`, upstream
    data never merged), and `check` (early `{}`, `save-to-figjam` written after the board, hints on
    removed geometry words and missing terminators, and `unknown-word`/`unknown-tag` for any other
    undefined reference, which reach us as parser errors).
  - `src/suggest.rs` — "Did you mean …?" for an unknown word or tag: same spelling up to case and
    `-`/`_`, else a tag it begins as a whole part, else the nearest within edit distance 1 (up to
    four characters) or 2, compared folded; at most three candidates, or none.
  - `src/profile.rs` — `FIGJAM_V1`: every geometry constant, with its provenance (calibrated
    against FigJam on 2026-10-30, L0186's measurements, or L0187 policy). **Frozen** since the
    phase 7 fidelity comparison (2026-10-30): a geometry change needs a new profile tag.
    `FIGJAM_V2` (`Profile`, 2026-11-11) shares every constant and adds `CJK_ADVANCE_EMS`: it
    measures the Chinese and Japanese text V1 rejects (`measure::is_cjk`), and nothing else
    differs. A board selects it with `layout-profile FIGJAM_V2`; omitted still means V1.
  - `src/measure.rs` — text: the embedded **Inter 3.19 Medium** (`fonts/`, OFL; FigJam's widths
    are its advances rounded up), shaped with rustybuzz, wrapped greedily at UAX #14
    opportunities and between grapheme clusters inside a long word; lines re-join to the exact
    text (`Break`). Coverage policy (per profile): `.notdef` emoji are modeled at 1.25 em; `.notdef`
    CJK at 1 em under V2 and a content limit under V1 (the message names V2); other `.notdef`
    characters and right-to-left text are content limits. `content_box` is each shape kind's
    calibrated text area.
  - `src/size.rs` — every mark's box and lines: stickies keep their width (square, or wide when a
    square would grow; in a region, all wide when one is) and grow taller as FigJam's do; shapes are sized on the 24 grid to hold
    their text (FigJam truncates a resized shape's overflow); textboxes wrap at 20 em; labels are
    padded lines. Text that cannot be measured is a `content-limit` diagnostic.
  - `src/layout.rs` — regions composed bottom-up. ROW/COLUMN keep the written order on a line,
    GRID row by row (a leading textbox heads it on a row of its own, wrapped to the rows'
    width), each row as wide as its own cells
    and as tall as its tallest; across a line or grid row, children joined by a connector centre
    the connected marks on each other so it runs straight (the rest start-align); FLOW layers by `before` (strict) and
    connectors lifted to the children containing their ends (preferred; one that would close a
    cycle runs against the flow), orders layers by fixed barycentre sweeps, centres them, and
    reserves a routing channel beside the layers for back and layer-skipping edges; AUTO lays
    connected groups out as flows to the right and packs the rest in a near-square grid. Gaps:
    the gutter (48), 72 next to a region, widened for a label to the label plus a capped end's
    stub on either side (so an arrowhead never meets it), plus the repair loop's `Spacing`.
    Section title bands sit above the border inside the section's block. Whole pixels.
  - `src/route.rs` — every connector as **straight legs between side magnets and compiler-placed
    waypoints** (`lineType "straight"`), so the modeled route is the route FigJam draws. Candidates
    in a fixed order (straight, Z/L elbow, the flow's channel lane for back/long edges, arcs that
    also separate parallels, stepping out 24px at a time to clear titles, then an orthogonal Dijkstra search over the free space that steers
    around labels already placed and magnets used the other way, and slides its legs sideways when its
    path does not fit). Every connector is first routed 20px clear of section titles and borders it
    runs alongside, and out of sections that hold neither of its ends, then without that rule if
    nothing fits; `quality.section_conflicts`
    counts the fallbacks. No route ever covers a section title (`over_title`: no leg band, no label
    within its clearance), fallback or not. A route that turns keeps the leg at a capped end at
    least `end_stub` long (cap + the plugin's corner + FigJam's endpoint gap: 40px thin), so the
    head shows whole. A route with a leg shorter than the gutter between its end stubs is
    taken only when no other candidate or slide fits. After every connector is routed, each one that
    crosses another is rerouted once, in written order (candidates, then a search that charges 2000px
    a crossing), and keeps the new route only if it fits and crosses fewer; self-loops
    go around a corner, reaching out far enough for their label. The label box follows the
    plugin's rule exactly (leg `floor((legs − 1) / 2)`, its midpoint after the plugin's 16px corner
    rounding and FigJam's 8px endpoint gap). Clearance 8px around every leg band, cap and label.
  - `src/lower.rs` — the plugin's board: L0186's shape with `positioned: 1`, every geometry field,
    `lines` and `content` per mark, sections with `titleFrame` and absolute member nodes, groups
    lowered away into `page.groups`, connectors with `fromSide`/`toSide`/`waypoints` plus `route`
    and `labelBox` for the preview; each page shifted so nothing is negative.
  - `src/validate.rs` — the independent checker: obligations from the semantic board, geometry
    only from the candidate, nothing from layout or routing. Required: preservation, geometry,
    text-fit (lines re-join, re-measured widths, recomputed content boxes, sticky growth),
    peer-clearance, containment, order, routes, labels; `native-*` checks are reported
    `unverified`, never passed.
  - `src/lib.rs` `position` — the repair loop: layout, route; a connector that does not fit
    widens the gutter of the region holding both its ends by 24, up to 4 rounds and 4096
    candidates a page. A board that routes but is tangled (crossings, or routes that had to break
    the section rule) also gets those rounds, on the regions of the tangled connectors, and keeps
    its least tangled layout; then lower and validate. Only an accepted board is returned, with its
    `report` (checks, quality, repair). Exhausting the bounds is a `layout` error saying it is a
    compiler limitation. `semantic(code)` compiles to the semantic board alone, and
    `evaluated(code)` stops after evaluation, for tests and the mirror comparison.
  - `src/schema.rs` — the output's JSON Schema, emitted to `generated/schema.json`.
  - `src/bin/emit.rs` — writes the vocabulary-derived files to `generated/`, or `--check`s them.
  - `examples/` — `profile` and `boards`, for the mirror's fixtures (test path only, never
    `emit`); `dump` (`cargo run -q --example dump -- <case> [out.svg]`: one test program's
    marks, routes, label boxes and quality, and an SVG sketch); calibration helpers (`advances`,
    `wrap`, `shapes`, `probe_lines`); the method
    and results are in `docs/evidence/l0187-calibration/`.

A compile returns the positioned board (see `src/lower.rs` and `generated/schema.json`) with the
validator's report. Resource limits (2000 objects, 4000 characters a text) are `resource` errors.
- `crates/server` (`l0187-server`, binary `l0187`) — `l0000r_server::serve_with(L0187, …)`.
- `spec/` — the canonical, hand-written docs: `spec.md` (the reference; its vocabulary tables
  are compared with `vocab.rs` by `tests/vocabulary.rs` and must stay equal to the design doc's),
  `instructions.md` (for the generator; served after L0000's), `usage-guide.md` (its `## Overview`
  becomes `language-info.json`'s `authoring_guide`), `examples.md` (the RAG prompts),
  `template.gc`, `scope.json`, `language-info.json`. Every ```gc block, and the template, is
  compiled by `tests/docs.rs`; a ```gc-invalid <code> block must fail with that code.
- `packages/view` (`@graffiticode/l0187-view`) — the React preview. It **measures and lays out
  nothing**: it paints the compiled board (boxes, `lines` in `content`, routes with the plugin's
  corner rounding and FigJam's 8px endpoint gap, labels in `labelBox`), with pages selected by id.
  `build:embed` makes the `/form` bundle; `/dev.html` shows every program in
  `embed/fixtures.json` (`cargo run --example fixtures`, gitignored). Tests render every compiled
  board in `crates/core/tests/expected.json`.
- `tools/assemble-static.mjs` — Node-only: builds `./static` from `generated/`, `spec/` and the
  view's embed bundle (spec.html via spec-md, merged instructions, language-info). Never runs
  cargo.
- `generated/` — **committed** emit output (`lexicon.json`, `schema.json`). The
  freshness target for `emit --check`, and what the static assembly copies.
- `crates/core/tests/programs/*.gc` — test programs, one per file; `invalid-*` must be rejected.
  `tools/parse-cases.mjs` parses them with `@graffiticode/parser` and `generated/lexicon.json`
  into `crates/core/tests/cases.json`, and every documented program into `doc-cases.json` (there
  is no Rust parser; the API parses upstream). `--check` fails when either is stale.
- `crates/core/tests/compile.rs` — every program against the reviewed snapshot
  `tests/expected.json` (output, or every error's message/code/category/position); upstream data
  never changes a board; compiling is repeatable. `UPDATE_EXPECT=1 cargo test --test compile`
  rewrites the snapshot — review the diff. `tests/interpret.rs` — the C1 interpreter pass
  interprets every program exactly as it compiles.
- `crates/core/tests/layout.rs` — every valid program is accepted by the validator (every
  required check passes, no unverifiable check reported passed, nothing off its page); then the
  design's examples one by one, positions and routes.
- `crates/core/tests/validate.rs` — the validator rejects broken candidates: overlapping peers, a
  label on a node or off its leg's midpoint, a thick line grazing a node, a wrong magnet, a
  dropped/extra mark, a changed endpoint or text, a mark out of its section or group, reordered
  pages, a violated ROW/GRID/`before`, truncated/reordered/overwide lines, too many lines, a
  wrong content box, a sticky shorter than FigJam grows it; and exhausting the repair bounds is a
  classified layout failure.
- `crates/core/tests/vocabulary.rs` — the vocabulary must equal the spec's tables (words,
  arities, property words, allowed-property sets, container children, closed sets, required
  properties, removed geometry words), the committed lexicon must be current, and every test
  program must parse to known words. It reads `spec/spec.md`.

## Commands

```bash
npm ci                  # the parser, spec-md, the view's dependencies
cargo test              # needs no Node and no network
npm run test:view       # the view's tests (vitest)
npm run mirror:install  # the TypeScript mirror's own install (packages/core)
npm run test:mirror     # the mirror's suite
npm run rust:fixtures   # rebuild the mirror and rewrite the shared fixtures (tests/conformance/)
npm run test:differential   # scripts/lang-differential.sh l0187: fixtures from the mirror, then cargo test
npm run rust:static     # build the /form bundle and assemble ./static
npm run -w packages/view dev   # /dev.html: every fixture, compiled (cargo run --example fixtures)
npm run rust:lint       # cargo clippy --all-targets -- -D warnings
npm run emit            # regenerate generated/ after changing vocab.rs
npm run cases           # re-parse the test programs after changing them or the vocabulary
npm run emit:check && npm run cases:check   # what CI and the image build run
npm run rust:dev        # the server on :50187 with AUTH_URL=http://127.0.0.1:4100
```

Adding or changing a word: edit `vocab.rs` (and the design/spec tables, which the tests compare),
then `npm run emit && npm run cases`.

Rust conventions: `cargo fmt` (`rustfmt.toml`, 120 columns) and clippy clean; `static/` and
`target/` are gitignored; `generated/` and `tests/cases.json` are generated, not edited.

## Deploying

`deploy.json` has an `l0187` entry: Cloud Run service `l0187` (no `r` suffix: there is no
TypeScript service), runtime `l0187-run@graffiticode.iam.gserviceaccount.com` (no roles; secret
accessor on `egress-proxy-ca-bundle` only), image from `configs/Dockerfile.l0187.yaml`, snapshot
this directory and `languages/l0000`, build step `cargo test --locked`, env `AUTH_URL` only, on
the `compilers` network behind the egress proxy (allowed: `api` and `auth`). The image builds the
server and runs `emit --check` in its Rust stage, then `parse-cases --check` and
`assemble-static` in its Node stage, so stale generated files or parsed cases fail the build.
Release from the repository root: `npm run deploy -- l0187` (with `CLOUDSDK_PYTHON` pointing at
Python 3.10+; see `languages/l0000/CLAUDE.md`). The api reaches it through `BASE_URL_L0187`.
`npm test` here runs the view's tests, the mirror's suite and the differential (the gate
`upgrade-l0000-view-and-deploy` uses; it runs `mirror:install` first).

## The corpus gate

`npm run check-corpus -- <examples.json> [--quiet]` (`[{n, code}]`) parses each program with the
committed lexicon and compiles it with the Rust compiler (`examples/check_corpus.rs`); it exits 1
unless every program compiles to a board the validator accepted, and prints the `--only` list to
regenerate. The console's `generate-embeddings-from-examples` runs it on the rows it is about to
embed (graffiticode-app `packages/console/scripts/lang-gate.ts`) and writes nothing when it fails.
It needs cargo (it builds the example in release mode on first use).
