# Installation boundary: the backend's half of P5

**Status:** draft, revised after the owner's first review (2026-11-19). Refreshed against main at `6f2d4d5a` on 2026-12-07 (see [Status against main](#status-against-main-2026-12-07)): the inert slices I1 and I5a and the deploy profile binding have shipped. No enforcing slice has started. The owner accepted the refresh's four recommendations and two corrections on 2026-12-07 ([decisions](#decisions-taken-owner-2026-12-07)). The next slice is I2.1 (Policy).

**Owner's review of the first draft (2026-11-19).** Three findings and four decisions, each resolved below:
1. **Broker's shared item resources are isolated** (I-4, "Shared item resources"):
   - the capture counter and the published thumbnail are scoped by installation, and Graffiticode's paths are kept;
   - until that is built, Policy refuses item-scoped work for every other installation.
2. **The strict identity switch covers every protected path** (I-8), not only command routes: `/compile`, `/data` and the bridge too, wherever they allocate, execute or replay.
3. **Internal keys are authorized by route** (I-5). The legacy OAuth and migration routes accept Graffiticode's key only, the inventory included after the seal.

Decisions:
- connections are scoped to the installation that creates them;
- the registry is one pinned Secret Manager document, with coordinated rollout and withdrawal (I-1);
- a request with only a user token counts as Graffiticode only while it is the sole installation; this is enforced mechanically, and an invalid identity is always refused (I-8);
- Broker takes installation context for item resources (I-4).

**Owner's review of the second draft (2026-11-19).** Two findings, each resolved below:
1. **Strict identity is a deployment and rollback guard, not only a code floor** (I-8).
   - Leniency is an explicit environment setting, and strict is the default.
   - At I6 the setting is removed and listed in gc-deploy's `forbiddenEnv` for api, policy and auth.
   - From then on, no revision carrying it can be promoted or rolled back to, whatever its commit. That includes a configuration rollback from the same commit, refused before traffic moves.
2. **Non-Graffiticode item counters get their own collection hierarchy** (I-4). Item ids may contain `:` (`ITEM_ID_RE`), so a prefix inside `item-captures` could collide with a Graffiticode item.
**Spans:** `graffiticode` (this repo: common, api, policy, auth, deploy) and `graffiticode-app` (the frontends' servers).
**Source:** graffiticode-app `docs/installations-plan.md`, P5, "Installation context, carried end to end", and decision D-I3. This plan details it against [`execution-observation-plan.md`](execution-observation-plan.md) (D-3) and [`c5-l0013-commands-plan.md`](c5-l0013-commands-plan.md) (C5a and its order).

## Status against main (2026-12-07)

This section surveys `6f2d4d5a`, 342 commits after the original survey at `78621ec8`. The plan's decisions (I-1 to I-8) still stand. What follows records what has shipped, what changed underneath the plan, and the slice that comes next. Where it disagrees with "Where we start", this section is the current one.

### Shipped

| Slice | PR | Merged | State on main |
| --- | --- | --- | --- |
| I0 | `7b9da3ac`, `159ad4ba` | 2026-11-19 | This plan, with the I5a amendment |
| I1 | #448 (`87500229`) | 2026-11-19 | `packages/common/src/installations.ts`, plus act-as v2 in `act-as.ts`. Inert: nothing outside its specs imports it |
| I5a | #450 (`d6525e76`) | 2026-11-19 | `packages/common/src/installation-auth.ts`. Inert in the same way |
| (P5, D-I4) | #459 (`6cfa87d7`) | 2026-11-20 | gc-deploy binds each frontend revision to its pinned installation profile (`packages/deploy/src/profile.js`, `GC_PROFILE_INSTALLATION`). This is the frontends' side, not an I-slice |

**Not started:** I2, I2b, I3, I4, I5, I6 and I7. Nothing on main reads a registry, attests an installation, or tags a record. The `installation-registry` secret isn't referenced in `deploy.json`. gc-deploy doesn't yet have the registry-version check (I-1) or the `PINNED_SECRETS` writer (decision A). It does have `forbiddenEnv`, which I6 uses.

**The gate has cleared.** I2 waited for C5d activation step 5. C5d activation completed on 2026-12-04, and D4/C5c on 2026-12-07 (#549). The owner's sequence for 2026-12-05 puts the installation boundary after C7, in the order Policy → Broker → API/frontend attestation → auth → strict enforcement, which is I2, I2b, I3/I4, I5, I6. Preparing I2 can overlap C7: C7's code is in the API (`data.js`, the interpreter path), and I2's is in Policy and common.

### What still holds from the original survey

- **Key derivations are unchanged:** `commandIdFor` / `keyDigest` (`policy/src/commands.ts:82-83`), and `idempotency-keys` and `invocation-sequences` (`policy/src/firestore.ts:47-48`, `:79`, `:130-131`). I1's `installationCommandId` and `installationKeyDigest` reproduce them byte for byte for `graffiticode`.
- **The admission binding** is still `{ connectionId, taskId, inputDigest }` (`commands.ts:130`, `:249`).
- **The capability marker mechanism (`ownableBy`)** is unchanged in shape. C5d added `!command.hold`, so `installations: 1` slots in beside `scopes: 1` as I-7 planned.
- **Item resources:** `item-captures/{item}` (`command-records.ts:531`, `firestore.ts:208`); Broker's `{item}.png` and the narrower `ITEM_RE` (`broker/src/gcs.ts:65`, `:99`). Policy's `ITEM_ID_RE` is now defined twice, in `policy/src/item-authority.ts:23` and in common's `installations.ts:32`, with the same pattern. I2 should import common's.
- **Item authority** is still one endpoint (`policy/src/main.ts:95-96`).
- **Auth:** little has changed since `78621ec8` (4 files, the redaction work). `requireInternalAuth` and `requireCleanupAuth` are as I5a describes, and `ACT_AS_CALLERS`' `role` is still parsed and never checked (`auth/src/act-as-config.js:24`).
- **Frontends:** graffiticode-app (`5f27d64`) sends `X-Caller-Identity` to Policy and to act-as, but not to the API. I4 hasn't started.

### What changed underneath the plan

1. **The command bridge is off for both write languages.** `BRIDGE_L0176=off` and `BRIDGE_L0013=off` (`deploy.json:117`, `:190`; `api/src/commands/bridge.js:62`). A `/compile` or `/data` chain that reaches a write is answered from its existing record or refused `bridge-retired`. It no longer allocates a command. I-8 still lists the bridge, because the code path remains and the flag is per environment.
2. **`/data` still allocates invocations.** A connection read (READ-01) calls `POST /v1/invocations` (`api/src/data.js:405-413`), and so does an artifact read (`api/src/read.js:86`). So I-8's "`GET /data` … that reaches the command bridge" is too narrow: `GET /data` with a `connectionId` is protected whether or not a bridge is involved. I-8's mechanical rule, a check where the API asks Policy, already covers this. The wording should say so.
3. **Anonymous commands are unreachable in production but still in the code.** Policy's `allocateCommand` accepts `anonymous: true` from the bridge only (`policy/src/policy.ts:344-351`, subject `anonymous`, `provenance.ts:26`). With both bridges off, no production path sends it. On 2026-12-06 the owner decided that new captures require sign-in. I-3's "the anonymous namespace is per installation" is now a choice between building a namespace no caller uses and refusing anonymous for non-Graffiticode installations (open decision 1).
4. **New Policy records the plan doesn't list.**
   - **Publications** (`publications/{publicationId}`, `policy/src/publications.ts`): `{ publisherUid, ownerUid, connectionId, lang, taskId, artifactInvocationId }`. They are created by `POST /v1/publications` (gateway + user) and viewed by `POST /v1/publications/:id/view` (gateway, no user). A view mints under the publication, never the viewer. A publication should inherit its connection's installation. Whether another installation's frontend may serve a view of it is open (open decision 2).
   - **Holds** (`commands/{id}.hold`, `commands/{id}/holds/{actId}`, `policy/src/holds.ts`). Operator-only, and no Policy route reaches them. They inherit the command's installation and need no check of their own.
   - **Plans** (`plans/{planDigest}`), **admission leases** and **revisions** are keyed by content digest or by language revision. They are operational and shared by design, and need no installation.
   - **Artifacts** (the API's `artifacts/{invocationId}`) are keyed by an invocation, so they inherit its installation.
5. **Token profiles.** Policy now issues six profiles (`policy/src/tokens.ts:97-170`): `invocation`, `session`, `execution`, `replay`, `render` and `admission`. The plan names only the execution token's installation claim (for Broker, I2b). The rule should be: every token that names a record either carries the installation, or is checked against its record's installation wherever it is verified.
   - `execution` and `replay` need the claim, because Broker verifies them without Policy's records.
   - For `invocation`, `session` and `admission`, which Policy verifies itself (`policy.ts:905`, `:1154`, `:1299`, `:1511`, `:1769`), I2 decides per profile between a claim and a record check.
   - `render` is verified by the API (`api/src/render-grant.js`), and reads tasks under its `sub`'s ACLs. Tasks and uids aren't per installation, so it needs no claim for isolation. It can carry one for audit.
6. **Compiler-role routes.** `/v1/snapshot`, `/v1/mint`, `/v1/command-occurrences` and `/v1/command-observations` are called by language servers, which belong to no installation. They take the installation from the session or invocation token's record, never from the compiler. `/v1/preview-session` has **no user and no invocation**: it is the system account's preview signing (L0176), on Graffiticode's system connection. A non-Graffiticode installation has no system connection, so this is refused for it (decision 3). **Policy can't tell which installation a preview came from.** The route receives only the compiler's identity and `{ lang }`. The request reaches it as: frontend → API → L0176's `/compile` (the API's identity, audience `urn:graffiticode:0176`, verified by the kernel's gateway, `languages/l0000/crates/server/src/gateway.rs`) → the kernel's `policy_client.rs:308` → Policy. The refusal therefore needs the API's attested installation carried, authenticated, to Policy through the language server. That is its own slice, I3p (below), gated before I7.
7. **Console routes that list or claim.** `GET /v1/connections`, `GET /v1/shared` and `POST /v1/grants/claim` (claiming pending grants by email hash) must filter by the caller's installation, not only refuse on access. Otherwise one installation lists another's connections, or claims a grant made there. I-4 covers this in principle ("refuses a connection, or a grant, from another installation"). I2.1's tests name these three routes explicitly.
8. **Dead code.** `api/src/l0182-compat-*.js` remains on main, though C4 was retired on 2026-12-03 and nothing in `app.js` wires it. It needs no installation work. It can be deleted separately.
9. **The API's outbound caller identity.** The API already sends `X-Caller-Identity` with audience `urn:graffiticode:0176` on its own compiles to L0176 (`api/src/caller-identity.js`). I3's inbound header is the same name with audience `urn:graffiticode:api`, on the opposite direction. The two must stay separate verifiers with distinct audiences, and I3's tests should include a token minted for `urn:graffiticode:0176` being refused at the API.

### The first remaining slice: I2.1, Policy enforcement for commands, invocations and connections

I2 as tabled below is Policy's whole share. It is large, and it now has more surfaces (items 4–7 above). The proposal is to land it in two Policy slices under one floor milestone. The first:

**I2.1 (policy, common), no behavior change for Graffiticode.**
- **Registry:** Policy mounts `installation-registry:N` (listing only Graffiticode), parses it with I1's `parseInstallationRegistry`, refuses to start on an invalid one, and reports `revision` on its health route. Creating the secret's first version is an operator step before release (not before merge).
- **Attestation intake:** an `installation` field accepted only from the `gateway` role, and absent means Graffiticode (I-3). For `console` routes it comes from the caller's registry entry (I-2). Any other source is ignored. An unknown installation is refused.
- **Tagging and derivation:** new commands, key allocations, invocation sequences, invocations and connections carry `installationTag`. Keys go through `installationKeyDigest` and `installationCommandId`, so Graffiticode's stay byte-identical.
- **Checks:** the binding gains `installation`. `getCommand`, `commandRead`, `allocateRepair`, `reconcile`, materialize, admit, session and lease compare `belongsTo`, and a mismatch reads as `command-not-found`. `accessFor` refuses cross-installation connections and grants. `GET /v1/connections`, `GET /v1/shared` and `POST /v1/grants/claim` filter by installation.
- **Marker:** `installations: 1` on non-Graffiticode command records, and the worker capability in `ownableBy` / `listDue`.
- **Refused for non-Graffiticode until their own slice** (`unavailable`, one reason each): item-scoped intents (`item-scope-unavailable`, as I-4 says) and publications. Anonymous allocation is refused for non-Graffiticode permanently (decision 1).
- **Not enforced here:** preview sessions. Policy alone can't attribute one to an installation (item 6). I3p carries that context, and I7 waits for it. While the registry lists only Graffiticode, every preview session is Graffiticode's, which is correct.
- **Common:** Policy imports `ITEM_ID_RE` from common and drops its own copy.
- **Tests:** the cross-installation suite's key, read, connection and grant cases, plus the three listing/claim routes and the refusals above, against two test installations with the same uid. Also the "Graffiticode keys are unchanged" cases, including the retry of a pre-change save key returning the same command id with zero provider writes.
- **Floor:** Policy `I-installations` at I2.1's merge commit.

The complete slice list after these two, with I3p, is in the Sequencing table.

**I2.1 as built** (2026-12-08, `packages/policy/src/installations.ts`). Choices the plan left open:
- **The attestation** is the header `X-Graffiticode-Installation`. It is read only from a `gateway` caller. Absent, the request is Graffiticode's; present, it must name a registered installation (`installation-unknown`). I3's API sends it.
- **Reads without a user.** `getCommand` and `commandRead` check the installation when the request names a user or carries an attestation. The API's unattested internal reads (sweep, recovery) act on the record.
- **Registration is checked now, against the record.** Every `accessFor` requires the connection's own installation, from its durable tag, to be in the registry Policy runs under. This includes snapshot, mint and execution, whose token binds the connection. Leases refuse, and sweeps skip, a command whose installation isn't registered. The sweep's stores apply that check before the limit, and Firestore's scan pages past what it rejects, so withdrawn commands never fill a sweep ahead of registered work. So withdrawing an installation, or rolling back to a registry that predates it, stops its tokens and its commands with `installation-unknown`. Its records stay unchanged, and the work resumes if it is registered again. Request-driven paths also check that the connection belongs to the installation the request acts for.
- **Console callers.** A console caller's installation comes from the registry's `policy` callers. Under a registry, a caller it doesn't list is refused, even when POLICY_CALLERS still lists it and Graffiticode is the only installation. Only a Policy built without a registry (tests, local runs) reads it as Graffiticode. At startup, every registry caller must be in `POLICY_CALLERS` with the same role.
- **The worker capability** is `installations: 1`, sent like `scopes: 1` (allocation, repair, lease, `commands-due`). Another installation's command carries the marker `installations: 1`.
- **Grants** are tagged with their connection's installation. A claim skips another installation's pending grant and leaves it in place.
- **New reasons:** `connection-installation-mismatch`, `installation-unknown` and `anonymous-not-allowed` (permission); `item-scope-unavailable` (unavailable). The kernel's generated table (`languages/l0000/crates/core/src/failures.json`) is regenerated with them.
- **Deployment.** `deploy.json` mounts `INSTALLATION_REGISTRY` from `installation-registry:1`, and `GET /v1/installations` reports the revision. Until that secret exists (a separate approval), no Policy release from main can start. The floor `I-installations` is added to `deploy.json` after merge, at the merge commit.

**I2.2 (policy)** then adds per-installation item authority, the per-installation capture hierarchy (`installation-item-captures/...`, ready for I2b), publications scoped by their connection's installation, and the token claims from item 5. Publication views are served only through the publishing installation's frontend (decision 2). Policy keeps refusing item-scoped intents for others until Broker's I2b ships.

**I2.2 as built** (2026-12-08). Choices the plan left open:
- **Token claim.** All six profiles accept an optional `ins` claim (`policy/src/tokens.ts`). It is another installation's id and never `graffiticode`, so Graffiticode's tokens carry the same claims as before. Policy issues it from the record's installation, and wherever Policy verifies a token it requires the claim to match that record, read now:
  - the invocation, for `invocation` and `admission` tokens;
  - the command, publication or connection, for `session`, `execution` and `replay` tokens.
- **Refusals.** A token whose claim disagrees with its record is that profile's bad token (`bad-invocation`, `bad-session`, `bad-token`). A record whose installation isn't registered now is `installation-unknown`.
- **Unchanged verifiers.** The API's render verifier and today's Broker don't read `ins`, which verification of unknown claims allows. Broker's use of it is I2b's.
- **Publications.** A publication is tagged with its connection's installation, which must be the publishing installation's. Views and deletes from any other installation read as `publication-not-found`. A view's invocation is the publication's installation's. Untagged publications are Graffiticode's.
- **Capture records.** Every other installation's capture record is at `installation-item-captures/{installation}/items/{item}`, and Graffiticode's stays at `item-captures/{item}`. Policy still refuses item-scoped work for other installations, so only the records layer reaches the new path until I2b.
- **Item authority.** Graffiticode's stays `ITEM_AUTHORITY_URL`/`ITEM_AUTHORITY_AUDIENCE`, and Policy refuses to start unless those equal Graffiticode's registry `itemAuthority`. A missing or empty URL refuses too: it would leave Graffiticode's item work without an authority, which candidate checks don't exercise. Every other installation's is built from its registry entry.
- **New failure reasons:** none.

**I2.2's floor (decision 6).** I2.2 gets its own Policy floor, `I-installations-2`, at its merge commit. A rollback below it would remove its item, publication and token enforcement while the I2.1 floor still allowed it. I-7 lists it, and I7 can't register a second installation until it is installed.

**I2b as built** (2026-12-08). Broker only; Policy is unchanged and still refuses item-scoped work outside Graffiticode:
- **Where the installation comes from.** The execution or replay token's `ins` claim, which Broker's verifier (Policy's `verifyToken`) already checks: absent is Graffiticode, and `graffiticode` spelled out is refused. A payload field naming one is `payload-rejected`.
- **Object names.** Common's `itemObjectName`: `{item}.png` for Graffiticode, `{installation}/{item}.png` for any other. The result URL encodes each path segment, which leaves every existing Graffiticode URL unchanged.
- **Evidence and bindings.** Another installation's evidence carries `installation` beside the object it names, and its receipt binding carries `installation`, so a retry, replay or reopen under another installation's token is `operation-id-reused`. The upload's metadata names it too. Graffiticode's evidence, binding and metadata have exactly the fields they had, so receipts claimed before I2b replay and reconcile as before.
- **Reconciliation.** `POST /v1/reconcile` takes an optional `installation` (another installation's id; absent is Graffiticode, and `graffiticode` spelled out is a 400). Only receipts bound to that installation are reconciled, and an observed receipt whose evidence names another installation than its binding stays `unresolved` (`evidence-format-unknown`). Policy sends the field when it lifts its refusal; until then it reconciles only Graffiticode's.
- **Item ids.** Broker validates with common's `ITEM_ID_RE`, Policy's. Graffiticode items containing `:` or `.` now publish; `/` is still refused, so a Graffiticode object name never contains one.
- **New failure reasons:** none.

**I2b's floor (I-7).** Broker gets its `I-installations` floor at I2b's merge commit, so no Broker release or rollback can return to the narrower pattern and shared object names once Policy relies on them. Policy lifts its item-scope refusal for registered installations, and sends `installation` to reconciliation, only in a later Policy slice, after Broker's enforcing release and this floor are installed.

**Policy after I2b, as built** (2026-12-08). Policy `requires` Broker's `I-installations`, so a Policy release isn't promoted, and `release-check policy` fails, while a reachable Broker is below it:
- **Item work for registered installations.** Policy no longer refuses item-scoped commands, reservations, captures or admission for another installation. They go to that installation's item authority, capture records (`installation-item-captures/...`) and thumbnails (`{installation}/{item}.png`). Anonymous work outside Graffiticode stays refused (decision 1), and so does an older worker (`installations: 1`).
- **Registration, again.** `allocateCommand` and `reconcile` refuse an installation that isn't registered (`installation-unknown`), even with no connection to check. The gateway's attestation and the console's registry entry already refuse one over HTTP.
- **Reconciliation.** Policy names another installation to Broker for both connection and item reconciliation, and Graffiticode's requests are byte for byte as before. An item reconciliation's invocation must be the caller's installation's (`invocation-not-found`).
- **No new floor.** A Policy rollback below this slice refuses item work outside Graffiticode again, which is the safe direction, and is still bounded by `I-installations-2`.
- **New failure reasons:** none. `item-scope-unavailable` is no longer emitted, but stays registered (and in the kernel's table): a Policy rolled back below this slice emits it again.

Neither slice changes anything for Graffiticode. Neither needs an API release: without attestation every gateway call is Graffiticode's, which is today's behavior. Preparing I2.1 can overlap C7 while the production registry lists only Graffiticode. Creating the registry secret is a separate approval, needed before I2.1's release.

### Decisions taken (owner, 2026-12-07)

1. **Anonymous outside Graffiticode is refused.** No per-installation anonymous namespace is built. I-3's anonymous sentence applies only to Graffiticode.
2. **A publication is viewed only through the publishing installation's frontend.** A view attested by any other installation is refused, like a missing publication.
3. **System preview signing is refused outside Graffiticode,** until an installation registers its own system connection. Enforcing this needs I3p (correction 5).
4. **I2 is split** into I2.1 and I2.2.
5. *Correction:* **preview refusal needs authenticated request context.** Policy and common alone can't enforce decision 3, because `/v1/preview-session` sees only the compiler and `lang`. The context propagation is its own slice, I3p, gated before I7.
6. *Correction:* **the completed boundary needs a rollback gate.** I2.1's floor doesn't cover I2.2, so I2.2 gets its own floor (`I-installations-2`), installed before activation.

## Why

Several frontends ("installations") will call this backend. Graffiticode is the only one today; Artcompiler (P6, project `artcompiler-app`) is next. Each has its own users' items, jobs and connections. Registering an installation isolates nothing by itself. Every backend request must carry an **authenticated** installation context, and every check must enforce it, so that one installation can never read, replay, repair or act on another's records. P6 waits until this is deployed.

## Where we start

The survey was taken at `78621ec8`, with the claims below spot-checked.

- **Keys come from `uid` alone.**
  - Command ids: `commandIdFor(uid, key)` is `c:` plus `sha256(JSON.stringify([uid, key]))` (`policy/src/commands.ts:82-83`).
  - Key allocations: `idempotency-keys/{hashId([uid, key])}`.
  - Invocation sequences: `hashId([uid, taskId, connectionId])` (`policy/src/firestore.ts:47-48`).
  - Every anonymous caller shares `uid = "anonymous"`.
- **The admission binding is `{ connectionId, taskId, inputDigest }`** (`commands.ts:126`), plus admission's `planDigest`. No principal beyond the uid, no deadline, no scope digest (D-3 isn't built), and no installation.
- **Reads check the uid, and only when a user is present.**
  - `getCommand` returns `command-not-found` for another user's command (`policy.ts:1136-1146`). With no user, the API's own `gateway` role reads any command.
  - `commandRead` (records, evidence, ledger) checks only the role (`policy.ts:558-598`).
  - `allocateRepair` and `reconcile` compare uids (`policy.ts:394-477`, `2073-2123`).
- **The API knows users, not frontends.**
  - The API keeps only `uid` from auth's `/oauth/verify` (`api/src/auth.js:34-38`).
  - Apart from the sweep route, no request carries a calling service's identity.
  - Policy sees one caller, the API's `gateway` role, for every command.
  - The frontends reach Policy directly only as `console`, for connections and `reconcile`.
- **Connections** (`connections/{id}`: `ownerUid`, `backend`, ...) are checked by `accessFor` (`policy.ts:264-275`), keyed only by owner and grants.
- **Item resources are keyed by item id alone.**
  - Policy's capture counter is `item-captures/{item}` (`policy/src/command-records.ts:41`, `firestore.ts:208`).
  - Broker publishes `{item}.png` in one shared bucket, with the capture sequence in the object's metadata (`broker/src/gcs.ts:99`, `:110-141`).
  - Staging is `{commandId}/{stage}/{occurrenceId}.png`, which installation-distinct command ids already separate.
- **`/compile` and `/data` can allocate.**
  - `GET /data` is among the API's public reads (`api/src/routes/auth.js:8`).
  - A compile, and the data a pipeline resolves, can still enter the command bridge or allocate an invocation (`routes/compile.js`, `commands/bridge.js`): connectionless item-scoped chains run there (C5e).
- **Item authority** is one global endpoint: `ITEM_AUTHORITY_URL` and `_AUDIENCE` (`policy/src/main.ts:95-97`), pointing at the Graffiticode console.
- **Act-as.**
  - Grants are HMAC'd with one shared `ACT_AS_GRANT_SECRET` (`common/src/act-as.ts`).
  - Callers are one `ACT_AS_CALLERS` map. Its `role` is parsed but never checked (`auth/src/act-as-config.js`).
  - The issued token's `act` claim carries no installation.
- **`INTERNAL_API_KEY`** is one shared key, checked only by auth (`auth/src/middleware/internal-auth.js`). Every route behind it accepts any valid key:
  - the legacy OAuth routers (`/oauth-tokens`, `/oauth-clients`, `/oauth-pending`, `/oauth-codes`);
  - `/oauth-migration/v1`, whose inventory stays readable after the seal;
  - `/linked-emails`'s internal routes;
  - `/authenticate/internal/exists`.
- **Service identities already have one verifier:** `createCallerIdentity` (`common/src/caller.ts:54-83`). It checks a Google ID token in `X-Caller-Identity` against a map from email to role. Policy has its own map (`POLICY_CALLERS`, with roles `gateway`, `console`, `compiler` and so on), and so do Broker and act-as.
- **Rollout guards already exist and work.**
  - **Capability markers on records, enforced by `ownableBy`** (`commands.ts:150-154`). A record can require a worker capability (`recording`, `repairs`, `scopes`), and a worker without it fails closed (`worker-unsupported`). `listDue` filters the same way.
  - **Contract minimums** (`POLICY_MIN_CONTRACT_VERSION`).
  - **gc-deploy's floor baselines and cross-service `requires`.**
- **Not built:** runs, save heads (D-2, D-5), service scope (D-3), and any client or installation registry. The only installation concept in this repo so far is auth's OAuth-store migration (`LEGACY_INSTALLATION = "graffiticode"`).

## Decisions

**I-1. One registry, one source.**
- **What it is:** an installation registry, a JSON document in Secret Manager (`installation-registry`, pinned by version like every secret), mounted into api, policy and auth. It holds no secret values, only references to them. Each entry:
  - `id` (`^[a-z][a-z0-9-]{1,62}$`, as in auth's migration routes);
  - `callers`: the service-account emails of that installation's frontend servers, for each of api, policy and act-as, with the role each may hold;
  - `itemAuthority: { url, audience }`;
  - `actAsSecret` and `internalKey`: the names of that installation's own secrets.
- **Who owns what:**
  - `packages/common` owns its schema, its parser and the shared helpers (I-3).
  - Each service reads its pinned version at startup and refuses to start on an invalid one.
  - The operator owns the values.
- **Why one source:** within a document, the parser catches the same caller mapped to two installations, a reference to a missing secret, and a malformed entry. Separate maps in each service can't be checked against each other.
- **Across services, one version.** The parser can't see what other services pinned, so the version is checked where it can be seen:
  - **Revisions.** The document carries a `revision` that only increases. Each service reports the revision it loaded on its health route.
  - **One pinned version.** api, policy and auth must pin the same `installation-registry:N` in `deploy.json`. A check fails `release-check` for any of them while their pinned versions, or the versions their reachable revisions run, differ. It is a gc-deploy check, like `requires`.
  - **Unknown means refused.** Every service refuses an installation it doesn't know, so a service on an older version fails closed rather than misattributing.
- **Adding an installation** is rolled out in this order: Policy, then auth, then the API. The API attests last, so no request reaches a service that doesn't know the installation yet.
- **Withdrawing an installation** goes in the reverse order: the API stops attesting it first, then auth, then Policy. Its records stay tagged and unreachable, and are never reassigned to Graffiticode. Re-adding it under the same id makes them reachable again.

**I-2. The installation comes from a verified service identity, never from a request.**
- **At the API.** A frontend server calls the API with its user's token, as today, and also with `X-Caller-Identity`: a Google ID token for its own service account, with audience `urn:graffiticode:api`. The API verifies it with `createCallerIdentity` against the registry. The verified email names the installation.
- **To Policy.** The API passes the installation as an attested field on its `gateway` calls. Policy accepts the field only from the `gateway` role, and never from request bodies or other roles.
- **Directly at Policy.** For the routes the frontends call themselves (`console`: connections, `reconcile`), the installation comes from the caller's own registry entry.
- **The rule:** nothing in a body, a prompt, or a user's token names an installation.

**I-3. Absent means Graffiticode, everywhere, and Graffiticode's derivation never changes.**
- **Records.** A record without an `installation` field is Graffiticode's. This covers command records, key allocations, invocation sequences, connections, grants, ledger and reconciliation records. The helper `installationOf(record)` (common) applies the rule in one place.
- **Keys.**
  - `graffiticode` keeps today's derivation exactly: `[uid, key]`, `[uid, taskId, connectionId]`. Every key issued before the change finds its record, with no aliases and no rewriting.
  - Every other installation derives from `[installationId, uid, key]`. The JSON arrays have a different length, so the two derivations can't collide.
  - The anonymous namespace is per installation by the same rule.
- **The admission check** also compares the stored installation (absent means `graffiticode`). A non-Graffiticode caller therefore can't reach an unprefixed record even by constructing its key.

**I-4. Enforcement in Policy.**
- **Allocation.** `installation` joins the immutable binding beside `connectionId`, `taskId`, `inputDigest`, and later D-3's scope digest. A key reused under another installation is impossible by derivation. A record whose stored installation disagrees is refused.
- **Reads.**
  - `getCommand`, `commandRead`, evidence, ledger and reconciliation reads need the uid and the installation to match. A mismatch reads as `command-not-found`, keeping FAIL-01's `permission` classification.
  - The API's own unattested reads (sweep, materialize) stay internal and act on the record's installation.
- **Repair, materialize, reconciliation and dispatch** inherit the original's installation and must match the caller's. D-2's dispatch commands, when built, do the same.
- **Connections.**
  - A new connection records the creating installation.
  - `accessFor` refuses a connection, or a grant, from another installation (`connection-installation-mismatch`, `permission`).
  - This is D-I3's default: connections are scoped to the installation that made them.
- **Item authority** asks the registry entry of the record's installation, never one fixed console. Graffiticode's entry is today's `ITEM_AUTHORITY_URL`.
- **Shared item resources.** Item ids are an installation's own, so two installations can use the same one. Everything keyed by an item is scoped by installation:
  - Policy's capture counter, `item-captures/{item}`, plus any per-item rate limit and reservation;
  - Broker's published thumbnail, `{item}.png`, and the evidence that names it.

  Graffiticode keeps today's names, by I-3. Every other installation's records live in a separate hierarchy, never inside Graffiticode's namespace:
  - **Policy:** `installation-item-captures/{installation}/items/{item}`, and the same shape for any other per-item record. A prefix inside `item-captures` would collide, because item ids may contain `:` (`ITEM_ID_RE` is `^[A-Za-z0-9_:.-]{1,200}$`). Graffiticode's item `artcompiler:example` and Artcompiler's item `example` would both be `item-captures/artcompiler:example`.
  - **Broker:** `{installation}/{item}.png`. A Graffiticode object name, `{item}.png`, never contains `/`, and every other installation's always does, so they can't collide.
  - **Item ids must be validated the same way everywhere.** Today Broker checks items against a narrower pattern, `^[A-Za-z0-9_-]{1,128}$` (`broker/src/gcs.ts:65`), than Policy's `ITEM_ID_RE`. So Broker refuses to publish an item Policy authorizes, such as one containing `:` or `.`. I2b makes both use one shared pattern from `packages/common`: Policy's, which excludes `/` and so keeps every object name slash-free.
  - **Where Broker gets the installation:** from Policy's signed execution token, which gains an installation claim. Never from the payload or the compiler. The evidence records the object it wrote, so reconciliation and repair read the right one.
  - **The console's thumbnail base** is per installation already (the profile's `hosts.thumbnails`).
  - **Until Broker's slice is released,** Policy refuses item-scoped intents (`snap`, `gcs.put-thumbnail`) for any installation other than Graffiticode (`item-scope-unavailable`, `unavailable`). The capability is off, not shared.
- **D-5's runs and save heads**, when built, carry the installation in the same binding, and are keyed so installations never share a head. This plan only fixes the rule; D-2 and D-5 implement it.

**I-5. Act-as and internal credentials are per installation.**
- **Grants.**
  - A grant gains an installation: format `act-as.v2`, with field `i`.
  - Each installation signs with its own secret (`actAsSecret`).
  - Auth refuses a grant whose installation isn't the presenting caller's.
  - The issued token's `act` claim carries the installation, and the API refuses a request whose `act` installation disagrees with its attested one.
  - `act-as.v1` grants are accepted only from Graffiticode's callers, under Graffiticode's secret, until every Graffiticode producer sends v2.
- **Internal keys are authorized by route.** Auth accepts a key per installation (`internalKey`) and knows whose each key is. A key's owner decides only what that key may reach, and each route lists its installations:
  - **Graffiticode only:**
    - the legacy OAuth routers (`/oauth-tokens`, `/oauth-clients`, `/oauth-pending`, `/oauth-codes`);
    - every `/oauth-migration/v1` route, the inventory included, before and after the seal;
    - `/v1/refresh-tokens/clean-expired`'s internal-key fallback (its own `CLEANUP_API_KEY` is unchanged, [I5a](#i5a-auths-preparation-inert)).

    These hold Graffiticode's legacy records or auth's own maintenance, and no other installation ever has any there.
  - **Granted explicitly:** every other internal route (`/linked-emails` internal, `/authenticate/internal/exists`, and any later one) is reachable only by the installations its entry in the registry grants. A route with no grant for an installation refuses its key (403), as if the key were wrong.
  - `INTERNAL_API_KEY` stays Graffiticode's. Auth's authenticator only skips user-token parsing for internal-key requests (`auth/src/routes/auth.js:10`). Authorization stays with each route, which now checks the key's installation too.

**I-6. Untagged records: the rule first, then an optional backfill.**
- **The rule needs no backfill.** I-3 makes an untagged record Graffiticode's, invisible to every other installation, before and after any backfill.
- **The backfill** sets `installation: "graffiticode"` on untagged records, so the rule's fallback can be removed later. It is:
  - idempotent;
  - verified by counts before and after, for each collection;
  - run only once every writer tags (I-7).

  Until then, removing the fallback is out of scope.

**I-7. Rollout guard and floors (D-3's mechanism).**
- **Marker.** A command record of a non-Graffiticode installation carries a required-capability marker, `installations: 1`. Workers declare the capability, and `ownableBy` and `listDue` refuse it to workers without it (`worker-unsupported`), exactly as `scopes: 1` works today. Graffiticode records carry no marker, so an older worker handles them as it does today.
- **Floors.** Each enforcing service gets a floor baseline, `I-installations`, at its enforcing release's merge commit:
  - Policy, twice: `I-installations` at I2.1 and `I-installations-2` at I2.2, so no rollback removes I2.2's item, publication and token enforcement;
  - the API (I3);
  - Broker, for item resources (I2b);
  - the preview context path (I3p): the API, the L0000 kernel's release in L0176, and Policy;
  - auth, for act-as v2.

  `requires` makes the API depend on Policy's milestone. A rollback below a floor is refused.
- **The registry holds only Graffiticode** until every floor is installed and `release-check` passes for every enforcing service. Adding a second installation's entry is the activation step (I7).

**I-8. Strict identity covers every protected path.**
- **Protected means:** anything that can allocate an invocation or a command, execute, replay, repair, materialize or reconcile, or read non-public evidence. That includes:
  - `POST /command` and its routes;
  - `POST /compile`;
  - `GET /data` and any pipeline compile that reaches the command bridge;
  - the bridge itself;
  - connection writes.

  The check sits where the API asks Policy for any of these (`allocate`, repair, materialize, admission and the bridge's `runCommand`), not on route names. So a new entry point can't miss it.
- **Public reads stay exempt:** a public task, its form, a language asset, and a compile that allocates nothing. They serve only public content, as today.
- **A supplied identity that fails verification is always refused** (`unauthenticated`), on every route, public or not, and never downgraded to anonymous or to Graffiticode.
- **No identity at all** on a protected path is read as Graffiticode only while the service runs with an explicit leniency setting, `INSTALLATION_IDENTITY_LENIENT=1`, set in `deploy.json` only for I3–I6. Without it, strict is the default.
- **Three guards keep leniency from coming back:**
  1. **At startup.** A service refuses to start with leniency set and a registry listing more than Graffiticode.
  2. **At deploy.** At I6, the setting goes into `removeEnv` and into `forbiddenEnv` for api, policy and auth. gc-deploy then refuses, with no override and whatever the commit:
     - to promote a candidate carrying it, inherited or set;
     - to roll back to any revision that carries it;
     - and `release-check` fails while one is reachable.

     So restoring an I3-era configuration is refused before traffic moves, even from the same commit (`packages/deploy/README.md`, `forbiddenEnv`).
  3. **Older registry versions fail closed.** A revision of the same commit that pins an older registry has no leniency setting, so it stays strict. It doesn't know a newer installation, so it refuses that installation's requests rather than reading them as Graffiticode's.

  The registry is registered for a second installation (I7) only after I6's guard is in `deploy.json` and `release-check` passes.

## Sequencing

This fits the backend's existing order. It doesn't disturb C5:
- C5d's staged drive and activation change Policy's command allocation. The boundary's Policy slices (I2) land after C5d activation step 5. Until then, only the inert slices (I1, I5a) and documentation proceed. *(2026-12-07: that gate has cleared; see [Status against main](#status-against-main-2026-12-07).)*
- D-3 (W1) builds on the registry. Its "registered client identity" is the installation's registered caller (I-2). So the boundary's I1–I3 come before D-3's scope work, as W1's first step, and D-3's binding adds the scope digest beside the installation.

| Slice | Repo | Contents | Behavior change | Gate |
| --- | --- | --- | --- | --- |
| I0 | this repo | This plan. [`execution-observation-plan.md`](execution-observation-plan.md) now cross-references it: D-3's issuer is the installation's registered caller, and W1 starts with I1–I3 | none | owner's review |
| I1 | common | Registry schema and parser, `installationOf`, installation-aware key helpers (Graffiticode's unchanged), act-as v2 types | none (inert) | unit tests: v1 and Graffiticode derivations byte-identical |
| I2.1 | policy, common | Registry mount, gateway attestation intake, tagging and derivation, command, invocation and connection checks (lists and claims included), the `installations` marker and worker capability. Item-scoped intents and publications refused for others. Anonymous refused for others. The registry lists only Graffiticode ([I2.1](#the-first-remaining-slice-i21-policy-enforcement-for-commands-invocations-and-connections)) | none for Graffiticode (proved below) | Policy floor `I-installations`; the cross-installation suite (below), run against two installations in tests; the registry secret's creation approved before release |
| I2.2 | policy | Item authority and capture records per installation, publications scoped to the publishing installation, installation claims in the token profiles that need them (execution and replay at least) | none for Graffiticode | Policy floor `I-installations-2`; the item, publication and token tests |
| I2b | broker | Object names and evidence per installation, from the token's claim (Graffiticode's unchanged). Item validation aligned with Policy's on one shared pattern (common). Policy then allows item-scoped intents for registered installations | Graffiticode items with `:` or `.` become publishable | Broker floor; the same-item and collision tests (below) |
| I3 | api | Verify `X-Caller-Identity` against the registry, attest the installation to Policy, check `act` against it. A user-token-only request is treated as Graffiticode **while the registry lists only Graffiticode** | none | API floor plus `requires` |
| I3p | api, languages/l0000 (kernel), l0176, policy | Preview context: the attested installation reaches `/v1/preview-session`, authenticated end to end, never from the compiler or a request body. Policy then refuses system preview signing for any installation but Graffiticode. Design to settle in the slice; one candidate is a short-lived Policy-minted preview-context token, requested by the API under its attestation, forwarded by L0176 and verified by Policy. Pinned L0176 revisions that don't forward it are read as Graffiticode only while leniency lasts | none for Graffiticode | the API, kernel/L0176 and Policy floors; a test that a preview attested as B is refused, and that context in a body or from the compiler is ignored |
| I4 | graffiticode-app | The console, MCP, REST and app servers send `X-Caller-Identity` to the API (core's `identityToken`); their accounts are entered in the registry | none | the frontends' baseline; API logs show every command request attested |
| I5a | common, auth | Unused helpers and their tests: credential loading, route authorization, grant compatibility ([I5a](#i5a-auths-preparation-inert)) | none (inert) | unit tests; nothing outside the specs imports them |
| I5 | auth | act-as v2; internal keys per installation, authorized by route (legacy OAuth and migration Graffiticode-only); v1 is Graffiticode's only | none for Graffiticode | auth floor; the internal-key tests (below) |
| I6 | operator | Backfill (I-6). Remove `INSTALLATION_IDENTITY_LENIENT` and add it to `removeEnv` and `forbiddenEnv` for api, policy and auth, then release them: every protected path (I-8), `/compile` and `/data` included, refuses a missing identity | the switch | backfill counts; `release-check` on every enforcing service (no lenient revision reachable); the registry check (I-1); the strict-identity and configuration-rollback tests (below) |
| I7 | operator | Register the second installation (P6) | Artcompiler can call | everything above deployed, I2.2's and I3p's floors included; P6's own gate |

## I5a: auth's preparation (inert)

*Amendment, 2026-11-19.* I5 changes auth's startup, its internal routes and the tokens it issues, so it waits with the other enforcing slices. I5a lands now. Like I1, nothing outside its specs imports it.

### What auth has today

**Internal key.** `requireInternalAuth` accepts `INTERNAL_API_KEY` on these routes:
- the legacy OAuth routers: `/oauth-tokens`, `/oauth-clients`, `/oauth-pending`, `/oauth-codes`;
- `/oauth-migration/v1`;
- `/linked-emails/internal*`;
- `/authenticate/internal/exists/:address`;
- `/v1/refresh-tokens/clean-expired`. `requireCleanupAuth` takes `CLEANUP_API_KEY`, but falls back to the internal key when the cleanup key's header is absent. I-5's list missed this route.

**Act-as.** `/internal/act-as` takes no internal key: it checks the caller identity against `ACT_AS_CALLERS` and a v1 grant under `ACT_AS_GRANT_SECRET`. The token it issues carries `act: { sub, purpose, subject }`.

**The API.** `/oauth/verify` returns the whole token, `act` included. The API keeps only `uid` (`api/src/auth.js`), so an act-as token is accepted wherever a user token is.

### What I5a adds (unused)

1. **Rotation in the registry** (common, a change to I1's parser; decision B). An entry may carry `internalKeyPrevious`.
   - **Allowed:** the same secret name as that entry's `internalKey`, at a different version. Nothing else may share a name.
   - **Still refused:** a name reused across installations, or across credential purposes (an act-as secret and an internal key).
2. **Credential loading** (common). `loadInstallationCredentials(registry, resolve)` takes each entry's `actAsSecret`, `internalKey` and `internalKeyPrevious` references, resolves them to values, and returns a frozen, null-prototype map from installation to credentials. Startup must refuse when:
   - a reference doesn't resolve;
   - an act-as secret is shorter than 32 characters;
   - any two loaded values are equal: across installations, across purposes, or a current and a previous key. Distinct names don't guarantee distinct values, and a shared value would make a key's owner ambiguous.

   `resolve` turns a pinned reference into its value. In I5a it is injected; the production adapter is I5's (decision A). `internalKeyOwner(credentials, presented)` compares a presented key, in constant time, against every installation's current and previous keys. It compares every key, not stopping at the first match, and returns the owner or null.
3. **Route authorization** (common). Auth's internal routes are listed once by id:
   - **Graffiticode only:** `oauth-tokens`, `oauth-clients`, `oauth-pending`, `oauth-codes`, `oauth-migration` and `refresh-tokens-cleanup`;
   - **Grantable:** `linked-emails` and `authenticate-exists`, as I1's parser already allows.

   `internalRouteAllows(registry, route, installation)` answers yes for Graffiticode on the Graffiticode-only routes, and on a grantable route only when the installation's entry grants it. It answers no for an unknown route. To leave Graffiticode's behavior unchanged, its registry entry must grant both grantable routes.
4. **Grant compatibility** (common). `verifyPresentedActAsGrant({ credentials, caller, token, expect })`.
   - **`caller`** is the authenticated result of `createCallerIdentity`, configured with `registryCallers(registry, "actAs")`: a verified service identity carrying its installation. It is never an entry chosen from request data.
   - **Version.** The token's unverified payload selects the version: a `v2` grant carries `i`, and a v1 grant doesn't. The signature is then verified under that version's MAC domain. Since the domains differ, picking the wrong version only fails.
   - **v2.** Verified with the presenting caller's installation's secret, and `i` must equal that installation (`installation-mismatch`).
   - **v1.** Accepted only when the presenting caller is Graffiticode's, under Graffiticode's secret. Any other caller gets `v1-not-accepted`.
   - **The result** names the installation, for the `act` claim I5 will issue.
5. **Tests** (unit only), for each item above:
   - rotation:
     - a current and a previous version of one name are accepted for one installation's internal key;
     - that name is refused across installations or purposes;
     - during rotation, both keys resolve to their owner;
     - once the previous reference is removed, the old key resolves to nobody;
   - credentials: equal values (across installations, across purposes, current and previous), a short secret, an unresolved reference;
   - keys: owner lookup, and that every key is compared;
   - routes: every route id against Graffiticode, a granted installation and an ungranted one;
   - grants: v1 and v2 from each installation's caller, a v2 grant under the wrong secret or naming the wrong installation, and v1 from a non-Graffiticode caller.

### What waits for I5 (after C5d activation step 5)

- **Startup:** auth mounts the pinned registry, refuses an invalid one, loads credentials, and checks `identityLeniency`.
- **Startup, the production resolver (decision A).**
  - gc-deploy owns `PINNED_SECRETS`: on every release it writes the variable from `deploy.json`'s `secrets`, overwriting any value already present.
  - Before promotion, it verifies the map against the candidate revision's actual secret mounts.
  - A user-supplied or stale value never establishes a binding: a mismatch refuses the candidate.
- **Routing:**
  - `requireInternalAuth` is replaced by a per-route check: `internalKeyOwner`, then `internalRouteAllows`. A key that is valid but not authorized for the route is refused with 403.
  - The cleanup route keeps today's precedence. A request carrying `X-Cleanup-API-Key` is judged by that header alone, so an invalid cleanup key fails even when a valid internal key accompanies it. Only a request without that header falls back to the internal key, and now only to Graffiticode's.
- **Issuance:**
  - `/internal/act-as` takes its callers from the registry, replacing `ACT_AS_CALLERS`, and verifies with `verifyPresentedActAsGrant`;
  - the issued token's `act` claim gains `installation`;
  - the auth floor `I-installations`.
- **The API, coordinated (I3):** the API keeps `act` from `/oauth/verify` and refuses a request whose `act.installation` disagrees with its attested installation. An `act` without an installation, issued before I5 within its 5-minute lifetime, is Graffiticode's (I-3). Auth may issue the claim before the API reads it, because only Graffiticode is registered until I7. A second installation is registered only after both I3 and I5 are deployed.

### Decisions taken (owner, 2026-11-19)

- **A. How a reference becomes a value.** Cloud Run exposes secrets as environment variables, which don't carry their reference, so gc-deploy writes `PINNED_SECRETS`: a non-secret JSON map from variable to pinned reference. gc-deploy alone owns the variable, overwrites it on every release, and verifies it against the candidate revision's actual secret mounts. A user-supplied or stale value never establishes a binding, and the loader refuses a reference the service doesn't pin. The production adapter lands with I5. I5a's resolver is injected.
- **B. Rotating an installation's internal key.** An optional `internalKeyPrevious` per entry replaces Graffiticode's `INTERNAL_API_KEY_PREVIOUS`. It may share its name with that entry's `internalKey` at another version. Reuse across installations or purposes, and equal resolved values, stay refused. Both keys work during a rotation, and removing the previous reference stops accepting the old key.
- **C. The cleanup route.** Its internal-key fallback is Graffiticode-only from I5, and today's header precedence is kept: an invalid cleanup header fails even with a valid internal key. Removing the fallback entirely is a separate cleanup.

## Cross-installation rejection tests

These run in Policy's and the API's suites against two registered test installations, A and B, with the **same uid**.

- **Keys:** the same idempotency key in A and in B yields two commands with different ids. A's command can't be allocated from B, even by constructing its id.
- **Reads:** B's `GET /command/:id`, evidence, ledger and reconciliation reads of A's command all return `command-not-found` (`permission`). So do B's replay, repair, materialize, reconciliation and (later) dispatch of A's command.
- **Connections:** A's connection is refused in B, and so is a grant made in A.
- **Item authority:** callbacks for A's records reach A's endpoint only, and B's reach B's.
- **No namespace collision:** Graffiticode's item `B:example` and B's item `example` keep separate counters and separate thumbnails, and neither one's capture reads or advances the other's. Both publish; this needs I2b's aligned validation, because Broker's current pattern refuses `B:example`.
- **The same uid and the same item id in A and B:**
  - captures keep separate counters and publish separate objects;
  - B's capture never overwrites, advances or reconciles A's thumbnail;
  - each one's evidence names its own object.

  Before I2b, B's item-scoped intent is refused (`item-scope-unavailable`) and nothing is written.
- **Act-as:** a grant from A is refused when presented by B's caller, or signed with B's secret. A token whose `act` installation is A is refused on a B-attested request.
- **Attestation:**
  - an installation named in a body, a header from a non-`gateway` role, or a user token is ignored;
  - an unregistered caller gets no installation;
  - **after I6, every protected path refuses a request with no identity:** `POST /command`, `POST /compile` reaching an allocation, and `GET /data` reaching the bridge. A public read with no identity still serves public content;
  - **a supplied identity that's invalid** (wrong audience, unregistered email, unverified, expired) is refused on all of those paths and on public reads, before and after I6;
  - a service with `INSTALLATION_IDENTITY_LENIENT` and a registry listing a second installation refuses to start;
  - **configuration rollback, from the same commit** (gc-deploy's tests, with recorded service state): after I6, a rollback to a revision of the current commit that still carries `INSTALLATION_IDENTITY_LENIENT` is refused before traffic moves, with no override. So is promoting a candidate that inherited it. `release-check` fails while such a revision is reachable. A revision of the same commit pinned to an older registry stays strict, and refuses the newer installation's requests.
- **Internal keys:**
  - B's key is refused (403) by every legacy OAuth route and every `/oauth-migration/v1` route, the inventory included, both before and after the seal;
  - B's key is refused by any internal route the registry doesn't grant it;
  - Graffiticode's key still works where it does today, `/v1/refresh-tokens/clean-expired`'s fallback included;
  - a v1 grant presented by a non-Graffiticode caller is refused (I5a);
  - B's key is refused by the cleanup route's fallback, and an invalid `X-Cleanup-API-Key` fails even beside a valid internal key;
  - during a rotation, the current and previous keys both work, and removing the previous reference stops accepting the old one.
- **The registry across services:** `release-check` fails while api, policy and auth pin different registry versions. A service that doesn't know an installation refuses it.
- **Untagged records:** a record written before the change is readable and replayable by Graffiticode, and invisible to B, before and after the backfill.
- **Graffiticode keys are unchanged:** retrying a save key issued before the change returns the same command id and the same protocol (`legacy` or `command`), with zero provider writes. This covers a completed save, a failed one (retried only through its own path), and a queued `connection_write`.
- **Rollout:** an older worker fails closed on a B record (`worker-unsupported`), and a rollback below `I-installations`, or below `I-installations-2`, is refused.
- **Preview context (I3p):** a system preview attested as B is refused, Graffiticode's still signs, and an installation named by the compiler or in a body is ignored.
- **Anonymous and publications (decisions 1, 2):** an anonymous allocation attested as B is refused; B's view of A's publication is refused as `publication-not-found`.

## Rollback

- **Before I6**, every slice can be rolled back by its receipt, down to its floor. While the registry lists only Graffiticode, nothing untagged-dependent has changed.
- **After a second installation is registered (I7)**, two guards refuse a rollback before traffic moves:
  - **Below a floor** (`I-installations`, `I-installations-2`, or the API, Broker, I3p and auth floors): older code would serve B's records as Graffiticode's, or drop I2.2's item, publication and token checks.
  - **To a configuration that carries `INSTALLATION_IDENTITY_LENIENT`,** whatever its commit (`forbiddenEnv`, I-8). Rolling back to the same commit with an older registry stays strict, and only refuses the installations it doesn't know.
- **To withdraw an installation,** remove it from the registry. Its records stay tagged and unreachable, never reassigned to Graffiticode.

## Decisions taken (owner, 2026-11-19)

1. **Connections:** scoped to the installation that creates them (I-4).
2. **Registry:** one pinned Secret Manager document. Rollout is coordinated by revision, with one pinned version across services checked by `release-check`, adding in the order Policy, auth, API, and withdrawing in reverse (I-1).
3. **Requests with only a user token:** they count as Graffiticode only while it is the sole installation. Every protected path is closed before another installation is registered. Three guards enforce it: startup refuses leniency with a second installation, gc-deploy's `forbiddenEnv` refuses any lenient revision on release and rollback whatever its commit, and an older registry stays strict. A supplied invalid identity is always refused (I-8).
4. **Broker:** it takes installation context for item resources (I-4, I2b). Until then, item-scoped capabilities are off for other installations.
