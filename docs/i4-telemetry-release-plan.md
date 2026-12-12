# I4 telemetry releases: T1 (api) and T2 (frontends), attestation off

Status (2026-12-12): **plan only.** Each release below needs its own approval. Nothing here turns attestation on, changes IAM, the registry, leniency or a flag. It implements step T of [the I4 rollout plan](i4-rollout-plan.md) (§2, §7 T, F0).

## Pinned sources

| Release | Repo, commit | Serving now (100%) | Serving commit | Rollback target |
|---|---|---|---|---|
| T1 api | graffiticode `8c0383e6` | `api-rmxjr5cwn-76b26e` | `95878386` | `api-rmxjr5cwn-76b26e` |
| ~~T2 console~~ **superseded** | see below | `console-rmxi7506x-2a8114` | `ce38fed2` | `console-rmxi7506x-2a8114` |
| T2 mcp | graffiticode-app `90b050fa` | `mcp-service-rmxi4gvux-2229bd` | `7c1db1b3` | `mcp-service-rmxi4gvux-2229bd` |
| T2 openapi | graffiticode-app `90b050fa` | `openapi-service-rmxi4scf3-c50a67` | `7c1db1b3` | `openapi-service-rmxi4scf3-c50a67` |
| F0 app (catch-up, carries T2) | graffiticode-app `90b050fa` | `app-rmwu5e93r-8f0952` | `dfcf7e0d` | `app-rmwu5e93r-8f0952` |

- Serving commits are read from each revision's `commit-sha` label (all `gc-dirty: false`).
- Each serving commit is an ancestor of its pinned commit, so every release is forward.
- Rollback targets are re-read just before each promotion.

Offline `--plan` output, from clean detached checkouts of the pinned commits after `npm ci`:

| Service | sourceHash | files | configHash |
|---|---|---|---|
| api | `ac524bc951c3…` | 819 | `a7b81137f028…` |
| ~~console~~ (superseded) | ~~`92e428804f3f…`~~ | ~~1094~~ | ~~`eb43ae75ba52…`~~ |
| mcp | `4c39427065ca…` | 1094 | `bf8ed838badb…` |
| app | `92e428804f3f…` | 1094 | `5c33557c2e61…` |
| openapi | `92e428804f3f…` | 1094 | `2a72ff5622a2…` |

mcp's source hash differs because its profile is pinned at a different ref (`2156583b`; the others use `352309a4`). Each release's receipt must show the same commit, `dirty: false`, and these hashes. If a pinned commit or its `deploy.json` changes before release, the plan comes back for review.

## T1: api from `8c0383e6`

**What it carries since `95878386`** (first-parent merges #617–#623, outside `languages/` and `docs/`, which the api's snapshot excludes):
- #618: `packages/api/src/identity-telemetry.js` (new), and a `telemetry` hook in `installation.js`, wired in `app.js`. That is one `installation-identity` line per admitted request, with bounded labels, as reviewed.
- #622: `scripts/lib/view-lockfiles.js` and its test, plus a line in root `package.json`'s `test:scripts`. This isn't api runtime code.
- `deploy.json` is unchanged. So: `NONBLOCKING_COMMANDS=on`, `INSTALLATION_IDENTITY_LENIENT=1`, `INSTALLATION_REGISTRY` `installation-registry:2`, `CHAIN_ADMISSION=all`, and the same `requires` (Policy `C5d-hold`, `I-installations-2`, `I-preview-context`, `D-3-code`, `D-4-code`; broker `C5d-refusal`). `SAVE_HEADS` stays unset.
- Owner decision (2026-12-12): one line per request, not metrics. The measured volume is about 5,100 requests a day (peak day 14,435), an estimated 110–140 MB of logs a month.

**Candidate checks** (`--stage`, then the tag `https://<release>---api-sja7fatcta-uc.a.run.app`):
1. The deploy CLI's own checks pass: build tests, `requires`, baselines, smoke `/` 200, and `verify/api.js` with `VERIFY_KEY`, piped.
2. Telemetry at the tag:
   - `GET <tag>/data?id=<public task>` with `User-Agent: graffiticode-app-console/check` and no identity gives one `absent` line, with `route: "data"`, `agent: "console"` and `origin: "none"`.
   - The same request with `Origin: https://console.graffiticode.org.example.com` and a free-text User-Agent gives `agent: "unknown"` and `origin: "unknown"`.
   - Neither line contains the task id, the query or header text. Lines are read by `labels.gc-release` / revision name.
3. The `verified` outcome isn't checked in T. A request with a registered frontend identity can't be made from here, since minting `console-run@` tokens needs IAM that isn't granted, and T2 keeps attestation off, so no frontend sends one either. Verified lines first appear at F1, when a frontend turns attestation on. T checks only `absent` lines and their labels.
4. No change elsewhere:
   - refusals as before (an unregistered identity gets 401, with its existing `refused` line);
   - the command-wake queue is empty;
   - no ERROR lines from the tag.
5. Stay clear of the canary's :23 runs (±15 min), and coordinate with peer sessions before staging.

**After promotion:**
- `release-check api`;
- one MCP create and one REST create with the verify account, using the fixed `item_id` harness;
- no ERROR lines in the first 10 minutes;
- the first `installation-identity` lines show only the reviewed fields;
- the next scheduled canary passes.

## T2: console, mcp, openapi from `90b050fa`, attestation off

T2 is graffiticode-app#194. Every server-side api call sends `User-Agent: graffiticode-app-<service>/<GC_RELEASE>`. With attestation on and no token, each request writes one `api-identity` `no-token` event before dispatch. **With attestation off, the only behavior change is the User-Agent.** No `no-token` event is possible, since that needs attestation on, and `GC_API_ATTESTATION` is unset in all four plans.

| Service | Also carries since its serving commit | Config change |
|---|---|---|
| console | **superseded:** released from `54e62866` under graffiticode-app-1c's plan (below) | — |
| mcp | two merges console already serves: `no-mark-on-view` and `unmarked-first-class` (core `items.ts`/`marks.ts`, console lib; 23 files, −600 net) | none since `7c1db1b3` |
| openapi | the same two merges | none since `7c1db1b3` |

**Console is superseded (owner decision, 2026-12-12, option A).** Console's T2 release is one release from graffiticode-app `54e62866`, carrying #194 (T2) and #195 (the `sendWrite` version-2 client, with `NONBLOCKING_WRITES` unset), under graffiticode-app-1c's plan: `.gc-deploy/evidence/console-sendwrite-v2/release-plan.md`.
- Its offline plan has configHash `eb43ae75…`, the same as this plan's console row had, with sourceHash `00b6b321…` (1096 files).
- Its candidate checks include this plan's T2 console checks.
- `GC_API_ATTESTATION` and `NONBLOCKING_WRITES` stay unset and are read back at the tag.
- Rollback target: `console-rmxi7506x-2a8114`.
- It proceeds only after T1 is live and verified.

This plan keeps mcp, openapi and app at `90b050fa`.

**Order:** T1 first, so every T2 release is observable; then console (the superseding release), mcp and openapi, one at a time.

**Candidate checks (each, at its tag):**
- The deploy CLI's smoke and verify module (`verify/console.mjs`, `verify/mcp.mjs`, `verify/openapi.mjs`).
- **The agent reaches the api:** an action at the tag that makes a server-side api call gives `installation-identity` `absent` lines with `agent` equal to the service. Console: an item page's data load. mcp: `get_item` with the verify key. openapi: `GET /v1/items/<id>/src` with the verify key, for an existing ready item of the verification account (its id is recorded in the evidence README before staging). That route reads the item's task from the api (`getTask`). openapi has no `/v1/tasks` route.
- **Unchanged behavior:**
  - console `/api/view/form?…` redirects straight to the api's `/form` with the same query (the relay is inactive while attestation is off; #191);
  - mcp `render_item` for L0179 returns its widget, and for L0176 its framed route;
  - openapi `/v1/openapi.json` is 200 and unchanged.
- No `no-token` lines, and no new 4xx/5xx in the tag's logs.

**After each promotion:**
- `release-check`;
- no ERROR lines in 10 minutes;
- after mcp, one MCP create and one REST create;
- after openapi, one REST create.

## F0: app catch-up from `90b050fa`, attestation off (a normal release)

app serves `dfcf7e0d`: **173 commits** (55 first-parent merges) behind. Its `deploy.json` config is **identical** at both commits; the offline plans have equal config apart from the source.

**Review scope** (owner decision: "attestation being off doesn't make 171 commits behavior-neutral"):
- `packages/app` itself: 8 files, +313/−11. These are the I4 relay routes (`/api/view/{form,data,compile,sign}`, `attested-view-routes.ts` with its 175-line test), `FormHarness.tsx`, and `server/api.ts` (T2's User-Agent).
- The core modules app imports, directly and one level down:
  - `config`, `auth`, `db`, `identity-token`;
  - `lib/api-identity`, `lib/attested-view`;
  - `profile/{public-config,public-config-server,runtime,security-headers}`.
  Of these, the changed ones are `config.ts`, `auth.ts`, `identity-token.ts`, `lib/api-identity.ts`, `lib/attested-view.ts`, `profile/public-config-server.ts`, `lib/languages.ts` and `lib/free-plan-context.ts`.
- All of `packages/core` (68 files, +7,859/−293) and `auth-react` (unchanged) ship in the image. The rest of core is console's, mcp's and openapi's: C4 continuations, error handling, act-as grants, marks, generation. It is reviewed through those services' existing releases, which already serve it, and app's paths don't reach it.
- The merge list is in the PR. It runs from #140 (2026-11-24) to #194 (2026-12-12), including #186–#192 (I4) and #194 (T2).

**Candidate checks at the tag, compared with the serving revision on the same inputs:**
- Smoke `/` and `/sign-in` 200, `/api/health` 200.
- **The form page: an old path against a new one.** The serving app (`dfcf7e0d`) has no `/api/view/form`. Its `FormHarness` frames the api's `/form?…` directly. The candidate frames `<tag>/api/view/form?…`, which with attestation off redirects (302) to the api's `/form` with the same query. So the check compares outcomes, not endpoint responses:
  - for the same public L0179 item, open `/form/<id>` at the serving app and at the tag;
  - the candidate's `/api/view/form` request answers 302 to the api's `/form`;
  - **`origin` is expected to differ.** Each frame's `origin` parameter names its own parent page: `https://app.graffiticode.org` for the serving app, the tag host for the candidate. So the full URLs can't be identical. The check:
    - verifies that each frame's `origin` equals its own parent page's origin;
    - compares every other parameter of the candidate's `Location` with the serving iframe `src` (the same set, the same values);
    - compares the rendered form;
  - neither frame sends a request to `/api/view/data`, `/compile` or `/sign`.
- **The data relay while off:** `GET <tag>/api/view/data?id=<public task>` passes the request to the api's `/data` with no identity (`core/lib/attested-view.ts`: "called while off they pass the request on with no identity"). It returns the same data as the api's direct `/data`, with one `absent` line with `agent: "app"`. Compile and sign aren't exercised at F0: the browser never reaches them while off.
- **The app's main paths:** home, sign-in page, and a form page `/form/<id>` for a public L0179 item load, with the same HTML structure and status as serving. The browser check is signed out; a signed-in app check isn't part of F0.
- **Telemetry:** the form page's server-side api calls give `absent` lines with `agent: "app"`.
- No ERROR lines from the tag.

**After promotion:**
- `release-check app`;
- no ERROR lines in 10 minutes;
- one public form page loads on `app.graffiticode.org`.

## Baseline (after T1 and all T2 releases)

One business day of `installation-identity` `absent` counts by `agent` and `origin`, per route class (rollout plan §2.1), as a single log read with its README. Each frontend's `agent` should account for its server-side traffic. `openapi`'s is the expected exception, which stays absent through I4.

## Not in this plan

- `GC_API_ATTESTATION=on` (F1), and any IAM, registry or leniency change.
- Language releases (a separate plan).
- Override writes, the tester account, connection setup and grants.
