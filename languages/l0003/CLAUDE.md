# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

> **Rust is production.** `crates/` is L0003 in Rust, which serves production (Cloud Run service `l0003r`). `packages/core` is the TypeScript compiler, kept as a test mirror of the Rust (`docs/typescript-reference-compilers.md`); it is its own npm project, which the release image never installs. `packages/view` is the React view.

## Commands

### Development
- **Install**: `npm ci` (the root: view and tooling), then `npm run mirror:install` (`npm ci --prefix packages/core`; `packages/core` is not a workspace)
- **Start dev server**: `npm run rust:build`, then `npm run rust:dev` (the Rust server on port 50003; expects local auth at 127.0.0.1:4100)
- **Build project**: `npm run build` (the view library and its embed bundle only)

### Linting
- **Lint repo**: `npm run lint` (ESLint over the whole monorepo)
- **Lint the view**: `npm -w packages/view run lint`
- **Fix lint errors**: `npm run lint:fix` (or `:fix` on a workspace script)
- **Format**: `npm run format` (Prettier across the repo)

### Package Management
- **Build and pack**: `npm run pack` (builds, then packs `packages/view`)
- **Publish**: `npm run publish` (publishes `@graffiticode/l0003-view` with public access; `packages/core` is not published)

### Testing
- **View tests**: `npm -w packages/view test` (Vitest + jsdom). `Form.test.tsx` covers the theme toggle, including through the shared View: a load sends no `/compile`, and each toggle sends exactly one.
- **All tests**: `npm test` (the differential test, `npm run test:differential`: it regenerates the conformance fixtures from the TypeScript mirror, fails if they differ, and runs `crates/core`'s tests against them; needs `npm ci` in `../l0000` and `npm run mirror:install`). The mirror has no test suite of its own.

### Deployment
- **Release**: `npm run deploy -- l0003r` from the graffiticode repository root (deploy CLI; entry in root `deploy.json`, image from `configs/Dockerfile.l0003r.yaml`, runtime `l0003r-run`). See "Deploying the Rust server" below.
- **View logs**: `gcloud run services logs read l0003r --project graffiticode --region us-central1`

## Architecture

L0003 is a Graffiticode dialect — the first child of `@graffiticode/l0000`. `packages/view` is its only npm workspace; `packages/core` is its own npm project.

### Structure

- **`packages/core/`** — `@graffiticode/l0003`: the TypeScript mirror of the language. Pure TypeScript.
  - `src/lexicon.ts`: merges L0000's base lexicon with L0003's additions (`hello`, `image`, `theme`, `id`, plus `DARK`/`LIGHT` tags)
  - `src/compiler.ts`: `Checker` and `Transformer` classes extending L0000's, adding handlers for the L0003 vocabulary
  - `spec/` (at this directory's root since A6, not in `packages/core`): language documentation, examples, schema, RAG training prompts, etc.

- **`packages/view/`** — `@graffiticode/l0003-view`: React view component. Vite + TypeScript + Tailwind.
  - `src/components/form/Form.tsx`: language-specific form rendering
  - `src/components/form/ThemeToggle.tsx`: dark/light toggle wired up by the `theme` function
  - `embed/`: standalone HTML entry built by `vite.embed.config.ts` for embedding in the Rust server's static assets
  - Built on top of `@graffiticode/l0000-view`

### Build pipeline

`npm run build` builds the view library (`dist/`) and the embed bundle (`dist-embed/`). `npm run rust:static` builds the view the same way, then writes `./static`, which the Rust server serves: the spec assets (`tools/build-static.mjs`, from `spec/`) and the embed bundle.

### Language Functions

L0003 inherits the full L0000 base vocabulary (arithmetic, lists, lambdas, `map`/`filter`/`reduce`, pattern matching, tags) and adds:

| Function | Arity | Description |
|----------|:-----:|-------------|
| `hello`  | 1 | Renders `hello, {string}!` |
| `image`  | 1 | Renders an image at the given URL |
| `theme`  | 2 | Wraps a UI expression in a theme (`DARK` or `LIGHT`) with a toggle button |
| `id`     | 2 | Tags an expression with a stable identifier |

The `Checker` validates that `theme`'s first argument is the `DARK` or `LIGHT` tag; unhandled tags fall through to L0000's base handlers via the shared Visitor dispatch.

### Data Flow

```
User Input → State Update → POST /compile → Compiler (core) → Output Data → Form (view) → postMessage to parent
```

The embedded form supports iframe embedding and communicates with parent windows via postMessage.

### Environment Variables
- `PORT`: server port (`rust:dev` uses 50003)
- `AUTH_URL`: Auth service URL (default `https://auth.graffiticode.org`; dev uses `http://127.0.0.1:4100`)
- `STATIC_DIR`: static assets directory (default `static`)

### Dependencies
- `@graffiticode/l0000` (published) — base language, inherited by `core`
- `@graffiticode/l0000-view` (published) — base view, inherited by `view`

## The Rust implementation (`crates/`)

This directory holds **two implementations of L0003**. `crates/` is the language in Rust, which production runs (Cloud Run service `l0003r`). `packages/core` is the TypeScript compiler, kept as its test mirror; the TypeScript server that ran it is retired and deleted. `packages/view` and the spec are shared by both.

- `crates/core` (`graffiticode-l0003`) — the whole dialect, in `src/lib.rs`: `L0003` implements `Dialect` from `graffiticode-l0000`, and `lexicon()` is the base lexicon merged with `src/lexicon-additions.json`.
- `crates/server` (`l0003r-server`, binary `l0003r`) — `l0000r_server::serve(L0003, lexicon())`. Routes, auth, static serving and environment handling all live in `languages/l0000/crates/server`.
- `tools/assemble-static.mjs` — writes the spec assets (`tools/build-static.mjs`) and `packages/view`'s embed bundle into `./static`, which the Rust server serves.

**The Rust side depends on `languages/l0000` by relative path**: its kernel and server crates are Cargo path dependencies (`../../../l0000/crates/...`). Read "The Rust implementation" in `languages/l0000/CLAUDE.md` for how evaluation, values and the `Dialect` trait work. This workspace has its own `Cargo.lock`, so after `languages/l0000`'s Rust dependencies change, run a plain `cargo build` here before a `--locked` build.

```bash
cargo test            # conformance + dialect tests; needs no Node and no network
npm run rust:build    # rust:static, then cargo build --release -p l0003r-server
npm run rust:static   # node tools/assemble-static.mjs → ./static
npm run rust:dev      # cargo run -p l0003r-server on :50003 with AUTH_URL=http://127.0.0.1:4100
npm run rust:lint     # cargo clippy --all-targets -- -D warnings
npm run rust:fixtures # build packages/core, then regenerate tests/conformance/cases.json and src/lexicon-additions.json
```

### The dialect

`Dialect::eval` handles the four tags and overrides `PROG`; everything else is the kernel.

- `hello x` → `{ hello: x }`, `image url` → `{ image: url }`.
- `theme DARK|LIGHT body` and `id "name" body` → the label beside the body's fields. A record body keeps its fields; a tag contributes `tag`; a scalar or list goes under `value`.
- **Upstream data wins.** The form posts its state back as the task's data, so every one of these results, and any program result that is a record (`PROG`), has the upstream data laid over it. `hello` keeps an edited greeting where it stands. A result that is not a record passes through unmerged.
- `Dialect::check` requires `theme`'s first argument to be the literal tag `DARK` or `LIGHT` and `id`'s to be a literal string, for every such node reachable from the root, and points the error at the argument.

`print` needs no handler here: the kernel's is the same.

#### Conformance

`crates/core/tests/conformance/generate.mjs` parses a corpus with L0003's TypeScript lexicon (parser from `packages/core/node_modules`), compiles each program against several upstream inputs with `@graffiticode/l0003`, and writes `cases.json`. `tests/conformance.rs` requires identical data for every case and the same errors, comparing check errors up to "Got": the Rust message names what was found more clearly than TypeScript's ("the string "dark"" rather than "tag dark"). There are no other divergences.

The TypeScript L0003 depends on the published `@graffiticode/l0000` 0.8, which is older than the kernel here. The Rust dialect therefore also has what the base language gained since (exact numbers, `format-number`), and the lexicon it serves includes those words.

### Static assets and fixtures (interpreter plan A6)

- **`spec/`** (the language's spec, instructions, usage guide, schema, scope, template and examples)
  lives at this directory's root, not in `packages/core`. `tools/build-static.mjs` turns it into the
  public assets (`spec.html` via spec-md, `instructions.md` with L0000's, `language-info.json` with
  the usage guide's Overview as `authoring_guide`) without importing any compiler;
  `tools/assemble-static.mjs` adds the View bundle from `packages/view`. The Rust server serves
  `/lexicon.json` from its binary, so `static/` has no `lexicon.json`. The output is byte-identical
  to what the TypeScript build produced (checked 2026-11-03).
- **`crates/core/src/lexicon-additions.json` and `tests/conformance/cases.json` are never regenerated to make a failure pass**: they are reviewed expectations recorded from the TypeScript mirror, with their provenance in
  `crates/core/tests/conformance/PROVENANCE.md`. Never regenerate them from the Rust.
  `npm run test:differential` fails if the mirror no longer produces them; a deliberate language
  change regenerates them with `npm run rust:fixtures`, reviewed and committed.

### Deploying the Rust server

Its own Cloud Run service, `l0003r`, public, running as `l0003r-run@graffiticode.iam.gserviceaccount.com`, released from the repository root with `npm run deploy -- l0003r` (entry in root `deploy.json`, image from `configs/Dockerfile.l0003r.yaml`). The snapshot includes this directory and `languages/l0000` (the path dependencies). The only build step is `cargo test --locked`. Run the deploy with `CLOUDSDK_PYTHON` pointing at Python 3.10 or later (see `languages/l0000/CLAUDE.md`).

The api routes L0003 to it: `BASE_URL_L0003` names `l0003.graffiticode.org`, which is mapped to `l0003r`.

Rust conventions: `cargo fmt` (`rustfmt.toml`, 120 columns) and `cargo clippy --all-targets -- -D warnings` clean; `static/` and `target/` are gitignored build outputs; `src/lexicon-additions.json` and `tests/conformance/cases.json` are generated, not edited.
