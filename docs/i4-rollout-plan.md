# I4: rollout plan for frontend attestation and the attesting relays

Status (2026-12-12): **plan only, nothing started.** Every step that publishes, merges, releases or changes configuration needs its own approval. This plan approves none of them. Leniency removal (I6), the I5 follow-ups, D-4 activation, pin retirement, the l0176r floor and I7 are not part of it.

I4 is the [installation boundary plan](installation-boundary-plan.md)'s slice in which the frontends (console, MCP, app) send `X-Caller-Identity` to the api, and browser previews load, recompile and sign through the owning frontend's attesting relay. All the code is merged:

| PR | Merge | What |
|---|---|---|
| graffiticode-app#186 | `770f33d5` | Frontends attest to the api (`GC_API_ATTESTATION`, off by default) |
| graffiticode#584 | `7ca3f83e` | l0000-view 0.6.1: data through the host's relay (`/api/view/data`) |
| graffiticode#586, graffiticode-app#187 | `46a9fd7d`, `2590feb7` | l0000-view 0.6.2: recompiles through the relay (`/api/view/compile`); the api's relay signing |
| graffiticode#588, graffiticode-app#188 | `e31e6c21`, `08bbb1b8` | l0176-view 0.1.2: a parent-fed Form signs through its embedding page; gallery legacy links and MCP's `sign_preview` |
| graffiticode-app#191 | `dfd1d107` | Previews go through the relay only while attestation is on |

The api side is live. api-rmxjmz3ov-178535 (`fc00cf43`) carries I3's inbound verifier, I3p's preview contexts and #586's relay signing. Registry `:2`, pinned by Policy, auth and the api, lists `app-run@`, `console-run@` and `mcp-run@` (graffiticode-app) as the api's `frontend` callers. `INSTALLATION_IDENTITY_LENIENT=1` stays set throughout, so a request with no identity is still read as Graffiticode's.

## 1. Why the order matters

- **The View must be updated before any frontend turns attestation on.** With attestation on, the console's relay rewrites the View's data URL to `<console>/api/view/data`. Only l0000-view 0.6.1 and later follow that URL. 0.6.0, which every language serves today, reads `generation` and `generations` only from a URL whose path is `/data`. A rewritten URL would lose both and load from the api unattested (graffiticode-app `packages/console/src/lib/view-060-attestation-off.test.ts`). Recompiles through the relay need 0.6.2.
- **With attestation off, the new Views change nothing.** 0.6.2 uses the relay only when the api's `/form` names one as `?url=`, which happens only for a frontend with attestation on (#191). So the languages can be released first, while every frontend stays off.
- **For the same reason, rollback runs in reverse.** Turn a frontend's attestation off before rolling any language back to View 0.6.0 (§7).

## 2. Pinned sources

| What | Source | Check |
|---|---|---|
| `@graffiticode/l0000-view@0.6.2` | `languages/l0000/packages/view` at `e31e6c21dec7d07a12f5738cc31537e3e71c04cd` (#588's merge) | tree `24ce561c9a05`, identical on main at `95878386`; `package.json` says 0.6.2 |
| `@graffiticode/l0176-view@0.1.2` | `languages/l0176/packages/view` at the same commit | tree `bda2514321de`, identical on main; `package.json` says 0.1.2 |

`e31e6c21` contains #584 and #586. If either View folder changes on main before the publish, this pin is stale: return for review.

**Publishing (gated: one approval covers both packages, in this order):**
1. Use a clean checkout of `e31e6c21`. Neither package has `prepublishOnly`, and `files` is `["dist"]`, so whatever is in `dist/` is what ships: build it fresh.
   - l0000: run `npm ci` in `languages/l0000`, then `npm run build -w packages/view`.
2. Run `npm pack --dry-run` and record the file list and `dist/` hashes. Then `npm publish --access public` from `languages/l0000/packages/view`.
3. l0176: run `npm ci` in `languages/l0176`, then `npm run build -w packages/view`, `npm pack --dry-run`, and `npm publish --access public` from `languages/l0176/packages/view`.
   - **Don't use `languages/l0176`'s `npm run publish`.** It publishes `@graffiticode/l0176` (core) first, which is not part of this plan.
4. Read back each package with `npm view <pkg>@<v> version dist.integrity dist.shasum`. Install the tarball into an empty scratch folder and check that its `dist/` matches the hashes from the build.

l0176-view treats `@graffiticode/l0000-view` as external, with the range `^0.6.0`. Each consumer's lockfile decides which l0000-view it gets, so the range stays as it is (residual §8.5).

A publish can't be undone in practice. A bad build is fixed by publishing 0.6.3 or 0.1.3. Nothing picks up a new version until a lockfile names it.

## 3. Affected language services

The View reaches the browser inside each language's `/form` bundle. A language's Docker build runs `npm ci` in its own directory and assembles the static assets, so the version it ships is the one in its own `package-lock.json`. On main every language except l0000 resolves `@graffiticode/l0000-view` **0.6.0**. l0000 links its own source, and so does l0176 for `l0176-view`.

| Service | Serving now (2026-12-12) | Source | View it ships | Needs |
|---|---|---|---|---|
| `l0000r` | `l0000r-rmx7yxzh0-239e60` | `340bfe7f` | linked source, pre-0.6.1 | release from main |
| `l0176r` | `l0176r-rmxf4fgdr-09d7bc` | `c44a37e6` | 0.6.0; l0176-view source from before 0.1.2 | lockfile → 0.6.2, release |
| `l0003r` | `l0003r-rmxhudahg-cbdf33` | `ac7b7307` | 0.6.0 | lockfile, release |
| `l0010r` | `l0010r-rmxgx5icq-c457f6` | `9628c8c5` | 0.6.0 | lockfile, release |
| `l0013r` | `l0013r-rmxjh50nv-556e06` | `38674eb3` (branch `release/l0013-view-v2-on-1fe46cd7`, not on main) | 0.6.0 | lockfile, release; see §8.6 |
| `l0014r` | `l0014r-rmxgwqze2-87e8d6` | `9628c8c5` | 0.6.0 | lockfile, release |
| `l0174r` | `l0174r-rmxgqhm5x-5daba7` | `9628c8c5` | 0.6.0 | lockfile, release |
| `l0175r` | `l0175r-rmxhzigd7-955c2a` | `de085eb7` | 0.6.0 (its root also has a legacy `^0.1.1`, unused by `/form`; check) | lockfile, release |
| `l0177r` | `l0177r-rmxgq3bjl-947cc7` | `9628c8c5` | 0.6.0 | lockfile, release |
| `l0178r` | `l0178r-rmxgr0szt-42c391` | `9628c8c5` | 0.6.0 | lockfile, release |
| `l0179r` | `l0179r-rmxgpgr1m-6fdd4e` | `9628c8c5` | 0.6.0 | lockfile, release |
| `l0180r` | `l0180r-rmxgcll54-1e37c8` | `9628c8c5` | 0.6.0 | lockfile, release |
| `l0181r` | `l0181r-rmxh0dpye-829c84` | `f45724cb` | 0.6.0 | lockfile, release |
| `l0182r` | `l0182r-rmxfeub2s-67f3c2` | `9628c8c5` | 0.6.0 | lockfile, release |
| `l0183r` | `l0183r-rmxgo9cxu-0a5189` | `9628c8c5` | 0.6.0 | lockfile, release |
| `l0184` | `l0184-rmxf46btj-fcce8f` | `9628c8c5` | 0.6.0 | lockfile, release |
| `l0185r` | `l0185r-rmxf6k30v-41f19e` | `9628c8c5` | 0.6.0 | lockfile, release |
| `l0186r` | `l0186r-rmxgyjrki-54bbd8` | `9628c8c5` | 0.6.0 | lockfile, release |
| `l0187` | `l0187-rmxgz7sgs-7ae806` | `9628c8c5` | 0.6.0 | lockfile, release |
| `l0000` (TS, pinnable, min 0) | `l0000-rmvpfi6qb-d4d645` | `79c3baf1` | pre-0.6 | decision §8.1 |
| `l0176` (TS, pinnable, min 0) | `l0176-rmvv31tuj-fa4690` | `177d7b7f` | pre-0.6 | decision §8.1 |
| `l0176r-drive` (pinnable) | `l0176r-drive-rmwgzicgi-ac4468` | (no local receipt) | pre-0.6 | decision §8.1 |

"Serving now" is each service's 100% revision on 2026-12-12. Each rollback target is re-read just before its promotion, since another release may have moved it. The legacy basis languages (`l0001`…`l0173`, including L0158 and its compile generation) don't use l0000-view 0.6; see §8.4.

**The lockfile change (gated: review and merge approval).** One draft PR on graffiticode:
- in each of the 18 directories above (`l0003`…`l0187`), set `@graffiticode/l0000-view` to `^0.6.2` and regenerate the lockfile. Install with `npm install` in that directory only, from the registry, after §2's read-back;
- add a test in `packages/deploy` or `scripts/test` that fails if any language's lockfile resolves l0000-view below 0.6.2.

The PR changes no source and no `deploy.json`.
- Use the PR, not `npm run upgrade-l0000-view-and-deploy`. That script pushes to main and deploys by itself, which bypasses both the merge approval and the per-release approval this plan relies on.
- Each language's own tests run in that language's CI or release build. Record any that fail, and don't merge until they pass.

**What a language release from main carries.** Each release also carries whatever has changed in its directory and in `languages/l0000` since its serving commit. Since `9628c8c5` that includes W1's kernel changes (the `/command` contract header, capability declarations) and the inert D-3 and save-head code. Each release's `--plan` output and directory diff are recorded and reviewed at its approval, as in Stage A of [the step 3 rollout](m1-w6-step3-rollout.md).

## 4. Frontends

| Service | Serving now | Source | Attestation | Registered caller | Carries from main (`ce38fed`) |
|---|---|---|---|---|---|
| console | `console-rmxi7506x-2a8114` | `ce38fed2` | unset (off) | `console-run@`, `frontend` | nothing (it is main) |
| mcp-service | `mcp-service-rmxi4gvux-2229bd` | `7c1db1b3` | off | `mcp-run@`, `frontend` | 4 commits; marks only (`core/src/items.ts`, `core/src/marks.ts`) |
| app | `app-rmwu5e93r-8f0952` | `dfcf7e0d` | off | `app-run@`, `frontend` | **171 commits**, including all of I4 (#186–#192) and 67 files of `packages/core` |
| openapi-service | `openapi-service-rmxi4scf3-c50a67` | `7c1db1b3` | off | **not registered** | not in this plan; see §8.3 |

Turning attestation on is a `deploy.json` change in graffiticode-app: `"GC_API_ATTESTATION": "on"` in the `env` of `console`, `mcp` and `app`. It goes in one draft PR (gated: review and merge). That PR also adds a deploy test that keeps `openapi` off until it is registered.

**Code before configuration, for app only.** app has to catch up 171 commits, so it is released first from main with attestation still off. That release is checked as a no-behavior-change release (§5, F0) before the flip. console already runs main. mcp's four commits touch marks only, so its flip can carry them.

## 5. Order, with candidate checks

Each step is approved separately, and is verified before the next one starts. Each release is staged (`--stage`), its candidate checks run against the tag, and only then is it promoted.

**Throughout:**
- registry `:2` everywhere;
- leniency on;
- `SAVE_HEADS` unset;
- D-4 activation as approved separately (not by this plan);
- no IAM change.

Coordinate with peer sessions before each release, and stay clear of the canary's scheduled runs at :23 every six hours.

### P. Publish (gated)

§2. **Evidence:** pack file lists, build hashes, `npm view` read-back, tarball-to-build comparison.

### L. Language releases, all frontends still off (each gated, or batches as approved)

Source: the merge commit of §3's lockfile PR. For `l0000r`, which links its source, it can be any main commit that contains `e31e6c21`; use the same merge commit for every language.

Order:
1. `l0000r`;
2. `l0176r`;
3. the 16 lockfile languages, in batches of about five, quiet ones first, with `l0179r` and `l0180r` last (most traffic);
4. `l0013r` only after §8.6.

**Candidate checks for each language, against the tag:**
- **L-a. The bundle is the new View.**
  - Fetch the candidate's `/form` and its script assets.
  - The bundle contains both `/api/view/data` and `/api/view/compile` (0.6.2's relay paths).
  - For `l0176r`, it also contains the Form's sign relay (l0176-view 0.1.2, `signRelayFor`).
  - Record the matched strings and asset hashes.
- **L-b. Data with attestation off.** `/form?lang=…&id=…` for a known public item:
  - the View loads data from the api's own `/data` URL;
  - `generations` is kept when the api's `/form` sets it (compare with the serving revision's `/form` for the same id).
- **L-c. Recompile with attestation off.** A `POST /compile` to the api with a corpus program for the language returns `status` 200. This is the same path the View's edit takes when no relay is named.
- **L-d. The language's existing smoke and corpus checks**, as its `deploy.json` entry defines them, with `release-check` passing. For `l0176r` and `l0185r`, `requires` and baselines must hold.
- **L-e. L0176 signing still works with attestation off.**
  - A candidate preview of a corpus L0176 item signs at the api.
  - Policy logs `preview-session` allowed.
  - No new refusals.

**After each promotion:**
- `release-check` passes for that service;
- no ERROR lines in the first 10 minutes;
- one live console preview of that language's item, through the console (still off), loads and recompiles after an edit.

### F0. app catch-up release, attestation off (gated)

Source: graffiticode-app main at the approved commit.

Candidate checks:
- the app's existing smoke checks;
- `FormHarness` opens a preview;
- `/api/view/form` redirects straight to the api's `/form` with the same query, because the relay is inactive while attestation is off;
- the api's logs show the app's requests with no caller identity, as today.

Rollback target: `app-rmwu5e93r-8f0952`.

### F1. The attestation PR (gated: merge)

Then three releases, each gated, in this order: **app, then mcp, then console**, lowest user traffic first.

**Candidate checks for each frontend, against its tag.** The fake-api tests in #186–#191 already prove these paths. Here they run against the real api:
- **Data.**
  - `GET <tag>/api/view/form?lang=…&id=…` for a known public item redirects to the api's `/form` with `?url=<tag>/api/view/data…`.
  - `GET <tag>/api/view/data?id=…` returns the same data as the api's direct `/data` for that id.
  - The api's request log shows the request attested by this frontend's account, installation `graffiticode`.
- **Generations.** For an item of a language whose `/form` sets `generations` (and L0158's `generation`, if §8.4 keeps L0158 reachable), the relayed data URL carries the same `generation`/`generations`, and the data matches the direct read.
- **Recompiles.** `POST <tag>/api/view/compile` with a corpus program for L0179 and for L0180 returns `status` 200, attested in the api's log.
- **Signing.**
  - `POST <tag>/api/view/sign` with a corpus L0176 activity returns a signed request.
  - Policy logs `preview-session` allowed, with a gateway identity and a preview context.
  - A request over 256 KiB is refused with 413.
- **Gallery (console only).**
  - `GET <tag>/api/form/<id>` (the legacy link) redirects to the relay with the console as `?origin=`.
  - `GET <tag>/api/data/<id>` returns data with `Cache-Control: no-store`, and passes only `id` and `access_token`.
- **MCP widgets (mcp only), with the verification account (`VERIFY_KEY`, piped):**
  - `render_item` of an L0179 item returns the native widget;
  - `render_item` of an L0176 item returns the framed route to `l0176.graffiticode.org/form?source=parent`;
  - `sign_preview` with a corpus activity returns a signed result, attested as `mcp-run@`;
  - a free-plan call is signed with no user token;
  - one `create_item` and poll, using the fixed `item_id` harness.
- **Signed-in data through a connection.** This needs a user with a connection. The verification account has none, and the canary's saved-read is not available (§8.2).

**After each promotion:**
- `release-check`;
- an api log scan for the frontend's account: in the 30 minutes after the flip, every request that reaches the api from that account carries an identity, and none is refused as `installation-unknown` or with a bad audience;
- no new 401s, 403s or ERROR lines in the frontend's own logs;
- after console's promotion, one signed-in console preview in a browser: an L0179 item loads, an edit recompiles, and an L0176 item signs. This is the operator's check, or the owner's;
- after mcp's promotion, one MCP create and one REST create, as in Stage A, with the fixed harness;
- the next scheduled canary passes.

### X. Exit

I4's exit criterion from the boundary plan: the api's logs show every request from console, mcp and app attested, over one scheduled canary cycle plus one business day of traffic. The window is a single log scan, not a timed watch. OpenAPI's requests stay unattested, as expected (§8.3).

## 6. Evidence

Store it in `.gc-deploy/evidence/i4-rollout-<date>/`, one subfolder per step (`P`, `L-<service>`, `F0-app`, `F1-<service>`, `X`), each with a README and `SHA256SUMS`:

- **P:** source commit and tree hashes, build logs, pack file lists, `dist/` hashes, `npm view` read-backs, the tarball comparison.
- **L and F:** for each release:
  - the `--plan` output and directory diff since the serving commit;
  - the release id and receipt path;
  - candidate check outputs (the commands and their raw outputs);
  - `release-check --json` before and after;
  - the rollback target as read at promotion.
- **F1:** the api log queries and their results; the browser check's notes.
- **X:** the log scan's query and counts.

Attribution, as before: "Operator verification by Claude (agent), not independent review." Evidence files whose hashes are in a receipt are not edited afterwards. Corrections go in an `ERRATA.md`.

## 7. Rollback

- **A frontend's flip:** roll back to its revision from before the flip (attestation off). Leniency is on, so that's safe at any time before I6. Targets: console `console-rmxi7506x-2a8114`, mcp `mcp-service-rmxi4gvux-2229bd`, app the F0 revision (F0's own target is `app-rmwu5e93r-8f0952`).
- **A language:**
  - While every frontend is off, roll back to the serving revision recorded at its promotion.
  - Once any frontend is on, first turn that frontend's attestation off (roll it back), then the language. A language back on View 0.6.0 behind an attesting frontend loses `generation`/`generations` (§1).
- **The publish:** no rollback. Fix forward with a new patch version and a lockfile PR.
- None of these steps adds a baseline or floor. Each rollback is an ordinary receipt rollback.

## 8. Open decisions and residuals

1. **The pinned TypeScript services and old tagged revisions.**
   - `l0000`, `l0176` and `l0176r-drive`, and the older tagged revisions of the pinnable `l0000r`, `l0013r`, `l0176r` and `l0185r`, serve Views from before 0.6.1. A tester pinned to one of them, previewing through an attesting console, loses `generation`/`generations`.
   - **Recommendation:** don't rebuild them. Inventory the active per-user overrides before F1's console flip, and pair this with the gated pin retirement. Accept the degradation only for pins that remain.
2. **Signed-in connection reads through the relay.** These have no automated production check: the verification account has no connection, and the canary's saved-read needs the canary-window IAM re-grant.
   - **Recommendation:** the owner's browser check after console's flip, or an approved, time-boxed canary window. Otherwise a waiver.
3. **OpenAPI is not a registered api caller.** Registry `:2` doesn't list `openapi-run@`, and OpenAPI reaches the api through core (`tasks`, `revise`, `versions`).
   - With attestation off it sends no identity, which is accepted only while leniency is on. With attestation on before registration, it would be refused.
   - It stays off in I4. Registering it, in a new registry revision, and turning it on are I6 prerequisites, to be planned separately.
4. **The legacy basis languages.** `l0001`…`l0173`, including L0158 and its compile generation, are served from outside this monorepo, with their own Views. An earlier owner decision waived the rendered L0158 candidate preview.
   - **Recommendation:** before F1's console flip, list which of them the console still opens. For each one it does, F1's generations check runs on an item of that language. A language that loses data goes on a list for the console to keep off the relay, as a code change.
5. **l0176-view's l0000-view range stays `^0.6.0`.** An npm consumer could pair 0.1.2 with 0.6.0. Our language lockfiles pin 0.6.2 (§3's test). External consumers have no such guarantee. Change the range to `^0.6.2` only in a later l0176-view release.
6. **l0013r serves a branch commit.** `38674eb3` is on `release/l0013-view-v2-on-1fe46cd7`, not on main. Releasing l0013r from main would drop what that branch carries.
   - Coordinate with whoever owns that branch (C5d's held l0013r work).
   - Release l0013r last, from main only if main contains that branch's change, or else from a rebased branch with its own approval.
7. **mcp's lockfile.** `packages/mcp-server` resolves `l0176-view` 0.1.0, which it uses only for the native fallback. L0176 is framed from `l0176r`, so I4 doesn't need an mcp dependency bump. A later graffiticode-app PR can bump it.
8. **API capacity.** Each frontend instance mints one identity token and reuses it for 10 minutes (core `lib/api-identity.ts`, `TOKEN_TTL_MS`), and the api verifies it on each request. No meaningful load change is expected. F1's log scan records latency for the relayed paths.

## 9. Not in this plan

- I6: leniency removal, `removeEnv`/`forbiddenEnv` for api, Policy and auth, and backfill.
- OpenAPI's registration (§8.3).
- Registry `:3`/`:4`.
- Pin retirement.
- The l0176r floor and I7.
- D-4 activation and the §5b probes.
- The worker and `SAVE_HEADS`.
