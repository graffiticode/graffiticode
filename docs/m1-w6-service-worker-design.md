# M1 / W6: the service-job worker, delegated authority, the L0176 save, and the save head

**Status:** design draft (2026-12-09), revised with the owner's decisions (§10) and two rounds of corrections. For review; still a draft. It covers the write half of M1 that W6 still owes ([`execution-observation-plan.md`](execution-observation-plan.md), "Frontend work that shipped" and W6). Nothing here is approved to build past a draft, to configure, to release or to activate.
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
  │ 5. observes the execution until it settles or is reconciled, with renewable
  │    read-only authority once write authority has expired (§3, §4)
  │ every turn bounded: soft stop, hard stop, fenced recovery (§3)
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
    - A step whose grants are stored (`grant: "issued"`) is ready for the sweep, whether or not its task was ever enqueued. A crash between persisting the grants and enqueuing the wake costs at most one sweep interval, and the user never has to return (§4).
    - Only a step with no stored grants (`grant: "pending"`) waits for the user's credential.
- **Ownership: a step lease.** Service jobs have no lease today. The save step gets one on its step record, `{owner, generation, leaseExpiresAt}`, taken by compare-and-set and renewed while working.
  - Every step write is conditioned on the generation. So of a duplicate task, a retry and the sweep, one owner works and the rest leave.
  - It reuses the claim and takeover pattern of `app:idempotency.ts` and `generation-jobs.ts`.
- **Re-entry is idempotent.** Each worker turn is a function of the step record:
  - no execution reference yet: resolve the head, then adopt or submit (§6);
  - a reference: observe it;
  - settled or reconciled: derive the job state.

  The attempt key is persisted before submission, and the execution reference as soon as it's known (D-5). A transport failure or a crash between any two calls resumes on the same key and reference, never a new one.
- **A bounded turn.** Cloud Run's request timeout ends the request, not the work: the container keeps running, and so would an unbounded turn and its lease renewal ([request timeout](https://docs.cloud.google.com/run/docs/configuring/request-timeout)). The turn therefore bounds itself, from its own clock, never from the transport:
  - **Budgets.** With the worker's request timeout `T` (300 s), and the task's `dispatchDeadline` set to `T`, the turn has a soft stop at `T − 90 s` (210 s) and a hard stop at `T − 30 s` (270 s).
  - **At the soft stop**, the turn starts nothing new: no submit, adoption, claim, takeover or effect bind, and no new observation call. No new lease renewal is sent. Every outgoing call made before it carries the hard stop as its deadline.
  - **Between the soft and hard stops**, a call already in flight may return, and its result is recorded under the turn's generation, as usual.
  - **At the hard stop**, the turn returns.
    - With nothing in flight, it first releases its lease by compare-and-set on its generation, so the sweep's next pass, or a continuation task named for the next turn, takes the step at once.
    - With a call still in flight, it returns without releasing, and the lease runs out on its own.
  - **The lease's real expiry is the store's.** The lease's term is 60 s, renewed every 20 s, and no renewal is sent after the soft stop. That doesn't mean it has lapsed by the hard stop. A renewal sent just before the soft stop can commit later, and its commit sets the expiry 60 s from then. The turn's own clock never decides that a lease has expired.
    - A takeover, by the sweep or a continuation task, is the store's compare-and-set against the lease's recorded expiry and generation: Policy's for a command, the step record's for a job step. It succeeds only once that recorded expiry has passed, by the store's clock.
    - Until then, recovery waits, and the sweep retries on its next pass.
  - **What survives the stop.** A step write is fenced by generation, so a call that returns after a new owner has taken over can't change the step. An effect whose outcome never came back stays unresolved in Policy (`lost-response`, then `uncertain`), and the job reports it as §5 does, never as `failed`. The next owner resumes from the step record, on the same key and reference.
- **Contract version.** The worker submits under version 1 at first, which is acceptable because it is itself a background request with its own CPU. A lost answer is resolved by resubmitting the same key, which Policy answers from the record. It moves to version 2 only after D-4 is enabled and verified.
- **The deadline.** The job's `deadlineAt` is the scope's `deadline`, which Policy bounds to 24 hours after admission.
  - **Before it:** the worker may submit, adopt and observe.
  - **After it:** the worker starts nothing new. Policy refuses admission and new effects anyway (D-3).
  - **An adopted execution still pending at the deadline,** a legacy invocation included: the job detaches, ending `failed`, `detached`, with the reference, and its external outcome stays `pending` (D-5). The execution or invocation itself is untouched: it isn't cancelled, marked or retried.
  - **An execution the job owns** is never abandoned. The worker goes on observing it, on the sweep's cadence with backoff, until it settles, or, if it is `uncertain`, until a reconciliation the caller starts settles it. Past the write grant's 15-minute grace, it observes with renewable read-only authority (§4, "Observation authority").

## 4. Delegated user authority

The worker acts for the job's principal through grants that auth issues from the user's own verified credential. It never holds that credential, and no relay can mint a grant.

- **Two act-as purposes**, in common's `ACT_AS_PURPOSES` and in auth:
  - **`service-job`** (write): exchanged for a token that may submit exactly the job's save (below). It expires at `deadlineAt + 15 minutes`. The 15 minutes are grace for a submission already under way, not the observation window.
  - **`service-job-observe`** (read only): exchanged for a token that may only read (below). It has a short term and is renewed only while the job's execution is unsettled ("Observation authority", below). Its expiry is never tied to the retry window, which starts only when the job is terminal.
- **The issuer is auth** (owner decision 6).
  - The MCP server presents the caller's own verified credential (its API key, resolved to its token) to a new auth route, `POST /internal/service-job-grants`.
  - Auth signs both grants for the uid that credential proves, never one the relay names, and audits the issuance.
  - **An auth-only signing key and a distinct grant format.** The grants are signed with a key only auth holds (`SERVICE_JOB_GRANT_KEY`, never mounted on an app service), in their own format (`svc-grant.v1`), with their own verifier. A shared-key grant under a new version number is not enough, and the `service-job` purposes are refused in any other format.
  - The relays keep no way to mint them. Taking `ACT_AS_GRANT_SECRET` off `mcp` and `openapi` is its own cleanup, together with removing their IAM access to it, and both must be verified before `:4` (§8, step 5).
- **What a grant binds:**
  - the **principal**: installation and uid;
  - the **job and step**: `${jobId}:${stepId}`;
  - the **save authorization**, immutable once issued: the save identity (item, task, connection), the input digest, the definition digest, the one action (`learnosity.write-items`), `maxOperations: 1`, and the deadline. Its digest goes into the grant and, through the exchange, into the token's `act` claim (`act.authz`).
- **Issuance is idempotent and survives a crash before dispatch.** Auth can't join the app's Firestore transaction, so:
  1. The MCP server records the job and its save step, with `grant: "pending"`, the save authorization and the write grant's fixed expiry, in one Firestore transaction.
  2. It asks auth for the grants, with idempotency key `installation:jobId:stepId`.
     - On first use, auth stores an issuance record under that key: the principal, the save authorization's digest, the write grant's expiry and the grants it signed.
     - A repeat with the same key and the same fields gets the stored grants back.
     - A repeat whose principal, authorization or expiry differs in any field is refused `grant-request-mismatch`, and nothing is signed. The key can never be rebound to another save.
     - Auth audits every request, refusals included.
  3. It persists the grants on the step, only if none are stored yet, and marks it `grant: "issued"`.
  4. It enqueues the wake.

  What a crash leaves:
  - **After step 3** (grants stored, no task): nothing waits on the user. The sweep dispatches every step whose grants are stored (§3), so the job proceeds as if the task had been delivered.
  - **Before step 3** (no grants stored, even if auth signed them): the step stays `grant: "pending"`. Only this case needs the user's credential, which the worker never has. The caller's next `job_get` or retry repeats steps 2 to 4, and auth's issuance record returns the same grants. Otherwise the sweep ends the job `failed` with `grant-unavailable` at its deadline. Nothing was submitted.
- **Observation authority.** Read authority lasts as long as the execution is unsettled, is renewable only by the worker, can be revoked, and still ends.
  - **Term.** Each `service-job-observe` grant is valid for 24 hours from issuance, clipped to the observation period's cap (below). Auth issues the first with the write grant (step 2).
  - **Clipping.** A grant never outlives its period's cap: its expiry is the earlier of issuance plus 24 hours and the cap. A token exchanged from it expires at the earlier of 5 minutes and the grant's expiry. Auth signs these clipped expiries; the worker doesn't compute them.
  - **Renewal.** `POST /internal/service-job-grants/renew`, called by `jobs-run@` (Google ID token, its registry `actAs` entry) with its current, unexpired observe grant and the execution reference.
    - Auth verifies the grant and its issuance record, then asks Policy, read only, whether that execution is still unsettled, for the grant's principal and save authorization. An adopted legacy invocation is answered as the legacy read below answers it.
    - Unsettled means: a command not yet settled, an occurrence still `pending`, or an `uncertain` occurrence with no settled reconciliation or ledger entry.
    - If it is, auth issues the next grant in the chain, with the same binding, a sequence number one higher and another 24-hour term, clipped to the cap, and records it on the issuance record. The execution reference is bound as "Binding the execution reference" (below) describes. If it isn't, the renewal is refused `execution-settled`.
    - The worker renews when less than a third of the term remains. A grant that lapses without renewal (say, a long worker outage) can't be renewed. It is restored only by reauthorization (below).
  - **Revocation.** The issuance record carries `revokedAt`. Auth checks it at every exchange and every renewal, so a revocation takes effect within the 5-minute life of a token already exchanged. It is set when:
    - the user cancels the job and asks to stop observing it;
    - the user's account is disabled, or the credential the grant came from is revoked;
    - the installation revokes service-job act-as.

    **Installation-wide revocation is an operator's act** (owner's decision, 2026-12-11). Only the owner, or a human operator the owner names, acting on the owner's approval, revokes an installation, with `scripts/service-job-revoke.js`. No frontend or worker has a revocation endpoint, and nothing in a request path writes the watermark.
    - `preview` shows the installation (which must be listed in the registry auth pins), the current and proposed cutoffs, and counts of its issuance records. It writes nothing.
    - `revoke` advances `service-job-revocations/<installation>.revokedBefore` only forward. Every record created at or before it is refused at its next exchange, renewal or reauthorization. It refuses a cutoff after now, and a watermark that changed since the preview (`--expect-previous`).
    - In the same transaction it creates `service-job-revocation-audit/<actId>`, recording the operator authenticated through token-info (a user, never a service account), the reason, the time, the installation, and the previous and new cutoffs. No credential, grant, token, uid or job goes in it.
    - The transaction is `@graffiticode/auth/service-job-revocations`, tested against the emulator.

    A revoked job keeps its last observed state and outcome. Nothing at the provider changes.
  - **Eventual expiry.** The first observation period's cap is 30 days after the execution's admission. Renewal stops at the cap, and no grant or token outlives it. A job that reaches it, still unsettled, stays `input_required` with `observation-expired`, and its outcome stays as last observed. Once the execution settles, the last grant simply runs out, and nothing renews it.
  - **Reauthorization: a new observation period.** Only fresh user authentication can start one, through its own operation, `POST /internal/service-job-grants/reauthorize`. It is never the issuance route repeated: a repeat of the original issuance key still returns the original grants, expired or not (step 2).
    - The MCP server calls it on the caller's `job_get` or retry, presenting the caller's freshly verified credential, the issuance key and the job's execution reference.
    - Auth requires the credential to prove the issuance record's uid, and the record to be unrevoked. The execution reference is checked, or bound if the record has none, as below.
    - It issues only a new `service-job-observe` grant, in a new period numbered one higher, with its cap 30 days after reauthorization. It never issues or extends a write grant.
    - The write grant's deadline, the save authorization and its digest, and the execution reference are copied unchanged from the issuance record. A request that names any of them differently is refused `grant-request-mismatch`.
    - Auth audits every reauthorization, refusals included.
  - **Binding the execution reference.** The issuance record holds at most one execution reference, and it never changes once set.
    - **When the record has one,** every renewal and reauthorization must name the same reference, or it is refused `grant-request-mismatch`.
    - **When it has none,** the first renewal or reauthorization that names one binds it. That covers a worker that stopped after submitting and stayed down until the first grant expired, so no renewal ever ran. Binding works like this:
      1. Auth asks Policy, read only, to validate the reference against the record's immutable principal and save authorization.
         - For a command: its installation and uid, and its connection, task and input digest must be the save authorization's, and its key must be an attempt key of that save identity.
         - For a legacy invocation: it must be the one Policy holds under attempt 1's key for that save identity, with the same uid.
         - Anything else is refused `execution-mismatch`, and nothing is bound.
      2. Auth binds the validated reference in one transaction on the issuance record, conditioned on the record still having no reference. If a concurrent request bound one first, this request is checked against that reference instead, and refused if it differs.
      3. Only after the bind does auth issue the observe grant.
    - The binding never issues or extends write authority, and never changes the deadline or the save authorization.
  - **Retry window.** It applies only after the job is terminal, as D-1's key retention does. It never shortens observation of an unsettled execution, and it never extends a grant.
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
    - allowed: the legacy invocation read in §6, for an invocation whose uid is the token's and whose idempotency key is attempt 1's key for the grant's save identity;
    - every write path, the bridge included: refused. That covers `POST /command` with a legacy key, which would run the legacy compile path.
  - **Both tokens** may use the read paths, under the read token's conditions. The worker reads with the write token until it expires, then with the read token.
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
  - Each row's `outcome` already follows Policy's precedence: a repair's or a reconciliation's settled ledger status, then the recorded outcome, then a refused bind, else `pending`.
  - **The adapter.** Each row becomes one `EffectEvidence` whose `recorded` is the row's `outcome`, with no `ledger` or `reconciled` field, since Policy's precedence is already applied. `aggregateExternalOutcome` is used unchanged, with its rules in their existing order:
    1. any `pending` occurrence → `pending`;
    2. else any `uncertain` occurrence, settled as uncertain → `unknown`;
    3. else every occurrence `failed` → `not_started`;
    4. else every occurrence `completed` → `applied`;
    5. else → `partially_applied`. That includes a single `partial` occurrence, as well as a mix of `completed` with `failed` or `partial`.
  - **Empty evidence isn't settled evidence.** `aggregateExternalOutcome([])` is `not_started`, which is right only for a command that settled without binding an occurrence. So the job aggregates only once the command itself is settled. While it isn't, with no rows or some, the external outcome is `pending` and the job stays `working`, whatever the rows say. A crashed owner, a lease takeover or a slow bind never ends a job `failed`.
  - So a reconciliation that settles an `uncertain` occurrence changes the job's outcome on the next observation, without a new command.
  - An adopted legacy invocation is mapped the same way, from the legacy read's rows (§6).
- **Provider references for `written()`: a new reference-only read.** The operation evidence carries receipt ids, not Learnosity references, and `written()` needs the references.
  - A new route, `GET /command/:id/references`, answers per occurrence: `{stage, occurrenceId, operationId, references: {items: [ref], questions: [ref]}}`.
  - The references are read from Broker's receipt for that `operationId`. Only reference fields are returned, from an allowlist: no content, no payload, no provider response.
  - It's authorized like `GET /command/:id`: the command's principal, including a `service-job-observe` token for that save.
  - `written()` passes only when every applied occurrence has its references.
- **The mapping.** Rows are checked top to bottom, matching the aggregator's order. `uncertain` is the case M1's exit evidence must show.

| Command and evidence | External outcome | Job state |
| --- | --- | --- |
| adopted legacy invocation, not settled, `escalation: "reconcile"`, before the deadline | `pending` | `input_required` with a reconciliation interrupt; observation continues |
| command (or legacy invocation) not settled, with or without rows | `pending` | `working`, observed until it settles (no cutoff) |
| settled, any occurrence `pending` | `pending` | `working`, observed until it settles |
| adopted (command or legacy), still `pending` at the deadline | `pending` | `failed`, `detached`, with the reference; the execution is untouched |
| settled, any occurrence `uncertain` | `unknown` | `input_required` with a reconciliation interrupt, **never `failed`**; observation continues |
| settled, every occurrence `failed`, or none bound | `not_started` | `failed`, keeping the attempt's reference; no automatic retry (§6) |
| settled, every occurrence `completed` | `applied` | `completed` if `written()` passes, else `failed` with the finding |
| settled, anything else (a single `partial`, or a mix) | `partially_applied` | `failed` (the definition permits no exclusions for M1); never retried, it goes to repair or reconciliation |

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
- **`GET /command/save-heads/:identity/legacy/:invocationId`** (legacy read, read only). This is how an adopted legacy invocation is observed. It never runs the legacy compile path, never allocates, and never manufactures a command record (D-5).
  - **Authorization.** The invocation must be the one Policy holds under attempt 1's key for `:identity`, and its uid must be the caller's. For a service-job token, `:identity` must also be the grant's save identity (§4). Anything else is refused `404`, so the route reveals nothing about other users' invocations.
  - **What it reads.** Policy's invocation record (uid, binding, `createdAt`), and Broker's receipts for that invocation's key and connection, the same receipts `reconcileSave` finds.
  - **What it answers.** `{protocol: "legacy", invocationId, settled, escalation, rows}`. Each row, one per receipt, is `{operationId, outcome, references}`, with `outcome` one of `completed`, `failed`, `partial` or `uncertain`, and `references` from the §5 allowlist. No payload, content or provider response is returned.
  - **When it's settled.** A legacy invocation has no lease and no settlement record, and elapsed time is never proof that it's done: Cloud Run can go on processing after its request timeout ([request timeout](https://docs.cloud.google.com/run/docs/configuring/request-timeout)). It is `settled: true` only on evidence: a final receipt for the save's write, or a settled reconciliation of attempt 1's key. Until then it is `settled: false`.
  - **Escalation, not settlement.** If the invocation is older than the legacy path's request timeout (300 s) plus 60 s and has no final receipt, the read answers `escalation: "reconcile"`, still with `settled: false`.
    - The job goes to `input_required`, with a reconciliation interrupt for `reconcileSave` on attempt 1's key, which the caller starts. Its external outcome stays `pending`.
    - The job keeps observing. A later receipt, or the reconciliation settling, updates the rows and settles the invocation, and the job maps it as usual.
    - Elapsed time never authorizes a retry, never marks the invocation `failed` or `uncertain`, and never ends observation. The threshold only prompts reconciliation before the job's deadline. At the deadline, the adopted-execution rule applies (§3, D-5): the job ends `failed`, `detached`, keeping the reference with external outcome `pending`, and the invocation is untouched.
  - The job maps the rows with §5's adapter and table. The head never advances past a legacy attempt, so a `failed` legacy save is retried only by the console's existing path, not by a claim.
- **`adoptable` only for the same underlying save.** On submit or claim, a key already bound is `adoptable`, carrying the winner's execution reference, only when it's the same save: same installation, uid, connection, task and input digest. Only the scope and deadline may differ (one scoped, one not, or two jobs). Any other binding mismatch stays `idempotency-key-reused`, as today.
- **Retries are caller-initiated for M1** (owner decision 2).
  - A job whose attempt fails reports `failed` and keeps the attempt's reference. It never claims another attempt itself.
  - A retry is a new request from the caller: a new save job, or the console's Retry. Its save step resolves the head, sees the failed attempt *n*, and claims *n+1*.
- **A job's save step:**
  1. Resolve. If an attempt exists, adopt it: record `adopted: <ref>`, and observe it, through `GET /command/:id` for a command and the legacy read for a legacy invocation. The job doesn't own it, so its deadline and cancel never touch it.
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
- **Execution.** The receiving request stays open for its worker turn: the takeover at the generation it names, then the run. Cloud Run allocates CPU while a request is being processed, so the turn isn't starved.
- **A bounded turn,** as the worker's is (§3), because Cloud Run's timeout doesn't stop the process or its lease renewal:
  - The task's `dispatchDeadline` is the API's request timeout `T` (300 s).
  - The turn runs under its own deadline (`runWithDeadline` from `deadline.js`), never the request's, with a soft stop at `T − 90 s` (210 s) and a hard stop at `T − 30 s` (270 s).
  - At the soft stop, it binds no new effect, starts no new stage, takes over nothing and sends no new lease renewal. A call in flight may finish until the hard stop, and its outcome is recorded under the turn's generation.
  - At the hard stop, the route answers. With nothing in flight, the turn first releases the lease on its generation, and the sweeper continues the command. With a call in flight, it answers without releasing. The lease then lapses at the expiry Policy recorded, which a renewal committed late can push past the hard stop. The sweeper takes over only once Policy's recorded expiry has passed (§3).
  - A late result can't overwrite a new owner's, because of lease fencing. An effect whose outcome never came back stays unresolved in Policy (`lost-response`, then `uncertain`), and is never marked failed.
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
- **Independent of M1.** D-4's activation is its own track. M1's first write uses the version-1 worker (§3), so it doesn't wait for D-4, and D-4 doesn't wait for M1. The worker moves to version 2 only after D-4 is enabled and verified.

## 8. Rollout order (each step separately approved)

1. **This design**, reviewed and merged as docs.
2. **Policy and API, inert:**
   - the save head (records, routes, `adoptable`, `attempt-not-retryable`);
   - the reference read and the legacy invocation read;
   - Policy's read-only "unsettled" answer and execution-reference validation, which auth's renewal and reauthorization use;
   - the API's and Policy's service-job token restrictions on every path;
   - D-4's wake route.

   They're released Policy-first, as D-4-code is (#595 held until that Policy release).
3. **Common parser and auth:**
   - the `actAs` role `service-job` in common's parser;
   - auth's grant route, signing key, grant format and verifier, and its two purposes;
   - auth's issuance records (`grant-request-mismatch`), observe-grant renewal and revocation.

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
     - the **verified act-as secret cleanup**, which the boundary owner requires before any new act-as caller. In that cleanup, the console signs `generation` and `effect` grants for the MCP and OpenAPI services through an internal endpoint, which refuses `service-job`, and `ACT_AS_GRANT_SECRET` is removed from `mcp` and `openapi`. It's a separate change, [graffiticode-app#192](https://github.com/graffiticode/graffiticode-app/pull/192), independent of this design's auth-only grants.
       - The secret is in `mcp`'s and `openapi`'s `forbiddenEnv` as well as `removeSecrets`, so promotion, release-check and rollback all refuse a revision that still mounts it.
       - The order is console, then `mcp`, then `openapi`. While `mcp` and `openapi` run with `ACT_AS_GRANT_SIGNER=console`, the console can't be rolled back below #192.
       - **IAM access is removed too** (owner decision 8). After the `mcp` and `openapi` releases, a separately reviewed IAM change removes `mcp-run@`'s and `openapi-run@`'s access to the secret. Removing the mount alone isn't enough, since an identity with `secretmanager.versions.access` can still read the secret through the Secret Manager API ([access control](https://docs.cloud.google.com/secret-manager/docs/access-control)).
       - The cleanup counts as verified only when both are true:
         - no serving or still-reachable revision of `mcp` or `openapi` mounts the secret;
         - neither `mcp-run@` nor `openapi-run@` has effective `secretmanager.versions.access` on it. That is checked on the secret, the project, the folder and the organization, including inherited and group grants and broader roles that carry the permission (for example `roles/secretmanager.admin`, `roles/owner`), and confirmed with the Policy Troubleshooter for each identity.
       - **The Troubleshooter is enabled.** `policytroubleshooter.googleapis.com` was enabled in `graffiticode-app` on 2026-12-09, with the boundary owner's approval, for this verification only. No IAM grant or revocation came with it. Name the secret by project number: `//secretmanager.googleapis.com/projects/290218862769/secrets/ACT_AS_GRANT_SECRET`. The project id gives `INVALID_ARGUMENT`.
       - **Baseline (read only, 2026-12-09):**
         - `mcp-run@`, `openapi-run@` and `console-run@` are each `GRANTED` only through their own secret-level `secretAccessor` binding. Project and organization are `NOT_GRANTED`.
         - No folder sits between the project and the organization, and no group or domain member holds anything at project level.
         - Deny shows `UNKNOWN_INFO`, because the operator can't read deny policies. With allow `NOT_GRANTED`, the expected overall result is `CANNOT_ACCESS`, as the project-level check already shows.
       - **Order (set by the boundary owner, recorded in #192):**
         1. Release `mcp` and `openapi`, and retire every reachable revision that mounts the secret.
         2. Remove the two bindings, as a separately approved IAM change.
         3. The Troubleshooter shows `CANNOT_ACCESS` for `mcp-run@` and `openapi-run@`, with `console-run@` still `GRANTED`.
         4. Only then is the cleanup recorded as verified.
6. **D-3 activation**, activation steps 0–3, including the paired probes, which use this worker.
7. **The first M1 write:** `SERVICE_WRITES_L0176` on for a canary installation or a named test account first, with the M1 exit evidence:
   - completed, failed, partial and uncertain saves;
   - scope escalation refused;
   - a preview that tries to write refused;
   - an older worker refused a scoped record;
   - a service-job token refused on the bridge, the repair route and an unscoped `/command`.

**D-4 activation is a separate track,** not a step of M1 and not one of its gates (§7). It goes in this order: D-4-code's Policy release (#595 stays held until then), then the Cloud Tasks wake (§7), then `NONBLOCKING_COMMANDS`, verified. It can come before or after step 7.

`sendWrite` stays on version 1 until D-4's production path is enabled and verified. Its move to the save head is its own PR.

## 9. Tests

- **Frontend (`packages/core`):**
  - the outcome table above, read from per-operation evidence, including a reconciliation that settles an `uncertain` occurrence;
  - `aggregateExternalOutcome`'s order kept: `pending` beats `uncertain`; a single `partial` is `partially_applied`; settled `uncertain` is `unknown`;
  - an unsettled command with no evidence rows keeps the job `working`, never `failed`;
  - the state mapping: uncertain plus a reconciliation interrupt makes the job `input_required`, not `failed`;
  - stable step and attempt keys across retries and transport failures;
  - one owner from duplicate tasks plus a sweep;
  - the grant issuance sequence with a crash after each step. After step 3, the sweep dispatches the job with no user action. Before it, only `job_get` or a retry recovers it;
  - the bounded turn, with a fake clock: nothing new started and no renewal after the soft stop; the lease released at the hard stop when idle; a late result after a takeover is fenced out; an effect with no outcome left unresolved;
  - a delayed renewal: one sent just before the soft stop commits after it, the recorded expiry moves past the hard stop, and no takeover succeeds until that recorded expiry has passed;
  - observation of an owned pending execution past the deadline and the write grant, with the read grant, across several renewals;
  - an adopted legacy invocation observed through the legacy read, with no command created and nothing re-executed;
  - a legacy invocation with no receipt past the 60 s threshold: `input_required` with a reconciliation interrupt, still observed, never retried or failed; a later receipt settles it;
  - an adopted legacy invocation still unsettled at the job's deadline: `failed`, `detached`, with the reference and external outcome `pending`, and the invocation untouched;
  - deadline handling with the backend unreachable;
  - the no-writes baseline with the switch off.
- **Auth:**
  - grants only for the uid the presented credential proves;
  - a repeated issuance key returns the stored grants, and one with any changed field is refused `grant-request-mismatch`;
  - renewal only for `jobs-run@` with an unexpired observe grant, only while Policy reports the execution unsettled, and never past the cap;
  - revocation refused at the next exchange and renewal;
  - grant and token expiries clipped to the period's cap;
  - reauthorization: needs a fresh credential for the same uid and the recorded execution reference; it starts a new period, never issues a write grant, and refuses any changed deadline, authorization or reference; the original issuance key still returns the original grants;
  - recovery with no recorded reference: the submission succeeds, the worker stops before its first renewal, and the first observe grant expires. Fresh user authentication then has Policy validate the reference, binds it, and restores observation, with no write grant issued;
  - a reference that fails Policy's validation is refused `execution-mismatch` and isn't bound; two concurrent binds of different references leave one bound and refuse the other; once bound, any other reference is refused;
  - the auth-only key and format;
  - `service-job` purposes refused in any other format, and under the shared secret.
- **Policy (memory and Firestore emulator):**
  - submit with no head is atomic: head, key, invocation and command with its intent, or none of them;
  - `adoptable` only for the same save with a different scope or deadline, and `idempotency-key-reused` for any other mismatch;
  - a claim-retry race has one winner;
  - `partial` and `uncertain` aren't retryable;
  - a legacy key resolves and never advances;
  - the legacy read: only for attempt 1's invocation of that identity and that uid, `404` otherwise, allowlisted fields only, and no allocation or compile;
  - the "unsettled" answer for a command, an `uncertain` occurrence awaiting reconciliation, and a legacy invocation, including one past the escalation threshold;
  - the reference validation: a command or legacy invocation of the same principal and save authorization passes, and one of another uid, connection, task, input digest or save identity fails;
  - heads of two users never collide;
  - service-job `act` claims refused on the paths above.
- **API:**
  - a service-job token refused on unscoped `/command`, on the bridge, on repair and on a save authorization other than its grant's;
  - a read token refused on every write path;
  - `act.sub` must equal the verified caller;
  - the reference read's allowlist and authorization;
  - the D-4 wake route's caller check, and a wake task delivered after the request's own budget ended;
  - the wake turn's soft and hard stops, as for the worker.
- **End to end** (the API router against a real Policy app, as in `service-scope.spec.js`):
  - a job's save adopting the console's, and the console's adopting a job's;
  - a caller-initiated retry claiming *n+1* after `failed`.

## 10. Owner decisions (2026-12-09)

1. **Head routes:** under `/command/save-heads`. Heads are namespaced by installation, uid and save identity. `adoptable` only for the same underlying save, where only scope and deadline differ.
2. **Retries:** caller-initiated for M1. A job reports failure and keeps its reference.
3. **Grant margin:** 15 minutes, as grace only. An owned pending execution is observed through settlement or reconciliation with read-only authority after write authority expires. That authority is renewable while the execution is unsettled, revocable, and capped (§4). No sweep cutoff abandons it.
4. **Worker version:** version 1 first, persisting key and reference and resuming after transport failures. Version 2 after D-4 is enabled and verified.
5. **Operation budget:** a fixed definition limit in logical occurrences. One save is `maxOperations: 1`.
6. **Grant issuer:** auth, from the user's own verified credential, with an auth-only key and a distinct format. The grant is bound to the principal, the job and step, and the immutable save authorization. Its restrictions are enforced on the command, bridge, repair and save-head paths, scoped or not.
7. **Registry:** `:3` exactly as agreed. The `actAs` entry goes into `:4`, after every reader has the parser and the verified act-as secret cleanup.
8. **Act-as secret IAM (graffiticode-app#192):** remove `mcp-run@`'s and `openapi-run@`'s access to `ACT_AS_GRANT_SECRET` through a separately reviewed IAM change after their releases. `:4` requires verified absence of effective access, inherited grants included (§8, step 5).

Also decided:
- D-4's wake is an authenticated request through Cloud Tasks (§7).
- D-4's activation is independent of M1's initial version-1 worker, and isn't an M1 gate (§7, §8).

9. **Observation term (2026-12-10):** a 24-hour observe grant and a 30-day cap, with grant and token expiries clipped to the cap. Only fresh user authentication, through the separate reauthorization operation, starts a new period, and it keeps the write deadline, the authorization and the execution reference. Repeating the original issuance key returns the original grants (§4).
10. **Turn timings (2026-12-10):** with `T` = 300 s, new work stops at 210 s and the turn returns by 270 s. The lease is 60 s, renewed every 20 s. A renewal already in flight can extend the lease past the hard stop, so recovery goes by the lease expiry the store recorded, and a delayed-renewal test covers it (§3, §7, §9).
11. **Legacy threshold (2026-12-10):** 60 s past the legacy request timeout escalates missing evidence to reconciliation. Elapsed time is never proof of settlement. It never authorizes a retry and never ends observation (§6).
12. **Adopted executions at the deadline (2026-12-10):** the D-5 rule holds for legacy saves too. At the job's deadline, the job ends `failed`, `detached`, keeping the reference and external outcome `pending`, and the invocation is untouched. The 60 s threshold only prompts reconciliation before the deadline (§3, §6).
13. **Reference recovery (2026-12-10):** when the issuance record holds no execution reference, a renewal or reauthorization has Policy validate the supplied one against the immutable principal and save authorization, then binds it atomically. Once recorded, it must match on every later request (§4).
