# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

> **Rust is production.** `crates/` is L0175 in Rust, which serves production (Cloud Run service `l0175r`, since 2026-10-30). `packages/core` is the TypeScript compiler, kept as a test mirror of the Rust (`docs/typescript-reference-compilers.md`); it is its own npm project, which the release image never installs. It is still where the conformance fixtures and the console's RAG helpers come from. `packages/view` is the React view and the only npm workspace. `spec/` (with `spec/targets.json`, the per-target data) is at this directory's root. Everything down to "The Rust implementation" describes the TypeScript side.

## Commands

### Development
- **Install**: `npm ci` (the root: view and tooling), then `npm run mirror:install` (`npm ci --prefix packages/core`; `packages/core` is not a workspace)
- **Start dev server**: `npm run rust:build`, then `npm run rust:dev` (the Rust server on port 50175; expects local auth at 127.0.0.1:4100)
- **Build project**: `npm run build` (the view library and its embed bundle only)

### Linting
- **Lint repo**: `npm run lint` (`eslint .`, the whole directory)
- **Fix lint errors**: `npm run lint:fix`
- **Format**: `npm run format` (Prettier across the directory)

### Package Management
- **Build and pack**: `npm run pack` (builds, then packs `packages/view`)
- **Publish**: `npm run publish` (publishes `@graffiticode/l0175-view` with public access; the mirror is not published from here)

### Testing
- **Run all tests**: `npm test` = `test:mirror` (`npm --prefix packages/core test`: `tsc`, then vitest with the mirror's own `packages/core/vitest.config.ts`), then `vitest run` at the root (the view's specs only), then `test:differential`
- **One mirror file**: `npm --prefix packages/core test -- test/compose.spec.ts`
- **By name**: `npm --prefix packages/core test -- -t "<test name substring>"`
- **View specs only**: `npx vitest run` from this directory

The mirror's specs live in `packages/core/test/` (`compose`, `task-model`, `corpus`, `doc-examples`, `embedding`, `verify-example`) and run against its built `dist/`, which its `npm test` builds first; they find `spec/` through `import.meta.url`, so any cwd works. The view's spec is `packages/view/src/components/form/copy.spec.ts`. `test:differential` regenerates the conformance fixtures from the mirror, fails if they differ, and runs `crates/core`'s tests against them; it also needs `npm ci` in `../l0000`.

### Deployment
- Production is the Rust server: release with `npm run deploy -- l0175r` from the graffiticode repository root (see "Deploying the Rust server" below). There is no TypeScript service to deploy or roll back to.
- **View logs**: `npm run gcp:logs` (reads `l0175r`)

## Architecture

L0175 is a Graffiticode dialect (child of `@graffiticode/l0000`) for composing 5th-grade ELA assessment items (Smarter Balanced · Grade 5 · Claim 1). One language is **parameterized over learning targets** via a required top-level `target` selector. Eight targets ship today, paired by skill × text type: `c1-t4` / `c1-t11` (Reasoning & Evidence, literary/RL and informational/RI), `c1-t2` / `c1-t9` (Central Ideas, literary/RL-1+RL-2 and informational/RI), `c1-t1` / `c1-t8` (Key Details, literary/RL-1 and informational/RI), `c1-t10` (Word Meanings, informational) and `c1-t13` (Text Structures & Features, informational; RI-5 for structure, RI-7 for text features). Target 13 is the first to switch on two engine features, each a flag in its profile: **section headings** (`headings [n …]` marks passage lines as headings, emitted as `kind: "heading"`) and **dual-text sets** (`stimuli` with two `stimulus` texts in place of one passage; sources and outcomes name their text with `from`; items carry `passages {id, primary, secondary}` and `from`, and are keyed on a pair id hashed from both texts). It also holds its multiple-choice and multi-select items to the guideline's option counts (`multipleChoice`, `multiSelect`) and checks a claim's `standard` (`validateClaimStandards`). Each target is a profile (dimensions, standards, task models, stem catalog); the composition engine is target-invariant. A program declares its `target`, then authors an inline superset of tagged content (a passage, candidate inference `claim`s, evidence `source`s) plus intended `outcome`s; the compiler composes each outcome into a finished item.

**Targets are single-sourced in `spec/targets.json`**, the source of record: everything the compiler enforces about a target lives there and only there. JSON holds no comments, so the reasons behind its values are in `spec/targets-notes.md` (not served); edit the two together. The mirror's `packages/core/src/targets.ts` reads the file at run time, keeps the types over it (`TargetData`, `StandardFamily`) and the lookups (`targetForSkill`, `taskModelNumber`), and refuses an unknown standard family on load. `compiler.ts` derives its runtime `TARGETS` profiles from that data, `embedding.ts` routes a prompt to a target through its `skill` × `textType` pair (`targetForSkill`), and the root `tools/build-static.mjs` serves the file as `targets.json` and renders the task-model table it splices into `instructions.md`, `stems.md` and `usage-guide.md`. To add or change a target fact, edit `spec/targets.json`; the compiler and docs follow. The SBAC source guidelines (`E.G5.C1.T<n> <name>.pdf`) live in `guidelines/`, shared by both implementations; nothing reads them at build or run time.

### Structure

- **`packages/core/`** — `@graffiticode/l0175`: the TypeScript compiler, a test mirror of the Rust. Its own npm project (own `package-lock.json` and `vitest.config.ts`), not a workspace.
  - `src/targets.ts`: reads `spec/targets.json` (`TARGETS_DATA`, `STANDARD_FAMILIES`) and holds its types and lookups.
  - `src/lexicon.ts`: merges L0000's base lexicon with L0175's builder vocabulary (attribute functions, the `claims`/`evidence`/`outcomes` collection builders, the `claim`/`source`/`outcome` element wrappers, and the kebab-case enum values)
  - `src/compiler.ts`: `Checker` + `Transformer` extending L0000's; the builder handlers reconstruct records and the overridden `PROG` runs the deterministic compose/selection that assembles each item. Builds runtime `TARGETS` profiles from `targets.ts`.
  - `src/embedding.ts`: RAG helpers (relevance gate, item-type / tag extraction) for the console generator pipeline
  - `src/verify-example.ts`: validates spec examples against target profiles

- **`spec/`** (language root) — language documentation, examples, schema, RAG training prompts, `targets.json` and `targets-notes.md`. The root `tools/build-static.mjs <out dir>` turns it into the public spec assets. It imports no compiler and writes no `lexicon.json`: the Rust server serves `/lexicon.json` from the lexicon in its binary (`cargo run -q --example lexicon` prints it).

- **`packages/view/`** — `@graffiticode/l0175-view`: React view component. Vite + TypeScript + Tailwind.
  - `src/components/form/Form.tsx`: renders composed items; `ItemView` dispatches to a per-task-model component — `EbsrItem`, `HotTextItem`, `ShortTextItem`, `MultipleChoiceItem`, `MultiSelectItem`, `WordSelectItem` — with a `ModeToggle` for Student / Review. `copy.ts`/`CopyButton.tsx` build the copyable question + answer key.
  - `embed/`: standalone HTML entry built by `vite.embed.config.ts` for the `/form` bundle in `./static`
  - Built on top of `@graffiticode/l0000-view`

### Build pipeline

`npm run build` builds the view's library (`dist/`) and its embed bundle (`dist-embed/`).
`npm run rust:static` (`tools/assemble-static.mjs`) builds the view, clears `./static`, writes the spec assets into it with `tools/build-static.mjs`, and copies `view/dist-embed/` in — this is what the Rust server serves. Neither touches the mirror.

### Language Functions

The authoring surface is the l0169 builder idiom: a program is one flat chain ending in a single `{}..`. Top-level forms thread a shared continuation; list elements (`claim`/`source`/`outcome`) are their own `{}`-terminated chains.

| Form | Arity | Role |
|------|:-----:|------|
| `passage` / `type` / `lines` | 2 | Passage heading, type (`literary`/`informational`), and numbered lines |
| `headings` | 2 | Line numbers that are section headings (targets with `headings`: T13) |
| `stimuli` / `stimulus` | 2 / 1 | A dual-text set's two texts, each `stimulus id … title … type … lines … {}` (targets with `dualText`: T13) |
| `from` | 2 | On a source, the stimulus it is in; on an outcome, the stimulus or stimuli it is written on |
| `claims` / `evidence` / `outcomes` | 2 | Collection builders (each takes a list) |
| `claim` / `source` / `outcome` | 1 | Element wrappers over an attribute chain |
| attribute fns (`id`, `status`, `dimension`, `error-type`, `text`, `rationale`, `cites`, `line`, `quote`, `supports`, `subject`, `standard`, `dok`, `focus`, …) | 2 | Merge one key into the element record |

Enum values are bare kebab-case identifiers (`ebsr`, `character`, `misreads-detail`, `directly-supports`, `rl-1`, `r-dok3`) registered in the lexicon. Validation (enum membership, required distractor rationale) runs in the Transformer as hard errors; selection compromises surface as `warnings` in the composed item.

### Data Flow

```
User Input → State Update → POST /compile → Compiler (crates/, l0175r) → Output Data → Form (view) → postMessage to parent
```

The embedded form supports iframe embedding and communicates with parent windows via postMessage.

### Environment Variables
The Rust server reads `PORT` (`rust:dev` uses 50175) and `AUTH_URL` (`rust:dev` uses `http://127.0.0.1:4100`).

### Dependencies
- `@graffiticode/l0000` (published) — base language, inherited by the mirror (`packages/core`)
- `@graffiticode/l0000-view` (published) — base view, inherited by `view`

## The Rust implementation (`crates/`)

This directory holds **two implementations of L0175**. `crates/` is L0175 in Rust, released to its own service `l0175r`, which production runs: the api routes L0175 there (`BASE_URL_L0175`, interpreter plan A2, 2026-10-30; evidence in `docs/evidence/track-a-batch-l0174-l0175-l0183/`). `packages/core` is the TypeScript compiler, kept as its test mirror; the TypeScript server that ran it is retired and deleted (its Cloud Run service `l0175` was deleted in A7, 2026-11-05), so a bad Rust release rolls back to an earlier `l0175r` release, not to TypeScript. `packages/view` and `spec/` are shared by both.

- `crates/core` (`graffiticode-l0175`) — the language:
  - `src/lib.rs` — `L0175` implements `Dialect` from `graffiticode-l0000`: the attribute words (one table, tag → field), the seven words that close an element's chain, and the `PROG` override that composes. `lexicon()` is the base lexicon merged with `src/lexicon-additions.json`.
  - `src/targets.rs` — the target profiles, read from `src/targets.json`.
  - `src/authored.rs` — a program's content (`Program`, `Stimulus`, `Claim`, `Source`, `Word`, `Meaning`, `Outcome`), read once from the records the builders made.
  - `src/compose.rs` — validation and item assembly: `compose(Program) -> (Json, Vec<Problem>)`. The counterpart of everything below `composeProgram` in `compiler.ts`.
  - `src/text.rs` — normalising, sentence splitting, the reading-level estimate, id collation and the seeded shuffle.
- `crates/server` (`l0175r-server`, binary `l0175r`) — `l0000r_server::serve(L0175, lexicon())`. Routes, auth and static serving live in `languages/l0000/crates/server`.
- `crates/core/examples/lexicon.rs` — test path only: prints the lexicon the server serves at `/lexicon.json` (`cargo run -q --example lexicon`).
- `tools/assemble-static.mjs` — builds the static assets and `/form` bundle into `./static` for the Rust server. The spec assets come from `tools/build-static.mjs`, which reads `spec/` alone (the task-model tables from `spec/targets.json`) and writes no `lexicon.json`.

**Not ported:** `embedding.ts` and `verify-example.ts`. They are the console's RAG helpers and the example-corpus gate, consumed as a JavaScript library and by the mirror's own tests; neither is part of a compile.

**The Rust side depends on `languages/l0000` by relative path** (Cargo path dependencies on its kernel and server crates). Read "The Rust implementation" in `languages/l0000/CLAUDE.md` for how evaluation, values and the `Dialect` trait work.

```bash
cargo test            # unit, conformance and dialect tests; needs no Node and no network
npm run rust:build    # rust:static, then cargo build --release -p l0175r-server
npm run rust:dev      # cargo run -p l0175r-server on :50175 with AUTH_URL=http://127.0.0.1:4100
npm run rust:lint     # cargo clippy --all-targets -- -D warnings
npm run rust:fixtures # build packages/core, then regenerate the generated files below
```

### `spec/targets.json` is the single source of truth

`crates/core/src/targets.json` is **generated** by `npm run rust:fixtures`, from the targets the mirror loads from `spec/targets.json`. Never edit it. After changing a target in `spec/targets.json`, run `rust:fixtures` and commit the result, or the two compilers disagree about what the target allows. The same run regenerates `src/lexicon-additions.json`, `tests/conformance/cases.json` and `tests/conformance/collation.json`.

### What the Rust has to get exactly right

An item's option labels, its selectable sentences and its warnings all follow from small computations, and the Rust is held to the TypeScript's output **as JSON text**, field order included. The places where that means JavaScript's notion of something, all in `text.rs` or `authored.rs`:

- **The shuffle.** `hash` (FNV-1a over UTF-16 code units) seeds mulberry32; `place_correct` in `compose.rs` puts the key at a slot that advances with the outcome index. Change either and every item's labels move.
- **Tie-breaks.** Distractors and foil sources are ranked by score, then by id in the order `localeCompare` gives. `text::collate` reproduces that for ASCII (punctuation, then digits, then letters; case only breaks ties, lowercase first) and is tested against a list Node sorted. Non-ASCII ids fall back to code-point order, which is not ICU's.
- **Lengths** are UTF-16 code units (`text::length`): they appear in warnings and weigh on plausibility.
- **Rounding.** `Math.round` and `toFixed(1)` send a half up; Rust's formatting sends it to even. `text::round` and `text::one_decimal`.
- **Sentence splitting** (`text::sentences`) is the same heuristic, quirks included: text after the last full stop is dropped, and a rejoined abbreviation comes back with a space ("a.m." → "a. m.").
- **Loose values.** `authored::text` and `authored::number` read a field the way `str()` and `Number()` do: a tag is its name, a number prints as itself, a missing value is empty.

Where an element was written travels on its record under a key no program can write (`authored::NODE`), so a problem can point at its element. It never reaches an item; a test checks every fixture case for that.

### Conformance

`crates/core/tests/conformance/generate.mjs` builds its corpus from the shipped examples (`spec/examples/*.gc`, every target with every task model), each example with something removed or changed (about 45 mutations, each applied to one example in five), the pool the TypeScript suite composes from, and hand-written cases for sentence splitting, word meanings and degenerate programs. Target 13's examples, mutations and hand-written cases (option counts, headings, the stimulus contract, `from`, evidence across texts, quotes, pair identity and the 25–40% band) come last, so that adding them left every earlier case as it was. `tests/conformance.rs` requires the same JSON text or the same error messages for all 421 cases. `L0175_EVERY_MUTATION=1 node crates/core/tests/conformance/generate.mjs` writes every mutation of every example (1247 cases, 25MB) for a one-off run; do not commit that fixture.

One deliberate difference: a chain that ends in a record literal with fields (`claim id "c1" {text: "…"}`) instead of `{}`. TypeScript does not see the literal's fields; the Rust does.

### The interpreter pass (plan C1)

`L0175::input_independent` is `!ast.reads_input()`: an item is composed from its program alone,
so a program that doesn't read its input (all of the conformance corpus) compiles to a value
model, evaluated once; one that does (`data`, a `get-var` that may name it) is a plan.
`tests/interpret.rs` requires `interpret(model(case), input)` to write exactly what
`compile(case, input)` writes for every case, in both modes and against three inputs. The api
interprets L0175 only while `INTERPRETER_L0175=on`.

### Deploying the Rust server

`deploy.json` has an `l0175r` entry (own service, `l0175r-run@graffiticode.iam.gserviceaccount.com`, image from `configs/Dockerfile.l0175r.yaml`; snapshot is this directory and `languages/l0000`; build step `cargo test --locked`). Run the deploy with `CLOUDSDK_PYTHON` pointing at Python 3.10 or later (see `languages/l0000/CLAUDE.md`). The account needs no roles. Rollback is `npm run rollback -- l0175r --release <id>` with the id of the release being undone.

Rust conventions: `cargo fmt` (`rustfmt.toml`, 120 columns) and `cargo clippy --all-targets -- -D warnings` clean; `static/` and `target/` are gitignored build outputs.
