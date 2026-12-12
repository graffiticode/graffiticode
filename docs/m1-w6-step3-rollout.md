# M1/W6 step 3: rollout plan for the service-job parser and grants

Status (2026-12-11): **Stages A and B complete** (§3, Completion record; Stage B merged as `e8801af1`). **Stage C: C1–C3 applied and accepted**, C4 pending (§5, C1–C3 completion). Everything in §6 is not started. Every step that creates, grants, merges or releases needs its own approval.

This is the rollout of [#596](m1-w6-service-worker-design.md) §8 step 3: the code merged in #603 (`f9bb76ac`) and #604 (`e15f7880`). It ends with auth able to issue service-job grants and read Policy. It does **not** include registry `:3` or `:4`, the worker (§8 step 4), `SAVE_HEADS`, or any activation.

## 1. Commits

| What | Commit |
|---|---|
| Source for Stage A's Policy and auth releases | `e15f7880bcef6b3c8d3a7a394153c6dd02ebc00d` (main, #604's merge) |
| Source for Stage A's API release | `eefb67d0622df1f95b736eae6d6457378f8cbdbf` (main, #595's merge) |
| #603: Policy's read-only `unsettled` answer and caller role `auth` | `f9bb76ac1c73800fc39b72b0627798015d9df0da` |
| #604: common's `service-job` parser role and `serviceJobGrants`, auth's grants | `e15f7880bcef6b3c8d3a7a394153c6dd02ebc00d` |

What each release carried beyond what was serving before Stage A:

| Service | Serving before Stage A | Commit | Rollback target | New code it carries |
|---|---|---|---|---|
| Policy | `policy-rmxi3eo5l-ccde50` | `55e1e219` | `policy-rmxi3eo5l-ccde50` | #603, #604 (common parser) |
| auth | `auth-rmxgggqb9-88508d` | `a76ccc15` | `auth-rmxgggqb9-88508d` | #604; #599 and #594 touch its tests or shared code |
| API | `api-rmxgig224-a80e75` | `a76ccc15` | `api-rmxgig224-a80e75` | #604 parser, plus everything inert since `a76ccc15`: #589, #590, #591, #592 (D-4 code), #599/#600 (save heads), #602 (D-4 wake) |

These were rechecked at each release's approval; the results are in §3's completion record.

**Each release's source carries its own `deploy.json`.** The CLI releases with the configuration in the commit it builds from, so checking out `e15f7880` loads `e15f7880`'s `deploy.json`. So:

- **The API release** used an approved commit that contains #595's configuration (the API's `requires` on Policy's `D-4-code`): `eefb67d0`, not `e15f7880`.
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

**Recovery during Stage A (before Stage B merges):** an ordinary `npm run rollback -- <svc> --env production --release <id>` to the target in §1, with no `--below-baseline`: no baseline then names `e15f7880`. Each target meets its service's existing floors, and Policy's (`55e1e219`) contains `D-4-code`, so the API's `requires` doesn't refuse it. The parser accepts `:2` either way, and Stage A writes no data, so rollback is clean. Recovery after Stage B is different: see §4.

**Decision D1, the API and #595.** The API release carries D-4's API code (#592, #602). #595 adds the API's `requires` on Policy's `D-4-code`. It was held so Policy could still roll back to `policy-rmxgfnjcj-6c6357` (pre-D-4) until the repair probe passed, since releasing the API before #595 would leave nothing to refuse that Policy rollback while the API runs D-4 code.

**Owner decision (2026-12-10), now carried out:** Policy and then auth were released first. The API waited for the repair probe to pass and #595 to merge (`eefb67d0`), and was then released from `eefb67d0` on the owner's separate approval. #606 and #607 stayed unmerged until all three releases were verified.

### Completion record (Stage A)

The owner accepted each release on 2026-12-11 as **operator verification by Claude (agent), not independent review**. Evidence is in the operator's local `.gc-deploy/evidence/` (not committed: `.gc-deploy/` is ignored); each directory has a README and `SHA256SUMS`.

| Service | Release (revision) | Source commit | Rollback target | Evidence |
|---|---|---|---|---|
| Policy | `policy-rmxj59qp5-bae77c` | `e15f7880` | `policy-rmxi3eo5l-ccde50` (`55e1e219`) | `.gc-deploy/evidence/policy-release-rmxj59qp5-bae77c/` |
| auth | `auth-rmxj5xszt-cad914` | `e15f7880` | `auth-rmxgggqb9-88508d` (`a76ccc15`) | `.gc-deploy/evidence/auth-release-rmxj5xszt-cad914/` |
| API | `api-rmxjehe6u-7b7527` | `eefb67d0` | `api-rmxgig224-a80e75` (`a76ccc15`) | `.gc-deploy/evidence/api-release-rmxjehe6u-7b7527/` |

- **Policy:** `verify/policy.js` passed; canary `canary-6skkj` passed 33 checks; `release-check` ok for all three.
- **auth:** `verify/auth.js` passed; `POST /internal/service-job-grants` answered 503 (not configured); the new API-key access token carries `src`; a signed-in MCP create and an API-key REST create reached ready; `release-check` ok for all three.
- **API:**
  - `verify/api.js` passed;
  - before promotion, with the verification account: the save-head routes answered 403 `save-heads-disabled`, `POST /command` with command version 2 answered 400 `command-version-unsupported`, and `/internal/commands/wake` answered 404;
  - after promotion: `release-check` ok for all three; canary `canary-j87gt` passed 33 checks; REST item `RWihsso0HcewCsT5AHJ7` reached ready; MCP item `LzgkK0VxHidnPfaBA5zc` reached ready. The MCP poll's first answer was "Item not found: 200", and a later poll found the item ready. Both are kept in the evidence. *Erratum (2026-12-12):* this was first recorded as the poll running before the item was recorded. In fact the check command's id extraction (`grep -o 'item [A-Za-z0-9]*'`) first matched `create_item 200`, the RPC's status, so the first poll asked for an item named `200`, and MCP answered correctly. The C4 auth check and the stage-1 wake release check repeated the same harness error. The harness now takes the id from a dedicated `item_id` line.
- **State after Stage A:** all three services serve the parser code; registry `installation-registry:2` stays pinned; `SAVE_HEADS`, `NONBLOCKING_COMMANDS`, `WAKE_*`, `SERVICE_JOB_GRANT_KEY` and auth's `POLICY_URL` are all unset, so the new features stay inactive.

## 4. Stage B: milestones, after Stage A is verified

Merge the first configuration PR (`deploy.json`: `W6-step3` at `e15f7880` as the last baseline of Policy, auth and the API, not a floor). Then run `release-check` for all three.

- **Why after Stage A:** the last baseline is the current milestone. Merging it after Stage A kept Stage A's rollback ordinary (§3).
- **Recovery after Stage B:** every Stage A rollback target (`55e1e219`, `a76ccc15`) is below `W6-step3`. Rolling Policy, auth or the API back to one is then refused unless it's run with `--below-baseline`, and that is accepted only with protected execution switched off. It still can't override the existing checks, which refuse with no override: a target below a floor, a target below a milestone another service `requires` (today the API's `D-4-code` on Policy; after #607, auth's `W6-step3` on Policy), forbidden env, flag or network problems. The usual recovery after Stage B is a forward release; a below-`W6-step3` rollback is a deliberate exception.
- **What it adds:** from then on, `release-check` names any reachable revision without the parser. That's the gate `:4` needs.
- **No release needed:** baselines are checked against the serving revisions' provenance.

## 5. Stage C: access (each item separately approved, in this order)

### C1–C3 completion (2026-12-11)

The owner approved C1, C2 and C3 in order and accepted them as **operator verification by Claude (agent), not independent review**. Each was re-read immediately before its change and verified before the next. Evidence: operator-local `.gc-deploy/evidence/stage-c1-c3-2026-12-11/` (README, `SHA256SUMS`).

**Applied:**

- **C1, key creation and secret access.** `service-job-grant-key:1` exists (64 base64url characters, never printed or written to disk). Its only binding is `roles/secretmanager.secretAccessor` for `auth-run@`. Effective access (`secretmanager.versions.access`, Policy Troubleshooter):
  - all 90 service accounts in `graffiticode` and `graffiticode-app` were checked; 89 are `CANNOT_ACCESS`, as is the `cloudservices` agent (project Editor);
  - `auth-run@`: the allow result is `ALLOW_ACCESS_STATE_GRANTED`; the overall result is `UNKNOWN_INFO`, because the deny check answers `DENY_ACCESS_STATE_UNKNOWN_INFO` for every principal;
  - the organization grants no secret-reading role, and there is no folder;
  - **existing operator exception:** the three human project Owners inherit access. "Auth-only" means `auth-run@` is the only application runtime reader.
- **C2, caller-list version `:8`.** `policy-callers:8` is `:7` plus `auth-run@` → `{ "role": "auth" }`. Parsed, `:8` minus that entry equals `:7` exactly, including the compiler `lang` fields. Policy's `parseCallers` with `{ auth: true }` accepts it (9 callers).
- **C3, the invoker grant.** `auth-run@` was added to the existing unconditioned `roles/run.invoker` binding on `policy`, with an etag-protected update. The read-back shows one member added and nothing removed.

After C3, `release-check` passed for Policy, auth and the API.

**Pending (C4, each separately approved):**

- Policy's pin of `policy-callers:8`: Policy still mounts `:7`;
- auth's `SERVICE_JOB_GRANT_KEY` mount and `POLICY_URL`: auth has neither, so it still answers 503 on the grant routes and never calls Policy;
- merging #607, then the configuration releases of Policy and then auth.

Until C4, none of what was applied is used.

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
  - whether MCP's OAuth credentials carry `src`. This is a compatibility fact, to be verified through the actual MCP OAuth flow before the worker is approved. Credentials without it are refused issuance.
- **Decided 2026-12-11:** installation-wide revocation is an operator's act, through the audited `scripts/service-job-revoke.js` ([design §4, "Revocation"](m1-w6-service-worker-design.md)). No production revocation is approved by that decision.
- `docs/capability-policy-iam-review.md` has the new key, caller and invoker rows (added with #607).
