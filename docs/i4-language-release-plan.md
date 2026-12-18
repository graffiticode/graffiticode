# I4 language releases: relay rule and capture readiness

Status (2026-12-15): **four services are deployed under I4; 15 deployments remain. L0175 goes first after #632’s reviewed merge, which supplies the exact source pin for all remaining waves.** The serving inventory and original plans below are historical comparisons, refreshed before each wave. L0176’s real-widget evidence and L0187’s live console preview remain open closeout gates. Each wave needs its own approval, including its scoped tester override set/clear and verified tester UID. No connection setup, grant, capture or attestation change is part of a wave. This is step L of [the I4 rollout plan](i4-rollout-plan.md).

The original pin for the 19 Rust language services was graffiticode `8c0383e6`, the merge of #623. It is retained here only for historical comparison. All 15 remaining services use #632’s exact reviewed merge commit and regenerated plans; L0175 must preserve `37075b0e`. The original commit carried the following.
- **#622:** every language's View at `@graffiticode/l0000-view` `^0.6.2`. That package was published 2026-12-12 and read back. It brings the exported relay rule (`dataSourceFor`). L0013's View loads through that rule.
- **#623:** l0176-view's type declarations. These are build output for npm, so the served bundle doesn't change.

Every serving revision in the original snapshot was `gc-dirty: false`. Four services then served a commit from a branch released before its merge: l0013r, l0003r, l0175r and l0181r. For each of those four I checked, file by file, that main held every change the serving commit had. The only further differences were #622's own lines. For l0013 `View.tsx`, the serving→original-pin diff is identical to #622's diff. These historical comparisons do not replace the fresh forward-release check for each wave.

## L0175 correction (2026-12-14, revised 2026-12-15)

A read of Cloud Run confirms `l0175r-rmxme38cy-1923e8` serves 100%, built from clean commit `37075b0e86c534379af7b43958da5eb270c45500`. It includes Target 13, section headings and dual-text support (#625), the L0175 0.4.0 package bump, and the punctuation/title fix. Releasing L0175 from `8c0383e6` would remove that work.

- **L0175 release source:** #632’s exact reviewed merge commit, recorded after its separately approved merge. L0175 is first after that merge. `d4043c43a6df3e8537f1152a0a6a31351816fd40` is the verified comparison source, containing `37075b0e` and preserving Target 13, dual-text, punctuation and title fixes. Recheck ancestry and the full serving-to-merge delta in the fresh preflight; do not substitute a moving main branch.
- **Delta from serving (`37075b0e` → `d4043c43`), over the snapshot's `include` (`languages/l0175`, `languages/l0000`, `configs/Dockerfile.l0175r.yaml`):** five files, all in `languages/l0000/packages/view` (#630: `package.json` 0.6.2 → 0.6.3, `src/index.ts`, `src/lib/capture.ts`, `src/view.tsx`, `src/view.test.tsx`; +195/−7). `languages/l0175`, `languages/l0000/crates`, the Dockerfile and `deploy.json` are unchanged. The Dockerfile copies only `languages/l0175` and `languages/l0000/{Cargo.toml,crates}`; L0175's View takes l0000-view from npm through its own lockfile (still 0.6.2), so **the built image's inputs are the same as serving's**. Those View sources are in the snapshot, though, so the source hash differs (below).
- **Serving baseline and rollback target:** `l0175r-rmxme38cy-1923e8` at 100% (re-read 2026-12-15, service generation 41), to be re-read again before any approval or staging. The old `l0175r-rmxhzigd7-955c2a` baseline and its plan hashes below are superseded.
- **Serving bundle (read 2026-12-15):** `/form` serves `index-TLY3s_KO.js` (sha256 `d543fd62f888…`), which already contains `/api/view/data` and `/api/view/compile` (View 0.6.2, released with `37075b0e`) and not 0.6.3's readiness code ("the form has nothing to render").
- **View dependency:** this source already declares `@graffiticode/l0000-view` `^0.6.2` and locks 0.6.2 in the View's own nested dependency. Its root's unused 0.1.5 copy is not the View's dependency. The version declaration alone does not establish that the live bundle passes I4's checks.
- **Offline plans (clean worktrees, `npm ci`, `--plan`, 2026-12-15):**
  - at comparison source `d4043c43` (not a release pin): sourceHash `64c76d8e282d95b7226fa80ae646452499de0a17603be3bc16ceea0bf9e31aa7`, 315 files, configHash `ffdda25c0763f50b3b24338815003830e9cf54be1ffeb2afd2b5bb194ef5e24b`;
  - at serving `37075b0e`, for comparison: sourceHash `c9791ceb637f…`, 315 files, the same configHash. The source hashes differ only by the five l0000 View files above.
- **A release at `d4043c43` alone would change nothing L0175 serves:** same Rust inputs, same View lock, same configuration. It would only re-stage the live build. **Owner decision (2026-12-15): skip that unchanged-input rebuild.** L0175 waits for the `^0.6.3` fold, which does change the bundle. No deployment at `d4043c43` is authorized.
- **Checks:** retain all existing L-a through L-e gates applicable to L0175 and the tester/override approvals. Include Target 13, dual-text and punctuation/title cases in the pure-program parity sample. Record the candidate revision that answered. Use the staged candidate from #632’s reviewed merge; the live revision does not replace those candidate gates.

This is a documentation correction. It approves no deployment, override, package publication, or attestation change. It does not change the console release pin `0e6e43d7`.

## What each service gets

The table records historical serving-to-`8c0383e6` comparisons, except L0175’s corrected `d4043c43` comparison. It is not the current serving inventory or an active release pin. Every remaining service needs a fresh serving-to-#632-merge diff and plan before release approval. The Dockerfiles were unchanged in these historical comparisons.

| Service | Serving revision (100%) | Serving commit | Own directory | Kernel crates | deploy.json |
|---|---|---|---|---|---|
| l0000r (pinnable) | `l0000r-rmx7yxzh0-239e60` | `340bfe7f` | 18 files, +1301/−55 | 10 files, +465/−12 | same |
| l0176r (pinnable) | `l0176r-rmxf4fgdr-09d7bc` | `c44a37e6` | 8 files, +477/−15 | 2 files, +79 | same |
| l0013r (pinnable) | `l0013r-rmxjh50nv-556e06` | `38674eb3` | 4 files, +83/−8 | 10 files, +365/−12 | `network.allow` + `l0187.graffiticode.org` |
| l0185r (pinnable) | `l0185r-rmxf6k30v-41f19e` | `9628c8c5` | 2 files, +5/−5 | 2 files, +79 | same |
| l0003r | `l0003r-rmxhudahg-cbdf33` | `ac7b7307` | 2, +5/−5 | 2, +79 | same |
| l0010r | `l0010r-rmxgx5icq-c457f6` | `9628c8c5` | 2, +5/−5 | 2, +79 | same |
| l0014r | `l0014r-rmxgwqze2-87e8d6` | `9628c8c5` | 2, +5/−5 | 2, +79 | same |
| l0174r | `l0174r-rmxgqhm5x-5daba7` | `9628c8c5` | 2, +5/−5 | 2, +79 | same |
| l0175r | `l0175r-rmxme38cy-1923e8` | `37075b0e` | 0 at `d4043c43` | 0 at `d4043c43` | same at `d4043c43` |
| l0177r | `l0177r-rmxgq3bjl-947cc7` | `9628c8c5` | 2, +5/−5 | 2, +79 | same |
| l0178r | `l0178r-rmxgr0szt-42c391` | `9628c8c5` | 2, +5/−5 | 2, +79 | same |
| l0179r | `l0179r-rmxgpgr1m-6fdd4e` | `9628c8c5` | 2, +5/−5 | 2, +79 | same |
| l0180r | `l0180r-rmxgcll54-1e37c8` | `9628c8c5` | 2, +5/−5 | 2, +79 | same |
| l0181r | `l0181r-rmxh0dpye-829c84` | `f45724cb` | 2, +5/−5 | 2, +79 | same |
| l0182r | `l0182r-rmxfeub2s-67f3c2` | `9628c8c5` | 2, +5/−5 | 2, +79 | same |
| l0183r | `l0183r-rmxgo9cxu-0a5189` | `9628c8c5` | 2, +5/−5 | 2, +79 | same |
| l0184 | `l0184-rmxf46btj-fcce8f` | `9628c8c5` | 2, +5/−5 | 2, +79 | same |
| l0186r | `l0186r-rmxgyjrki-54bbd8` | `9628c8c5` | 2, +5/−5 | 2, +79 | same |
| l0187 | `l0187-rmxgz7sgs-7ae806` | `9628c8c5` | 2, +5/−5 | 2, +79 | same |

Notes on the table:
- The rollback target for each service is its serving revision. Rollback targets are re-read before each wave.
- The 0% tagged revisions on the pinnable services are kept. The CLI keeps the tags of pinned revisions, and a pinnable release adds its own revision document under `languages/<lang>/revisions`.

The common lines:
- **"+5/−5"** is #622's View dependency bump: `packages/view/package.json` plus its lockfile. That changes the served `/form` bundle (View 0.6.0 → 0.6.2). L0175's corrected source already includes that bump.
- **Kernel "+79"** comes from #577, #578, #582 and #599. It has two parts:
  - entries added to the kernel's public failure table (`failures.json`). They only take effect when a server emits them, and none of these servers emits them yet;
  - an `operation` detail validator in `public_error.rs`.

  Compile behavior doesn't change.

The three larger diffs:
- **l0000r** has been behind since C7 (`340bfe7f`).
  - **View package (+836/−43):** this is View 0.6.0 → 0.6.2: v2 status (#559), the relay rule (#584, #586, #620), and generation reasons (#526).
  - **Kernel (+465/−12):** I3p's preview context (#572) is forwarded to Policy's `/v1/preview-session` only when a system session is permitted. L0000 has no protected functions, so this path isn't used. The kernel diff also includes the failure-table entries and tests.
- **l0176r:** its View's `sign.ts`, `parent-fed.tsx` and tests carry I4/I6's relay signing (#586, #588). The rest is the #622 bump and #623's build-only types. Two new signing paths, and they don't share one switch:
  - **The host relay** (`signRelayFor`): used only when the page's `?url=` is a host's `/api/view/data` for the same id. No frontend issues one while attestation is off.
  - **The parent bridge** (`parentSignerFor`): used whenever the page is `/form?source=parent` with a parent window at a well-formed `?origin=`. **This doesn't depend on the attestation flag.** The MCP widget frames L0176 this way today. With the candidate, the Form sends `preview-sign` to the widget; the serving widget (mcp `7c1db1b3`, which includes graffiticode-app#188) calls `sign_preview` and answers `preview-signed`. If no usable answer arrives within 15 seconds, the Form falls back to signing at the api's `/preview/sign`, as the serving Form does now.
- **l0013r:** #611 (View v2, already serving from its branch) and #622 (`dataSourceFor`). The kernel diff is W1/M1's failure table, `policy_client.rs`, `exec.rs` and `server/lib.rs`: I3p's preview context, as above. L0013 doesn't use system preview signing, so that path isn't reached. Its protected function is `snap`, which uploads a thumbnail through the Broker (`gcs.put-thumbnail`). The only config change is the egress allow-list entry #543 added for L0187 previews.

## Historical offline plans (`8c0383e6`; L0175 comparison at `d4043c43`)

The original plans were clean, after `npm ci`. Their rows and L0175’s `d4043c43` comparison are historical reference only. Regenerate source/config hashes for every remaining service at #632’s exact reviewed merge before approving its release.

| Service | sourceHash | files | configHash | requires |
|---|---|---|---|---|
| l0000r | `8974519e9104…` | 134 | `76a5626a265a…` | none (baseline W4) |
| l0176r | `928f5fb5317e…` | 250 | `9e31b4c338b6…` | policy C5d-hold, broker C5d-refusal |
| l0013r | `191ffffbe6a8…` | 232 | `5a0cec138974…` | policy C5d-hold, broker C5d-refusal |
| l0185r | `63ece66b4a7b…` | 254 | `986e72a4f4c5…` | api c3-legacy-strip |
| l0003r | `4bb27fe87f72…` | 217 | `a18683289776…` | none |
| l0010r | `2fb10429bd1f…` | 211 | `c7f8c030b965…` | none |
| l0014r | `b923793b986d…` | 217 | `c7cf1899ee9a…` | none |
| l0174r | `ff1d3218ef33…` | 218 | `514067a16389…` | none |
| l0175r | `64c76d8e282d…` at `d4043c43` (revision 2; superseded by #632's merge, regenerate there) | 315 | `ffdda25c0763…` | none |
| l0177r | `6932b73b3deb…` | 216 | `d9a5b4ca4c25…` | none |
| l0178r | `90f2e11e2468…` | 223 | `330118a5952b…` | none |
| l0179r | `0e34464428a5…` | 269 | `fb8bc1aadd60…` | none |
| l0180r | `1af37a9d71e4…` | 289 | `4ef52db65929…` | none |
| l0181r | `46096196ca50…` | 227 | `db9994623342…` | none |
| l0182r | `4b8bb2aa3c08…` | 280 | `bc76bade536e…` | none |
| l0183r | `ba4814be635d…` | 256 | `d7afc88f7fed…` | none |
| l0184 | `055864a12102…` | 207 | `c2e509ab0cd6…` | none |
| l0186r | `0ffd71b8f6d8…` | 237 | `38fc6d894cb9…` | none |
| l0187 | `3215df7ffa46…` | 292 | `a77fdaf67368…` | none |

Every remaining service’s receipt must show #632’s exact reviewed merge commit, `dirty: false`, and its regenerated, reviewed source/config hashes. The historical `8c0383e6` and `d4043c43` rows authorize no deployment. Stop on any pin, hash, scope or serving-baseline drift.

## Waves

1. **Already deployed:** l0000r, l0176r, l0013r and l0187. L0176’s real-widget evidence and L0187’s live console preview remain open closeout gates.
2. **L0175 first**, after #632’s reviewed merge and its own fresh preflight and staged-release approval. Preserve `37075b0e`.
3. **l0185r** next, with its pinnable-service checks.
4. **The remaining 13:** l0003r, l0010r, l0014r, l0174r, l0177r, l0178r, l0179r, l0180r, l0181r, l0182r, l0183r, l0184 and l0186r. Group into separately approved waves after fresh seven-day request counts and serving-to-pin comparisons.

Coordinate releases with the canary under the shared release/canary lock (see "Canary as part of release completion" below), including restoration of shared permissions. After promotion verify the actual public `/form` assets. Purge Cloudflare only where it fronts a host; verify direct Google Frontend responses at their actual origin.

## Wave status and View `^0.6.3` in the remaining waves (2026-12-15)

**Released so far under I4:** `l0000r-rmxnrnb92-e53379`, `l0176r-rmxnvvf3j-bffe67`, `l0013r-rmxnz2v64-f3bdee` (from `8c0383e6`), then the readiness releases `l0013r-rmxovul3i-e6ee8c` and `l0187-rmxoxmz5u-5388b0` (from `d4043c43`). The l0187 release is View 0.6.3 (a superset of 0.6.2's relay rule) plus the kernel lines above. Its candidate passed L-a (bundle markers), L-c direct (20/20), the View URL gate, L-b and L-c with the override, and L-d. **Owner decision (2026-12-15): L0187 counts as deployed under I4.** Its after-promotion live console preview of an L0187 item stays open. L0176's real-widget gate also stays open. **Remaining:** wave 2 (`l0185r`) and wave 3's 15 services less l0187, with L0175 going first after #632 merges: l0003r, l0010r, l0014r, l0174r, l0175r, l0177r, l0178r, l0179r, l0180r, l0181r, l0182r, l0183r, l0184, l0186r.

**What 0.6.3 adds:** only the capture-readiness signal (#630): the View reports `loading` → `ready` after its Form commits (or `failed`) to `window.__graffiticodeCapture`, which only the L0013 camera reads. A participating View is photographed when it says it is ready, and a capture fails rather than photographing an unready form. Users see nothing different. Every remaining language at `d4043c43` declares `^0.6.2` and locks 0.6.2 (L0175's View in its nested lock), so they stay on the camera's older pixel-only rule. That rule photographed C-1's placeholder.

**Adopted by the owner 2026-12-15** (the merge, each wave, overrides and any capture are still separately gated):
1. One reviewed dependency PR, **#632** (draft): in each remaining language, `packages/view/package.json` `^0.6.2` → `^0.6.3` and the lockfile resolving 0.6.3 (integrity `sha512-JYrmRNd7…6ow==`, the published, read-back artifact). Use caret ranges; the I4 view-lockfiles check rejects exact pins. No other change. The 15 remaining services' languages only: L0013's and L0176's own Views (already released under I4) and L0187 (already on 0.6.3) are not in it.
2. After it merges, its merge commit replaces `8c0383e6` (and `d4043c43` for L0175) as the proposed pin for every remaining wave. Each wave regenerates its plans at that pin and reviews the serving→pin diff before approval, as now. The old hashes in the plan table are then superseded for those services.
3. L-a for each wave fetches the candidate’s actual `/form` JavaScript, verifies its hash against the fresh local build from the pinned source and approved package, and requires "the form has nothing to render" (0.6.3’s readiness code) alongside the relay markers. `__graffiticodeCapture` alone does not distinguish 0.6.3: L0175's serving 0.6.2 bundle already contains that string (read 2026-12-15).
4. No production capture is part of any wave. Captures stay separately approved, as for C-1/C-2.

Why fold rather than release separately: every remaining service needs a staged I4 release anyway. One extra dependency line per language avoids a second release of each service later just for 0.6.3. The trade-off is that 0.6.3's View change then ships with each wave instead of after it. It is the code that passed #630's review and the L0187 candidate and capture checks (C-2 accepted), and its only runtime effect is the readiness signal.

**Wave order after #632 merges:** L0175 first, then wave 2 (`l0185r`) and the rest of wave 3 as listed in Waves, each from #632's merge commit with its own approval.

## Candidate checks (at each tag, before promotion)

These are the merged rollout plan's L-a to L-e (§7 L, §6). **All of them gate promotion**, including the ones that need an override. No language is promoted until they pass, so **no wave can start before the tester's verified UID is recorded and that wave's override writes are approved.** That doesn't change for any wave. Connection reads aren't an L check: they belong to F-web, which runs without an override, against the languages then serving (§6).

**Direct checks (no override):**
- **L-a. The bundle is the new View.** The tag's `/form` scripts contain `/api/view/data` and `/api/view/compile`; for L0013 they contain its `dataSourceFor` use, and for `l0176r` also `signRelayFor` and `parentSignerFor`. The original serving snapshot lacked them. L0175's newer serving bundle may already include them; check and record both bundles rather than assuming absence on serving. The matched strings and the asset hashes go in the evidence.
- **L-c (direct). Compile parity, pure programs only.**
  - `POST <tag>/compile` and `POST <serving>/compile`, each with the same `{code, data}` for up to 20 corpus programs per language, listed by id in the wave's evidence README. The two answers must be byte-identical, and `status` is 200.
  - Only programs that call no protected function: no L0013 `snap`, no L0176 call through a connection. A pure program writes nothing.
  - **L0176's direct compile is not a system preview.** A direct `POST <tag>/compile` of `init` with no connection comes back **unsigned**, because L0176 signs a no-connection compile only for a verified api identity (gateway-only). The check expects unsigned at both the tag and serving. The signed system preview goes through the api's `/preview/sign`, which reaches the serving l0176r, not the tag. So the candidate's signed preview is L-e's, through the override.
- **A valid candidate View URL, with the api's own generation parameters.** `dataSourceFor` and `dataGenerationsFor` accept `?url=` only when it is the api's `/data` for **the same id** as the page's `?id=`; anything else is ignored. The parameters aren't written by hand.
  - **The source:** `GET https://api.graffiticode.org/form?lang=NNNN&id=<T>` (no redirect followed) for a public task `<T>` in that language. Its `Location` carries the inner data URL with exactly the parameters the api sets: `generations` for every interpreted language (L0013: `generations=@L0013=c5d-1`), and `generation` only for L0158 items under an active L0158 generation (`packages/api/src/routes/form.js`).
  - **The check:** that `url=` value, unchanged, with the candidate's host in place of the api's form host: `<tag>/form?<the redirect's query>`. The browser log must show the View's single `GET https://api.graffiticode.org/data?id=<T>&…` carrying each generation parameter the redirect had, `generation` and `generations` both when both are present.
  - **The negative case:** the same URL with only the inner `id` changed. The View must ignore `url=`, so the generation parameters are **not** forwarded. That proves the rule is exercised and not just bypassed.
- **L-d.** The CLI's checks: build tests, `requires`, baselines, smoke (`/`, `/lexicon.json`).

**Through the api, with an override for the tester** (`lang-overrides.js set --uid <tester> --lang NNNN --url <tag>`; each `set`/`clear` approved with its wave):
- **L-b. Data.** Signed in as the tester in the serving console (attestation off), a preview of a public item in that language loads from the api's `/data`, with `generations` when the api's `/form` sets it. Compared with the serving revision on the same item.
- **L-c (override). Recompile.** An edit in the preview recompiles through the api. L0013 makes exactly one fetch and no `POST`.
- **L-e. L0176 signing by the candidate** (l0176r only). The api's `/preview/sign` compiles with `uid: null` (`routes/preview.js`), so it never applies the tester's override and always reaches the serving l0176r. It can't show the candidate signed. L-e uses an authenticated path that goes through the override:
  - signed in as the tester, a `POST /compile { id: <a corpus L0176 task>, data }` through the api (or a `GET /data` of a task not yet compiled under this candidate), whose answer is a fresh compile rather than a cached one;
  - **the candidate signed:** the answer carries a signed request, Policy logs `preview-session` allowed, and the candidate revision's own request log has that compile. **The revision that answered is recorded by name.** An answer with no request in the candidate's log is a failure (it came from the cache or the serving revision), not a pass;
  - no new refusals.

**l0176r: the parent-fed path, with attestation off.** `source=parent` turns on the new signing bridge whatever the flag is, so it's checked directly against the candidate's Form. This runs in the mcp-server jsdom harness (`packages/mcp-server/tests/widget-frame-sign.test.ts`), with the **serving** widget renderer as the parent. The frame is `<tag>/form?source=parent&origin=<harness origin>`, and the widget's `sign_preview` is the serving mcp's real tool, called with `VERIFY_KEY` (piped).
  - **The bridge:** the Form sends one `preview-sign { nonce, activity }` to the parent at exactly `?origin=` and accepts only the matching `preview-signed`. It renders the signed request and makes no `/preview/sign` request of its own.
  - **The fallback:** a parent that doesn't answer. After 15 seconds the Form signs at the api's `/preview/sign`, and the answer is compared with the serving Form's direct sign for the same activity (the same request with leniency on). A malformed answer, or one from another origin or nonce, is ignored and also falls back.
  - **A real host:** after promotion, one L0176 `render_item` in an MCP host, recorded with whether its signing went through the bridge.

**l0013r: the capture check, separately approved.** A direct `snap` compile can upload a thumbnail, so it isn't part of compile parity or any read-only check. It needs its own approval, stating:
  - one disposable L0013 item created for the check, with its id, and **the captured item** its `snap` names, by id;
  - one direct `snap` compile at the tag, bounded to one capture. A direct compile goes through the server's own camera (`camera.snap`, the `l0013-capture` crate), **not the Broker**: no `gcs.put-thumbnail` operation, no Policy command;
  - **the exact object it writes:** `gs://<THUMBNAIL_BUCKET>/thumbnails/<sanitized captured-item id>.png`. The bucket is the candidate revision's `THUMBNAIL_BUCKET`, read from the revision. The name follows `object_path` (`capture/src/lib.rs`). Both are stated in the approval. A capture of an item that already has a thumbnail would overwrite it, so the captured item is a disposable one too;
  - what's recorded: the PNG's hash, compared with the serving revision's capture of the same item if that is also approved;
  - cleanup: the object stays or is removed as that approval says.

  - the egress change (the `l0187.graffiticode.org` allow entry) is reached only by a capture of an L0187 form. If it is to be checked before promotion, the same approval names a second bounded capture of an L0187 item; otherwise it is recorded as unverified at the candidate.

**After each promotion:**
- clear the override, and record the `clear` output;
- `release-check <service>`;
- one api compile of a pure public program in that language;
- no ERROR lines in 10 minutes;
- one live console preview of that language's item;
- ~~the release-triggered canary passes and restoration of its temporary permission changes is verified~~: suspended. The owner stopped all canaries on 2026-12-18 (see "Canaries stopped" below), so no closing check depends on a canary.

## Canaries stopped (owner, 2026-12-18)

The owner stopped all canaries on 2026-12-18: scheduled, manual and release-triggered. **We are in dev mode:** canaries don't
matter until production reaches a usable status quo, and they don't gate releases or closeouts until the owner says it has.
- The scheduler `canary` is paused.
- `releaseCompletion` is removed from deploy.json's production environment. Releases and rollbacks no longer take the shared release/canary lock, and nothing starts a child canary; promotion is again the end of a release.
- The coordination code, the `coordination` database, the job and the canary-run@ binding stay as they are, inactive. Restoring canaries means adding `releaseCompletion` back in a reviewed PR and resuming the scheduler, each with owner approval.
- What was done before the stop: activation steps 1-5, the free-record lock repair (#640), 6a (canary-tvrq9 passed) and 6b (L0187 rmxsbrhvb-576a2a, child canary-xvh7h passed). The scheduler was resumed at 03:11Z and paused again at 03:30Z, before its first scheduled run.
- The closeouts recorded as deferred on the canary are not passed or waived by this; deciding them is the owner's.

## Canary as part of release completion (owner, 2026-12-17; suspended 2026-12-18)

This replaces "the next scheduled canary passes" as the closing check after each promotion.

**Release completion**, for each service, in order:
1. Promote and finish the service-specific checks: bundle, compile and browser, unchanged.
2. Trigger the canary and wait for its result.
3. Verify that its temporary permission changes were restored.
4. Attach the canary's execution ID and result to the release receipt.
5. Allow the next release only after those checks pass.

**A shared lock across releases and canary executions,** including scheduled and manual runs:
- the canary temporarily narrows permissions on its sandbox connection and performs sandbox writes, so a release and a canary run must not overlap;
- today's local, per-service deploy locks don't prevent overlapping executions across machines.

**Scheduled runs are kept,** occasionally, to detect problems between releases, and they take the same lock.

**Status:**
- The rule is amended, but the lock and the release-triggered canary step are not yet built.
- **Canaries remain paused** until that change and its execution are approved.
- Closeouts already recorded as deferred and unpassed stay so. This section neither waives nor passes them.

### Implementation (draft, 2026-12-17; revised after owner review)

What exists today: the scheduled canary is the Cloud Run job `canary` (`scripts/canary.js`, `scripts/lib/canary.js`),
run by Cloud Scheduler every 6 h as `canary-run@`. Its "temporary permission changes" are not IAM changes: it narrows its
own sandbox connection's owner permissions in Policy (`PUT /v1/connections/:id/owner-permissions`) twice per run, for the
"denied final stage" check and the revocation probe, and restores them in `finally` blocks. Before this change,
restoration was recorded only as two PASS/FAIL stdout lines, nothing tied a run to its Cloud Run execution, and the deploy
CLI's locks were local files, one per service.

**Coordination records** (`packages/deploy/src/release-lock.js`). A separate Firestore database, `coordination`, so the
canary's write access is granted for that database alone and never for `revisions` (compiler-admission records).
- `locks/release-canary`: at most one holder, a release or a canary run. Every change is a conditional write.
- Ownership is a fresh random token from each acquisition. Release, block, child reservation and run records all require
  it, so an old process can never act on a newer lease with the same holder name.
- Expiry is not completion. A lease past its expiry is stale: it still refuses everyone, and says it needs recovery.
  Nothing takes it over; an operator clears it, with a reason, once it is stale or blocked.
- A release reserves exactly one child canary (`reserveChild`), and exactly one execution adopts it (`adoptChild`).
- `canary-runs/<execution>`: the owner-permission baseline, written before anything narrows, and marked on the lock as its
  open run. Only verified restoration (by the run, or by recovery) closes it, and an open run prevents releasing or
  clearing the lock.
- A failed completion blocks the lock: it refuses everything until cleared with a reason.
- Contention is reported only when a re-read shows another owner; any other Firestore failure is an error.
- Second review (2026-12-17):
  - A run record names its connection and a digest of the acquisition it ran under. Closing or recovering it for
    another connection is refused.
  - Closing is idempotent, so an interrupted close is finished by closing again, without rewriting its evidence.
  - Before each narrowing the canary confirms that its acquisition still holds the lock, unblocked, and that its run is
    the lock's open run (and, for a child, the running child). Otherwise it doesn't narrow.
  - A clear requires every execution that may still run under the lock (a canary's own, or an adopted, unfinished
    child) to be confirmed stopped. An audit record `lock-clears/<id>`, without the token, is written before the
    lease is freed and updated with the outcome.
- No deletes (6a failure, 2026-12-18). The project's IAM deny policy `firestore-no-deletes`
  (`configs/iam/firestore-no-deletes.json`) refuses document deletes to every principal except the four runtime
  services, so canary execution `canary-qkb5v` passed every check, then could not release the lock. The lock is now never
  deleted:
  - An unlocked lock is a free record, `{ state: "free", freedAt, previous: { holder, kind, acquisition, epoch, how } }`.
    `previous` keeps the acquisition digest, never the token.
  - Release and clear replace the lease with a free record, at the version they read.
  - A missing document (first use) is taken with a create. A free record is taken by replacing it at exactly the version
    read, so of two contenders one write applies and the other sees contention. A new lease is a fresh record: no
    child, open run, freeze or epoch from an earlier lease carries over.
  - `readLock` is the logical state (free is null); `readLockDocument` is the raw document and version. Any record that
    is neither free nor a well-formed held or blocked lease fails closed.
  - `lock clear --acquisition <digest>` (shown by `lock status`) pins a clear to one exact lease, so a newer lease under
    the same holder name is refused.

**Canary** (`scripts/lib/canary-coordination.js`; `scripts/canary.js --coordinated`):
- Scheduled or manual: takes the lock as `canary:<execution>`. If it is held, the run is **SKIPPED**: no checks, exit 0,
  `canary SKIPPED (lock held by ...)`. Monitoring counts SKIPPED under its own result: it is not a pass, does not reset the
  13-hour no-pass alert, and does not fire the failure alert. A coordination failure is `canary FAILED (coordination: ...)`,
  exit 1, never SKIPPED.
- A release's child (`CANARY_RELEASE_HOLDER`, `CANARY_CHILD_RESERVATION`): adopts the reservation and runs under the
  release's lease, recording its outcome on it.
- `runCanary` reads the baseline and persists it (`onBaseline`) before the first narrowing; if that fails, neither
  narrowing check runs and the run fails. At the end it reads the permissions again: "owner permissions at end equal
  start".
- It prints one `canary-result {...}` line: execution, run id, mode, parent and reservation, verdict, every check, whether
  it narrowed, whether restoration was verified, and hashes of the start and end permissions.
- A run that cannot verify restoration leaves its run open. A scheduled run also blocks the lock.
  `scripts/canary.js --recover <execution>` waits for that execution to have stopped and refuses any other connection. It
  then restores the persisted baseline, reads it back, and closes the run (or finishes an interrupted close); the lock
  is then cleared with a reason.

**Deploy CLI** (`packages/deploy/src/completion.js`), active only with deploy.json `releaseCompletion { project, region,
job }`:
- A release must be staged (`--stage`), then promoted. `promote` takes the lock before traffic changes and keeps the token
  on the receipt (`releaseLock`).
- `rollback` runs under the release's own lock in any state, so a failed completion never prevents rolling back:
  - it revokes an unadopted child reservation;
  - it waits for an adopted child to stop;
  - it leaves an open run for recovery.

  It first freezes the lease in one conditional write, retried from a fresh read if anything else changed the lock.
  From then on no child can be reserved, adopted, opened or narrowed, and an unadopted reservation is revoked in that
  same write. Only the executions the frozen record names are then checked; the freeze is lifted after the traffic
  change succeeds (third review, 2026-12-17).

  Fourth review (2026-12-17):
  - A rollback that has to take a fresh lock creates it already frozen, in the same conditional create.
  - Every lease has an epoch. Each freeze advances it, and a child reservation and the receipt's passed canary record the
    epoch they were made under. A frozen lease is never released. An unlock must name the current epoch, so completion
    evidence from before a rollback never unlocks, during or after the freeze. Lifting the freeze retires the earlier
    epoch's child.
  - If the traffic change succeeded but lifting the freeze failed, `rollback` again on the rolled-back receipt changes no
    traffic: it lifts the freeze only once the live traffic equals the receipt's restored traffic.

  Fifth review (2026-12-17):
  - Each freeze records its epoch and its durable intent (the release, and the traffic it restores) in the lock, before
    any traffic changes; the receipt records the rollback's epoch. Lifting a freeze names that exact epoch, so an
    older rollback's receipt never lifts a newer freeze or retires the child it waits on.
  - A completion fences every write to the lease epoch it started under: reservation, receipt saves, block and unlock.
    One superseded by a rollback stops without blocking the later epoch's lease or changing the receipt.
  - A rollback whose receipt save failed after the traffic change is recovered by running `rollback` again. It checks
    the live traffic against the lock's intent, at the receipt's rollback epoch, then records the receipt rolled back
    and lifts the freeze. If the traffic has not changed yet, the rollback runs normally.

  Sixth review (2026-12-17):
  - A receipt from before coordination has no `releaseLock`. It passes the resume step, and rolls back under a fresh,
    frozen lock.
  - Resume checks the traffic before the rollback epoch. If the freeze succeeded but the receipt save before the
    traffic change failed, retrying takes the normal path: it reuses the same freeze and saves its epoch.

  Otherwise it takes the lock; someone else's lock refuses it. It moves the receipt's earlier canary evidence to
  `canaryHistory`. A rolled-back release whose lock was cleared takes a fresh lock in `complete`.
- `complete <service> --release <id>`:
  - reserves the child and executes the job (`--async`) with the child variables;
  - waits for the execution and reads its single `canary-result` line from Cloud Logging;
  - requires the execution to succeed, the verdict passed, and every check passed, including each named required check:
    baseline, both narrowings, both restores, and end equals start;
  - requires the run record to name the result's connection, carry the release's acquisition digest, and record both
    restores and end equals start as passed;
  - requires the start and end hashes to be equal, and equal to the hash of the baseline persisted in `canary-runs`;
  - requires the lock to record this execution as its passed child, with no open run;
  - then writes `canary { execution, runId, result, checks, permissionsStart, permissionsEnd, restoration }` to the receipt
    and releases the lock.

  Any failure records the problems on the receipt and blocks the lock. A second child for the same lease is never
  started. If "passed" is saved but the unlock fails, running `complete` again finishes the unlock: the lock must still
  be this acquisition's and record that execution as its passed child with no open run. A lock already free (or held
  by another lease, which is left alone) is recorded as found done; no second canary runs.
- `lock status` (never prints the token; prints the acquisition digest) and
  `lock clear --holder <h> [--acquisition <digest>] --reason <text>`. Clears are appended to
  `.gc-deploy/lock-clears.jsonl`.

Activation, each a separate owner approval after review (commands: docs/protected-execution.md, "Scheduled canary",
"Release completion"):
1. Create the `coordination` Firestore database.
2. Grant `canary-run@` read/write on that database only (IAM condition on the database). Operators already have access.
3. Rebuild the canary image; redeploy the job with `--coordinated` added to its arguments.
4. Apply the monitoring change (the SKIPPED result).
5. Add `releaseCompletion` to deploy.json's production environment.
6. Resume the scheduler, after a release-triggered run and a scheduled run have both been seen to use the lock.

Step 6a (2026-12-18) failed at the lock release (deny policy, above); its restoration was verified. Before controlled
testing resumes, every participating operator uses the corrected CLI, and the canary job runs the corrected image. The
scheduler stays paused.

## Not in this plan

- Override writes, the tester account, connection setup, grants.
- Frontend flips (`GC_API_ATTESTATION`).
- The l0176r floor and pin retirement.
- Any IAM, registry or leniency change.
