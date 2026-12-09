# D-3 activation proposal: service runtimes, registry `:3`, floors and the flag

**Status:** proposal, for the owner's review (2026-12-09). Nothing in it is approved. Each step below (the service account, the registry revision, the floors, each flag release) needs its own approval, and every `deploy.json` change is coordinated with the installation boundary's session. It applies [the D-3 contract](service-scope-contract.md) to production as it stands after the 2026-12-09 releases.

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
- Recovery is forward-only for all three. Policy is held at `D-3-code` by the API's requirement, and auth by its `I-auth-installations` floor. The API's previous revision's tag is retired, so it has no rollback target.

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

**The dependency to decide on:** that worker doesn't exist yet. M1's W6 write half builds it, and M1 comes after D-4. Steps 1–3 below can still go ahead now, because registering an account nobody serves from is inert. The flag stages (step 4) only prove something once `jobs-run@` attests from a real deployment.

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
- **Proposed production evidence:** the flag stages in step 3 are built to produce it. Stage 3a is the probe that proves verification, defined there; stage 3b proves binding.

## 3. The sequence

Each step is a separate approval, coordinated with the boundary session. Every release is pinned to a reviewed commit, with candidate probes before promotion and post-release checks after.

### Step 0: the runtime account (operator, `graffiticode-app`)

- Create `jobs-run@graffiticode-app.iam.gserviceaccount.com` with no roles.
- Its Cloud Run, queue and Firestore grants come with the W6 worker. This step changes nothing in the backend.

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
- **Proposed reading of the contract's "the release that adds them goes out before `SERVICE_SCOPES`":**
  - floors take effect for `rollback` and `release` when `deploy.json` carries them;
  - once they merge, `release-check policy` and `release-check api` passing shows that no reachable revision is below them;
  - re-releasing identical code would add risk without adding evidence (as with Policy at `a76ccc15`, which was skipped);
  - the first flag release (step 3) is itself the first release from a commit carrying the floors.
- **This is the owner's decision:** if a separate floor release is preferred, it's a Policy and an API configuration release of the floors' merge commit.
- **Recovery after the floors:** forward only, as today.

### Step 3: the flag, the API first

The order inverts the contract's Policy-first wording, for evidence. Either order is safe:
- with the API on and Policy off, Policy refuses every scope (`service-scopes-disabled`) and allocates nothing;
- with Policy on and the API off, the API refuses before anything is read.

Turning the API on first lets stage 3a prove I4's verification before any scoped record can exist. Every 3a check is fail-closed: Policy's flag is still off.

| Stage | Change | Gate before it | Checks after |
|---|---|---|---|
| 3a | API `env.SERVICE_SCOPES=on`; configuration release of the API | The I4 gate above, released and verified, including the `jobs-run@` worker; the stage 3a evidence change (below) released on Policy | The 3a probe below; no identity → 403 `service-scope-unverified` from the API; unscoped commands unchanged |
| 3b | Policy `env.SERVICE_SCOPES=on`; configuration release of Policy | 3a's evidence; M1's scoped steps ready to send | `jobs-run@` scoped command bound, echoed, record `serviceScopes: 1`, `issuer: jobs-run@…`; `mcp-run@` scope → 403 `service-scope-unverified`; deadline past 24 h → 400 `service-scope-invalid`; unscoped commands, repairs and previews unchanged |

**The stage 3a probe.** One scoped `POST /command` from the deployed `jobs-run@` worker, with a fresh idempotency key and a deadline within the hour, within a recorded time window. A 403 status alone isn't evidence. Each part has its own proof:

| Claim | What proves it |
|---|---|
| The API verified `jobs-run@` | The API passed the request on rather than refusing it `service-scope-unverified`. Policy's record (next row) names `jobs-run@` as the caller the API attested |
| It reached Policy, and Policy refused it | Policy's audit record of the refusal: `event: "command"`, `outcome: "denied"`, `reason: "service-scopes-disabled"`, at the probe's time, naming the attested caller (`jobs-run@…`) and the installation; plus Policy's request log of `POST /v1/commands/scoped` → 403 in the window |
| Nothing was allocated | No command record, invocation, receipt or lease for the probe's idempotency key, in Policy's command store (read-only query by the key's binding) or in the due list, before and after the window |
| No provider write | No `mint` or `authorize-execution` in Policy's audit, and no Broker request, in the window |

**A gap the probe needs closed first.** Today, Policy's audit record for a scoped-route refusal carries `callerRole` (`gateway`), the installation and the reason, but not the caller the API attested (`policy.ts` `allocateCommand`, `record`). The scope check happens after that record is built, and with the flag off nothing records the caller. So Policy's own log can't yet show which caller it saw.
- **Proposed fix (a code PR, inert, separately approved):** Policy adds the attested caller (`X-Graffiticode-Caller`, a service-account email and no user data) to the audit record of every refusal on the scoped route and on scoped repairs.
- It's released before stage 3a.
- Without it, the only way to tie the refusal to the request would be timing in two logs, which this proposal doesn't accept as evidence.

**Recovery from a flag stage:** a forward configuration release with `SERVICE_SCOPES` unset.
- With Policy's flag off, a new scope or deadline is refused, and repairs of a scoped original are refused too.
- Scopes Policy has already stored stay enforced: admission, `commandOperation` and reconciliation check the record's own scope whatever the flag says (`policy.ts:806`, `:1043`, `:2346`).
- The record's marker keeps it from older workers.
- Floors stop any rollback below the D-3 code, so no recovery step can leave a scoped record unchecked.

## 4. Open decisions for the owner

1. **The runtime:** a new `jobs-run@` for a dedicated W6 worker (proposed), or another arrangement. Whichever is chosen, no relay or proxy account is marked.
2. **Timing:** steps 0–2 now and the flag with M1's worker (proposed), or the whole sequence with M1.
3. **Floors:** a merged `deploy.json` plus a passing release-check (proposed), or separate configuration releases.
4. **Flag order:** API first for the verification evidence (proposed), or Policy first as the contract's earlier wording had it.
5. **The verified-arrival log:** whether the API should log verified arrivals (account and route, no token) for I4's evidence generally. D-3 relies on Policy's audit record instead.
6. **Policy's audit of the attested caller:** the inert code change the stage 3a probe needs, released before 3a.
