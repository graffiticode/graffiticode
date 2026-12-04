# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Development Commands

### Running the application
```bash
# Start development server with Firebase emulator
npm run dev

# Start production server
npm start
```

### Testing
```bash
# Run tests with Firebase emulator
npm test

# Run tests with coverage
npm run coverage
```

### Linting
```bash
# Lint code
npm run lint

# Lint and automatically fix issues
npm run lint:fix
```

### Deployment
```bash
# Deploy API to Cloud Run (run from repo root ~/work/graffiticode/graffiticode)
npm run gcp:api:build
```

## Architecture Overview

This is the Graffiticode API Gateway - a service that acts as the central compilation and task management system for the Graffiticode ecosystem.

### Core Components

1. **Express App Structure** (`src/app.js`): The main application creates an Express server with:
   - Authentication middleware using JWT tokens validated against an auth service
   - Multiple route handlers for different API endpoints
   - Firebase Firestore for data persistence
   - Error handling middleware

2. **Route Handlers** (`src/routes/`):
   - `/compile` - Handles code compilation requests
   - `/task`, `/tasks` - Task creation and management
   - `/data` - Data API operations  
   - `/lang`, `/L*` - Language-specific endpoints
   - `/form` - Form-related operations
   - `/config` - Configuration management

3. **Storage Layer** (`src/storage/`):
   - Uses Firebase Admin SDK for Firestore operations
   - `compileStorer` - Stores and retrieves compilation results
   - `taskStorer` - Manages task persistence

4. **Language Compilation** (`src/lang/`):
   - Handles language-specific compilation logic
   - Integrates with external compiler services

5. **Authentication** (`src/auth.js`):
   - JWT token validation
   - Integration with external auth service (configured via AUTH_URL environment variable)

## Errors and recovery (error handling proposal; see docs/error-handling-closeout.md)

- **Shared vocabulary.** Gateway-created failure diagnostics use `@graffiticode/common`'s failure table for `reason`, `category` and `recovery`. HTTP error envelopes add `requestRef`; individual compile diagnostics do not all carry it. Language-provided source diagnostics keep their existing shape.
  - Routes that map a refusal classification to an HTTP status use `statusFor(reason, category)` (common `failures.ts`). A reason's own status, such as `rate-limited` 429 or `command-not-found` 404, applies only while the category is still the reason's own; an explicit upstream category otherwise decides.
  - Diagnostics are built by `diagnosticFor` (common `public-error.ts`), with the call's `operation` or `recordedState` when known.
- **Recovery** comes from `recoveryFor`: a recorded state decides first (`uncertain` → `reconcile`; `partial`, `completed` and `pending` → `read-existing`).
  - A **failed** record is never told `retry-same-key`, because its key now names a finished command.
- **Language calls** (`src/lang/compile.js`):
  - **`compile-not-sent`:** only when no attempt reached the transport, for example when the request's budget was gone. The client strips any `notSent` an answer's body claims.
  - **Lost answer (`compile-response-lost`):** any failure after dispatch, a 5xx included. A pinned stage that may have acted reports an uncertain effect and recovers as `reconcile`; one that could do nothing is a read.
  - **Refusal (`compile-refused`):** a 4xx keeps the language's reason and category.

## Important Configuration

- **Environment Variables**:
  - `PORT` - Server port (default: 3100)
  - `AUTH_URL` - Authentication service URL
  - `LOCAL_COMPILES` - Enable local compilation mode
  - `FIRESTORE_EMULATOR_HOST` - Firebase emulator host for development
  - `CONFIG` - Path to config file (default: `config/config.json`)
  - `COMPILE_GENERATION_L0158` - The active L0158 compile generation (`src/generation.js`). Unset (the default), it is inert. Set, `/form` sends L0158 items to L0176's form with `generation=<value>` on their data URL, and `GET /data?generation=<value>` reads and writes `compiles/{id}@{value}`; any other value is a 400
  - `COMPILE_GENERATION_LNNNN` (any language but L0158) - A per-language switch generation (`src/generation.js`, interpreter plan P2). Unset (the default), it is inert. Set, every compile whose chain contains that language reads and writes `compiles/{id}@L{lang}={value}` (one suffix per language with a generation, in language order), unrequested. A routing switch (`BASE_URL_LNNNN`) sets it so the previous implementation's cached results are never served; restoring the previous value on rollback restores the previous namespace
  - `INTERPRETER_LNNNN` (interpreter plan B3, `src/interpret.js`) - `on` interprets that language's stages: its Rust service compiles the task to a model (`POST /compile` with `form: "model"`) and `POST /interpret` evaluates it against the upstream stage's envelope, in `present` mode at the head and `evaluate` below it. It is honored only for a language declared `interpreter` in `@graffiticode/common/interpreter-manifest` (none is yet), and never for a compile through a connection. Unset or `off` (the default), the stage goes through the legacy adapter, today's `POST /compile`. A chain with an interpreted stage never reads or writes `compiles/` and is answered `no-store`; its stages use the stage cache, `stage-results/{key}` (`src/storage/stage-results.js`), keyed by model digest, interpreter revision, options, generation, mode, caller and input, and holding only `immutable`/`shared` results for `immutable`/`shared` input. Turning it on or off always moves that language's `COMPILE_GENERATION_LNNNN`. Firestore's TTL policy on `stage-results.ttl` is set up by hand
  - `GET /data?evidence=generations` (opt-in) adds `evidence`, one entry per id in order: `{ id, source, generations?, generation?, cache?, override? }`. `source` is `compile` (with `generations`, the chain's switch generations from the snapshot the request took at its start, the same one that keyed its compile store and stage cache, however late it finishes; `cache: "hit"` when answered from that store; `generation` when L0158's was requested), `publication` or `connection` (stored artifacts, never labelled with the current generations), `command` (a command bridge answer: a recorded command result or its refusal, with nothing else attached), or `none`. `override: true` marks a result routed through the caller's language override. The data is identical with or without it, and such an answer is always `no-store`. Any other value is a 400
  - (B4) `/form` puts the chain's switch generations on the data URL it hands the View (`generations=@L0184=rust-1…`, `languageGenerationSuffix`), and the View carries it onto its `/data` load. A chain with an interpreted stage is held as immutable only when that parameter names the current generations; otherwise `no-store`. `/data` adds `refreshAt` (ISO time) beside `data` when the result expires

- **ESLint Configuration**: Uses parent `.eslintrc.cjs` with:
  - Standard style guide
  - ES2022 features
  - Required double quotes and semicolons
  - Import extensions required
  - No CommonJS modules (ES modules only)

## Testing Approach

- Uses Jest with Firebase emulators for integration testing
- Test files are co-located with source files (*.spec.js pattern)
- Firebase emulator automatically starts when running tests
- Tests run in band (sequentially) to avoid conflicts