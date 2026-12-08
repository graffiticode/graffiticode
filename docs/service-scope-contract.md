# D-3: the service-scope claim and admission deadline

**Status:** draft contract, for the owner's review before any code (2026-12-08). It refines [D-3 of the execution observation plan](execution-observation-plan.md) against main at `29392005`. The boundary rollout (Policy → l0176r → API) has finished; D-3 still has its own rollout safeguards, below. Open decisions are marked **Decision**.

## What main gives D-3 today

These facts, from a survey of main, constrain the contract:

- **Policy can't tell a verified caller from leniency's default.** The API verifies `X-Caller-Identity` against the registry and knows whether the caller is `verified` or `absent` (`api/src/installation.js:96,107`). It forwards only the installation, and only for an installation other than Graffiticode (`attestingFetch`, 138–139). Under `INSTALLATION_IDENTITY_LENIENT=1`, a verified Graffiticode caller and a request with no identity both reach Policy as `{installation: graffiticode, attested: false}` (`policy/src/installations.ts:85-89`).
- **No frontend sends `X-Caller-Identity` to the API yet** (I4 hasn't started). Until it does, no request can carry a scope.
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
  definitionVersion,   the service definition's digest
  serviceJobId,        token: the job, for evidence only
  actions: [op, ...],  protected-registry operations the job may perform; non-empty, sorted, unique
  limits: { maxOperations }   a positive integer: authorized occurrences across the command
}
deadline: ISO-8601 instant   the admission deadline
```

- **Canonical form and digest.** Policy normalizes the claim (unknown fields refused, not dropped; `actions` sorted) and binds `scopeDigest = sha256(canonical JSON)`.
- **A deadline is optional on an unscoped command and required on a scoped one.** It must be in the future at allocation and no more than **24 hours** ahead (**Decision:** the bound).
- **Malformed** claims or deadlines are refused `400 service-scope-invalid` (malformed, recovery none), before any allocation.

## Who may issue it

- **Only a verified registered caller.** The API accepts `serviceScope` and `deadline` only when the request's `X-Caller-Identity` verified against the registry (`identity: "verified"`). Leniency never applies: with leniency on, a request with no identity still can't issue a scope. Otherwise `403 service-scope-unverified` (forbidden, recovery none), before Policy is asked.
- **Policy gets the verification, not the API's word in the body.** The API sends a new header on its attested channel to Policy, `X-Graffiticode-Caller: verified`, together with the installation header, which it now sends for Graffiticode too whenever a scope is present. Policy honors the header only on the gateway's authenticated service channel, as it does the installation header, and refuses a scope without it (`service-scope-unverified`).
- **The installation's registry entry names the callers that may issue scopes** (**Decision:** any registered caller of the installation, or only those marked `serviceRuntime` in the registry; recommend the marker, a registry revision, since a frontend's REST server forwarding user bodies shouldn't be able to scope).
- **Nothing in a request body, prompt or task is trusted as a scope** unless it came with that verification.

## Binding

- **Immutable.** `scopeDigest` and `deadline` join the admission binding beside `connectionId`, `taskId` and `inputDigest`, on the command record and the key record. `sameInvocationBinding` compares them, so a submission reusing a key with a different scope or deadline, or with one where the original had none, is `idempotency-key-reused` (unchanged reason and classification). Adopting existing evidence (D-5) is a different request and never changes a binding.
- **The command record stores** `serviceScope` (the canonical claim and its digest), `deadline`, and the issuing caller's installation. Nothing updates them after allocation.

## Verification

- **At allocation.**
  - The issuer is verified (above).
  - Every action is a registered protected operation and is granted by the console for this user, connection and language. A scope can only narrow authority, so an action the user's grants don't allow is refused `403 service-scope-exceeded`, not trimmed.
  - The deadline hasn't passed.
- **At every effect authorization** (`commandOperation`, so both `mint` and `authorizeExecution`):
  - the operation is in `actions`, else `service-scope-exceeded`;
  - the command's authorized occurrences stay within `maxOperations`, counted transactionally with the existing occurrence count, else `service-scope-exceeded`;
  - the deadline hasn't passed, else `admission-deadline-passed`;
  - and every check that runs today (grant, connection, hold, lease, ledger claim) still runs. Scope adds refusals; it never removes one.
- These are refusals before any effect: an occurrence refused here is recorded as a `policy-refusal` failure, exactly as a revoked grant is today.

## The deadline doesn't manufacture outcomes

- **It bounds admission of new effects, nothing else.** After it passes, Policy refuses to authorize new effects. It doesn't settle, fail or time out anything.
- **An occurrence already authorized keeps its real outcome.** Its receipt, a lost response (uncertain) or reconciliation decides it, after the deadline as before.
- **A pending command stays pending.** No sweeper, lease takeover or poll converts a passed deadline into `failed`. The command's summary is computed only from recorded occurrences, as today.
- **Reconciliation and reads run after the deadline.** They discover outcomes; they don't authorize effects.

## Repairs and reconciliation

- **Repairs inherit and may only narrow.** `allocateRepair` copies the original's `serviceScope`. A repair may carry a narrower claim from a verified caller: `actions` a subset, `maxOperations` no larger, same `serviceId` and `definitionVersion`. Anything wider is `service-scope-exceeded`. A repair of a scoped original requires the verification header, as a submission does.
- **The deadline on a repair.** **Decision:** (a) a repair inherits the original's deadline, so a scoped command past its deadline can't be repaired (recovery: submit anew); or (b) a repair binds its own deadline from the verified caller, while its scope still only narrows. Recommend (b): the deadline bounds one admission, and a repair is a new admission; the scope is what must never widen.
- **The repair's ledger claim carries the repair's scope digest**, so authorization of a repaired occurrence checks the repair's scope, not the original's.
- **v3 originals still can't be repaired** (`not-supported`), so today this applies to non-v3 commands. Lifting that is not D-3.
- **Reconciliation preserves restrictions.** Reconciling an occurrence of a scoped command checks that its operation is in the command's scope (or its repair's), and never changes the binding. A reconciled occurrence outside the scope is refused `service-scope-exceeded` rather than recorded.

## Rollout safeguards

- **A required-capability marker.** A scoped command record carries `serviceScopes: 1`. `ownableBy` refuses it to a worker that doesn't declare `serviceScopes: 1`, so an older worker can't lease, take over or list it as due (`worker-unsupported`). Workers declare it only in the release that enforces it.
- **An older Policy can't receive a scope.** It would ignore the field and allocate an unscoped command. Two guards:
  - The API's release `requires` Policy's `D-3-scopes` milestone, so gc-deploy won't release that API against an older Policy.
  - Policy echoes `scopeDigest` in the allocation response; the API refuses (`503 policy-unavailable`, nothing dispatched) if it's missing or different.
- **Inert first, then activation.** The code ships with `SERVICE_SCOPES` off in `deploy.json`: the API refuses any `serviceScope` with `service-scope-unverified`, and no scoped record can exist. Activation sets it on.
- **The rollback floor.** gc-deploy's floors are static, not conditional on records. So the activation release adds `{ milestone: "D-3-scopes", floor: true }` to Policy, the API and Broker's entries (Broker only if it gains a check). From then on, rollback below it is refused with no override, the same mechanism as D2b and C5d-hold. Before activation, rollback stays free.
- **Coordinate `deploy.json` changes with the boundary session.**

## Previews

- **A preview never carries a scope.** A request in a preview context (system preview session, I3p preview context) with a `serviceScope` is refused `service-scope-invalid`.
- **A scope can't make a preview write.** Preview sessions stay sign-only (`not-system-preview`); a scope is checked in addition, never instead.

## Failure reasons

Each is registered in the PR that emits it, with details and recovery in `SPEC_EXTRAS`:

| Reason | Category | Status | Recovery | Details |
|---|---|---|---|---|
| `service-scope-invalid` | malformed | 400 | none | `field` (token) |
| `service-scope-unverified` | forbidden | 403 | none | none |
| `service-scope-exceeded` | forbidden | 403 | none | `operation` (token) |
| `admission-deadline-passed` | conflict | 409 | none (submit anew) | none |

`idempotency-key-reused` keeps its classification for binding mismatches.

## Tests

- **Escalation:** an action not in the user's grants (refused at allocation); an operation outside `actions` at mint and at `authorizeExecution`; `maxOperations` exceeded, including two concurrent authorizations racing for the last slot; a repair claiming a wider scope; a reconciliation outside scope.
- **Issuer:** no identity with leniency on; an identity that fails verification; a verified caller not marked to issue scopes; a scope in the body with no verification header reaching Policy directly.
- **Binding:** key reuse with a different scope, a different deadline, or scoped after unscoped; replay with the same scope follows the binding.
- **Deadline:** refused at allocation once passed; an authorization after it is refused and recorded as a policy refusal; an occurrence authorized before it settles completed, failed or uncertain after it, unchanged; a pending command stays pending past it; the sweeper doesn't settle it.
- **Preview writes:** a preview-context request carrying a scope; a preview session minting a write while a scoped command exists for the same user.
- **Older workers:** a worker without `serviceScopes` can't lease, take over, or see a scoped command as due; an unscoped command is unaffected.
- **Older Policy:** the API refuses when the allocation response lacks the echoed digest; gc-deploy refuses to release the API without Policy's milestone.
- **Rollback floor:** gc-deploy refuses rollback of Policy or the API below `D-3-scopes` after activation.
- **Unchanged paths:** an unscoped command allocates, authorizes, repairs and reconciles exactly as before.

## PR order

1. **Policy (inert):** claim parsing and digest, binding, verification at allocation and in `commandOperation`, repair and reconciliation inheritance, the marker and `ownableBy`, the digest echo, the reasons. No caller can send a scope yet.
2. **API (inert, `SERVICE_SCOPES` off):** the verification header, request fields, the echo check, the worker declaration, `requires`.
3. **Activation (owner-approved release):** `SERVICE_SCOPES` on and the floors, after I4 makes a verified caller possible, coordinated with the boundary session.

The frontend's half (W6 service jobs sending a scope and deadline) is in graffiticode-app and needs I4.
