# M1 production repair probe: helper, deployment and IAM plan

Status: **done.** The probe ran once in production on 2026-12-11 and the owner accepted it as successful. The helper exited 1 on a false negative of its own; the corrected check is in #609. Cleanup is done: the `api-m1-probe` service, its revisions and images, grants G1–G5 and the reader account are removed. This change removes its `deploy.json` entry. #595 merges separately. Everything below is the plan as reviewed.

## 1. What the probe proves

The probe produces **one real failed occurrence after admission** in production, using the canary account (`995cc0bc…`) and its Learnosity sandbox connection (`conn-686c62bc…`) only, and then repairs it. Policy's live revision is `policy-rmxj59qp5-bae77c` (`e15f7880`, at or above D-4-code; released 2026-12-11), and `policy-rmxi3eo5l-ccde50` (D-4-code) is its rollback. The probe depends not on a particular revision but on Policy containing **#599's merge, `3679c47f`**, which introduced the admission recording being tested (both revisions above contain it). `release-check api` doesn't establish that: while #595 is held, the api still requires only D-3-code of Policy. So the preflight checks it directly. Every revision Policy serves must carry a `commit-sha` label that has `3679c47f` as an ancestor (`git merge-base --is-ancestor`). This is the helper's own read-only check; the rollback requirements don't change.

1. **The original command.** It is created with a fresh console-format key, `save:<64 hex>`, which is attempt 1 of a save (`SAVE_ATTEMPT_KEY_RE`). It saves one disposable item and is admitted normally.
2. **The failure.** Its save's occurrence is bound and then refused at its mint with `not-granted`. The canary connection's own permission was narrowed after the stage's session was issued and before its mint. `settleRefusal` records the occurrence as **failed**. Broker shows no claim and no dispatch for it, so nothing was written.
3. **The restore.** The connection's exact original permissions are restored in a `finally` step and read back before anything else happens.
4. **The repair.** A repair through the **production** api is admitted. Its admission writes `admittedRepairs: [<repair>]` on the original. It completes with **exactly one write**: one Broker claim under the repair's operation, with its `questions` and `items` steps each dispatched once, and nothing under the original's. Its key used again answers the same repair and writes nothing.

A refused repair of a completed command would leave the admission change untested, so this probe exercises the real failure path instead.

### Why a pause is needed, and why it goes after the session

The probe has to land a narrowing between the session and the mint, and the timing decides whether it works:

| When the permission is narrowed | What Policy does | Result |
|---|---|---|
| Before admission | Admission refuses `not-granted` | A refused command, with no occurrence. The canary's existing checks already cover this. |
| After admission, before the stage's session | The session's `fns` omit the save, and the mint refuses `fn-not-in-session` **before** `commandOperation` | No occurrence is settled. This is not the probe. A test pins it down. |
| **After the session, before the mint** | `commandOperation` passes, the live grant check refuses `not-granted`, then `settleRefusal` runs | **A final failed occurrence, with nothing written.** |

In production, admission, the session and the mint all happen within one api run that takes well under a second. No outside act can land reliably in the gap. C6/B6's `exit-after-output` stops a run before the next stage's session, which is the second row of the table, so it doesn't work here either.

This PR therefore adds one drive-only fault, **`pause-after-session`** (in `packages/api/src/commands/faults.js`). For a single command id named in `API_COMMAND_FAULT_TARGETS`, whose uid is also in `API_COMMAND_FAULT_PRINCIPALS`, and at generation 1 only, the worker holds for `API_COMMAND_FAULT_PAUSE_MS` (default 90000, at most 240000). The hold starts after the stage's session is issued and ends before the stage starts.

- **Lease and session:** the lease keeps renewing on its own timer during the hold. The session lasts 15 minutes, which is far longer than the hold.
- **Production:** like every other fault, it is refused when `K_SERVICE=api`, and it does nothing unless it is set.
- **Takeover:** a takeover (generation 2 or later) never pauses.

## 2. The drive's source pin

The drive is built from **this PR's merge commit**, not from `a7a1554e`. The `pause-after-session` fault is new code, and `a7a1554e` doesn't contain it. The owner names the pin when approving the release. `main` already contains #603 (`f9bb76ac`) and #604 (`e15f7880`), merged and not released:
- **#603** changes only Policy, which the drive doesn't run.
- **#604** changes the common parser's service-job role and auth's grants, and the api image includes `packages/common`.

The drive's image is therefore exactly the api's image at the pin. The preflight checks the service's `commit-sha` label against `--source-commit`.

## 3. Deployment configuration (`deploy.json` → `api-m1-probe`)

The service is released with the deploy CLI (`npm run deploy -- api-m1-probe`), **only after separate approval**. Its entry is generated from production's `api` entry by `driveEnv` (`scripts/lib/m1-repair-probe.js`). The preflight refuses to run unless the live service matches it exactly (`driveProblems`).

| Setting | Value |
|---|---|
| Image | `us-central1-docker.pkg.dev/graffiticode/services/api-m1-probe`, built by the api's own Dockerfile and steps |
| Access | **`private`**: no `allUsers` and no `allAuthenticatedUsers` |
| Named invokers | `roles/run.invoker` **on this service only**, for the operator (one user, named when the binding is made) and `deploy-smoke@graffiticode.iam.gserviceaccount.com`, the deploy CLI's existing smoke account for private services. The preflight refuses any other member. |
| Runtime account | `api-run@graffiticode.iam.gserviceaccount.com`, production api's own. Policy sees the drive as the gateway, as it saw B6's `api-drive`. |
| Instances | min 0, max 1 |
| Request timeout | 300 s, the Cloud Run default: the 90 s hold plus one save fit inside it |
| Production targets | `POLICY_URL` = production Policy; `BASE_URL_L0176` = production `l0176r`, which calls production Broker; `AUTH_URL` and every other setting copied from production's `api` |
| Removed from production's settings | `SWEEP_AUDIENCE` and `SWEEP_CALLERS`, so **there is no sweeper**: without them the drive doesn't mount `/internal/commands/sweep` at all (`app.js`). Cloud Scheduler `command-sweep` calls only production's api. |
| Flags | `NONBLOCKING_COMMANDS`, `WAKE_QUEUE`, `WAKE_URL`, `WAKE_INVOKER`, `WAKE_AUDIENCE` and `SAVE_HEADS` are absent here, as in production. The preflight refuses them. |
| Faults | `API_COMMAND_FAULT_TARGETS` = `{"c:cc247b20…5ca6": "pause-after-session"}`, the one command of the key below. `API_COMMAND_FAULT_PRINCIPALS` = the canary uid **only**. `API_COMMAND_FAULT_PAUSE_MS` = 90000. `API_COMMAND_FAULTS` is **unset**, so no exit fault is active. |
| Secrets | Production api's (`edge-auth-secret:1`, `installation-registry:2`) |
| Values the deploy CLI writes | `GC_RELEASE`, `GC_IMAGE_DIGEST` and `PINNED_SECRETS` are written on every release (`release.js` `deployArgs`) and can't be in `deploy.json`. The preflight checks each against the release, not against the plan: `GC_RELEASE` equals the revision's `gc-release` label; the revision runs by digest from the drive's own image repository and `GC_IMAGE_DIGEST` is that digest; `PINNED_SECRETS` equals the drive entry's `secrets` map, each variable it names is mounted from exactly the reference it pins, and no other secret is mounted. |
| `requires` | None. Policy's rollback rules don't list the drive. Instead, the helper's preflight requires `release-check api --env production` to pass, because the drive runs the api's code. |

The fault limits **what happens** to one command of one principal. It does not limit **who can call** the service. Private access and the two named invokers do that.

The command id is fixed by the planned key (`save:07d64ab2…44bb`, from `plan`). If the probe has to run again with a new key, the target changes. That means a `deploy.json` change and a new drive release, each reviewed.

## 4. Operator, access and grants

**The operator** is the owner's account, which runs the helper locally. It is named on each binding below at the moment the binding is made, and the plan keeps it out of this public repository. It is passed to the helper as `--operator`.

**Existing access, used as it is:**
- **Owner role:** the operator is `roles/owner` on `graffiticode` and `graffiticode-app`. The plan **does not rely on it** for the probe's own reads and writes; each of those runs as a narrow principal, listed below. It does cover deploying the drive, reading logs and reading the canary's API key.
- **Canary secret:** Secret Manager `canary-api-key` is reused as the canary's credential, exactly as the canary job and the B6 drive use it. No new secret access is needed.
- **`canary-run@graffiticode`** already holds `OpenIdTokenCreator` on `api-run` and `console-run`. The plan doesn't use that account; the helper runs locally, as B6's did.

**Requested grants**, all time-limited with `request.time < <window end>`. Each is an owner action, run with `!`.

| # | Binding | Scope | Why |
|---|---|---|---|
| G1 | `roles/iam.serviceAccountOpenIdTokenCreator` for the operator | on `console-run@graffiticode-app.iam.gserviceaccount.com` only | Console access by **ID-token creation only**: Policy's console routes `GET /v1/connections` and `PUT /v1/connections/conn-686c62bc…/owner-permissions`, as the canary user, on its own connection |
| G2 | `roles/iam.serviceAccountOpenIdTokenCreator` for the operator | on `api-run@graffiticode.iam.gserviceaccount.com` only | Policy's gateway reads of the probe's commands: `state`, `outcomes`, `refusals`, `ledger` |
| G3 | New account `m1-probe-reader@graffiticode.iam.gserviceaccount.com`, granted `roles/datastore.viewer` with the condition `resource.name == "projects/graffiticode/databases/policy" && request.time < <window end>` | Policy's Firestore database, read-only. Database level is the narrowest scope Firestore IAM supports. | The one read the gateway doesn't serve: the original's `admittedRepairs` (`commands/<original>`). The helper only reads Firestore: in the run, a `GET` of that document; in preflight, the two `GET`s below. |
| G4 | `roles/iam.serviceAccountTokenCreator` for the operator | on `m1-probe-reader` only | Lets the operator mint the reader's access token, and nothing else |
| G5 | `roles/run.invoker` for the operator and `deploy-smoke` | on service `api-m1-probe` only, so it goes away with the service | Invoking the private drive |

The preflight evaluates the reader's **effective** permissions **without sending Firestore anything that could write**. An empty `commit` proves nothing, because Firestore checks a write's permission by the mutation it requests ([Firestore IAM](https://firebase.google.com/docs/firestore/security/iam)). A real mutation, even with a precondition, would put production command data at risk if the grant were wrong. The check reads IAM instead (`readerIamProblems`):
- It reads the IAM policies of the project and its organization (`gcloud projects get-ancestors-iam-policy`). It then reads the permissions of every role bound to a member that could reach the reader (`gcloud iam roles describe`). Those members are the reader itself, `allUsers`, `allAuthenticatedUsers`, any `group:` and any `principalSet:`. A group can't be resolved here, so a write-capable role bound to one fails the check. Today the project has none, and the organization binds only `domain:` members, which never include a service account.
- The reader must be named in **exactly one** binding: `roles/datastore.viewer` on the project, conditioned on `resource.name == "projects/graffiticode/databases/policy"` with a `request.time <` expiry and no `||` alternative.
- No role that reaches the reader may grant `datastore.entities.create`, `.update` or `.delete`, or any permission other than a read (`get`, `list`, `getMetadata`, `listEffectiveTags`, `listTagBindings`, `search`). `roles/datastore.viewer`'s own permissions were read with `gcloud iam roles describe` and contain only those.

Then two reads, in order. If the first answer is wrong, the second isn't sent:
- a `GET` of an absent command on Policy's database must answer 404, meaning it was read and nothing was there;
- a `GET` on Broker's database must answer **403**.

The preflight **stops at the first failed step**, so nothing after a failed prerequisite runs (`runSteps`). Every step only reads.

The probe writes nothing as the reader.

Broker evidence comes from Cloud Logging (`security_audit`, read with the operator's existing access), not from Broker's database.

**Expiry:** the window end is the scheduled run time plus 24 hours. The bindings lapse on their own even if cleanup is missed. They are still removed explicitly (§7).

## 5. The sequence

Each step names its approval:

1. **Review and merge this PR.** This needs the merge approval, at a pinned head.
2. **Release the drive** from the merge commit: `npm run deploy -- api-m1-probe`. This needs a separate release approval. Smoke checks run as `deploy-smoke`.
3. **Grants G1–G5.** These are owner actions, each separately approved.
4. **Fix the key:** `node scripts/m1-repair-probe.js plan --key save:07d64ab2…44bb --write-state`.
5. **Preflight**, which is read-only: `node scripts/m1-repair-probe.js preflight --operator <email> --source-commit <merge>`. It checks:
   - the drive matches the plan;
   - `release-check api` passes;
   - every revision Policy serves contains `3679c47f` (#599), checked directly, since `release-check api` requires only D-3-code while #595 is held;
   - the key is fresh (Policy has no command for it);
   - the drive's deploy-managed values match its release, image digest and secret mounts;
   - the reader is scoped as planned: IAM grants it only reads, on Policy's database; it reads Policy's database and is refused Broker's;
   - the canary's current permissions can be read;
   - Policy's request log records the trace the helper sends (proven with a read), because confirming a restore depends on it;
   - the operator can reach the drive.
6. **The run:** `node scripts/m1-repair-probe.js run --operator <email> --source-commit <merge>`. It refuses to start within 15 minutes of a scheduled canary run (`23 */6 * * *` UTC), which uses the same connection. Then it:
   1. parses the one-save program with the lexicon fetched from the drive's own URL as the operator (the drive is private), posts the task and starts the original through the drive;
   2. waits for the drive's `fault pause-after-session at s0` line;
   3. saves the current permissions to the state file;
   4. narrows the connection to `[{lang: "0176", fn: "init"}]` and reads the change back. This must be done with **at least 20 s of the 90 s pause left**. Otherwise the run is void: permissions are restored at once and the save runs granted;
   5. waits for the original's answer;
   6. **restores** the permissions and reads them back;
   7. checks the original (§1.2);
   8. repairs it through production's api and reads Broker's audit; then sends the repair's key again and reads the audit a second time;
   9. checks the repair (§1.4): one claim under the repair's operation, with `questions` and `items` each dispatched **exactly once** and no other step; nothing under the original's; and the second audit read identical to the first in claims and dispatches.
7. **Cleanup** (§7) and the evidence write-up. Then report to the owner, who decides on #595.

## 6. Tests and dry run

- **`packages/api/src/commands/repair.spec.js`, "the M1 repair probe's sequence"**, end to end against an in-process Policy, Broker and L0176:
  - The fault holds **after** the session and **before** the start: no start and no write have happened at the hold. A narrowing made there yields `failed` with a `not-granted` refusal, no claim, no outcome and no write.
  - The permissions are restored exactly.
  - The repair: `admittedRepairs` is empty at allocation, and the repair's admission writes `[<repair>]` on the original. The repair completes and publishes with **one** provider write, and its ledger entry is completed by it.
  - Its key used again returns the same repair, with no second write.
  - A narrowing **before** the session is shown **not** to settle a failed occurrence.
  - The fault applies only to its target, only at generation 1 and only for its principal.
  - It is refused on production and when its principal is missing. Its hold is bounded.
- **`scripts/test/m1-repair-probe.test.js`** (in `npm run test:scripts`):
  - Restoration happens when the probe fails, when the narrowing doesn't read back (the probe never runs), and after transient write failures (retried). It reports `NOT restored` loudly, with the `recover` step left in the state file.
  - **Interruption with a delayed write:** a signal while the narrowing's request is still in flight. The narrowing settles first, the one restore is sent after it, and the permissions stay restored afterwards. A signal while waiting on the drive stops the wait and restores; a signal before narrowing writes nothing.
  - **A lost narrowing landing late (the review's reproduction):** the narrowing's answer is lost and it commits about 30 polls after the first restore read back, well past any fixed recheck. `restored` is never recorded before it lands. The write is in the state file before it is sent. When it lands, the watch restores again, and `restored` is recorded only once its request has ended. A front-end 504 while the handler runs on is treated the same way. If the request is still open when the watch ends, the phase is `restore-unconfirmed`. A later `recover` confirms only after the narrowing has landed and its request has ended, restoring again. A Policy 4xx is definite: nothing is left open.
  - **A crash before any answer (the second review's reproduction):** the narrowing's trace and intent are in the state file before the write is sent. Recovery from that snapshot stays unconfirmed while the request is open. When the narrowing commits after recovery began, recovery restores again and confirms only after its request ended. A write recorded but never sent stays open: nothing can show it ended. A 200 or 4xx answer clears the entry.
  - **Policy's version:** every serving revision must contain `3679c47f`. A missing `commit-sha` label, a commit without it, an undecidable ancestry, or no serving revision each fails.
  - **The request's end:** only a status the handler itself answered proves it: 200, any 4xx, or 500. A 502, 503 or 504, or no log entry, doesn't.
  - **The state file:** it is replaced atomically. A crash partway through writing it, or before the rename, leaves the last complete record and no temporary file. A torn file stops the helper instead of being read as a fresh state.
  - **Managed values:** a drive as the deploy CLI releases it passes; a wrong `GC_RELEASE`, image digest, image repository, `PINNED_SECRETS`, secret mount or extra mount each fails.
  - **The task path:** `createCanaryEnv` with the probe's options fetches `<drive URL>/L0176/lexicon.json` with the operator's invoker header and parses the program to a save (checked with L0000's lexicon and L0176's additions). With no drive URL, or with a program that parses to an error, no task is built.
  - **One write:** a claim with a step dispatched twice, a step missing or an extra step fails. So does a retry that adds a claim or a dispatch under either operation.
  - **The reader:** IAM evaluation passes the planned binding and fails a second binding, a write-capable role (on the project or the organization, for the reader, `allAuthenticatedUsers` or a group), an unread role, a missing scope, a missing expiry, an `||` alternative, the wrong database and the wrong role. The reads stop at the first unexpected answer: an absent command that reads 200 sends nothing more. Preflight stops at the first failed step.
  - The pause margin, the drive settings and `driveProblems` (every way the live service could differ), the original judgment, the recovery plan, and the canary window.
- **The dry run** (`plan`, offline, reading `deploy.json` only):

```json
{
  "dryRun": true,
  "canary": { "uid": "995cc0bc98105563168b7fbee7b1e59a4256331c", "connectionId": "conn-686c62bc-b447-4dd8-bba8-60fd2b7a3cfd" },
  "original": {
    "key": "save:07d64ab2957f6daf5faf517ebceb1631c1873e43ea7da1d93d849a25c53d44bb",
    "commandId": "c:cc247b20962f847e042cfade04580b8c8d83f38a6f353d8944117e464a8f5ca6",
    "program": "one save-to-itembank of a disposable item, tag m1probe-<key prefix>"
  },
  "repair": { "key": "m1-probe-repair:07d64ab2957f6daf", "through": "the production api" },
  "drive": {
    "service": "api-m1-probe", "sourceCommit": "(this PR's merge commit)",
    "runtimeAccount": "api-run@graffiticode.iam.gserviceaccount.com", "ingress": "all", "allowUnauthenticated": false,
    "invokers": ["user:<operator>", "serviceAccount:deploy-smoke@graffiticode.iam.gserviceaccount.com"],
    "timeoutSeconds": 300, "maxInstances": 1,
    "env": "production api's 92 settings, less SWEEP_AUDIENCE and SWEEP_CALLERS, plus API_COMMAND_FAULT_TARGETS, API_COMMAND_FAULT_PRINCIPALS (the canary) and API_COMMAND_FAULT_PAUSE_MS=90000"
  },
  "pause": { "ms": 90000, "narrowingVerifiedWithAtLeastMs": 20000 },
  "narrowing": { "from": "the connection's ownerPermissions, as read", "to": [{ "lang": "0176", "fn": "init" }], "restoredIn": "finally, then read back" },
  "reads": {
    "gateway": "api-run@graffiticode.iam.gserviceaccount.com",
    "console": "console-run@graffiticode-app.iam.gserviceaccount.com",
    "policyDatabase": "m1-probe-reader@graffiticode.iam.gserviceaccount.com (datastore.viewer on database policy only)",
    "broker": "Cloud Logging security_audit"
  }
}
```

`preflight` and `run` haven't been run: there's no drive service and no grant yet.

## 7. Cleanup

Cleanup runs right after the run, whether it passed or failed. It is an owner action, except where noted.

1. **Permissions** (the helper): restored, read back and **confirmed** (§8), so the state file records `phase: restored`. If it records `restore-unconfirmed`, rerun `recover` until it is confirmed. Until then the cleanup isn't finished, and #595 isn't considered.
2. **The service:** `gcloud run services delete api-m1-probe --region us-central1`, which also removes G5. Then confirm `gcloud run services list` no longer shows it.
3. **Its images:** delete `us-central1-docker.pkg.dev/graffiticode/services/api-m1-probe` and confirm it is gone.
4. **The grants:** remove G1, G2 and G4 (`remove-iam-policy-binding`, with the same condition). Remove G3's binding, then delete `m1-probe-reader`. Then confirm with `get-iam-policy` on `console-run`, `api-run` and the project, and with `service-accounts list`.
5. **The `deploy.json` entry:** removed in a follow-up PR, as B6's drive was (`381d82f6`).
6. **The original and the repair** stay as records: they are the evidence. The disposable item stays in the sandbox item bank.

## 8. An interrupted run

The helper writes `.gc-deploy/m1-repair-probe/state.json` **before** it narrows anything. Each write goes to a temporary file beside it, is flushed, and is renamed over it, so a crash leaves the last complete record. The file holds the exact permissions read; each narrowing write, **entered before it is sent** (its trace, send time and the permissions it asks for) and cleared only by a 200 or 4xx answer; and the phase:
- `narrowing`;
- `restore-unconfirmed`: read back as restored, but a write that could still narrow is open;
- `restore-failed`;
- `restored`: confirmed.

**Why "restored" needs confirming.** Policy's owner-permissions write has no precondition: it reads the connection and writes it back whole (`manage.ts`). So nothing orders a narrowing after a later restore, and no fixed wait does either. A write that gets no answer, or gets an answer from Cloud Run's front end (502, 503 or 504) rather than from Policy itself, is **ambiguous**: it may still land. Each write carries its own trace. A write the helper crashed during, before any answer, is open in the same way, because it was recorded before it was sent. The restore is **confirmed** only when Policy's request log shows every open write's request has ended with a status the handler answered. A write recorded but never actually sent has no log entry, so it stays open. Restoration then stays unconfirmed, and the owner decides, because nothing can show the write won't land. Until then, the helper re-reads every 10 s for up to 15 minutes and restores again if a late write lands. If the request is still open when that time runs out, the phase stays `restore-unconfirmed`, the run is void, and the helper exits non-zero.

| What happened | Recovery |
|---|---|
| Ctrl-C or `SIGTERM` while narrowed | The signal handler only stops the run; it never writes the permissions itself. The run's single cleanup path then waits for any permission write already in flight to settle (it can't be withdrawn from Policy), restores, reads back, confirms as described above, records the result, and exits 130. A second signal during the restore is ignored, with a message. |
| Ctrl-C or `SIGTERM` before narrowing or after the restore | Nothing is narrowed, so the helper exits at once. |
| The helper crashed, or the restore failed | `node scripts/m1-repair-probe.js recover` restores from the state file through the same restore function, which confirms only once every write the file lists as open has ended, including one sent just before a crash. While the phase isn't `restored`, the probe goes no further, and `recover` can be run again later. It then lists the owner's remaining steps: delete the service, remove the grants. |
| The helper can't run at all | The owner restores the permissions through the console with the saved value (`ownerPermissions` before the run; `null` means unrestricted). The canary's next run, or a manual `gcloud run jobs execute canary`, confirms the connection. |
| The drive died during the pause | The original's lease (60 s) expires, and production's sweeper takes over at generation 2, which never pauses. If the permissions are already restored, the save completes normally, writing the disposable item once. If they're still narrowed, the takeover's session leaves out the save and the mint refuses `fn-not-in-session`. Either way, that run is **void** for the probe and is recorded as such. A rerun needs a new key, so a reviewed config change and a new drive release. |
| The narrowing landed too late (under 20 s of the pause left) | The run is void. The helper restores at once and the save runs granted. It reports the margin it got. |

After any interruption, the cleanup steps in §7 apply unchanged.
