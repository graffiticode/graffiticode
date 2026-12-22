# Protected-execution switch

Capability plan W0. Policy (snapshot, preview session, mint) and Broker (execute)
refuse protected work with `maintenance` (HTTP 503) while the switch is off.
Implementation: `packages/policy/src/maintenance.js`.

## How it decides

1. `PROTECTED_EXECUTION=disabled` in a service's environment is a hard disable. It
   always wins, and undoing it needs a deploy.
2. Otherwise the flag document `controls/protected-execution` in the service's own
   Firestore database (`policy`, `broker`) decides. Execution is on only for
   `enabled: true`.
3. A missing or unreadable flag fails closed: off.

A read is reused for up to 2 s, so a flip takes effect within that bound. Broker
checks before anything stateful: a refused execution token is not spent and still
works within its 60 s lifetime once execution is back on. Invocations are still
allocated while off, since they authorize nothing by themselves.

## Operating it

```bash
node scripts/protected-execution.js status
node scripts/protected-execution.js disable --reason "v6 release window"
node scripts/protected-execution.js enable  --reason "v6 verified"
```

The script writes both databases with application-default credentials. Every write
merges: switching on or off keeps a configured canary, and setting the canary keeps
the switch where it is. Disabling
stops issuance (Policy) before execution (Broker); enabling reopens them in the
reverse order. Each document records `updatedBy`, `updatedAt` and `reason`.

Both services answer `GET /v1/protected-execution` with `{ enabled, source }`, where
`source` is one of `env-disabled`, `flag`, `flag-missing` or `flag-unreadable`. The
candidate checks (`verify/policy.js`, `verify/broker.js`) log it. Set
`GC_VERIFY_PROTECTED_EXECUTION=on` or `off` on the deploying shell to require one
state, which is how a release verifies both states on a candidate.

## Canary while paused

While the flag is off it may name one canary account and its dedicated connection
(a sandbox Learnosity consumer, never production credentials, never `VERIFY_UID`):

```bash
node scripts/protected-execution.js canary --uid <uid> --connection <id> --reason "W0 canary"
node scripts/protected-execution.js canary --clear --reason "canary retired"
```

Policy (snapshot, mint) and Broker (execute) then still admit exactly that pair,
matched only on verified identity: the authenticated user at snapshot, the session
token's `sub`/`conn` at mint, and the execution token's `sub`/`conn` at Broker. Every
normal check still applies, and each admission is audited as
`canary-during-maintenance`. System previews stay paused. A hard disable, a missing
or unreadable flag, or a malformed canary admits no one. The status route never
shows the canary.

### Running the canary

```bash
node scripts/canary.js --uid <canary uid> --connection <canary connection id>
```

It checks, as the canary account:

- **gateway preview**: a preview program compiled through the connection returns a
  signed preview request (gateway → L0176 → Policy → Broker);
- **gateway write**: a save program writes one draft (`graffiticode-canary` in the
  sandbox item bank), and the same request with the same idempotency key returns
  the same outcome;
- **gateway write effects** (W3b, FAIL-01): the write's response lists one
  `save-to-itembank` effect, `succeeded`, with its steps, and the retry's lists it as
  `replayed`, so callers learn what a save did from L0176, through api;
- **token replay**: an execution token executes once, and reusing it is refused
  (409 `token-replayed`);
- **receipt replay**: a fresh token for an operation that already wrote returns the
  recorded receipt (`replayed: true`) and writes nothing;
- **author removed** (registry v7, AUTHOR-01 closed by removal): for the connection's
  owner, who holds every function, Policy's snapshot leaves `author` out, and Broker,
  which has no Author operation, refuses `learnosity.sign-author` with 403
  `operation-mismatch` (a v6 Broker answered `operation-not-enabled`);
- **reconcile** (W5, WRITE-02; `--reconcile`): reconciles the gateway write by its exact
  idempotency key, as the console with the canary's user token. Broker reads nothing until
  the write's deadline plus 60 s, so the first answer is too early and the run waits it out,
  about 90 s. Every record must carry the operation's mark: `applied`, and final;
- **revocation probe** (W2, live authorization): the canary owns its connection, so
  it narrows its own owner permissions to `init` and back. A fresh token for an
  operation that already wrote is refused once narrowed (403
  `authorization-denied:not-granted`) and writes nothing; a token minted before the
  narrowing records `failed` with no step taken. The exact original permissions are
  restored in a `finally` and read back, and the run fails unless they match. This
  is owner-permission revocation; real grant revocation, expiry, disabling and
  unpublishing are covered by Broker's tests (`packages/broker/src/live.spec.ts`).

The direct-path checks need execution tokens, so the script mints them itself as the
gateway (api) and compiler (l0176) runtime accounts, and the probe calls Policy's
console routes as the console's runtime account (`console-run@graffiticode-app`,
`--console-account` to change it). The operator needs
`roles/iam.serviceAccountOpenIdTokenCreator` on those three accounts, granted for the
release window if preferred. Before W2 is released the probe can't pass;
`--no-revocation-probe` skips it. The canary account's API key is read from Secret
Manager `canary-api-key`. The script refuses `VERIFY_UID`, and exits non-zero unless
every check passes.

#### W4 checks (chain admission)

```bash
node scripts/canary.js --uid <uid> --connection <id> --chain-admission [--retry-state <file>] [--after-cutover]
```

`--chain-admission` is for once the canary connection is in api's `CHAIN_ADMISSION`
(`canary` with it in `CHAIN_ADMISSION_CONNECTIONS`, or `all`). The canary finds the
gateway's own invocation for a compile by allocating, as the gateway, with the same
connection, task, input digest and idempotency key. That reuses the invocation and
gives it the token for Policy's plan lookup. It adds:

- **chain admission: pinned**: the gateway write's invocation is marked (contract 2)
  and has a plan, with every stage pinned to an approved revision with a tag URL, and
  L0176's stage pinned to the revision serving now. If the serving revision can't be
  read, the check fails;
- **chain admission: L0000 stage**: a preview compiled with input data, which api runs
  as an L0000 stage feeding L0176. So L0000 is preflighted, admitted and bound as a
  Policy caller too. Both stages must be pinned, each to the revision serving its
  language now. It's a preview, so it writes nothing;
- **denied final stage** (AT-03, live): a chain whose first stage previews and whose
  final stage saves, run while the canary has narrowed its own owner permissions to
  `init`. It must be refused at admission (`not-granted`), with no effects, no signed
  request in the response and no plan stored, so no stage ran. The permissions are
  restored in a `finally` and read back (**denied final stage: permissions restored**);
- **direct path: admitted**: the direct-path checks run on a marked invocation,
  preflighted at L0176 and admitted as the gateway does, so their snapshots carry the
  plan;
- **retry across a deploy** (AT-07, live; `--retry-state <file>`): the first run
  records its write's task, key, plan and pinned revision in the file. Deploy L0176,
  then run the canary again with the same file. The second run retries that write: it
  must give the same outcome, `replayed`, under the same plan, still pinned to the old
  revision (no `plan-mismatch`). The file is removed once that passes. Run again
  without a deploy, and the check fails and keeps the file.

`--after-cutover` is for once Policy runs `MIN_CONTRACT_VERSION=2`. It adds **v1
refused**: every new invocation is marked, and a snapshot without an admitted plan
(the v1 shape) is refused with `plan-required`. The direct path then always runs
under a plan.

The W4 checks also mint an ID token for `api-run@` with audience
`urn:graffiticode:0176`, for L0176's `/preflight`; the same OpenIdTokenCreator role
covers it.

## Draining before a release

Broker bounds every execution (`packages/broker/src/limits.js`):

| Limit | Default | Override |
|---|---|---|
| each provider request, response included | 10 s | `BROKER_PROVIDER_CALL_TIMEOUT_MS` |
| no provider request starts after | 30 s | `BROKER_EXECUTION_DEADLINE_MS` (at most 60 s) |
| maximum execution duration (adds 10 s to record the outcome) | 50 s | derived |

A request that times out is recorded `uncertain`; one never started because of the
deadline is definite (`failed`, or `partial` after earlier steps). Each write registers
in `active-executions` (broker database) before its receipt claim and leaves when it
finishes; an entry left by a crash expires at the maximum duration. Signing is not
tracked, since it has no provider effect. A TTL policy on `active-executions.expiresAt`
can clean up expired entries; counting ignores them either way.

```bash
node scripts/protected-execution.js disable --reason "v6 release window"
node scripts/protected-execution.js drain     # no active writes, or 50 s since Broker went off
```

`drain` trusts an empty count at once. That is safe because of Broker's drain
barrier: every write registers as active and then re-reads the switch, skipping its
cache. `drain` reads the flag as off before it counts, so a write that registers after
the count re-reads after the flip and is refused before any provider request, however
slow its registration was. The canary is the exception: it is still admitted, so do
not run it while draining (`drain` notes a configured canary). The time bound, the
maximum execution duration plus the 2 s cache window, only covers entries a crashed
attempt left behind. Each write attempt has its own entry, so a retry that replays a
pending receipt never hides the attempt still writing. `drain` refuses while Broker is on. Pass `--max-ms` if the
limits were overridden.

## Re-enabling is gated

`enable` first runs `npm run deploy -- release-check` for every service in
`deploy.json` with `retireTags` or `baselines` (policy, broker, api, l0176) and refuses
if any still has stale tags or serves a revision that does not meet its current
milestone. A revision meets a milestone only if it was built cleanly from the
milestone's commit or a descendant (its `commit-sha` and `gc-dirty` labels), so old
code redeployed under a new release id does not. `--skip-release-check` exists for
non-production projects; it is refused for the production project, and recorded as
`releaseCheckSkipped: true` elsewhere.

Rolling back below the current milestone needs `npm run rollback -- <service>
--release <id> --below-baseline`, and the CLI then checks Policy's and Broker's own
`/v1/protected-execution` and refuses unless both are off. Policy and Broker
(`enforcesSwitch`) are never rolled back below their first milestone, W0: older code
ignores the switch, so nothing could keep protected execution off; roll forward
instead. `enable` refuses until every service meets its milestone again; a passing
canary on the older release does not change that.

## First release carrying the switch

The flag documents do not exist yet, and a missing flag means off. So:

1. Retire stale tags on the protected services (`npm run deploy -- retire-tags
   <service>`, or the equivalent `gcloud run services update-traffic
   --remove-tags=`), until `npm run deploy -- release-check <service>` passes for
   each. No baseline is set yet.
2. `node scripts/protected-execution.js enable --reason "W0 bootstrap"` creates both
   documents **before** the release reaches traffic. The current services ignore
   them.
3. Deploy policy and broker. Their candidates report `on (flag)`.
4. Verify the off state once: `disable`, then `drain`, then check that both
   `/v1/protected-execution` answer `off` and a protected call answers 503
   `maintenance`; then `enable`.
5. Record the W0 milestone: add `baselines: [{ "milestone": "W0", "commit": "<sha>" }]`
   to policy and broker (and to api and l0176 once they release W0 code) in
   `deploy.json`, using the commit their releases were built from (the receipt's
   `commit`), and commit that. From then on rollback and `enable` enforce it.

## The W2 release (live authorization)

From W2, Broker asks Policy's `POST /v1/authorize-execution` before every effect,
and requires `prv` (provenance) in execution tokens. A Broker built from main can't
run without both, so `deploy.json`'s broker entry is `blocked` until this release;
the release commit removes the field. There is no registry bump: nothing stored
becomes incompatible.

Before the window (operator):

1. A new version of the `policy-callers` secret that adds
   `"broker-run@graffiticode.iam.gserviceaccount.com": {"role": "broker"}`, and
   policy's `POLICY_CALLERS` in `deploy.json` pointing at it.
2. `roles/run.invoker` on the `policy` service for `broker-run@`.
3. For the canary's revocation probe, `roles/iam.serviceAccountOpenIdTokenCreator`
   on `console-run@graffiticode-app` as well as `api-run@` and `l0176-run@`.
4. `release-check` passes for policy and broker.

The window:

1. `node scripts/protected-execution.js disable --reason "W2 release window"`, then
   `drain`.
2. `GC_VERIFY_PROTECTED_EXECUTION=off npm run deploy -- policy`. Policy now issues
   `prv` and serves authorize-execution; the Broker still running ignores both.
3. Remove `blocked` from broker in `deploy.json` and commit (the CLI deploys a clean
   tree), then `GC_VERIFY_PROTECTED_EXECUTION=off npm run deploy -- broker`.
4. Record the W2 milestone in `baselines` for policy and broker (the commit their
   receipts name), and commit.
5. Run the canary **while ordinary execution is still paused** (the allowlist admits
   it), with the revocation probe: every check must pass.
6. Only then `node scripts/protected-execution.js enable --reason "W2 verified"`.

Tokens issued before the window carry no `prv` and live at most 60 s; Broker refuses
them (`bad-token`), and callers retry with the same idempotency key, which mints a
fresh token for the same operation. Rolling Broker back below W2 removes live
checks: it needs `--below-baseline` with the switch off; roll forward instead.

## Monitoring

`scripts/monitoring.js` keeps the security audit's metrics and alerts in Cloud Monitoring.
It reads the audit lines every service writes to `run.googleapis.com/stdout` with
`jsonPayload.logName="security_audit"`.

```
node scripts/monitoring.js [--email <operator address>]           # dry run: filter check + plan
node scripts/monitoring.js --apply --email <operator address> --canary-connection <id>    # create or update
node scripts/monitoring.js --verify-alert --email <operator address> --canary-connection <id>
node scripts/monitoring.js --confirm <nonce> ...                  # once the emails arrive
node scripts/monitoring.js --verify-threshold --email <operator address> [--apply]   # the metric-threshold path
node scripts/monitoring.js --verify-threshold --cleanup [--apply]                     # remove its scratch metric and policy
```

**Metrics** (`logging.googleapis.com/user/security_audit/<id>`). Each failure is counted
once, by the record that reports it:

| metric | counts |
| --- | --- |
| `policy_denials` | Policy refusals, by event and reason |
| `api_denials` | the gateway's own refusals (chain admission, invocations, publication reads), by event, reason and category |
| `broker_local_refusals` | Broker's own refusals, e.g. `bad-token`, `token-replayed` or `maintenance`. Broker's relays of Policy denials (`authorization-denied:*`) are excluded |
| `authorization_outages` | Broker writes stopped by `authorization-unavailable` |
| `gateway_policy_unavailable` | gateway requests refused with `policy-unavailable` |
| `uncertain_writes` / `partial_writes` | Broker's final outcome; replays are excluded |
| `artifact_failures` | api artifacts not stored, by category. `unavailable` is an outage. `conflict` includes a retry with the same key whose output differs from the stored artifact (the first is kept) |
| `uncategorized_failures` | failure records whose category couldn't be determined (`category: "invalid"`), i.e. a reason missing from the failure table. Expected to stay at zero |
| `receipt_replays` | answers from a recorded outcome; never a new effect |
| `system_signings` | Broker `execute` records under a system preview session (`provenance: "system"`), by outcome: signatures (`allowed`) and refused attempts. A system session carries only signing functions, so every one is a signature or an attempt at one. The `execute-step` record of the same signature isn't counted again. Connection and publication signatures (`provenance` `user`, `publication`) are excluded |
| `system_preview_limited` | refusals by the system preview signing limits, labelled `source` by the refusing service (`resource.labels.service_name`). Each source is named in the filter: Policy `mint` with reason `rate-limited` (the per-instance mint bucket); Broker `execute` with `session-exhausted` (a system session's signing slots, `SYSTEM_SESSION_MAX_SIGNINGS`); api `system-signing-limit` with `rate-limited` (the per-client limit's 429s). All `outcome: "denied"`. Expected to stay at zero |

**Alerts** (email to the operator's channel; log-match alerts send at most one email per alert
every 5 minutes):
- *Security audit: authorization outage*: any `authorization-unavailable` or
  `policy-unavailable`. Check Policy's health and its latest release first.
- *Security audit: uncertain write*: the provider may or may not have applied a write.
  Reconcile it from the receipt (`steps`, `failedStep`) before anyone retries under a new
  operation. A retry with the same idempotency key only replays the recorded outcome.
- *Security audit: partial write*: a write stopped after some of its steps, so part of it
  landed. Check its reason and category, and the item bank, before anyone saves again.
- *Security audit: artifact storage outage*: a compile result through a connection could not
  be stored (category `unavailable`), so views of it fail until it's recompiled. Check api's
  Firestore access.
- *Security audit: permission denial*: a refusal with category `permission`, from Policy,
  Broker or the gateway, on any connection but the canary's (`--canary-connection`, whose
  runs deny on purpose). Someone without the access tried it, or access changed under a
  running item.
- *Security audit: system preview signing rate-limited*: Policy refused a system-session mint
  as `rate-limited`. The global safeguard is engaged, so previews without a connection show
  "Previews are busy right now". Check `system_signings`, and `system_preview_limited` by
  source, for a burst or abuse.
- *Security audit: unexpected plan/contract refusal*: a refusal with category `conflict` and
  reason `plan-required`, `plan-mismatch`, `plan-binding-mismatch`, `invocation-incompatible`
  or `contract-version-unsupported`, from Policy, Broker (not its relays of Policy) or the
  gateway, on any connection but the canary's. These reasons are never meant to occur in a
  supported workflow: the gateway and Policy disagree on the contract, so the workflow fails
  for everyone. The *permission denial* alert can't see them, because they aren't `permission`;
  every connection read of a saved L0176 item failed `plan-required` for days after the
  contract-v2 cutover without an alert. Check the stage, the contract minimum, and recent
  releases of api, Policy and Broker.
- *Security audit: system signings over 600 in an hour*: a **metric-threshold** condition, not
  a log match. It sums `system_signings` (`ALIGN_SUM` over 3,600 s, `REDUCE_SUM` across
  instances, revisions and outcomes) and opens when the sum is over 600 (`COMPARISON_GT`,
  duration 0). Its email gives the metric, the 1-hour window and the threshold; the observed
  value is in the incident summary Monitoring puts at the top (no documentation variable carries
  it, and a metric incident has no log entry, so none of the `${log.extracted_label.*}` used
  by the other alerts). Find the clients in api's `system-signing-limit` records.

Every failure record carries a `category` (`authentication`, `permission`, `malformed`,
`conflict` or `unavailable`), the same one its response reports. The audit adds it from the
reason, so Policy, Broker and api records agree. Broker's write outcomes always carry a reason
too: a refusal's, or `provider-rejected`, `provider-response-lost` or `step-not-persisted`.
The category is required: a failure whose category can't be determined is still written, with
`category: "invalid"`, and counted by `uncategorized_failures`. Add its reason to
`packages/common/src/failures.ts`.

**The dry run** counts each metric's filter against the last 7 days of deployed entries
(`--days N` changes the window). It fails when a metric's source records (service and
event) match nothing. It also fails when a metric the canary produces matches nothing:
policy denials, Broker-local refusals and replays. `--apply` refuses in either case.
`--apply` is idempotent: run it again after a change to these definitions, and it updates
only what differs. For a threshold condition that includes the threshold, comparison, window,
aligner, reducer, duration and documentation. On the first apply, Monitoring can refuse the
threshold policy if `system_signings` was created moments before; run `--apply` again a minute
later. `system_signings` is expected to match: L0176 and L0158 item views sign through the system
session every day, so a dry run that finds none in the window fails.

**After every apply**, check delivery in two runs; neither prompts, so both work from
`!` in Claude Code. `--verify-alert` writes one test record per alert to its own log,
`security_audit_test`. The alert conditions match those records; the metrics never do. It
keeps their nonces in `.gc-deploy/monitoring/pending.json`. Each record's nonce is its log
entry's extracted label `nonce`. Notification emails don't show the policy documentation,
so look for it with the alert's labels. Once the emails arrive (usually within 5 minutes),
run `--confirm` with the nonce from each, in any order. Only the nonces given are settled
(recorded delivered); the rest stay pending for a later `--confirm`. Add `--settle` to record
the rest as not confirmed: an alert whose email never arrived, or whose incident fired
without one. The result is appended to `.gc-deploy/monitoring/alert-verification.json`.
`--verify-alert` covers the log-match alerts only.

**The threshold alert** is checked separately, because a test record on a log-match alert never
exercises metric ingestion or a threshold's evaluation. `--verify-threshold` uses a scratch
log-based metric (`security_audit/monitoring_test_threshold_<run>`, a new one each run) and a
scratch policy, *Security audit: monitoring test (threshold)*, shaped like the real one (the
same window, aligner, reducer, comparison and duration) with a threshold of 5 (`--threshold N`).
Without `--apply` it prints the scratch metric, the policy and a nonce, and writes nothing. With
`--apply`, in one run of about 10 minutes:
1. It creates the scratch metric (a log-based metric counts only entries written after it
   exists) and the scratch policy, whose documentation holds a fresh nonce **literally**. The
   run id in the metric's name isn't the nonce: the email shows the metric type.
2. It writes 3 test records (`security_audit_test`, event `monitoring-test`, `check:
   "threshold"`), waits until the metric's hourly sum, queried as the condition aggregates it,
   shows them, and holds for 5 minutes. Through the hold the sum must stay at or below the
   threshold, where a `COMPARISON_GT` condition must not open.
3. It writes 5 more (8 in all), waits until the sum passes the threshold, and prints the
   crossing time and the nonce. No real metric or log-match alert matches these records.

   Margins, not exact counts: Monitoring regrids a delta point into the query's windows, so
   a point split by a window edge can be counted twice, and a reading may run one or two
   above the records written. That's noise at the real alert's 600.

The email from the scratch policy must show the condition `Security audit: monitoring test
(threshold), nonce <nonce>` (its "Condition" line; the nonce is also in the documentation,
which emails don't show) and be dated after the crossing: that shows the metric was ingested, the condition evaluated and the notification
delivered. An email with the nonce dated before the crossing means the condition opened at the
threshold; don't confirm it. The nonce is added to `pending.json`, so `--confirm <nonce>`
records the result like the others. Afterwards, `--verify-threshold --cleanup --apply` removes
every scratch metric and the scratch policy (dry without `--apply`).

### Scheduled canary

The canary (`scripts/canary.js`, "Running the canary" above) also runs on its own every 6
hours, so a broken workflow is caught between releases. Before this, nothing ran it
unattended: every connection read of a saved L0176 item failed for days, and nothing noticed.

- **Job:** Cloud Run job `canary` (graffiticode, us-central1), with image
  `services/canary` built from `configs/Dockerfile.canary.yaml` (Node plus the Cloud SDK) by
  `configs/cloudbuild.canary.yaml`. Its arguments are `--uid <canary uid> --connection
  <canary connection> --chain-admission --after-cutover`; `max-retries 0`, 15-minute
  timeout. A run takes about 4.5 minutes and writes one or more sandbox drafts.
- **Identity:** `canary-run@graffiticode`, a standing, least-privilege account, which replaces
  the operator's time-boxed grant:
  - `iam.serviceAccountOpenIdTokenCreator` on `api-run`, `l0176-run`, `l0176r-run` and
    `console-run@graffiticode-app` only. `l0176r-run` was added 2026-11-04: since L0176
    switched to `l0176r` (A5), the canary mints its direct-path token for the compiler
    account its route reaches, and without the grant that check failed 403. `l0176-run`
    stays while the TypeScript `l0176` is kept for parity tests;
  - `secretAccessor` on `canary-api-key` only;
  - `logging.viewer` and `run.viewer` on the project.
- **Schedule:** Cloud Scheduler `canary` at `23 */6 * * *` UTC. It calls the Run API as
  `canary-scheduler@graffiticode`, which holds `run.invoker` on the job alone.
- **Alerts** (`scripts/monitoring.js`), to the same email channel:
  - *Canary: run FAILED*: the run's last line is `canary FAILED (…)`. Read the run's output
    for the failing checks.
  - *Canary: job execution failed*: Cloud Run's `job/completed_execution_count` with
    `result=failed` is above 0 within an hour. This catches a crash, the timeout, or a
    container that wouldn't start, which may never print a verdict.
  - *Canary: no passing run in 13 h*: `security_audit/canary_runs{result="passed"}`, summed
    over 13 h, is below 1 (two missed runs), whatever the reason. Missing data counts as
    firing (`EVALUATION_MISSING_DATA_ACTIVE`, retest window 300 s; Monitoring ignores
    missing-data handling under 60 s).
- **Releasing a new image:**
  ```bash
  git archive --format=tar.gz -o /tmp/canary-src.tgz HEAD -- . ':!languages'
  gcloud builds submit /tmp/canary-src.tgz --project=graffiticode --region=us-central1 \
    --config=configs/cloudbuild.canary.yaml --substitutions=_TAG=$(git rev-parse --short HEAD)
  gcloud run jobs update canary --region=us-central1 --project=graffiticode \
    --image=us-central1-docker.pkg.dev/graffiticode/services/canary@<digest>
  ```
- **Pausing:** `gcloud scheduler jobs pause canary --location=us-central1 --project=graffiticode`.
  The missing-run alert fires after 13 h; that's the reminder to resume.
- **Release completion (#634; docs/i4-language-release-plan.md, "Canary as part of release completion").**
  **Suspended 2026-12-18:** the owner stopped all canaries. `releaseCompletion` is removed from deploy.json and the
  scheduler is paused, so releases don't take the shared lock and nothing runs a canary (docs/i4-language-release-plan.md,
  "Canaries stopped"). The steps below record how it was activated; re-enabling needs owner approval.
  Originally not active until all six steps below were done, each with its own owner approval, in order. Until then the job runs as before and
  releases don't take the shared lock.
  1. **Coordination database**, configured like the others (nam5, delete protection, point-in-time recovery):
     ```bash
     gcloud firestore databases create --database=coordination --location=nam5 --type=firestore-native \
       --delete-protection --enable-pitr --project=graffiticode
     ```
  2. **The canary's access, to that database only.** `canary-run@` otherwise has only `roles/logging.viewer` and
     `roles/run.viewer`, so this conditioned binding is its only Firestore permission. Operators (`gc-deploy promote`,
     `complete`, `lock`) use their own credentials.
     ```bash
     gcloud projects add-iam-policy-binding graffiticode \
       --member=serviceAccount:canary-run@graffiticode.iam.gserviceaccount.com --role=roles/datastore.user \
       --condition='expression=resource.name=="projects/graffiticode/databases/coordination",title=canary-coordination-only'
     ```
  3. **Image and job.** Build and update the image as in "Releasing a new image" above. Then add `--coordinated` to the
     job's arguments, keeping the existing ones (`--uid … --connection … --chain-admission --after-cutover --command`):
     ```bash
     gcloud run jobs update canary --region=us-central1 --project=graffiticode \
       --image=us-central1-docker.pkg.dev/graffiticode/services/canary@<digest> --args=<existing args>,--coordinated
     ```
     Release completion requires the narrowing checks, so the job must keep `--chain-admission` and must not use
     `--no-revocation-probe`.
  4. **Monitoring:** `node scripts/monitoring.js --apply --email <operator address> --canary-connection <id>`.
     `canary_runs` then counts SKIPPED under its own result; the no-pass alert still counts only `passed`.
  5. **deploy.json:** add `"releaseCompletion": { "project": "graffiticode", "region": "us-central1", "job": "canary" }`
     to the production environment, in a reviewed PR. From then on, releases are staged, then promoted (taking the
     lock), then completed:
     `npm run deploy -- complete <service> --env production --release <id>`.
  6. **Resume the scheduler** (`gcloud scheduler jobs resume canary --location=us-central1 --project=graffiticode`),
     only after both of these have been seen:
     - a release-triggered run: `complete` passes and the receipt has `canary`;
     - a scheduled-mode run: a manual `gcloud run jobs execute canary` takes and releases the lock (the lock is
       logically free afterwards: `lock status` says free; the document stays, as a free record), or prints
       `canary SKIPPED` while a release holds it.

  Operating it:
  - `npm run deploy -- lock status` shows the holder, state, child, open run and acquisition digest (never the
    token). When free, it names the last lease and how it ended. The lock is never deleted (the deny policy
    `firestore-no-deletes` refuses document deletes): a free lock is a free record.
  - A failed completion blocks the lock. Inspect the receipt's `canary.problems` and the execution's output.
  - If a run's permissions were not verified restored (`openRun` is set), recover it, with the run's own connection,
    once its execution has stopped: `node scripts/canary.js --uid <uid> --connection <conn> --recover <execution>
    --execution <recovery name>`.
  - Then clear the lock: `npm run deploy -- lock clear --holder <holder> --acquisition <digest> --reason <text>`. It
    refuses while any execution under the lock may still be running, and `--acquisition` refuses any lease but that
    one. It writes `coordination/lock-clears/<id>` before replacing the lease with a free record.

## Retention and restore (RETAIN-01)

Invocation records, idempotency bindings, admission plans, receipt claims and outcomes never
expire, and deleting a connection doesn't remove them (spec RETAIN-01). Only token-replay ids
(`jtis`), in-flight execution markers (`active-executions`) and admission leases may expire.
`packages/broker/src/retention.spec.ts` tests the deletion case against the emulator: the
records stay, a retry is refused (`connection-not-found` at Policy, `no-credential` at
Broker), and the provider isn't called.

**The configuration check** (read-only; settings only, no documents):

```
node scripts/retention-check.js
```

For `policy`, `broker`, `(default)` and `revisions` it fails if any TTL policy covers a
protected collection, if point-in-time recovery is off, or if there's no backup schedule. A
gcloud failure is `incomplete`, never a pass. Evidence goes to `.gc-deploy/retention/`.

**Backups and point-in-time recovery** (operator; all four databases are in `nam5`). The
retention is a decision; this uses 14 weeks of daily backups and the 7-day PITR window:

```
for db in policy broker "(default)" revisions; do
  gcloud firestore databases update --project=graffiticode --database="$db" --enable-pitr
  gcloud firestore backups schedules create --project=graffiticode --database="$db" --recurrence=daily --retention=14w
done
```

**The restore test,** once a daily backup of `policy` and of `broker` exists:

```
gcloud firestore backups list --project=graffiticode --location=nam5
gcloud firestore databases restore --project=graffiticode --source-backup=<policy backup name> --destination-database=policy-restore-check
gcloud firestore databases restore --project=graffiticode --source-backup=<broker backup name> --destination-database=broker-restore-check
node scripts/retention-check.js --compare --policy-restore policy-restore-check --broker-restore broker-restore-check \
  --canary-connection <canary connection id>
# A restore inherits its source's delete protection; turn it off on the scratch copy first.
for db in policy-restore-check broker-restore-check; do
  gcloud firestore databases update --project=graffiticode --database=$db --no-delete-protection
  gcloud firestore databases delete --project=graffiticode --database=$db --quiet
done
```

The restore command waits for its operation; delete may still refuse for a few minutes after
it, while the restore finishes ("in the middle of restore"): retry.

`--compare` takes the cutoff from the two backups' exact snapshot times (the earlier, minus a
minute), never rounded, and reads no point-in-time versions:
- documents last updated before the cutoff are compared field for field;
- documents created before it but updated since are checked for existence;
- the links idempotency key → invocation → plan → receipt are checked;
- every canary receipt from before the cutoff must be in the restore.

Its evidence holds counts and problem paths only, never document contents. Restoring copies
production data into the scratch databases, so delete them when the check is done.

## Approved revisions

Chain admission (capability plan W4) pins each stage of a protected chain to a specific compiler
revision. A revision of a **pinnable** service (`deploy.json` `pinnable`: `l0000`, `l0176`) can be
pinned only while the `revisions` Firestore database records it as `approved`. The deploy identity
writes that database, and Policy can only read it (IAM review, Step 11).

- **Releases** of a pinnable service record their revision as approved **before promotion**, with
  its tag, tag URL, image digest, commit and supported contract versions. If the record can't be
  written, nothing is promoted. `npm run deploy -- approve <service> --release <id>` records a
  revision released before its service was pinnable.
- **Tags** of approved revisions are kept: admitted plans route to them. `retire-tags` and a
  release's own tag retirement skip them, and also skip a `retired` revision whose tag
  retirement hasn't removed yet (during its 15-minute wait, or after an interruption there).
  Only `retire` removes them.
- **`release-check`** (and so `protected-execution.js enable`) checks every **reachable** revision
  of a pinnable service, serving or tagged. Each must be approved, not mid-retirement, support the
  required contract version, and meet the current baseline. Until both serving revisions are
  recorded (`approve`, once), `enable` refuses.

**Retiring a revision** is always an explicit operator act:

```
node scripts/revisions.js status l0176
node scripts/revisions.js retire l0176 --release <id>                 # report; retires only if nothing is lost
node scripts/revisions.js retire l0176 --release <id> --confirm-unrecoverable
node scripts/revisions.js retire l0176 --release <id> --resume        # after an interruption
node scripts/revisions.js retire l0176 --release <id> --cancel        # back to approved
node scripts/revisions.js retire l0176 --release <id> --service-deleted [--confirm-unrecoverable]
```

`--service-deleted` is for a revision whose service has been deleted (plan A7: a retired
TypeScript service's last, serving revision). The tool checks that Cloud Run reports the service as
not found, so a failed describe can't skip the serving check; there is no tag left to remove.

It refuses a revision that's still serving. It works in this order:

1. Marks the revision `retiring`. No new plan can pin it, and its snapshots are refused.
2. Fences admissions in flight: their leases are invalidated, so none can store a plan after this
   point.
3. Reports, from fresh reads, every plan that still needs the revision to recover: an uncertain or
   unfinished write, or an invocation whose artifact was never stored. Retiring makes those
   recoveries unavailable (`pinned-revision-unavailable`).
4. Without `--confirm-unrecoverable` and with anything reported, it **cancels itself**: the
   revision is approved again, and the report is recorded. Otherwise it marks the revision
   `retired`, waits 15 minutes for proofs issued before then to expire, and removes the tag.

An interrupted `retire` leaves the revision `retiring`, which blocks its snapshots. `status` and
`release-check` show it. `--resume` continues; `--cancel` restores `approved`.

Each retirement records its own id, and every later step requires it. A cancelled retirement
whose process wakes up later finds itself superseded (`retirement-superseded`) and changes
nothing, so its stale report can never retire a revision that a newer plan pins.

Retention is advice, not automation: keep the last three approved revisions, plus any the report
names. Keeping a revision runnable never permits re-running an uncertain write: that still needs
provider evidence.

## W4 activation and cutover

Chain admission (capability plan W4) changes authority in exactly three steps, in this
order: `CHAIN_ADMISSION=canary`, `CHAIN_ADMISSION=all`, and the cutover to
`MIN_CONTRACT_VERSION=2`. Everything before them releases with no change in behaviour.

### Before anything changes

1. **The IAM gate** (IAM review, Step 11). **Closed 2026-10-12**, after the final verification
   recorded there; it reopens on the conditions listed with it. Every unconditional writer of the
   `revisions` database that isn't an operator is either removed or recorded as
   accepted in `docs/capability-policy-iam-review.md`. That includes
   `firebase-adminsdk-qflje`'s live key and its project-wide
   `serviceAccountTokenCreator` and `firebase.sdkAdminServiceAgent` grants. Removal is
   the intended outcome: find the key's consumer and migrate it, then remove the key
   and the unintended impersonation and approvals-write authority.
2. **L0000 as a Policy caller.**
   - A new version of the `policy-callers` secret that adds
     `"l0000-run@graffiticode.iam.gserviceaccount.com": {"role": "compiler", "lang": "0000"}`,
     with Policy's `POLICY_CALLERS` in `deploy.json` pointing at that version.
   - `roles/run.invoker` on the `policy` service for `l0000-run@`.
   - `POLICY_URL` in L0000's `env`.
3. **The minimum-version guard.** `deploy.json` gives policy and broker
   `contractMinimum: { env }`, naming the variable each reads
   (`POLICY_MIN_CONTRACT_VERSION`, `BROKER_MIN_CONTRACT_VERSION`). `release-check`, and so
   `enable`, reads that variable from the environment of every **reachable** revision,
   serving or tagged. A value that is invalid, or comes from a secret or can't be read,
   always fails. Once the cutover sets `floor: 2`, a missing or lower value fails too. A
   rollback to such a revision needs `--below-baseline` with the switch off, even when it
   meets every baseline, as a configuration rollback from the same commit does. With
   `floor` set, `deploy.json`'s own value must keep it, so a release can't lower it.
4. **Component releases**, all with `CHAIN_ADMISSION=off` and `MIN_CONTRACT_VERSION=1`
   (or unset): policy, broker, l0000 (the 0.10.1 server, pinnable), l0176 (pinnable,
   registry version 6) and api. Each candidate must pass. Then:
   - `node scripts/revisions.js status l0000` and `status l0176`: the serving revisions
     are `approved` and support contract versions 1 and 2;
   - `npm run deploy -- release-check <service>` passes for all five.
5. **The protected-chain inventory**, before `CHAIN_ADMISSION=all`. Every protected
   chain must have stages only in L0000 and L0176: under `all`, a chain with a stage in
   any other language fails admission (`stage-not-pinnable`).

   ```bash
   node scripts/chain-inventory.js --days 30
   ```

   It reads every invocation Policy allocated in the window (each is one compile through
   a connection, publication views included), decodes its chain, and reads each task's
   language. It writes dated evidence to `.gc-deploy/inventory/`: the window, coverage
   (invocations counted and scanned), each language sequence with its counts, and every
   unsupported or unreadable chain by its task ids. Users, owners and connections are
   not named. It passes only when the evidence is complete and clean. A failed or short
   scan, an empty window, or any unsupported or unreadable chain is a failure, never a
   pass. Run it once the canary has run its L0000 → L0176 chain, so the window includes
   that, and record the file in the release notes.
6. **The canary's roles**: OpenIdTokenCreator on `api-run@`, `l0176-run@` and
   `console-run@graffiticode-app`, as for W2.

### Canary

1. In `deploy.json`, set api's `CHAIN_ADMISSION=canary` and
   `CHAIN_ADMISSION_CONNECTIONS=<canary connection id>`. Commit, then
   `npm run deploy -- api`. Only the canary connection's new invocations are marked;
   everything else keeps the per-stage path.
2. `node scripts/canary.js --uid <uid> --connection <id> --chain-admission --retry-state .gc-deploy/canary/w4-retry.json`.
   Every check must pass. The run records its write for the next step.
3. Release L0176 again (`npm run deploy -- l0176`). The old revision stays approved
   behind its tag.
4. Run step 2's command again: **retry across a deploy** must pass, and the file is
   removed.
5. In the audit, check that the `admission` events are the canary's, allowed, apart from
   one `not-granted` denial (the denied final stage) per run.

### All

1. Set api's `CHAIN_ADMISSION=all`, commit, then `npm run deploy -- api`. Every new
   invocation through a connection is now marked, and runs only under an admitted plan.
   Invocations started earlier keep the per-stage path until the cutover.
2. Run the canary with `--chain-admission`.
3. Soak for at least a day of normal traffic. Watch for admission denials, especially
   `stage-not-pinnable`, `preflight-unavailable` and `revision-not-approved`. A
   denial for a legitimate chain means a missed inventory entry.

To back out before the cutover, set `CHAIN_ADMISSION=off`. Marked invocations still
run only under their plans (a retry still needs its plan), and new ones are no longer
marked.

### The cutover window (RELEASE-01)

1. `node scripts/protected-execution.js disable --reason "W4 cutover"`, then `drain`.
2. In `deploy.json`, set `POLICY_MIN_CONTRACT_VERSION=2` in policy's `env` and
   `BROKER_MIN_CONTRACT_VERSION=2` in broker's, add `"floor": 2` to each one's
   `contractMinimum`, and commit. Then `GC_VERIFY_PROTECTED_EXECUTION=off npm run deploy -- policy`, then the
   same for broker. Policy stops issuing v1 proofs and marks every new invocation;
   Broker refuses any token without `cv: 2`.
3. **Make the last v1 issuer unreachable.** The cutover revision serves 100%, and
   every older Policy revision's tag is retired (`npm run deploy -- retire-tags
   policy`), so `release-check policy` passes. The time this happened is **T**:
   the cutover release receipt's `tagsRetiredAt` (in `.gc-deploy/releases/`), or the
   time `retire-tags` prints if the tags were retired separately, whichever is later.
4. **Wait until T + 30 minutes.** That is the longest lifetime of a Policy proof
   (invocation tokens, 30 minutes; sessions and admissions, 15; execution tokens,
   60 s). The proof is the time elapsed since the last issuer became unreachable. The
   audit is consulted, but it isn't the proof.
5. **Record the W4 baselines.** Add `{ "milestone": "W4", "commit": "<sha>" }` to
   `baselines` for policy, broker, api, l0000 and l0176, using each one's release
   commit from its receipt. Commit.
6. **Run the canary while paused**:
   `node scripts/canary.js --uid <uid> --connection <id> --chain-admission --after-cutover`.
   Every check must pass, including **v1 refused**.
7. `node scripts/protected-execution.js enable --reason "W4 cutover verified"`. Its
   `release-check` now requires every reachable revision of the five services to meet
   W4 and support contract version 2, retained tags included.

After the cutover, a retry of a run started before it gets `invocation-incompatible`.
The caller must start a new run with a new idempotency key, which may repeat writes
the old run already made. Old receipts are kept, but the invocations that wrote them
can't resume (`scripts/test/at12-rollback.test.js`).

### Rollback

- **The guarantee:** protected execution stays off whenever a rollback would lose a
  required check. Rolling any of the five services below W4 needs `--below-baseline`
  with the switch off, and `enable` then refuses until it is rolled forward.
- **What isn't claimed:** that old code refuses new claims. The W3 Policy ignores
  plans and admission tokens entirely, and the W3 Broker skips the contract check. It
  records a newer Policy's `contract-version-unsupported` as `unclassified-reason`, but
  still does nothing (AT-12, against the actual W3 builds: `npm run test:at12-rollback`).
- **The contract minimum doesn't go down after the cutover.** A configuration release or
  rollback from the same commit meets the W4 baseline, but would admit v1 proofs again.
  The floor refuses such a release, rollback needs `--below-baseline` with the switch off,
  and `release-check` and `enable` refuse while any reachable revision runs below it
  (prerequisite 3). To stop protected chains, switch protected execution off.

### As built

Record the activation in `docs/capability-policy-as-built.md`: the release ids, T, the
canary runs, the inventory, the baselines, and the restriction that every stage of a
protected chain is pinned.

## The registry v7 release (Author removed)

Registry v7 removes `author` and `learnosity.sign-author` (AUTHOR-01, closed by removal).
Every component that reads the registry version has to move together. Policy refuses a
session from another version (`registry-version-changed`) and a stage reporting another
(`registry-version-mismatch`). Broker refuses a token minted under another version
(`registry-version-mismatch`), and api treats an artifact stored under another version as
incompatible. So Policy, Broker, L0176 and api are released in one paused window. L0000
declares no protected functions (registry version 0) and isn't released. Until then the
four `deploy.json` entries are `blocked`, so no ordinary release (or
`upgrade-l0000-and-deploy`) ships v7 on its own.

What users see afterwards: every artifact stored under v6 is incompatible, so a saved
item's result and every publication say "made by an older version" until the owner
recompiles the item, and republishes it if it was published. The v6 release had the same
effect. The three stored programs that called `author` (the operator's own) no longer
parse.

Before the window:

1. `release-check` passes for policy, broker, api and l0176.
2. `POLICY_ENABLED_GATED_FUNCTIONS` and `BROKER_ENABLED_GATED_OPERATIONS` are unset on
   both services. A v7 Policy or Broker refuses to start if either is set.
3. The canary's OpenIdTokenCreator grants on `api-run@`, `l0176-run@` and
   `console-run@graffiticode-app` are in force for the window.

The window:

1. `node scripts/protected-execution.js disable --reason "registry v7 release"`, then
   `drain`.
2. Remove `blocked` from api, broker, policy and l0176 in `deploy.json` and commit (the CLI
   deploys a clean tree). Then `GC_VERIFY_PROTECTED_EXECUTION=off npm run deploy -- <svc>`
   for policy, broker, l0176 and api, in that order. Nothing protected runs in between: the
   switch is off.
3. Retire L0176's pre-v7 approved revisions (`node scripts/revisions.js retire l0176
   --release <id>`, for each). Their preflights report registry version 6, which a v7
   Policy refuses, so plans pinned to them can't resume either way. The report names them.
4. Record the v7 baselines: `{ "milestone": "v7", "commit": "<sha>" }` in `baselines`
   for policy, broker, api and l0176, from each release receipt's commit, and commit.
5. Run the canary while paused:
   `node scripts/canary.js --uid <uid> --connection <id> --chain-admission --after-cutover`.
   Every check must pass, including **author removed** and **denied final stage**.
6. `node scripts/protected-execution.js enable --reason "registry v7 verified"`.

A run started before the window can't resume after it, because its session and plan
carry v6. Retrying with the same idempotency key is refused, and a new run starts with a
new key. Rolling any of the four back below v7 needs `--below-baseline` with the switch
off. Roll forward instead.

## The registry v8 release (AT-10)

Registry v8 changes two operations (AT-10). Run as on 2026-10-18 (as-built, "Registry v8
release"):
- `learnosity.write-items` only creates records: every reference is derived from the operation
  id;
- `learnosity.sign-questions-preview` signs only with the preview consumer
  (`BROKER_PREVIEW_CONNECTIONS`, the system connection);
- both preview operations pin `type` and `session_id`.

Policy, Broker, L0176 and api move together, in one paused window, exactly as for v7:
1. disable and drain;
2. merge;
3. release Policy, Broker, L0176 and api with `GC_VERIFY_PROTECTED_EXECUTION=off`;
4. retire the old L0176 revisions;
5. record the baselines;
6. run the canary while paused;
7. enable.

Differences from v7:

- **Run the provider matrix while paused, after the canary.** The AT-10 harness
  (`scripts/at10-provider.js`) runs `separation`, `drafts`, `integrity`, `scope` and `caches`
  with Broker's signer:
  - `separation` must show the packet signed by the preview consumer, refused by the Data,
    Items and Author APIs;
  - `drafts` must leave published content unchanged.

  Run with `--chromium` pointing at an installed Chrome if Playwright's browser isn't installed.
- **`revisions.js retire` can mark a revision retired and then not exit,** leaving its tag in
  place. Check `gcloud run services describe l0176 --format='value(status.traffic)'`. If the tag
  is still there, remove it with
  `gcloud run services update-traffic l0176 --remove-tags=<tag> --project=graffiticode --region=us-central1`.
- **Every Learnosity key, the canary's included, is in one development organisation and one
  item bank.** The harness's and the canary's writes land there:
  - the canary archives the drafts it saves when `LRN_SANDBOX_KEY`/`LRN_SANDBOX_SECRET` are set;
  - harness fixtures are archived by its own cleanup;
  - questions, which have no status, are left.
- **The preview consumer's attestation** (`.gc-deploy/provider/preview-consumer-attestation.json`,
  local) records that the consumer is previews-only. It expires 2027-01-16; renew it before then.
- **After every Policy, Broker, L0176 or api release, add `--provider` to the canary.** It
  checks the gateway preview's signed request:
  - signed by the attested preview consumer (fingerprint only);
  - `expires` within Broker's `BROKER_PREVIEW_EXPIRES_MINUTES`;
  - `type` `local_practice` and a fresh `session_id`;
  - `POST /compile` answers `Cache-Control: no-store`;
  - the attestation is in date and names `BROKER_PREVIEW_CONNECTIONS`.

  From a checkout without the local evidence, such as the release worktree, pass
  `--attestation <file>`.

## AT-10 provider harness

`scripts/at10-provider.js` (logic in `scripts/lib/at10-provider.js`) measures what Learnosity
itself enforces on what Graffiticode signs and saves, for AT-10 (PROVIDER-01, L0176-01): preview
scope, request integrity, acceptance and established-session lifetime, replay, revocation by
secret rotation, draft-only saves, caching of signed requests, and the unsigned Question Editor
preview (option A4). It runs against the **sandbox** consumer only.

```bash
node scripts/at10-provider.js <case...> [--signer broker|raw] [--api questions|items]    # dry run
node scripts/at10-provider.js <case...> --run [options]                                  # execute
node scripts/at10-provider.js --cleanup --run          # remove fixtures a crashed run left behind
node scripts/at10-provider.js --scan-documents --run   # read-only Firestore scan (operator credentials)
```

Cases: `scope`, `integrity`, `acceptance`, `session`, `replay`, `rotation`, `drafts`, `caches`,
`qe-preview`, or `all`. **Without `--run` it prints the planned steps and touches nothing**: no
gcloud, no signing, no browser, no network. Options: `--api-version` (default `v2026.2.LTS`, a
pinned LTS), `--data-api-version` (default Broker's `v2025.2.LTS`), `--ages` (default
`1m,5m,15m,30m,60m,6h,24h`), `--expires` (raw signer only), `--types`, `--states`,
`--probe isvalid|save|submit`, `--after-expiry`, `--no-store` (scope), `--uid`, `--replay-gap`, `--rotation-intervals`,
`--qe-activity <file.json>`, `--out <file>`, `--resume <file>`, `--chromium <path>`, `--headed`.

**Signers.**
- `broker` (default) signs `learnosity.sign-questions-preview` / `sign-items-preview` through
  Policy and Broker exactly as the canary's direct path does: the canary account (its API key from
  `canary-api-key`) and the canary sandbox connection, the gateway's invocation, L0176's
  preflight, admission, snapshot, mint and execute. It needs the canary's OpenIdTokenCreator
  grants on `api-run@` and `l0176-run@`. `--system` uses a system preview session instead
  (production system consumer; `scope`, `integrity`, `replay` only, with `local_practice`).
- `raw` signs locally with `learnosity-sdk-nodejs`. It is needed for `--expires` before v8,
  for `rotation` with the raw secret, and always for the `drafts` fixtures and read-backs.

**The sandbox credential** comes from the environment only. Keep it in `~/.lrn-sandbox.env`
(mode 600), never in the repository:

```bash
# ~/.lrn-sandbox.env
LRN_SANDBOX_KEY=...
LRN_SANDBOX_KEY_SUFFIX=<the key's last 4 characters>
LRN_SANDBOX_SECRET=...
LRN_SANDBOX_DOMAIN=l0176.graffiticode.org
```

```bash
set -a; . ~/.lrn-sandbox.env; set +a
```

The harness refuses, before anything is sent and in a dry run too, any `LRN_SANDBOX_KEY` that
doesn't end in `LRN_SANDBOX_KEY_SUFFIX`. Every Learnosity key Graffiticode uses is in one
development organisation and item bank, so the guard pins a key, not isolation. The Broker
signer runs as the canary account: `--uid <uid>` or `CANARY_UID`. It never prints the key or the secret (the evidence carries a fingerprint:
the last four characters and a short hash), and redacts both, and any signature, from errors.

**The browser** is `playwright-core` (a root devDependency) driving Chromium:
`npx playwright-core install chromium` once, or `--chromium <path>` / `AT10_CHROMIUM` for an
installed Chrome. Pages are served at `https://l0176.graffiticode.org/__at10/<case>` by request
interception, so Learnosity's domain check is real; they load Learnosity's real API scripts.
The signed request is handed to the page with `page.evaluate` and to nothing else.

**Evidence** is facts only, in `.gc-deploy/provider/at10-<timestamp>.json`: init success and
failure, Learnosity error codes and messages, the resolved API build (the pinned LTS name, the
Data API's `meta.versions`, and what the loaded JS reports, which may be null), and a network log
of `*.learnosity.com` requests (method, host, path, status, request size and whether it mentions a
signature; never bodies or query strings). Every write is scanned first: a signed request, a
signature, the key or the secret in it stops the run. The file is rewritten after every step, so
`acceptance` (about a day) and `session` can be followed while they run. Run them unattended with
`caffeinate -i`, e.g. `caffeinate -i node scripts/at10-provider.js acceptance --run`. If one stops,
`--resume <file>` keeps the finished steps and re-signs the pending ones as a new batch, measured
from its own signing time (signed requests are never written to disk).

**What touches the sandbox beyond signing:**
- `rotation` asks the operator to **rotate the sandbox consumer's secret** in the Learnosity
  console and confirm on stdin. Afterwards, put the new secret in `~/.lrn-sandbox.env` and rotate
  the canary connection's credential, or the canary stops signing.
- `drafts` **creates, publishes and removes** fixture questions, items and an activity
  (`at10-<run>-*`), and writes drafts through Broker for cases (a) to (f). Every record is entered
  in `.gc-deploy/provider/at10-fixtures.json` before it is created, and removed at the end
  (deleted, or archived where the Data API won't delete); `--cleanup --run` removes leftovers.
- `scope`'s `store-submit_practice` step stores one response in the sandbox, then reads it back.

The established-session probe (`--probe isvalid`, the default; or `save`, `submit`) runs before
and after `expires`. A Questions session's `isValid` makes no server call, so the result is
`probe-unconfirmed`: on 2026-10-18 the established-session lifetime couldn't be measured from the
client, and is recorded as documented (AT-10). Silence in the network log is never read as expiry. `caches` checks
`Cache-Control` on `GET /data` (system and connection), `POST /compile` and `POST /preview/sign`;
`--scan-documents` scans `compiles`, `artifacts`, `artifact-heads` and Policy's `publications` for
signature fields and prints counts and paths only.

## Compiler egress (ISOLATE-01)

Since 2026-10-20, every compiler in `deploy.json` reaches the outside only through the egress
proxy. The proxy's operations are in [`deploy/egress-proxy/README.md`](../deploy/egress-proxy/README.md):
changing a compiler's hosts, rolling updates and rollback, patching, certificates and CA
rotation. These rules bear on protected execution:

- **Policy's or Broker's `run.app` host changes:** issue the proxy's certificate for the new
  host and roll it out *before* L0000 or L0176 calls it. Otherwise their calls are refused, and
  system previews come back unsigned.
- **A compiler needs a new host:** update the proxy first (certificate, regenerate, rolling
  update, `verify-rollout.js`), then stage the compiler's candidate and promote it with
  evidence (`npm run deploy -- promote <service> --release <id> --evidence <file>`).
- **`release-check` and `rollback`** refuse any compiler revision without the network
  controls, with no override.
- **A proxy rollout fires the unhealthy alert** as each old VM shuts down. The README says how
  to tell that from a real failure.
- **Exceptions:** D2 (L0185's open fetches, and the legacy l0137's and l0170's), recorded in the
  IAM review, §4 item 7. D6 ended on 2026-10-20.
- **The legacy compilers** deploy from their own repos with `npm run gcp:build`, whose deploy
  step carries the controls. After any legacy deploy, run `node scripts/legacy-network-check.js`.
