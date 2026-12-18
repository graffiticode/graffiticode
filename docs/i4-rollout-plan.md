# I4: rollout plan for frontend attestation and the attesting relays

Status (2026-12-12, revision 3): **plan only, nothing started.** Every step that changes code, publishes, writes production data, releases or changes configuration needs its own approval. This plan approves none of them. Leniency removal (I6), OpenAPI's registration, pin retirement, the l0176r floor, I7 and D-4 activation are not part of it.

I4 is the [installation boundary plan](installation-boundary-plan.md)'s slice in which the frontends (console, MCP, app) send `X-Caller-Identity` to the api, and browser previews load, recompile and sign through the owning frontend's attesting relay. The relay code is merged:

| PR | Merge | What |
|---|---|---|
| graffiticode-app#186 | `770f33d5` | Frontends attest to the api (`GC_API_ATTESTATION`, off by default) |
| graffiticode#584 | `7ca3f83e` | l0000-view 0.6.1: data through the host's relay (`/api/view/data`) |
| graffiticode#586, graffiticode-app#187 | `46a9fd7d`, `2590feb7` | l0000-view 0.6.2: recompiles through the relay (`/api/view/compile`); the api's relay signing |
| graffiticode#588, graffiticode-app#188 | `e31e6c21`, `08bbb1b8` | l0176-view 0.1.2: a parent-fed Form signs through its embedding page; gallery legacy links and MCP's `sign_preview` |
| graffiticode-app#191 | `dfd1d107` | Previews go through the relay only while attestation is on |

The api side is live. The api serves revisions from `fc00cf43` onward (today `api-rmxjr5cwn-76b26e` from `95878386`, the D-4 activation release, with `NONBLOCKING_COMMANDS` on), which carry I3's inbound verifier, I3p's preview contexts and #586's relay signing. Registry `:2`, pinned by Policy, auth and the api, lists `app-run@`, `console-run@` and `mcp-run@` (graffiticode-app) as the api's `frontend` callers. `INSTALLATION_IDENTITY_LENIENT=1` stays set throughout, so a request with no identity is still read as Graffiticode's.

Revision 2 follows the owner's review of revision 1:
- measurable attestation evidence (§2);
- L0013's own View (§4.2);
- how each check reaches a candidate, with separate frontend matrices (§6);
- the owner's decisions on pins, connection reads, OpenAPI, legacy languages and L0013 provenance (§5, §9);
- l0176-view requires `^0.6.2` before it is published (§3).

Revision 3 follows the owner's review of revision 2:
- telemetry labels from fixed tables only, as evidence and never authorization (§2);
- browser evidence for relay use, separate from server evidence, since a View's requests carry the language site's Origin (§2, §7);
- one `no-token` event per request sent without identity, written before dispatch, beside the rate-limited message (§2);
- L0013's generation change acknowledged as the exception to "no change with attestation off" (§1);
- the read-only tester and candidate sign-in preflight (§6, §9.8–9.9).

## 1. Why the order matters

- **The View must be updated before any frontend turns attestation on.** With attestation on, the console's relay rewrites the View's data URL to `<console>/api/view/data`. Only l0000-view 0.6.1 and later follow that URL. 0.6.0, which every language serves today, reads `generation` and `generations` only from a URL whose path is `/data`. A rewritten URL would lose both and load from the api unattested (graffiticode-app `packages/console/src/lib/view-060-attestation-off.test.ts`). Recompiles through the relay need 0.6.2.
- **With attestation off, the new shared Views change nothing; L0013 is the exception.** l0000-view 0.6.2 and l0176-view 0.1.2 use the relay only when the api's `/form` names one as `?url=`, which happens only for a frontend with attestation on (#191). L0013's own View does change with attestation off: with §4.2's change it reads `generation`/`generations` from the api's `?url=`, which it ignores today, so it can load a different generation than the serving revision does for the same URL. That is reviewed as a behavior change, and L0013's L-b check compares it with the serving revision. With that exception, the languages can be released first, while every frontend stays off.
- **No silent generation loss.** Any View that can still be reached and doesn't follow the relay is either made compatible or removed from reach before the frontend that would rewrite its URL is flipped: pins (§5.1), legacy languages (§5.2), L0013 (§4.2).
- **For the same reason, rollback runs in reverse.** Turn a frontend's attestation off before rolling any language back to a View that doesn't follow the relay (§8).

## 2. Attestation evidence (telemetry; its own review)

The api can't yet prove that every request was attested. Its verifier (`packages/api/src/installation.js`) logs refusals only. A request with no `X-Caller-Identity` is accepted silently while leniency is on, and a verified one isn't logged at all. The frontends also fail open by design: when `GC_API_ATTESTATION` is on but no token can be minted, core's `apiIdentityHeaders` sends the request without one, logging `api identity: no token` at most once a minute, which shows that failures occurred but not how many (graffiticode-app `packages/core/src/lib/api-identity.ts`).

So I4 needs telemetry before any flip. Two draft PRs, each reviewed and released separately:

**T1, api (graffiticode).** In the installation middleware, emit one structured line per request:
```
{ event: "installation-identity", outcome: "verified" | "absent", route, installation, lenient,
  caller,          // verified only: the registered service account (never a user)
  agent, origin }  // absent only: fixed labels from T1's tables, never header text
```
- `route` is a fixed class (`data`, `compile`, `sign`, `form`, `command`, `task`, `other`), not the raw path, so no ids or tokens reach the log.
- **Bounded labels.** The User-Agent and Origin headers are set by the caller, so no text extracted from them is logged, not even a first product token or a hostname. Each is mapped through a fixed table in T1's code, reviewed with it:
  - `agent`: the whole User-Agent product name, matched exactly against T2's four names (`graffiticode-app-console`, `-app`, `-mcp`, `-openapi`), gives `console`, `app`, `mcp` or `openapi`. Anything else, a missing header included, is `unknown`. The version (commit) part is not logged.
  - `origin`: the whole Origin (scheme, host and port), matched exactly against the approved origins: `https://console.graffiticode.org` is `console`; `https://app.graffiticode.org` is `app`; `https://mcp.graffiticode.org` is `mcp`; the language sites (`https://lNNNN.graffiticode.org` for a language in the api's configured list) are `language`. No Origin header is `none`. Anything else is `unknown`.
- **Evidence, never authorization.** A label records what a request claimed, not who sent it. Nothing in authorization, routing or rate limiting reads `agent` or `origin`, and a test asserts that the decision is the same with any header values.
- The review decides whether to log a line per request or to aggregate into log-based metrics, from the api's request volume measured beforehand.
- Tests:
  - each outcome produces exactly one line;
  - arbitrary User-Agent and Origin values (long, non-ASCII, with newlines, look-alikes such as `https://console.graffiticode.org.example.com`, plain `http`, an extra port) give `unknown`, and no header text, token or query string appears in the line;
  - refusals are unchanged.

**T2, frontends (graffiticode-app).**
- **User-Agent.** Core's server-side api calls send `User-Agent: graffiticode-app-<service>/<commit>`, with or without attestation, so T1 can label a request without an identity with the frontend that claims to have sent it.
- **Counting omissions.** Today's `api identity: no token` message is rate-limited to once a minute, so it shows that mint failures happened, not how many requests went without a token. A buffered count wouldn't be exact either: an instance can be terminated before its next flush without running its shutdown handling, so a zero could hide omissions. T2 therefore writes one structured event per outbound api request that is about to be sent without an identity while attestation is on, `{ event: "api-identity", outcome: "no-token", service, route }` (`route` the same fixed class as T1's), emitted synchronously before the request is dispatched. Nothing is buffered, so the number of events is the number of omissions. The rate-limited message stays, separately, as a human-readable signal.
- Tests:
  - the agent is set on every core api call path (`task-api`, `api`, `publications`, `language-server-client`, `attested-view`, the console's and mcp's own clients);
  - N requests sent after mint failures give exactly N `no-token` events, each written before its request is dispatched (the test's fake `fetch` asserts the event is already logged when it is called);
  - regression: those events are observable with no timer advanced and no shutdown or flush handler run (fake timers frozen, no `beforeExit`/`SIGTERM`), and they still appear when the rate-limited message is suppressed;
  - a request with an identity writes no event.

**What counts as proof, per frontend, after its flip.** Server evidence shows whether the frontend's own requests to the api are attested. It can't show that a browser preview used the relay: a View runs in the language's iframe, so its direct requests carry the language site's Origin (`language`), not the embedding frontend's. A count of zero `console`-origin requests therefore proves nothing about the View. Relay use is shown by the browser itself.
1. **Baseline.** With T1 and T2 live and attestation still off, one business day of `absent` counts by `agent` and by `origin`, per route class. This shows how much traffic each frontend sends, and on which routes.
2. **Server evidence, after the flip:**
   - **No omissions:** zero `absent` lines with that frontend's `agent` label.
   - **Coverage:** `verified` lines with that frontend's `caller` on every route class where the baseline showed its traffic.
   - **No failures to mint:** zero `no-token` events in the frontend's own logs.
3. **Browser evidence, from the candidate's signed-in browser check and the post-promotion preview** (§6, §7 F-web): the browser's network log for each preview shows the View's data, recompile and sign requests going to `<frontend>/api/view/*`, and no request from the language frame straight to the api's `/data` or `/compile`. The evidence records the request list as method, host and path only, with no query strings, headers or bodies.
4. **Server trend, supporting only:** `absent` lines with `origin` `language` on `data` and `compile`, compared with the baseline, fall to the expected residuals listed in the baseline's README: public anonymous reads that don't go through a frontend, and Views that a §5 decision leaves on the direct path. Because frames on any frontend share that label, this is a trend across all frontends, not a per-frontend proof.
5. **Expected exception:** OpenAPI (`agent` label `openapi`) stays `absent` throughout I4 (§9.3).

The scan covers one scheduled canary cycle plus one business day after the last flip. It is a single read of the logs, not a timed watch.

## 3. Pinned sources and publishing (two stages)

The owner requires l0176-view to require `^0.6.2` before it is published, and L0013 needs l0000-view's relay rule (§4.2). A lockfile can't name 0.6.2 until 0.6.2 is on npm, and `npm ci` refuses a lockfile that's out of step with its `package.json`. So both packages are published in two stages, each from a reviewed merge commit:

**PR-A (graffiticode, before any publish).** l0000-view exports its relay rule:
- `export { dataSourceFor } from "./lib/api"` and `export type { DataLoadSource }`, plus a test that the package entry exports them;
- no behavior change, and the version stays 0.6.2, since 0.6.2 hasn't been published.

**P1. Publish `@graffiticode/l0000-view@0.6.2` from PR-A's merge commit** (gated).

**PR-B (graffiticode, after P1).**
- §4's lockfile change for 18 languages, plus the lockfile test;
- `languages/l0176/packages/view`: `"@graffiticode/l0000-view": "^0.6.2"`, still version 0.1.2 (unpublished), with `languages/l0176`'s lockfile at 0.6.2;
- L0013's relay compatibility (§4.2).

**P2. Publish `@graffiticode/l0176-view@0.1.2` from PR-B's merge commit** (gated).

The language releases (§7, L) also come from PR-B's merge commit, which therefore pins everything the browser receives.

**Publishing procedure (P1 and P2):**
1. Use a clean checkout of the pinned commit. Record the tree hash of the package directory and check that `package.json` names the version.
   - Neither package has `prepublishOnly`, and `files` is `["dist"]`, so whatever is in `dist/` is what ships: build it fresh, with `npm ci` in `languages/l0000` (or `languages/l0176`), then `npm run build -w packages/view`.
2. Run `npm pack --dry-run` and record the file list and `dist/` hashes. Then `npm publish --access public` from the package directory.
   - **Don't use `languages/l0176`'s `npm run publish`.** It publishes `@graffiticode/l0176` (core) first, which is not part of this plan.
3. Read back each package with `npm view <pkg>@<v> version dist.integrity dist.shasum dependencies`. For l0176-view, `dependencies` must show `^0.6.2`.
4. Install the tarball into an empty scratch folder and check that its `dist/` matches the hashes from the build.

If a pinned package directory changes on main between review and publish, return for review. A publish can't be undone in practice. A bad build is fixed by publishing 0.6.3 or 0.1.3. Nothing picks up a new version until a lockfile names it.

## 4. Language services

### 4.1 Lockfiles and releases

The View reaches the browser inside each language's `/form` bundle. A language's Docker build runs `npm ci` in its own directory and assembles the static assets, so the version it ships is the one in its own `package-lock.json`. On main every language except l0000 resolves `@graffiticode/l0000-view` **0.6.0**. l0000 links its own source, and so does l0176 for `l0176-view`.

| Service | Serving now (2026-12-12) | Source | View it ships | Needs |
|---|---|---|---|---|
| `l0000r` | `l0000r-rmx7yxzh0-239e60` | `340bfe7f` | linked source, pre-0.6.1 | release |
| `l0176r` | `l0176r-rmxf4fgdr-09d7bc` | `c44a37e6` | 0.6.0; l0176-view source from before 0.1.2 | PR-B, release |
| `l0013r` | `l0013r-rmxjh50nv-556e06` | `38674eb3` | own View, direct `/data` (§4.2) | PR-B relay change, release |
| `l0003r` | `l0003r-rmxhudahg-cbdf33` | `ac7b7307` | 0.6.0 | PR-B, release |
| `l0010r` | `l0010r-rmxgx5icq-c457f6` | `9628c8c5` | 0.6.0 | PR-B, release |
| `l0014r` | `l0014r-rmxgwqze2-87e8d6` | `9628c8c5` | 0.6.0 | PR-B, release |
| `l0174r` | `l0174r-rmxgqhm5x-5daba7` | `9628c8c5` | 0.6.0 | PR-B, release |
| `l0175r` | `l0175r-rmxhzigd7-955c2a` | `de085eb7` | 0.6.0 (its root also has a legacy `^0.1.1`; PR-B checks it isn't in `/form`) | PR-B, release |
| `l0177r` | `l0177r-rmxgq3bjl-947cc7` | `9628c8c5` | 0.6.0 | PR-B, release |
| `l0178r` | `l0178r-rmxgr0szt-42c391` | `9628c8c5` | 0.6.0 | PR-B, release |
| `l0179r` | `l0179r-rmxgpgr1m-6fdd4e` | `9628c8c5` | 0.6.0 | PR-B, release |
| `l0180r` | `l0180r-rmxgcll54-1e37c8` | `9628c8c5` | 0.6.0 | PR-B, release |
| `l0181r` | `l0181r-rmxh0dpye-829c84` | `f45724cb` | 0.6.0 | PR-B, release |
| `l0182r` | `l0182r-rmxfeub2s-67f3c2` | `9628c8c5` | 0.6.0 | PR-B, release |
| `l0183r` | `l0183r-rmxgo9cxu-0a5189` | `9628c8c5` | 0.6.0 | PR-B, release |
| `l0184` | `l0184-rmxf46btj-fcce8f` | `9628c8c5` | 0.6.0 | PR-B, release |
| `l0185r` | `l0185r-rmxf6k30v-41f19e` | `9628c8c5` | 0.6.0 | PR-B, release |
| `l0186r` | `l0186r-rmxgyjrki-54bbd8` | `9628c8c5` | 0.6.0 | PR-B, release |
| `l0187` | `l0187-rmxgz7sgs-7ae806` | `9628c8c5` | 0.6.0 | PR-B, release |
| `l0000`, `l0176`, `l0176r-drive` (pinnable) | `l0000-rmvpfi6qb-d4d645`, `l0176-rmvv31tuj-fa4690`, `l0176r-drive-rmwgzicgi-ac4468` | `79c3baf1`, `177d7b7f`, — | pre-0.6 | §5.1 |

"Serving now" is each service's 100% revision on 2026-12-12. Each rollback target is re-read just before its promotion.

**PR-B's lockfile part.**
- In each of the 18 directories (`l0003`…`l0187`, `l0176` included), set `@graffiticode/l0000-view` to `^0.6.2` and regenerate the lockfile with `npm install` in that directory only, after P1's read-back.
- Add a test (in `scripts/test`) that fails if any language's lockfile resolves l0000-view below 0.6.2.
- Use the PR, not `npm run upgrade-l0000-view-and-deploy`. That script pushes to main and deploys by itself, which bypasses both the merge approval and the per-release approval this plan relies on.

**What each release carries.** Each release also carries whatever has changed in its own directory and in `languages/l0000` since its serving commit. Since `9628c8c5` that includes W1's kernel changes (the `/command` contract header, capability declarations) and the inert D-3 and save-head code.
- Each release's `--plan` output and its diff of the language's directory and the shared kernel are recorded and reviewed at its approval.
- L0013 provenance: `languages/l0013` has the same tree (`ffcac62a`) at `38674eb3` and at `95878386`. Main contains that branch's change as `37a130e7`. Its release is reviewed like the others, for its shared-kernel differences.

### 4.2 L0013's View

L0013 ships its own minimal View (`languages/l0013/packages/view/src/components/view/View.tsx`). It keeps the Form mounted during the long snap load, reads once, never recompiles, and never retries. It imports only types from l0000-view and fetches `${apiUrl()}/data?id=…` itself.
- It ignores `?url=`, so a lockfile bump alone does nothing.
- It already drops `generation`/`generations`, with attestation off too.

The change, in PR-B:
- **Use the shared rule.** `dataSourceFor(location.search, id, { origin })` comes from l0000-view (exported by PR-A), so L0013 accepts exactly what the shared View accepts. The relay is used only when it names this view's `id`, sits on the `?origin=` host, and is HTTPS (or local HTTP); there's no connection, so `connection` must be absent.
- **When the rule names the relay:** one `GET` to `endpoint`, with `generation`/`generations` when present.
- **Otherwise:** one `GET` to the api's `/data`, with `generation`/`generations` when the `?url=` names them. This is a behavior change with attestation off too. It is listed for review, since it makes L0013 read the generation the api asked for.
- **Unchanged:**
  - exactly one data fetch per mount;
  - no `POST`, no recompile, no retry, no refresh at expiry;
  - the host protocol v2 messages.
- **Tests** (beside `view-v2.spec.ts`):
  - a relay `?url=` on the origin is fetched once, at the relay, with the generations kept;
  - a relay `?url=` with the wrong id, a foreign origin, plain HTTP, a connection, or the wrong path, and a missing `?url=`, are each fetched once at the api's `/data`;
  - no test path issues a second fetch or any `POST`, including after hide and show (the existing test, kept);
  - the bundle check (L-a) also matches L0013's relay use.

l0013r is pinnable and `requires` Policy's and broker's `C5d-hold`. Its release follows those checks, and is coordinated with whoever holds C5d's l0013r work.

## 5. Inventories before any flip (owner decisions)

### 5.1 Pins

Before any frontend whose flip affects them, record two read-only inventories:
- **Per-user language overrides:** `node scripts/lang-overrides.js status`. These route a tester's `/form`, `/data` and `/compile` for a language to a named service or revision URL.
- **Approved revisions of the pinnable services** (`l0000`, `l0000r`, `l0013r`, `l0176`, `l0176r`, `l0176r-drive`, `l0185r`): `node scripts/revisions.js status <service>`, and the admitted plans that pin them.

For each pin, the inventory records:
- whether it reaches a View through a preview path (overrides do; for plan pins, the inventory establishes whether a plan's pin affects preview rendering or only execution);
- that View's version;
- whether it follows the relay.

**Owner decision:** no silent generation loss. Each incompatible pin that a flip would reach is resolved first, through separately approved retirement (`revisions.js retire`, or clearing the override) or compatibility work. The flip waits until the inventory shows none left.

### 5.2 Legacy and other reachable languages

The console offers languages beyond the 19 above. The basis languages `l0001`…`l0173`, including L0158 and its compile generation (`COMPILE_GENERATION_L0158`), are served from outside this monorepo with their own Views.

Before the console's and app's flips:
- record which languages each one can open in a preview, from its language catalog and any item that can still be opened;
- test each one's actual rendering path through the relay with attestation on, against the staged frontend: data loads, `generation`/`generations` are kept, and edits recompile where the language allows them.

**Owner decision:** L0158 is included, and incompatibilities are fixed before the flip, through a View update in that language or a reviewed frontend change that keeps it off the relay. There's no waiver.

## 6. How the checks reach each candidate

Ordinary compiles through the api reach the **serving** language, not a staged one. So each candidate is reached explicitly:

**Language candidates** (tag URL `https://<tag>---<service>-….run.app`; languages are public):
- **Direct:**
  - fetch `<tag>/form` and its script assets (L-a);
  - send `POST <tag>/compile` with corpus programs (L-c).
  This exercises the candidate itself, without the api.
- **Through the api, using a per-user override for a designated tester account.**
  - Command: `node scripts/lang-overrides.js set --uid <tester> --lang NNNN --url <tag URL>`, then the checks, then `clear`.
  - The tester is a dedicated I4 browser-test account: disposable, and separate from `VERIFY_UID` (refused by the script, and staying on default routing), the scheduled canary's account, and the eval, free-plan, system and personal accounts. Its exact uid is stated in the first override approval.
  - Preflight (2026-12-12, read-only): no existing account qualifies. The known accounts each have another role, and the console's "release-test" account (its funnel exclusion list) is `VERIFY_UID`. No language override is set today (`lang-overrides.js status` returns `[]`). Creating the account is a separate proposal (§9.8).
  - Each `set`/`clear` is a production Firestore write, approved with its release. The api applies a change within 10 seconds.
  - What it reaches: for that tester, the api's `/form`, `/data` and `/compile` go to the candidate. A signed-in browser preview as the tester, in the serving console with attestation off, exercises the candidate's View end to end: load, generations, edit and recompile, L0176 signing.
  - The script notes that compiles through a connection are refused under an override. Connection reads are therefore checked at the frontend stage (below), against the already-released languages.

**console and app candidates** (HTTP relay routes, `/api/view/*`):
- server-side requests to the candidate's tag for data, generations, recompiles, signing and, for console only, the gallery's legacy routes (§7 F-web);
- **a signed-in browser check against the staged candidate before promotion, connection reads included** (owner decision; no waiver). It runs at the candidate's own tag URL if the existing sign-in settings allow it, and records the browser's network log (§2.3).
  - The tag host is `https://<release-id>---console-cfdwwd7ega-uc.a.run.app` (app: `---app-cfdwwd7ega-uc`), so it is different for every release.
  - **Preflight (2026-12-12, read-only), by sign-in path.** Both paths end in Firebase `signInWithCustomToken`.
    - The auth service (nonces, SIWE, refresh) answers CORS from any origin (`Access-Control-Allow-Origin: *`). SIWE signs only `Nonce: <n>`, with no domain in the message. **Allows the tag host.**
    - Firebase: the web key's project-config read succeeds with no referer, the console's, and a past console tag's, so the key has no referrer restriction that excludes the tag. Authorized domains (`localhost`, `graffiticode.firebaseapp.com`, `graffiticode.web.app`, `graffiticode.org`, `graffiticode.com`) govern redirect, popup and email-link flows, not custom tokens. **Allows the tag host.**
    - Email-code sign-in goes through Privy, whose app allows only `https://console.graffiticode.org` and `https://app.graffiticode.org` (`allowed_domains`, read from Privy's public app settings). **Blocks the tag host.**
    - Wallet sign-in uses an injected browser wallet (wagmi `injected()`), with no host list, so it is **eligible to test at the tag, not verified working.**
    - Privy at the tag: the serving console's tag (`https://rmxi7506x-2a8114---console-cfdwwd7ega-uc.a.run.app`), loaded signed out, renders its home page and its sign-in dialog ("Continue with Ethereum Wallet", "Continue with Email") with no console errors. So Privy's origin refusal doesn't stop the page or the dialog from loading; it is expected to surface only when the email path is used. No method was chosen.
    - The SSO cookie (`gc_sso`) is set for `Domain=.graffiticode.org`, which a browser rejects from a run.app host, so a tag session has no cross-subdomain SSO. In code, the SSO bootstrap runs only when there is no Firebase session and returns nothing on failure. The relay routes (`/api/view/data`, `/compile`, `/sign`) forward the Firebase `Authorization` header and don't read the cookie. Only MCP OAuth consent (`/api/oauth/grant`) and the sessions list read it, and neither is an I4 check.
    - Still unverified: a completed wallet sign-in at a tag, and the relay routes working in that session. The tester's first sign-in (§9.8) is done at the serving console's tag to show both before any candidate depends on it.
    - Not read: the Google Cloud API-key restrictions themselves (`gcloud services api-keys list`), because the local gcloud credentials had expired. The empirical read above stands in for them until the owner re-authenticates.
  - **So:** only a wallet account can be expected to sign in at the tag, and that is unverified until §9.8's first sign-in. A disposable tester created as a wallet account in a test browser profile needs no domain change. An email account would need Privy to allow the exact tag host for each release, which isn't approved and isn't assumed. If the wallet path fails at the tag, the exact candidate host, or a bounded canary-window proposal, is brought for approval. Allowed domains are not broadened.

**The MCP candidate** (tools and the widget bridge; no `/api/view/*` routes):
- MCP tool calls to the candidate's tag with the verification account (`VERIFY_KEY`, piped) (§7 F-mcp).
- **The widget bridge.** The candidate's widget page loads its assets from `WIDGET_ASSET_ORIGIN` (`https://mcp.graffiticode.org`, the serving service), not from the tag. So the candidate's bridge is checked by running the candidate's own widget bundle (fetched from the tag's asset path) in the jsdom harness of `packages/mcp-server/tests/widget-frame-sign.test.ts`, wired to the candidate's real `sign_preview` over HTTP instead of a fake api.
- **A real host:** after promotion, an L0179 and an L0176 render in an MCP host (Claude or ChatGPT). Before promotion only if the host accepts the tag URL as a connector, which is to be found out, not assumed.

## 7. Order, with candidate checks

Each step is approved separately and verified before the next one starts. Each release is staged (`--stage`), its candidate checks run as §6 describes, and only then is it promoted.

**Throughout:**
- registry `:2` everywhere;
- leniency on;
- `SAVE_HEADS` unset;
- no IAM change;
- D-4 as separately approved.

Coordinate with peer sessions before each release, and stay clear of the canary's scheduled runs at :23 every six hours.

### T. Telemetry (§2)

T1's api release and T2's frontend releases, with attestation off, each gated.
- **The frontend releases have to reach all three frontends.**
  - console and mcp: a normal release of T2's merge.
  - app: T2 is its F0 release.
  - openapi: a T2 release too, so its omissions can be attributed.
- Then the one-business-day baseline.

### P1, PR-A and PR-B, P2 (§3)

### L. Language releases, every frontend still off (each gated, or batches as approved)

Source: PR-B's merge commit.

Order:
1. `l0000r`;
2. `l0176r`;
3. `l0013r`, after its `requires` checks and coordination;
4. the 16 others, in batches of about five, quiet ones first, with `l0179r` and `l0180r` last.

**Candidate checks for each language:**
- **L-a. The bundle is the new View** (direct).
  - The `/form` scripts contain `/api/view/data` and `/api/view/compile`, or for L0013 its use of `dataSourceFor`.
  - For `l0176r`, they also contain the Form's sign relay (`signRelayFor`).
  - Record the matched strings and asset hashes.
- **L-b. Data with attestation off** (override, tester in a browser): the View loads from the api's `/data`, with `generations` when the api's `/form` sets it; the same as the serving revision for the same item.
- **L-c. Recompile** (direct, and through the override): corpus programs return `status` 200. Through the override, an edit in the preview recompiles. L0013 is checked to make exactly one fetch and no `POST`.
- **L-d. The language's existing smoke checks** and its corpus, with `release-check` passing; for `l0176r`, `l0013r` and `l0185r`, `requires` and baselines must hold.
- **L-e. L0176 signing with attestation off** (override, tester): a preview of a corpus L0176 item signs at the api, Policy logs `preview-session` allowed, and there are no new refusals.

**After each promotion:**
- clear the override (record the `clear` output);
- `release-check`;
- no ERROR lines in the first 10 minutes;
- one live console preview of that language's item.

### F0. app release carrying T2, attestation off (gated; a normal release)

**Corrected 2026-12-13.** app serves `app-rmxi5x0p7-cfeaf7` (`f62542d2`, since 2026-12-10), not `dfcf7e0d` as first written. It already carries I4 (#186–#192), so F0 is 4 commits: `unmarked-first-class` and T2 (#194). Scope and checks are in [the telemetry release plan](i4-telemetry-release-plan.md), §F0.
- With the relay inactive, `/api/view/form` must redirect straight to the api's `/form` with the same query, at both the tag and serving.

Rollback target: `app-rmxi5x0p7-cfeaf7`.

### I. Inventories (§5), then F1: the attestation PR (gated: merge)

`"GC_API_ATTESTATION": "on"` in the `env` of `console`, `mcp` and `app` in graffiticode-app's `deploy.json`, with a deploy test that keeps `openapi` off. Then three releases, each gated, in this order: **app, then mcp, then console**. Each flip waits until §5 shows nothing incompatible left that it would reach.

**F-web: candidate checks for app and console** (the `/api/view/*` routes, against the tag, the real api, and the then-serving languages):
- **Data.**
  - `GET <tag>/api/view/form?lang=…&id=…` redirects to the api's `/form` with `?url=<tag>/api/view/data…`.
  - **Gap in `cca6de55` (found 2026-12-18; owner decision: option C).** The relay named the frontend's *public* origin (`installationHosts().console` / `.app`), not the tag.
    - At a tag, the console page and the app harness name the tag as the View's parent (`window.location.origin`).
    - The View (l0000-view `dataSourceFor`) refuses a relay URL that isn't on its parent's origin, and does so before keeping generation values.
    - So a modern View at a tag falls back to the api, with generations lost, and never reaches the candidate's attested routes.
    - The fix is graffiticode-app#212. When a request arrives at a revision's own tag host, the relay names that tag. The alias is derived from Cloud Run's `K_SERVICE`/`K_REVISION` plus `GC_CANDIDATE_TAG_DOMAIN`, and never from `X-Forwarded-Host`, `Origin` or query values.
  - **Requirement, unchanged:** modern browser requests at the tag must actually reach the candidate's own `<tag>/api/view/{data,compile,sign}`, as the network log shows.
    - Server-side requests to the tag, together with browser evidence that went through the serving frontend or straight to the api, are diagnostic only. They don't close F1.
    - Candidates are staged only from a source that includes the fix. The stage-only configuration is graffiticode-app#213, which is never merged or promoted.
  - `GET <tag>/api/view/data?id=…` returns the same data as the api's direct `/data`.
  - T1 shows a `verified` line with this frontend's `caller`.
- **Generations.** For each language in §5.2's list whose `/form` sets `generation` or `generations`, the relayed data URL keeps them, and the data matches the direct read.
- **Recompiles.** `POST <tag>/api/view/compile` with corpus programs for L0179 and L0180 returns `status` 200, with a `verified` line.
- **Signing.**
  - `POST <tag>/api/view/sign` with a corpus L0176 activity returns a signed request.
  - Policy logs `preview-session` allowed, with a gateway identity and a preview context.
  - An activity over 256 KiB is refused with 413.
- **Gallery (console only).**
  - `GET <tag>/api/form/<id>` (legacy) redirects to the relay with the console as `?origin=`.
  - `GET <tag>/api/data/<id>` returns data with `Cache-Control: no-store`, passing only `id` and `access_token`.
- **Signed-in browser check at the tag, before promotion** (§6), with the network log recorded as §2.3 describes (data, recompile and sign requests to `<tag>/api/view/*`, none from the language frame to the api directly):
  - an L0179 item loads and recompiles after an edit;
  - an L0176 item signs;
  - an item read through a Learnosity connection shows its stored result;
  - each §5.2 language opens.

**F-mcp: candidate checks for mcp** (tools and the widget bridge, against the tag):
- **Data:** `create_item` and `get_item` with `VERIFY_KEY`, using the fixed `item_id` harness. T1 shows `verified` lines with `mcp-run@`.
- **Widgets:**
  - `render_item` for an L0179 item returns the native widget;
  - `render_item` for an L0176 item returns the framed route to `l0176.graffiticode.org/form?source=parent`.
- **Signing:**
  - `sign_preview` with a corpus activity returns a signed result, attested as `mcp-run@`;
  - a free-plan call is signed with no user token;
  - an oversized activity is refused with 413.
- **Bridge:** the candidate's widget bundle in the jsdom harness signs through the candidate's `sign_preview` (§6).

**After each promotion:**
- `release-check`;
- §2's per-frontend proof over the first hour: no omissions, coverage, no failures to mint;
- for app and console, one signed-in preview on the live host with its network log (§2.3);
- no new 401s, 403s or ERROR lines in the frontend's logs;
- after mcp's promotion: one MCP create, one REST create, and the real-host render (§6);
- the next scheduled canary passes.

### X. Exit

§2's proof for all three frontends, over one canary cycle plus one business day after the last flip; OpenAPI is the only expected `absent` agent.

## 8. Rollback

- **A frontend's flip:** roll back to its revision from before the flip (attestation off). Leniency is on, so that's safe at any time before I6. Targets: console's and mcp's T2 revisions, and app's F0 revision.
- **A language:**
  - While every frontend is off, roll back to the serving revision recorded at its promotion.
  - Once any frontend is on, first turn that frontend's attestation off (roll it back), then the language.
- **Telemetry:** T1 and T2 roll back like any release. The baseline and the proof are lost while they're rolled back, so no flip proceeds without them.
- **The publishes:** no rollback. Fix forward with a new patch version and a lockfile PR.
- None of these steps adds a baseline or floor.

## 9. Decisions taken (owner, 2026-12-12) and residuals

1. **Pins:** inventory before any affected flip; no silent generation loss; incompatible pins are resolved by separately approved retirement or compatibility work (§5.1).
2. **Connection reads:** a signed-in browser check against the staged candidate before promotion; no waiver. A canary window is the alternative, and needs its own approval (§6).
3. **OpenAPI stays off during I4.** It calls the api directly through core (`tasks`, `revise`, `versions`), and registry `:2` doesn't list `openapi-run@`. With attestation on before registration, its requests would be refused. Registering it and turning on its attestation are explicit I6 prerequisites. T2 still covers it, so its traffic can be measured.
4. **Legacy languages:** inventory what's reachable and test the actual rendering paths, L0158 included; fix incompatibilities before the flip (§5.2).
5. **L0013 provenance:** main contains the branch change (`37a130e7`; same `languages/l0013` tree). The shared-kernel differences are still reviewed before release (§4.1).
6. **l0176-view requires `^0.6.2`** before it is published, from reviewed, pinned source (§3).
7. **The app release (F0) is a normal release** with a review of what it carries (§7 F0).
8. **Tester:** one disposable I4 wallet account in a dedicated browser profile, separate from `VERIFY_UID` and the scheduled canary (creation approved 2026-12-12; no override writes approved). The wallet credentials never enter agent logs or evidence, so the owner holds them: the owner creates the browser profile and the wallet, and makes the first sign-in at the serving console's tag URL, which creates the account and tests the wallet path at a tag (§6). The uid recorded, here and in the first override approval, is the authenticated session's (Firebase's `currentUser.uid` in that profile), never an unchecked wallet-address string. A wallet uid today is lowercase hex without `0x`. It is checked read-only against Firebase Auth before it's used. The account holds no connection.
   - **Connection reads:** a narrowly scoped grant on a dedicated non-production connection (owner decision). No such connection exists today. Policy holds three: `Canary` and `Preview` (the system connection), both excluded, and the owner's own `Master`. The grant, its connection and its cleanup are brought for approval before anything is created, as §9.11 proposes.
9. **Candidate sign-in:** at the staged candidate's own URL if existing settings allow it, checked read-only first; no domain change and no canary window approved. The preflight (§6) shows the wallet path allowed and Privy's email path blocked. If the wallet path fails at the tag, the exact host or a bounded canary window comes back for approval.
10. **Telemetry:** bounded labels only, as evidence and never authorization; browser evidence for relay use, server evidence for attestation; one `no-token` event per request sent without identity, written before dispatch (§2).
11. **Proposed, not approved: the connection-read setup.** A view through a connection never runs the program. It serves the recipient's current stored artifact, looked up by `(uid, taskId, connectionId)` under a compatible registry version (`packages/api/src/storage/artifacts.js` `getCurrent`), and has L0176 sign it afresh (`read.js`). An item in the bank isn't enough: the tester needs its own artifact under the new connection, which only an explicit run makes (`POST /compile` with `connectionId` and an idempotency key; data.js: "POST /compile is the explicit run that makes one").
    - **Tester:** uid `(recorded from the authenticated session, §9.8)`. Checked read-only before approval: Firebase Auth has the user, created on the day of the first sign-in, and it holds no connection or grant.
    - **Connection:** a new Learnosity connection labeled `I4 test (non-production)`, owned by the owner's account. The owner creates it in the console with a consumer from the development organisation (no learner data). A new consumer is preferred; otherwise the owner's development consumer, never the canary's (`…J6Wg`) or the system's. The owner then restricts their own use of it to `[{ lang: "0176", fn: "init" }]`, so nothing through it can save.
    - **Grant:** recipient the tester's uid, permissions exactly `[{ lang: "0176", fn: "init" }]` (the implicit, view-safe preview signing; no `save-to-itembank`), `expiresAt` 48 hours after creation.
    - **Fixture preparation (init-only).**
      - Program: a corpus L0176 item with no `save-to-itembank` (no `SAVE_TO_ITEMBANK` node), so its only protected function is the implicit `init`. Its task id is recorded.
      - Run: signed in as the tester, the console runs that task through the new connection (core `compileThroughConnection`: `POST /compile { id, data: {}, connectionId, idempotencyKey }`), against the serving `l0176r`. Overrides are refused through a connection, so none is set.
      - Expected: status 200, with a result and no errors. Policy shows the invocation and admission allowed for the tester under the grant, with required functions `init` only. The broker shows no write receipt for that connection. The api stores one artifact bound to uid = tester, ownerUid = owner, the connection and the task (`artifacts/<invocationId>`, `artifact-heads`), checked read-only for those bindings and nothing else.
    - **Expected successful read** (F-web, and before that against the serving console as a baseline): signed in as the tester, `GET /data?id=<task>&connection=<connectionId>`, through the console's relay at the candidate, returns the stored result with a fresh preview signature. Policy logs the `read` stage allowed for the tester under the grant, with `init` only. The preview renders the item. Data equal to the stored artifact's, ignoring the signature, is the pass. A `missing` or `incompatible` answer means the fixture is gone or stale, and is a failure, not something to rebuild silently.
    - **Use:** only for the connection-read checks, no other program.
    - **Cleanup**, after the last connection-read check or at expiry, whichever comes first. The owner revokes the grant and removes the connection; removal deletes the connection's record, its grants, then its sealed secret.
    - **Cleanup verification**, read-only, recorded without any credential:
      - Policy's database: no `connections/<connectionId>` document, and no grant with that `connectionId`.
      - Broker's database: no `connection-secrets/<connectionId>` document (existence only; its fields are never read).
      - Policy's logs: `connection-create`, `connection-owner-permissions`, `grant-create`, `grant-revoke` and `connection-delete` for that connection, with no refusals.
      - A tester read of the fixture then fails (no connection), and the previous connections (`Canary`, `Preview`, `Master`) are unchanged.
      - The fixture artifact stays: artifacts are immutable (ARTIFACT-01), it holds no credential, and nothing can read it once its connection is gone. Its invocation id is recorded. Deleting it would be a separate production-data approval.

Residuals:
- **mcp's lockfile:** `packages/mcp-server` resolves `l0176-view` 0.1.0 for its native fallback only. L0176 is framed from `l0176r`, so I4 needs no mcp dependency change. A later graffiticode-app PR can bump it.
- **Load:** each frontend instance mints one identity token and reuses it for 10 minutes (`TOKEN_TTL_MS`), and the api verifies it on each request. T1's volume, and the latency of the relayed paths, are recorded in the baseline and in the proof.

## 10. Not in this plan

- I6: leniency removal, `removeEnv`/`forbiddenEnv` for api, Policy and auth, and backfill.
- OpenAPI's registration and attestation.
- Registry `:3`/`:4`.
- Pin retirement itself (§5.1 only identifies what needs it).
- The l0176r floor and I7.
- D-4 activation and the §5b probes.
- The worker and `SAVE_HEADS`.
