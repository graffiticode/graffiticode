# Provenance of L0189's conformance fixtures

L0189 is Rust in production. Its TypeScript mirror (`packages/core`, `@graffiticode/l0189`, never
released) is an independent implementation kept as a test (`docs/typescript-reference-compilers.md`),
written from `docs/l0189-language-design.md` and `spec/spec.md`, never from the Rust. It covers
evaluation, the whole-program checks, the resolved view, and the input and changes (§10–§11);
layout, including how pins place boxes, is Rust-only.

`scripts/lang-differential.sh l0189` (L0189's `npm test`, and the `languages` CI workflow)
regenerates these files with `npm run rust:fixtures` (`generate.mjs`), fails if any differs from
the committed copy, and runs `crates/core`'s tests with `LANG_DIFFERENTIAL=1`, which turns the
comparison on. A plain `cargo test`, the deploy's `--locked` run included, skips it and reads none
of these files. A difference in a generated file is a language change: review it, then commit the
regenerated file.

| File | Written by | From | Compared by |
|---|---|---|---|
| `cases.json` | the mirror's `resolved(ast)` | every program in `tests/cases.json`, then `tests/doc-cases.json` | `tests/conformance.rs`, against the Rust's `resolved(code)`: errors by code and position (sorted), or the view field for field |
| `inputs.json` | the mirror's `resolved(ast, input)` | every case in `tests/inputs.json`: a program with an input (design §10–§11); a `baseline` program's source graph, from the mirror's own view, becomes the input's baseline, and each line records the exact input | `tests/conformance.rs`, against the Rust's `resolved_with(code, input)` on that input: errors by code and position, or the view (effective settings, pins, `changes`) field for field |
| `negatives.json` | the Rust (`cargo run --example negatives`) | every program the Rust rejects | the mirror's suite (`src/negatives.test.ts`): each rejected with the same codes and positions |

Error messages are compared by neither; `tests/expected.json` (the Rust snapshot) pins them.

## Probing

R0 probes, 2026-12-29: `probe-*` and the later `invalid-*` programs in `tests/programs/` exercise
rules the first corpus did not (time forms, record literals, bindings, the size limits, repeated
and unterminated descriptions, non-list children and non-record settings, value edge cases,
duplicate ids across kinds, `expand` naming a function, owners three levels deep). One
disagreement was found and fixed: a fractional part needs seconds (`10:00.5` is not a time); the
contract was ambiguous and now says so.
