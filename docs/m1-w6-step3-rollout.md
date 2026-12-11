# M1/W6 step 3: rollout plan for the service-job parser and grants

Status: **draft for review** (2026-12-10). Nothing in this plan has been done. Every step below that creates, grants, merges or releases needs its own approval.

This is the rollout of [#596](m1-w6-service-worker-design.md) §8 step 3: the code merged in #603 (`f9bb76ac`) and #604 (`e15f7880`). It ends with auth able to issue service-job grants and read Policy. It does **not** include registry `:3` or `:4`, the worker (§8 step 4), `SAVE_HEADS`, or any activation.

## 1. Commits

| What | Commit |
|---|---|
| Source for Stage A's Policy and auth releases | `e15f7880bcef6b3c8d3a7a394153c6dd02ebc00d` (main, #604's merge) |
| #603: Policy's read-only `unsettled` answer and caller role `auth` | `f9bb76ac1c73800fc39b72b0627798015d9df0da` |
| #604: common's `service-job` parser role and `serviceJobGrants`, auth's grants | `e15f7880bcef6b3c8d3a7a394153c6dd02ebc00d` |

What each release carries beyond what it serves now:

| Service | Serving now | Commit | Rollback target | New code it carries |
|---|---|---|---|---|
| Policy | `policy-rmxi3eo5l-ccde50` | `55e1e219` | `policy-rmxi3eo5l-ccde50` | #603, #604 (common parser) |
| auth | `auth-rmxgggqb9-88508d` | `a76ccc15` | `auth-rmxgggqb9-88508d` | #604; #599 and #594 touch its tests or shared code |
| API | `api-rmxgig224-a80e75` | `a76ccc15` | `api-rmxgig224-a80e75` | #604 parser, plus everything inert since `a76ccc15`: #589, #590, #591, #592 (D-4 code), #599/#600 (save heads), #602 (D-4 wake) |

Recheck these at approval time: another session may have released since.

**Each release's source carries its own `deploy.json`.** The CLI releases with the configuration in the commit it builds from, so checking out `e15f7880` loads `e15f7880`'s `deploy.json`. So:

- **The delayed API release** uses an approved commit that contains #595's configuration (the API's `requires` on Policy's `D-4-code`), merged and adopted, not `e15f7880`.
- **Stage C's configuration releases** (C4) use an approved commit that contains #607's configuration.
- **Every release** must be a forward release: its commit is a descendant of the serving revision's commit. Confirm that before each one.

## 2. Inert at each stage

- **Registry stays `:2`** throughout this plan. `:2` has no `serviceJobGrants` callers and no `service-job` actAs caller, so:
  - every issuance is refused (no issuer);
  - every service-job exchange and renewal is refused (no worker).
- **Without the key** (stage A), auth answers 503 on `/internal/service-job-grants` and refuses service-job purposes at `/internal/act-as`.
- **Policy's `SAVE_HEADS` stays unset.** Its save-head reads, including the two auth will call, refuse `save-heads-disabled`, which auth treats as `policy-unavailable`. So even with access configured, renewal and binding refuse until activation.
- The console's `generation` and `effect` exchange is unchanged at every stage.

## 3. Stage A: parser releases, no configuration change

Order: Policy, then auth, then the API (§8 step 3: each reader has the parser before any registry uses it). No `deploy.json` change is needed: each is released from `e15f7880` with today's configuration.

For each service:

1. Coordinate with the peer sessions (no overlapping release; console holds).
2. `npm run deploy -- <svc> --plan`, then `--stage`.
3. Candidate checks (below), then `promote … --evidence`.
4. `npm run deploy -- release-check policy|auth|api --json` for all three: I-1 agreement on `installation-registry:2`, no stale tags, nothing below baseline, `requires` satisfied.

Candidate and post-promotion checks:

- **Policy:**
  - smoke `/` and `/v1/jwks`;
  - `verify/policy.js`;
  - one canary run, recorded whole;
  - it starts at all, which shows it parsed `policy-callers:7` and `installation-registry:2`: Policy refuses to start on a list or registry it can't parse.
- **auth:**
  - smoke `/`, `verify/auth.js`;
  - `POST /internal/service-job-grants` answers 503 (not configured);
  - one signed-in MCP create, which exercises the console's act-as exchange (`generation`);
  - one API-key REST create (verify account), which exercises token exchange.
  - Record that the new access token carries `src`. That's #604's one change to existing tokens: it adds a claim and nothing else.
- **API:**
  - smoke and `verify`;
  - one MCP create and compile;
  - `release-check` for all three.

**Recovery:** `npm run rollback -- <svc> --release <id>` to the target in §1. The parser accepts `:2` either way, and Stage A writes no data, so rollback is clean.

**Decision D1, the API and #595.** The API release carries D-4's API code (#592, #602). #595 adds the API's `requires` on Policy's `D-4-code`, and is held so Policy can still roll back to `policy-rmxgfnjcj-6c6357` (pre-D-4) until the repair probe passes. Releasing the API before #595 merges leaves nothing to refuse that Policy rollback while the API runs D-4 code.

**Owner decision (2026-12-10):** Policy and then auth are released in Stage A. The API's release is held until the repair probe passes and #595 is merged and adopted. It then needs the API owner's approval, from a commit that contains #595's configuration. #606 and #607 stay unmerged until all three Stage A releases, including the API's, are verified.

## 4. Stage B: milestones, after Stage A is verified

Merge the first configuration PR (`deploy.json`: `W6-step3` at `e15f7880` as the last baseline of Policy, auth and the API, not a floor). Then run `release-check` for all three.

- **Why after Stage A:** the last baseline is the current milestone. Once it's merged, a rollback below it needs `--below-baseline` with protected execution off. Merging it after Stage A keeps Stage A's rollback ordinary.
- **What it adds:** from then on, `release-check` names any reachable revision without the parser. That's the gate `:4` needs.
- **No release needed:** baselines are checked against the serving revisions' provenance.

## 5. Stage C: access (each item separately approved, in this order)

### C1. The auth-only key

- **Create the secret.** `service-job-grant-key` with version `:1`, a random value of at least 32 characters (48 random bytes, base64url). It's generated and piped straight in, never printed or written to disk:

  ```sh
  openssl rand -base64 48 | tr '+/' '-_' | tr -d '=\n' | gcloud secrets create service-job-grant-key --project graffiticode --replication-policy automatic --data-file=-
  ```

- **Grant access.** `roles/secretmanager.secretAccessor` on that secret for `auth-run@graffiticode.iam.gserviceaccount.com` only.
- **Verify:**
  - `gcloud secrets get-iam-policy service-job-grant-key` lists only `auth-run@`;
  - **effective access**, to the same standard as the act-as cleanup (#596 §8 step 5). No identity other than `auth-run@` has `secretmanager.versions.access` on the secret. That means checking:
    - the secret, the project, the folder (if any) and the organization;
    - inherited grants and group or domain members;
    - broader roles that carry the permission (`roles/secretmanager.admin`, `roles/editor`, `roles/owner`, custom roles);
  - the Policy Troubleshooter (secret named by project number) for each runtime account that could matter: `api-run@`, `policy-run@`, `broker-run@`, the language runtimes, and the graffiticode-app runtimes (`console-run@`, `mcp-run@`, `openapi-run@`, `app-run@`). Each must be `CANNOT_ACCESS` (or allow `NOT_GRANTED`, with deny `UNKNOWN_INFO` recorded as such), and `auth-run@` must be `GRANTED`.
  - Human and operator principals with project-wide roles are listed and recorded, not removed.
- **Recovery:** disable the version (don't destroy it) once no revision mounts it; remove the binding.

### C2. Policy's caller list `:8`

- **Contents:** `:8` = `:7` plus `"auth-run@graffiticode.iam.gserviceaccount.com": { "role": "auth" }`.
- **How it's built:** from `:7` through a pipe (`gcloud secrets versions access 7 | jq '. + {…}' | gcloud secrets versions add policy-callers --data-file=-`).
- **Verify:** compare `:7` and `:8`'s keys and roles (emails and roles only). Exactly one entry is added.
- **Timing:** this can only be pinned by a Policy at or after `f9bb76ac`, because older Policies refuse role `auth` at startup. Stage A's Policy meets that.

### C3. Policy's invoker grant

- **Grant:** `roles/run.invoker` on the `policy` Cloud Run service for `auth-run@`.
- **Verify:** `gcloud run services get-iam-policy policy`.
- **Recovery:** remove the binding.

### C4. Merge the second configuration PR, then release Policy, then auth

The PR changes:

- `policy.secrets.POLICY_CALLERS`: `policy-callers:8`;
- `auth.secrets.SERVICE_JOB_GRANT_KEY`: `service-job-grant-key:1`;
- `auth.env.POLICY_URL`: `https://policy-sja7fatcta-uc.a.run.app`, the same URL the API and Broker use;
- `auth.requires`: Policy `W6-step3`. A Policy rollback below #603 is refused while auth may call it.

The test checks that no other service in `deploy.json` mounts the key.

Both releases below build from an approved commit that contains #607's configuration. Building from `e15f7880` would release without it.

**1. Policy, a configuration release.**
- Candidate checks:
  - it starts with `:8`, so it parsed role `auth`;
  - smoke, `verify` and the canary pass;
  - `PINNED_SECRETS` names `policy-callers:8`.
- Recovery: rollback to Stage A's Policy revision, which mounts `:7`.

**2. auth, a configuration release.**
- Candidate checks:
  - it starts, so the key is at least 32 characters and isn't an act-as secret;
  - `PINNED_SECRETS` names the key;
  - `POST /internal/service-job-grants` now answers **403 `caller-rejected`** (not an issuer) instead of 503, called with an ID token for `urn:graffiticode:auth` from an account that isn't listed (for example `deploy-smoke@` by impersonation). That shows the configuration is loaded and nothing is issued;
  - console act-as exchange and the API-key REST create still work.
- Recovery:
  - rollback to Stage A's auth revision, which has no key mount;
  - or a forward release with `SERVICE_JOB_GRANT_KEY` in `removeSecrets` and `POLICY_URL` in `removeEnv`.

  With registry `:2` no grant can have been issued, so there are no issuance records to clean up.

Auth's Policy read can't be exercised end to end here: it needs a bound execution, an issuer (`:4`) and `SAVE_HEADS=on`. Its contract is covered by #604's tests against #603's routes. A live check belongs to activation.

## 6. After this plan (not proposed here)

- Registry `:3` as #589 fixes it (D-3).
- Floors: `W6-step3` becomes a floor on Policy, auth and the API before `:4` is pinned.
- `:4` = `:3` + `actAs` `jobs-run@` (`service-job`) + `serviceJobGrants` `mcp-run@` (`issuer`).
- The worker (§8 step 4).
- Policy's `SAVE_HEADS`, `SERVICE_WRITES_L0176`, and activation.
- **Open from #604:**
  - whether MCP's OAuth credentials carry `src`. Credentials without it are refused issuance; check before step 4;
  - who may write installation-wide revocations (`service-job-revocations/<installation>`), and how.
- `docs/capability-policy-iam-review.md` gets the new key, caller and invoker rows when C1 to C3 are applied.
