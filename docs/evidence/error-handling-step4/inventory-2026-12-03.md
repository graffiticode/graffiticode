# Error-handling step 4: consolidation inventory

Read-only audit, 2026-12-03.

- graffiticode at origin/main `9a127062`. Paths marked **gc:** are relative to that repository.
- graffiticode-app at origin/main `5bae078`. Paths marked **app:** are relative to that repository.

I edited nothing, ran no tests and queried no Firestore. Where a point is inference rather than read code, it is marked **(inferred)**.

## 0. The shared source of truth

- **The tables (gc:packages/common/src/failures.ts):**
  - `REASON_CATEGORIES` (26–249)
  - `RECOVERY_ACTIONS` (255)
  - `STATUS_FOR_CATEGORY` (296)
  - `SPEC_EXTRAS` (303–327): only 17 reasons carry a recovery or status rule; every other reason gets `none`.
  - `RECORDED_STATE_RECOVERY` (355–360): `partial`, `completed` and `pending` all map to **read-existing**, and `uncertain` maps to reconcile.
  - `recoveryFor` (369–384), `classify` (409), `categoryForStatus` (418).
- **The public shape (gc:packages/common/src/public-error.ts):** `toPublicError` (80), `withPublicFields` (129, which never adds `retryable`), `diagnosticFields` (142).
- **Base error class (gc:packages/common/src/failure-error.ts):** `FailureError` and `wrap`.
- **Rust port (gc:languages/l0000/crates/core/src/public_error.rs):** it reads the generated `failures.json` (made by gc:scripts/export-failure-table.js). `recovery_for` (130–152) matches the TypeScript version, including the rule from the #518 review that a failed record's retry-same-key becomes none. Parity is checked by gc:scripts/test/rust-failure-table.test.js and public-error-fixtures.test.js.
- **graffiticode-app does not depend on common.** It mirrors only the shapes, by hand, in app:packages/core/src/lib/public-error.ts:
  - `RECOVERY_ACTIONS` (11), `FAILURE_CATEGORIES` (25), `categoryForStatus` (50).
  - The reason regex (32), which repeats `isRecordableReason`.
  - It has no reason table, so the app cannot classify or decide recovery by itself. It can only check and carry what the api sent.

## 1. Duplicate normalization (error → reason/category/status/recovery/retryable/message)

| # | Location | What it does | Verdict |
|---|---|---|---|
| 1.1 | gc:packages/api/src/data.js:35 `failedWith` | diagnostic `{message,code,category,...diagnosticFields}` | Projection (compile diagnostic). Calls `diagnosticFields` with **no operation or recordedState**, so `compile-response-lost` on a write chain becomes read-existing. Same helper shape as 1.2–1.4. |
| 1.2 | gc:packages/api/src/commands/bridge.js:139 `failure` | same as 1.1, plus `recordedState` | Duplicate of 1.1 with one extra argument. Merge. |
| 1.3 | gc:packages/api/src/commands/dispatch.js:22–25 `failure` | same, plus `recordedState` | Duplicate. Merge. |
| 1.4 | gc:packages/api/src/assignment-exchange.js:26 `failedWith` | `{message,code,category}` with **no** `diagnosticFields` | Duplicate and **incomplete**: C4 diagnostics have no reason or recovery. C4 is retired (graffiticode#506), so this is low priority. |
| 1.5 | gc:packages/api/src/read.js:30–31 | diagnostic plus `diagnosticFields` | Duplicate of 1.1. |
| 1.6 | gc:packages/api/src/data.js:105–116 `artifactNotStored` | `{error, category, reason, retryable}` | **Duplicates the semantics.** `retryable` is decided locally (`error === "artifact-storage-unavailable" && Boolean(idempotencyKey)`, line 112) and there is no `recovery`. See §2. |
| 1.7 | gc:packages/api/src/routes/utils.js:38–56 `handleError`, 93–94 `createErrorResponse` | HttpError → body with category, Retry-After, `withPublicFields` | Projection, but a **parallel implementation** of gc:packages/common/src/http.ts:31–34 and 75–80 (`categorized`, `handleError`). The two differ: api omits `data: null`, and common uses `isMalformedBody`. |
| 1.8 | gc:packages/api/src/routes/command.js:59 `STATUS_OF`, 71–91 `publicFailure`, 118–126 `categoryOf` / `refused` | command answer `failure` / `pendingReason`, refusal body | `publicFailure` is a legitimate projection (it picks toPublicError fields plus stage/phase/attempt/at). `STATUS_OF` and `categoryOf` **duplicate** `STATUS_FOR_CATEGORY` and the classify→categoryForStatus fallback (§3). Lines 193, 273, 286 then hand-pick a fallback status (`?? 403`, `?? 409`) and special-case `command-not-found` as 404, although common already has `SPEC_EXTRAS["command-not-found"].status = 404`. |
| 1.9 | gc:packages/api/src/routes/continuations.js:65 `STATUS`, 87–88 `refusal`, 213–223 | own error body `{code, reason, category, temporary, message}` | **Duplicates the semantics.** It does not use `withPublicFields`, so the body has no version, recovery or requestRef. `temporary = … \|\| category === "unavailable"` (220) grants a retry from the category alone, which contradicts failures.ts:251–254. It also echoes `e.message` for known errors. C4 is retired, so this is low priority. |
| 1.10 | gc:packages/api/src/routes/preview.js:128 `REFUSAL_STATUS`, 150–160 | category → status | Duplicate status table (§3). |
| 1.11 | gc:packages/api/src/lang/bounded-body.js:59–83 `readRefusal` | reads another service's refusal into `{status, reason, category, message}` | Legitimate reader. It is the one place a foreign body is parsed. Keep it. |
| 1.12 | gc:packages/api/src/commands/worker.js:61–78 `registered`, `failureOf`, `unanswered` | stage answer → recorded `{reason, category}` | Legitimate. It turns a reason into one Policy can record (`isRecordableReason`, `underlyingReason`). |
| 1.13 | gc:packages/api/src/commands/policy-commands.js:37 | `error.retryable === true` → `PolicyUnavailable` | Reads the compatibility field `retryable` as the "temporary" signal. That is the reason `withPublicFields` never adds `retryable` (public-error.ts:122–128). |
| 1.14 | gc:packages/policy/src/app.ts:168–179 `categoryOf` / `refuse`; gc:packages/broker/src/app.ts:30–33, 91, 131, 166 | refusal bodies with `withPublicFields` | Projection. Each service repeats the same small `refuse` (`no-store` plus `withPublicFields`). Could share one helper. |
| 1.15 | gc:packages/broker/src/broker.ts:123 `recordedReason`; gc:packages/broker/src/stores.ts:157 | receipt reason → `unclassified-reason` | Legitimate (it keeps unknown reasons out of records). |
| 1.16 | app:packages/core/src/errors.ts:11–127 | typed core errors → GraphQL `extensions` via `errorExtensions` | Interface projection. `ConflictError` hard-codes read-existing (53) and `UnavailableError` uses a `retry` boolean (126). These are app-local decisions about app-local errors, which is acceptable. `ConnectionRefusedError` (98–115) **re-derives recovery** from outcome (not-sent / refused / unknown), status and kind (§2). |
| 1.17 | app:packages/core/src/lib/free-plan-context.ts:115–125 `FreePlanError` | `{version, category: categoryForStatus(status), recovery: NO_RECOVERY, ...payload}` | Projection, but `...payload` is spread **after** the public fields, so a payload key could overwrite category or recovery **(inferred risk; no such key today)**. A 429 here is `unavailable` with `none`, while common gives `rate-limited` retry-same-key. These are different reasons, so this is not a contradiction. |
| 1.18 | app:packages/core/src/lib/task-api.ts:203–264 `DataRequestError`, `dataRequestErrorOf`, `compileRequestFailureOf` | api answer → extensions | Projection, with **local recovery fallbacks** (§2). |
| 1.19 | app:packages/core/src/lib/compile-problems.ts:40–55, 107–127 | diagnostics / GraphQL error → console view model | Projection (console). It has its own `NEXT` table (75–85). |
| 1.20 | app:packages/mcp-server/src/structured-error.ts:20–77 | extensions → `_meta["graffiticode/error"]` plus a text line | Projection (MCP). It has its own `NEXT` table (49–59), which duplicates 1.19's in tool wording. |
| 1.21 | app:packages/openapi-server/src/errors.ts:7 `STATUS_OF`, 24–74 `fromCoreError` | extensions → RFC 9457 problem | Projection (REST), plus a duplicate status table (§3) and message parsing (69; §4). |
| 1.22 | app:packages/core/src/generation-jobs.ts:67–87 `JobFailure`, `generationFailureOf` | job failure → `{code, retryable, message, recovery}` | **A separate vocabulary.** `code` holds the app's own codes (deadline_exceeded, credentials_refused, dispatch_exhausted, generation_failed, respondent reasons) and there is no category. `retryable` is decided at each call site (386, 422, 641, 663, 689, 706, 753, 757). Recovery is forced to `none` unless one is carried (82–85). |
| 1.23 | app:packages/core/src/items.ts:40–45 `storedGenerationFailure`; app:packages/mcp-server/src/tools.ts:1472–1481 `generationFailureOf` | stored generationFailure checked | **Duplicate readers.** The MCP copy does not check `recovery.action` against `RECOVERY_ACTIONS`; core's uses `recoveryOf`. |
| 1.24 | app:packages/core/src/writes.ts:141–146 `commandMessage`, 182–203 `sendWriteOutcome`, 209–224 `sendCompile`, 231–251 `buildLastWrite` | command/compile answer → lastWrite `{message, reason, recovery}` | Normalization for storage. It **drops `outcome`** (§4). |
| 1.25 | app:packages/core/src/lib/write-errors.ts:37–54 `REASON_PROBLEMS`, 76–82 `underlyingReason` | reason → wording and `retryable` | Wording is a legitimate projection. `underlyingReason` **duplicates** common (failures.ts:389–395). The `retryable` flags in the legacy table disagree with common (§3). |
| 1.26 | app:packages/mcp-server/src/service-tools.ts:266–272 | `ServiceToolError` / `CapabilityRefusal` → `"message (reason)"` text | Separate service-jobs vocabulary with no public fields. Out of step 4's scope, but listed for completeness. |

## 2. Recovery decided outside `recoveryFor`

| Location | Decision | Agrees with common? |
|---|---|---|
| gc:packages/api/src/data.js:112 | artifact-not-stored `retryable` = storage-unavailable and a key is present | No common rule exists. `artifact-storage-unavailable` has no SPEC_EXTRAS entry, so `recoveryFor` → `none`. This is a **real gap**: the semantics are right (RECOVER-01) but they live outside the table. |
| gc:packages/api/src/routes/continuations.js:220 | `temporary` when category is unavailable | Contradicts "unavailable by itself grants no retry". C4 is retired. |
| app:packages/core/src/errors.ts:107–113 `ConnectionRefusedError` | not-sent → retry-same-key; refused 401 → reauthenticate; 429 → retry; read → retry; write → read-existing | Mirrors the read/write split common has for `compile-response-lost`, but recomputes it. It is used only when Policy sent no recovery. |
| app:packages/core/src/errors.ts:53, 79, 126 | ConflictError → read-existing; AuthenticationError → reauthenticate; Unavailable → retry or none | These are app-owned errors with no api reason. Acceptable as a projection. |
| app:packages/core/src/lib/task-api.ts:234–235 | no api recovery: unavailable → retry-same-key, authentication → reauthenticate, otherwise none | Category-derived. Justified for reads only (comment 222–225). |
| app:packages/core/src/lib/task-api.ts:257–259 | compile refused/lost with no request diagnostic: lost → retry, refused → none | Local fallback. |
| app:packages/core/src/lib/code-generation/repair-gate.ts:44–51, 95–99 | origin from recovery or category; `retryable = lost \|\| category==="unavailable" \|\| … \|\| statusCode 502/503/0 \|\| vr.unavailable` | **Category grants a retry** (97), and `vr.unavailable` comes from message regex (§4). Retry-same-key is downgraded to none (95). |
| app:packages/core/src/generation-jobs.ts:82–85, plus each `failJob` call site | `retryable` per site; recovery none unless carried | A separate rule set. It is documented (69–76) but sits outside common. |
| app:packages/core/src/lib/write-errors.ts:101–110 | reconcile → uncertain; read-existing → partial or pending **by message**; retry only for retry-same-key | The structured path correctly lets recovery decide retry. The partial/pending split is the message parse. |
| app:packages/core/src/lib/write-errors.ts:115–133 `legacyWriteProblem` | message codes → `retryable` (table 37–54; default `true` at 132) | Disagrees with common (§3). |
| app:packages/core/src/lib/write-errors.ts:142–148 `isCheckableWrite` | reconcile, or read-existing with a message that says "partial" | Message parse (§4). |
| app:packages/core/src/lib/compile-problems.ts:75–85 | read-existing → Retry button; automatic retry only for retry-same-key (135) | Interface projection. Fine. |
| app:packages/mcp-server/src/tools.ts:1426–1429 `buildFailedSummary` | advice from `failure.retryable`, not from recovery | The app's own generation rule. Fine, but it is the third place that interprets retryable. |
| app:packages/core/src/continuation-client.ts:180 | `temporary = error.temporary \|\| status >= 500` | Follows from 1.9. C4. |

## 3. Translation tables and agreement

**Category → HTTP status.** The table is the same as common's `STATUS_FOR_CATEGORY` (failures.ts:296), but it is retyped in five places:

- gc:packages/api/src/routes/command.js:59
- gc:packages/api/src/routes/continuations.js:65
- gc:packages/api/src/routes/preview.js:128
- app:packages/openapi-server/src/errors.ts:7
- implicitly in the Rust server.

All five copies agree today. **None honours per-reason `spec.status` overrides** (`rate-limited` 429, `command-not-found` 404). command.js special-cases 404 by hand (273). The others would answer 403 for `command-not-found` and 503 for `rate-limited` if they ever received them **(inferred: whether these paths can receive those reasons was not traced)**.

**Status → category.** These agree:

- common `categoryForStatus` (failures.ts:418)
- the app mirror (app:packages/core/src/lib/public-error.ts:50)
- the inline fallbacks at gc:packages/api/src/routes/utils.js:45, gc:packages/api/src/routes/command.js:118–122 and gc:packages/api/src/lang/bounded-body.js:75.

**Recovery actions.** The app mirror is checked only against a **hard-coded literal** (app:packages/core/test/public-error.test.ts:7–9), not against common. Nothing would catch common adding an action.

**Reason shape.** The app's `REASON_RE` (app:packages/core/src/lib/public-error.ts:32) equals common's `RECORDED_REASON_RE` (failures.ts:402), including the 128 limit. Nothing checks the two against each other.

**Reason → retryable** (app:packages/core/src/lib/write-errors.ts:37–54, legacy path only). This table disagrees with `recoveryFor`:

| Reason | write-errors `retryable` | common recovery |
|---|---|---|
| `token-expiring` | true | conflict, `none` |
| `language-override-refused` | true | permission, `none` |
| `revision-not-approved` | true | permission, `none` |
| unmatched message | default true (132) | — |
| `preflight-unavailable`, `policy-unavailable` | true | retry-same-key (agree) |

The structured path ignores these flags (106). Only records written before 3a reach them.

**Receipt or outcome status maps.** These are inverses or relatives of one another, kept in separate files:

- gc:packages/policy/src/command-outcomes.ts:15 `outcomeFromReceipt` (succeeded→completed …)
- gc:packages/api/src/commands/bridge.js:134 `STATUS` (completed→succeeded …)
- gc:packages/api/src/commands/dispatch.js:49–63 `legacyOutcome`
- app:packages/core/src/service-outcomes.ts:44 `STATUS_OF` (partial→partially_applied …)

They are consistent. They could live beside `RECORDED_STATE_RECOVERY` as one outcome vocabulary.

**GraphQL extensions codes.** The app's own codes (forbidden, not_found, conflict, invalid_input, unauthenticated, connection_refused, unavailable, data_request_failed, free_plan_*) live in app:packages/core/src/errors.ts, task-api.ts and free-plan-context.ts. Their categories are fixed per class: `not_found` is malformed (22), where common would give 404 → malformed, so they agree.

**MCP.** `_meta["graffiticode/error"]` carries `{version, code, reason, category, recovery, conflictReason}` (app:packages/mcp-server/src/structured-error.ts:9–37). The text line uses NEXT (49–59). There is no MCP-specific code table.

**OpenAPI problem types.** Defined at app:packages/openapi-server/src/problems.ts:36–46, where `type` = base + `code`. Codes are core's codes, a conflict reason (`generation_in_progress`), `request_refused`, `not_ready`, `limit`, `internal` and `unavailable`. No api reason is ever a problem type: the reason goes in the `reason` field only (errors.ts:36).

## 4. Message parsing

**Partial vs pending (the central case).**

- **Producer of the text.** The api's compile bridge writes `Error: the command is ${record.status}, read it at …` (gc:packages/api/src/commands/bridge.js:180). graffiticode-app builds the same text itself for POST /command answers (app:packages/core/src/writes.ts:141–146).
- **Information lost.** Both `partial` and `pending` get recovery read-existing (failures.ts:357–359), and only `message` keeps the outcome.
- **Consumers that parse it:**
  - app:packages/core/src/lib/write-errors.ts:30–31 (`has`, a word-boundary regex)
  - :86 `saysPartial`
  - :105 (structured explanation: PARTIAL_TEXT vs PENDING_TEXT)
  - :121, :124 (legacy explanation; also "uncertain")
  - :146–147 `isCheckableWrite`, which decides whether reconciliation is offered: `reconcileTarget` (153) → GraphQL `ItemWrite.checkable` (app:packages/console/src/pages/api/index.ts:1067), OpenAPI `last_write.checkable` (app:packages/openapi-server/src/routes/items.ts:82), and `reconcileItemWrite` (app:packages/core/src/writes.ts:351).
- **Tests pin the parse:** app:packages/console/src/lib/write-errors.test.ts:195, 256, 260, 281, 283.

**Where the authoritative outcome is available, and where it is lost:**

| Point | Outcome data present | Carried on? |
|---|---|---|
| Policy `commands/{commandId}` (gc:packages/policy/src/commands.ts:209–233 `commandSummary`) | `status` (pending/completed/failed/partial/uncertain), `failure`, `pendingReason`, `admissionRefusal`, `result` | Yes, to the api |
| api POST/GET /command answer (gc:packages/api/src/routes/command.js:93–105) | `outcome`, `failure`/`pendingReason` (public shape) | Yes, to the app |
| api compile envelope via the bridge (bridge.js:182–188) | `command: {commandId, outcome, statusUrl}`, `effects[].status`, errors with recordedState | `outcome` is **ignored** by app `sendCompile` (writes.ts:209–224) |
| app `sendWriteOutcome` (writes.ts:182–203) | `answer.outcome` in hand | **Dropped**: it goes into the message text only (199) |
| app `LastWrite` (writes.ts:15–35), Firestore `users/{uid}/items/{id}.lastWrite` | `status` ok/failed/skipped, `message`, `reason`, `recovery`, `idempotencyKey` | **No outcome field** |
| GraphQL `ItemWrite` (index.ts:193–215) | message, reason, recovery, checkable | No outcome |
| OpenAPI `last_write` (openapi routes/items.ts:73–84) | message, checkable | No reason, recovery or outcome. It lags GraphQL. |
| MCP | — | lastWrite is not exposed (MCP authoring never writes) |
| effects outbox `effects/{id}` (app:packages/core/src/effects.ts:199–205) | same `sendWriteOutcome` result | Same loss. `lastError` is a free string. |

**Fix shape (inferred).** Add `outcome` to `WriteOutcome` and `LastWrite`, taken from `answer.outcome` or the envelope's `command.outcome`. Then have `write-errors` decide partial/pending/uncertain from it, and keep `saysPartial` only as the legacy adapter. An alternative would make `recoveryFor` distinguish partial (for example, reconcile) in common. That is a semantic change to a shared table and the Rust port.

**Probable defect, found while tracing (not covered by tests).** A legacy-protocol compile whose pinned stage's answer was lost, and which may have acted, produces this diagnostic:

- text: "…is uncertain…"
- code: `compile-response-lost`
- recovery: read-existing (gc:packages/api/src/data.js:709–713, `diagnosticFields` with no operation → write → read-existing)

The app's `sendCompile` records that recovery. Then:

- `structuredWriteProblem` shows PENDING_TEXT ("hasn't finished yet"), not UNCERTAIN_TEXT.
- `isCheckableWrite` returns false, because it is read-existing and does not say "partial".

The envelope's effect is `uncertain` and `legacyOutcome` would say uncertain. Before 3a, `has(message,"uncertain")` caught this case. Needs confirmation.

**Other places that parse message text:**

| Location | Pattern | Effect | Structured alternative |
|---|---|---|---|
| app:packages/core/src/lib/write-errors.ts:115–133 | reason codes inside message | legacy explanation | `reason` (stored since 3a) |
| app:packages/core/src/writes.ts:42–47 `errorMessages` | appends `(code)` so the code can be parsed later | feeds the parse above | — |
| app:packages/core/src/items.ts:490, app:packages/core/src/writes.ts:456 | `/publication-not-found/.test(err.message)` | swallow unpublish 403 | PublicationError should carry `reason` **(inferred)** |
| app:packages/core/src/items.ts:562 | `/FAILED_PRECONDITION/` | respondent-session-changed | Firestore code 9 is also checked |
| app:packages/core/src/lib/api.ts:184–197 `isLanguageOfflineError` | `/lexicon\|offline/`, network codes in message | → `unavailable: true` (task-api.ts:75) → repair `retryable` (repair-gate.ts:99); offline text (code-generation-service.ts:864, 979) | status / code |
| app:packages/openapi-server/src/errors.ts:69 | `/scope\|not English\|OUT_OF_SCOPE/` | 422 request_refused | an out_of_scope code exists (tools.ts:1402–1406 comment) |
| app:packages/openapi-server/src/console.ts:27–28 | `/not found/`, `/no (associated )?task\|not ready\|generating/` on GraphQL error message | 404 / 409 | GraphQL `extensions` (code, category) exist since 3a |
| app:packages/console/src/lib/service-identity.ts:22 | `/fetch failed\|socket hang up/` | transient detection | infra; leave |
| app:packages/core/src/lib/compile-problems.ts:117 | `split(": {")` | strips the response from a ClientError message | display only |
| gc:packages/auth/src/services/ethereum.js:15 | `"Invalid signature length"` | library error | leave |
| gc: everything else | only scripts and evidence tooling | — | — |

The graffiticode repo has **no runtime code that parses failure messages** apart from the auth library case.

## 5. Legacy records and adapters

| Store (Firestore) | Legacy shape | Adapter that reads it | Authoritative source for a backfill |
|---|---|---|---|
| app `users/{uid}/items/{id}.lastWrite` | before 3a: `{status:"failed", message}` with no reason/recovery. **All** records lack `outcome` | `legacyWriteProblem` and the message branch of `isCheckableWrite` (write-errors.ts:115–148); `itemWriteFields` nulls them (169–188) | **Command saves:** `commandId = "c:" + sha256(JSON.stringify([uid, idempotencyKey]))` (gc:packages/api/src/commands/dispatch.js:18), using the item's uid and the stored `idempotencyKey` → Policy `commands/{commandId}` `.status`, `.failure`. **Legacy-protocol saves:** Policy `idempotency-keys/{hash([uid,key])}` → `invocations/{id}` → Broker `receipts` / `outcome` by invocation. Records with no `idempotencyKey` (before W5) cannot be derived. |
| app `users/{uid}/items/{id}.generationError` | before 3a: string only, no `generationFailure` | `storedGenerationFailure` (items.ts:40–45) → null; MCP `buildFailedSummary` both-branches advice (tools.ts:1431–1436) | `generation-jobs/{item.generation.id}.dispatch.failure` `{code, retryable, message}`. OpenAPI already reads it this way (routes/items.ts:58–64). **Unknown:** how long job docs are retained, and whether items from before protocol v2 have a `generation.id`. |
| app `generation-jobs/{id}.dispatch.failure` | `JobFailure`; `recovery` absent before 3e | `generationFailureOf` (generation-jobs.ts:77–87) | itself |
| app `effects/{id}` (connection_write) | `lastError` free text; the outcome goes to the item's lastWrite | none (operator scripts) | same as lastWrite |
| gc Policy `commands/{id}` | before 2f: no `failure`, `pendingReason` or `stages.*.lastFailure` | command.js:71–75 returns null and the answer omits it | itself; Broker `receipts`, `outcome`, `steps` for each occurrence |
| gc Policy `commands/{id}.failure.category` | stored category | `toPublicError` keeps a stored valid category over the table (public-error.ts:87–89), so a later reclassification never reaches old records | recompute from `reason` |
| gc Broker `receipts` | `reason` may be `unclassified-reason` (broker.ts:123) | — | — |
| app `tests/baseline/fixtures/c4-api/packages/common/src/failures.ts` | a copy of common that is **behind** (no compile-not-sent, stage-failed, preflight-mismatch, admission-refused, session-refused, failed-record rule) | C4 baseline test | test fixture only. C4 is retired. |

**Backfill estimate (inferred).** A backfill touches every `users/*/items/*` document whose `lastWrite.status == "failed"`, to add `outcome`, plus `reason`/`recovery` where missing. Items with `generationStatus == "failed"` and no `generationFailure` would also gain one. Policy `commands` documents need no backfill, because they are authoritative and their readers tolerate missing fields. Counts need a production read, which this audit did not do. Per the memory rule, query the production indexes first.

## 6. Guards already in place

**Unchanged public fields and additive-only behaviour:**

- `withPublicFields` contract: gc:packages/common/src/public-error.spec.ts
- gc:packages/api/src/routes/utils.spec.js and gc:packages/common/src/http.spec.ts
- app tests/baseline/error-fields.test.ts:29–160 (lastWrite reason/recovery recorded, older records read null, GraphQL extensions cross the boundary, CodeError fields)

**Request refs.** requestRef appears in:

- gc:packages/common/src/public-error.spec.ts and gc:packages/common/src/http.spec.ts
- gc:packages/api/src/app.spec.js, gc:packages/api/src/routes/{utils,tasks,compile,form}.spec.js
- gc:packages/policy/src/app.spec.ts
- gc:packages/broker/src/app.spec.ts

command.js answers pass `requestRef: ""` on purpose (75).

**no-store** appears in:

- gc:packages/common/src/http.spec.ts
- gc:packages/api/src/routes/{utils,tasks,data,preview,form,compile}.spec.js
- gc:packages/api/src/{app,data,render-grant,system-signing,interpret}.spec.js
- gc:packages/policy/src/app.spec.ts
- gc:packages/broker/src/app.spec.ts

**Unknown reasons:**

- gc:scripts/test/failures-inventory.test.js:81–110: every emitted reason is registered, no stale reasons, wrapped reasons classify.
- gc:packages/common/src/failures.spec.ts and public-error.spec.ts (unregistered reasons are not echoed).
- gc:packages/api/src/lang/compile.spec.js, gc:packages/api/src/commands/worker.spec.js, gc:packages/api/src/routes/command.spec.js
- gc:packages/broker/src/app.spec.ts, gc:packages/policy/src/authorize.spec.ts

**Sentinel leak tests:**

- gc:packages/common/src/public-error.spec.ts:18
- gc:packages/api/src/lang/compile.spec.js:174–190
- gc:packages/api/src/commands/worker.spec.js:255, 443–447
- gc:packages/api/src/routes/command.spec.js:141–155
- gc:packages/policy/src/command-records.spec.ts:538–540
- app:packages/core/test/public-error.test.ts
- app:packages/mcp-server/tests/structured-error.test.ts
- app tests/baseline/{error-fields,data-request-failures,repair-gate,item-restore,mcp-item-versions}.test.ts

**Rust parity:** gc:scripts/test/rust-failure-table.test.js and public-error-fixtures.test.js (a byte copy of gc:packages/common/fixtures/public-errors.json, including the failed-record cases at 342–411).

**MCP schema compatibility:**

- Snapshots: app:packages/mcp-server/tests/snapshots/published-item-output-schemas.json (read from the portal on 2026-12-02) and pre-3c-item-output-schemas.json.
- Tests: app:packages/mcp-server/tests/item-output-schema.test.ts:116 (update_item validates against the published schema by default), 316–355 (failure is withheld unless `MCP_ITEM_FAILURE=on`, older failures unchanged, malformed failures dropped).
- Also: surfaces/messages snapshots, and tools-contract.test.ts.

**Missing guards:**

- No test checks the app mirror (`RECOVERY_ACTIONS`, `REASON_RE`, `categoryForStatus`) against common itself.
- No test checks the five category→status copies against `FAILURE_SPECS`.
- No test covers the legacy lost-compile write in §4.
- No test checks OpenAPI `last_write` parity with GraphQL `ItemWrite`.

## 7. Prioritized consolidation candidates

1. **Record the command outcome instead of parsing it (high value, low to medium risk).**
   - Add `outcome` (`completed|failed|partial|uncertain|pending`) to `WriteOutcome` and `LastWrite`, from `answer.outcome` (writes.ts:199) and the envelope's `command.outcome` in `sendCompile`.
   - Derive the legacy-compile outcome with the same rule as `legacyOutcome` (gc dispatch.js:49), or have the api put `outcome` on every compile-through-connection envelope.
   - In write-errors, decide partial/pending/uncertain from `outcome`. Keep `saysPartial`/`has` only in a clearly named legacy adapter.
   - Expose it on GraphQL `ItemWrite.outcome`, and add reason/recovery/outcome to OpenAPI `last_write`.
   - Risk: OpenAPI and GraphQL changes are additive. Fixing the §4 defect changes what users see.
2. **One `diagnostic(message, code, {category, operation, recordedState})` in common (low risk).**
   - It replaces data.js:35, bridge.js:139, dispatch.js:22, read.js:30, and assignment-exchange.js:26 (which lacks the fields).
   - Pass `operation` explicitly: write for connection chains, read otherwise. Then `compile-response-lost` on read chains says retry-same-key, as SPEC_EXTRAS intends.
3. **Replace the status tables with `specOf(reason)?.status ?? STATUS_FOR_CATEGORY[category]` (low risk).**
   - Export a `statusFor(reason, category)` from common.
   - Use it in command.js:59/193/273/286, preview.js:128, and continuations.js:65 (or delete the last with C4).
   - Mirror it in the app for OpenAPI errors.ts:7.
4. **Merge the api error envelope with common/http (medium risk; the wire shape differs by `data: null`).** gc:packages/api/src/routes/utils.js:38–94 vs gc:packages/common/src/http.ts:31–80. Pin the bodies with snapshot tests first.
5. **Move artifact-not-stored retry into the table (low risk).** Give `artifact-storage-unavailable` a SPEC_EXTRAS recovery (`retry-same-key`). Have `artifactNotStored` (data.js:105–116) add `recovery` from `recoveryFor`, with `retryable` kept for compatibility and computed from it plus the key-present condition.
6. **Generate the app mirror from common (medium risk: a build/packaging change).**
   - Publish common's `failures.json` (it already exists for Rust) as an app dependency or vendored copy, with a parity test like rust-failure-table.
   - This replaces the hand-written `RECOVERY_ACTIONS`, `FAILURE_CATEGORIES`, `REASON_RE` and `categoryForStatus` in app:packages/core/src/lib/public-error.ts, and `underlyingReason` in write-errors.ts:76–82.
   - It would also let the app check reasons, not just shapes.
7. **One reader for generation failures and one "next step" table (low risk).**
   - MCP `generationFailureOf` (tools.ts:1472) should reuse core's `storedGenerationFailure` (items.ts:40), which validates the recovery action.
   - The `NEXT` tables (compile-problems.ts:75, structured-error.ts:49) should share action keys while keeping interface-specific wording.
8. **Retire the legacy retryable flags in write-errors (low risk).** Set `REASON_PROBLEMS` `retryable` from `recoveryFor` semantics, or delete them after a backfill (§5). Today they disagree for token-expiring, language-override-refused and revision-not-approved.
9. **Replace message regexes with structured fields (low risk each):**
   - openapi console.ts:27–28 should use GraphQL `extensions.code`/`category`.
   - openapi errors.ts:69 should use an out_of_scope code.
   - `isLanguageOfflineError` should use status/code only.
   - `PublicationError` should carry a reason.
10. **Category-granted retries (product decision).** repair-gate.ts:97 (`category === "unavailable"` → retryable) and task-api.ts:235 are category-derived and contradict common's principle. They are probably intended for reads and generations. Document them as interface rules, or route them through `recoveryFor(…, {temporary})`.
11. **C4 continuation errors.** These are continuations.js:213–223 and the app's continuation-client. Delete them with C4's retirement rather than consolidate them.

## Open questions

1. **Partial vs pending.** Should partial stay read-existing in common, with `outcome` carried beside it (candidate 1)? Or should `RECORDED_STATE_RECOVERY.partial` become `reconcile`, since the app already treats partial as checkable? The second changes a shared table and the Rust fixtures.
2. **Is §4's legacy lost-compile case (read-existing → "hasn't finished yet", not checkable) a real regression from 3b?** Confirm by test before step 4 changes anything nearby. Is the legacy-protocol path still reachable for new saves, or only for pre-C6 keys?
3. **Generation failures.** Should they join the shared vocabulary (reason/category plus a recovery action for "start a new generation"), or stay an app-local code set? The comments at generation-jobs.ts:69–76 say no recovery action exists for that yet.
4. **Retention.** How long do `generation-jobs` docs live (for a generationFailure backfill)? Do items written before protocol v2 have `generation.id`?
5. **Backfill vs adapter.** Is a backfill of `lastWrite.outcome` wanted, or is a permanent legacy adapter acceptable? Records with no `idempotencyKey` (before W5) cannot be derived either way.
6. **Packaging.** Should graffiticode-app take common's tables as a dependency (a vendored `failures.json` plus a parity test) or stay shape-only?
7. **Stored categories.** Should `toPublicError` keep preferring a stored `category` over the current table for Policy-recorded failures? If so, reclassifying a reason never reaches old command records.
