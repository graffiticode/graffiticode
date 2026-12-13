# Error handling: close-out (2026-12-04)

This closes out the [error handling design proposal](error-handling-design-proposal.md). It maps each acceptance criterion to the tests that hold it and to the production releases that carry it. It also lists what remains: compatibility adapters, follow-ups and external blockers.

Repository references:
- **gc:** graffiticode at `c9ed8ed6` (API release) or later `main`.
- **app:** graffiticode-app at `2013ccc4`, the console, OpenAPI and MCP release.

Test paths were checked on each repository's `main`. Anything not verified is marked **(unverified)**.

## What shipped

| Step | Pull requests | Released as |
|---|---|---|
| 1. Fix correctness | gc#490 (1a, failed compiles never stored or served), gc#512 (1b, blocking stage failures), gc#492 (1c, definite refusals kept) | API (current: `api-rmx88rwh1-fbf8ef`) |
| 2. Shared fields | gc#495, gc#497 (2a, shared table and `recoveryFor`), gc#498 (2b, public fields), gc#500 (2c, Rust public errors), gc#501 (2d, position conformance), gc#502 (2e, request deadline), gc#504 (2f, durable command failure reasons), gc#505 | API, Policy, Broker; Rust fleet (2c, see below) |
| 3. Through clients | app#147 (3a), app#148 (3b), app#150 (3c, MCP), app#153 (3d, console), app#151 (3e, repair gate), app#161, app#162; MCP restore/versions app#163–#167 | console, OpenAPI, MCP |
| 4. Consolidate | gc#522 (4a), app#169 (4b), gc#523 (4c), gc#526 + app#170 (4d); plan and inventory gc#521 | API `api-rmx88rwh1-fbf8ef`; app at `2013ccc4` |
| Queued with the plan | gc#518 (definite-not-sent), gc#516 + parser 1.11.2 + gc#519 + app#168 (parser list positions), gc#509 + gc#517 (#503 flakes) | API; app; Rust fleet (fixtures) |

### Production revisions (2026-12-04)

| Service | Revision | Source | Rollback target | Receipts and evidence |
|---|---|---|---|---|
| api | `api-rmx88rwh1-fbf8ef` | gc `c9ed8ed6` | `api-rmx7yp0uu-0e6535` | release worktree `.gc-deploy/` (implementer evidence; owner's independent verification saved beside it) |
| console | `console-rmx87o535-c9c1bc` | app `2013ccc4` | `console-rmx7yusmp-a0b67d` | app release worktree `.gc-deploy/` (evidence `reviewedAt` corrected by the owner; original preserved) |
| openapi | `openapi-service-rmx88j617-2f2fc1` | app `2013ccc4` | `openapi-service-rmx5eb7dv-dd2879` | same |
| mcp | `mcp-service-rmx887c3g-ac5d6a` | app `2013ccc4` | `mcp-service-rmx6u4g7h-85b14e` | same; `MCP_ITEM_VERSIONS=on`, `MCP_ITEM_FAILURE=on` |
| Rust fleet (19 services) | released from gc `340bfe7f` (gc#525), which contains 2c (`875c4ec8`); l0187 from `c9ed8ed6` | another session | each service's previous revision | **Retrospective:** the owner's audit matched all 19 live image digests to successful builds and passed 19/19 live error-envelope checks. It is saved beside the receipts. The original fleet promotion and parity records were not recovered. |

`l0176r-drive` is still on its pre-2c revision (`l0176r-drive-rmwgzicgi-ac4468`).

## Acceptance criteria

**1. A definite permission refusal keeps its reason and category through each supported interface, and is never labelled a lost response.**
- **Tests:**
  - gc `packages/api/src/w4.spec.js` and `packages/api/src/commands/bridge.spec.js` (1c: "a compiler's refusal keeps its reason");
  - gc `packages/api/src/system-signing.spec.js` (1c: "a refusal is L0176's answer, not a lost one");
  - gc `packages/api/src/publication.spec.js` (policy reason relayed with its category);
  - app `tests/baseline/error-fields.test.ts` (GraphQL and REST public fields);
  - app `tests/baseline/data-request-failures.test.ts` (REST data routes, explicit upstream category kept, 429/404);
  - app `packages/mcp-server/tests/structured-error.test.ts`.
- **Production:** the API probes after `api-rmx88rwh1-fbf8ef`'s promotion (unknown command: 404 with category and public fields). Console probe "resolver error carries public fields (app#161)".

**2. Temporary failures are excluded from cached results and get `no-store`, including when an older failed entry exists.**
- **Tests:**
  - gc `packages/api/src/routes/data.spec.js` "never holds a failed compile";
  - gc `packages/api/src/data.spec.js` "leaves a stored failure in place when it fails again" and "still makes `cache: false` no-store…".
- **Production:** API probe "a failing compile answers its positioned diagnostic with no-store", and the chain probe "failing chain: no stored compile", both before and after promotion.

**3. Blocking stage failures stop later ordinary stages without losing diagnostics or prior effects. Data with blocking errors cannot trigger dependent recipe generation or caching.**
- **Tests:**
  - gc `packages/api/src/data.spec.js`: "stops a chain at its tail's failure…", "stops at a middle stage's failure: the head never compiles", "lets warnings and notes through: only a blocking error stops the chain", "never reaches the next stage's input";
  - app `tests/baseline/repair-gate.test.ts` and `packages/core/test/repair-gate.test.ts` (blocking diagnostics gate repair);
  - app `packages/core/test/spec-compiled-data.test.ts` (blocking compile diagnostics prevent spec generation; the versioned cache cannot serve a pre-gate spec).
- **Production:** chain probe "failing chain: no stored compile; control chain: stored".

**4. Lost responses never manufacture outcomes or authorize fresh executions. Deadline, cancellation and lease-loss tests preserve execution authority and avoid duplicate effects.**
- **Tests:**
  - gc `packages/api/src/commands/worker.spec.js`: "the lease expires while the stage request is open; the takeover finishes it, and the late answer finishes nothing", "refuses a stale owner's record…", "exit-after-write…no repeated write", "is uncertain when the write's receipt was claimed with no outcome and the answer was lost", "leaves a lost answer with its expansion open pending…";
  - gc `packages/api/src/lang/compile.spec.js` (deadline and reset handling: "is a reset on a call that may act, never sent again"; gc#518 not-sent cases);
  - gc `packages/api/src/deadline.spec.js` (2e budget);
  - gc `packages/api/src/w4.spec.js` (gc#522: a lost pinned compile recovers as `reconcile`, or as a read when nothing could act);
  - gc `packages/api/src/routes/command.spec.js` "never tells a failed command's caller to send the same key again".
- **Definite-not-sent (gc#518):** "not sent" is only established before transport. A body's own `notSent` is ignored.

**5. Source errors, warnings, incomplete designs, outages and compiler-output failures reach their intended recovery paths. Changing message wording does not change recovery behavior.**
- **Tests:**
  - app `packages/core/test/compile-problems.test.ts`;
  - app `packages/core/test/failure-table.test.ts` (the 37 shared fixtures reproduced, cross-category status parity, generation aliases);
  - app `packages/console/src/lib/write-errors.test.ts` (an outcome decides over message wording; terminal outcomes are never retried with the same key);
  - app `tests/baseline/write-outcome.test.ts` (outcome through GraphQL and OpenAPI, the console's own selection);
  - gc `scripts/test/failures-inventory.test.js`;
  - gc `packages/common/src/failures.spec.ts` (`recoveryFor`, `statusFor`).
- **Scope:** wording is independent for every record that authoritative evidence covers. Unresolved records retain the compatibility heuristics and limitations described under *Compatibility adapters*.

**6. TypeScript and Rust produce compatible public errors and diagnostic positions, including non-ASCII source.**
- **Tests:**
  - gc `scripts/test/public-error-fixtures.test.js`;
  - gc `scripts/test/rust-failure-table.test.js` (generated-table drift);
  - gc `languages/l0000/crates/core/tests/public_errors.rs`;
  - gc `languages/l0000/crates/core/tests/positions.rs` with `tests/conformance/positions.json`, regenerated with parser 1.11.2 in gc#519;
  - gc `packages/parser/src/positions.spec.js` (UTF-16, exclusive `to`, first/middle/last, nested, non-ASCII, LF/CRLF).
- **Production:**
  - l0000 language parity on the regenerated corpus, 2026-12-04: 369 cases compared, 0 different outside allow rules. The tool's only failing check was `/form`'s bundle hash, from the TypeScript service last built 2026-11-05.
  - The owner's 19/19 live error-envelope checks of the Rust fleet.
- **Approved distinction:** Rust's runtime positions are kept, and TypeScript's `-1` is legacy.

**7. Malformed responses, unknown fields, exceptions and cause chains cannot expose credentials or raw payloads through public responses or ordinary logs.**
- **Tests:**
  - sentinel tests in gc `packages/common/src/public-error.spec.ts`, `packages/api/src/lang/compile.spec.js`, `packages/api/src/commands/worker.spec.js`, `packages/api/src/routes/command.spec.js`, `packages/policy/src/command-records.spec.ts`;
  - app `packages/core/test/public-error.test.ts`, `tests/baseline/error-fields.test.ts`, `tests/baseline/data-request-failures.test.ts`, `tests/baseline/write-outcome.test.ts`;
  - gc `packages/api/src/lang/compile.spec.js` "logs only allowlisted fields, never the body".
- **Production:** API probes "a body the preview parser rejects: 400 malformed, requestRef = X-Request-Id, no-store" and "a body the general parser rejects still names its request".

## Delivered scope and follow-ups (step 4)

**Delivered:**
- the recorded write outcome through both writers, the outbox, reconciliation, GraphQL and OpenAPI (app#169);
- shared `statusFor` and `diagnosticFor` (gc#523; a relayed `rate-limited` refusal is 429);
- the app's failure table generated from common's `failures.json`, pinned and parity-tested (app#170, refreshed from gc#526);
- generation failures carry canonical reasons through explicit aliases, with public codes, messages and `retryable` unchanged.

**Follow-ups, resolved (2026-12-04):**
- **The api error envelope** (`routes/utils.js`) stays separate by decision, because its wire shape differs from `common/http`'s. Only the semantics are shared. No change is planned.
- **Typed `getSpec` errors:** resolved in graffiticode-app (the companion PR). Core throws typed errors, openapi maps them from their extensions instead of the message, and MCP `get_spec` errors gain the structured reason line and `_meta`.
- **`artifact-storage-unavailable`'s recovery** is now in the shared table (`retry-same-key`). `data.js` reads it through `recoveryFor`, still only with an idempotency key.
- **Pre-existing: a malformed JSON body** on the general body parser (for example `POST /compile`) now answers 400 `body must be JSON` (malformed), not 500. A body over the limit is 413, and other parser client errors keep their own status.
- **Historical generation code `out_of_scope`** now has a canonical reason, `out-of-scope` (malformed, no recovery). graffiticode-app maps the code to it. The 3 `out_of_scope` records backfilled in 4e were given the reason on 2026-12-04 at 21:19:51Z. The run was a guarded, transactional update pinned to graffiticode-app `85903df`. It wrote only `generationFailure.reason` and required each record to match exactly what 4e wrote. It reported 3/3 updated, and its read-back verification passed. The report is `.gc-deploy/step4e-oos/applied.json` in the app checkout.

## Compatibility adapters still in place

- **Legacy write reader** (app `packages/core/src/lib/write-errors.ts`, `legacyWriteProblem`): records with no valid outcome and no recovery are read from the message. Unknown messages offer no Retry; recognized `policy-unavailable` and `preflight-unavailable` messages still use their shared retry rule. Partial and uncertain messages offer no same-key Retry. These compatibility heuristics are not authoritative execution evidence; missing idempotency keys cannot be backfilled or reconciled.
- **Legacy generation-error reader:** items with `generationError` but no `generationFailure`. After the 4e backfill, 100 such items remain, all without a generation-job reference, so no authoritative evidence can resolve them.
- **The app's vendored failure table** (`packages/core/src/failure-table/`): pinned to gc `b111c5bb` and refreshed by its vendor script. It is a mirror, not a second source.

## 4e backfill: applied (2026-12-04)

- **Approval:** the owner approved seven conditional updates against manifest sha256 `e7fb39fc2d3067f983d610e43c430d98c90718fce36aaa730cc9542b9401741a`. A final read-only check found 7 eligible and 0 changed.
- **Run:** `gc-step4e-backfill.mts --apply`, pinned to graffiticode-app `2013ccc4`, at 2026-12-04T15:34:15Z.
  - Each update ran in a transaction that re-checked the item and its generation job.
  - Each wrote only `generationFailure`, built by the app's `generationFailureOf`.
  - **7/7 updated**, and the script's read-back verification passed.
  - The report is `.gc-deploy/step4e/applied.json` in the app release worktree.
  - Of the 7: 4 are `generation_failed`, with reason `generation-failed`. 3 are historical `out_of_scope` codes, with no registered reason. All have recovery `none` and `retryable: false`.
- **Independent read-only re-scan after the run:**
  - Items with `generationError` but no `generationFailure`: 107 → 100. None of the 100 has a job reference.
  - Items with `generationFailure`: 0 → 7.
  - Failed `lastWrite` records: still 3. All are message-only with no idempotency key, and untouched.
- **Unresolved:** 103 records (100 generation errors and 3 writes) stay unchanged. The legacy readers handle them conservatively.

## Not covered here

- **C4:** retired in work by another session (gc#506 and related PRs).
- **ChatGPT optional OAuth sign-in:** not error-handling work. It is tracked separately in graffiticode-app#173.

## Excluded

- **Manual ChatGPT app submission** is explicitly excluded from this plan.
