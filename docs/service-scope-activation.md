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
2. **The deploying principal, named.** In `graffiticode-app`, `deploy-build@` only builds images. The bootstrap runbook gives it no `run.*` role and no `actAs` on runtime accounts, and that stays unchanged. The principal that deploys is the operator running gc-deploy from a reviewed checkout, under the operator's own gcloud credentials: today, the project's owner user accounts.
   - **The exemption:** those named operator user accounts, listed individually. A Google group isn't used, because whoever can change its membership could join it.
   - **Impersonation of the exempt principal:** a user account can't be impersonated through the IAM Credentials API. Its gate is account security, which the design review confirms is in place: two-factor sign-in, and no stored gcloud credentials on shared machines. A dedicated deployer service account would itself need the same anti-impersonation design, so it isn't proposed.
3. **A conditional IAM deny policy covering `jobs-run@`.**
   - **What it denies:** `iam.serviceAccounts.getOpenIdToken`, `getAccessToken`, `signJwt`, `signBlob`, `implicitDelegation` and `actAs` on `jobs-run@`.
   - **Exempted principals:**
     - `jobs-run@` itself, for its own tokens;
     - the Cloud Run service agent for `graffiticode-app` (`service-<project number>@serverless-robot-prod.iam.gserviceaccount.com`), which needs `jobs-run@`'s tokens to run the worker as it. It acts only for a service someone with `actAs` deployed;
     - the named operator accounts (item 2), for `actAs` only.
   - **Why a deny policy:** it overrides the project-level grants above without changing them.
   - **Feasibility (documented, not yet validated):**
     - deny policies attach to the project, folder or organization, but a deny rule can be conditioned on a tag bound to the service account: [service-account tags](https://docs.cloud.google.com/iam/docs/service-accounts-tags), currently in Preview;
     - the permissions above are listed as deny-supported: [supported permissions](https://docs.cloud.google.com/iam/docs/deny-permissions-support);
     - the concrete policy still has to be validated: its tag binding, the exemptions (including the service agent) and its effect, by the negative checks in item 7.
4. **No other grant on `jobs-run@`.**
   - No runtime account (`console-run@`, `mcp-run@`, `app-run@`, `openapi-run@`, `static-run@`) and no build account is granted anything on it.
   - `deploy-build@` keeps exactly its current roles.
5. **The worker isn't a relay.**
   - It's its own Cloud Run service with ingress `internal`.
   - Only the queue's and scheduler's invoker identity may invoke it, and that's a separate account, never `jobs-run@`. Cloud Tasks' OIDC token for a target needs `actAs` on its identity, so the enqueuers (`mcp-run@`, `openapi-run@`) never enqueue *as* `jobs-run@`.
   - It serves no user-facing route, and it reads job state from Firestore rather than taking a request body as instructions.
6. **The broad grants: cleanup is required unless the deny policy is proven to block them.** Two paths reach `jobs-run@` through project-level grants:
   - `firebase-adminsdk-5zize@`'s `serviceAccountTokenCreator` and its user-managed key;
   - the legacy Cloud Build account's `serviceAccountUser` and `run.admin`.

   The cleanup is optional only if item 7's negative checks show the validated deny policy refuses both paths. The cleanup, separately approved, is:
   - remove or narrow `firebase-adminsdk-5zize@`'s project-level `serviceAccountTokenCreator`;
   - retire its user-managed key;
   - remove the legacy Cloud Build account's project-level `serviceAccountUser` and `run.admin`.
7. **The IAM gate, verified and recorded before step 0 completes and again before stage 3a:**
   - `get-iam-policy` on `jobs-run@` and on the project;
   - the deny policy's text and the tag binding on `jobs-run@`;
   - an empty user-managed key list for `jobs-run@`;
   - **negative checks, each refused `PERMISSION_DENIED`:**
     - `generateIdToken` for `jobs-run@` as `mcp-run@`;
     - `generateIdToken` with the `firebase-adminsdk` key, unless that key is retired;
     - a deploy as `jobs-run@` through the legacy Cloud Build account, unless its grants are removed;
     - `actAs` on `jobs-run@` as `deploy-build@`;
   - **a positive check:** the worker, deployed by a named operator, obtains its own token through the service agent and is verified by the API.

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

- Create `jobs-run@graffiticode-app.iam.gserviceaccount.com` with no roles and no keys, and apply the IAM design above: the tag, the conditional deny policy with its named exemptions, and item 7's gate. `deploy-build@` is unchanged.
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
| 3a | API `env.SERVICE_SCOPES=on`; configuration release of the API | The I4 gate above, released and verified, including the `jobs-run@` worker; the IAM gate (§1 item 7) verified; #590 released on Policy and the API's request-id forwarding released (§4) | The paired 3a probes below; unscoped commands unchanged |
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
| Policy received each verified request and refused it | For each verified probe: Policy's audit record of its refusal, matched by the gateway request id (the API forwards it as `X-Graffiticode-Request-Id`; Policy records it after #590), not by timing. It shows `event: "command"`, `outcome: "denied"`, `reason: "service-scopes-disabled"`, the gateway-attested caller (`jobs-run@…` or `mcp-run@…`) and the installation. For the no-identity probe: no Policy record for its request id |
| Nothing was allocated | For each probe, a read-only lookup in Policy's command store under that probe's own binding (installation, principal and idempotency key), before and after: no command record, invocation, receipt or lease. The due list isn't evidence, because an allocated command need not be due |
| No provider write | For each probe, Policy's and Broker's records correlated to that probe: the gateway request id (forwarded by the API, recorded by Policy after #590), and the probe's key and binding. Nothing beyond the one denied record, so no `mint`, `authorize-execution` or Broker request follows from it. Unrelated production activity in the same window neither proves nor fails a probe's result |

**Gaps the probes need closed first.** Today, Policy's audit record for a scoped-route refusal names neither the caller the API attested nor the installation. It carries only `callerRole` (`gateway`) and the reason: the scope check happens after the record is built, and Policy's audit validator drops `installation`. Nothing yet ties a Policy record to the API request that caused it.
- **Policy:** draft graffiticode#590 adds the attested caller, the installation and a gateway request id (§4, item 1).
- **The API:** it must forward that request id (§4, item 2).
- Both are released before stage 3a. Without them, the only way to tie a refusal to a probe would be timing in two logs, which isn't accepted as evidence.

**Recovery from a flag stage:** a forward configuration release with `SERVICE_SCOPES` unset.
- With Policy's flag off, a new scope or deadline is refused, and repairs of a scoped original are refused too.
- Scopes Policy has already stored stay enforced: admission, `commandOperation` and reconciliation check the record's own scope whatever the flag says (`policy.ts:806`, `:1043`, `:2346`).
- The record's marker keeps it from older workers.
- Floors stop any rollback below the D-3 code, so no recovery step can leave a scoped record unchecked.

## 4. Still open

1. **Policy's audit of the attested caller and the gateway request id:** draft graffiticode#590 (`73161ba5`), unmerged and unreleased. The boundary session (graffiticode-f8) owns it, and preparing it is approved. On scoped allocation and repair refusals, including with `SERVICE_SCOPES` off, it records:
   - the registry-recognized service account, labelled gateway-attested;
   - the installation, which Policy's audit validator drops today;
   - a gateway request id.

   It never logs raw unknown header values, and it leaves authorization order, reasons and allocation unchanged. It must be released before stage 3a.
2. **The API forwarding a request id:** the API must send `X-Graffiticode-Request-Id` to Policy, so that each probe's Policy record can be matched to the probe without timing. Today Policy returns its own request id to the API, but the API doesn't pass one on. This change isn't drafted or approved, and it must be released before stage 3a.
3. **The W6 worker's design**, in `graffiticode-app`, with the IAM above. It's prepared now and reviewed with M1.
4. **The IAM gate** (§1 items 2–7), as explicit activation gates:
   - validating the conditional deny policy;
   - confirming the operators' account security;
   - the broad-grant cleanup, required unless the validated deny policy refuses both paths.

   None of these is needed to merge this closeout. D-4 proceeds independently, with scopes off.
