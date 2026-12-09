# M1 / W6: the service-job worker, delegated authority, the L0176 save, and the save head

**Status:** design draft (2026-12-09), for review. It covers the write half of M1 that W6 still owes ([`execution-observation-plan.md`](execution-observation-plan.md), "Frontend work that shipped" and W6). Nothing here is approved to build past a draft, to configure, to release or to activate.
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
- **No save head exists** in Policy or the API.

## 2. The shape

```
MCP caller (API key)
  │ assessment_save / revise+save
  ▼
mcp-service (mcp-run@): authenticate, check entitlement, resolve the connection,
  create the job + its save step + the act-as grant (one transaction), enqueue a wake
  │ Cloud Tasks queue "service-jobs" (invoker: jobs-invoker@, OIDC to the worker)
  ▼
jobs-worker (Cloud Run, runs as jobs-run@, ingress internal)
  │ 1. claims the job's step (lease, generation)
  │ 2. act-as: grant → 5-minute user token (act.sub = jobs-run@, purpose service-job)
  │ 3. resolves the save head (Policy, through the API): adopt, or submit attempt n
  │ 4. scoped POST /command (X-Caller-Identity jobs-run@, user token, serviceScope, deadline)
  │ 5. observes GET /command/:id (?evidence=operations), records the step's evidence
  ▼
job state and external outcome derived from the evidence; job_get reports them
```

- **The worker owns no request body.** It reads its instructions from the job record, never from the task that woke it. That's §1 item 5 of the activation IAM design.
- **The MCP server keeps no user credential.** It signs a narrow grant, exactly as the effects outbox does today.

## 3. The worker (`jobs-run@`)

- **Runtime.** It's a new Cloud Run service, `jobs-worker`, in `graffiticode-app`, running as `jobs-run@graffiticode-app.iam.gserviceaccount.com`.
  - Ingress is `internal`, and it serves no user route.
  - Its only invoker is `jobs-invoker@`, the identity Cloud Tasks and Cloud Scheduler use. `mcp-run@` enqueues tasks naming `jobs-invoker@`, never `jobs-run@`, so `mcp-run@` needs `actAs` on `jobs-invoker@` only.
- **IAM.** This is exactly the design in [`service-scope-activation.md`](service-scope-activation.md) §1, adding no other grant on `jobs-run@`:
  - the tag and conditional deny;
  - the named exemptions (`jobs-run@` itself, the Cloud Run service agent, the named operators);
  - the broad-grant cleanup or the proof that the deny blocks those grants.

  The worker's own roles are Firestore user on the installation database and nothing else.
- **What wakes it.**
  - **A task per job step**, enqueued when the step is recorded. It carries the job id only; everything else is read from Firestore.
  - **A scheduled sweep** (every minute) for non-terminal jobs whose step is due: no live step lease, and not past `deadlineAt + grace`. That covers a lost task, as the command sweeper does for commands.
- **Ownership: a step lease.** Service jobs have no lease today. The save step gets one on its step record: `{owner, generation, leaseExpiresAt}`, taken by compare-and-set, renewed while working.
  - Every step write is conditioned on the generation, so of a duplicate task, a retry and the sweep, one owner works and the rest leave.
  - This reuses the claim and takeover pattern of `app:idempotency.ts` and `generation-jobs.ts`.
- **Re-entry is idempotent.** Each worker turn is a function of the step record:
  - no execution reference yet: resolve the head and adopt or submit (§6);
  - a reference: observe it;
  - settled: derive the job state.

  The backend key and the execution reference are persisted before anything that depends on them (D-5), so a crash between any two calls resumes on the same key.
- **The deadline.**
  - The job's `deadlineAt` is the scope's `deadline`, which Policy bounds to 24 hours after admission.
  - Past it, the worker stops starting work. An adopted, still-pending execution detaches (D-5), and an execution the job owns is left to the backend's own settlement.

## 4. Delegated user authority

The worker acts for the job's principal through a grant the user's authenticated request created. It never holds the user's own credential.

- **A new act-as purpose, `service-job`**, in common's `ACT_AS_PURPOSES` and auth's check.
  - **Subject:** `${jobId}:${stepId}`.
  - **Expiry:** the job's `deadlineAt` plus a small margin, never the effects' 7 days.
  - **Stored** on the step record, as the effects outbox stores its grant.
- **Who mints it: an owner decision (§9, decision 6).** Making `jobs-run@` an exchanger makes every holder of the grant secret able to start writes as any user. Today that is the console and the two relays. Two designs:
  - **(a) The relay signs.** `mcp-run@` signs the grant with the secret it already holds, when it records the step. This is simplest, but a compromised or misbehaving relay of user bodies could then mint a `service-job` grant for any uid and subject, write a matching job record, and have `jobs-run@` write as that user. That's the same reason D-3 keeps relays from issuing scopes.
  - **(b) Auth mints it from the user's own credential (proposed).** A new auth route, for example `POST /internal/service-job-grant {subject, deadline}`, presented with the user's own verified credential: the MCP caller's API key, resolved to its token. Auth signs a `service-job` grant for the uid *that credential proves*, never one the relay names, and audits it.
    - `mcp-run@` only requests a grant for a job it is creating.
    - The `service-job` purpose is never accepted when signed with the shared `ACT_AS_GRANT_SECRET`, only under a key only auth holds (a separate secret, or a new grant version).
    - Taking the grant secret off the relays is a separate cleanup, worth doing either way.
- **The exchange.**
  - `jobs-run@` becomes an `actAs` caller for Graffiticode, with a new role, `service-job`, allowed only the `service-job` purpose.
  - **Parser first.** Today's parser refuses that role and any key but `role`, and with I-1 agreement every reader (Policy, auth, the API) refuses a registry it can't parse. So the common parser change ships, and Policy, auth and the API are each released with it, before any of them pins a registry that uses it. That's the same sequence as `serviceRuntime` (`4be1e8e1`).
  - **Not in `:3`.** [`service-scope-activation.md`](service-scope-activation.md) (#589) fixes `:3` as exactly `:2` plus `jobs-run@`'s `callers.api` entry. The `actAs` entry goes into a later revision, `:4`, unless the owner explicitly revises #589.
  - `mcp-run@` and `openapi-run@` never exchange, as today.
- **What the API checks for a scoped request with an `act` claim** (new, in the API's identity middleware):
  - `act.sub` equals the verified `X-Caller-Identity` caller, so a token exchanged by one worker can't ride another's identity;
  - `act.purpose` is `service-job`;
  - `act.subject`'s job id equals `serviceScope.serviceJobId`.

  A scoped request whose `act` claim fails any of these is refused `service-scope-unverified` before allocation. An unscoped request's `act` handling is unchanged.
- **Policy.** The principal is the act-as uid, which is the job's principal. The issuer is `jobs-run@`. Connection access, grants and connection policy are checked for that uid as today, and the scope can only narrow them (D-3). A connection revoked or disabled after the job started is refused at admission or at the next effect, as for any command.
- **Why not have the MCP server call `/command` itself?** It would be in-request with the caller's API key. But the save outlives the request: a step crashes, a task retries, a deadline is hours long. A narrowly bound grant held by a dedicated worker is the shape the effects outbox already uses.

## 5. The L0176 save command

- **The capability.** `save-revision` becomes `implemented: true` with one operation, `learnosity.write-items`, on L0176 only.
  - `EXECUTION_READY` and `assertServiceCatalogsWriteFree` give way to a per-skill switch, `SERVICE_WRITES_L0176`, off by default.
  - While it's off, the catalog doesn't list the save tool and the baseline test is unchanged.
- **The connection.** A save job needs one.
  - At job creation, the MCP server resolves the item's current connection as the console does (`app:lib/current-connection.ts`).
  - It records the resulting `connectionId` in the envelope, where it becomes part of the job's input digest.
  - No connection means the job is refused (`auth_required`, with the console link), never saved elsewhere.
- **The request** (the scoped route, D-3):

  ```
  POST /command
  X-Caller-Identity: <jobs-run@ ID token, audience urn:graffiticode:api>
  Authorization: <act-as user token>
  { id: taskId, connectionId, idempotencyKey: <attempt key, §6>,
    serviceScope: { serviceId, definitionVersion: <definitionDigest>, serviceJobId: jobId,
                    actions: ["learnosity.write-items"], limits: { maxOperations } },
    deadline: deadlineAt }
  ```

  - **`maxOperations`** comes from the service definition: the item's question count, plus one for the item, capped by the definition's limit.
- **Contract version.** The worker uses version 1 until D-4 is enabled, which is acceptable because it is itself a background request with its own CPU. Once version 2 is on, it switches, and observes by polling as it does anyway.
- **Observation and evidence.** `GET /command/:id?evidence=operations` gives the per-operation outcomes and provider references (W1).
  - The step records them, and `aggregateExternalOutcome` derives the job's external outcome.
  - `written()` then judges completion: `applied` with provider references, or `partially_applied` only where the definition permits exclusions.
- **The mapping**, with `uncertain` the case M1's exit evidence must show:

| Command | External outcome | Job state |
| --- | --- | --- |
| `completed` | `applied` | `completed` (if `written()` passes), else `failed` with the finding |
| `failed`, nothing applied | `not_started` | `failed`; retryable through the head (§6) |
| `partial` | `partially_applied` | `failed`, or `completed` where exclusions are permitted; never retried, it goes to repair |
| `uncertain` | `unknown` | `input_required` with a reconciliation interrupt, **never `failed`** (plan W6 tests) |
| `pending` at the deadline | `pending` | adopted: `failed`, `detached`, with the reference; owned: stays `working` until the backend settles |

## 6. The save head and adoption (D-5)

The head is Policy's, because Policy already holds the keys and command records it must commit with (D2a).

- **The record.** `save-heads/{installation}:{saveIdentity}` in the `policy` database.
  - `saveIdentity` is `saveWriteKey(item, task, connection)` without the `save:` prefix.
  - It holds `{attempt, ref: {protocol, commandId | invocationId}, updatedAt}`.
- **Attempt keys:**
  - Attempt 1's key is `saveWriteKey` itself, the console's key. So the first save, from either path, is one invocation.
  - Attempt *n > 1* is `save:<identity>:<n>`, derived from the identity and the number, never from a job.
- **Three Policy operations**, each one transaction, reached through new API routes under `/command/save-heads/…`, with the user's token, plus the act-as token for a job:
  - **Resolve** (read only): the head, or none. A key Policy already holds as `legacy` resolves to that invocation and creates nothing.
  - **Submit:** with no head, create it at attempt 1 and allocate the command under the submitter's binding (scope and deadline for a job, none for the console), with its dispatch intent (D-4) in the same transaction.
    - If the key is already bound differently (another scope, or none), the answer is a new refusal, **`adoptable`**, carrying the winner's execution reference. The submitter adopts it and never rebinds.
    - Today's answer to that case is `idempotency-key-reused`. `adoptable` replaces it only for save keys.
  - **Claim retry:** a compare-and-set from attempt *n* (a `failed` command) to *n+1*, allocating *n+1* under the claimant's binding with its dispatch intent.
    - A `partial` or `uncertain` attempt is refused (`attempt-not-retryable`): it goes to reconciliation or repair.
    - A concurrent claimant loses the compare-and-set and gets `adoptable` for *n+1*.
    - The head never advances past a legacy attempt.
- **A job's save step:**
  1. Resolve. If there is an attempt, adopt it: record `adopted: <ref>` and observe. The job doesn't own it, so its deadline and cancel never touch it.
  2. Otherwise submit, and on `adoptable`, adopt.
  3. When the adopted or owned attempt settles `failed` and the job's definition allows a retry, claim *n+1* and submit.
- **The console** moves to the head in its own later PR, still on version 1. Until then, the console's first save and a job's first save meet on attempt 1's key, and Policy's binding check decides:
  - a job after an unscoped console save gets `adoptable` once the head exists;
  - before that change, the job resolves the key as an existing command and adopts it.

  That is why the head's resolve must also find a command allocated before the head existed: it reads the key, not just the head.
- **The existing `reconcileSave`** reads by key, so it keeps working for attempt 1. Attempts *n > 1* are reconciled through their command ids.

## 7. Rollout order (each step separately approved)

1. **This design**, reviewed and merged as docs.
2. **Policy and API, inert:**
   - the save head (records, routes, `adoptable`, `attempt-not-retryable` and the act-as `service-job` purpose), unused while nothing calls it;
   - the API's `act` checks for scoped requests;
   - released Policy-first, as D-4-code is.
3. **Common parser and auth:**
   - the `actAs` role `service-job` in common's parser;
   - auth's `service-job` purpose, and the grant route if design (b) is chosen.

   Then Policy, auth and the API are each released with that parser, before any registry uses it.
4. **Frontend, inert:** the worker service, the step lease, the grant, the save step and the outcome mapping, behind `SERVICE_WRITES_L0176` (off). The no-writes baseline is unchanged while it's off.
5. **IAM and identity:**
   - `jobs-run@`, `jobs-invoker@`, the deny policy and the IAM gate (activation §1);
   - registry `:3` exactly as #589 fixes it (`jobs-run@` as `serviceRuntime` for the API);
   - then `:4`, adding `jobs-run@` as a `service-job` `actAs` caller, only after step 3's parser releases.
6. **D-3 activation**, activation steps 0–3, including the paired probes, which use this worker.
7. **The first M1 write:** `SERVICE_WRITES_L0176` on in a canary installation or for a named test account first, with the M1 exit evidence: completed, failed, partial and uncertain saves, scope escalation refused, a preview that tries to write refused, and an older worker refused a scoped record.

`sendWrite`'s move to version 2 waits for D-4's production path to be enabled and verified. Its move to the save head is its own PR.

## 8. Tests

- **Frontend (`packages/core`):**
  - the outcome table above, and the plan's state mapping (an uncertain command plus a reconciliation interrupt makes the job `input_required`, not `failed`);
  - stable step and attempt keys across retries;
  - one owner from duplicate tasks plus a sweep;
  - grant subject and expiry;
  - deadline handling with the backend unreachable;
  - the no-writes baseline with the switch off.
- **Policy (memory and Firestore emulator):**
  - submit with no head is atomic: head, key, invocation and command with its intent, or none of them;
  - `adoptable` on a differently bound key;
  - a claim-retry race gives one winner;
  - `partial` or `uncertain` isn't retryable;
  - a legacy key resolves and never advances.
- **API:**
  - a scoped request whose `act.sub` differs from the caller, whose purpose is wrong, or whose subject is another job's, is refused before allocation;
  - unscoped `act` requests are unchanged.
- **End to end** (API router against a real Policy app, as in `service-scope.spec.js`):
  - a job's save adopting the console's;
  - a console save after a job's adopting it;
  - a retry claim after `failed`.

## 9. Open decisions for the owner

1. **Where the head's routes live:** under `/command` (proposed), or a separate `/saves` resource.
2. **Retries per job:** whether a job claims retry *n+1* itself, or only reports `failed` and leaves the retry to its caller.
3. **The grant's margin past `deadlineAt`.** Proposed: 15 minutes, so observation after the deadline can still read.
4. **The worker's contract version before D-4 is on:** version 1 (proposed), or wait for version 2.
5. **`maxOperations`:** from the item's question count (proposed), or a fixed limit in the definition.
6. **Who mints `service-job` grants** (§4): (b) auth, from the user's own verified credential (proposed), or (a) the relay `mcp-run@`, with the risk stated. Separately: whether to take `ACT_AS_GRANT_SECRET` off `mcp` and `openapi`.
7. **Registry content:** the `actAs` entry in a later `:4` (proposed, keeping #589's `:3`), or an explicit revision of #589.
