# D-4 wake rollout plan

Status: **done.** D-4 is enabled and verified on `api-rmxjr5cwn-76b26e` (95878386), accepted by the owner 2026-12-12 after reviewing §5b's evidence. The closeout record is §9. The plan below is kept as it was approved, apart from the corrections §9 lists. Every infrastructure change, release and activation step in it needed its own approval, and each was coordinated with the boundary session before it ran.

This plan turns on D-4's wake delivery, as decided in [m1-w6-service-worker-design.md §7](m1-w6-service-worker-design.md): an authenticated request through Cloud Tasks. Then it turns on `NONBLOCKING_COMMANDS`. The code is already in production, inert: the api serves `api-rmxjehe6u-7b7527` (eefb67d0), which contains the wake code (#602, a7a1554e). Policy serves `policy-rmxj59qp5-bae77c` (e15f7880), at or above D-4-code.

## 1. What the code already does

In `packages/api/src/commands/wake-tasks.js`, `app.js` and `routes/command.js`:
- **All of `WAKE_QUEUE`, `WAKE_URL`, `WAKE_INVOKER` and `WAKE_AUDIENCE`, or none.**
  - With some but not all of them, or a malformed one, the api stops at startup.
  - `WAKE_URL` must be https and end in `/internal/commands/wake`.
  - `WAKE_INVOKER` must be a service account, and never `api-run@`.
- **`NONBLOCKING_COMMANDS=on` needs all four.** Without them, startup stops.
- **What the four settings do on their own:**
  - The api mounts `POST /internal/commands/wake`. It is authenticated as the sweep is: an ID token whose audience is `WAKE_AUDIENCE` and whose caller is `WAKE_INVOKER`, and nothing else.
  - The in-process wake hint is replaced by the enqueue.
  - A task is enqueued only for a version-2 (deferred) submission. So with the flag off, **nothing is enqueued.** The route is live and authenticated, but idle.
- **The enqueue.**
  - It happens during the submission, before the 202 answer, within at most 10 s.
  - Its task name is derived from `(commandId, generation)`, so a duplicate enqueue gets a 409, read as `exists`.
  - A failed enqueue is logged (`command-wake-enqueue`, `outcome: failed`) and the answer is still sent. The sweeper continues the command.
- **The route.**
  - It takes the command over at the generation the task names, then runs its turn. The request stays open for the turn, so Cloud Run allocates CPU to it.
  - It answers 200 for `ran`, `turn-ended`, `skipped` (another owner won) or `hard-stop`.
  - It answers 503 for `failed`, which Cloud Tasks retries.
  - It answers 400 for a malformed body, and 401 for any other caller.
  - The soft stop is at 210 s and the hard stop at 270 s. The task's `dispatchDeadline` is 300 s, the api's request timeout.
- **One owner.** Lease fencing makes a duplicate delivery, a retried task and a racing sweep end with exactly one owner.
- **Status reads.** `GET /command/:id` works for any command with the version header left out (version 1).
- **Who sends version 2 today:** no production caller. Only tests send `X-Graffiticode-Command-Version: 2`. `sendWrite` stays on version 1 until D-4 is enabled and verified (design §8). So at activation, §5b's own saves are the only source of version-2 commands.

## 2. Production state today (read 2026-12-11, read only)

| | State |
|---|---|
| Cloud Tasks API in `graffiticode` | **disabled** |
| Queues | none |
| api access | public: `allUsers` has `run.invoker` (the sweep route relies on its own token check, as the wake route will) |
| api | timeout 300 s, concurrency 80, 1–20 instances, CPU only during requests |
| Sweeper | Cloud Scheduler `command-sweep`, every minute, as `command-sweeper@`, which holds no roles; audience is the route's URL |
| `NONBLOCKING_COMMANDS`, `WAKE_*` | unset on every service |
| `POST /internal/commands/wake` | 404, not mounted (also recorded in Stage A's release evidence) |

## 3. Infrastructure (each step separately approved)

All of it is in project `graffiticode`, region `us-central1`. The names follow the sweeper's.

| Step | Change | Why |
|---|---|---|
| **I-1** | Enable `cloudtasks.googleapis.com`. | Needed for any queue. Then, read only: confirm the Cloud Tasks service agent `service-656973052505@gcp-sa-cloudtasks.iam.gserviceaccount.com` holds `roles/cloudtasks.serviceAgent`, which it uses to mint each task's OIDC token. If it's missing, adding it is a separate approval. |
| **I-2** | Queue `command-wake` (settings below). | The wake's queue. |
| **I-3** | Service account `command-waker@graffiticode.iam.gserviceaccount.com`, "D-4 wake invoker (Cloud Tasks)", **with no roles**. | The dedicated invoker (design §7). It isn't `api-run@`, `command-sweeper@` or `jobs-run@`, so the wake and the sweep each accept only their own caller and can each be revoked alone. |
| **I-4** | `roles/run.invoker` on service `api` for `command-waker@`. | Required by the design. It is redundant while `api` is public, and it keeps delivery working if access is ever narrowed. |
| **I-5** | `roles/cloudtasks.enqueuer` on **queue** `command-wake` (not the project) for `api-run@`. | The api creates tasks in this queue only. |
| **I-6** | `roles/iam.serviceAccountUser` on **service account** `command-waker@` (not the project) for `api-run@`. | A task carrying `command-waker@`'s OIDC token needs `actAs` on it from whoever creates the task. |

**Queue `command-wake`:**
- **Rates:** `maxDispatchesPerSecond` 5 and `maxConcurrentDispatches` 20. A turn can hold a request for up to 270 s. The api has 1,600 request slots (20 instances × 80), and this keeps wakes to a small share of them. Anything delayed is still picked up by the sweeper within about a minute.
- **Retries:** `maxAttempts` 5, `maxRetryDuration` **0 s** (no time limit), `minBackoff` 10 s, `maxBackoff` 60 s, `maxDoublings` 3.
  - When both limits are set, Cloud Tasks stops only after **both** are met ([configure retries](https://docs.cloud.google.com/tasks/docs/configure-retry-task)), so they aren't two separate caps. With the duration at 0 s, the five attempts are the one limit.
  - A task's attempts are spread over a few minutes. The plan promises no time by which a retry stops; the sweeper continues any due command whatever the queue does, and a retry after a takeover is refused (`skipped`).
- **Logging:** `samplingRatio` 1.0, so every dispatch and its status is in Cloud Logging for verification. This can be lowered after activation.

**Read-back after I-1 to I-6, read only:**
- the queue's settings, and its IAM: exactly `api-run@` as enqueuer;
- `command-waker@`'s IAM: exactly `api-run@` as `serviceAccountUser`;
- the project's and the organization's policies (`get-ancestors-iam-policy`): `command-waker@` holds nothing, and `api-run@` gains no Cloud Tasks or `actAs` role above the queue and the account;
- `api`'s IAM: `allUsers` plus `command-waker@` as invoker, nothing else changed;
- every unrelated binding unchanged, compared with a capture taken before I-1.

**Order and coordination.** I-1 to I-6 come before the config release (§4), because that release's route names `command-waker@`. IAM and registry steps are the boundary session's area, so each is checked with it before it runs.

## 4. Configuration, stage 1: the wake route, flag off

The draft config PR changes `deploy.json`, `services.api`:

```json
"WAKE_QUEUE": "projects/graffiticode/locations/us-central1/queues/command-wake",
"WAKE_URL": "https://api-sja7fatcta-uc.a.run.app/internal/commands/wake",
"WAKE_INVOKER": "command-waker@graffiticode.iam.gserviceaccount.com",
"WAKE_AUDIENCE": "https://api-sja7fatcta-uc.a.run.app/internal/commands/wake"
```

- The URL and audience are the api's stable URL, as `SWEEP_AUDIENCE` is. The audience is the route's URL, which is what Cloud Tasks would set by default.
- `api.baselines` gains `{"milestone": "D-4-wake", "commit": "a7a1554e…"}` (#602's merge), **not a floor yet** (§6). It goes in commit order, right after I-preview-context. If #606 merges first, it goes before `W6-step3` (e15f7880, which descends from a7a1554e), so the api's current milestone stays W6-step3.
- `NONBLOCKING_COMMANDS` stays unset everywhere, and the deploy tests keep asserting that.
- **It merges only after I-1 to I-6 are verified.** It is then released as an ordinary api release (separate approval), pinned to the merge commit.

**What the release changes:** the wake route is mounted and authenticated, and nothing is enqueued, because no version-2 command can be submitted. A Cloud Tasks outage or misconfiguration can't affect anything yet.

## 5. Verification

### 5a. Route authentication (after stage 1, flag off)

Each case gets its expected status, and the api's log line (`command-wake`) or its absence:

| Request to `POST /internal/commands/wake` | Expected |
|---|---|
| no `Authorization` header (`curl`) | 401 |
| a task carrying **`command-sweeper@`**'s token with the **right audience** (the wake route's URL) | 401: **caller refused**, since the audience is correct and only the caller differs |
| a task carrying **`command-waker@`**'s token with the **wrong audience** (the sweep route's URL) | 401: **audience refused**, since the caller is correct and only the audience differs |
| a task with `command-waker@`'s token, right audience, **malformed body** | 400 |
| a task with `command-waker@`'s token, right audience, `{commandId: c:<64 hex, unknown>, generation: 1}` | 200 `skipped` (Policy refuses the lease), with nothing written |

- **How the test tasks are made:**
  - The operator creates them in `command-wake` with `gcloud tasks create-http-task`, holding `actAs` on project accounts as owner. Cloud Tasks' service agent mints each token.
  - No grant is added for this, and no token is minted by hand.
  - Each refused task is deleted after its first 401, so it doesn't use its retries.
- **The reviewed non-waker identity** is `command-sweeper@`. It exists, holds no roles, and is the sweep route's only caller. Each of the two 401 rows changes exactly one thing from a valid request, which is what separates caller rejection from audience rejection. The authorizer doesn't log why it refused.
- **What the unit tests prove, not production:** the authorizer's other branches are in `commands/sweep.spec.js` ("is the scheduler's account, verified, for this audience"): another account, an unverified email, a token that doesn't verify, and no token. The audience itself is checked by Google's verifier (`verifyIdToken` with the configured audience), which is what production's audience row exercises. A token minted for a user (the operator's own) isn't used: its audience is gcloud's client, so its 401 wouldn't say which check refused it.
- **Before and after:** the route answers 404 before stage 1 and 401 to an unauthenticated request after it, which shows it is mounted.
- **Also checked:** the live `release-check api`, and the sweep route still answering 200 to the scheduler. The canary runs as scheduled.

### 5b. Enqueue, duplicate delivery and the sweep fallback (at activation, §6)

The saves are done as the canary account, through its own sandbox connection, on L0176, one command per case, with disposable saves. The verification account does the MCP and REST creates in case 5. (Corrected 2026-12-12; see §9.)

**Who owned it.** The sweeper keeps running every minute, and pausing the queue doesn't pause it. So every case first identifies the command's actual owner from evidence, never from timing:
- Policy's record gives the final generation, and `dispatch.claimedAt`.
- The api's logs give the line naming that generation: `command-wake` `outcome: ran` for the wake, or `command <id>: recovered at generation <n>` for the sweep.
- Both wakes answering `skipped` is correct when the sweep won.

A case the sweep won is **inconclusive** for wake delivery. It's repeated with a **fresh idempotency key**, at most 3 times per case. If none of the 3 is won by the wake, the case is recorded as unverified and activation goes no further.

**In every attempt, whoever won** (the one-write checks):
- one owner per generation;
- Broker shows one claim for the command's operation, and each step is dispatched once;
- the command completes;
- no second write.

1. **Enqueue and delivery** (the wake must win):
   - A version-2 submission answers **202** with the handle.
   - The api logs `command-wake-enqueue`, `outcome: enqueued`.
   - Cloud Tasks logs one dispatch, answered 200.
   - The route logs `command-wake`, `outcome: ran`, at generation 2.
   - Policy's record shows `dispatch: claimed` at generation 2, and the command completes.
   - The status read without the version header matches.
   - **Intent-to-enqueue latency, recorded with no gate:** the time from Policy's recorded intent (`dispatch.at`) to the api's `command-wake-enqueue` line, and the whole `POST`'s latency, are both recorded.
     - This interval isn't a measure of the enqueue. It also includes Policy's answer reaching the api, and any clock difference between the two services. So it can exceed 10 s even when the enqueue met its 10 s budget.
     - The api logs no duration around the enqueue itself. The 10 s limit is therefore proven by the unit tests in `commands/dispatch-deferred.spec.js`, not in production. They abandon a token that never comes, a call that never answers, and an answer whose body never ends, and they hold the token and the call to one deadline, not one each.
2. **Duplicate enqueue:**
   - A task created by hand with the same name (derived from `(commandId, generation)`) is refused (`ALREADY_EXISTS`).
   - The same key submitted again finds the command settled, or pending under a live owner, and enqueues nothing.
3. **Duplicate delivery** (conclusive only when a wake wins):
   - The queue is paused, and a version-2 submission enqueues its task, naming generation 1. The task must be seen waiting (listed, not dispatched) before the case counts as having the planned shape: a pause doesn't apply at once (§7).
   - The operator adds a second task, with a different name and the same `{commandId, generation: 1}`, then resumes the queue at once, to keep the window for a sweep short.
   - **Conclusive:** exactly one `command-wake` is `ran` at generation 2, and the other is `skipped` (lease refused).
   - **Inconclusive:** the sweep recovered it, and both wakes are `skipped`. Then the case is retried with a fresh key, as above.
4. **Sweep fallback** (the sweep must win):
   - With `command-wake` paused, a version-2 submission still answers 202, and its task waits. As in case 3, the task is seen waiting; the pause's state alone doesn't show it has applied.
   - **Conclusive:** the sweep's `recovered at generation 2` line names the final generation, and the command completes.
   - On resume, the waiting task is delivered and answered 200 `skipped`: it names generation 1, which the takeover has passed.
   - The queue is resumed before the step ends, whatever the outcome.
5. **Synchronous callers unchanged:** a version-1 submission still runs inline and answers 200 as before. Then one MCP create and one REST create reach ready.

The bounded turn (soft stop and hard stop), enqueue failure and the enqueue deadline are covered by the unit tests in `commands/dispatch-deferred.spec.js` and `commands/worker.spec.js`. They aren't forced in production.

## 6. Activation (separately approved, after §5a)

A second config PR, drafted when §5a is done:
- `NONBLOCKING_COMMANDS: "on"` on `api`;
- `D-4-wake` becomes **a floor**: no api rollback below a7a1554e. The rollback target at that point is the stage-1 revision, which carries the route, so the floor doesn't block the normal rollback.

It is released pinned, and §5b runs against it. Version 2 is then accepted from any caller who sends the header. None does in production until `sendWrite`'s own PR moves it.

## 7. Recovery once version-2 commands exist

Each step is checked with the boundary session and approved before it runs, as for any production change.

- **Pausing the queue pauses dispatch. It doesn't stop execution** (`gcloud tasks queues pause`).
  - What it does: Cloud Tasks stops dispatching the queue's tasks until it is resumed, and tasks can still be added ([pause reference](https://docs.cloud.google.com/tasks/docs/reference/rest/v2/projects.locations.queues/pause)). Submissions still answer 202, and their tasks wait.
  - What it doesn't do:
    - It doesn't stop work in flight: a wake already delivered runs its turn.
    - It doesn't stop the sweeper, which runs every due command within about a minute, paused or not.
    - To stop new version-2 work, turn the flag off (below).
  - It isn't immediate. In §5b's tests (2026-12-12), a task created about 4 s after the queue read back `PAUSED` was still dispatched. After a resume, the waiting tasks were delivered about 10 s later. The reference states no propagation time, and these are observations, not bounds. Reading the state back doesn't show the pause has applied: a task added afterwards must be seen waiting.
  - It's correct whenever it applies. Lease fencing gives one owner whether a task is delivered before or after the pause takes effect.
  - It changes no code, no config and no IAM, and resuming reverses it, with the same kind of delay.
- **Settings aren't removed by leaving them out.** The deploy tool applies `env` with `--update-env-vars`, which keeps every variable it isn't given (`packages/deploy/src/config.js`). So a forward release removes a setting only by naming it: the setting's value, or the name in `removeEnv`. After every recovery release, the **serving revision's** environment is read back and recorded.
- **Turn version 2 off, two valid paths:**
  - **Roll traffic back to the retained stage-1 revision,** the rollback target from §6. It never had the flag, and it has `WAKE_*`.
  - **A forward release with `NONBLOCKING_COMMANDS: "off"`** in `env`, keeping `WAKE_*`. Deleting the key from `env` wouldn't do it: the revision would keep `on`. `"off"` is used rather than `removeEnv` because `parseNonblocking` reads it as off and the change is explicit in the diff.
  - Either way, the serving revision must show the flag `off` or absent, and all four `WAKE_*` present.
  - New version-2 submissions are refused (400 `command-version-unsupported`).
  - Commands already deferred keep running. Queued tasks are still delivered to the route, and the sweeper takes any that are due.
  - Their status is read without the version header, since a version-2 read is refused once the flag is off.
- **Never below the wake code while deferred commands may exist.** The `D-4-wake` floor blocks an api rollback below a7a1554e, and Policy is held at D-4-code (#595). Recovery below either is forward only.
- **Dismantling the wake, in this order, each step approved:**
  1. The flag is off.
  2. The queue is empty (`gcloud tasks list`).
  3. No command has `dispatch: intended` (a read-only query of Policy's command records).
  4. Then an api release that lists all four `WAKE_*` names in `removeEnv`, with them taken out of `env`, and `NONBLOCKING_COMMANDS` off or in `removeEnv` too. The serving revision is read back: it has none of the four, and the wake route answers 404 again. A revision with the flag on and `WAKE_*` removed fails to start and is never promoted.
  5. Then remove I-6, I-5 and I-4, and delete `command-waker@`.
  6. Then delete the queue. Its name can't be reused for a while after deletion, so a later rollout picks a new name or waits.
- **Enqueue failures:**
  - Each is logged (`command-wake-enqueue`, `failed`, with its status), and the sweeper continues the command.
  - A sustained rate, for example from IAM drift or a Cloud Tasks outage, means slow starts, never lost commands.
  - The response is to pause the queue or turn the flag off, then repair.
- **A command that ends badly:** the same as today. A failed occurrence goes to the B6 repair path. An effect whose outcome never came back stays `lost-response` and then `uncertain`, and is never marked failed.

## 8. Order of approvals

1. This plan, reviewed and merged as docs.
2. I-1, enabling the API, and its service-agent check.
3. I-2 to I-6, then the read-back.
4. The stage-1 config PR, merged at its pinned head.
5. The stage-1 api release, then §5a.
6. The activation config PR and its release, then §5b.
7. The record of §5b's evidence, after which D-4 counts as enabled and verified. `sendWrite`'s move to version 2 is its own PR.

The 8.8 s authorize-execution observation stays open and separate. #606 and #607 are separate work.

## 9. Closeout (2026-12-12)

**Outcome.** D-4 is enabled and verified on `api-rmxjr5cwn-76b26e` (95878386, `NONBLOCKING_COMMANDS=on`, the `D-4-wake` floor). The owner accepted it after independently checking every §5b attempt: one Broker claim, the expected owner and generation, and unchanged replay activity. Exactly one `questions` dispatch and one `items` dispatch each time, and every command completed. The stage-1 revision `api-rmxjmz3ov-178535` remains the rollback target.

**§5b results** (16:49–17:08Z, the operator's evidence store, `d4-wake/s5b`):

| Case | Attempts | Result |
|---|---|---|
| 1. Enqueue and delivery | 1 | The wake won: enqueued at generation 1, one dispatch answered 200, ran at generation 2. |
| 2. Duplicate enqueue | – | A same-name task refused `ALREADY_EXISTS`. The same key returned the settled command, and nothing more was enqueued. |
| 3. Duplicate delivery | 2 | Conclusive. One wake ran at generation 2; the other was skipped (`stale-generation`). |
| 4. Sweep fallback | 1 | The sweep won: recovered at generation 2. The waiting task, delivered after the resume, answered 200 `skipped`. |
| 5. Synchronous callers | – | A version-1 save ran inline and answered 200 `completed`. One MCP create and one REST create reached ready. |

Intent-to-enqueue latency was 254–621 ms, and the whole submission took 956–1391 ms. Both were recorded with no gate (case 1).

**Identity correction.** The plan, and the first §5b approval, named the verification account with the canary connection pattern. The sandbox canary connection belongs to the canary account, and the verification account owns no connection, so its saves through that connection would have been refused. Before anything ran, the owner corrected the approval: the saves, the version-1 comparison included, run as the canary account through its own sandbox connection, and the verification account does the MCP and REST creates. §1 and §5b above are corrected to match.

**Deviations:**
- **Case 3, attempt 1: the pause hadn't applied.** The queue read back `PAUSED`, but the task created about 4 s later was dispatched at once. The duplicate delivery still arrived during the first wake's turn, and the result met the conclusive test (one `ran` at generation 2, one `skipped`). It didn't have the planned shape, though, so the case was repeated. In attempt 2 the pause was given time to apply, and both tasks were seen waiting before the resume. This led to the §7 correction above.
- **Case 4: the wrapper defect.** The operator's wrapper didn't resume the queue after the sweep's takeover. Its exit step resumed it, so the queue stayed paused about 6 minutes instead of about 2.5. Only the test commands were affected, and the sweeper covered them meanwhile. This was a defect of the wrapper, fixed before the next case. It isn't a property of the system.

**Separate work:** `sendWrite`'s move to version 2 is its own PR. The 8.8 s authorize-execution observation stays open.
