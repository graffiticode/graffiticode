# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Build and Development Commands

This is a monorepo using npm workspaces. Seven packages are workspaces (`api`, `auth`, `common`, `auth-client`, `policy`, `broker`, `deploy`); `packages/parser` lives in the tree but is **not** a workspace — it is consumed as the published dependency `@graffiticode/parser` (see root `package.json` `dependencies`). Edits to `packages/parser` require republishing/reinstalling to affect the other packages.

`languages/l0000` is the base language (moved in from `graffiticode/l0000` with its history). It is a **self-contained npm project**, not a root workspace: its own lockfile, `npm ci`, build and tests, all run from `languages/l0000`. It publishes `@graffiticode/l0000` (`packages/core`, the kernel and L0000's TypeScript mirror, its own npm project: `npm run mirror:install`; published by hand with `npm run publish:kernel`) and `@graffiticode/l0000-view` (`packages/view`, `npm run publish:view`), which every language consumes from npm, and deploys the `l0000r` Cloud Run service (the Rust server in `crates/`): `npm run deploy -- l0000r` from the repo root. Unlike other languages' `spec/` (at their root), L0000's stays in `packages/core/spec`, because the published kernel ships it. Its TypeScript service `l0000` (`packages/api`) was retired on 2026-12-22 (A7), and its server is deleted. `languages/` is excluded from root jest and from every other service's deploy snapshot, so their releases don't install or ship it. See `languages/l0000/CLAUDE.md`. `languages/l0000`, `languages/l0003`, `languages/l0010`, `languages/l0013`, `languages/l0014`, `languages/l0174`, `languages/l0175`, `languages/l0176`, `languages/l0177`, `languages/l0178`, `languages/l0181`, `languages/l0183`, `languages/l0179`, `languages/l0180`, `languages/l0186`, `languages/l0182`, `languages/l0184` and `languages/l0185` each also hold a **Rust implementation** of their language beside the TypeScript one: a Cargo workspace (`Cargo.toml`, `crates/core`, `crates/server`) in the same directory as the npm `packages/`. `languages/l0000/crates` is the Rust kernel and server; the other two are a `Dialect` on it through Cargo path dependencies. `languages/l0013` has a third crate, `crates/capture`, for its headless-Chrome screenshot pipeline, `languages/l0176` signs and saves through policy and the broker (its `l0176r` service has neither configured, so its previews go out unsigned), and `languages/l0014` has `crates/worker`, a client for a Node worker that runs the JavaScript TransLaTeX library its test corpus needs (so its runtime image carries Node). Each Rust server releases to its own non-pinnable Cloud Run service (`l0000r`, `l0003r`, `l0010r`, `l0013r`, `l0014r`, `l0174r`, `l0175r`, `l0176r`, `l0177r`, `l0178r`, `l0181r`, `l0183r`, `l0179r`, `l0180r`, `l0186r`, `l0182r`, `l0184r`, `l0185r`; `npm run deploy -- l0000r`, `configs/Dockerfile.lNNNNr.yaml`) so it can be vetted before it replaces the TypeScript; production runs Rust for every one of these languages (plan Track A, complete 2026-11-04). The api's `BASE_URL_LNNNN` names `lNNNN.graffiticode.org`, which is mapped to `lNNNNr`. L0003, L0010, L0014, L0174, L0175, L0177–L0183, L0184 and L0186 are also interpreted (`INTERPRETER_LNNNN=on`, Track C; C1, C2 and C4 done; L0182 since 2026-12-03 under `interp-1`, with its stateful C4 design removed). Every TypeScript service is retired (A7): `l0000` and `l0176`, the last two, on 2026-12-22, once their pinned revisions were retired (IAM review Step 36); `l0000r` and `l0176r` are pinnable and keep their `r` while plans pin their revisions; L0184's Rust service has taken the plain name `l0184`, and the other `lNNNNr` renames are deferred (docs/graffiticode-interpreter-plan.md, Tracks A and C). Their static assets are built by the directory's own npm packages (`npm run rust:static`). See "The Rust implementation" in each directory's `CLAUDE.md`. `languages/l0176` (Learnosity) and the L0000-derived languages (`l0003`, `l0010`, `l0013`, `l0014`, `l0174`, `l0175`, `l0177`–`l0183`) moved in the same way, each with its own `lNNNN-run` runtime account; `languages/l0184` (charts, ECharts 6; replaces the basis-based L0173) and `languages/l0186` (FigJam boards with an SVG preview; replaces the basis-based L0172, drawn into FigJam by `../figma-plugin`) were created here, not moved; each language's `deploy.json` entry uses `include` so its snapshot is only its own directory and Dockerfile.

**TypeScript migration in progress** (notes: `docs/ts-migration-hotspots.md`). Packages whose `exports` point at `dist/` (so far: `common`, `auth`, `auth-client`, `policy`, `broker`) are loaded from their **compiled output** by every sibling, test and service, so run `npm run build` (or keep `npm run dev:build` watching) before tests, `typecheck`, or the dev servers. A stale or missing `dist/` means stale code.

**TypeScript mirrors and the differential test.** Every language keeps its TypeScript compiler as a test mirror of the Rust one (`docs/typescript-reference-compilers.md`; interpreter plan A6 is deprecated). `scripts/lang-differential.sh [lNNNN ...]` regenerates a language's conformance fixtures from the TypeScript, fails if they differ from the committed ones, and runs `crates/core`'s Rust tests against them; it runs in each language's `npm test` (`test:differential`) and in `.github/workflows/languages.yml` for every language a change touches (all of them when `languages/l0000` changes), after the mirror's own suite (`npm run test:mirror`; L0003 and L0010 have none). It needs `npm ci` in `languages/l0000` and in the language (and `npm run mirror:install`, i.e. `npm ci` in `packages/core`, where the mirror is its own npm project so the release image never installs it: every language's mirror is now, L0000's and L0176's included, and none of them has a TypeScript server any more), and refuses a stale install. A fixture difference is a language change: review it, then `npm run rust:fixtures` and commit.

### Running a single test
```bash
NODE_OPTIONS=--experimental-vm-modules jest path/to/file.spec.js
# For packages requiring emulators:
NODE_OPTIONS=--experimental-vm-modules firebase emulators:exec "jest path/to/file.spec.js"
```
Tests are colocated as `*.spec.js` next to the source. The `api` and `auth` suites run `jest --runInBand` under `firebase emulators:exec` (they share emulator state, so they cannot run in parallel); `auth-client` also runs under the emulator. `common`, `parser`, `policy` and `broker` need no emulator; `deploy` uses `node --test`, not jest.

CI (`.github/workflows/ci.yml`) runs jest per target from `scripts/test-targets.json`: `npm run test:unit` (no emulator) and `npm run test:ci:emulated` (all emulator targets in **one** `emulators:exec` session, invoking jest directly — not the per-package `npm test` scripts, which start their own emulator). Each target's skips are checked by `scripts/check-skips.js` against that target's `allowSkips`; any other skip fails, including env-gated suites like `broker/src/firestore.spec.js` that `describe.skip` without `FIRESTORE_EMULATOR_HOST`. Adding an intentional `it.skip` means adding it to the allowlist. The `compiled-*` groups run the same specs against the `tsc` output: `npm run build`, then `npm run test:compiled` (and `test:ci:compiled-emulated`) copy each package's `dist/` plus its specs into `packages/<name>/.compiled-test/` (gitignored, ignored by source runs) and run jest there with that mirror's config. `npm run typecheck` checks sources and specs against the per-package `TS-MIGRATE` budgets in `scripts/ts-migrate-budget.json`; `npm run build:clean` and `node scripts/compare-emit.js --base <ref>` support the build/conversion PRs (see `docs/ts-migration-hotspots.md`).

### Deployment (Google Cloud Run)

Releases go through the workspace CLI (`npm run deploy -- <service>`; `deploy.json` owns service configuration). The full workflow — plan, release, rollback, the l0000 upgrade-and-deploy script — is in the `deploy` skill (`.claude/skills/deploy/SKILL.md`). Always:
- `gcp:<service>:build` and `gcp:<service>:deploy` are compatibility aliases to the same complete release command. Do not chain them.
- A `deploy.json` entry with a `blocked` field refuses to deploy until it is removed; the IAM/data-boundary state is in `docs/capability-policy-iam-review.md`.
- The CLI does not provision infrastructure, change invocation IAM, or publish packages.

## Architecture Overview

Graffiticode is a platform for compilers as a service. The system consists of:

**@graffiticode/api** - API Gateway that handles code compilation requests and task management. Routes compile requests to language-specific compilers, stores results in Firestore.

**@graffiticode/auth** - Authentication service using Sign In With Ethereum (SIWE). Issues JWT access tokens and refresh tokens. Validates Ethereum signatures for user authentication.

**@graffiticode/auth-client** - Client library for authenticating with the auth service.

**@graffiticode/parser** - Core parser that converts Graffiticode language syntax into ASTs. Used by the API for parsing user code before compilation.

**@graffiticode/common** - Shared utilities: error handling, HTTP helpers, parser utilities. Also `@graffiticode/common/protected-registry`, the authoritative manifest of protected functions (lang → fn → allowed broker operations); changes to it are security changes and must bump `REGISTRY_VERSION`.

**@graffiticode/policy** / **@graffiticode/broker** - Capability policy for compiler functions that act on an external API (e.g. Learnosity) through a user's connection. Policy decides and mints tokens (invocation, per-compile snapshot/session, per-operation execution token; see the header of `packages/policy/src/policy.js`). The broker executes one named operation per execution token, re-checking the registry, args digest, replay (`jti`) and claiming a write receipt before the provider call so retries never re-execute (`packages/broker/src/broker.js`). Neither trusts a compiler or a language override to define authority.

### The task/compile domain model (read this before touching the API)

A **task** is `{ lang, code }`. Posting a task hashes it to a stable `id` and stores it (`POST /task` → `{ id }`; `POST /tasks` for batches). Compiles map a task `id` to data and are **idempotent and cached** — a given `id` always yields the same data.

Tasks compose into **pipelines** written as `id0+id1+id2`, compiled **right to left**: the tail's output `data` is fed as input `data` to the next task left of it. The ultimate head is often the live client form state, forming a compiler(Controller)→data(Model)→form(View) loop.

Two compile entry points in the API:
- `GET /data?id=<taskID>` — resolves a taskID (possibly a pipeline) to data.
- `POST /compile { id, data }` — creates a task from `data`, prepends it to `id`, and delegates to the `GET /data` handler.

The API does not compile code itself: for each task it resolves the language's base URL and delegates to that language server's own `POST /compile { code, data }`, which returns `{ status, data | error }`.

### Language-server dispatch

Languages are external HTTP compilers (e.g. `L0002`, `L0166`), referenced by numeric id (`0002`) or `L`-prefixed. `packages/api/src/lang/base-url.js` resolves a language's base URL in this precedence order:
1. **Per-user override** (`getOverrideBaseUrl({ uid, lang })`) — pins one tester to a specific language-server revision; overrides are memoized with a short TTL and managed via the `lang-override` route/storage.
2. `BASE_URL_<LANG>` **env var** (e.g. `BASE_URL_L0002`).
3. **Config** host/port (`localhost` → `http`, otherwise `https`).

`packages/api/src/lang/` also handles asset fetching (`get-asset.js`, 404 on missing asset) and health checks (`ping-lang.js`). Routes are assembled in `packages/api/src/routes/index.js`; the `/form` route serves language front-end forms.

### Auth service

`@graffiticode/auth` supports **Sign In With Ethereum (SIWE)** for interactive login and **API keys + OAuth** for programmatic access (see `packages/auth/src/routes/` and `services/`). It issues JWT access tokens + refresh tokens; the API validates these against `AUTH_URL`.

### Key Integration Points

- API validates JWT tokens against auth service (`AUTH_URL` env var; local default `http://127.0.0.1:4100`).
- API dev server runs on port 3100, auth on 4100, the console client on 3000.
- Parser integrates with language lexicons loaded from API's lang module.
- All server packages use Firebase Admin SDK; development uses Firebase emulators (Firestore 8080, Auth 9099). Firestore access rules live in `firestore.rules`; indexes in `firestore.indexes.json`.
- Tests require the `--experimental-vm-modules` flag for ES module support.
