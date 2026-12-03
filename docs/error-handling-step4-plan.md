# Error handling, step 4: consolidation plan

Step 4 of the [design proposal](error-handling-design-proposal.md): "remove duplicate translators and message parsing after compatibility checks pass." The audit behind this plan is in [evidence/error-handling-step4/inventory-2026-12-03.md](evidence/error-handling-step4/inventory-2026-12-03.md). Its references are to graffiticode `9a127062` and graffiticode-app `5bae078`.

Each slice is its own PR. Merges, releases and production backfill writes each need separate approval. Published MCP schemas stay compatible throughout. Fields are added as optional and none are removed. Where a schema has `additionalProperties: false`, a new field is published before it is emitted. The interface projections (HTTP status and body, GraphQL extensions, OpenAPI problem fields, MCP structured errors) stay where they are. Only the meaning underneath them moves into `@graffiticode/common`.

## What the audit found

1. **Partial and pending writes are told apart by message text.**
   - Both recorded outcomes recover as `read-existing` (common `failures.ts` `RECORDED_STATE_RECOVERY`), so only the message ("the command is partial…", written by the api bridge and rebuilt in app `core/src/writes.ts`) keeps them apart.
   - The app's `saysPartial` (`core/src/lib/write-errors.ts`) parses that text. The result decides the wording shown, and whether a save can be checked (`isCheckableWrite`), which feeds GraphQL `ItemWrite.checkable`, OpenAPI `last_write.checkable` and `reconcileItemWrite`.
   - The authoritative outcome is in hand and dropped:
     - `sendWriteOutcome` has `answer.outcome`;
     - `sendCompile` ignores the bridge envelope's `command.outcome`;
     - `LastWrite` in Firestore, GraphQL `ItemWrite`, OpenAPI `last_write` and the effects outbox have no outcome field.
2. **One defect.** A lost legacy-protocol compile from a stage that may have acted reported an uncertain effect but recovery `read-existing`. The app showed it as "hasn't finished yet" and could not check it. It is fixed separately, ahead of this plan (slice 4a).
3. **Duplicated semantics.**
   - **The same diagnostic helper, five times:** api `data.js`, `commands/bridge.js`, `commands/dispatch.js` and `read.js`, plus a fifth copy in C4's `assignment-exchange.js` that lacks the public fields.
   - **The category→status table, five times:** api `routes/command.js`, `routes/continuations.js`, `routes/preview.js`, openapi `errors.ts`, and common. None of the copies applies per-reason status overrides.
   - **The api's error envelope** (`routes/utils.js`) is a separate implementation of `common/http`.
4. **Recovery decided outside `recoveryFor`:**
   - api `data.js` (artifact storage);
   - app `ConnectionRefusedError`, `task-api.ts` fallbacks and `repair-gate.ts`;
   - generation jobs' own code set and `retryable` flags;
   - the app's legacy retry flags, which disagree with common for `token-expiring`, `language-override-refused` and `revision-not-approved`.
5. **Other message parsing (app):**
   - openapi `console.ts`, which reads GraphQL message text although structured extensions exist;
   - openapi `errors.ts`, `items.ts` and `writes.ts`;
   - `isLanguageOfflineError`;
   - the `vr.unavailable` regexes in `core/src/lib/api.ts`.
6. **Legacy records:**
   - every item `lastWrite`, which has no outcome; those written before 3a have only a message;
   - `generationError` without `generationFailure`;
   - Policy commands finished before 2f, which have no `failure`/`pendingReason`.
7. **Guards present:** additive public fields, `requestRef`, `no-store`, the unknown-reason inventory, sentinel leak tests, Rust parity, and the MCP published-schema snapshots. **Missing:**
   - a parity check between the app's copy of the failure table and common's;
   - any check on the status-table copies;
   - a test for the lost legacy compile (added in 4a);
   - GraphQL/OpenAPI parity for `last_write`.

## Slices

**4a. Lost legacy compile: recovery matches its effect** (graffiticode, api). **Merged, unreleased:** graffiticode#522.
- A pinned stage's lost answer that may have acted recovers as `reconcile` (recorded state `uncertain`).
- One that could do nothing is a read: `retry-same-key`.
- Pinned in `w4.spec.js`.

**4b. Carry the recorded outcome** (graffiticode-app). **Merged, unreleased:** graffiticode-app#169. A terminal outcome (`failed`, `completed`) decides first, whatever the recovery; a legacy-protocol save stores no outcome (owner decision: only an outcome authoritative for the execution whose answer is recorded).
- Store `outcome` (`completed | partial | uncertain | failed | pending`) on `LastWrite` from `answer.outcome` and from the bridge envelope's `command.outcome`.
- Expose it as optional `ItemWrite.outcome` (GraphQL) and `last_write.outcome` (OpenAPI). OpenAPI also gains the `reason` and `recovery` its GraphQL counterpart has.
- `describeWriteProblem` and `isCheckableWrite` decide from `outcome` when it is present. `saysPartial` remains only in the reader for records without it.
- Tests:
  - a partial save whose message lacks the word, and a pending save whose message contains it, are each handled by their outcome;
  - GraphQL/OpenAPI `last_write` parity;
  - MCP schemas and snapshots unchanged: MCP exposes no write state, and nothing new is emitted;
  - sentinel leak tests extended to the new field.

**4c. One set of shared builders** (graffiticode: common and api). **Merged, unreleased:** graffiticode#523.
- Add to common:
  - `statusFor(reason, category)`, applying per-reason overrides;
  - one diagnostic builder that takes an explicit `operation` / `recordedState`.
- Replace the four api diagnostic copies and the api status tables with these.
- **Delivered scope:** the api error envelope (`routes/utils.js`) **stayed separate**, because its wire shape differs from `common/http`'s; only the semantics are shared. One status change was approved: a relayed `rate-limited` refusal is 429, not 503.
- The C4 code (`assignment-exchange.js`, `routes/continuations.js`) is retired by graffiticode#506. It is deleted in its own retirement change rather than converted here; until then a test pins that it is unreachable while C4 is inactive.
- Behavior is pinned by the existing additive-field, `requestRef`, `no-store` and sentinel specs. Any status or recovery that changes is listed in the PR.

**4d. The app's table comes from common** (graffiticode-app). **Merged, unreleased:** graffiticode-app#170, with the canonical generation reasons registered in graffiticode#526. The vendored `failures.json` and shared fixtures are pinned to graffiticode `b111c5bb`.
- Generate the app's copy of the failure table from common's `failures.json`, the file the Rust kernel already reads, with a parity test.
- Replace the openapi `errors.ts` status table with `statusFor`.
- Retire the legacy retry flags in favor of `recoveryFor`.
- **Follow-ups, not delivered in 4d:**
  - typed `getSpec` errors, after which openapi's `console.ts` message adapters can go (this changes MCP `get_spec` error output, so it is a separate change);
  - consolidating `artifact-storage-unavailable`'s recovery into the shared table instead of `data.js`.
- Also delivered: the app's command readers read a 429 or 404 body, so reason and recovery survive; OpenAPI declares 429 on the data routes.

**4e. Legacy records: backfill, then retire the reader** (graffiticode-app script; production run approved separately).
- **Inventory (read-only):** count `lastWrite` records without `outcome`, and items with `generationError` but no `generationFailure`.
- **Script:** resumable, conditional and dry-run by default. Each write is a conditional update on a record's current state, so it never overwrites a newer write. It derives from execution records only:
  - **command saves:** `commandId = "c:" + sha256([uid, idempotencyKey])` (api `commands/dispatch.js`) leads to the Policy command's `status`;
  - **legacy-protocol saves:** `idempotency-keys` → `invocations` → Broker `receipts`;
  - **failed generations:** `generation-jobs/{id}.dispatch.failure`.
- **Unknown stays unknown:** any save, of any age, whose evidence is missing, expired or contradictory is left as is. That includes a save with no `idempotencyKey`. The legacy reader keeps handling it, conservatively: it is never shown as completed or safe to retry.
- **Order:**
  1. dry run, with counts and a sample for review;
  2. approval;
  3. the run;
  4. a verification read;
  5. semantic message parsing is retired only after verified coverage, or with a safe fallback for unknown records.

## Decisions (owner, 2026-12-03)

1. **Partial recovery.** `partial` stays `read-existing`, with the authoritative `outcome` beside it.
   - It is carried through both writers (the bridge's compile path and the command path), the effects outbox, reconciliation, GraphQL and OpenAPI.
   - A validated `outcome` overrides message wording.
2. **Stored category.** A valid stored category is preserved, and a reclassification applies to new records only. A category alone never authorizes recovery.
3. **One table.** Consumers use the generated `failures.json`, pinned to its source commit and hash, with the shared fixtures included. CI verifies parity, recovery behavior included. It must not depend on a neighboring checkout, and the check must not be skippable.
4. **Generation failures join the shared vocabulary.**
   - Explicit aliases map them to registered reasons.
   - Existing public codes, messages and `retryable` values are preserved; the canonical reason is carried separately.
   - A terminal generation failure keeps no automatic retry. Starting another generation stays a separate action.
5. **Backfill from authoritative execution evidence.**
   - **Correction:** W5 is not the legacy reader's cutoff. Missing, expired or contradictory evidence can affect newer records too.
   - Every unresolved record, of any age, keeps conservative handling.
   - Semantic message parsing is retired only after verified coverage, or with a safe fallback for unknown records.

## Compatibility requirements (owner, 2026-12-03)

- **MCP fields.** Where an existing published schema has `additionalProperties: false`, an optional field is still published before it is emitted. Being optional is not enough.
- **Builders.** Consolidating the builders preserves each endpoint's wire shape and every explicit upstream classification. Any intended status or recovery change is listed in the PR for review.

## Acceptance for step 4

- No behavior that decides recovery, checkability or retry depends on message text for any record that authoritative evidence covers, whatever its age. A record the evidence doesn't resolve keeps conservative handling: it is never shown as completed or as safe to retry.
- Each consumer's copy of the failure table is generated from common's and parity-tested.
- Unchanged public fields, safe recovery, request references, `no-store`, unknown reasons and sentinel leak protection, each covered by its existing guard.
- Published MCP schemas compatible: the snapshot test passes. A new field, optional or not, is published before it is emitted wherever a schema has `additionalProperties: false`. An optional field alone does not establish compatibility.
- The legacy adapter is removed only after the backfill is approved, run and verified, and compatibility tests permit it. What remains is listed in the close-out (step 7).
