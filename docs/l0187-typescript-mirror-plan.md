# L0187 TypeScript mirror: plan

Status: phases 1–6 implemented (#654, #669, #671, #672, #673, and the phase 6 docs PR); phase 7
(option B, layout and routing) is optional and needs its own decision. What the phases found, all
settled by the owner:

- **The corpus left rules unexercised.** Probing with both implementations disagreed on 23 of 42
  evaluation probes (phase 2). Every probe, there and in phases 3–5, became a reviewed program in
  `tests/programs/`, and the mirror follows it. Probe before trusting a `same`.
- **Some rules were not documented.** Shape size selection and the grid header's width (phase 4),
  and every validator obligation (phase 5), are now written into the design doc and spec. The
  mirror re-derived them from that text, not from the Rust, the FigJam plugin or `CLAUDE.md`
  (owner decisions, 2026-12-23).
- **Unicode versions differ.** 7 marks in 2 programs break lines differently under Unicode 15.0
  (Rust) and 18.0 (mirror). They are allowlisted with both versions and the rule.
- **The Rust validator had gaps.** It accepted broken boards the mirror rejected: the board title
  and settings, the page size, the stated line height, label lines and title band width, then
  missing or non-numeric values. These were fixed in #675, and each has a shared rejection case.
- **Shape contracts, not rules, are shared.** These are `semantic-board.md` and `measurement.md`.
  `PROVENANCE.md` in `crates/core/tests/conformance/` lists every fixture and who writes it.

Implements the last item of #647 under the reference-mirror policy
(`docs/typescript-reference-compilers.md`, #646). Nothing here changes a deployment: the mirror is
a test dependency only, as every language's is.

## Why L0187 is different

Every other language's mirror came first: its TypeScript compiler generated the fixtures, and Rust
was ported to them. L0187 is the first language written in Rust alone. Its reviewed expectations,
`crates/core/tests/expected.json` (77 programs, ~1 MB of positioned boards and positioned errors),
were produced by the Rust (`UPDATE_EXPECT=1`) and reviewed. The vocabulary's source of truth is
`crates/core/src/vocab.rs`, checked against the tables in `spec/spec.md` and
`docs/l0187-language-design.md`.

It is also the largest compiler: 6,800 lines of Rust, of which about two thirds are geometry.

| Stage | Rust | Specified by |
|---|---|---|
| Vocabulary, lexicon, value checks, evaluation, diagnostics | `vocab`, `lexicon`, `check`, `eval`, `diag`, `lib` (~1,700 lines) | design §2–4, §11; `spec/spec.md` tables; `expected.json` errors |
| Semantic board: ids, membership, endpoints, `before`, cycles | `ir`, `resolve` (~700) | design §4–5, §8 items 1–3 |
| Measurement: Inter 3.19 Medium advances, UAX #14 wrapping, grapheme splitting, content boxes, sizing | `profile`, `measure`, `size` (~1,200) | design §6, §9; `FIGJAM_V1`/`V2` constants and their calibration (`docs/evidence/l0187-calibration/`) |
| Layout, routing, the repair loop | `layout`, `route`, `lib::position` (~2,400) | **only the obligations** (design §5, §8); the algorithms exist only in the Rust |
| Lowering and the independent validator | `lower`, `validate`, `schema` (~1,250) | design §8 checks; `generated/schema.json` |

The last row but one is the crux. The design says what an accepted board must satisfy (clearance,
containment, order, routes, labels, text fit) and prefers some boards over others, but which of the
many valid boards is returned is a deterministic heuristic defined by the Rust code alone. An
independent TypeScript implementation written from the specification would produce a different,
equally valid board. To produce the same coordinates it would have to transcribe the Rust, which
the policy forbids ("must not mechanically translate one evaluator into the other").

## Decision needed: what the mirror compares for geometry

**Option A (recommended): mirror everything except the layout and routing heuristics, and check
the Rust's geometry with an independent TypeScript validator.**
- The TypeScript compiler covers the front end, the semantic board and measurement exactly, and
  compares them with the Rust exactly.
- In place of layout and routing it has a validator written from design §8. It checks every
  positioned board the Rust returns against the semantic board and the TypeScript's own
  measurements. Agreement on geometry means both validators accept, with no failed required check.
- This is a real differential: a layout bug the Rust validator misses (because it shares an
  assumption with the layout) is caught by a checker that shares no code with it.
- The TypeScript `compile` returns the semantic board and the measured marks, not a positioned
  board. Preview and production keep using the Rust.

**Option B: also reimplement layout and routing, after first specifying them.**
- Write `docs/l0187-geometry-spec.md`: the layout and routing algorithms (candidate orders,
  tie-breaks, gutters, the repair loop's bounds) precisely enough that two implementations agree to
  the pixel. Review it as a language change, then implement both from it.
- The TypeScript returns full positioned boards and compares exactly with `expected.json`.
- Costs: the spec is most of the work (route.rs alone is 1,300 lines), and writing it largely means
  reading the Rust, so independence is weaker exactly where the heuristics are most intricate. Any
  later layout tuning must change the spec and both implementations together.
- It can follow Option A later: Option A's phases are a prefix of Option B's.

**Option C: a front-end-only mirror** (phases 1–2 below). Cheapest, but it leaves measurement and
geometry, where L0187's risk is, without a second implementation.

The rest of this plan is Option A, with Option B as an optional last phase.

## Fixtures and the differential test

`scripts/lang-differential.sh` regenerates a language's fixtures with `npm run rust:fixtures`,
fails if they differ from the committed ones, and runs `crates/core`'s tests against them. L0187
fits that shape with new fixtures that the TypeScript writes and the Rust is tested against. The
reviewed `expected.json` is not regenerated by the TypeScript.

### Diagnostics are compared at the stage that emits them

The Rust compile is staged, and each stage stops the compile with its own category of error:

| Stage | Rust | Category | Invalid programs in `tests/programs/` |
|---|---|---|---|
| S: evaluation and resolution, to the semantic board | `semantic(code)` stops here | `source` | 44 |
| R: resource limits on the semantic board | `lib::resource_limits` | `resource` | `invalid-text-too-long` |
| M: sizing (measurement, coverage) | `size::size` | `content-limit` | `invalid-missing-glyph`, `invalid-rtl-text` |
| L: layout, routing, repair, validation | `position` | `layout` | none; Rust only (Option A) |

**Both Rust stages share the source-diagnostic hook.** Some `source` errors are not raised by
evaluation but added after parsing by the production dialect's `Dialect::check`
(`explain_removed_words`, `explain_missing_terminator`, `early_close`: `removed-geometry`,
`removed-word`, `unterminated-description`, the early-`{}` hint). `SemanticStage` today inherits the
default no-op `check`, so `semantic(code)` would miss them. Phase 2 makes `SemanticStage::check`
(and the new stage below) call the same function `L0187::check` calls, so every stage reports the
production source diagnostics, and adds a Rust test that `semantic(code)`'s errors equal
`expected.json`'s for every program that stops in stage S.

A new Rust test entry point, `measured(code)`, compiles through stage M and returns the semantic
board with every mark's sizes and lines, or the first failing stage's errors. It is the Rust half of
the stage-R and stage-M comparisons, as `semantic(code)` is for stage S. Each case in the fixtures
records the stage that ended it, so a program that fails at a later stage in one implementation
than the other is a difference, not a silent pass.

### Fixtures

| Fixture (`crates/core/tests/conformance/`) | Written by the TypeScript | Rust test |
|---|---|---|
| `cases.json` | every program in `tests/programs/` and every documented program (`doc-cases.json`): its stage-S errors (message, code, category, position) or its **semantic board** | new `conformance.rs`: `semantic(code)` gives the same; a stage-S error also equals `expected.json`'s |
| `measure.json` | every program that passes stage S, and a text sweep (scripts, emoji, CJK under V2, long words, explicit breaks): its stage-R or stage-M errors, or every mark's lines with their breaks, widths, box and content box | new `measure.rs`: `measured(code)` gives the same; a stage-R/M error also equals `expected.json`'s |
| `verdicts.json` | the TypeScript validator's report on the board **the current Rust compiles** for every program and documented program that passes stage M | new `verdicts.rs`: the Rust validator's report on the same fresh boards agrees, required check by required check |

**Live geometry check.** `verdicts.json` is not about the committed snapshot. `generate.mjs` first
has the current Rust compile the whole shared corpus (`cargo run --example boards`, which writes
the positioned boards to a scratch file, not to the repository), then runs the TypeScript validator
on each one. If the TypeScript validator rejects any board the Rust accepted, the generator exits
non-zero naming the program and the failed checks: the differential reports `GEN-FAIL`, locally and
in CI. A new program, a spec example or a routing change therefore meets the independent validator
the first time it is compiled. `verdicts.json` records the per-check results, so a check that
changes from passed to unverified (or the reverse) shows up as a fixture difference.

**Regression check on the snapshot,** separately: the TypeScript suite runs its validator on every
board in the committed `expected.json` and requires acceptance. That keeps the reviewed boards
under the independent checker even when the live corpus changes.

`npm run rust:fixtures` = install and build the mirror, build the Rust example, then `generate.mjs`
writes the three files. With it, L0187 joins the differential test automatically.

### The TypeScript suite runs in CI

The `languages` workflow runs `scripts/lang-differential.sh`, which runs fixture generation and
`cargo test`, but **no language's TypeScript suite** (vitest). This is true for every mirror today,
not only L0187's. The independent negative tests (phase 5) and the snapshot regression check live
in that suite, so without a CI step they could fail locally while CI passes.

Phase 1 therefore adds a `test:mirror` script to the language (`npm --prefix packages/core test`)
and a step to the workflow's matrix job that runs `npm run test:mirror` wherever the language
defines it, before the differential. L0187 enters the matrix with that step in place. Adding
`test:mirror` to the other 17 languages is a one-line change each and is proposed as its own PR,
because it may surface existing failures in their suites.

### The mirror stays out of the release install

The reference-mirror policy makes a mirror a test dependency only. L0187's release image
(`configs/Dockerfile.l0187.yaml`) builds its static assets with `npm ci` over the language's npm
workspaces. If the mirror were one of them, the release install would resolve and install its
dependencies (the l0000 kernel, HarfBuzz WASM, the line breaker).

So from phase 1 the mirror is **its own npm project**: `packages/core` with its own `package.json`
and `package-lock.json`, **not** listed in the language's `workspaces`. It is installed only by the
test paths: `rust:fixtures`, `test:mirror` and the CI job run `npm ci --prefix packages/core`. The
Dockerfile and the root lockfile do not change at any phase, and phase 1's PR shows that by leaving
both untouched. `scripts/lang-differential.sh` learns the layout: its stale-install check also
covers `packages/core` when it has its own lockfile, and the workflow installs it there.

(L0184's restored mirror, #649, and the other languages' mirrors are npm workspaces, so their
release images do install mirror dependencies today. Moving them to the same layout is a separate
follow-up; this plan does not depend on it.)

## Independence rules for this mirror

- Write from `docs/l0187-language-design.md`, `spec/spec.md`, the `FIGJAM_V1`/`V2` constants and
  their calibration evidence, and `expected.json`. Do not port Rust modules; the implementer
  (human or agent) works from those documents. A reviewer checks for line-by-line correspondence.
- **Shared declaratively:** the profile's constants (one JSON file printed from `profile.rs` by a
  test-path example into `crates/core/tests/conformance/profile.json`, outside `generated/` and the
  release's `emit --check`), the font file, the test
  programs and `cases.json`/`doc-cases.json` ASTs, `generated/schema.json`.
- **Not shared:** vocabulary tables (TypeScript gets its own `vocab.ts`, checked against
  `spec/spec.md` like `tests/vocabulary.rs`), and all evaluation, measurement and validation code.
- **Different libraries for text:** shaping with HarfBuzz itself (`harfbuzzjs`, WASM) against
  Rust's `rustybuzz` port; UAX #14 with the `linebreak` package against `unicode-linebreak`;
  graphemes with `Intl.Segmenter` against `unicode-segmentation`. Pin each version. Where Unicode
  versions differ, the case goes in the allowlist with the versions and the spec rationale (policy:
  "narrow case/path allowlist"), not a normalization.

## Phases

Each phase is one PR, with the TypeScript's suite (run in CI by `test:mirror`), the fixture it adds,
the Rust test that reads it, and `scripts/lang-differential.sh l0187` passing. The release image is
unchanged throughout.

1. **Package, vocabulary, and the test-only install.** `packages/core` (`@graffiticode/l0187`) as
   its own npm project on `@graffiticode/l0000` 0.8.0 and the parser 1.11.2; `vocab.ts` and the
   lexicon, checked against `spec/spec.md`'s tables and against `generated/lexicon.json` (equal).
   `generate.mjs`, `rust:fixtures`, `test:mirror`, `test:differential`. The workflow's
   `test:mirror` step and the script's separate-install support. Fixtures: none yet.
   **The profile constants the mirror shares** are written by a test-path tool, not by `emit`: the
   release image runs `emit --check`, and a mirror fixture must never be able to fail a release.
   A Rust example (`cargo run --example profile`) prints `FIGJAM_V1`/`V2` as JSON, and
   `rust:fixtures` writes it to `crates/core/tests/conformance/profile.json` with the other mirror
   fixtures, so the differential test is what checks it is current. `generated/` and `emit` are
   unchanged.
2. **Stage S, evaluation.** `SemanticStage` gets the production `check` hook (above). Value checks, property chains, members, containers, layout rules,
   removed-word hints, PROG's shape rules. Fixture: `cases.json` with errors for the invalid
   programs that stop in evaluation.
3. **Stage S, the semantic board.** Ids, membership, endpoints, `before` legality, strict cycles,
   defaults. Fixture: `cases.json` complete: every `source` error (all 44) and every semantic
   board. Rust: `conformance.rs` against `semantic(code)`.
4. **Stages R and M: resource limits, measurement and sizing.** The 2000-object and
   4000-character limits; advances from the embedded Inter (HarfBuzz), wrapping, grapheme
   splitting, the `.notdef` and coverage policy per profile, content boxes per shape kind, sticky
   growth, shapes on the 24 grid, textboxes at 20 em, labels. Rust: the `measured(code)` entry point
   and `measure.rs`. Fixture: `measure.json`, including `invalid-text-too-long` (`resource`),
   `invalid-missing-glyph` and `invalid-rtl-text` (`content-limit`). This is the phase most likely to
   find real differences (font shaping, line-break data).
5. **The validator, live.** From design §8 and the report contract: preservation, geometry, text fit
   (using phase 4), peer clearance, containment, order, routes, labels, `native-*` reported
   unverified. Rust: `examples/boards.rs` and `verdicts.rs`. Fixture: `verdicts.json` over the
   current Rust's boards for the whole corpus. The TypeScript suite also checks every committed
   `expected.json` board, and the validator-negative cases of `tests/validate.rs`, rewritten as
   candidate boards in a shared fixture, so each rejection is shown to be caught independently.
6. **Docs.** `languages/l0187/CLAUDE.md` (no longer "Rust only": Rust is production, the
   TypeScript is the mirror), PROVENANCE.md for the new fixtures, the policy doc's L0187 line.
7. **Optional, Option B: layout and routing.** Only after a separate decision: write and review
   `docs/l0187-geometry-spec.md`, then implement it in TypeScript and compare positioned boards
   exactly with `expected.json`.

## Effort and order

Rough sizes, TypeScript plus tests: phases 1–3 about 2,000 lines, phase 4 about 1,200, phase 5
about 900. Phases 1–3 can go in quickly and in order. Phase 4 is the riskiest and will need an
allowlist decision or two. Phase 5 can proceed in parallel with phase 4 once phase 3 lands,
because it needs measurement only for the text-fit check.

## Risks

- **Correlated mistakes.** An agent asked to write the TypeScript may reach for the Rust. Mitigate
  with the rules above, by reviewing each phase for transcription, and by phase 5's negative cases.
- **Unicode and shaping differences** between library stacks are expected; each one is a case in
  the allowlist with versions and rationale, never a field normalized away.
- **Maintenance.** L0187 is under active development (profiles, routing). With Option A, routing
  changes need no TypeScript change unless they break an obligation; vocabulary, evaluation and
  measurement changes go into both, as in every other language.
- **CI time.** The generator compiles 77 programs plus 15 documented ones twice (once by the
  TypeScript to stage M, once by the Rust in full for the live check); measurement and validation
  are cheap, and the Rust build is cached. Expect well under the policy's five-minute budget.

## Acceptance

- `scripts/lang-differential.sh l0187`: fixtures `same`, Rust `pass`, in `npm test` and CI.
- Every `expected.json` error reproduced by the TypeScript at the stage that emits it (S, R or M);
  every semantic board and measurement equal.
- Every board the current Rust compiles for the shared corpus accepted by both validators, with the
  same required-check results; every committed `expected.json` board accepted by the TypeScript.
- The TypeScript suite runs in CI (`test:mirror`), and the release image's install is unchanged.
- A deliberately seeded defect in each implementation is caught (policy acceptance target): for
  example a wrong content box in the Rust's `size.rs`, and a skipped containment check in the
  TypeScript validator.
