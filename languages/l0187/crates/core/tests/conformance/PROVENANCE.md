# Provenance of L0187's conformance fixtures

L0187 is Rust in production. Its TypeScript mirror (`packages/core`, `@graffiticode/l0187`, never
released) is an independent implementation kept as a test (`docs/typescript-reference-compilers.md`,
`docs/l0187-typescript-mirror-plan.md`). The files here are shared by the two. Unlike the
L0000-derived languages', these fixtures are not a frozen record of a retired TypeScript service:
the mirror is live, and `npm run rust:fixtures` (`generate.mjs`) regenerates every generated file
from the current mirror and the current Rust.

`scripts/lang-differential.sh l0187` (L0187's `npm test`, and the `languages` CI workflow)
regenerates them, fails if any differs from the committed copy, and runs `crates/core`'s tests
with `LANG_DIFFERENTIAL=1`, which turns the comparisons on. A plain `cargo test`, the deploy's
`--locked` run included, skips the comparisons and reads none of these files, so a stale fixture
can never block a release. A difference in a generated file is a language change: review it,
then commit the regenerated file.

| File | Written by | From | Compared by |
|---|---|---|---|
| `profile.json` | `cargo run --example profile` | the Rust's `FIGJAM_V1`/`V2` constants (`src/profile.rs`) | read by the mirror; kept current only by the differential |
| `cases.json` | the mirror's `semantic(ast)` | every program in `tests/cases.json`, then `tests/doc-cases.json` | `tests/conformance.rs`, against `semantic(code)` |
| `measure.json` | the mirror's `measured(ast)` | the same programs | `tests/measure.rs`, against `measured(code)`, numbers to 1e-9 |
| `verdicts.json` | the mirror's `validate(declared, candidate)` | every board the current Rust compiles (`cargo run --example boards`, written to a temporary file) | `tests/verdicts.rs`, against the compile's `report`, check by check |
| `negatives.json` | the Rust's own `tests/validate.rs`, run with `L0187_NEGATIVES` set | each broken candidate a rejection test builds | the mirror's suite: each is rejected on its `check` |

Written by hand and reviewed:

| File | What | Decided |
|---|---|---|
| `semantic-board.md` | the semantic board's JSON shape: fields, types, omissions; no rules | phase 3 (#671) |
| `measurement.md` | the measurement's JSON shape | phase 4 (#672) |
| `allowlist.json` | the marks whose line breaks differ only by Unicode version (Rust `unicode-linebreak` 0.1.5, Unicode 15.0; mirror `linebreak` 2.2.0, Unicode 18.0), with the rule; an entry that stops differing fails | by the owner, 2026-12-23 (#672) |

The rules the mirror implements are the language's, in `spec/spec.md` and
`docs/l0187-language-design.md` (§5 and §6 for sizing, §8 "Validator obligations" for validation);
where the mirror found a rule they did not state, the rule was written into them, not copied from
the Rust (owner decisions, 2026-12-23).

State at `296f34eb` (2026-12-24): 186 programs in `cases.json` and `measure.json`, 67 boards in
`verdicts.json`, 33 rejections in `negatives.json`, 7 allowlisted marks in 2 programs; fixtures
`same`, Rust `pass`.
