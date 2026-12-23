# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

> **Rust is production.** `crates/` is L0014 in Rust, which serves production (Cloud Run service `l0014r`). `packages/core` is the TypeScript compiler, kept as a test mirror of the Rust (`docs/typescript-reference-compilers.md`); it is its own npm project, which the release image never installs. `packages/view` is the `/form` page and the only npm workspace. `tools/` is a small npm project of its own that holds the TransLaTeX worker's runtime dependencies. `spec/` is at this directory's root. Everything down to "The Rust implementation" describes the TypeScript side.

## What this is

L0014 is an **internal** Graffiticode dialect for authoring TransLaTeX translation rule sets. It is
a port of **L120** ("a language for writing LaTeX translators") from the retired `gc.acx.ac` host
onto the modern L0000 framework.

It exists because the rule sets `@graffiticode/translatex` ships were never hand-written JS. They
are compiled L120 output — `translatex/tools/build.js` fetched `data?id=0vgCM11vlfA` and wrote
`data.options` into `src/rules.js`. That pipeline is dead (the host does not resolve; the shipped
`data.txt` is a 404 page), so the rule sets became hand-edited artifacts and drifted. L0014 gives
them an authoring surface again.

## The output contract

`PROG` emits `{options, tests}`.

- `options` is `{data, words, types, rules, ...parser options}` — exactly what a consumer passes to
  `TransLaTeX.buildTranslator`. Every consumer rule set (`evalRules`, `normalizeRules`, …) is a
  subset of that shape.
- `tests` is each corpus case scored `1` or `-1`, with `{score, source, actual, expected}`.

`data` is always present and always empty — a vestige of the old host that every recovered rule set
carries. Emitting it is what keeps the round-trip byte-identical.

## The acceptance test is identity, not plausibility

`src/rules.test.ts` reconstructs the LaTeX-to-LaTeX rule set as L0014 source, compiles it, and
requires the result to equal `@graffiticode/translatex/src/rules.js` **exactly** — including key
order, because translatex's `match()` takes the first hit in `Object.keys` order, so the order rules
are written in IS their precedence.

That artifact is verified: the `data.txt` inside `artcompiler-translatex-0.15.0.tgz` is
byte-identical to the shipping `src/rules.js` (49 words, 1 type, 80 rules). Any weaker test —
"compiles without error" — would pass on a port that reorders rules or eats a backslash, and both
are silent mis-translations downstream.

The comparison is `JSON.stringify(compiled) === JSON.stringify(shipped)` — the whole options
object, not a field-by-field check. That distinction is not pedantic: an earlier version compared
only `words`/`types`/`rules`, went green, and was silently dropping `parsingIntegralExpr` and `RHS`,
both of which are in the shipping rule set.

`spec/latex-to-latex.gc` is the committed reconstruction and is itself under test. **Do not edit it
casually** — an edit that changes the rule set fails the suite. Regenerate it with
`node tools/gen-latex-rules.mjs`.

Its section headings (`/* Sets */`, `/* Trig */`, …) are not invented. They are lifted from a real
L120 **source** program preserved in `github.com/artcompiler/L120` (`tests/*.json`) that is an
ancestor of this rule set — 48/49 words, 69/80 rules — and mapped onto the target's own order via
`src/fixtures/latex-to-latex.sections.json`. That mapping yields ten contiguous runs in exactly the
ancestor's section order with nothing left over, which is itself evidence the shipping rule order
IS the authored order rather than an artifact of serialization. The eleven rules newer than the
ancestor inherit the heading above them.

`optionFields` in `compiler.ts` and `optionWords` in `pretty.ts` must stay in step, in the same
order — the first decides compiled key order, the second decides which options survive a round
trip. They fell out of step once already; that is how the two missing keys got in.

## Two things the modern parser does that L120's did not

Both bite silently, and both are why a recovered L120 source cannot be fed to L0014 verbatim.

- **Backslashes are escapes.** `"\times"` lexes as TAB + `"imes"`, `"\nless"` as NEWLINE + `"less"`,
  `"\right"` as CR + `"ight"`. No error — just a pattern that stops matching. Every string
  L0014 emits goes through `JSON.stringify`, so source here says `"\\times"`.
- **There is no line comment.** `/* ... */` is the only form. `|` (L120's), `--` and `#` are
  rejected outright; `//` is *not* rejected — it lexes as two division operators and parses fine
  until the text contains a `.`, then fails somewhere unrelated.

## Commands

```bash
npm ci                         # root: the view and tooling
npm run mirror:install         # packages/core, its own npm project (not a workspace)
npm run worker:install         # tools/, the TransLaTeX worker's own npm project
npm test                       # test:mirror (incl. the round-trip identity check), packages/view,
                               # tools/worker-deps.test.mjs, then test:differential
npm run build                  # the view library and its embed bundle only
npm run lint

# single file / single test
npm --prefix packages/core test -- src/rules.test.ts -t "round trip"

# these import ../dist, so run `npm --prefix packages/core run build` first (from packages/core)
node tools/gen-latex-rules.mjs                 # regenerate ../../spec/latex-to-latex.gc
node tools/emit-translatex-rules.mjs --check   # verify ../translatex/src/rules.js matches the .gc
node tools/emit-translatex-rules.mjs           # write it (translatex is a sibling checkout)
```

The mirror's tests find the language root's `spec/` through `import.meta.url` (`../../../spec/`
from `src/`). `test:differential` regenerates the conformance fixtures from the mirror, fails if
they differ, and runs `crates/core`'s tests against them; it also needs `npm ci` in `../l0000`.

`tools/worker-deps.test.mjs` fails if `tools/package-lock.json` and
`packages/core/package-lock.json` lock different `@graffiticode/translatex` or
`@graffiticode/parselatex` versions: the fixtures are recorded with the mirror's TransLaTeX and
production runs the worker's, so the two must not drift. Bump them together.

`docs.test.ts` compiles every fenced program in the root's `spec/*.md` and checks that every word in
`spec.md`'s tables exists in the lexicon. Editing the docs is editing tested code: a wrong example
there is copied verbatim into LLM-generated programs.

## Architecture

- **`packages/core`** (`@graffiticode/l0014`) — the TypeScript compiler, a test mirror of the Rust; its own npm project (own `package-lock.json`), not a workspace. Extends `@graffiticode/l0000`.
  - `lexicon.ts` — the vocabulary. Transcribed from L120's `src/lexicon.js`; its whole surface is
    thirteen words. `equiv` and `apply` are **not** redeclared: L0000 already defines them and its
    `equiv` subsumes L120's.
  - `compiler.ts` — Checker + Transformer. One deliberate departure from L120: there,
    `words`/`rules`/`types` mutated shared `options` and `PROG` took the last expression as the
    tests ("Tests must be last"). Here each statement is a pure single-key contribution that PROG
    merges, then runs the corpus. Same output, no ordering rule.
  - `pretty.ts` — `toSource`, the DATA → source direction. This is what makes an existing rule set
    recoverable at all.
- **`spec/`** (language root) — the spec, instructions, usage guide, examples and
  `latex-to-latex.gc`. `tools/build-static.mjs <out dir>` turns it into the public spec assets;
  it imports no compiler and writes no `lexicon.json`: the Rust server serves `/lexicon.json` from
  the lexicon in its binary (`cargo run -q --example lexicon` prints it).
- **`packages/view`** (`@graffiticode/l0014-view`) — the `/form` page: the corpus results for an
  item. Scaffolded from L0010's view. It mounts the shared `View` from `@graffiticode/l0000-view`
  (^0.1.4, from npm; the local `../l0000` checkout is older), which fetches the compiled data and
  calls `Form({ state: { data, errors } })` with `data` = `{options, tests}`. The Form is
  read-only and never calls `apply`. `npm run rust:static` copies `dist-embed/` into `./static`,
  where the Rust server's `GET /form` serves it.
  - `results.ts` classifies each case. An empty `expected` is **captured**, not failed: the
    compiler scores it `-1`, but it asserts nothing, and a capture-style corpus would otherwise
    show entirely red. `captured` is checked before `pass`, so an empty expected with an empty
    actual is captured, not passed.
  - Translations render as text, never typeset. The defects an author is looking for are a
    dropped backslash or a changed space, and typeset math hides both.
  - To see it without the platform: `npm run rust:build`, `npm run rust:dev`, and open
    `/form?data=<urlencoded {options, tests}>`. With no `id`, the View seeds itself from `data`.

## Deployment

The service is Cloud Run `l0014r` in GCP project `graffiticode`, us-central1, released with
`npm run deploy -- l0014r` from the graffiticode repository root (see "Deploying the Rust server"
below). `npm run gcp:logs` reads its logs. The api reaches it through `BASE_URL_L0014` in root
`deploy.json`. There is no TypeScript service any more: the server that ran the mirror is retired
and deleted.

## Not ported, deliberately

The `RHS`/`NoParens`/`EndRoot` context-alternate SYNTAX. These are L120's context alternates, and
the source of the three hard-coded context names in translatex's `core.js:1001-1003`. **No
shipping rule set uses them** (checked across translatex's own set and all four of L0179's). The
machinery in translatex also carries a context-accumulation bug at `core.js:991`. Port them when a
rule set needs them, not on spec.

What does and doesn't work today:

- **Nested sub-rules work.** `{ "%1+%2": { "x": "X" } }` scopes those rules to that expansion's
  arguments. Two shipping rules use this form (`\type{matrix}`, `\lim_? ?`), and the identity test
  covers them.
- **Context alternates work if written as raw records**, because nested records pass through to
  translatex unchanged: `{ "%1+%2": [ { options: { RHS: true }, value: {...} }, {...} ] }`. The
  first alternate whose flag is set wins, and the untagged one is the fallback.
- **`rhs {...}` inside a rule is a silent failure.** The word compiles to L0014's internal
  `{__l0014, value}` wrapper, translatex fails to parse it as a pattern, and every corpus case
  comes back `""`, including unrelated ones. No compile error is reported. `deprecatedWords` is
  empty, so nothing catches it. At the top level, `rhs false` is fine: it just sets the option.
- Only `RHS` ever changes during a translation: translatex sets it for the right operand of
  binary and multiplicative nodes. `NoParens` and `EndRoot` are fixed by the caller's options.

## Related

- `~/work/graffiticode/translatex` — the consumer. `src/rules.js` is what this language produces.
- `~/work/graffiticode/parselatex` — under translatex.
- `github.com/artcompiler/L120` — the original (private; branches `master`, `build`, `contexts`,
  `testing`). `tests/*.json` there carry real L120 **source** programs, including an ancestor of
  the shipping rule set and a ~50-case LaTeX corpus.

## The Rust implementation (`crates/`)

This directory holds **two implementations of L0014**. `crates/` is L0014 in Rust, which production runs (Cloud Run service `l0014r`). `packages/core` is the TypeScript compiler, kept as its test mirror; the TypeScript server that ran it is retired and deleted. `packages/view` and `spec/` are shared by both.

**TransLaTeX itself is not ported.** `@graffiticode/translatex` and `@graffiticode/parselatex` are a JavaScript rule engine and LaTeX parser (about 5,900 lines) with their own repositories and other consumers. The Rust side reaches them through a trait, and the shipped implementation is a Node worker. So the Rust server's image carries Node, and a program with a `tests` corpus or a `translate` starts one short-lived Node process. Assembling a rule set, which is the product, needs no translator at all.

- `crates/core` (`graffiticode-l0014`) — the whole language, in `src/lib.rs`: `L0014` implements `Dialect` from `graffiticode-l0000`. Statements each contribute one key; the `PROG` override walks every statement (not just the last), merges them, and scores the corpus through the `Translator` trait. `lexicon()` is the base lexicon merged with `src/lexicon-additions.json`.
- `crates/worker` (`l0014-worker`) — `NodeTranslator`, the `Translator` that runs `tools/translatex-worker.mjs` as a child process, JSON over stdin and stdout. Env: `NODE_BIN` (default `node`), `TRANSLATEX_WORKER` (default `tools/translatex-worker.mjs`, relative to the working directory).
- `crates/server` (`l0014r-server`, binary `l0014r`) — `l0000r_server::serve(L0014::new(NodeTranslator::from_env()), lexicon())`.
- `tools/translatex-worker.mjs` — the Node side: `{ rules, sources }` in, `[{ value, errors }]` out. `--self-test` checks the library loads and translates; the image build runs it. Its dependencies are `tools/package.json` (`@graffiticode/l0014-translatex-worker`, private, depending on `@graffiticode/translatex`) and `tools/package-lock.json`; install them with `npm run worker:install` (`npm ci --prefix tools`).
- `crates/core/examples/lexicon.rs` — test path only: prints the lexicon the server serves at `/lexicon.json` (`cargo run -q --example lexicon`).
- `tools/assemble-static.mjs` — builds the static assets (`tools/build-static.mjs`, from `spec/` alone, no `lexicon.json`) and `/form` bundle into `./static` for the Rust server.

`pretty.ts` (`toSource`, the DATA → source direction) and the `tools/*.mjs` generators are **not ported**: they are authoring tools, not part of a compile, and stay TypeScript.

**The Rust side depends on `languages/l0000` by relative path** (Cargo path dependencies on its kernel and server crates). Read "The Rust implementation" in `languages/l0000/CLAUDE.md` for how evaluation, values and the `Dialect` trait work.

```bash
cargo test            # everything; the real-translator tests skip, loudly, without Node or tools/node_modules
cargo test -p graffiticode-l0014      # the language, byte for byte against TypeScript: no Node
cargo test -p l0014-worker            # the same cases with the real TransLaTeX behind them (npm run worker:install first)
npm run rust:build    # rust:static, then cargo build --release -p l0014r-server
npm run rust:dev      # cargo run -p l0014r-server on :50014 with AUTH_URL=http://127.0.0.1:4100
npm run rust:lint     # cargo clippy --all-targets -- -D warnings
npm run rust:fixtures # build packages/core, then regenerate tests/conformance/cases.json and src/lexicon-additions.json
```

### What the Rust has to get exactly right

The output contract and the identity test described above apply unchanged, and the Rust is held to the same standard: `crates/core/tests/conformance.rs` compares the compiled JSON **text** with what TypeScript produced, not parsed values, because key order is rule precedence. Its last case is `spec/latex-to-latex.gc`, which must compile to the shipping rule set (49 words, 1 type, 80 rules).

- **Key order.** Records keep the order written (`IndexMap`), and `plain()` re-keys them by name the way `toPlainObject` does: a later key of the same name stands in the earlier one's place, and keys that are array indices come first in numeric order, because that is where a JavaScript object puts them.
- **Option order.** `OPTIONS` in `lib.rs` is the Rust copy of `optionFields`, in the same order. It must stay in step with `compiler.ts` and `pretty.ts`.
- **`trim`** is applied to a test's expected text and never to the actual, as in TypeScript.

### Tests

- `crates/core/tests/conformance.rs` — 27 programs against the TypeScript compiler, byte for byte, with a translator that answers from the translations TypeScript recorded. This isolates the language from the JavaScript library and needs no Node.
- `crates/worker/tests/node.rs` — the same cases with the real worker and the real library (`tools/node_modules/@graffiticode/translatex`; it skips loudly if that is absent), again byte for byte, plus error handling: a source that does not parse is an answer with errors (message only, no stack trace or file paths), and a translator that cannot start is a compile error naming the cause, never a silently wrong score.

One deliberate difference: a `translate` error is reported as its first line. TypeScript reports the library's whole stack trace, file paths included.

### Deploying the Rust server

`deploy.json` has an `l0014r` entry (own service, `l0014r-run@graffiticode.iam.gserviceaccount.com`, image from `configs/Dockerfile.l0014r.yaml`; snapshot is this directory and `languages/l0000`; build step `cargo test --locked`, where the real-translator tests skip). The runtime image is `node:22-bookworm-slim` with the worker's production dependencies (its stage runs `npm ci --omit=dev` over `tools/package*.json`, never the mirror), the worker script and the Rust binary; the build runs the worker's self-test. Run the deploy with `CLOUDSDK_PYTHON` pointing at Python 3.10 or later (see `languages/l0000/CLAUDE.md`). The account needs no roles.

Rust conventions: `cargo fmt` (`rustfmt.toml`, 120 columns) and `cargo clippy --all-targets -- -D warnings` clean; `static/` and `target/` are gitignored build outputs; `src/lexicon-additions.json` and `tests/conformance/cases.json` are generated, not edited.
