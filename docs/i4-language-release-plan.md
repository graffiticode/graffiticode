# I4 language releases: View 0.6.2 and the relay rule, from `8c0383e6`

Status (2026-12-12): **plan only.** Each wave needs its own approval. No override write, connection setup or grant is part of any release. Attestation stays off. This is step L of [the I4 rollout plan](i4-rollout-plan.md).

All 19 Rust language services release from graffiticode `8c0383e6`, the merge of #623. That commit carries the following.
- **#622:** every language's View at `@graffiticode/l0000-view` `^0.6.2`. That package was published 2026-12-12 and read back. It brings the exported relay rule (`dataSourceFor`). L0013's View loads through that rule.
- **#623:** l0176-view's type declarations. These are build output for npm, so the served bundle doesn't change.

Every serving revision below is `gc-dirty: false`, and every release is forward. Four services serve a commit from a branch released before its merge: l0013r, l0003r, l0175r and l0181r. For each of those four I checked, file by file, that main holds every change the serving commit had. The only further differences are #622's own lines. For l0013 `View.tsx`, the serving→main diff is identical to #622's diff.

## What each service gets

Diffs run from the serving commit to `8c0383e6`, over the language's own directory plus the kernel (`languages/l0000/crates`). The Dockerfile is unchanged for all 19.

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
| l0175r | `l0175r-rmxhzigd7-955c2a` | `de085eb7` | 2, +5/−5 | 2, +79 | same |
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
- **"+5/−5"** is #622's View dependency bump: `packages/view/package.json` plus its lockfile. That changes the served `/form` bundle (View 0.6.0 → 0.6.2).
- **Kernel "+79"** comes from #577, #578, #582 and #599. It has two parts:
  - entries added to the kernel's public failure table (`failures.json`). They only take effect when a server emits them, and none of these servers emits them yet;
  - an `operation` detail validator in `public_error.rs`.

  Compile behavior doesn't change.

The three larger diffs:
- **l0000r** has been behind since C7 (`340bfe7f`).
  - **View package (+836/−43):** this is View 0.6.0 → 0.6.2: v2 status (#559), the relay rule (#584, #586, #620), and generation reasons (#526).
  - **Kernel (+465/−12):** I3p's preview context (#572) is forwarded to Policy's `/v1/preview-session` only when a system session is permitted. L0000 has no protected functions, so this path isn't used. The kernel diff also includes the failure-table entries and tests.
- **l0176r:** its View's `sign.ts`, `parent-fed.tsx` and tests carry I4/I6's relay signing (#586, #588). The rest is the #622 bump and #623's build-only types. Signing goes through the relay only when a relay URL is issued, which never happens while attestation is off.
- **l0013r:** #611 (View v2, already serving from its branch) and #622 (`dataSourceFor`). The kernel diff is W1/M1's failure table, `policy_client.rs`, `exec.rs` and `server/lib.rs`: I3p's preview context, as above. L0013 uses system signing, so here the context is forwarded, which l0176r already does in production. The only config change is the egress allow-list entry #543 added for L0187 previews.

## Offline plans (`--plan` at `8c0383e6`, clean, after `npm ci`)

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
| l0175r | `913ef203c6c5…` | 306 | `ffdda25c0763…` | none |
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

Each receipt must show `8c0383e6`, `dirty: false` and these hashes. If anything differs, the release stops and the plan comes back.

## Waves

1. **l0000r, then l0176r, then l0013r**, one at a time. These are the pinnable services with code beyond the bump.
2. **l0185r** (pinnable; bump and failure table only).
3. **The other 15**, in three batches of five. This grouping is proposed, not traffic-measured; it ends with the most-used languages by name, and a 7-day request count per service will be read before wave 3:
   - l0003r, l0010r, l0014r, l0174r, l0187;
   - l0175r, l0177r, l0178r, l0181r, l0186r;
   - l0180r, l0182r, l0183r, l0184, l0179r.

Every release avoids the :23 canary runs (±15 min). Peer sessions are told before each wave. After a wave is live, Cloudflare's `/form` cache for those hosts needs purging (owner action; only after the release is live).

## Candidate checks (at each tag, before promotion)

For every service:
1. The CLI's checks: build tests (cargo and the language's npm tests), `requires`, baselines, and smoke (`/` and `/lexicon.json` 200).
2. **Compile parity:** compile the language's corpus sample (up to 20 public tasks from the language's own corpus, listed by id in the wave's evidence README) with `POST <tag>/compile` and `POST <serving>/compile`, using the same `{code, data}`. The responses must be byte-identical.
3. **The served View is 0.6.2:**
   - `GET <tag>/form?…` returns a bundle that differs from the serving one, and that bundle contains the `dataSourceFor` relay-rule strings (`generations`, the relay path check).
   - The serving bundle doesn't contain them.
4. **The form at the tag, in a browser:** a public item, opened through the api's `/form` with the tag's base URL, isn't possible without an override. So the check opens `<tag>/form?id=<public task>&url=https://api.graffiticode.org/data`, signed out.
   - The View loads its data from the api's `/data`; there is no relay origin while attestation is off.
   - It renders the same as serving, with no console errors.

Per service:
- **l0013r:**
  - one public thumbnail render at the tag, compared byte-for-byte with serving;
  - the egress proxy allows an `l0187.graffiticode.org` fetch from the tag;
  - a View with `generation`/`generations` in its `url` sends them on the `/data` GET.
- **l0176r:**
  - an unsigned preview (`init` through the system session) at the tag returns the same item JSON as serving;
  - no `/preview/sign` call while attestation is off.
- **l0000r:** none beyond the above.

**Override-based checks:** a signed-in browser path through the api to the tag, and L0176's connection read through #619 §9.11's artifact. These need a per-user override for **the tester's verified UID**, so none run until that UID is recorded and each override write is approved. The releases don't depend on them. These checks are the I4 rollout plan's L-step evidence, and they run against the live revision once the tester exists.

**After each promotion:**
- `release-check <service>`;
- one api compile of a public task in that language, reaching the new revision;
- no ERROR lines in 10 minutes;
- the next scheduled canary passes (for l0176r and l0013r, the canary's Learnosity and thumbnail paths).

## Not in this plan

- Override writes, the tester account, connection setup, grants.
- Frontend flips (`GC_API_ATTESTATION`).
- The l0176r floor and pin retirement.
- Any IAM, registry or leniency change.
