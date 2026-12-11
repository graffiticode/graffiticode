# /command: the contract version and per-operation evidence

`POST /command`, `GET /command/:id`, `POST /command/:id/repair` and `POST /command/:id/materialize` share one HTTP contract. The routes themselves are described at the top of `src/routes/command.js`. This page covers how a caller chooses a version of that contract (execution observation plan W1; interpreter design §9, "Versions").

## The header

```
X-Graffiticode-Command-Version: 1
```

- **Supported versions:** `1`, today's contract. `2` (nonblocking submission, below) only where `NONBLOCKING_COMMANDS=on`; it is off by default, and then `2` is refused like any unsupported version.
- **No header:** the request gets the default, version `1`. Callers that send no header today don't change.
- **A supported version:** the request is served under it. Every answer from a supported version, refusals included, names that version in the same response header.
- **Anything else is refused** with `command-version-unsupported`:
  - an unsupported number such as `2`;
  - a value that isn't a plain decimal, such as `01`, `1.0`, ` 1`, an empty value or a repeated header.

  The refusal is a `400`, category `malformed`, with recovery `none`. It is decided before the request is read any further:
  - no key is looked up;
  - no command is allocated;
  - nothing runs.

  The request is never served as another version. When the value is a plain number, the refusal's `detail.version` names it, as a string (`"2"`). A refusal of an unsupported version carries no `X-Graffiticode-Command-Version` header.

## Version 2: nonblocking submission (D-4)

Version 2 changes `POST /command` only. It is the opt-in from execution observation plan D-4: the request returns once the command is allocated, and execution proceeds independently. `GET /command/:id`, repair and materialize answer under version 2 exactly as under version 1, and a repair still runs in its request.

**Request.** Unchanged, with `X-Graffiticode-Command-Version: 2`.

**Allocation.** The API asks Policy to allocate with `dispatch: "deferred"`. Policy commits, in one transaction:
- the idempotency key and the invocation, as for every command;
- the command record, carrying its dispatch intent (`dispatch: { state: "intended", at }`) in the same document. Nobody owns it: its generation-1 lease is already expired, so it is due at once.

A refused allocation writes none of them.

**Answer.**
- `202` while the command is `pending`, with `data: { commandId, outcome: "pending", result: "none", statusUrl }`. Nothing has run in the request. Poll `statusUrl` (`GET /command/:id`) for progress and the outcome.
- `200` when the key already held a command that has settled: the same body as version 1, from its record. Nothing runs.
- Every refusal, a legacy key's answer and a `none` answer are as in version 1.

**Execution, after the answer.**
- **Wake hint:** the API that answered takes the command over at generation 2 and runs it. Its whole turn, takeover included, runs outside the submitting request's deadline, which ended with the answer: each Policy and compiler call keeps its own limit, and the command keeps the admission deadline Policy stored. It keeps the request's installation attestation and request id. A retry of the key whose command is pending with an expired lease gets a hint too, as version 1 would take it over. A command pending under a live owner gets none.
- **Sweeper:** `POST /internal/commands/sweep`, every minute, takes over any due command, so a command whose hint never ran (a crash between allocation and dispatch) or stopped is recovered.
- **One owner:** every takeover names the generation it saw, and Policy grants it only to the first. Duplicate wake hints and a racing sweep produce one owner; the rest are refused and skip.
- The first takeover marks the intent `claimed` (`dispatch: { state: "claimed", at, claimedAt }`). Policy's summary of a deferred command carries `dispatch: "intended" | "claimed"`; an inline command's carries none.

**Before turning it on.** The API service runs with Cloud Run's default CPU allocation: CPU only while a request is being processed. So a wake hint that runs after its answer may be starved. The owner decided on 2026-12-09 to deliver the wake as its own request, through Cloud Tasks ([design §7](../../../docs/m1-w6-service-worker-design.md)). With `WAKE_QUEUE`, `WAKE_URL`, `WAKE_INVOKER` and `WAKE_AUDIENCE` set, the API enqueues a task before it answers and runs the turn in `POST /internal/commands/wake`. `NONBLOCKING_COMMANDS=on` refuses to start without them. The queue, its invoker, the configuration and the verification are in the [D-4 wake rollout plan](../../../docs/d4-wake-rollout-plan.md).

**Older Policy.** A Policy without D-4 ignores `dispatch` and allocates as for version 1: the requesting worker owns the command with a live lease, and no intent is echoed. The answer is still `202`; the wake hint then runs it at generation 1 without a takeover. Version 2 should be turned on only once Policy carries D-4, so that a crash before the hint runs is recovered as soon as the command is due.

**Service scopes.** A scoped request under version 2 is checked and bound exactly as under version 1 (D-3), before anything is answered.

## Not Policy's contract version

Policy versions its own tokens and admissions (`cv`, `POLICY_CONTRACT_VERSIONS`), and refuses an unsupported one with `contract-version-unsupported`, classified `conflict`. Callers never send those versions. This header is a separate sequence, for callers of `/command`, with its own reason.

## Adding a version

A new version is added to `COMMAND_VERSIONS` in `src/routes/command.js`, together with what it changes. Version 2 is added only behind its flag (`NONBLOCKING_VERSION`, `src/commands/dispatch-deferred.js`). The default stays `1` until a decision says otherwise. Removing a version is a breaking change for anyone who sends it.

## Per-operation evidence

```
GET /command/:id?evidence=operations
```

The parameter is opt-in. Without it, `GET /command/:id` answers exactly as before, with the same Policy reads, so polling costs nothing extra. Any other value is refused with `400` before Policy is asked: an empty value, a repeated parameter, or an unknown selection.

**Access.** The user's own read of the command comes first. Another user's command, or another installation's, is `404` before any record is read.

**What's added to `data`:**
- `operations`: one row per (stage, occurrence), sorted by stage number and then occurrence id. The rows come from the union of four records:
  - the command's bound occurrences;
  - its recorded outcomes;
  - its refused binds;
  - the ledger entries that apply to it.
- `repairOf`, for a repair command.

Each row has this shape:

```
{ stage, occurrenceId, fn, op,
  outcome,
  recorded: { outcome, source, final, reason, steps, operationId, at } | null,
  refusal:  { reason, at } | null,
  ledger:   { status, prior, repairId, claim, claimedAt, source, operationId, settledAt,
              attempts: [{ repairId, status, source }] } | null,
  reconciled }
```

**Two outcomes, kept apart:**
- `data.outcome` is still the command's recorded settlement.
- `operations[].outcome` is the occurrence's current outcome across repairs and reconciliation. It follows Policy's precedence: the settled ledger status, then `ledger.prior`, then the recorded outcome, then `failed` for a refused bind, and otherwise `pending`.
- A pending repair claim stays visible through `ledger.status` and `ledger.repairId`.

**Which ledger entries a row shows:**
- **An original command** shows every entry, including occurrences that a repair added to a stage (ledger-only rows).
- **A repair** shows only the entries it holds. When a later repair claims the same occurrence, the earlier repair still shows its own records, never the later repair's entry. The earlier attempt appears in the entry's `attempts`.

**What's never returned.** Every field is allowlisted. Outputs, arguments and their digests, observations, expansion keys, generations and the request are never returned. A reason is shown in its registered public form, or as `null`.

**An observation, not a decision:**
- The records are read separately, so a read can straddle a settlement.
- Whether a retry or a repair is allowed is still Policy's transactional decision, made when one is requested.
- If any evidence read fails, the request fails with `503 policy-unavailable` (recovery: read again). It never answers with empty evidence.

## Service scopes (D-3, inert)

A service job's request may carry `serviceScope` and `deadline`, on `POST /command` and on `POST /command/:id/repair` (where the deadline is the repair's own). The contract is [docs/service-scope-contract.md](../../../docs/service-scope-contract.md). They are optional fields of version `1`; a request without them is unchanged.

- **Off until activation.** While this api's `SERVICE_SCOPES` is off (the default; any value but `on`, `off` or unset stops startup), a request carrying either is refused `service-scopes-disabled` (403) before anything is read or allocated. Policy refuses them too while its own flag is off.
- **A verified caller only.** Without a verified `X-Caller-Identity`, a request carrying either is refused `service-scope-unverified` (403). Leniency never stands in. A verified request's Policy calls name the installation and the caller (`X-Graffiticode-Caller`); Policy decides whether that caller is a `serviceRuntime`.
- **Policy's own route.** A scoped allocation goes to `POST /v1/commands/scoped`. An older Policy answers 404, allocates nothing, and the request is refused `service-scopes-disabled`.
- **No scope added to a repair.** Policy's repair route is shared, and an older Policy would ignore the scope fields and allocate an unscoped repair. So a repair carrying either field is refused `service-scope-invalid` (400, field `service-scope`) before anything is allocated, unless the original's read confirms a stored scope digest. That is also how Policy refuses a scope on an unscoped original.
- **The echo.** Nothing runs until Policy's answer echoes the scope digest and normalized deadline asked for (for a repair naming no scope, the original's digest). A missing or different echo is refused `policy-unavailable` (503).
- **Policy's refusals** of a scoped request keep their own status and detail: `service-scope-invalid` 400, `service-scope-unverified` and `service-scope-exceeded` 403, `admission-deadline-passed` 409.
- **The worker declares `serviceScopes: 1`** on allocation, lease, repair and the due query, whatever the flag says. Policy checks every effect of a scoped command against its stored scope; the worker runs it as any other.
