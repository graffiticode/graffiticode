# D-3: the service-scope claim and admission deadline

**Status:** contract, revised after the owner's decisions and corrections (2026-12-08) and the review of the inert slices (2026-12-09). Both inert slices are merged and released (2026-12-09): Policy (#582, `4be1e8e1`) and the API (#585, `b783c32a`), with `SERVICE_SCOPES` unset. Activation and registry changes are separately approved; [`service-scope-activation.md`](service-scope-activation.md) proposes them. It refines [D-3 of the execution observation plan](execution-observation-plan.md) against main at `29392005`. The boundary rollout (Policy → l0176r → API) has finished; D-3 still has its own rollout safeguards, below.

## What main gives D-3 today

These facts, from a survey of main, constrain the contract:

- **Policy can't tell a verified caller from leniency's default.** The API verifies `X-Caller-Identity` against the registry and knows whether the caller is `verified` or `absent` (`api/src/installation.js:96,107`). It forwards only the installation, and only for an installation other than Graffiticode (`attestingFetch`, 138–139). Under `INSTALLATION_IDENTITY_LENIENT=1`, a verified Graffiticode caller and a request with no identity both reach Policy as `{installation: graffiticode, attested: false}` (`policy/src/installations.ts:85-89`).
- **No service runtime sends `X-Caller-Identity` to the API yet.** I4's relays are merged but not released (graffiticode-app#186, #187, #188; they need l0000-view 0.6.2, unpublished, which carries #584's 0.6.1 fix), and the console is not a service runtime anyway, and no registry entry is marked `serviceRuntime`. Until one is, no request can carry a scope. (2026-12-09: no frontend attests in production yet; registry `:2` lists `app-run@`, `console-run@` and `mcp-run@` as API callers, none marked. The activation proposal names the runtime.)
- **The admission binding is `{connectionId, taskId, inputDigest}`** (`commands.ts:142`), compared by `sameInvocationBinding` (`invocations.ts:67`). A difference is `idempotency-key-reused`.
- **Effect authorization runs through `commandOperation`** (`policy.ts:912-952`), which both `mint` and `authorizeExecution` call before every effect.
- **`scopes: 1` is already taken** by C5's v3 marker, and `ownableBy` (`commands.ts:168`) is how markers fail closed for older workers. An older Policy ignores unknown body fields, so a marker alone doesn't stop an older Policy.
- **Repairs copy the binding field by field** (`allocateRepair`, `policy.ts:523-531`) and take `admission` verbatim (`claimRepair`). v3 originals can't be repaired (`not-supported`, 477).
- **Reconciliation consults no binding or scope** (`reconcile`, 2248–2300; `recordReconciliation` is ledger bookkeeping).
- **Nothing settles an outcome on time.** Commands have no deadline field; an expired lease is taken over and the command stays pending. `api/src/deadline.js` is a per-request budget, unrelated.
- **Previews never write.** A preview session is `sys: true` and carries only sign, view-safe, implicit functions (`liveRefusal`, `not-system-preview`).

## The claim

```
serviceScope: {
  serviceId,           token: the registered service
  definitionVersion,   the service definition's digest (64 hex)
  serviceJobId,        token: the job, for evidence only
  actions: [op, ...],  protected-registry operations the job may perform; non-empty, sorted, unique
  limits: { maxOperations }   a positive integer: logical occurrences across the command and its repairs
}
deadline: ISO-8601 instant   the admission deadline
```

- **Canonical form and digest.** Policy normalizes the claim (unknown fields refused, not dropped; `actions` sorted) and binds `scopeDigest = sha256(canonical JSON)`.
- **Scope and deadline come together.** A deadline without a scope, or a scope without a deadline, is refused. There are no deadline-only records, so the capability marker below covers every record that carries either.
- **The deadline is normalized before binding:** parsed, then written as UTC with milliseconds (`toISOString()`). Two spellings of one instant bind identically.
- **The horizon is measured by Policy's clock when the admission is created:** the deadline must be after Policy's `now()` and at most **24 hours** after it.
- **Malformed** claims or deadlines are refused `400 service-scope-invalid` (malformed, recovery none), before any allocation.

## Who may issue it

- **Only a caller marked `serviceRuntime: true`.** The installation registry marks individual caller identities: `callers.api[<service account>] = { role, serviceRuntime: true }`. A missing flag means false. A service runtime and a REST proxy use separate identities, so a proxy forwarding user bodies can never issue a scope.
- **The API attests who the caller is, not just that it verified.** When a request's `X-Caller-Identity` verified (`identity: "verified"`), the API sends Policy the caller's service account in `X-Graffiticode-Caller`, beside `X-Graffiticode-Installation`, which it then sends for Graffiticode too. Policy honors both only on the gateway's authenticated service channel, looks the caller up in its own registry, and requires that the entry exists, belongs to the attested installation, and has `serviceRuntime: true`. Otherwise `service-scope-unverified` (permission, recovery none).
- **Leniency never applies.** With `INSTALLATION_IDENTITY_LENIENT=1`, a request with no identity still reaches Policy without `X-Graffiticode-Caller`, and a scope from it is refused. The API refuses it earlier too.
- **Nothing in a request body, prompt or task is trusted as a scope** without that attestation.
- **The registry key is a rollout step of its own.** Today's parsers refuse unknown caller keys (`onlyKeys(..., ["role"])`), so a registry revision that sets `serviceRuntime` must wait until every service reading the registry parses it. The inert slices teach the parser; the registry change is separately approved.

## Binding

- **Immutable.** `scopeDigest` and the normalized `deadline` join the admission binding beside `connectionId`, `taskId` and `inputDigest`, on the command record and the key record. `sameInvocationBinding` compares them, so a submission reusing a key with a different scope or deadline, or with one where the original had none, is `idempotency-key-reused` (unchanged reason and classification). Adopting existing evidence (D-5) is a different request and never changes a binding.
- **The command record stores** `serviceScope` (the canonical claim and its digest), `deadline`, and the issuing caller. Nothing updates them after allocation.
- **Replay after expiry.** An identical-key replay with the same binding resolves the existing record, even after the deadline: the horizon is checked only when an admission is created. It never renews the deadline and never permits new effects.

## Verification

- **At allocation:** the issuer (above); every action is a registered protected operation; the horizon. A scope can only narrow authority: grants are checked as today wherever they are checked today, and the scope adds its own refusals.
- **At admission** (the worker's `admit`): every admitted intent's operation is in `actions`, else the admission is refused `service-scope-exceeded`; the deadline hasn't passed, else `admission-deadline-passed`. An admission refusal is recorded as today: nothing was authorized under it.
- **At bind, the operation budget.** `maxOperations` counts logical occurrences, each `(stage, occurrenceId)` once, when it is first bound, in the same transaction and with the same counts as the existing occurrence bounds:
  - a rebind, a mint, a per-effect check and a token retry consume nothing;
  - a repair never resets the budget: an occurrence the original bound is already counted, and one a repair resumes new to its stage is counted against the original's budget, transactionally, as `repairCounts` are today;
  - one over the budget is a bind refusal (`service-scope-exceeded`), recorded as bind refusals are today. No token was ever issued for it.
- **At every effect authorization** (`commandOperation`, so both `mint` and `authorizeExecution`): the operation is in the scope's `actions` (the repair's, for a repair), and the deadline hasn't passed. Every check that runs today still runs. Scope adds refusals; it never removes one.

## Refusals don't manufacture outcomes

- **A scope or deadline refusal at effect authorization is not automatically a failed outcome.** At mint, it is a definite refusal, and like the others it goes through `settleRefusal`'s existing checks: a receipt decides if there is one; otherwise `failed` is recorded only when every token ever issued for the occurrence is past use. An earlier attempt may have written, or still be in flight. At `authorizeExecution`, it refuses that effect and records nothing.
- **The deadline bounds new effects, nothing else.** After it passes, Policy refuses to authorize new effects. It doesn't settle, fail or time out anything. An occurrence already authorized keeps its real outcome: its receipt, a lost response (uncertain) or reconciliation decides it.
- **A pending command stays pending.** No sweeper, lease takeover or poll converts a passed deadline into an outcome.
- **Reconciliation and reads run after the deadline.** They discover outcomes; they authorize no effects.
- **Recovery is `none`** on every new reason. Nothing advises the caller to resubmit.

## Repairs and reconciliation

- **A repair is an explicitly authorized new admission.** Its issuer is verified as a submission's is (a `serviceRuntime` caller). It binds its own normalized deadline, within 24 hours of Policy's clock at its admission, immutably.
- **Its scope can only narrow.** `allocateRepair` takes the original's `serviceScope` when the repair names none. A named one must keep `serviceId` and `definitionVersion`, with `actions` a subset and `maxOperations` no larger; anything wider is `service-scope-exceeded`. Effects of the repair are checked against the repair's scope.
- **The budget stays cumulative under a narrower limit.** A new repair whose `maxOperations` is below what the original and its repairs have already consumed is refused `service-scope-exceeded`; a limit equal to it is allowed. Bind checks the same in its transaction, so a total another repair raised past this repair's limit after its allocation stops it, even for an occurrence counted already. An existing-key replay and a rebind of what the repair already bound still answer.
- **It never comes with a preview,** as a scoped submission never does (`service-scope-invalid`).
- **It preserves the original's ledger exclusions and budget.** Selection and claims work as today: occurrences settled or held by another repair are excluded, and resumed occurrences count against the original's budget (above).
- **A repair of an unscoped original stays unscoped.** A scope can't be added by repair.
- **v3 originals still can't be repaired** (`not-supported`). Lifting that is not D-3.
- **Reconciliation preserves restrictions.** Reconciling an occurrence of a scoped command checks that its operation is in the scope it ran under (the original's, or its repair's). One outside is refused `service-scope-exceeded` rather than recorded. Reconciliation never changes a binding.
- **Reconciliation fails closed.** When the command or the occurrence can't be read, its scope can't be checked, so nothing is recorded for it; reconciling again records it then. A failed read is not reported as out of scope.

## Rollout safeguards

- **A required-capability marker.** Every record carrying a scope (and therefore a deadline) carries `serviceScopes: 1`. `ownableBy` refuses it to a worker that doesn't declare `serviceScopes: 1`, so an older worker can't lease, take over or list it as due (`worker-unsupported`). Workers declare it only once they enforce it.
- **Policy enforces inertness itself.** The absence of callers is no guard. Policy refuses every scope and deadline with `service-scopes-disabled` (permission, recovery none) unless its own `SERVICE_SCOPES=on` is set, so no scoped record can exist before activation, whatever a caller sends.
- **An older Policy can't receive a scope.** It would ignore an unknown body field. So a scoped allocation goes to its own route, `POST /v1/commands/scoped`; an older Policy answers 404 and allocates nothing. Unscoped allocation keeps its route unchanged.
- **The digest echo is an additional check.** Policy returns `scopeDigest` and `deadline` with a scoped allocation; the API compares them with the digest and normalized deadline it computes from the claim (common's `parseServiceScope`; for a repair naming no scope, the original's digest). A Policy that reaches this route but answers without them, or with others, is defective: the API doesn't dispatch, and answers `policy-unavailable` (503). The record it allocated is already marked, so no older worker can run it, and every effect is checked against the stored scope, never against nothing.
- **The API's half is inert too.** Its own `SERVICE_SCOPES` (on, or off/unset; anything else stops startup) refuses a request carrying either field with `service-scopes-disabled` before anything is read or allocated, and a request without a verified identity with `service-scope-unverified`. An older Policy's 404 on the scoped route is answered `service-scopes-disabled`. A key a legacy compile holds is never served to a scoped request (`idempotency-key-reused`). The API's workers declare `serviceScopes: 1` on allocation, lease, repair and the due query whatever the flag says: Policy enforces the scope, and they run a scoped command as any other.
- **Attestation of verified callers.** Every Policy call made for a verified request names its installation, Graffiticode's included, and its caller. A verified Graffiticode request's reads are then attested to Graffiticode; records with no installation field are Graffiticode's, so they read as before. Requests without an identity are attested exactly as before.
- **Code milestone and activation floor are separate.**
  - **`D-3-code`**: a non-floor milestone on the Policy release that carries the inert code. The inert API's `requires` names it, so it exists before that API is released.
  - **`D-3-scopes`**: the activation floor, `floor: true`, on Policy and the API (and Broker, if it gains a check). The floors are in place before `SERVICE_SCOPES` is set anywhere: their configuration is merged and adopted by every release operator, and Policy's and the API's release-checks pass. No release of identical code is needed (owner decision, 2026-12-09); every later release and rollback runs with that configuration. Scoped records are accepted only once no rollback below the floor is possible.
- **Coordinate `deploy.json` changes with the boundary session.**

## Previews

- **A preview never carries a scope.** A request in a preview context (system preview session, I3p preview context) with a `serviceScope` is refused `service-scope-invalid`.
- **A scope can't make a preview write.** Preview sessions stay sign-only (`not-system-preview`); a scope is checked in addition, never instead.

## Failure reasons

Each is registered in the PR that emits it, in FAIL-01's vocabulary, with details and recovery in `SPEC_EXTRAS`:

| Reason | Category | Status | Recovery | Details |
|---|---|---|---|---|
| `service-scope-invalid` | malformed | 400 | none | `field` (token) |
| `service-scope-unverified` | permission | 403 | none | none |
| `service-scope-exceeded` | permission | 403 | none | `operation` (operation) |
| `service-scopes-disabled` | permission | 403 | none | none |
| `admission-deadline-passed` | conflict | 409 | none | none |

- **A new detail kind, `operation`:** a Broker operation name such as `learnosity.write-items`, lowercase words joined by hyphens or dots, at most 128 characters. The `token` kind rejects dots.
- `idempotency-key-reused` keeps its classification for binding mismatches.

## Tests

- **Escalation:** an admitted intent whose operation isn't in `actions`; an operation outside `actions` at mint and at `authorizeExecution`; the budget exceeded at bind, including two binds racing for the last slot; a repair claiming a wider scope, or a budget narrower than what was consumed; a reconciliation outside scope, or whose command or occurrence can't be read.
- **Budget counted once:** a rebind, repeated mints, per-effect checks and token retries of one occurrence consume one slot; a repair doesn't reset it; an occurrence a repair resumes new to its stage consumes one.
- **Issuer:** no identity with leniency on; an identity that fails verification; a verified caller without `serviceRuntime`; a caller of another installation; a scope with no `X-Graffiticode-Caller` reaching Policy directly.
- **Binding:** key reuse with a different scope, a different deadline, or scoped after unscoped; two spellings of one deadline bind identically; a replay after expiry resolves the record and authorizes nothing new.
- **Deadline:** beyond 24 hours, or already past, at allocation; an admission after it; a mint after it goes through `settleRefusal` (a receipt decides; usable tokens record nothing); an occurrence authorized before it settles completed, failed or uncertain after it, unchanged; a pending command stays pending past it.
- **Inertness:** with `SERVICE_SCOPES` off, every scope and deadline is refused and nothing is allocated.
- **Preview writes:** a preview-context request carrying a scope, for a submission or a repair; a preview session minting a write while a scoped command exists for the same user.
- **Older workers:** a worker without `serviceScopes` can't lease, take over, or see a scoped record as due; an unscoped record is unaffected.
- **Older Policy:** the API's scoped allocation gets 404 and dispatches nothing; a missing or different echo stops dispatch.
- **Rollback floor:** gc-deploy refuses rollback of Policy or the API below `D-3-scopes`.
- **Unchanged paths:** an unscoped command allocates, admits, binds, authorizes, repairs and reconciles exactly as before.

## PR order

1. **Policy (inert, `SERVICE_SCOPES` off; merged, #582; released 2026-12-09):** common's registry parser (`serviceRuntime`), the `operation` detail kind and the reasons; the claim, digest and normalization; the scoped route, binding and echo; checks at allocation, admission, bind and `commandOperation`; repair and reconciliation inheritance; the marker and `ownableBy`. Released with the `D-3-code` milestone.
2. **API (inert, `SERVICE_SCOPES` off; merged, #585; released 2026-12-09; `requires` added in #587):** `X-Graffiticode-Caller`, the request fields, the scoped route, the echo check, the worker's declaration, `requires: D-3-code`.
3. **Registry (owner-approved):** a revision marking the service runtimes' identities, once every reader parses it. Proposed: `:3`, in [`service-scope-activation.md`](service-scope-activation.md).
4. **Activation (owner-approved):** the `D-3-scopes` floors in place first (merged, adopted, release-checks passing), then `SERVICE_SCOPES` on, the API before Policy, as separate releases. It follows I4's released and verified attestation, coordinated with the boundary session. Activation precedes the first M1 write; D-4 proceeds with D-3 inert. See [`service-scope-activation.md`](service-scope-activation.md).

The frontend's half (W6 service jobs sending a scope and deadline from a `serviceRuntime` identity) is in graffiticode-app and needs I4.
