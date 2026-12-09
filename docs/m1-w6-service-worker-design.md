# M1 / W6: the service-job worker, delegated authority, the L0176 save, and the save head

**Status:** design draft (2026-12-09), revised with the owner's decisions (§10) and two corrections. For review; still a draft. It covers the write half of M1 that W6 still owes ([`execution-observation-plan.md`](execution-observation-plan.md), "Frontend work that shipped" and W6). Nothing here is approved to build past a draft, to configure, to release or to activate.
- **Production writes stay gated on D-3 activation** ([`service-scope-activation.md`](service-scope-activation.md)).
- **`sendWrite` stays on contract version 1** until the production path below is enabled and verified.
- **Every IAM change, registry revision, configuration merge and release** is its own approval.

Code references are to `graffiticode` (this repository) and `graffiticode-app` (the frontend, prefixed `app:`), as surveyed on 2026-12-09.

## 1. What exists

**The frontend, write-free (M1a, P4):**
- **Job store.** `app:packages/core/src/service-jobs.ts` keeps `service-jobs/{jobId}`, its `events/{seq}` and `service-job-keys/{digest}` in the installation's Firestore.
  - A job carries an envelope: principal, scope, intent, deliverable, a `connectionId` (always null today), a pinned definition with its digest, `deadlineAt` and `retryWindowMs`.
  - A job's steps carry a persisted `backendKey` and an `ExecutionRef` (`{protocol: "command", commandId}` or `{protocol: "legacy", invocationId}`) bound once.
  - Each state transition is committed together with its event.
  - D-1's retention is built: a key binding has no expiry while its job is live, and gets `terminal + retryWindowMs` once it ends (`:209`, `:288-291`).
- **Steps.** There is one hard-coded step, `generate`, run in-request by the MCP server (`mcp-service`, `mcp-run@`) with the caller's API key, which is never stored (`app:packages/mcp-server/src/service-tools.ts:165-181`).
  - The external outcome is hard-coded `not_requested` (`app:service-runner.ts:276-320`).
  - `aggregateExternalOutcome` and the `content/saved` validator (`written()`) are ready but unused (`app:service-outcomes.ts:64-73`, `app:service-completion.ts:47-92`).
- **Capabilities.** `save-revision` is declared but not built (`implemented: false`, `externalWrites: true`, `authorization: "connection"`), and `EXECUTION_READY` is false, so `capabilityRefusal` blocks every write (`app:capabilities.ts:71, 88-97, 155-160`).
  - The MCP server refuses to start with any skill that writes (`assertServiceCatalogsWriteFree`).
  - `tests/baseline/mcp-no-external-writes.test.ts` holds the no-writes baseline.
- **The console's save.**
  - `sendWrite` (`app:packages/core/src/writes.ts:163-218`) sends `POST /command {id, data: {}, connectionId, idempotencyKey}`.
  - The key is `saveWriteKey = "save:" + sha256(item|task|connection)` (`app:lib/current-connection.ts:144-145`).
  - It polls `statusUrl` for about 30 s and records `users/{uid}/items/{itemId}.lastWrite`.
  - Interactive saves use the user's token. Post-generation saves use the effects outbox, where `console-run@` exchanges an act-as grant signed at reserve time (`purpose: "effect"`, 7 days) for the user's token (`app:effects.ts:189, 350-375`).

**The backend:**
- **Act-as.** `POST auth/internal/act-as {purpose, uid, subject, grant}` (`packages/auth/src/routes/internal.js`) checks two things:
  - a registry `actAs` caller, proven by a Google ID token;
  - a job-bound HMAC grant (`act-as.v2`, the installation's `actAsSecret`).

  It answers a 5-minute user token whose `act` claim names the caller, purpose, subject and installation. Purposes are `generation` and `effect` (`packages/common/src/act-as.ts:15`, and auth's `ACT_AS_PURPOSES`). The API refuses an `act` installation that isn't the request's own (`packages/api/src/installation.js:123-130`).
- **Who can sign and who can exchange.**
  - The registry parser allows an `actAs` caller only with role `console`, and no key but `role` (`packages/common/src/installations.ts:158`). So `console-run@` is today's only exchanger.
  - But the grant secret (`ACT_AS_GRANT_SECRET:1`) is mounted on three app services: `console`, `mcp` (`mcp-run@`) and `openapi` (`openapi-run@`) (`app:deploy.json`). The two relays can already sign grants for any uid and subject; they just have no exchanger that accepts them for a writing purpose.
- **D-3, released inert.** A `serviceRuntime` caller's `serviceScope` and `deadline` are bound into a command's admission and checked at admission, bind and every effect ([`service-scope-contract.md`](service-scope-contract.md)).
- **D-4, merged inert.** Version 2 submission, `dispatch: "deferred"`, and the wake hint with the sweeper (`packages/api/docs/command.md`).
- **The write.** L0176's write is the protected operation `learnosity.write-items` (`packages/common/src/protected-registry.ts:181, 263`).
- **W1's operation evidence** (`GET /command/:id?evidence=operations`, `packages/api/src/commands/evidence.js`) gives one row per occurrence: its current outcome by Policy's precedence (ledger, then recorded outcome, then a refused bind), and its `operationId`, which is Broker's receipt id. It never returns provider item or question references.
- **No save head exists** in Policy or the API.

## 2. The shape

```
MCP caller (API key)
  │ assessment_save / revise+save
  ▼
mcp-service (mcp-run@): authenticate, check entitlement, resolve the connection,
  record the job and its save step (grant pending)
  │ auth: issue a service-job grant from the caller's own credential (idempotent, §4)
  │ persist the grant on the step, then enqueue a wake
  │ Cloud Tasks queue "service-jobs" (invoker: jobs-invoker@, OIDC to the worker)
  ▼
jobs-worker (Cloud Run, runs as jobs-run@, ingress internal)
  │ 1. claims the job's step (lease, generation)
  │ 2. act-as: the grant → a 5-minute user token (act.sub = jobs-run@, purpose service-job)
  │ 3. resolves the save head: adopt, or submit attempt n
  │ 4. scoped POST /command (X-Caller-Identity jobs-run@, user token, serviceScope, deadline)
  │ 5. observes the execution until it settles or is reconciled, with read-only authority
  │    once write authority has expired (§3, §4)
  ▼
job state and external outcome derived from current per-operation evidence (§5);
job_get reports them
```

- **The worker owns no request body.** It reads its instructions from the job record, never from the task that woke it. That's §1 item 5 of the activation IAM design.
- **No app service holds a user credential or mints a writing grant.** Auth mints it from the caller's own verified credential (§4).

## 3. The worker (`jobs-run@`)

- **Runtime.** A new Cloud Run service, `jobs-worker`, in `graffiticode-app`, running as `jobs-run@graffiticode-app.iam.gserviceaccount.com`.
  - Ingress is `internal`, and it serves no user route.
  - Its only invoker is `jobs-invoker@`, the identity Cloud Tasks and Cloud Scheduler use. `mcp-run@` enqueues tasks naming `jobs-invoker@`, never `jobs-run@`, so `mcp-run@` needs `actAs` on `jobs-invoker@` only.
- **IAM.** Exactly the design in [`service-scope-activation.md`](service-scope-activation.md) §1, with no other grant on `jobs-run@`:
  - the tag and the conditional deny;
  - the named exemptions (`jobs-run@` itself, the Cloud Run service agent, the named operators);
  - the broad-grant cleanup, or proof that the deny blocks those grants.

  The worker's own roles are Firestore user on the installation database and nothing else.
- **What wakes it.**
  - **A task per job step**, enqueued once the step's grant is persisted (§4). It carries the job id only; the worker reads everything else from Firestore. The task's name is derived from the job, the step and the turn, so a repeated enqueue is a no-op.
  - **A scheduled sweep** (every minute) for every non-terminal job whose step has no live lease and whose next turn is due. **There is no deadline cutoff.** An execution the job owns is observed until it settles or is reconciled, however long that takes (§3, "The deadline").
- **Ownership: a step lease.** Service jobs have no lease today. The save step gets one on its step record, `{owner, generation, leaseExpiresAt}`, taken by compare-and-set and renewed while working.
  - Every step write is conditioned on the generation. So of a duplicate task, a retry and the sweep, one owner works and the rest leave.
  - It reuses the claim and takeover pattern of `app:idempotency.ts` and `generation-jobs.ts`.
- **Re-entry is idempotent.** Each worker turn is a function of the step record:
  - no execution reference yet: resolve the head, then adopt or submit (§6);
  - a reference: observe it;
  - settled or reconciled: derive the job state.

  The attempt key is persisted before submission, and the execution reference as soon as it's known (D-5). A transport failure or a crash between any two calls resumes on the same key and reference, never a new one.
- **Contract version.** The worker submits under version 1 at first, which is acceptable because it is itself a background request with its own CPU. A lost answer is resolved by resubmitting the same key, which Policy answers from the record. It moves to version 2 only after D-4 is enabled and verified.
- **The deadline.** The job's `deadlineAt` is the scope's `deadline`, which Policy bounds to 24 hours after admission.
  - **Before it:** the worker may submit, adopt and observe.
  - **After it:** the worker starts nothing new. Policy refuses admission and new effects anyway (D-3).
  - **An adopted execution still pending at the deadline:** the job detaches, ending `failed`, `detached`, with the reference (D-5).
  - **An execution the job owns** is never abandoned. The worker goes on observing it, on the sweep's cadence with backoff, until it settles, or, if it is `uncertain`, until a reconciliation the caller starts settles it. Past the write grant's 15-minute grace, it observes with read-only authority (§4).

## 4. Delegated user authority

The worker acts for the job's principal through grants that auth issues from the user's own verified credential. It never holds that credential, and no relay can mint a grant.

- **Two act-as purposes**, in common's `ACT_AS_PURPOSES` and in auth:
  - **`service-job`** (write): exchanged for a token that may submit exactly the job's save (below). It expires at `deadlineAt + 15 minutes`. The 15 minutes are grace for a submission already under way, not the observation window.
  - **`service-job-observe`** (read only): exchanged for a token that may only read (below). It expires at the end of the job's retry window, so a job that owns a pending execution can follow it to settlement or reconciliation.
- **The issuer is auth** (owner decision 6).
  - The MCP server presents the caller's own verified credential (its API key, resolved to its token) to a new auth route, `POST /internal/service-job-grants`.
  - Auth signs both grants for the uid that credential proves, never one the relay names, and audits the issuance.
  - **An auth-only signing key and a distinct grant format.** The grants are signed with a key only auth holds (`SERVICE_JOB_GRANT_KEY`, never mounted on an app service), in their own format (`svc-grant.v1`), with their own verifier. A shared-key grant under a new version number is not enough, and the `service-job` purposes are refused in any other format.
  - The relays keep no way to mint them. Taking `ACT_AS_GRANT_SECRET` off `mcp` and `openapi` is its own cleanup, and it must be verified before `:4` (§8, step 5).
- **What a grant binds:**
  - the **principal**: installation and uid;
  - the **job and step**: `${jobId}:${stepId}`;
  - the **save authorization**, immutable once issued: the save identity (item, task, connection), the input digest, the definition digest, the one action (`learnosity.write-items`), `maxOperations: 1`, and the deadline. Its digest goes into the grant and, through the exchange, into the token's `act` claim (`act.authz`).
- **Issuance is idempotent and survives a crash before dispatch.** Auth can't join the app's Firestore transaction, so:
  1. The MCP server records the job and its save step, with `grant: "pending"`, the save authorization and the grant's fixed expiry, in one Firestore transaction.
  2. It asks auth for the grants, with idempotency key `installation:jobId:stepId`. Auth's signature is deterministic over the grant's fields, including the fixed expiry, so a repeated request gets the same grants. Auth audits every request.
  3. It persists the grants on the step, only if none are stored yet.
  4. It enqueues the wake.

  If anything crashes before step 4, the step stays `grant: "pending"`.
  - The worker can't finish issuance, because it has no user credential.
  - The caller's next `job_get` or retry, which carries their credential, repeats steps 2 to 4 idempotently.
  - Otherwise the sweep ends the job `failed` with `grant-unavailable` at its deadline. Nothing was submitted.
- **The exchange.**
  - `jobs-run@` becomes an `actAs` caller for Graffiticode with a new role, `service-job`, allowed only the two `service-job` purposes.
  - **Parser first.** Today's parser refuses that role and any key but `role` (`packages/common/src/installations.ts:158`). With I-1 agreement, every reader (Policy, auth, the API) refuses a registry it can't parse. So the common parser change ships first, and Policy, auth and the API are each released with it before any of them pins a registry that uses it. That's the same sequence as `serviceRuntime` (`4be1e8e1`).
  - **Registry `:4`.** `:3` stays exactly as [`service-scope-activation.md`](service-scope-activation.md) (#589) fixes it: `:2` plus `jobs-run@`'s `callers.api` entry. The `actAs` entry goes into `:4` (owner decision 7), after every reader has the parser and after the verified act-as secret cleanup (§8, step 5).
  - `mcp-run@` and `openapi-run@` never exchange, as today.
- **What a service-job token may do, on every path.** These restrictions follow the token, not the request's shape: a token that omits scope fields gains nothing. The API's identity middleware enforces them, and Policy refuses the same cases from the `act` claim it receives, as a second check.
  - **For every service-job token:** `act.sub` must be the verified `X-Caller-Identity` caller, and `act.installation` the request's own.
  - **Write token (`service-job`):**
    - `POST /command` only when scoped, with `serviceScope.serviceJobId` equal to the job in `act.subject`, and the request's save authorization (connection, task, input digest, scope digest, deadline) matching `act.authz`;
    - the save-head submit and claim-retry routes, under the same conditions;
    - `POST /command/:id/repair`: refused for M1, since repairs are caller-initiated. A later design may allow one scoped to the same job and narrowing the original;
    - the compile bridge (`POST /compile` through a connection, `data.js`) and every other write route: refused (`service-job-not-permitted`).
  - **Read token (`service-job-observe`):**
    - allowed: `GET /command/:id` (with evidence), the reference read in §5, and the save-head resolve, for commands whose principal is the token's uid and whose save identity is the grant's;
    - every write path, the bridge included: refused.
  - **Unchanged:** a token without these purposes is handled exactly as today.
- **Policy.** The principal is the act-as uid, which is the job's principal. The issuer is `jobs-run@`. Connection access, grants and connection policy are checked for that uid as today, and the scope can only narrow them (D-3). A connection revoked or disabled after the job started is refused at admission or at the next effect, as for any command.
- **Why not have the MCP server call `/command` itself?** It would be in-request with the caller's API key, and the save outlives the request. A narrowly bound grant held by a dedicated worker is the shape the effects outbox already uses. This design makes it narrower: the grant comes from auth, and is bound to one save.

## 5. The L0176 save command

- **The capability.** `save-revision` becomes `implemented: true` with one operation, `learnosity.write-items`, on L0176 only.
  - `EXECUTION_READY` and `assertServiceCatalogsWriteFree` give way to a per-skill switch, `SERVICE_WRITES_L0176`, off by default.
  - While it's off, the catalog doesn't list the save tool and the no-writes baseline is unchanged.
- **The connection.** A save job needs one.
  - At job creation, the MCP server resolves the item's current connection as the console does (`app:lib/current-connection.ts`).
  - It records the `connectionId` in the envelope and the save authorization.
  - No connection means the job is refused (`auth_required`, with the console link), never saved elsewhere.
- **The request** (the scoped route, D-3):

  ```
  POST /command
  X-Caller-Identity: <jobs-run@ ID token, audience urn:graffiticode:api>
  Authorization: <service-job user token>
  { id: taskId, connectionId, idempotencyKey: <attempt key, §6>,
    serviceScope: { serviceId, definitionVersion: <definitionDigest>, serviceJobId: jobId,
                    actions: ["learnosity.write-items"], limits: { maxOperations: 1 } },
    deadline: deadlineAt }
  ```

  - **`maxOperations` is a fixed limit in the service definition**, counted in logical operation occurrences (owner decision 5). A save is one occurrence of `learnosity.write-items`, so it's `1`. The item's question count and the provider's substeps (questions, then items) don't increase it.
- **External outcome from current per-operation evidence.** The job's external outcome comes from W1's evidence, `GET /command/:id?evidence=operations`, as it reads at each observation, never from the command's summary `outcome`.
  - Each row's `outcome` already follows Policy's precedence: a repair's or a reconciliation's settled ledger status, then the recorded outcome, then a refused bind.
  - `aggregateExternalOutcome` maps the rows: all `completed` → `applied`; some `completed` → `partially_applied`; `uncertain` or `pending` → `unknown`; none applied → `not_started`.
  - So a reconciliation that settles an `uncertain` occurrence changes the job's outcome on the next observation, without a new command.
- **Provider references for `written()`: a new reference-only read.** The operation evidence carries receipt ids, not Learnosity references, and `written()` needs the references.
  - A new route, `GET /command/:id/references`, answers per occurrence: `{stage, occurrenceId, operationId, references: {items: [ref], questions: [ref]}}`.
  - The references are read from Broker's receipt for that `operationId`. Only reference fields are returned, from an allowlist: no content, no payload, no provider response.
  - It's authorized like `GET /command/:id`: the command's principal, including a `service-job-observe` token for that save.
  - `written()` passes only when every applied occurrence has its references.
- **The mapping.** The command and external outcome columns are from the evidence above. `uncertain` is the case M1's exit evidence must show.

| Evidence | External outcome | Job state |
| --- | --- | --- |
| all occurrences `completed` | `applied` | `completed` if `written()` passes, else `failed` with the finding |
| none applied (`failed`, refused) | `not_started` | `failed`, keeping the attempt's reference; no automatic retry (§6) |
| some `completed` | `partially_applied` | `failed` (the definition permits no exclusions for M1); never retried, it goes to repair or reconciliation |
| any `uncertain` | `unknown` | `input_required` with a reconciliation interrupt, **never `failed`**; observation continues |
| `pending`, job owns it | `unknown` | `working`, observed until it settles (no cutoff) |
| `pending`, adopted, at the deadline | `unknown` | `failed`, `detached`, with the reference |

## 6. The save head and adoption (D-5)

The head is Policy's, because Policy already holds the keys and command records it must commit with (D2a).

- **The record.** `save-heads/{installation}:{uid}:{saveIdentity}` in the `policy` database (owner decision 1). Heads are namespaced by installation and user, so two users can never share one.
  - `saveIdentity` is the `saveWriteKey(item, task, connection)` digest.
  - The record holds `{attempt, ref: {protocol, commandId | invocationId}, updatedAt}`.
- **Attempt keys.**
  - Attempt 1's key is `saveWriteKey` itself, the console's key, so the first save from either path is one invocation.
  - Attempt *n > 1* is `save:<identity>:<n>`, derived from the identity and the number, never from a job.
- **Routes under `/command/save-heads`** (owner decision 1), each one Policy transaction:
  - **`GET /command/save-heads/:identity`** (resolve, read only): the head, or none.
    - It reads attempt 1's key as well as the head, so a command or legacy invocation allocated before the head existed is found. A key Policy already holds as `legacy` resolves to that invocation, and nothing is created.
  - **`POST /command/save-heads/:identity/attempts`** (submit): with no head, create it at attempt 1 and allocate the command under the submitter's binding, with its dispatch intent (D-4), in the same transaction.
  - **`POST /command/save-heads/:identity/retries`** (claim retry): compare-and-set the head from attempt *n* (a `failed` command) to *n+1*, and allocate *n+1* under the claimant's binding with its dispatch intent.
    - A `partial` or `uncertain` attempt is refused `attempt-not-retryable`: it goes to reconciliation or repair.
    - A concurrent claimant loses the compare-and-set and gets `adoptable` for *n+1*.
    - The head never advances past a legacy attempt.
- **`adoptable` only for the same underlying save.** On submit or claim, a key already bound is `adoptable`, carrying the winner's execution reference, only when it's the same save: same installation, uid, connection, task and input digest. Only the scope and deadline may differ (one scoped, one not, or two jobs). Any other binding mismatch stays `idempotency-key-reused`, as today.
- **Retries are caller-initiated for M1** (owner decision 2).
  - A job whose attempt fails reports `failed` and keeps the attempt's reference. It never claims another attempt itself.
  - A retry is a new request from the caller: a new save job, or the console's Retry. Its save step resolves the head, sees the failed attempt *n*, and claims *n+1*.
- **A job's save step:**
  1. Resolve. If an attempt exists, adopt it: record `adopted: <ref>`, and observe. The job doesn't own it, so its deadline and cancel never touch it.
  2. If none exists, submit. On `adoptable`, adopt.
  3. If the resolved attempt is `failed` and this job was started as a retry, claim *n+1*. Otherwise report `failed` with the reference.
- **The console** moves to the head in its own later PR, still on version 1. Until then, the console's first save and a job's first save meet on attempt 1's key:
  - a job after an unscoped console save finds that command when it resolves, and adopts it;
  - a console save after a job's gets `adoptable` once the console uses the head. Before that it gets today's answer from the key.
- **The existing `reconcileSave`** reads by key, so it keeps working for attempt 1. Attempts *n > 1* are reconciled through their command ids.

## 7. D-4's wake delivery (owner decision, 2026-12-09)

D-4's wake hint is delivered as an authenticated request through Cloud Tasks, not as work after the answer.
- **Enqueue during the submission.**
  - While `POST /command` (version 2) is still being processed, after Policy has allocated the command and its dispatch intent, the API enqueues a task. The answer is sent only after the enqueue call returns.
  - The task targets the API's own `POST /internal/commands/wake` with `{commandId, generation}`.
  - The task name is derived from the command and generation, so a duplicate enqueue is a no-op.
- **Delivery.**
  - Cloud Tasks sends the task with an OIDC token for a dedicated invoker identity, never `api-run@`.
  - The route verifies it as the sweep route verifies the scheduler: the audience, and a configured caller list.
- **Execution.** The receiving request stays open for its whole worker turn: the takeover at the generation it names, then the run. Cloud Run allocates CPU while a request is being processed, so the turn isn't starved.
- **Kept as they are:**
  - Policy's dispatch intent;
  - lease fencing, which gives a duplicate delivery, a retried task and a racing sweep one owner;
  - the sweeper, as the fallback for a task never delivered.
- **What it needs, each separately approved:**
  - a queue in `graffiticode`;
  - the invoker identity, with `run.invoker` on the API;
  - `api-run@` allowed to enqueue as that invoker;
  - the API's wake route and its configuration.

  `NONBLOCKING_COMMANDS` stays off until all of that is released and verified.
- **A turn longer than the API's request timeout (300 s)** loses its lease, and the sweeper continues the command, as for any stopped owner.

## 8. Rollout order (each step separately approved)

1. **This design**, reviewed and merged as docs.
2. **Policy and API, inert:**
   - the save head (records, routes, `adoptable`, `attempt-not-retryable`);
   - the reference read;
   - the API's and Policy's service-job token restrictions on every path;
   - D-4's wake route.

   They're released Policy-first, as D-4-code is (#595 held until that Policy release).
3. **Common parser and auth:**
   - the `actAs` role `service-job` in common's parser;
   - auth's grant route, signing key, grant format and verifier, and its two purposes.

   Then Policy, auth and the API are each released with that parser, before any registry uses it.
4. **Frontend, inert:**
   - the worker service, the step lease and the grant issuance sequence;
   - the save step and the outcome mapping;

   all behind `SERVICE_WRITES_L0176` (off). The no-writes baseline is unchanged while the switch is off.
5. **IAM and identity:**
   - `jobs-run@`, `jobs-invoker@`, the deny policy and the IAM gate (activation §1);
   - registry `:3` exactly as #589 fixes it;
   - then `:4`, adding `jobs-run@` as a `service-job` `actAs` caller, only after both:
     - step 3's releases;
     - the **verified act-as secret cleanup**, which the boundary owner requires before any new act-as caller. In that cleanup, the console signs `generation` and `effect` grants for the MCP and OpenAPI services through an internal endpoint, which refuses `service-job`, and `ACT_AS_GRANT_SECRET` is removed from `mcp` and `openapi`. It counts as verified only when no serving or still-reachable revision of those services mounts the secret. It's a separate change, [graffiticode-app#192](https://github.com/graffiticode/graffiticode-app/pull/192), independent of this design's auth-only grants.
       - The secret is in `mcp`'s and `openapi`'s `forbiddenEnv` as well as `removeSecrets`, so promotion, release-check and rollback all refuse a revision that still mounts it.
       - The order is console, then `mcp`, then `openapi`. While `mcp` and `openapi` run with `ACT_AS_GRANT_SIGNER=console`, the console can't be rolled back below #192.
       - Whether to also remove `mcp-run@`'s and `openapi-run@`'s IAM access to the secret is an open owner decision, and would be a separate IAM change.
6. **D-3 activation**, activation steps 0–3, including the paired probes, which use this worker.
7. **D-4 activation:** the Cloud Tasks wake (§7), then `NONBLOCKING_COMMANDS`, verified.
8. **The first M1 write:** `SERVICE_WRITES_L0176` on for a canary installation or a named test account first, with the M1 exit evidence:
   - completed, failed, partial and uncertain saves;
   - scope escalation refused;
   - a preview that tries to write refused;
   - an older worker refused a scoped record;
   - a service-job token refused on the bridge, the repair route and an unscoped `/command`.

`sendWrite` stays on version 1 until D-4's production path is enabled and verified. Its move to the save head is its own PR.

## 9. Tests

- **Frontend (`packages/core`):**
  - the outcome table above, read from per-operation evidence, including a reconciliation that settles an `uncertain` occurrence;
  - the state mapping: uncertain plus a reconciliation interrupt makes the job `input_required`, not `failed`;
  - stable step and attempt keys across retries and transport failures;
  - one owner from duplicate tasks plus a sweep;
  - the grant issuance sequence with a crash after each step;
  - observation of an owned pending execution past the deadline and the write grant, with the read grant;
  - deadline handling with the backend unreachable;
  - the no-writes baseline with the switch off.
- **Auth:**
  - grants only for the uid the presented credential proves;
  - deterministic re-issuance;
  - the auth-only key and format;
  - `service-job` purposes refused in any other format, and under the shared secret.
- **Policy (memory and Firestore emulator):**
  - submit with no head is atomic: head, key, invocation and command with its intent, or none of them;
  - `adoptable` only for the same save with a different scope or deadline, and `idempotency-key-reused` for any other mismatch;
  - a claim-retry race has one winner;
  - `partial` and `uncertain` aren't retryable;
  - a legacy key resolves and never advances;
  - heads of two users never collide;
  - service-job `act` claims refused on the paths above.
- **API:**
  - a service-job token refused on unscoped `/command`, on the bridge, on repair and on a save authorization other than its grant's;
  - a read token refused on every write path;
  - `act.sub` must equal the verified caller;
  - the reference read's allowlist and authorization;
  - the D-4 wake route's caller check, and a wake task delivered after the request's own budget ended.
- **End to end** (the API router against a real Policy app, as in `service-scope.spec.js`):
  - a job's save adopting the console's, and the console's adopting a job's;
  - a caller-initiated retry claiming *n+1* after `failed`.

## 10. Owner decisions (2026-12-09)

1. **Head routes:** under `/command/save-heads`. Heads are namespaced by installation, uid and save identity. `adoptable` only for the same underlying save, where only scope and deadline differ.
2. **Retries:** caller-initiated for M1. A job reports failure and keeps its reference.
3. **Grant margin:** 15 minutes, as grace only. An owned pending execution is observed through settlement or reconciliation with read-only authority after write authority expires. No sweep cutoff abandons it.
4. **Worker version:** version 1 first, persisting key and reference and resuming after transport failures. Version 2 after D-4 is enabled and verified.
5. **Operation budget:** a fixed definition limit in logical occurrences. One save is `maxOperations: 1`.
6. **Grant issuer:** auth, from the user's own verified credential, with an auth-only key and a distinct format. The grant is bound to the principal, the job and step, and the immutable save authorization. Its restrictions are enforced on the command, bridge, repair and save-head paths, scoped or not.
7. **Registry:** `:3` exactly as agreed. The `actAs` entry goes into `:4`, after every reader has the parser.

Also decided: D-4's wake is an authenticated request through Cloud Tasks (§7).
