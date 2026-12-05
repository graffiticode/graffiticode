# C5d activation (Step 34): closeout

**Status: complete, accepted by the owner on 2026-12-05.** Snapshots run as commands in production.
- l0013r can no longer upload directly; every upload-capable revision is retired.
- The old bucket is frozen, and catch-up found nothing to copy.
- The console reads `graffiticode-thumbnails`.
- A follow-up fixed L0187 captures, which had been blocked by the renderer's egress, and verified them in production.

Plan: [`docs/c5d-snapshot-commands-plan.md`](../../../c5d-snapshot-commands-plan.md), slice 4. Runbook: [`docs/capability-policy-iam-review.md`](../../../capability-policy-iam-review.md), Steps 33 and 34.

**Attribution.** Unless a file says otherwise, everything here is **operator verification**, not independent review:
- Claude ran steps 1, 3 to 5, and the L0187 rollout, and ran revision `rmwjzlgz6`'s retirement in step 2.
- Codex ran the other three step 2 retirements, under the owner's named decisions. The `*-codex.json` files are Codex's own execution records.
- For step 1's API promotion, Codex reviewed local records and made no independent live probes.
- For step 5's console promotion, Codex reviewed the source and local records and made four independent anonymous public GET checks. It performed no browser grid check or new capture. Each `promote/` file records its own scope.

The legacy command `c:f54ea9f1…` **stays held** throughout (pending/admitted, generation 11, act 1, no lift). Activation never lifts it.

## Step 33: rollback floor
#443 merged as `e9f44bff`: api baseline `C5d-v9` at `3b6b4a50`, `floor: true`.

## Step 1: the api runs snapshot commands (2026-12-04)

- **Release:** #445 merged as `1bc35fc3` (pinned `b1c959b2`). It adds the step-1 env (`COMMANDS_L0013=on`, `COMMAND_SCOPES=on`, `INTERPRETER_L0013=on`, `COMPILE_GENERATION_L0013=c5d-1`). `api`, `l0013r` and `l0176r` each require `policy@C5d-hold` and `broker@C5d-refusal`.
- **Staged:** `api-rmx98ugtb-50c118`, image `sha256:9bb38dc2…`.
  - The canary job `canary-4zdnp` passed 36/36 on the tag.
  - The snap check passed 5/5. It ran on a bounded retry with a temporary 30-minute token-creator grant on `api-run`, which was removed (verified) and minting then refused. It reused the original command, with no new capture.
- **Promoted** with [`promote/api-step1-rmx98ugtb-50c118.json`](promote/api-step1-rmx98ugtb-50c118.json).
- **After promotion:**
  - `canary-slzfr` 36/36;
  - one canary capture through `POST /command` (5/5). Its result was read from Policy's database (accepted by the owner);
  - one canary capture through the legacy `POST /compile` bridge, plus a replay (6/6, [`captures.json`](captures.json)). That closed the bridge coverage gap.
- **Later release:** a separate release by another session (`api-rmx9ex84l-4791eb`, `61026183`, #541 and #540) replaced the step-1 revision with the step-1 env intact. That made step 1's original rollback target unusable; the owner set a forward `INTERPRETER_L0013=off` release as step 1's rollback path.

## Step 2: no direct uploads (2026-12-04)

- **Release:** #444 rebased (`43d2fc55`) and merged as `1fe46cd7`. l0013r was released as `l0013r-rmx9dz7zh-6be9bb`.
- **Checks before retirement:**
  - no `THUMBNAIL_BUCKET`;
  - `/egress` reports `language.thumbnailBucket: null`;
  - a direct snap is refused before rendering ("THUMBNAIL_BUCKET is not set", no render line);
  - a fresh bridge capture plus replay passed 6/6 and pins `rmx9dz7zh` ([`captures.json`](captures.json)).
- **Retirements**, oldest first, through the fenced retirement CLI. The original receipts for the four older releases weren't on the operator's machine, so minimal receipts (service and revision only) were reconstructed from Policy's approved-revision records and the live tags. They are kept until this closeout lands.

| # | Revision | Retired | Tag removed | By | Recovery report | Proof wait |
|---|---|---|---|---|---|---|
| 1 | `l0013r-rmwjzlgz6-2882e6` | 19:56:50Z | 20:11:53Z | Claude | empty | 15 min, met |
| 2 | `l0013r-rmwl2casf-31e8b9` | 20:28:52Z | 20:45:20Z | Codex | **waived:** plan `f8c85a8676ada07e20bbb2ef24979b829bb474640cd65c76838f5f3ee2ee1527` | met |
| 3 | `l0013r-rmwmhjmoi-17a112` | 20:53:03Z | 20:59:21Z | Codex | **waived:** plan `f50251eff18ee4cb2797ed864c4cc779d88866370b75eeb7c8c66a4e65e3f779` | **not met: owner-directed early tag removal** |
| 4 | `l0013r-rmx7z424s-cb82a1` | 21:01:49Z | 21:13:02.8Z | Codex | empty, no waiver | **not met: owner-directed early tag removal, 229 s early** |

- **Named waivers** (owner decision; [`retirement-decisions-2026-12-04.json`](retirement-decisions-2026-12-04.json)): `--confirm-unrecoverable` for exactly those two plans and no others.
  - Each is the 13th anonymous capture of a C5a gate run, on the public C5a fixture `wbyfys3akpc4yEGFrnuu`, deliberately finished `failed` after its rate-limited reserve.
  - Neither has uncertain or unfinished writes, reservations, a result or a publication. They were flagged only for a missing artifact.
  - Reason recorded: C5a gate test commands, failed, no repair needed.
- **Early tag removals** (owner-directed): revisions 3 and 4 lost their tags before the 15-minute proof wait. See [`c5d-revision-retirements-2026-12-04-codex.json`](c5d-revision-retirements-2026-12-04-codex.json) and [`c5d-fourth-revision-retirement-2026-12-04-codex.json`](c5d-fourth-revision-retirement-2026-12-04-codex.json). The drain observation below covers revision 4's skipped wait: it ended at 21:28Z, past the wait's end at 21:16:49Z, and saw no request.
- **Read-back:**
  - every former tag answers 404;
  - `release-check l0013r` passes (only `rmx9dz7zh` reachable, no forbidden env);
  - `canary-k4d9n` 36/36.

## Step 3: drain (read-only)

From the last tag removal at 21:13:02Z:
- The 300 s wait ended at 21:18:07Z.
- No retired revision received a request after that moment. Their only requests after the l0013r release were the operator's own `GET /` probes at 20:54Z, which started instances. No render lines.
- Old-bucket `thumbnails/` listings at 21:18:08Z and 21:28:10Z were identical: 33 objects, the same as a 20:33Z reference listing. The newest generation is from mid-November.

## Step 4: catch-up

- [`catchup-2026-12-04T21-34-19-131Z.json`](catchup-2026-12-04T21-34-19-131Z.json) selected 0: no source changed since C5b's final plan, so nothing was copied and no Broker capture was touched.
- [`catchup-verify-2026-12-04T21-34-22-588Z.json`](catchup-verify-2026-12-04T21-34-22-588Z.json): ok.

## Step 5: console reads the new bucket

- **Release:** graffiticode-app#172 merged as `b0f2c64` (pinned `d3551e07`).
- **Staged and promoted:** `console-rmx9i5sbp-2cc2b5` (`sha256:a2461db1…`), promoted at 21:53:47Z with [`promote/console-step5-rmx9i5sbp-2cc2b5.json`](promote/console-step5-rmx9i5sbp-2cc2b5.json).
  - The release diff against the serving console was #172 only.
  - The installation profile `installation-graffiticode@352309a4` sets no `hosts.thumbnails`.
- **Read-back:**
  - `/api/config` reports `thumbnails: https://storage.googleapis.com/graffiticode-thumbnails`;
  - the console's Generate thumbnail flow, replayed as the canary (the owner's option 2, since the browser wasn't signed in as the canary), passed 5/5. The thumbnail grid's tile URL loads from the new bucket ([`captures.json`](captures.json));
  - the replay created one canary L0013 snap item (`Jc3PbFb3BapRMkYxryLm`, mark 1, outside the gallery).

## Follow-up: L0187 captures (2026-12-04 to 05)

**Symptom:** a console Generate thumbnail of L0187 items failed at start, at 22:00Z on 2026-12-04, for commands `c:16cd9900…`, `c:f3df9f0f…` and `c:60fb5f65…`, with `stage-failed` and category `malformed`.

**Diagnosis, corrected:**
- The api's `/form` sends the renderer to a language's `PUBLIC_URL`, falling back to its `BASE_URL`. L0187 had no `PUBLIC_URL`, so the redirect named `l0187-sja7fatcta-uc.a.run.app`.
- First reading: the egress proxy refused that host. That was wrong in mechanism. The proxy logged nothing for the window.
- l0013r's Chrome PAC (`languages/l0013/crates/capture/src/egress.rs`) sends only `*.graffiticode.org` to the proxy, and everything else to a closed local port. So the run.app host failed inside the container and never reached the proxy.
- The fix still needed both halves: L0187's canonical host `l0187.graffiticode.org`, which the PAC sends to the proxy, and that host on the proxy's l0013 allowlist with a certificate.
- The intermittent `Uncaught signal: 13` (SIGPIPE) lines from l0013r are unrelated; they appear on successful captures too.

**Changes:**
- #543 (merged as `394083af`, pinned `0666a56f`): `PUBLIC_URL_L0187=https://l0187.graffiticode.org`, plus `l0187.graffiticode.org` in l0013r's `network.allow`. `scripts/test/form-egress.test.js` requires every routed language's form host, as the api resolves it, to be on l0013r's allowlist.
- #544 (merged as `d52d890d`, pinned `0429c0e6`): credential redaction in access, redirect and error logs (`@graffiticode/common/redact`).

**Rollout (owner-approved Phase 0 and A–D, from `394083af`):**
- **A. Certificate and grant.**
  - The certificate for `l0187.graffiticode.org` was issued from the offline egress CA, expires 2028-01-06, and verifies against `ca.crt`. The local key was deleted after upload.
  - Secret `egress-proxy-cert-l0187-graffiticode-org`, version 1, enabled.
  - The one secret-level binding: `egress-proxy@graffiticode.iam.gserviceaccount.com` as `roles/secretmanager.secretAccessor`. Read back, it is identical to the existing host secrets' policy. No other IAM change.
- **B. Proxy.**
  - The new config was validated on the pinned Envoy image (`configuration 'envoy.json' OK`, no deprecations).
  - Template `egress-proxy-235d5d625526`: config digest `b86f2bdf7e3c3cf445f0724e975246bf44316cb1f55a6b0ff996b2820492a3a4`, user-data digest `235d5d625526`. The previous template, `egress-proxy-ce42b3628a5a` (`8b637609…`), is kept for rollback.
  - The rolling update ran at 01:05:57Z. The new VMs were HEALTHY at 01:07:56–57Z, before the old VMs' delete calls at 01:08:03–05Z. The one UNHEALTHY was an old VM after its delete.
  - `verify-rollout.js`: both VMs report the new digest with `match: true`.
  - Cloud NAT `DROPPED`: 0.
  - `canary-k8npk` 36/36 (13 minutes, longer than the usual ~5). A fresh L0179 bridge capture passed 6/6.
- **C. api.**
  - `api-rmx9qc4gs-0ff85c` (`sha256:af28c9b0…`). Against the serving `61026183` it carries only #544 and #543.
  - On the tag: an L0187 `/form` answers 302 to `l0187.graffiticode.org/form`; a 4xx access-log line reads `access_token=[redacted]`, and the synthetic value is absent.
  - Promoted at 01:37:15Z with [`promote/api-l0187-rmx9qc4gs-0ff85c.json`](promote/api-l0187-rmx9qc4gs-0ff85c.json).
  - `release-check` ok on the C5d-v9 floor; `canary-9294c` 36/36.
- **D. L0187 capture.**
  - One canary fixture was created through the console's createItem: `rEBxVJ7Zl7LMJtEFLbjc`, `canary-l0187-snap-fixture`.
  - The key `canary:83fe125b:snap` was recorded first. Command `c:c31bd442…` completed and pins `l0013r-rmx9dz7zh-6be9bb`.
  - Sequence 1 reserved and published, and the object names the command. The replay returned the same command, with no second capture. The tile loads (200 PNG).
  - l0013r logged `render item=rEBxVJ7Zl7LMJtEFLbjc`.
  - Correlated proxy entries for class `compilers-l0013`: `egress allow` and `terminate allow` for `l0187.graffiticode.org` (`listed`).
- **Unlisted hosts:** **configuration-verified, not live-probed.**
  - No l0013-class refusal occurred after the rollout. The AT-11 probe jobs no longer exist, and no new one was created.
  - In the deployed config (the one `verify-rollout` matched), `egress-compilers-l0013`'s catch-all `unlisted` route refuses, and every terminating chain's `fronted` route refuses on host mismatch.

**Rollback paths (not used):**
- api: `npm run rollback -- api --release rmx9qc4gs-0ff85c`, back to `api-rmx9ex84l-4791eb`. This would also revert #544.
- proxy: a rolling update back to `egress-proxy-ce42b3628a5a`.

## Open follow-ups (separate from this closeout)

- **Auth redaction:** #544's auth changes ship with auth's next approved release.
- **Cloud Run request logs:** they still record tokens sent in URLs (`/data?access_token=`, `/form?access_token=`, and the redirected language `/form`). Fixing that means moving the token out of URLs (the View contract) or adding a log exclusion. Both are separate decisions.
- **The legacy command** `c:f54ea9f1…` stays held.

## Files

| File | What it is |
|---|---|
| `retirement-decisions-2026-12-04.json` | The owner's named waivers and early tag-removal decisions (Codex's record) |
| `c5d-revision-retirements-2026-12-04-codex.json`, `c5d-fourth-revision-retirement-2026-12-04-codex.json` | Codex's execution records for revisions 2 to 4 |
| `catchup-*.json` | Step 4 manifests |
| `captures.json` | Capture and replay results (step 1 bridge, step 2, step 5 console replay, the L0187 rollout's L0179 and L0187 captures). Results only, with no credentials |
| `promote/*.json` | The deploy CLI's promotion evidence for step 1, step 5 and the L0187 api release |
