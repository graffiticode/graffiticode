# D-3 activation proposal: service runtimes, registry `:3`, floors and the flag

**Status:** proposal, with the owner's decisions of 2026-12-09 recorded below. No production change is approved by it. Each step (the service account and its IAM, the registry revision, the floors, each flag release) needs its own approval, and every `deploy.json` change is coordinated with the installation boundary's session. It applies [the D-3 contract](service-scope-contract.md) to production as it stands after the 2026-12-09 releases.

## The owner's decisions (2026-12-09)

1. **A dedicated `jobs-run@`.** No existing relay or proxy account gets `serviceRuntime`. A separate name isn't enough: the IAM design (§1) must keep those accounts, and anything else, from impersonating `jobs-run@`.
2. **Production steps 0–2 wait for the W6 worker.** The worker and its IAM design are prepared now, but the account, registry `:3` and the floors aren't put into production for an identity nothing uses. Three registry rollout releases for an unused identity are avoided.
   - **D-4 proceeds with D-3 inert.** Activation must come before the first M1 write, not before D-4: activation needs the W6 worker, which is part of M1, and requiring activation before D-4 would make a dependency cycle.
3. **Floors need no identical-code release.** It's enough that the floor configuration is merged and adopted by every release operator, and that Policy's and the API's release-checks pass. Every later release and rollback uses that configuration. The contract's wording is updated to match.
4. **The API flag first, then Policy's,** as separately approved releases. The stage with the API on and Policy off captures:
   - the paired identity probes;
   - evidence that Policy received the verified request;
   - confirmation that nothing was allocated.
5. **No verified-arrival logging for D-3.** The probes and, later, the stored issuer provide the evidence.

## Where D-3 stands

The inert halves are live, and `SERVICE_SCOPES` is unset everywhere:

| Service | Serving | From | Registry | D-3 |
|---|---|---|---|---|
| Policy | `policy-rmxgfnjcj-6c6357` | `9bfc1b40` | `:2` | #582 (`4be1e8e1`): meets `D-3-code` |
| API | `api-rmxgig224-a80e75` | `a76ccc15` | `:2` | #585 (`b783c32a`), and `requires` Policy's `D-3-code` (#587) |
| Auth | `auth-rmxgggqb9-88508d` | `a76ccc15` | `:2` | reads the registry only |

- `release-check` passes for all three, and every older tag is retired.
- The API candidate checks passed before promotion:
  - version 2 refused (400, `detail.version` `"2"`, no version header);
  - a command or repair with a deadline refused `service-scopes-disabled` (403);
  - `evidence=bogus` refused (400).
- After promotion, the first sweep asked Policy for due commands with `serviceScopes=1` and got 200.
- Evidence: `.gc-deploy/evidence/i5-{policy,auth,api}-2/` in the release checkout.
- **Recovery is forward-only for all three.**
  - **Policy:** held at `D-3-code` by the API's requirement, with no override.
  - **Auth:** held by its `I-auth-installations` floor.
  - **API:** forward-only is the chosen operating policy, not a technical limit.
    - Retiring the old tag didn't remove the rollback target: `rollback` uses the receipt's previous traffic, and the previous revision (`api-rmxf7a0cf-b48721`, on `:1`) still exists.
    - The `D-3-scopes` floor at `b783c32a` (step 2) becomes the technical guard against rolling the API back below D-3.

## 1. The runtime identities

### Who may issue a scope today: nobody

Registry `:2` lists one installation, `graffiticode`:

| Section | Account | Role | `serviceRuntime` |
|---|---|---|---|
| `callers.api` | `app-run@graffiticode-app.iam.gserviceaccount.com` | `frontend` | no |
| `callers.api` | `console-run@graffiticode-app.iam.gserviceaccount.com` | `frontend` | no |
| `callers.api` | `mcp-run@graffiticode-app.iam.gserviceaccount.com` | `frontend` | no |
| `callers.policy` | `console-run@graffiticode-app.iam.gserviceaccount.com` | `console` | n/a |
| `callers.actAs` | `console-run@graffiticode-app.iam.gserviceaccount.com` | `console` | n/a |

`openapi-run@` (the REST proxy) isn't an API caller at all.

### None of these may become a runtime

Each of those accounts runs a frontend that relays or forwards user requests:
- the console's attesting View relay (I4);
- the app;
- the MCP protocol adapter.

The contract keeps a runtime separate from any relay or proxy, so that a server forwarding user bodies can never issue a scope. So **none of `app-run@`, `console-run@`, `mcp-run@` or `openapi-run@` is marked `serviceRuntime`**.

Today, service-job steps run inside the MCP server (`graffiticode-app` `packages/mcp-server/src/service-tools.ts` → `core/src/service-runner.ts`), as `mcp-run@`. Those steps are write-free generations (external outcome `not_requested`), so nothing that runs today needs a scope.

### Proposed: one new runtime identity

| Account | Project | Registry entry (`:3`) | Runs |
|---|---|---|---|
| `jobs-run@graffiticode-app.iam.gserviceaccount.com` | `graffiticode-app` | `callers.api["jobs-run@…"] = { "role": "frontend", "serviceRuntime": true }` | The service-job worker for M1's write half (W6), and nothing else |

- **The account:**
  - it's new, created by the operator per `graffiticode-app` `docs/gcp-bootstrap.md`, with no other role;
  - it never runs an adapter, a relay or the console;
  - it isn't added to `callers.policy` or `callers.actAs`;
  - its name is the one common's registry example already uses (`common/src/installations.ts:129`).
- **The worker sends `X-Caller-Identity`** (core's `identityToken`, audience `urn:graffiticode:api`) on every API request. It sends a `serviceScope` and `deadline` only on the scoped steps M1 builds.
- **Every other frontend account stays exactly as in `:2`.**

**Timing (decision 2):** that worker doesn't exist yet; M1's W6 write half builds it. Its design and the IAM below are prepared now. Steps 0–2 go to production only once the worker is ready, and the flag (step 3) before the first M1 write.

### IAM: only the `jobs-run@` worker can be `jobs-run@`

The API accepts whoever presents a Google ID token for `jobs-run@` with audience `urn:graffiticode:api`. So the guard is every path that can produce such a token. For a service account, those are:
- running code as it (the metadata server: a Cloud Run service deployed with it);
- the IAM Credentials API (`generateIdToken`, `signJwt`, `generateAccessToken`, `implicitDelegation`);
- a user-managed key.

**Today's paths in `graffiticode-app`** (read-only check, 2026-12-09):

| Grant | Effect on a new `jobs-run@` |
|---|---|
| `firebase-adminsdk-5zize@` has **project-level** `roles/iam.serviceAccountTokenCreator`, and has a user-managed key (created 2025-08-08). Operator scripts load a key file (`GRAFFITICODE_APP_CREDENTIALS`) | Anyone holding that key could mint `jobs-run@` ID tokens |
| The legacy Cloud Build account (`290218862769@cloudbuild…`) has **project-level** `roles/iam.serviceAccountUser` and `roles/run.admin` | A build under it could deploy any code as `jobs-run@` |
| `console-run@`, `mcp-run@`, `app-run@`, `openapi-run@` and `static-run@` | No impersonation roles, at project or account level. (`console-run@` lets `canary-run@graffiticode` and the owner mint its own OIDC tokens; that's not relevant to `jobs-run@`) |
| Project owners | Inherent; outside this design |

**The design:**
1. **Created with no roles and no keys.** Key creation is refused for it: an org or project policy (`iam.disableServiceAccountKeyCreation`), or failing that a deny policy on `iam.serviceAccountKeys.create`. A key list that is always empty is checked before and after each step.
2. **An IAM deny policy covering `jobs-run@`.** It denies `iam.serviceAccounts.getOpenIdToken`, `getAccessToken`, `signJwt`, `signBlob`, `implicitDelegation` and `actAs` to every principal except:
   - `jobs-run@` itself (its own metadata-server tokens);
   - the reviewed deploy identity, for `actAs` only.
   
   A deny policy overrides the project-level grants above without changing them, so the `firebase-adminsdk` and legacy Cloud Build grants can't reach `jobs-run@` even before they're cleaned up.
   - **To confirm in the design review:** deny policies attach to the project, folder or organization, not to the service account. Whether one can target `jobs-run@` alone (by a resource tag condition, or as a dedicated project's policy) and cover each of these permissions hasn't been verified.
   - **If it can't,** the cleanup in item 5 becomes a prerequisite for step 0 instead of a recommendation.
3. **Only the reviewed release pipeline may deploy as `jobs-run@`.** `deploy-build@` (gc-deploy's build identity) gets `roles/iam.serviceAccountUser` on `jobs-run@` alone, not at project level, and it's the only principal excepted from the `actAs` denial. No runtime account (`console-run@`, `mcp-run@`, `app-run@`, `openapi-run@`, `static-run@`) is granted anything on it.
4. **The worker isn't a relay.**
   - It's its own Cloud Run service with ingress `internal`.
   - Only the queue's and scheduler's invoker identity may invoke it, and that's a separate account, never `jobs-run@`. Cloud Tasks' OIDC token for a target needs `actAs` on its identity, so the enqueuers (`mcp-run@`, `openapi-run@`) never enqueue *as* `jobs-run@`.
   - It serves no user-facing route, and it reads job state from Firestore rather than taking a request body as instructions.
5. **Recommended cleanup, separately approved.** These aren't D-3 prerequisites once item 2 is in place:
   - remove the project-level `serviceAccountTokenCreator` from `firebase-adminsdk-5zize@`, or narrow it to the accounts it needs;
   - retire its user-managed key;
   - remove the legacy Cloud Build account's project-level `serviceAccountUser` and `run.admin`.
6. **Verified before stage 3a, and recorded:**
   - `get-iam-policy` on `jobs-run@` and the project;
   - the deny policy's text;
   - an empty user-managed key list;
   - a negative check: `generateIdToken` for `jobs-run@`, attempted as `mcp-run@` and with the `firebase-adminsdk` key, is refused `PERMISSION_DENIED`.

## 2. Evidence for the two preconditions

### Every registry reader parses `serviceRuntime`

- **Readers:** `deploy.json` mounts `INSTALLATION_REGISTRY` only on policy, auth and the API (the I-1 agreement). The broker, the languages and the `graffiticode-app` frontends don't read it.
- **One parser:** all three parse through common's `parseInstallationRegistry`:
  - `packages/policy/src/installations.ts`;
  - `packages/auth/src/installation-config.js`, via `@graffiticode/common/installations`;
  - `packages/api/src/installation.js`.
- **Since `4be1e8e1`:** that parser accepts `serviceRuntime` (a boolean, and only under `callers.api`) from #582, `common/src/installations.ts:284-287`. Before it, the parser refused any caller key but `role`.
- **Every reachable revision qualifies:** each serving revision descends from `4be1e8e1`, and release-check reports no other reachable revisions:
  - Policy `9bfc1b40`;
  - auth `a76ccc15`;
  - API `a76ccc15`.
- **An old build fails closed:** a later release of pre-`4be1e8e1` code pinned to `:3` would refuse the registry at startup, so it would never be promoted. An existing revision keeps the version it was deployed with.
- **Check before creating `:3`:** parse the exact `:3` document with common's parser at the pinned commit, offline. The same check confirms every `:2` field is unchanged.

### I4 verifies those callers

- **In code:**
  - the API verifies `X-Caller-Identity` against `callers.api` (`api/src/installation.js`);
  - it attests a verified caller to Policy in `X-Graffiticode-Caller` (#585);
  - Policy accepts a scope only from an entry with `serviceRuntime: true` in its own registry (#582).
- **Tests:** `api/src/commands/service-scope.spec.js` runs against a real Policy over HTTP:
  - a `serviceRuntime` account's scope is bound, with that account recorded as issuer;
  - a verified account without the mark is refused `service-scope-unverified`;
  - so is a request with no identity, even when lenient.
- **In production: no evidence yet.**
  - No frontend attests: `GC_API_ATTESTATION` is unset on every `graffiticode-app` service.
  - The API logs refusals but not verified arrivals.
- **The I4 gate is released and verified attestation, nothing less.** Merged code doesn't meet it, and draft app#191 (not approved) doesn't either. It's met only when all of these have happened, each separately approved and checked in production:
  1. l0000-view 0.6.2 and l0176-view 0.1.1/0.1.2 are published;
  2. the languages are rebuilt on them and released;
  3. the frontends are released;
  4. attestation is turned on per frontend;
  5. for D-3 specifically, the `jobs-run@` worker is released with attestation on, and its requests are verified by the API.
- **Production evidence:** the flag stages in step 3 produce it. Stage 3a's paired probes show that Policy received verified requests and allocated nothing; stage 3b's stored issuer shows the binding.

## 3. The sequence

Each step is a separate approval, coordinated with the boundary session. Every release is pinned to a reviewed commit, with candidate probes before promotion and post-release checks after. **Steps 0–2 go to production only once the W6 worker is ready (decision 2).** Step 3 must be complete before the first M1 write. D-4 doesn't wait for any of it.

### Step 0: the runtime account (operator, `graffiticode-app`)

- Create `jobs-run@graffiticode-app.iam.gserviceaccount.com` with no roles and no keys, and apply the IAM design above: the deny policy, and `actAs` granted on the account to `deploy-build@` only.
- Its Cloud Run, Firestore and queue-invoker grants come with the W6 worker.
- This step changes nothing in the backend.

### Step 1: registry revision `:3`

- **Content:** exactly `:2`, plus `revision: 3` and the `callers.api` entry above. Kept separate from any boundary change, as f8 recommends; none is drafted.
- **Rollout:**
  1. Create secret version `installation-registry:3` after the offline parse check.
  2. A `deploy.json` PR moves the agreement pins for policy, auth and the API from `:2` to `:3`.
  3. Release Policy, then auth, then the API, each a configuration release of its pinned commit.
- **Checks after each release:**
  - revision 3 is reported: Policy's `/v1/installations`, the API's `/installations`, and auth's startup log;
  - `PINNED_SECRETS` matches the mounts;
  - release-check fails only on the agreement until the third release, then passes.
- **Effect:** none. While both flags are off, `serviceRuntime` changes no answer.
- **Recovery:** forward, to `:2` pins by the same route. Every reader's code parses both.

### Step 2: the `D-3-scopes` floors

- **A `deploy.json` PR:**
  - Policy's baselines gain `{ "milestone": "D-3-scopes", "commit": "4be1e8e10ce5e4a47c02d26276505485194bec32", "floor": true }`;
  - the API's gain `{ "milestone": "D-3-scopes", "commit": "b783c32a593bb7670d36bd77c309f36d683ef7f0", "floor": true }`;
  - no Broker floor: Broker has no scope check.
- **Why these commits:**
  - below `4be1e8e1`, Policy knows neither the `serviceScopes: 1` marker nor the stored scope, so it would hand a scoped record to any worker and authorize its effects unchecked;
  - below `b783c32a`, the API has neither the echo check nor the repair guard, and doesn't declare `serviceScopes: 1`.
- **They're already met:** both serving revisions descend from these commits (`git merge-base --is-ancestor`).
- **No identical-code release (decision 3).**
  - Floors take effect for `rollback` and `release` from the `deploy.json` the operator runs.
  - Once the floor configuration is merged and every release operator (W1 and the boundary session) has adopted it, passing `release-check policy` and `release-check api` shows that no reachable revision is below the floors.
  - Every later release and rollback uses that configuration.
- **The API floor is also the API's technical rollback guard.** `rollback` would otherwise allow a return to `api-rmxf7a0cf-b48721` (`c44a37e6`, registry `:1`), which is below `b783c32a`.
- **Recovery after the floors:** forward only, as today.

### Step 3: the flag, the API first (decision 4)

Two separately approved releases: the API first, then Policy. Either order is safe:
- with the API on and Policy off, Policy refuses every scope (`service-scopes-disabled`) and allocates nothing;
- with Policy on and the API off, the API refuses before anything is read.

Turning the API on first lets stage 3a prove I4's verification before any scoped record can exist. Every 3a check is fail-closed: Policy's flag is still off.

| Stage | Change | Gate before it | Checks after |
|---|---|---|---|
| 3a | API `env.SERVICE_SCOPES=on`; configuration release of the API | The I4 gate above, released and verified, including the `jobs-run@` worker; the IAM design verified; the audit change (below) released on Policy | The paired 3a probes below; unscoped commands unchanged |
| 3b | Policy `env.SERVICE_SCOPES=on`; configuration release of Policy | 3a's evidence; M1's scoped steps ready to send | `jobs-run@` scoped command bound, echoed, record `serviceScopes: 1`, `issuer: jobs-run@…`; `mcp-run@` scope → 403 `service-scope-unverified`; deadline past 24 h → 400 `service-scope-invalid`; unscoped commands, repairs and previews unchanged |

**The paired 3a probes.** All three run within a recorded time window. Each sends a scoped `POST /command` with its own fresh idempotency key and a deadline within the hour:

| Probe | Sent by | Expected |
|---|---|---|
| Runtime | The deployed `jobs-run@` worker | Verified by the API, then refused by Policy: `service-scopes-disabled` |
| Non-runtime | A verified relay or proxy account, e.g. `mcp-run@` with attestation on | Also verified and refused by Policy. At 3b the same probe is refused `service-scope-unverified`, which is the pair's contrast |
| No identity | Any client without `X-Caller-Identity` | Refused by the API: `service-scope-unverified`, and nothing reaches Policy |

A 403 status alone isn't evidence. Each claim has its own proof:

| Claim | What proves it |
|---|---|
| The API verified each identity | The API passed the request on rather than refusing it `service-scope-unverified`. Policy's record (next row) names the caller the API attested |
| Policy received each verified request and refused it | Policy's audit record of the refusal: `event: "command"`, `outcome: "denied"`, `reason: "service-scopes-disabled"`, at the probe's time, naming the attested caller (`jobs-run@…`, `mcp-run@…`) and the installation; plus Policy's request log of `POST /v1/commands/scoped` → 403 in the window. For the no-identity probe, there's no Policy request |
| Nothing was allocated | No command record, invocation, receipt or lease for any probe's idempotency key, in Policy's command store (read-only query by the key's binding) or in the due list, before and after the window |
| No provider write | No `mint` or `authorize-execution` in Policy's audit, and no Broker request, in the window |

**A gap the probe needs closed first.** Today, Policy's audit record for a scoped-route refusal carries `callerRole` (`gateway`), the installation and the reason, but not the caller the API attested (`policy.ts` `allocateCommand`, `record`). The scope check happens after that record is built, and with the flag off nothing records the caller. So Policy's own log can't yet show which caller it saw.
- **Proposed fix (a code PR, inert, separately approved, and still to be decided):** Policy adds the attested caller (`X-Graffiticode-Caller`, a service-account email and no user data) to the audit record of every refusal on the scoped route and on scoped repairs.
- It's released before stage 3a.
- Without it, the only way to tie the refusal to the request would be timing in two logs, which this proposal doesn't accept as evidence.

**Recovery from a flag stage:** a forward configuration release with `SERVICE_SCOPES` unset.
- With Policy's flag off, a new scope or deadline is refused, and repairs of a scoped original are refused too.
- Scopes Policy has already stored stay enforced: admission, `commandOperation` and reconciliation check the record's own scope whatever the flag says (`policy.ts:806`, `:1043`, `:2346`).
- The record's marker keeps it from older workers.
- Floors stop any rollback below the D-3 code, so no recovery step can leave a scoped record unchecked.

## 4. Still open

1. **Policy's audit of the attested caller:** the inert code change the 3a probes need, so that Policy's own record shows which verified caller it received. It's released before 3a.
2. **The W6 worker's design**, in `graffiticode-app`, with the IAM above. It's prepared now and reviewed with M1.
3. **The `graffiticode-app` IAM cleanup** in §1 item 5. Separately approved. It becomes a D-3 prerequisite if the deny policy can't target `jobs-run@` alone.
