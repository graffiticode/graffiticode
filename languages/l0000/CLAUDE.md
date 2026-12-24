# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

> **Rust is production.** `crates/` is L0000 in Rust, which serves production (Cloud Run service `l0000r`, since 2026-10-29). `packages/core` is the TypeScript L0000, kept as a test mirror of the Rust (`docs/typescript-reference-compilers.md`) and published as `@graffiticode/l0000`, which every language's TypeScript mirror extends; it is its own npm project, which the release image never installs. The TypeScript server that ran it (`l0000`) is retired (2026-12-22) and deleted. `packages/view` is the `/form` page and the only npm workspace. L0000's spec stays in `packages/core/spec`, unlike other languages' (`spec/` at their root), because the published kernel ships it. Everything from "Repo shape" down to "The Rust implementation" describes the TypeScript side.

## Repo shape

Node `>=22`, npm `10.9.2`, ESM throughout (`"type": "module"`), TypeScript with `NodeNext` resolution (extends `tsconfig.base.json`). Two packages:

- `packages/core` (`@graffiticode/l0000`) — the published language core: compiler, lexicon, JSON Form spec (`packages/core/spec`). Its own npm project with its own lockfile, not a workspace.
- `packages/view` (`@graffiticode/l0000-view`) — React View harness (library) + the embeddable `/form` bundle. The only npm workspace.

## Commands

Run from repo root:

```bash
npm ci                 # root: the view and tooling
npm run mirror:install # packages/core, its own npm project (npm ci --prefix packages/core)
npm run build          # the view library and its embed bundle (the View only)
npm test               # test:mirror (packages/core's vitest, after its tsc build), then test:differential
npm run lint           # eslint across the directory
npm run lint:fix
npm run format         # prettier --write .
npm run publish:kernel # build packages/core, then npm publish it as @graffiticode/l0000 (manual, owner)
npm run publish:view   # build the View, then npm publish @graffiticode/l0000-view (manual, owner)
# release: npm run deploy -- l0000r, from the graffiticode repository root (read "Deploying the Rust server")
npm run gcp:logs       # Cloud Run logs for l0000r
```

Per-package scripts:
- core (`npm --prefix packages/core run <script>`): `build`, `test`, `lint`
- view (`npm run -w packages/view <script>`): `build` (lib), `build:embed` (the `/form` bundle), `dev` (vite on the embed entry), `preview`, `lint`

Single test: `npm --prefix packages/core test -- -t "<pattern>"` (forwards to vitest). Core's `test` script runs `npm run build && vitest run`, so source changes are picked up only via the build — when iterating on `compiler.ts`, run `npx vitest -t "..."` directly inside `packages/core` and have a separate `tsc -w` running, or accept the rebuild.

## Dev environment

There is no TypeScript server any more; run the Rust one with `npm run rust:dev` (`AUTH_URL=http://127.0.0.1:4100`, port `50000`; see "The Rust implementation").

Env vars the TypeScript core reads:
- `GRAFFITICODE_API_URL` — base for cross-language schema fetches in `core/src/schema-validator.ts` (default `https://api.graffiticode.org`)
- `GRAFFITICODE_SECRET_KEY` — AES-256-CBC key for `GET_VAL_PRIVATE` decryption in `core/src/compiler.ts`

## Architecture: inheritance kernel

L0000 is the **root** of a tree of Graffiticode dialects. Child languages depend on `@graffiticode/l0000` and extend its classes — that contract is the whole point of this repo.

**Compile pipeline** (`core/src/compiler.ts`):
```
parser → nodePool (AST) → Checker.check → Transformer.transform → Renderer.render → JSON
```

- `Visitor` is pure dispatch: `this[node.tag]` lookup, with async tail-call avoidance via `setTimeout(..., 0)` unless `options.SYNC === true`. Carries no semantics.
- `Checker` and `Transformer` extend `Visitor`. Every node type is a method named after its tag (`PROG`, `ADD`, `RECORD`, `MAP`, `USE`, `DATA`, …). Methods are CPS — each takes `(node, options, resume)` and calls `resume(err, val)` exactly once. `err` is always an array (concatenated, not short-circuited) so multiple compile errors accumulate.
- `Renderer` flattens the internal Record representation to plain JSON via `deepConvertRecords`.
- `Compiler.compile(code, data, config, resume)` runs the three phases and `normalizeErrors` between each. The retired TypeScript server wrapped this in the `{ data, errors }` envelope; the Rust server's `/compile` answers the same envelope.

A child language's core looks like:
```ts
import { Checker, Transformer, Compiler, lexicon as baseLexicon, mergeLexicon } from "@graffiticode/l0000";
class MyChecker extends Checker { HELLO(node, options, resume) { ... } }
class MyTransformer extends Transformer { HELLO(node, options, resume) { ... } }
export const lexicon = mergeLexicon(baseLexicon, { hello: { tk: 1, name: "HELLO", ... } });
new Compiler({ langID: "0001", version: "...", Checker: MyChecker, Transformer: MyTransformer });
```

The lexicon is what the parser uses to tokenize source; lexicon entries' `name` field is the AST tag the visitor dispatches on. Merging is child-over-parent, so a child word that reuses a base key silently deletes the base function from that dialect. `mergeLexicon` (`core/src/merge-lexicon.ts`) guards this: an undeclared collision throws at import, and deliberate shadowing must be listed in `{ overrides: [...] }` (a stale override that no longer collides also throws). Prefer renaming over overriding. Some children still hand-roll `{ ...baseLexicon, ... }` until converted.

## Records, keys, and arithmetic

The runtime uses a `Record` type (`{ _type: "record", _entries: Map<encodedKey, value> }`) distinct from a plain JS object. Keys are classified as `tag`, `string`, or `number` and encoded as `tag:foo` / `str:foo` / `num:0`. **`recordGet` has cross-kind fallback** — `tag` falls back to `str`, `string` falls back to `tag`. Tests in `compiler.test.ts` pin this behavior; do not change fallback semantics without updating those.

The `USE` visitor attaches a fetched schema to its returned Record via a `Symbol.for("gcSchema")` key (kept off `Object.entries` and JSON output). `DATA` reads that symbol to validate the upstream value before merging. If you add Record post-processing, preserve symbol keys.

Arithmetic uses `decimal.js`. A number value is a JS number when that number is exactly its decimal value, and a `Decimal` only when a JS number would round it (`12345678901234567890`); `numberValue()` in `compiler.ts` makes that choice and every literal and exact result goes through it. Quotients and powers that decimal.js has to round stay JS numbers. So a dialect sees ordinary values as JS numbers, but code that accepts numbers should use `isNumber()` / `sameValue()` rather than `typeof === "number"` / `===`. The Renderer converts any remaining `Decimal` to a JS number, so output is unchanged JSON. The `Decimal` default-export normalization at the top of `compiler.ts` exists because the package is consumed as both CJS and ESM across the toolchain — don't "simplify" that import.

## `data` / `use` — cross-language composition

`use "<langId>"` fetches `${GRAFFITICODE_API_URL}/L<lang>/schema.json` at compile time, caches it 1h, and tags an empty Record with the schema. Chained with `data`, the upstream's runtime value is validated against that schema before merging. `setSchemaFetcher(fn)` lets tests swap the underlying `fetch`; `clearSchemaCache()` resets the cache. The lang id must match `/^\d{3,5}$/`.

## API server

The TypeScript Express server (`packages/api`) is retired (2026-12-22) and deleted. The language server is the Rust one: see "The server (`crates/server`)" below.

## View harness

`@graffiticode/l0000-view`'s `View` is the **shared** front-end harness child languages inherit. It is parameterized by a language-specific `Form` component (`<View Form={Form} />`). L0000 ships the base JSON `Form`. The View:

- Reads `id`, `access_token`, `origin`, `data` from URL search params, and from `url` (the data URL the api's `/form` redirect passes) only `generation` and `generations`, when it is a `/data` URL for the same id. Its data load carries them, so a new compile generation is a new URL for browsers and the CDN (interpreter plan B4; `dataGenerationsFor` in `lib/api.ts`); recompiles carry `generation`. A `/data` response's `refreshAt` is a staleness deadline: mounted content is never replaced; when it passes the Form gets `state.expired` and the host a `data-expired` message. Only a load already expired before content was initialized is loaded again, once.
- Compiles via SWR fetchers (`packages/view/src/swr/fetchers.ts`).
- Treats responses as `{ data, errors }` envelopes — successful output replaces the form data model; errors are threaded to the Form alongside it.
- Posts state to the parent window via `postMessage` when an `origin` is provided (iframe-embed path) and announces `onload`/`data-updated`.

`packages/view/embed/main.tsx` is both the dev entry and the production bundle entry — it mounts `<View Form={Form} />` and is built by `vite.embed.config.ts` into `dist-embed/`, which `npm run rust:static` assembles into `./static` for the Rust server. The library build (`vite.config.ts`, not the embed config) emits `dist/` for consumption by child language view packages.

## Static asset pipeline

`tools/build-static.mjs <out dir>` emits L0000's public assets from `packages/core/spec` alone (spec-md is a root devDependency; no compiler is imported), so the release image builds them without installing the mirror. `npm run rust:static` (`tools/assemble-static.mjs`) builds the View and runs it into `./static`. Nothing writes `packages/core/dist/static` any more. Note these constraints — don't undo them:

1. The lexicon is served as plain JSON at `/lexicon.json`, from the lexicon in the Rust binary (`cargo run -q --example lexicon` prints it); the static build writes no `lexicon.json`. The `/lexicon.js` alias the old console needed was removed on 2026-10-29, after no client had requested it for 14 days. Don't reintroduce the `export const` JS wrapper.
2. `language-info.json` is enriched with an `authoring_guide` extracted from the `## Overview` section of `packages/core/spec/usage-guide.md`. The build fails if the section is missing or under 100 chars, or if `spec/language-info.json` already contains an `authoring_guide` key. Treat the usage guide's `## Overview` as the source of truth for the authoring guide.

## Deployment

> **Retired 2026-12-22 (A7, IAM review Step 36).** The TypeScript service `l0000` is deleted, and so are its server (`packages/api`), `Dockerfile` and `configs/Dockerfile.l0000.yaml` (mirror release isolation, wave 4). Production runs `l0000r`, released with `npm run deploy -- l0000r` ("Deploying the Rust server" below); `npm run gcp:logs` reads its logs.

Publishing the npm packages is separate and manual (an owner step; the deploy CLI never publishes): `npm run publish:kernel` builds `packages/core` and publishes `@graffiticode/l0000`; `npm run publish:view` builds and publishes `@graffiticode/l0000-view`. The kernel packs `dist` and `spec`; every language's mirror consumes it, and every isolated language's root static build reads the parent `instructions.md` from its `./spec/*` export.

## Conventions

- SPDX `// SPDX-License-Identifier: MIT` headers on `.ts` source files.
- `@typescript-eslint/no-explicit-any` is **off** project-wide — the compiler is intentionally dynamic (index-signature dispatch, CPS callbacks). Don't introduce strict types that fight the AST dispatch pattern.
- Prettier governs formatting (`.prettierrc`).
- `dist/`, `dist-embed/`, and `static/` are build outputs — gitignored.

## The Rust implementation (`crates/`)

This directory holds **two implementations of L0000**. `packages/core` is the TypeScript compiler, kept as a test mirror of the Rust, and `@graffiticode/l0000` on npm is what every language's TypeScript mirror extends; the TypeScript server that ran it (Cloud Run service `l0000`) was retired on 2026-12-22, after its pinned revisions were retired, and is deleted. Production L0000 runs on `l0000r` since 2026-10-29. `crates/` is the same language in Rust. `packages/view` (the React `/form` view) and the spec (`packages/core/spec`) are shared by both. A language change goes into the TypeScript first, then `npm run rust:fixtures`, then the Rust until `cargo test` passes; `scripts/lang-differential.sh l0000` (in `npm test`) checks the committed fixtures still match the TypeScript.

- `crates/core` (`graffiticode-l0000`) — the language: AST, values, evaluator, lexicon, and the `Dialect` trait that Rust child languages implement.
- `crates/server` (`l0000r-server`, binary `l0000r`) — axum language server. `/compile`, `/interpret`, `/preflight`, `/form`, and the public static assets.
- `tools/assemble-static.mjs` — builds `packages/view`'s embed bundle and runs `tools/build-static.mjs` (the spec assets, from `packages/core/spec`), writing both into `./static`, which the Rust server serves. The Rust server serves `/lexicon.json` from its binary.

```bash
cargo test            # all Rust tests; needs no Node and no network
cargo test -p graffiticode-l0000 --test conformance
npm run rust:build    # rust:static, then cargo build --release -p l0000r-server
npm run rust:static   # node tools/assemble-static.mjs → ./static
npm run rust:dev      # cargo run -p l0000r-server on :50000 with AUTH_URL=http://127.0.0.1:4100
npm run rust:lint     # cargo clippy --all-targets -- -D warnings
npm run rust:fixtures # build packages/core (npm --prefix packages/core run build), then regenerate crates/core/tests/conformance/* and crates/core/src/lexicon.json
```

Rust server env vars: `PORT` (default `50000`), `AUTH_URL` (default `https://auth.graffiticode.org`), `STATIC_DIR` (default `static`, relative to the working directory), `LOG_LEVEL` (a `tracing` filter, default `info`), `GRAFFITICODE_API_URL`, `GRAFFITICODE_SECRET_KEY` / `GRAFFITICODE_SECRET_KEYS`. For egress (ISOLATE-01): `HTTPS_PROXY`/`HTTP_PROXY` and the CA in `NODE_EXTRA_CA_CERTS` or `SSL_CERT_FILE` (see `egress.rs`). For chain admission: `POLICY_URL` (without it a planned stage is refused), `BROKER_URL` (only a language with protected functions needs it), `PREFLIGHT_GATEWAYS` (gateway accounts allowed to call `/preflight`, and, for a gateway-only dialect, the only callers whose no-connection compiles may open a system session; none means every preflight is refused), `SYSTEM_PREVIEW_DIRECT` (`1` lifts a gateway-only dialect's gate, for a rollout window only), and the revision identity `K_REVISION` and `GC_IMAGE_DIGEST`.

### The kernel (`crates/core`)

```
parser (JS, upstream) → AST pool (JSON) → Dialect::normalize → Ast::from_json → admission → check → Evaluator → Value → JSON
```

The server never parses source: `/compile` receives the AST the API's parser produced. `Compiler::compile(code, data, config, identity)` takes that JSON and returns a `Compilation { result, effects }`.

- `ast.rs` — `Ast::from_json` resolves the pool once into `Node` (typed literals, or `Form { op, elts }`). `Op` is an enum of every kernel tag plus `Op::Dialect(tag)` for tags the kernel does not define. `Ast::reachable()` lists the nodes a program can evaluate, for a dialect's own checks.
- `value.rs` — `Value` (`Undefined`, `Null`, `Bool`, `Num`, `Str`, `Tag`, `List`, `Record`, `Lambda`). `Record` keys are `Key::{Tag, Str, Num}`; `Record::get` has the tag↔string fallback and no number fallback. JSON objects from upstream become records with tag keys; `{"tag": "x"}` reads back as a tag. JSON text is written with `json_text`, which writes every number exactly as `JSON.stringify` does (through `format_number`): `12345678901234567000`, not serde's `1.2345678901234567e19`; `1e+21`. The server answers `/compile` with it, and conformance tests compare it. Do not turn on `serde_json`'s `arbitrary_precision` instead: it reaches every crate in a language's build and breaks `chromiumoxide` (l0013's capture hangs).
- `number.rs` — `Number` and decimal arithmetic (20 significant digits, half-up) over `bigdecimal`, standing in for `decimal.js`. A `Number` is `Float(f64)` whenever an `f64` holds the value and `Exact(BigDecimal)` only when it would round (`12345678901234567890`), so equal values are always the same variant. `Decimal::evaluate` makes that choice for every result; quotients and powers that had to be rounded stay `f64`. Output is always `f64`.
- `format.rs` — `format-number`: Excel number-format patterns, exact decimal rounding half away from zero. A literal pattern is validated in `check.rs`, a computed one when used.
- `eval.rs` — direct-style async evaluator. Errors accumulate in a diagnostics list and evaluation continues with a neutral value, so one compile reports everything; any error means no result. Recursion is heap-allocated per node and grows the stack on demand (`stacker`), so depth is bounded by `MAX_DEPTH`, not the thread stack. A run also has a work budget, a memory limit and a value-depth limit (`MAX_WORK`, `MAX_HELD`, `MAX_VALUE_DEPTH`); memory is counted as allocated capacity, and an operation finds room before it allocates, so the limit bounds the peak (`tests/memory.rs` measures it with a counting allocator), and what it holds is leased from the request's `Memory` (see the server's memory pool); past one, evaluation halts with a single diagnostic, every later `eval` yields `Undefined` and still raises `error_count`, so a dialect never acts on an argument that wasn't evaluated. A static check reports through `Diagnostic::report_to`, which keeps at most `MAX_DIAGNOSTICS` and cuts long messages; quote program text with `excerpt`. `Dialect::check` reports into `Findings`, which leases each finding from the request's memory as it is reported (a program's errors can take far more than the program, each quoting it): it reads as a slice, has no `push`, and changes a finding only by `Findings::amend`, which leases what it adds first. Evaluation's errors are held as its values are, leased before they are kept, through `report` and `report_diagnostic` alike, and count against `MAX_HELD` wherever its room is reckoned (the `json` reader, `case` matching). A structured error the pool hasn't room for is still kept once the compile has acted, one per act, bound to `memory::ACT_NOTE` in all its texts (`Diagnostic::bound`): the room reserved for the act holds it, and when the answer is made from that room, it carries those accounts with the error that replaced the data: one per act: for each write the latest error naming its function not already kept for another, then for each of a command's occurrences the latest left naming any function. They are kept where they are and cut in place, nothing copied, and the room the rest took is given back before the lease is settled (`keep_act_accounts`). `Diagnostic::weight` counts every text a diagnostic holds. A dialect's own loops and recursive walks over the AST aren't covered: bound those in the dialect (nodes can be shared, so a small pool can stand for any number of visits). A program may even contain itself; a cycle that is never evaluated still compiles, and an evaluated one runs out of work.
- `read.rs` — JSON read within a limit on what it allocates, counted before each allocation (the decoding buffer for escaped strings included): `read_json` for the `json` operation, and `read_request` for request bodies, each within a `memory::Allowance` that leases from the request's pool as it reads, and leaves what it doesn't take for what is made of the value. `json_weight` (with `json_text_len`) bounds what the kernel makes of a request's part: a copy, a `Value` or an AST each take no more than its weight (an AST also one number's parse, `ast::PARSE_ROOM`), and its text no more than three times its length (allocator tests in `read.rs`). The server reads `/compile`, `/interpret` and `/preflight` bodies through `JsonBody`: at most `BODY_LIMIT` (50 MiB) on the wire, then at most `AppState::request_room` (`REQUEST_ROOM`, 128 MiB) for the value read and each part's conversions (`CODE`, `DATA`, `CONFIG`, `MODEL`, `RECORDED`, and `METADATA` for each field copied into the caller's identity or verified as a token: so many weights and texts each), past which it answers 413 `input-too-large`. It takes the content types `axum::Json` takes, by the same MIME parser, and reads the value `serde_json` would; `/preflight` takes the body only once the caller is the gateway. `tests/app.rs` finds the largest request each route admits in a small room and measures it against that room alone (the body's bytes are made before the measure starts).
- `check.rs` — reports every `ERROR` node reachable from the root (the parser's syntax errors), unresolved `get-val-*`, and bad literal `format-number` patterns.
- `ast.rs`'s `Ast::reads_input()` — whether a program can read its input (a reachable `data`, or a `get-var` whose name may be `"data"`); what a dialect whose own words never read the input returns from `Dialect::input_independent` (L0184 does). A program whose value is undefined is always a plan.
- `dialect.rs` — the extension point (`Evaluator::error_count` and `Evaluator::var` let it see whether its arguments failed and what `set-var` set; `cacheable() == false` makes the server answer `cache: false`; `cacheable_in(mode)`, by default `cacheable()`, decides it per mode, and `ExecContext::mode` tells a dialect whether it is answering `evaluate` or `present`, C6 part 2; `evaluate` acts on nothing: an unplanned one admits nothing, and `ExecContext::invoke` and `open_system_session` refuse in it, whatever the dialect does). `Compiler::envelope` builds `/compile`'s and `/interpret`'s answer, the server adding only `revision`. A child language implements `Dialect::eval` for its tags, may claim kernel operators via `overrides` (and defer with `Evaluator::eval_kernel`), declares its protected functions and their `registry_version`, and may `normalize` a stored program into the one that runs. `L0000` is the dialect with nothing added.
- `lexicon.rs` — `Lexicon::base()` and `Lexicon::merge`, which refuses an undeclared collision and a stale override. `src/lexicon.json` is **generated** from `packages/core/src/lexicon.ts` by `npm run rust:fixtures`; edit the TypeScript.
- `exec.rs` — the per-invocation `ExecContext`. `invoke` is the only way to make a protected call; the outcome of every write is recorded as a `ProtectedEffect`, which is returned with the result even when the compile fails. `state::<T>()` is a dialect's own per-invocation state (L0176 keeps its save plans there). `open_system_session(lang, function)` is for a compile with no connection: it asks policy for a system session (`PolicyClient::preview_session`) once per compile and grants that one function, never a write; it refuses a compile with a connection or one already granted anything, and one the server did not permit (`Identity::system_session_permitted`, off by default; `SystemSessionRefusal::NotPermitted`, without asking policy). The server permits every no-connection compile unless the dialect answers `Dialect::system_sessions_gateway_only` (L0176 does), when only a verified gateway's compile, or any with `SYSTEM_PREVIEW_DIRECT=1`, gets it.
- `protected.rs` — admission before anything runs: `admit` for an ordinary compile (skipped without a connection for a dialect whose protected functions `degrades_without_connection`, which then falls back on its own), `admit_planned` for a stage of an admitted plan (an `admission_token` in the `Identity`), which runs only if the binding policy signed matches the stage's own manifest.
- `preflight.rs` — `StageManifest` (digests of the stored and normalized program and the options, revision, image, required functions), `binding_problems`, `RevisionIdentity`. `Compiler::preflight` returns the manifest without running anything.
- `policy_client.rs` — the policy/broker HTTP client: snapshot, mint, execute (retried once on `token-expiring`), and verification of policy's signed session (ES256, via `/v1/jwks`) before its binding is believed. `MetadataIdTokens` is the Cloud Run identity source.
- `egress.rs` — ISOLATE-01: `client_builder()` is how every server and dialect builds an outbound client. With `HTTPS_PROXY` set it sends everything through the egress proxy except the metadata server (an explicit `reqwest::Proxy` ignores `NO_PROXY`, so that exclusion is set here) and adds the proxy's CA from `NODE_EXTRA_CA_CERTS`/`SSL_CERT_FILE`, refusing to start without it. `metadata_client()` is direct, follows no redirects and resolves only `metadata.google.internal`; `MetadataIdTokens::direct()` uses it. Don't build a `reqwest::Client` any other way (`scripts/check-egress-clients.js` in the monorepo checks).
- `canonical.rs` — the args digest (byte-for-byte with the monorepo's `packages/broker/src/canonical.js` (repository root); shared vectors in the tests).
- `error.rs` — `Diagnostic`: message and offsets, plus optional `code`, `category`, `stage`, `fn`, `step`.
- `schema.rs` — `SchemaSource` (injected into `Compiler`; `HttpSchemas` caches for an hour) and `LanguageSchema` validation via `jsonschema`.
- `secret.rs` — `Keyring` for `get-val-private`, in lockstep with the console's `secret-crypto.ts`.

Function application: functions are not values with bodies. `Evaluator::apply` evaluates the function's node with arguments pending; `LAMBDA` consumes them, `PAREN` and the last expression of a sequence forward them, everything else drops them. A lambda with no pending arguments (or too few) evaluates to `Value::Lambda` naming its unbound parameters.

#### Conformance

`crates/core/tests/conformance/generate.mjs` loads the parser from `packages/core/node_modules` (install it with `npm run mirror:install`) and the built TypeScript core from `packages/core/dist`, parses a corpus, compiles it with the TypeScript `Compiler`, and writes `cases.json` (AST + expected result), `programs.json` (ASTs for the toy dialect in `tests/kernel.rs`), `manifests.json` (stage manifests the TypeScript compiler computed, which the Rust one must reproduce digest for digest) and `src/lexicon.json`. `tests/conformance.rs` requires the same data for every case. Deliberate differences are listed in its `divergence` function with the reason — add to it rather than editing a fixture. Current ones: `equiv` is structural, a nested upstream object has a `length`, and a function returned from a function is a function value (TypeScript applied it to the outer call's arguments). The generator skips a case the TypeScript compiler never answers (`json` of invalid text throws from a timer); here that is an ordinary compile error.

Error positions (error handling proposal, PR 2d): `crates/core/tests/conformance/positions.mjs` writes `positions.json`, every failing corpus program plus non-ASCII and multiline ones (BMP, astral emoji, combining marks, a ZWJ sequence, LF/blank lines/CRLF), with each error's `from`/`to` as TypeScript reported them; `tests/positions.rs` requires the same from Rust. **`from`/`to` are UTF-16 code units of the source** (JavaScript string indices), `to` exclusive, `-1` for none: both kernels take them from the parser's AST and never recompute them (documented on `Diagnostic` in `src/error.rs`). Two differences are pinned, not absorbed. Rust positions a runtime error (an operation refusing its arguments) at the raising function's name where TypeScript gives `-1`: by owner decision (2026-11-29) Rust's positions are kept and TypeScript's `-1` is legacy; each one is pinned in `PINNED` by program, error and exact span, so a shortened, shifted or new span fails (it is what lang-parity's `error-presentation` rule allows). `@graffiticode/parser` before 1.11.2 placed a list element that is neither first nor last one unit right of its start (`[1 foo bar]` reported `foo` at 4); 1.11.2 fixed it, and `positions.json` was regenerated with the corrected spans.

Tests that need signing keys (policy's session key, Google's ID-token key) generate throwaway ones at run time; no key files are committed, and the deploy snapshot would drop `*.pem` anyway.

### The server (`crates/server`)

`app(state, static_dir)` in `src/lib.rs` builds the axum router, and `serve(dialect, lexicon)` reads the environment and runs it. `src/main.rs` is `serve(L0000, Lexicon::base())`; a child language's server is the same line with its own `Dialect` and merged lexicon (see `languages/l0003/crates`), so anything changed here changes every Rust language server. `AppState` holds the shared `Compiler`, a `TokenVerifier` (the auth service in production, a stub in tests), a `GatewayVerifier` for `/preflight`, and the revision name.

- `GET /` — health check.
- `POST /compile` — `{ code, data, config }` → `{ data, errors }`. Missing/falsy `code` or `data` → 400. A token (`?access_token=`, body `auth`, or `Authorization`) is verified against `AUTH_URL` to learn the uid; a rejected token is 401, no token is anonymous. The uid comes only from the verified token; `connectionId`, `invocationToken`, `stage` and `admissionToken` are read from the body into the invocation's `Identity`. `system_session_permitted` never comes from the body: for a gateway-only dialect it is set when a no-connection request's `X-Caller-Identity` verifies with the `/preflight` verifier (or `SYSTEM_PREVIEW_DIRECT=1`); a missing or bad token only leaves it off, and the compile still runs. For any other dialect nothing is verified. The response adds `effects` when the compile made protected writes, and `revision` when the request carried an `admissionToken`.
- `POST /compile` with `"form": "model"` — the task's compiled model instead of its value (interpreter plan B1): `{ model, errors, revision }` (the API keys its stage cache by the revision), where `model` is `{ lang, kind: "plan", digest, program }` (the stored source) or, for a program the dialect declares input-independent (`Dialect::input_independent`, default never) and with no protected functions, `{ lang, kind: "value", digest, value }`. Any other `form` is a 400. Nothing runs that could act.
- `POST /interpret` — `{ model, input, mode?, config? }` → the same envelope as `/compile`, plus the `revision` that answered, with the same token and gateway fields. A value model is its value; a plan model goes to `Dialect::interpret` (default declines) and otherwise compiles against `input` exactly as `/compile` does, so `interpret(model(task), input)` equals `compile(task, input)` (`crates/core/tests/interpret.rs` checks every conformance case). `mode` is `evaluate` (default) or `present`, set by the API. A malformed or tampered model (its `digest` covers what it carries), or a bad mode, is a 400; a model from another language is the error `model-language-mismatch`. Nothing calls it until a language is declared in the interpreter manifest and turned on in the API. `Dialect::materialize` (default: can't) is for repaired commands later.
- `POST /interpret` with `"operation": "start"` and `commandSession` — runs a plan model as a command's stage (B5, `docs/b5-commands-plan.md`).
  - **Inputs.** `commandSession` is the session the api obtained from Policy for this command and stage. The model must carry `intents` (`Dialect::intents`, default none).
  - **Refusals.** It is refused, before anything runs, with `no-intents` (a value model, or a plan without intents) or `bad-session` (no session, or one Policy didn't sign).
  - **Admission.** It comes from the session, which must bind this compiler as the stage the plan pins. There's no snapshot call.
  - **Effects.** It performs only the model's intents. Each occurrence is bound under the session (`POST /v1/command-occurrences`) before it is minted. `ExecContext::expand(intent, key)` gives a runtime intent's `x:` occurrence id, and `ExecContext::observe(key, read)` records an external read once (`POST /v1/command-observations`).
  - **Answer.** The answer adds `occurrences`, the occurrences it performed by intent, which the api closes the stage with.
  - **Digest.** A model's `intents` appear in its JSON and its digest only when it has some, so models without them are unchanged.
  - **Get.** A `get` never runs as a command, whatever it carries.
- `GET /egress` — the egress proxy in use (`installed`, `httpsProxy`, …), for the deploy CLI's candidate check, plus `language`: whatever the dialect reports about its own configuration (`Dialect::status`, default nothing; L0013 reports its `thumbnailBucket`).
- `POST /preflight` — for the gateway only (`src/gateway.rs`): `X-Caller-Identity` must be a Google ID token for a configured gateway account with audience `urn:graffiticode:0000`. `{ stage, lang?, code, config? }` → `{ status, data: { manifest } | { errors } }`, `Cache-Control: no-store`. It hashes `config`, never `options`, so it agrees with what a compile pins. Side-effect free.
- `GET /form` — `static/index.html`, with `Referrer-Policy: no-referrer`, and a report-only CSP (`src/form_page.rs`) unless its query names `token` in any form.
- `POST /csp-report` — the browser's CSP report: logged as one line (directive, blocked origin or keyword, page path; never a query or sample), at most 16 KiB and 60 lines a minute per instance; always 204.
- `GET /lexicon.json` — the lexicon embedded in the binary.
- Anything else — a file under `STATIC_DIR`, no directory indexes.

**Memory pool** (`src/pool.rs`, `crates/core/src/memory.rs`). The per-request limits bound one request; the pool bounds them together. `serve` sizes one `Pool` per instance: `MEMORY_POOL` bytes if set, otherwise `POOL_SHARE` (65%) of the container's limit (the least of cgroup v2, cgroup v1 and `/proc/meminfo`), less `Dialect::untracked_memory` (L0013: `MAX_SESSIONS` Chromium sessions × `SESSION_MEMORY`, four, from the service's Cloud Run concurrency; a semaphore enforcing it would make captures wait and spend their deadlines); it logs the size and how it was found. `/compile`, `/interpret` and `/preflight` run under `metered`, which gives each request a `Budget` (a `memory::Lease`), and everything leases from it before it allocates, in `memory::STEP`s:
- **Body.** `read_body` leases a declared `Content-Length` before reading, otherwise each buffer as it grows. When refused, it reads and drops the rest of the body, so the caller is answered rather than reset.
- **Request.** `read_request` and the part conversions go through a `memory::Allowance` of `REQUEST_ROOM`.
- **Evaluation.** The evaluator leases as `held` rises, keeping what it took, and so does the `json` operation's reader and `case` matching. The request's `Memory` reaches the kernel in `Identity::memory`; `Compiler::model_within` takes it for the model form, `Compiler::materialize_within` for a replay, which otherwise runs with no identity, and `Compiler::preflight_within` for preflight's checks.
- **Errors.** Each is leased as it is made: a check's through `Findings`, an evaluation's as it is reported. A value model's JSON is leased before it is made from the value.
- **Acts.** Before a protected write, or a command's occurrence, `ExecContext::invoke` reserves room for reporting it: `memory::ACT_ROOM` per record, and `memory::ACT_ANSWER_ROOM` for the answer before the first. Without that memory nothing is sent (the compile is refused for memory and, having done nothing, runs again).
- **Answer.** `answer` leases the JSON before it is made and the text before it is written (`json_text_len`, then `json_text_sized`), both within `RESPONSE_ROOM` (192 MiB). The JSON is the data (`Value::json_size`, exact but for duplicate key names; a model's payload, or its errors), the envelope's other parts (`envelope_parts`: errors, effects and occurrences, each made, weighed and dropped one at a time, since a compile may report 1,000 errors of 10,000 bytes), and `ENVELOPE_ROOM` for the rest. Preflight's answer goes through it too. What a compile made (its errors, or a model's payload) stays leased until its answer is made (`count`, `hold`). A request never waits holding what the pool hasn't counted: `hold` doesn't wait, and an attempt refused for memory drops what it made before it waits to run again (`again`). The envelope's data, and preflight's, are moved into it, never copied (`json!` copies what it is given). Past that, the answer is an error, "The program's output is too large to send."

`budget.settle` gives back what is freed: after the evaluation, everything but the request and the value it made; after the handler, everything but the answer's text. `Held` sends the answer in `RESPONSE_CHUNK` copies and keeps the lease until the last is taken, that is, until the answer has been sent or the connection dropped.

Requests are served in the order they came (each `Budget` has a ticket). A lease the pool can't grant now (`Grant::Busy`) makes the request wait for it, `Budget::acquire`, up to `pool::WAIT` (5 s) from when it came: the body reader and the answer wait in place; a read, or an evaluation that hasn't acted, gives back what the attempt leased and is run again with twice what it wanted reserved, so a request that needs far more than it first saw runs a few times, not once per lease. While any request waits, younger ones lease nothing and queue behind it, and the oldest waiting request turns away younger waiting ones that hold memory, youngest first, until what they hold makes up its shortfall. A request turned away still draws on its own reserve (a writer's room for its answer). So the oldest request always progresses once older work finishes, and requests that each hold part of the pool can't hold one another up. A request still waiting at its deadline, turned away, or whose connection drops (it leaves the queue) is refused: 503 with `Retry-After: 1` and reason `unavailable`. Cloud Run doesn't send it elsewhere, and doesn't scale on memory: the caller retries.

A compile that has acted (effects, or a command's occurrences) is never run again and always answers what it did: if its data can't be sent, too large or not leased in time, its envelope carries its effects with the error in place of the data ("The language server was too busy to send the program's output.", reason `unavailable`, when it was the pool). The server keeps the room the kernel reserved for its acts (`act_room`) until its answer is made, and that envelope is made from it. Only a record larger than its `ACT_ROOM` could take more; it is still sent, and counted (`Pool::overdrafts`, logged). A lease larger than the whole pool (`Grant::Never`) is too large: 413 for a request, the error answer for an output, and `TOO_MUCH_MEMORY` in an evaluation. Something the evaluator can do without, such as shrinking a buffer, never refuses a request.

`tests/pool.rs` measures all of this with a counting allocator: many heavy compiles at once, from clients that wait the `Retry-After` and clients that retry at once (the peak stays within the pool, and every compile is answered), a slow reader (only its answer's text stays leased), connections dropped while the body arrives, while compiling and while the answer is sent (each gives its lease back at once), a bounded wait and a waiter dropped from the queue, ordinary traffic (never refused), a request larger than the pool (413), a compile that wrote and then ran out of memory or room (its write is answered, and it isn't run again), 1,000 long errors (leased with the answer), and a preflight's answer (leased); and a request that waits while an earlier one holds most of the pool, after its check's errors, its evaluation's errors or a value model (what it holds then is leased, and the peak stays within the pool).

Everything is public and CORS-open, with `Cross-Origin-Resource-Policy: cross-origin` so the `/form` bundle loads in COEP-isolated iframes. Plain HTTP arriving through a proxy (`X-Forwarded-Proto` present and not `https`, host not `localhost`) is redirected to HTTPS. Tests drive the router in-process (`crates/server/tests/app.rs`).

### Deploying the Rust server

`l0000r` is its own Cloud Run service in project `graffiticode`, public, running as `l0000r-run@graffiticode.iam.gserviceaccount.com` (no roles). Release it from the repository root with `npm run deploy -- l0000r` (entry in root `deploy.json`, image `services/l0000r` from `configs/Dockerfile.l0000r.yaml`): a Node stage assembles `./static` from this directory's root npm project (the View) and `packages/core/spec`, never installing the mirror, a Rust stage builds `l0000r-server`, and the distroless runtime holds only the binary and `static/`. The only build step is `cargo test --locked`. The service and its account were provisioned by hand. The deploy CLI parses `gcloud run deploy --format=json`; gcloud on Python 3.9 appends a non-JSON line to that output, so run it with `CLOUDSDK_PYTHON` pointing at Python 3.10 or later.

**`l0000r` is pinnable, as `l0000` was** (interpreter plan A4, `deploy.json`): `pinnable` for `0000` with contract versions 1 and 2, the W4 baseline, `POLICY_URL`, `PREFLIGHT_GATEWAYS`, and `l0000`'s network class (`compilers-l0000`). It has its own runtime account `l0000r-run`, which Policy must list as a `0000` compiler before admitted-plan stages and `/preflight` work there (`docs/capability-policy-iam-review.md`, Step 15). Every reachable revision must be recorded as approved; an admitted plan pins whichever revision answered its preflight.

**Production runs `l0000r`** since 2026-10-29 (interpreter plan A4): the API's `BASE_URL_L0000` names it, with `COMPILE_GENERATION_L0000=rust-1`. The TypeScript `l0000`, kept for admitted plans pinned to its revisions and as the switch's rollback target, was retired on 2026-12-22. L0000 is not interpreted until C7. The Rust server is not byte-identical to the TypeScript one (see the divergences under "Conformance", and reworded error messages).

Rust conventions: `cargo fmt` (`rustfmt.toml`, 120 columns) and `cargo clippy --all-targets -- -D warnings` clean; SPDX headers; `static/` and `target/` are gitignored build outputs (which also keeps them out of the deploy snapshot); `crates/core/src/lexicon.json` and the conformance JSON are generated, not edited. `.prettierignore` keeps `npm run format` off them.
