# Graffiticode Interpreter Pass: Architecture Design

**Status:** Design proposal / discussion summary  
**Date:** 2026-10-28  
**Plan:** [graffiticode-interpreter-plan.md](graffiticode-interpreter-plan.md), the incremental, release-by-release implementation plan

## 1. Executive summary

Graffiticode should restore a first-class **interpreter pass** after compilation. Compilation becomes a pure, deterministic transformation from a task's code to an immutable model; interpretation supplies the current result consumed by a form and, when explicitly requested, coordinates side effects or durable workflows.

The proposed language interface is:

```text
Code --POST /compile--> Model --POST /interpret--> Result --/form--> Experience
```

`POST /interpret` is a **universal language contract** whose default is the **identity interpreter**. A separate interpreter manifest declares which languages override it (§11). Languages override it only when they need dynamic behavior. For identity languages, the API skips the HTTP call.

Two decisions shape the design:
- **A pipeline is a chain of models, interpreted right to left.** Each task compiles on its own into a reusable model. Each language then interprets its own model, given the previous stage's resolved data: `interpret(A, interpret(B, interpret(C, input)))`. No language has to understand another language's model (§5, "Pipelines").
- **Rust is the only implementation target.** `/interpret` and its identity default are built once, in the shared Rust server and `Dialect` interface, and every `lNNNNr` service inherits them. The Node language services are not changed. Each language first switches to its Rust service with today's semantics, and is upgraded to the interpreter later, as a separate release (§12; see the [plan](graffiticode-interpreter-plan.md)).

Much of this already exists in another form: L0176's READ-01 read stage, `POST /preview/sign`, the form's refresh before expiry, and the policy/broker effect machinery (§2). This design formalizes and generalizes those pieces. Durable workflows are delivered by plan Track E, whose first consumer is [L0188](l0188-language-design.md) (§12).

The design supports four combinations of state and result validity: immutable/indefinite, immutable/expiring, mutable/indefinite, and mutable/expiring. A durable workflow can update its result when state changes **and** refresh expiring presentation credentials without restarting or advancing the workflow.

The central rule is: **Reading or refreshing a form must never unintentionally repeat a business operation.**

## 2. Existing Graffiticode abstractions

- **Item:** Persistent design-time repository of task commits, not itself a runtime business transaction.
- **Task:** `(lang, code)`; task identity/code hash can support compilation caching.
- **Compiler:** Language-selected transformation of code into a model.
- **Model:** `(lang, data)`, the immutable output of compilation.
- **Form:** Browser-facing, language-specific runtime consuming the current result; not merely a static viewer.
- **Broker/grants and egress proxy:** Mediate capabilities and enforce access to external services.

Historically, external side effects in Graffiticode have occurred during **compilation**. This proposal changes that behavior: compilers should become pure and side effects should move to interpretation/execution. Existing caching of compiled models remains useful; dynamic state should no longer require appending upstream state objects to tasks and recompiling.

The renderer pass is the conceptual predecessor of the proposed interpreter pass. It still exists in the Node core, but it does almost nothing (see below). The Rust core has no equivalent.

### What already exists

Several pieces of the interpreter pass exist today under other names. This design should formalize them rather than build them a second time.

| Existing mechanism | Where | Interpreter concept |
| --- | --- | --- |
| A `Renderer` stage. It is pluggable via `config.Renderer`, but it runs *inside* `Compiler.compile`, so its output is part of the compiled (and cached) result. The default normalizes internal records and `Decimal` values to plain JSON. That step is required: without it `{"answer":42}` serializes as `{"_type":"record","_entries":{}}`. No language overrides it. | `languages/l0000/packages/core/src/compiler.ts:2233`, `:2278`, `:2399` | Not the interpreter. Deterministic JSON normalization, which stays in compilation |
| The READ-01 read stage. It re-signs a stored L0176 artifact with a fixed data-only program, never runs the source, and may use only the view-safe functions under `stage: "read"`. | `packages/api/src/read.js`; enforced at `packages/policy/src/policy.ts:387,600` and `packages/broker/src/broker.ts:143` | `interpret(get)` for a saved item |
| `POST /preview/sign`. It is stateless and `no-store`, and re-signs a preview activity through the system preview session. | `packages/api/src/routes/preview.js` | `interpret(get)` for a preview |
| The form refreshes on its own. The L0176 form treats a request as stale 60 s before its `expires` and re-signs through `/preview/sign`. | `languages/l0176/packages/view/src/components/form/expiry.ts`, `sign.ts` | Refresh on expiry, driven by the consumer |
| `cache: false` in the compile envelope. It makes the whole chain uncacheable. | `packages/api/src/data.js:240-244`, `:367-372` | A crude, boolean `expiresAt` |
| Policy invocations, operation ids `invocation/stage/occurrence`, broker write receipts, `jti` claims, and authorize-execution before each step. | `packages/policy/src/policy.ts:1-41`, `packages/broker/src/broker.ts:1-52` | Idempotent, re-authorized effects for `start`/`dispatch` |
| `degrades_without_connection`, and L0176's unsigned `signing: {unsigned, message}` output. | `languages/l0000/crates/core/src/dialect.rs:105` | A declared, visible degraded result (see §10) |

### How routes reach languages today

- **Rust.** Every dialect server is `l0000r_server::serve(dialect, lexicon)`, which serves `app()` from `languages/l0000/crates/server/src/lib.rs:63` through a Cargo path dependency. A route added there appears in every `lNNNNr` service once it is rebuilt. The `Dialect` trait has no render or interpret hook yet.
- **Node, which production runs.** Each language's `packages/api` builds its own Express app. Only helpers are shared from the published `@graffiticode/l0000` core (preflight handler, gateway verifier, egress), never routes, and the per-language apps have drifted apart (l0184 has no `/preflight`, for example). **A route added to L0000's Node server reaches no other language.**

### What happens at compile time today

- **L0176** signs every output during compile (`signForRender`, `languages/l0176/packages/core/src/compiler.ts:134`). It writes to the item bank during compile, but only for an explicit `save-to-itembank <activity>`, which goes through policy and the broker.
- **L0185** fetches URLs during compile, with an in-process 60 s cache (`languages/l0185/crates/core/src/fetch.rs`). So a given task id does not always produce the same data.
- **L0013** `snap` renders in headless Chrome and uploads a PNG to GCS during compile. The object path is fixed per item (`thumbnails/{item}.png`, `languages/l0013/packages/core/src/snap.ts:319`) and is overwritten on every snap. The content hash is only a cache-busting query parameter on the returned URL (`:486`). So repeated captures can produce different bytes, and an older capture can overwrite a newer one.
- **Other nondeterminism**, with no external effect:
  - L0176 stamps dynamic-content tables with a timestamp reference (`"graffiticode-" + new Date().toISOString()…`, `languages/l0176/packages/core/src/items.ts:64`).
  - L0182 draws survey versions at random and records the draws in process-local state during compile (`languages/l0182/packages/core/src/source.ts:123`). *(Resolved by a pure draw (2026-12-01); ordinary input-independent programs then interpret by identity, [c4-identity-alternative.md](c4-identity-alternative.md).)*
  - L0176's `init <activity>` operator signs during compile, separately from `signForRender`.

  Removing the effects above does not make these compilers deterministic.

## 3. Goals and non-goals

### Goals

1. Preserve immutable, reusable, cacheable compiled models.
2. Support static languages without requiring custom interpreter code.
3. Support time-limited presentation resources, such as signed Learnosity requests and document URLs.
4. Support durable, event-driven workflow/saga execution with stable form URLs.
5. Allow workflow state changes to update or invalidate the API's cached result.
6. Keep read/refresh operations distinct from state-advancing operations.
7. Keep language-specific semantics in language implementations, not in the generic API.
8. Respect tenant, identity, grants, and authorization boundaries in all caches and effects.

### Non-goals

- Recompiling a task on each workflow transition or token refresh.
- Treating the API result cache as the authoritative store for durable workflows.
- Automatically starting business transactions on a form GET.
- Requiring every language to implement a nontrivial interpreter.
- Choosing a particular durable workflow engine in this design.

## 4. Universal language endpoint

### Recommendation: `POST /interpret`

Use `/interpret`, not `/execute`, as the language endpoint. *Interpret* names the general abstraction: it may return an identity result, refresh a signed representation, or handle explicit execution operations. *Execute* would be misleading for read-only projection.

| Endpoint | Language contract | Purpose |
| --- | --- | --- |
| `POST /compile` | Required | Purely transform code into an immutable model |
| `POST /interpret` | Universal, with L0000 default | Interpret model under an explicit operation and return a result |
| `/form/:id` | Platform/browser-facing route | Deliver the current form-facing result |

### L0000 default

A compiled model is one of two kinds, recorded in its envelope:

- **A value model** is already fully evaluated. The compiler produced its value because nothing in the program reads its input and it has no effect intents. Constant expressions are folded: `1 + 2` compiles to `3`, not to a plan that adds.
- **A plan model** is an executable plan. It reads its input, or carries effect intents, or both.

Input independence alone doesn't make a model a value. An input-independent plan that the compiler did *not* evaluate still needs evaluating. So the rule is that the compiler evaluates every input-independent, effect-free program to a value model, and only plans are left to interpret.

L0000's default `get` follows from the kind:

```ts
function interpret({ model, operation, input, mode }: InterpretRequest): InterpretResult {
  if (operation !== "get") throw new UnsupportedOperationError(operation);
  if (model.kind === "value") return { data: model.value };   // identity
  return { data: kernelEvaluate(model.plan, input) };         // the kernel evaluator
}
```

- **Identity is the default for value models.** For these the API skips the network call (§8).
- **The kernel evaluator is the default for plan models.**
- Both defaults are on the `Dialect` trait. A dialect overrides `interpret` only for behavior the kernel doesn't have (§5, "Pipelines").

A language can override `/interpret` to provide more capabilities. The API may skip the network call for a language that declares the identity implementation, but the **contract stays the same for every language**.

As §2 shows, every Rust dialect server inherits L0000's routes, while the Node servers don't. Because Rust is the only implementation target (§11), L0000 *can* provide the default by inheritance:
- the route goes in the shared server's `app()`;
- the default handler goes on the `Dialect` trait.

**Failure behavior:** If a language declares a non-identity interpreter and that interpreter fails, return an error. Do not silently substitute the compiled model. A *declared, visible degraded result* is different from a fallback and is allowed: L0176 without a connection returns an unsigned preview marked `signing: {unsigned, message}`. The language chooses that result and labels it in the result itself. The platform never substitutes it.

## 5. Interpreter operation contract

A single endpoint can be operation-aware:

```ts
type InterpretOperation = "get" | "start" | "dispatch";

interface InterpretRequest {
  model: unknown;
  operation: InterpretOperation;
  executionId?: string;
  event?: unknown;
  context?: {
    tenantId?: string;
    principalId?: string;
    authorization?: unknown;
    idempotencyKey?: string;
  };
}

interface InterpretResult {
  data: unknown;
  executionId?: string;
  stateVersion?: number | string;
  expiresAt?: string;
}
```

These types are **illustrative**, not a finalized wire schema. In particular, the platform should define whether the interpreter receives a full model, a model reference, or both; how authorization is conveyed; and the schema for `event`.

- **`get`:** Read or regenerate the form-facing projection. May refresh expiring presentation resources. Must not initiate or advance a business transaction.
- **`start`:** Explicitly initiate an execution, including authorized side effects. Return or identify the execution.
- **`dispatch`:** Explicitly deliver an event/command to an existing execution, such as an approval or cancellation. Validate permissions and idempotency.

The `get` operation may perform a narrowly scoped, repeatable signing action, but it should not mutate authoritative business workflow state. Treat `start` and `dispatch` as commands, not reads.

For long-running workflows, `/interpret` need not block until completion: `start` may return an `executionId` and initial state while the workflow engine proceeds asynchronously.

### Mapping onto policy and the broker

The operations reuse the capability machinery that already exists, rather than adding a second effect path:

- **`get`** runs as policy stage `read`. It may call only the language's view-safe functions (`viewSafeFunctionsForLang`), it needs no execution plan, and it never runs program source. This is exactly the READ-01 rule.
- **`start`** (and, later, `dispatch`) runs under a policy invocation. Each command is a stage, so every external effect is a broker operation with id `invocation/stage/occurrence`.
- **No direct writes.** An interpreter never calls an external write API directly. Every protected effect goes through the broker, which asks policy to authorize the execution before each step and never caches that answer.

### Immediate commands

`start` is needed now, for L0176 item-bank saves and L0013 snapshots (Phase 3). That is an **immediate command**: one invocation, a bounded run, and a persisted outcome. Durable workflow orchestration is something else: long-lived executions, `dispatch`, state versions, and published projections. It is delivered by plan Track E, whose first consumer is [L0188](l0188-language-design.md) (§12). Immediate commands don't depend on it.

Broker receipts deduplicate *external writes*: one receipt per operation id. They do not deduplicate the command itself. So a command has its own identity, inputs and lifecycle.

**Identity.**
- A command is identified by `(uid, idempotencyKey)`, and the caller must supply the key. Policy already supports this: `allocate` reuses an invocation for a known key and refuses the key if the binding differs (`packages/policy/src/invocations.ts:57`).
- Without a key, every request allocates a new invocation, which is today's behavior. So **`start` requires an idempotency key**; a command without one is refused, not run.
  - **Temporary exception: the compile-to-command bridge** (plan D2). Until each language's bridge is retired (plan D4), a legacy compile that reaches an effect is translated into a `start`. It uses the caller's key if one was supplied, and otherwise a fresh key per request, which is today's behavior.
- **A key's execution protocol is decided once, at allocation, and never changes** (plan D2a).
  - Policy records `legacy` or `command`, plus the command id, atomically with the key. The first allocation wins under concurrency, and a preliminary lookup never decides.
  - A `legacy` invocation stays on its admitted plan at its pinned revisions. A `command` invocation is continued from its command record and is never recompiled.
  - New keys allocate as `command` only while the language's `COMMANDS_LNNNN` flag is on.
- **A command-aware API is the rollback floor** (plan D2b). Activation and rollback are per-language flag flips, never an API rollback below the release that understands command records.
- **L0013 snapshots become brokered, receipted commands** (plan C5), replacing direct uploads with the compiler's own service account:
  - per-intent scopes (a provider connection or an item) within the chain's one invocation;
  - a capture sequence bound into the upload, so an older capture never replaces a newer one.
- The key is bound to the command's input: the existing `connectionId`, `taskId` and `inputDigest`, plus the model digest. Reusing a key with a different binding is a conflict, not a replay.

**Pinned inputs.**
- A command may resolve data before it acts. An example is a chain in which an L0185 stage fetches rows and a downstream stage saves them.
- A retry that re-resolved could get different data. It would then present the same broker operation id with different arguments, and the broker refuses that as `operation-id-reused` (`packages/broker/src/broker.ts:429`).
- So before its first effect, a command persists, in its command record:
  - the resolved inputs, or a snapshot of them with its digest;
  - the model digest;
  - the implementation revisions it ran under (compiler, interpreter, `REGISTRY_VERSION`).
- **Replaying a recorded observation.** A retry or recovery of a recorded observation, or of a write built from one, reuses the record and never fetches again. A retry that can't load the record fails rather than fetching afresh. This is what prevents `operation-id-reused`.
- **Scheduling a new observation.** A new observation, such as the next poll of a provider job, is a new occurrence. It is allocated and recorded before the read, and once recorded it falls under the replay rule. A poll therefore can't replay an old "still running" answer forever, and a retry can't change what an earlier observation saw.

**Effect intents come from the model.**
- Today L0176's save plans exist only in a WeakMap tied to one compile (`languages/l0176/packages/core/src/compiler.ts:77`). That is how `save-to-itembank` can save only an activity built by the same compile.
- Once compilation and `start` are separate requests, that guarantee has to live in the model. The compiled model carries **validated effect intents**, each with a **stable occurrence id**.
- `start` executes only intents found in the model whose digest it is bound to. The occurrence ids give the broker operation ids (`invocation/stage/occurrence`), so they must not change between attempts.
- **Runtime-expanded effects** are admitted as occurrences of the model's intents, not as new effects:
  - **Intents.** An intent declares its registered function, its scope and its expansion bounds, for example "up to 100 sessions per batch, drawn from the retained cohort".
  - **Occurrences.** A runtime occurrence, such as the third batch, has an expansion key derived from the pinned model and recorded observations.
  - **Ids stay one segment.** An occurrence's id is a single segment, so `invocation/stage/occurrence` and Policy's validators are unchanged. It is a reserved prefix plus a hash of canonical `{intentId, expansionKey}`, and both fields are kept separately.
  - **Persisted before dispatch.** Each occurrence is persisted with its id and arguments.
  - **Checked by Policy.** At authorize-execution, Policy checks that the occurrence names an admitted intent, stays within its scope and bounds, and has an id that matches its encoding.
  - **Immediate commands unchanged.** An intent with exactly one occurrence keeps its static id.

**Provenance and admission are separate.**
- **Model provenance** describes the model and nothing else: language, task id, model digest, compiler revision, `REGISTRY_VERSION`. Because it names no caller, the model can be reused across callers and invocations.
- **Command admission** is today's admission: bound to one invocation, user, connection, stage and revision (`packages/policy/src/tokens.ts`). It also binds, with authentication, the **ordered list of stage model digests** for the chain it admits, one per stage id (`s0` = head).
- A command runs only when every stage's model matches the digest its admission binds for that stage id.

**Lifecycle.**
- **`pending`:** claimed and not yet finished. The command record and its key are claimed atomically, before any effect, the same way the broker claims a receipt.
  - A concurrent duplicate gets `pending` with the command id, and polls. It never blocks indefinitely.
  - The claim carries a **lease**. If the process dies, the lease expires, and a **recovery owner** takes the command over: the next retry with the same key, or a reconciler.
  - Taking over is safe because the pinned inputs and stable occurrence ids lead it to the same broker receipts. Writes that already happened are replayed from the receipts, not repeated.
- **Fencing.** An expired lease does not stop the original worker: a paused worker can resume after another has taken over. So every ownership carries a **fencing generation**, which increments on each takeover.
  - **Every command-record write is conditional on the writer's generation:** installing the snapshot, recording progress, recording the outcome and committing the result. A worker whose generation is no longer current has its writes refused, and it stops.
  - **The artifact is delivered from the committed result, not written under the fence.**
    - The result the current owner commits with the outcome is the only content the artifact can receive.
    - Delivery is idempotent, and content whose digest differs from the committed one is refused.
    - So a stale deliverer can write only the committed content, and a stale worker's own result never reaches the artifact.
    - A delivery interrupted by a crash is completed by recovery from the committed result (plan [B5](b5-commands-plan.md), §6).
  - **The pinned inputs are installed exactly once**, by compare-and-set: create if absent, under the current generation. A later owner reads the installed snapshot and never replaces it, even if it would have resolved something different.
  - **New effects are fenced at authorization.** A stale worker might also try to *start* an operation after takeover. So the effect-authorization path checks ownership:
    - Each execution token policy mints for a command carries the command's fencing generation.
    - Policy's authorize-execution, which the broker calls before every step (§5), refuses a token whose generation is no longer current.
    - So a stale worker can't begin a new operation or a new step.
  - **The broker's receipt claim is the deciding point** for an operation authorized just before a takeover:
    - Whichever worker claims an operation id first owns that operation's outcome.
    - If the stale worker claims first, the new owner later finds the claim and gets its recorded outcome, or `uncertain`.
    - If the new owner claims first, the stale worker gets the replay and writes nothing.
    - Either way each write happens at most once, and the command record, written only under the current generation, aggregates every operation's receipt (below). An effect by a stale worker is therefore never missing from the terminal outcome, or from a repair command.
  - **Effects already in flight** when ownership changes are covered by the broker, not by the fence. A broker operation that a stale worker started holds its receipt claim. The new owner, presenting the same operation id with the same pinned arguments, gets that operation's recorded outcome, or `uncertain` if it never finished, and never runs it a second time.
- **Each broker operation has its own outcome**, mapped from the broker's: `completed`, `failed` (that operation wrote nothing, `packages/broker/src/broker.ts:464`), `partial` (some of its steps completed; the broker persists each one at `receipts/{id}/steps/{n}`), or `uncertain` (`packages/broker/src/broker.ts:14-25`). The command record keeps **every** operation's outcome, not just the last one.
- **The command's outcome aggregates its operations:**
  - `completed`: every operation completed. Carries the recorded result.
  - `failed`: **no write happened anywhere in the command.** Every operation `failed`, or none was reached. Only then is it safe to try again with a new key.
  - `uncertain`: any operation is `uncertain`. Uncertainty is never dropped while any write's outcome remains unknown.
  - `partial`: otherwise. At least one write happened, and at least one operation did not complete. This includes an earlier save that completed followed by a later one that `failed`, the two-save case L0176 already tests (`languages/l0176/packages/core/src/brokered.test.ts:401`).
- **A retry returns the recorded outcome**, and never upgrades `partial` or `uncertain` to `completed`. Resolving either one is an explicit act: reconcile against the provider, or issue a **repair command**.
- **A new idempotency key alone is not a repair.** A new `start` on the same model executes *all* of the model's intents again, including the ones that already wrote.
- **A repair command is its own kind of command.** It names the original command, and its own idempotency key binds `(original command id, selected (stage, occurrence) pairs)`.
- **An intent is identified by stage and occurrence together.** Two stages can contain the same program and so produce identical occurrence ids, so an occurrence id alone is ambiguous. `(command, stage, occurrence)` is used throughout: repair selection, the ledger, outcomes and materialization. Broker operation ids already include the stage (`invocation/stage/occurrence`).
- **It selects only intents whose recorded outcome is `failed`**, by occurrence id. Policy refuses to admit it if the selection includes any operation recorded `completed`, `partial` or `uncertain`. Those need reconciliation against the provider first, which records the operation's actual outcome.
- **It runs against the original command's pinned snapshot and model digest**, under a new invocation, so its operations get new operation ids, and its outcome is aggregated on its own.
- **Repair eligibility is claimed in a shared repair ledger.** Checking the original's `failed` outcome is not enough on its own:
  - Two repairs with different keys could both pass the check and run the same intent under different operation ids.
  - A later repair could re-run an intent an earlier repair already completed, because the *original* outcome stays `failed`.
  - So the ledger is keyed by `(original command id, stage id, occurrence id)`, independently of any repair's idempotency key.
  - Before admission, a repair claims every occurrence it selects in one transaction. It succeeds only if each one's original outcome is `failed` and it has no ledger entry, or only entries whose repair ended `failed`.
- **Stages the original never reached.** Under a chain plan, the first failing stage stops the chain (`packages/api/src/data.js:323`, spec ADMIT-03). The stages downstream of it have no outcomes and no pinned inputs, so repairing the failed stage alone can't complete the original command.
  - Such stages are recorded in the command record as `not-reached`, beside the outcomes of the stages that ran.
  - A repair that completes the last failed occurrence of a stage then **resumes** the chain from the next stage to its left:
    - The repaired stage's resolved output (§5, materialization) becomes that stage's first pinned input, installed once by compare-and-set under the repair's fencing generation.
    - Each `not-reached` stage then runs as a normal part of the repair: same invocation, same stage ids, its own intents claimed in the ledger as `(original command, stage, occurrence)`.
  - Resumed stages can fail too. The repair's outcome aggregates them like any other, and stages beyond a new failure stay `not-reached` for a later repair.
  - **A stage that failed partway cannot resume until it completes.** Repair selects only `failed` occurrences, so a stage with a `partial` or `uncertain` operation blocks resumption until it is reconciled (above). The chain past it stays `not-reached`.
  - An occurrence whose latest repair is `pending`, `completed`, `partial` or `uncertain` blocks any other repair from selecting it. A `pending` repair's lease and fencing generation work exactly as for commands.
  - The ledger entry records the repair's outcome for that occurrence, so the ledger is the occurrence's current outcome across the original and every repair.
- **Repairs go only through the ledger.** Compiling a model that contains just the remaining intents and starting it as an ordinary command would bypass the ledger, and could repeat an intent a repair is also running. It is not a supported repair route.
- **Artifact publication after a repair.**
  - A repair never publishes its own outputs as the artifact: a completed subset must not replace the full item result.
  - Once the ledger shows every occurrence of the original command `completed`, through the original or any repair, the platform **assembles** the artifact.
  - **Assembly is a language-provided, pure materialization, not a concatenation.** Occurrence outputs are not the program's result. L0176, for example, returns its final expression, which may combine, transform or ignore what its saves returned.
    - Each language whose model has effect intents implements a `materialize(model, pinnedInputs, occurrenceOutputs) → result` hook on the `Dialect` trait. It is called per stage, with that stage's model, its pinned input, and the outputs recorded under that stage id.
    - The chain's artifact is materialized right to left: each stage's materialized result is the next stage's pinned input.
    - **Materialization replays recorded observations, never live ones.** A stage's pinned input doesn't always determine its output. An L0185 stage can receive `{}` and fetch external data that has since changed or disappeared. So a command records, for every stage it ran, either:
      - each external read's result, keyed by the stage and the read's occurrence; or
      - the stage's resolved output as a whole.

      Materialization replays those records, and only a stage that the registry declares **pure** (no external reads, no effects) is re-evaluated from its pinned input. Materialization makes no network calls. A stage with neither a record nor a pure declaration fails materialization, and nothing is published.
    - The hook re-evaluates the original model against the pinned inputs, and each effect intent evaluates to its recorded completed output instead of acting. It has no other inputs, so it is deterministic.
    - It may not call the broker or any external API. A materialization that reaches an intent without a completed output fails, and nothing is published.
    - The result is what the original command would have produced had every occurrence completed the first time.
    - A language without the hook can't have an artifact assembled after a repair. Its repairs complete the ledger, but the artifact is replaced only by a new, fully completed command.
  - The materialized result is committed under the latest repair's fencing generation and delivered from that commit, by the same rule as a command's artifact (above), and only if the artifact's current version is still the one the original command found. A newer completed command for the same item supersedes it, and the assembly is discarded rather than overwriting newer work.
  - Until every occurrence has completed, the current artifact stays in place.

**Command outcomes are not artifacts.**
- A command's outcome is stored in its command record.
- Only a `completed` outcome that produces a usable result replaces the **artifact** that connection and publication views read (§8).
- **Completion and a usable result are separate facts.**
  - A command can complete every write and still have no result to publish, for example when the head stage's response is lost.
  - The program's result isn't reconstructed from the operations' outputs, since the final expression may transform or ignore them. Only `materialize` (B6) can rebuild it.
  - Until then the command is `completed` with no result, and the current artifact stays in place.
- A `failed`, `partial` or `uncertain` command leaves the current artifact in place.

### Pipelines

Tasks compose into chains (`id0+id1+id2`). Today they compile right to left: each stage's compiled *output* is the next stage's input `data` (`packages/api/src/data.js:318`).

**Proposed: a pipeline of models, interpreted right to left.**

```text
models:  compile(A)  compile(B)  compile(C)        each independent, cached by task id
result = interpret(A, interpret(B, interpret(C, input)))
```

- **Each task compiles on its own** into a reusable model. Compiling no longer receives the upstream stage's data.
- **The API interprets the models right to left.** It calls each stage's language with that stage's model and the previous stage's resolved result. The tail receives the chain's initial input.
- **Each language interprets only its own model.** An L0185 interpreter fetches and shapes rows, and the next language receives those rows and applies its own operations. No language has to preserve, understand or run another language's model.

**A model describes a computation that accepts runtime input.**
- This is the architectural change. A compiler can no longer eagerly evaluate an expression that depends on input, because the input doesn't exist when it compiles.
- A model is therefore a validated, language-specific program or plan, and evaluating its input-dependent parts moves into that language's interpreter.
- **Static items stay identity.** An input-independent, effect-free program compiles to a *value model*, which is interpreted by identity. Anything else is a *plan model* (§4, "L0000 default").
- **The default interpreter for a plan is the kernel evaluator.** The shared Rust kernel can run a compiled plan against its input, so the `Dialect` trait's default `interpret` evaluates the plan with the input bound to `data`. That means most dialects need no interpreter code of their own:
  - A dialect overrides `interpret` only for behavior the kernel doesn't have, such as signing or fetching.
  - It interprets its own operations through the same `Dialect::eval` it uses today.

**Three rules hold for every pipeline:**
1. **Cache by model and input.**
   - A stage's result depends on its model digest, the digest of its resolved input, its interpreter version, and any authority it ran under. It is cached under all of those, never under the task id alone.
   - A stage's `expiresAt` can be no later than its input's, so a result is never valid longer than what it was computed from.
   - Its `cache` class is at least as strict as its input's (§7).
2. **Presentation credentials stay out of intermediate data.**
   - Signing and other per-viewer presentation happen only for the final consumer, after the data pipeline. That means in the head's interpretation, never in a stage whose output feeds another stage.
   - **The interpreter is told which it is doing.** Each `get` carries a **mode**, set by the API and never by the language:
     - `evaluate`: produce data for the next stage;
     - `present`: produce the result the final consumer receives.

     The API sends `present` only to the head, and only on a read for a consumer (`/data`, `POST /compile`, `/form`). It sends `evaluate` to every other stage.
   - **Registry policy is per mode.** A language's declaration (§11) caps its `cache` class separately for each mode. For example, L0176:
     - In `evaluate` it never signs, and is capped at `shared` (or `private` behind a connection), because unsigned activity data holds no credentials.
     - In `present` it signs, and is `no-store`.

     So L0176 can feed a downstream stage unsigned, and the blanket `no-store` only applies to what reaches the consumer.
   - An intermediate result classified `no-store` is still refused when it would feed a downstream stage. With per-mode policy that only happens when a language misbehaves.
   - **The refusal applies only to declared (upgraded) stages** (plan B3). A legacy-adapter stage forwards its output downstream exactly as today, including L0176's signed output in `L0176→L0176` chains. Its `no-store` class still keeps it out of every cache, and the API logs such chains until L0176's upgrade makes its intermediate output unsigned.
   - **The mode is part of the cache key**, because the same model and input give different results in the two modes.
3. **Commands stay explicit.**
   - A form read never executes a business write, at any stage.
   - An explicit command uses **one invocation across the whole chain**. Each stage has a stable stage id from its **position in the chain**, numbered from the head: `s0` is the head, as in today's chain admission (`packages/api/src/data.js:128`). Interpreting right to left changes the order stages run in, not their ids.
   - Each stage's resolved input is pinned before its first effect (§5, "Immediate commands"), so a retry reaches the same broker operation ids.

This removes the need for any cross-language machinery:
- foreign expressions don't have to survive downstream compilers;
- the head needs no versioned handlers for foreign operations;
- there is no cross-language residualization.

Each language still needs its own boundary between compile and interpret.

**Producer and interpreter pairs.**
- By default a stage's model is interpreted by its own language.
- There is one existing exception: when every task is L0158, the form is served as L0176 (`RENDER_LANG` in `packages/api/src/routes/form.js:14`), so a model one language produced is interpreted by another.
- That generalizes into **registry-approved producer → interpreter pairs**, starting with L0158 → L0176.
- One mapping drives both routing (which language's `interpret` runs for a model, replacing the hard-coded `RENDER_LANG`) and provenance validation (Phase 1). The two can therefore never disagree.

## 6. Interpreter behavior is compositional, not a fixed enum

The early shorthand distinguished **identity**, **immediate**, and **durable** interpreters. The hybrid example shows that these are not mutually exclusive classes. Two independent properties better describe the result:

| State | Indefinite projection | Expiring projection |
| --- | --- | --- |
| Immutable | Static chart or spreadsheet | Learnosity preview with expiring signature |
| Mutable | Workflow status display | Workflow status with expiring signed resources |

The same durable workflow may publish state-change updates and periodically need a fresh form-facing projection.

### Identity

`get` returns the model unchanged. There is no independent execution state and no interpreter call is needed in the optimized API path. `start` and `dispatch` are unsupported unless overridden (proposed: a "message not understood" error; see §13).

### Immediate projection

An interpreter computes a result, such as a signed Learnosity preview request or freshly fetched L0185 data. When the result expires, the consumer calls `get` again **without recompiling**.

Whether the result may be cached depends on what it contains:
- A result **with bearer credentials** (signatures, signed URLs, tokens) is never cached server-side. This is an existing rule: "Responses carrying signed authority are not cacheable" (`docs/graffiticode_capability_policy_spec.md:347`).
- An **unsigned, viewer-independent** result, such as L0185's fetched data, may be cached until its `expiresAt`.

### Durable execution

An explicit `start` creates an execution. A workflow engine maintains authoritative durable state, handles timers/events/approvals, and performs authorized effects. It publishes a new projection or invalidation on state changes. `get` reads the current state/projection and may refresh expiring resources, but does not advance the workflow.

### Hybrid durable + expiring

Example: a claim workflow is waiting for approval. The durable state contains a document ID, while the form needs a signed document URL valid for ten minutes. The workflow's state version remains unchanged as the URL expires. `get` reinterprets the *current* state to produce a new signed URL; the workflow is not restarted or advanced.

## 7. State, projection, and caching

Separate three things:

1. **Compiled model cache:** Immutable model keyed by task/code identity and relevant compiler version/configuration.
   - **Stage result cache:** a stage's interpreted result, keyed by model digest, input digest, interpreter version and authority (§5, "Pipelines"). This is used only for results whose class allows storing them.
2. **Authoritative execution store:** Durable state and event history, owned by the workflow/interpreter infrastructure.
3. **API result cache:** Current **materialized form-facing projection**, potentially expiring, owned by the platform for efficient delivery.

The API result cache is not the source of truth for a durable saga. It can be rebuilt from authoritative state after eviction or failure.

### Two invalidation mechanisms

A cached projection is valid only if **both** conditions hold:

```text
projection.stateVersion == currentExecution.stateVersion
AND
now < projection.expiresAt  (if an expiration exists)
```

- **State change:** The workflow interpreter publishes a replacement projection or invalidation to the API.
- **Time expiration:** The API invokes `interpret(get)` against current execution state to refresh the projection.

A state-change event may race with a token refresh. The API must avoid publishing a projection generated from an obsolete state version.

### Publish versus invalidate

- **Invalidate:** On workflow transition, remove cached projection; next read invokes `get`.
- **Publish/update (preferred):** On transition, interpreter sends a new projection to the API. Reads are fast and subscribers can receive updates immediately.

Publishing requires reliable delivery or reconciliation and **monotonic version checks**. An update with an older version must not overwrite a newer result. Invalidating remains a useful fallback, especially when the interpreter cannot cheaply produce a complete projection at transition time.

### Cache classification and expiry

Expiry and cacheability are different properties. A signed Learnosity request and a public L0185 fetch can expire at the same moment and still need opposite storage policies. So a result carries both:

- **`cache`** says where the result may be stored. It is one of these classes:

  | `cache` | Meaning | API compile cache (Firestore `compiles/`) | `Cache-Control` (browser / CDN) |
  | --- | --- | --- | --- |
  | `immutable` | A function of the task ids alone | Stored | `<visibility>, max-age=31536000, immutable` (today's default) |
  | `shared` | Viewer-independent, holds no credentials, valid until `expiresAt` | Stored, keyed as below, until `expiresAt` | `<visibility>, max-age=<seconds to expiresAt>` |
  | `private` | Depends on the viewer or connection, holds no bearer credentials | Not stored | `private, no-store` |
  | `no-store` | Holds bearer credentials (signatures, signed URLs, tokens) | Not stored | `no-store`, today's `setNoStoreCacheHeaders` |

- **`expiresAt`** says when a consumer must call `get` again. It never widens the class: a `no-store` result with a ten-minute `expiresAt` is still never stored.
- **Visibility** is a third, independent property, and it comes from the *request*, not the result.
  - A private task can produce viewer-independent data that still requires authorization to read.
  - So `shared` means "the same for every *authorized* viewer". It does not mean public.
  - `<visibility>` in the table is `public` only for an anonymous read. That can return only public tasks, because private ones throw NotFound. Every authenticated read is `private` (`packages/api/src/routes/data.js:110`, as today).
  - Likewise, a stored `shared` entry is read only through the same task-visibility check as a compile cache read.

**The classification is trusted, not asserted.**
- The language's declaration in the interpreter manifest (§11) sets the *least restrictive* class each language may return.
- The API applies the stricter of that declaration and what the result envelope says.
- The existing rules still apply on top: protected or connection chains (`packages/api/src/data.js:231-244`) are at least `private`.
- So a compromised or buggy language server cannot turn a signed result into a cached one.
- The boolean `cache: false` envelope field maps to `no-store` until languages move to the classification.

For a `shared` result, the cache key must cover more than the model hash. It always includes the input digest. Where they apply, it also includes the execution ID, state version, and interpreter/configuration version.

### Cutover from today's cache

Server-side versioned keys are not enough to cut over. Responses already cached elsewhere can't be invalidated from the server:
- Every cacheable `/data?id=…` response today is sent `max-age=31536000, immutable`. Browsers and the CDN may hold it for a year under its URL.
- Existing Firestore `compiles/` entries for L0185 contain fetched output, not the fetch model the new compiler produces.

So the cutover follows the L0158 compile-generation precedent (`packages/api/src/generation.js`). That precedent is already per language, which fits a per-language switch to Rust (§12): each language gets its new generation when its routing switches.
1. **A versioned request URL.** Interpreted results are served under URLs that carry the interpreter generation (a `generation` parameter, as L0158 uses). A URL that browsers and the CDN have never cached can't be answered from those caches.
   - **This needs consumer changes; forms don't move by themselves.** `/form` puts the generation in its `?url=`, but the shared View (`@graffiticode/l0000-view`) ignores `?url=` and builds its own `/data?id=…` request (`languages/l0000/packages/view/src/lib/api.ts:29`).
   - Today L0176 works around this with an SWR middleware that copies the generation onto the View's data load (`languages/l0176/packages/view/src/generation.ts`).
   - Generalize that into the shared View: it reads the generation from `?url=` (only when that URL names the same id), puts it on every `/data` and `POST /compile` request, and includes it in its SWR cache keys, so cached data from two generations never mixes.
   - Then remove the L0176 middleware. Languages pick the change up by upgrading `@graffiticode/l0000-view`, so the generation can't go live until every migrated language has upgraded.
2. **A generation in the store key.** Firestore compile entries are keyed by the generation (`generationKey(id, generation)`, as for L0158), so the new code never reads an old entry.
3. **Legacy entries are rejected.** An entry without the model envelope (Phase 1) is legacy. It is recompiled, never served as a model, so fetched L0185 output is never mistaken for a fetch model.
4. **Invalidation at rollout.**
   - Purge the CDN's cache for `/data` once the new generation is live.
   - Browser copies under old URLs can't be purged. They age out, and nothing the platform generates links to them any more.
   - Old URLs embedded elsewhere, such as agents' saved links, keep returning their old, still-valid data until they expire. Only a new URL gets the new behavior.

`expiresAt` from the interpreter should be authoritative for the projection's lifetime, subject to platform safety margins and security limits. Language-level TTL defaults and task-level overrides are possible future conveniences, but neither should extend a resource beyond its actual expiry. Task cache policy should be metadata rather than changes to program code where possible.

**Do not conflate TTL with durable workflow retention.** A result may expire while execution state remains indefinitely or according to a separate retention policy.

## 8. Form and API behavior

**Today's flow.** `/form` does not compile or build a result. It resolves the head task's language, builds a `/data?id=…` URL, and **redirects** to the language server's own `/form?url=<that /data URL>` (`packages/api/src/routes/form.js:52-92`). The language's form then fetches `/data` itself.

What `/data` returns depends on how the item is viewed:

- **Plain view.** The compiled result.
- **Through a connection.** The recipient's own current private **artifact**, the stored result of an earlier run, re-signed under a `read` invocation (`buildReadArtifact`, `packages/api/src/read.js:52`). The source is never run.
- **Through a publication.** The artifact the publication **pins**, read under the *publication's* authority rather than the viewer's (`buildReadPublished`, `packages/api/src/read.js:90`).
- **When the artifact is missing or incompatible** (made under another `REGISTRY_VERSION`), the view fails with a specific reason (`artifact-not-found`, `published-artifact-unavailable`, `artifact-incompatible`). It does not run the program. Getting a result needs an explicit run or republish.

**L0176's refresh today is narrower than "refresh before expiry"** (`languages/l0176/packages/view/src/components/form/Form.tsx:85-120`):

- Staleness is checked **once per content, before Learnosity is initialized** (60 s before `expires`, `expiry.ts`).
- An assessment that is already initialized keeps running past `expires`. It is never re-signed or re-initialized because time passed, so the learner's answers are never lost.
- A stale **questions** activity is re-signed through `POST /preview/sign`, under the system preview session.
- A stale **items** activity is *not* re-signed. It can load bank items the system consumer can't see, so it is reported as expired instead.

**Proposed flow.** Keep the redirect. `GET /data` is where the API interprets the chain right to left (§5, "Pipelines"), skipping the call for value models. These rules carry over unchanged:

- **Artifacts and publications survive interpretation.** For a connection or publication view, `get` interprets the selected **artifact**, not a fresh compile of the model. It keeps the existing selection, the authority (the recipient's, or the publication's), and the failure reasons. A missing or incompatible artifact still requires an explicit `start` (run) or republish, never an implicit one. An artifact *is* the persisted result of a run (see Phase 3).
- **Refresh preserves the user's state.** A refresh replaces only the presentation parts of a result (signatures, URLs). A consumer refreshes only before it has initialized the content or while it is idle. It never re-initializes content the user is working in, and never discards their input.
- **Refresh keeps its original authority.** A refreshing `get` runs under the same authority as the result it replaces: the same connection, the same publication, or the system preview session for content that session originally signed. When that authority can't produce a valid result (L0176's bank-backed items), the consumer reports expiry. It never re-signs under a different identity.

Within those rules, refresh becomes general. A result with `expiresAt` tells the consumer when to ask for a fresh `get`, through `/data` or a dedicated refresh route, and `/preview/sign` becomes one case of that mechanism.

Durable executions (plan Track E, §12): a stable `/form/:itemId` URL resolves the task/model and the current execution, if any. If several executions exist for the same model, the platform needs a selection rule or an explicit selector such as `/form/:id?execution=...`.

Conceptual read path for `/data`:

```ts
// Every path returns the same result envelope (Phase 1): data plus the
// metadata consumers need — cache class, expiresAt, and refresh metadata
// (authority to refresh under, whether refresh is allowed once started).
async function getFormResult(itemId, viewer, initialInput): Promise<ResultEnvelope> {
  const models = await resolveCompiledModels(itemId);  // index 0 is the head, as in the chain
  let input = inputEnvelope(initialInput);             // { data, cache, expiresAt }

  for (let index = models.length - 1; index >= 0; index--) {   // run right to left
    const model = models[index];
    const stage = `s${index}`;                         // ids keep chain positions: s0 is the head
    const mode = index === 0 ? "present" : "evaluate"; // set by the API, never by the language

    // Mixed chains during migration (§12): a legacy stage runs today's /compile.
    if (isLegacy(model.lang)) { input = await legacyCompile(model, input, stage); continue; }

    // Registry-approved producer -> interpreter pair (§5), e.g. L0158 -> L0176.
    const interpreter = interpreterFor(model.envelope.producer);
    validateProvenance(model.envelope, interpreter);

    let out;
    if (model.envelope.kind === "value") {
      out = combine(identityResult(model), input);    // value models ignore input; combine is a no-op on data
    } else {
      // Look up and store only when the input's restrictions allow storing at all.
      const cacheable = isStorable(input.cache);
      const key = cacheable && stageCacheKey(model, input, interpreter, mode, authorityFor(viewer));
      const cached = cacheable ? await resultCache.get(key, viewer) : null;  // visibility-checked
      if (cached && isUnexpired(cached)) {
        // The key covers input *data*, not its restrictions: the same bytes can
        // arrive with an earlier expiry or a stricter class. Re-apply the current
        // manifest cap and the current input on every hit.
        out = combine(capClass(cached.envelope, interpreter, mode), input);
      } else {
        const fresh = await interpret(interpreter, {
          operation: "get", model, input: input.data, mode, stage, context: contextFor(viewer)
        });
        // Apply every restriction BEFORE deciding to store (§5 rule 1, §7):
        // the manifest cap for this mode, then the input's class and expiry.
        out = combine(capClass(fresh, interpreter, mode), input);   // strictest class, earliest expiresAt
        if (cacheable && isStorable(out.cache)) await resultCache.putIfCurrent(key, out);
      }
    }

    if (index !== 0 && out.cache === "no-store") throw new CredentialInIntermediateData(model);  // §5 rule 2
    input = out;
  }
  return input;                                        // the head's result envelope
}

// The /data route returns the envelope to the consumer and derives
// Cache-Control from envelope.cache, the request's visibility and envelope.expiresAt (§7).
// The chain's own cache namespace includes every constituent language's generation (§7).
```

This is conceptual pseudocode. `resultCache` holds only results that may be cached (see §7). A credential-bearing result skips both the lookup and the `put`. For a connection or publication view, the chain is replaced by the artifact selection in this section. Once durable executions exist (plan Track E), the API must also know the current execution version, or use an equivalent versioned cache protocol: merely trusting a stale local version would make the validity test unreliable.

The form can receive updates through SSE, WebSockets, or polling. Reading a result and subscribing to updates are separate from `start` and `dispatch`. Local ephemeral UI state (hover, open menu, etc.) remains in the browser.

## 9. Execution and workflow lifecycle

1. An agent or human creates/updates a Graffiticode item/task.
2. The language compiler produces a pure, immutable model, cached by task identity/hash.
3. An authorized caller explicitly requests `interpret(start)` when the model represents a business execution.
4. The interpreter/workflow engine creates an execution ID and persists authoritative state.
5. Workflow transitions occur due to timers, external responses, approvals, or explicit `dispatch` commands.
6. Each state change publishes a versioned result or cache invalidation to the API.
7. `/form/:id` reads the latest cached result and subscribes to changes.
8. If presentation data expires, the API calls `interpret(get)` to regenerate the projection without restarting the execution or recompiling the model.

A workflow engine such as Temporal could implement durable orchestration behind a language interpreter; it is an implementation choice, not part of the generic language contract. The compiled model may describe steps, dependencies, approvals, compensation, and allowed effects.

### Execution observation contracts (proposed)

*The order of work, and the decisions on reusing existing code (D-1 to D-6), are in the [execution observation plan](execution-observation-plan.md).*

Graffiticode owns the contracts for work, execution, outputs and observation. Protocol adapters (A2A, the MCP Tasks extension) translate these contracts. Frontend service jobs coordinate requested outcomes using them, and own their domain completion criteria. These contracts give generation jobs, durable read-only computation and effectful runs one observable lifecycle. Each job or run keeps its own authoritative record.

The first release defines the event identities, the outbox, interrupts, errors, the minimal artifact identity and the capability declarations. It delivers by polling. Replay streams and webhooks follow without changing the records.

**Lifecycle classes.** Every run state belongs to one of three classes:
- **Active.** Work is progressing or scheduled. Ordinary waits for a provider job or a timer are active. So is reconciliation that an admitted recovery policy performs automatically.
- **Interrupted.** Progress is blocked until someone outside the run resolves something.
- **Terminal.** Nothing further happens to the run. A later reconciliation or repair is its own command, with an explicit reference to the command it acts on (§5).

**Interrupts.** An interrupt is a record, not just a state label:
- `interruptId` and an interrupt **revision**;
- **kind** and **resolver**:

  | Kind | Example | Resolver |
  | --- | --- | --- |
  | `input` | Choose an overwrite policy for conflicting records | user |
  | `authorization` | Grant revoked or connection disabled during a wait | user or administrator |
  | `reconciliation` | An uncertain write needs a choice the recovery policy doesn't authorize | user or administrator |
  | `dependency` | A pinned interpreter revision, operation version or execution schema is unavailable (E3 retention) | operator |

- the originating `stateVersion`, for context only;
- a question schema and an answer schema, where applicable;
- an expiry, and the resolutions the operation contract supports.

Answer validity is tied to the interrupt, not to the state:
- An answer names `interruptId` and revision.
- Unrelated progress that moves `stateVersion` doesn't invalidate it.
- A material change revises the interrupt. Answers to an older revision are then stale and conflict.
- An answer is a `dispatch` command with its own idempotency key, applied at most once.

Resolution never extends authority:
- Resuming after an `authorization` interrupt obtains fresh Policy authorization under the original pinned admission (plan E3).
- A resolution that changes scope, effects or models needs a new admission.
- Credentials supplied to resolve one interrupt authorize later steps only where the continuation contract explicitly defines that reuse.

**Events and cursors.** Observation uses a per-run event log, separate from `stateVersion`:
- Each event has a monotonic **sequence** number.
- One transition can emit several events, for example progress, an artifact becoming available and an interrupt opening. Deduplicating on `stateVersion` alone would therefore drop legitimate updates.
- Events are committed atomically with their transition, under the owner's fencing generation (plan E2). A stale owner can't emit them.
- **Presentation refresh is not a run event.** A viewer can refresh while the run is sleeping or terminal, when it has no execution owner. So refresh never needs the run lease:
  - Refreshes are ordered per authorized audience, by the presentation sequence or credential issue time in plan E4, against the `stateVersion` the viewer holds.
  - Any durable notification about a refresh carries references or invalidation information only, never the refreshed bearer credentials.
- A snapshot read returns the projection together with the sequence boundary it reflects.
- Reading `after=<sequence>` returns the retained events after that cursor. A cursor older than the retention window gets an explicit `cursor-expired` reset with a fresh snapshot, never a silent gap.
- Delivery records are separate per consumer: View polling now, later subscriptions and webhooks. Delivery is at-least-once with retries, and receivers deduplicate on (run id, sequence). This is a stronger contract than A2A's push requirement of a single delivery attempt, and it holds within the retention window.

Three cursors answer different questions and are never interchanged:
- `updatedAfter` filters a run listing;
- a page token continues a listing;
- an event cursor replays one run's events.

**Errors.** The error registry is the existing, enforced FAIL-01 registry: `REASON_CATEGORIES` in `packages/common/src/failures.ts`, checked by `scripts/test/failures-inventory.test.js`. These contracts extend it. They don't replace it.
- **Categories.** The five existing categories stay unchanged: `authentication`, `permission`, `malformed`, `conflict`, `unavailable`.
  - Existing reasons keep their current classifications. Missing-resource reasons are deliberately classified differently, for example `command-not-found` is `permission` and `artifact-not-found` is `malformed`.
  - A new wire category, such as `not-found`, would need its own compatibility and information-disclosure review, and is deferred.
  - There is no second classification axis. Reason codes, typed details and interrupt kinds supply the precision.
- **New reasons** are registered under the inventory test:
  - `event-not-understood` (`malformed`): the language declares no such operation or event;
  - `event-not-applicable` (`conflict`): the event exists, but the run's current state doesn't accept it;
  - `cursor-expired` (`conflict`): carries a fresh snapshot and its sequence boundary;
  - reasons for an unsupported contract version and a stale interrupt revision, classified the same way.
- **Policy refusals** carry Policy's own registered reason (for example from `CommandRefused`). They are never flattened into one generic denial.
- **Every reason has typed details and recovery guidance:** retry with the same key, needs new admission, resolve an interrupt, reset from the supplied snapshot, or none.
  - Guidance takes the execution context and the recorded outcome into account. The same reason can call for a same-key retry before settlement and for reconciliation after an `uncertain` one.
  - **A category alone never authorizes a retry.**
- **Adapters** consume the native categories and reasons, and translate them only at the protocol boundary.

**Errors never manufacture or overwrite outcomes.**
- Command outcomes are settled only by B5's authoritative path: Broker receipts and Policy settlement, written under the current fencing generation.
- A transport failure, a lost response or a lost lease is reported as an error. It records no outcome of its own:
  - The command keeps whatever its record says. That may still be `pending`, and recoverable by the next retry with the same key or by the recovery owner (B5 §7). It may also already be `completed`, with the receipt the error obscured.
- A response that carries an error for a command also carries the command's current recorded outcome, including `pending`. It never implies `failed`.
- `uncertain` is recorded only when settlement establishes it, never because a request failed.

**Artifacts: minimal identity.** A run can produce several named outputs:
- **Stable identity.** Each logical output has a stable `artifactId` within the run.
- **Immutable chunks.** Content is stored as immutable chunks, each with its own digest.
- **Versioned manifest.** The artifact's manifest lists its chunk references. It is versioned and changes only through fenced commits that append chunk references.
- **Idempotent appends.** A recovery owner must not append the same chunk twice after a crash:
  - Each chunk has a stable ordinal, derived from the pinned scope and the recorded observations (for example the page's occurrence), never from an attempt.
  - An append is committed atomically with the processing checkpoint that produced it, so the checkpoint and the manifest can't disagree.
  - Replaying an accepted append (same ordinal, same digest) returns the existing manifest version and writes nothing.
  - The same ordinal with a different digest is a conflict.
- **Open, then sealed.** While open, the manifest is explicitly marked incomplete. Sealing writes the final manifest and its content digest.
- **Incomplete output stays provisional.** Its availability never implies that the export is complete. It never replaces the item's completed artifact; §5's artifact rule is unchanged.
- **Exceptions are their own artifact.** The projection keeps counts and references, not the records.

**Capability declarations.** The interpreter manifest (§11) declares, per language, the operations and `dispatch` events it understands:
- **Preflight for new work.** The API rejects an undeclared new operation or event with `event-not-understood` before allocating a command or invocation, so no idempotency key is consumed.
- **Existing keys resolve as recorded.** An existing key is served from its recorded bindings and pinned contracts, whatever the current manifest or activation flags say (B5 §6).
- **Applicability is checked at runtime.** A static declaration only says that an event exists. Whether it applies to the run's current state is checked atomically with the transition.
- **Versions.** New interfaces carry an explicit contract version. A request for an unsupported version is refused with a registered `malformed` reason, never silently downgraded. Existing callers that send no version have a documented default and compatibility path.

**Representation is not mode.**
- **Mode** (`evaluate` or `present`, §5) controls pipeline behavior.
- **Representation** (browser form, agent status, JSON, CSV) is a separate request dimension.
- **Agent status carries no credentials.** It has no signatures and no bearer URLs. Requesting a representation or media type never confers permission to receive credentials.
- **Cache keys.** Representation and authorized audience join the cache key wherever results are cached (§7).

**Selection, listing and correlation.**
- Reads keep the explicit execution selector (plan E4).
- Authorized run discovery lists runs by item, status and `updatedAfter`, with a page token. A form can offer a run picker, but it never silently picks a run for the user.
- `create`, `update` and `/command` accept an optional **context id**, scoped to the account. It is correlation metadata only. It grants no access and doesn't deduplicate. Explicit command references still establish what a reconciliation or repair acts on.

**Submission is nonblocking.**
- `/command` returns a handle and status URL immediately (D1).
- A protocol adapter whose protocol waits by default can wait for the run's result without holding an execution worker or lease. Otherwise it requires clients to request its nonblocking mode.

**Deferred: signed manifests.**
- Signing interpreter and registry manifests establishes who published a declaration and that it hasn't been altered. An operator signing its own manifest can't prove that the declared implementation is the one running.
- A signed release record binds the source revisions, executable image digests, contract versions and the interpreter and protected-registry manifest digests.
- Verifying the hosted implementation also needs build provenance and deployment evidence under a stated trust model.
- This is release-verification work, separate from the durable runtime.

## 10. Security and correctness requirements

- **Explicit effect boundary:** Form GET and `interpret(get)` must not trigger business transactions. Side effects require explicit authorized commands.
- **Grants at effect time:** Re-check authorization when a protected effect actually happens, not only at compile time or when a workflow starts. The broker already does this: it asks policy to authorize the execution before every step and never caches the answer. An interpreter's effects must go through it (§5). Revocation behavior still has to be defined for queued effects.
- **Idempotency:** `start` requires an idempotency key bound to its input and model digest, and the command is claimed atomically under a lease, with its inputs pinned (§5, "Immediate commands"). Broker receipts (operation id `invocation/stage/occurrence`, single-use `jti`) deduplicate the external writes inside a command. They do not deduplicate the command itself. Retries return the recorded outcome unchanged.
- **Tenant isolation:** Partition execution state, cache keys, subscriptions, and published updates by tenant and authorized audience.
- **Credential hygiene:** Signed URLs/tokens may be bearer credentials. Apply strict TTLs, avoid unsafe logging, and consider whether results can be shared across viewers.
- **Version ordering:** Use monotonic state versions, compare-and-set updates, and recovery/reconciliation to handle out-of-order or lost publications.
- **Execution identity:** Distinguish multiple runs of the same model; never assume model hash uniquely identifies a business execution.
- **Read consistency:** Define whether a form may briefly show stale state or must perform an authoritative version check for sensitive transitions.
- **Failure behavior:** An outage of a declared interpreter is a visible error, never an identity fallback. A degraded result that the language declares and labels (§4) is allowed. Rebuild evicted projections from durable state.
- **Compensation and audit:** Durable workflows should retain audit trails and explicit compensation semantics for partially completed side effects.

## 11. L0000 inheritance and implementation strategy

**Rust is the sole implementation target for language interpreters.**
- `/interpret` and its identity default are added once, to the shared Rust server (`app()` in `languages/l0000/crates/server/src/lib.rs`) and the `Dialect` trait. Every dialect server is `l0000r_server::serve(dialect, lexicon)` through a Cargo path dependency, so every `lNNNNr` service inherits both when it is rebuilt.
- The `Dialect` trait gains:
  - `interpret`, whose default runs the kernel evaluator over the compiled plan with its input (§5, "Pipelines");
  - `materialize`, for languages with effect intents (§5).

  The Rust core has no stage after evaluation today.
- **The Node language services get no interpreter.** They keep running production, unchanged, until each language's routing switches to its Rust service. No interpreter is ever built twice.
- This is how the two choices from the earlier draft resolve:
  - Language inheritance does reach every language now, because it is only needed in Rust.
  - A platform fallback is not needed, though the API still skips the call for value models.

**A separate manifest declares; the API reads.**
- Each language's interpreter declaration lives in its **own manifest, with its own version** (`INTERPRETER_MANIFEST_VERSION`), next to `@graffiticode/common/protected-registry` but not part of `REGISTRY_VERSION` (plan P1c). It covers:
  - identity or not;
  - the least restrictive `cache` class;
  - producer → interpreter pairs;
  - L0182's get-or-create *(withdrawn 2026-12-01: L0182 needs no get-or-create and uses ordinary identity interpretation, [c4-identity-alternative.md](c4-identity-alternative.md))*.
- Adding or changing a declaration therefore touches no token, receipt, admission or artifact check. The manifest is reviewed like the registry.
- Per-language activation is API env: `INTERPRETER_LNNNN` for reads and `COMMANDS_LNNNN` for effects, each always paired with a new `COMPILE_GENERATION_LNNNN`.
- `REGISTRY_VERSION` changes only when protected functions themselves change. A bump is an expand/contract rollout across Policy, Broker, compilers and API, and each admitted plan keeps the version it was admitted under (plan P1b).
- The API never probes for the route at runtime.
- The same declaration should replace today's hard-coded per-language constants: `RENDER_LANG` (`packages/api/src/routes/form.js:14`) and `CALLER_IDENTITY_LANGS` (`packages/api/src/caller-identity.js:15`).

**Models serialize to plain JSON.** Every model and every stage result must serialize to plain JSON on its own, without the interpreter. That includes identity models and intermediate stages. In Node today the `Renderer` does this normalization, converting records and `Decimal` values (§2). The compatibility boundary is the *interpreted result*, not the compiled model: for the same task and input, interpreting the Rust model must produce the same plain JSON as today's compile (§12).

For a value model, `get` returns its value (identity) and unsupported operations fail explicitly. A plan model is never treated as identity, even if it happens to be input-independent (§4). For effectful languages, a declared interpreter is mandatory and must never silently fall back to identity.

## 12. Suggested rollout

**Phase 1 — Contract, identity and orchestration.**
- **Wire envelopes:**
  - The **model envelope** carries provenance only: language, task id, model digest, compiler/configuration version, `REGISTRY_VERSION`, and the model's kind (`value` or `plan`, §4). It names no caller, invocation or admission, so it is reusable (§5, "Immediate commands").
  - The **result envelope** carries `cache` (§7), `expiresAt`, refresh metadata the consumer can read (which authority to refresh under, and whether a refresh is allowed once the content has started), and, for a command, its outcome (§5).
- **Admission, separate from provenance:**
  - A `get` accepts a model only if its producing language and the interpreting language are an approved pair (§5, "Producer and interpreter pairs"), and its `REGISTRY_VERSION` matches. The default pair is a language with itself.
  - A `start` additionally needs a command admission bound to the ordered stage model digests (§5).
- **Interpreter manifest:** add the interpreter declarations to their own manifest (§11). Compile-only is the default.
- **Rust:** add `/interpret` to the shared server, and `Dialect::interpret` (kernel-evaluator default) and `Dialect::materialize` to the trait. Every `lNNNNr` service inherits them.
- **API:**
  - Compile each task on its own, and interpret the chain right to left in the shared `getData` logic (§5, §8). Skip the call for value models.
  - The orchestration applies only to languages whose routing has switched to Rust. Unswitched languages compile exactly as today.
- **Shared View:** keep it working. Its edit flow posts form state to `POST /compile` (`languages/l0000/packages/view/src/lib/api.ts:48`).
  - That route stores the form state as a data task, *appends* it to the chain (`id+dataId`, `packages/api/src/routes/compile.js:91`), and calls the same `getData` logic `GET /data` uses.
  - Under right-to-left interpretation, that data task is the tail, and its result is the next stage's input.
  - Both routes must return the same interpreted result.
  - The View also consumes the result envelope's refresh metadata and carries the generation (§7).

**Sequencing (see the plan).** Each language switches to Rust *first*, with today's semantics and its parity checked against the TypeScript service (plan Track A). It is upgraded to the interpreter *later*, in Rust, as a separate release (plan Track C). This replaces switching compile and interpret routing together. A language created natively in Rust (L0187, L0188) has no TypeScript to compare against. It skips the switch and is activated on its own compiler and interpreter conformance, with B5's command-recovery evidence added if it has commands, and Track E6's durable-execution gates if it is durable. A read-only native language never needs Track E. The steps below describe the upgrade.

**Mixed chains, and languages that never move.** While some languages are upgraded and others aren't, a chain can contain both. About 20 production languages outside this repository have no Rust implementation, so this is permanent, not only a migration state. A whole-chain migration would tie every language's switch to every other's, so the API runs a **legacy adapter** instead:
- **A legacy stage runs today's call at its turn.** When right-to-left interpretation reaches a stage whose language hasn't switched, the API calls that language's existing `POST /compile { code, data }` with the resolved upstream result as `data`, exactly as today. Its output is that stage's result. A legacy stage has no separate model: its compile is its evaluation.
- **Its result is treated like any stage result.**
  - Its class comes from today's envelope: `cache: false` means `no-store`, and otherwise the result is `shared`, capped by the interpreter manifest.
  - It is combined with its input's class and expiry.
  - It is cached by task id and input digest, never by task id alone.
- **Presentation in a legacy head is today's behavior.** A legacy L0176 head still signs during compile, which is `present` mode in effect. A legacy L0176 below the head forwards its signed output downstream as today: rule 2's refusal applies only to declared stages (§5). Once L0176 is upgraded, its intermediate output is unsigned in `evaluate` mode.
- **Commands in a mixed chain** keep today's semantics for their legacy stages. Those effects run inside compile, under the chain's invocation, with today's stage ids. The guarantees of §5 (pinned inputs, repair, materialize) apply only to switched stages, and a repair can only select switched stages.
- **The cache namespace changes with any constituent.** A chain's cached results are keyed by the generation of *every* language in it (§7), so switching any one language moves the whole chain to a new namespace. A chain is never served a result computed when one of its languages ran the other implementation.

**Per-language upgrade, after its switch to Rust.** Each language moves independently. Its upgrade is where Phases 2 and 3 land for it:
1. Implement the language's compile/interpret boundary in its Rust dialect:
   - compile produces a model that accepts runtime input;
   - interpret evaluates it;
   - remove compile-time effects and nondeterminism (Phases 2–3).
2. Validate before activation. The language's switch to Rust (plan Track A) already established parity with the TypeScript service. The upgrade is checked against the switched Rust service, and parity tests must show the same:
   - observable API and form behavior;
   - authorization;
   - error semantics.
3. **Activate by flags, with a new generation.** Turn on `INTERPRETER_LNNNN`, and for languages with effects `COMMANDS_LNNNN`, together with a new compile generation (§7). Compile and interpret both run on the language's Rust service. Rollback flips the flags and moves the generation again (plan "Rollback procedures").
4. **Existing tasks keep working**: the Rust compiler accepts the same source, and the compatibility that counts is the *interpreted result*. The new compiled model (a value or a plan) is intentionally different from today's compile output. What must match is `interpret(compile(task), input)` against today's `compile(task, input)`.
5. **Stored artifacts need an explicit compatibility policy.**
   - Interpreter declarations don't bump `REGISTRY_VERSION` (§11). But a bump for a protected-function change does, and today's readers refuse an artifact made under any other registry version (`artifact-incompatible`, `packages/api/src/read.js`).
   - So a registry bump declares which earlier versions it stays **artifact-compatible** with. Readers accept artifacts whose version is in the current version's compatible set.
   - That declaration is part of the security review of the bump. Its default is *incompatible*.
   - Where a switch does change protected semantics, the release notes say so, and affected artifacts and publications need a documented **rerun or republish** by their owners. The view keeps failing with `artifact-incompatible` until they do, never with a silent rerun.

**Phase 2 — Converge expiring projections.**
- In L0176's Rust implementation, compile emits unsigned models and never signs. This covers both what `signForRender` and the `init <activity>` operator do in the TypeScript compiler today. Signing happens only in the head's `get`, which formalizes the READ-01 read stage and `/preview/sign`.
- The `cache` classification replaces `cache: false`: L0176 results are `no-store`.
- The form's refresh before expiry becomes the general mechanism, under the lifecycle and authority rules in §8.
- Update or check the consumers that expect signed `/data` output today: the console, the MCP widget, and the ChatGPT inline L0176 form.

**Phase 3 — Move effects and nondeterminism out of compilers**, in each language's Rust implementation.
- **L0185:** fetching moves from compile into L0185's `interpret`. The model describes the fetches and the shaping. Interpretation fetches the rows and shapes them, and its result is the next stage's input. Results are `shared`, and the fetched data expires. A `start` that depends on fetched data pins it (§5).
- **L0013:** a snapshot is a write, so it becomes a `start`, not a `get`. It needs a deliberate write policy first. Either address objects immutably (for example `thumbnails/{item}/{sha}.png`, with the item pointing at the latest one), or make the overwrite conditional on a generation or version precondition so an older capture can never replace a newer one.
- **L0176 `save-to-itembank`:** becomes an immediate `start` command through the broker. It is already an explicit command in the program.
  - The compiled model carries the validated save intent and its stable occurrence id, replacing the per-compile WeakMap (§5).
  - The command's outcome is persisted in its command record.
  - A `completed` save replaces the **artifact** that connection and publication views read (§8). Any other outcome leaves the current artifact in place.
- **L0176 dynamic-content reference:** derive the reference from the content (for example a digest of the table), not from the clock (the TypeScript compiler uses the clock today, `items.ts:64`).
- **L0182 version draws** *(superseded, 2026-12-01: L0182 uses ordinary identity interpretation with a pure draw by session and immutable published surveys; [c4-identity-alternative.md](c4-identity-alternative.md). The bullets below are kept as the record.)* A draw is per respondent, not per program. The model lists the versions; it doesn't choose one. Assigning a version is the one declared exception to a read-only `get`: an **idempotent get-or-create**.
  - **Declared, not implicit.** The interpreter manifest names get-or-create for L0182 explicitly. No other language's `get` may write state.
  - **Atomic.** The assignment is created only if absent, in one transaction, keyed by `(survey item id, respondent)`. Concurrent first reads converge on one assignment, and later reads return it. It is stored durably, not in process-local maps, so restarts don't change it.
  - **Stable across revisions.** The key uses the item id, not the task id. A revision keeps the respondent's assignment as long as the assigned version still exists. If a revision removes that version, the respondent is reassigned only if they have submitted no answers.
  - **Frozen on submission.** Once a respondent submits answers, their assignment never changes.
  - **No external effect and no business transaction.** Only the assignment record is written, so it stays a `get` rather than a `start`.
  - **Classified `private`**, since it depends on the respondent.
  - **Keep the survey definition answers were given against.** Freezing the assigned version *identifier* isn't enough: a later revision can modify or remove that version. A submission records the digest of the immutable survey model it was answered against, and that model is retained as long as the answers are. So removed or changed content can still be rendered and validated later.
  - **A stateless draw is weaker.** A hash of item id and respondent needs no write, but it changes assignments whenever the available version set changes. It gives the same revision stability only when hashed over a fixed **assignment epoch**: an immutable candidate set that a revision never changes, and that is replaced only by an explicit new epoch. Use it only if balancing across versions isn't required.
- Audit grant enforcement and add observability across compile, interpret and form.

**Durable executions (plan Track E, first consumer [L0188](l0188-language-design.md)).**
- **What it covers.** Long-lived executions and execution ids; `dispatch`; an authoritative execution store; state versions; state-change publication and invalidation; a versioned result cache; live form updates; and combined durable and expiring results.
- **Why now.** L0188's Learnosity Data operations outlive a request, a session and several deployments, so this is no longer deferred. Plan Track E delivers it:
  - run records (E1);
  - persisted scheduling and overdue-wait recovery (E2);
  - Policy continuation (E3);
  - run reads and the View's workflow update path (E4);
  - one complete operation (E5);
  - activation and recovery gates (E6).

  It builds on B5 and D1/D2a.
- **Immediate `start` commands (§5) were never deferred.** Phase 3 needs them, with their invocation ids, pinned inputs and persisted outcomes.
- **Where the details live.** §6–§9 sketch the direction; the L0188 doc and plan Track E make it concrete.

### Acceptance criteria

Phases 1–3 are done when tests show:

1. **Pipelines.**
   - Each task compiles on its own; models are cached by task id and contain no upstream data.
   - The chain is interpreted right to left: an L0185 stage feeding another language delivers fetched, shaped rows, and the downstream language applies its operations to them.
   - A stage result is cached under model digest, input digest, interpreter version and authority. Changing the input changes the key.
   - A stage's `expiresAt` is never later than its input's, and its class is never looser.
   - A `no-store` (credential-bearing) result is refused as input to a downstream stage; signing happens only at the head.
   - A form read executes no write at any stage. A command uses one invocation across the chain with stable stage ids.
   - A model is interpreted only by an approved producer → interpreter pair. L0158 → L0176 passes; an unapproved pair is refused at both routing and provenance.
   - Only value models take the identity path. An input-independent, effect-free program compiles to a value model, with constants folded. A plan model is always evaluated, even when it is input-independent.
2. **Commands.**
   - A `start` without an idempotency key is refused.
   - A retry with the same key and input returns the recorded outcome without new external writes.
   - The same key with different input is a conflict.
   - Concurrent duplicates execute once; the second caller sees `pending`, then the outcome.
   - A command that depends on fetched data, whose first attempt loses its response, is retried with the pinned snapshot. It reaches the same broker receipts, not `operation-id-reused`.
   - A process killed after the claim is recovered when its lease expires, without repeating completed writes.
   - An original worker that resumes after a takeover has its snapshot, progress, outcome and result writes refused, and the pinned snapshot is never replaced. Its artifact delivery is acknowledged only for the result the current owner committed.
   - With two saves, where the first completes and the second fails, the command is `partial`, never `failed`.
   - A repair command that selects the failed save runs only that save. A repair that selects the completed one is refused. A plain new `start` with a new key is not treated as a repair.
   - Two concurrent repairs with different keys that select the same failed save: one claims it and runs, and the other is refused. Exactly one write results.
   - A second repair after the first repair completed that save is refused, even though the original outcome is still `failed`.
   - After the repair completes, the artifact is the language's materialization of the original model, given the original's completed save and the repaired save. It equals the result a fully successful first run would have produced, including a final expression that combines or ignores the save results, and no effect repeats during materialization. A repair that completes while a newer command has already replaced the artifact doesn't overwrite it.
   - A stale worker that resumes after a takeover can't start a new operation (authorize-execution refuses its generation). An operation it claimed before being refused appears in the command's terminal outcome.
   - `failed`, `partial` and `uncertain` are returned as such on retry, never as `completed`, and none of them replaces the current artifact.
   - `start` runs only intents present in the model its admission's digest names.
3. **Artifacts and publications.**
   - A connection view interprets the recipient's current artifact.
   - A publication view interprets the pinned artifact under the publication's authority, never the viewer's.
   - A missing or incompatible artifact fails with its existing reason and never triggers a run.
4. **Cache headers and storage.**
   - Each class maps to the storage and `Cache-Control` in §7.
   - A language that claims a looser class than its manifest declaration is held to the declaration.
   - A `no-store` result never reaches Firestore `compiles/`, the browser cache or the CDN.
   - An authenticated read of a `shared` or `immutable` result is never sent `public`.
5. **Refresh.**
   - A stale result is refreshed before initialization, under its original authority.
   - Content the user is already working in is never re-signed or re-initialized, and their input survives.
   - A result that its original authority can't refresh is reported as expired, never re-signed under another identity.
6. **Determinism and serialization.**
   - Compiling the same task twice yields byte-identical models for every migrated language: L0176, L0185, L0013 and L0182.
   - Every model and stage result, including value models and intermediate stages, is plain JSON.
   - For every task in each language's test corpus, the new *interpreted result* equals today's evaluated compile output, plain JSON as the TypeScript `Renderer` produces it. The compiled model itself is not compared; it is meant to differ.
   - The identity, cache-hit and fresh read paths return the same result envelope, with `cache`, `expiresAt` and refresh metadata.
7. **L0182 ordinary identity interpretation** *(corrected 2026-12-01, [c4-identity-alternative.md](c4-identity-alternative.md))*.
   - The pure draw selects the same version for a survey reference and session across instances, restarts and answer revisions; published candidate sets and content stay immutable.
   - Input-independent programs produce complete value models. Both interpretation modes return the value without reading the survey source.
   - Input-dependent plans match ordinary compile against the same input. Neither path requests assignments, freezes answers or checks respondent authority.
   - Historical compatibility is reviewed before release and activation; interpretation bypasses old compile caches, so preserving the earlier generation alone does not protect old draws.
8. **Cutover.**
   - After rollout, forms load results from generation-scoped URLs. That includes the shared View's own `/data` and `POST /compile` requests, and its SWR keys include the generation.
   - No legacy compile entry is served as a model.
   - The CDN holds no pre-cutover `/data` entry for a migrated language.
9. **Compatibility.** The View's edit → `POST /compile` path returns the same interpreted result as `GET /data`, and static languages' output is unchanged.
10. **Per-language switch.**
    - Before a language's routing switches, its `lNNNNr` service passes parity tests against the TypeScript service for API and form behavior, authorization and error semantics.
    - The switch to Rust precedes the upgrade, and the upgrade is activated by flags with a new generation.
    - Existing tasks give the same interpreted results.
    - Artifacts made under a declared-compatible registry version still read. Incompatible ones fail with `artifact-incompatible` until rerun or republished.
11. **Mixed chains.**
    - A legacy stage at its turn receives the resolved upstream result through today's `/compile` and feeds the next stage.
    - Switching any constituent language moves the chain to a new cache namespace.
    - A legacy signing stage below the head is refused, not passed downstream.
12. **Cache ordering and modes.**
    - A `shared` stage output computed from `private` input is stored and served as `private`, never persisted as `shared`. No lookup or store happens when the input forbids it.
    - The head gets `present` and every other stage `evaluate`. The mode is in the cache key.
    - L0176 feeds a downstream stage unsigned in `evaluate`, and signs only in `present`.
    - Stage ids keep their chain positions (`s0` is the head) though stages run right to left.
    - Two stages with the same program and occurrence ids are repaired and materialized independently.
    - A cache hit is recombined with the current input. Identical input data arriving with a shorter expiry (cached result valid to 200, input valid to 120) yields a result that expires at 120. A tighter manifest cap applies to existing entries.
13. **Repair materialization and resumption.**
    - A repair after an L0185 stage's fetched source has changed, or become unavailable, materializes from the recorded reads with no network calls. The artifact matches what the original run would have produced.
    - A stage with neither recorded observations nor a pure declaration fails materialization, and nothing is published.
    - In a chain whose middle stage failed, a repair of that stage resumes the `not-reached` stages to its left. They get their first pinned input from the repaired output, and the chain completes. A resumed stage that fails leaves the stages beyond it `not-reached`.
    - A stage with a `partial` or `uncertain` operation blocks resumption until it is reconciled.

## 13. Open design questions

Questions that block Phases 1–3:

1. What is the exact schema of the interpreter manifest declaration (§11, §12 Phase 1), and how is a change to it reviewed?
2. Does the interpreter receive the full model, a model reference, or both? How is authorization conveyed (today: `auth`, `connectionId`, `invocationToken` and `stage` in the compile body)?
3. Is `get | start | dispatch` enough, or should commands go through a dedicated command API while `/interpret` stays the language endpoint?
4. Which refreshes may a `get` do beyond signing through view-safe functions in stage `read`? For example, what limits apply to L0185's fetches (rate, size, egress)?
5. How do per-viewer signed resources work when one item is viewed through several connections?
6. Where is the command record stored (§5), and how are `partial` and `uncertain` outcomes reconciled against the provider?
7. Where does an L0182 respondent's assignment state live, who may read it, and what identifies a respondent who isn't signed in? *(Answered 2026-12-01: nowhere. The version is a pure function of the survey and the session folded into the program; [c4-identity-alternative.md](c4-identity-alternative.md).)*
8. How is a stage's input canonicalized for its digest, so equal inputs produce equal cache keys?
9. What is the lease length for a `pending` command, and who is the recovery owner when no retry arrives?
10. How does the API call the stages of a chain: one `/interpret` request per stage, or a batched call for consecutive stages in the same language? What latency budget applies?
11. ~~What is the routing switch, mechanically?~~ Answered in the plan: `BASE_URL_LNNNN` plus `COMPILE_GENERATION_LNNNN` in the API env for the switch, and `INTERPRETER_LNNNN` / `COMMANDS_LNNNN` with a new generation for the upgrade, each rolled back as the plan's "Rollback procedures" describe.

Open questions for durable executions (plan Track E; see also the L0188 doc's "Decisions still open"):

- ~~How an interpreter publishes updates to the API.~~ Proposed in §9, "Execution observation contracts": a per-run event log committed with each transition, with per-consumer delivery records. Polling comes first.
- How the current execution of an item is selected. Proposed in §9: an explicit selector, plus authorized run listing. Still open: the selector's wire name.
- What consistency `/form` guarantees after a transition.
- Whether to publish a full projection or only invalidate.
- Authorization and revocation for queued effects.
- How long execution state is kept.
- How errors and partial failures reach forms and agents. Proposed in §9: the existing FAIL-01 registry, extended. Errors never replace recorded outcomes, and blocked progress is a typed interrupt.
- How an interpreter answers a message it has no transition for. Proposed: treat every interpreter as a state machine, with a fixed-state interpreter as the one-state case whose only transition is the identity. Then `start`, and `dispatch` with any event, sent to a fixed-state interpreter, and `dispatch` with an event the language never defines, return a **message not understood** error. Proposed in §9:
  - `event-not-understood` and `event-not-applicable` are separate reasons in the FAIL-01 registry. A Policy refusal carries Policy's own registered reason.
  - The API decides `event-not-understood` from the manifest's declarations before allocating anything. Existing keys still resolve through their recorded bindings.
  - Still open: the exact wire shape.

## 14. Design decisions reached so far

- **Use `/interpret`** as the language endpoint, rather than `/execute`.
- **Make identity the universal default**, so no language author has to write a handler. It is provided by L0000 inheritance in the shared Rust server and `Dialect` trait, and declared in a separate interpreter manifest (§11).
- **Optimize identity away** in the API when safely declared.
- **Keep compilation pure and models immutable** as the target architecture.
- **Distinguish `get` from `start`/`dispatch`** so reading never inadvertently executes a business operation.
- **Treat interpreter behavior as compositional**, not restricted to three exclusive interpreter types.
- **Let interpreters publish or invalidate result-cache entries** on durable state changes; prefer versioned publication when practical.
- **Refresh expiring projections independently of workflow state changes** and without recompilation.
- **Keep authoritative durable state outside the API result cache.**
- *(Proposed)* **Keep cacheability and expiry separate.** A trusted `cache` class (`immutable`, `shared`, `private`, `no-store`), capped by the interpreter manifest, decides storage and headers. `expiresAt` only tells the consumer when to refresh. Bearer credentials are always `no-store`.
- **A pipeline is a chain of models interpreted right to left.** Each task compiles independently, and each language interprets its own model given the previous stage's resolved data.
  - Results are cached by model and input.
  - Presentation credentials stay out of intermediate data.
  - Commands use one invocation across the chain.

  This replaces head-only interpretation and cross-language residualization.
- **Rust is the only implementation target.** `/interpret` is built once in the shared Rust server and `Dialect` trait; the Node language services get no interpreter.
- **Each language switches to Rust first, with today's semantics, and is upgraded later.** These are two releases with separate rollbacks (plan Tracks A and C), replacing "switch compile and interpret routing together".
- *(Proposed)* **Value models and plan models.** Input-independent, effect-free programs compile to values, which are interpreted by identity. Everything else is a plan, run by the kernel evaluator by default.
- *(Proposed)* **The API sets an `evaluate` or `present` mode** per stage, with registry policy per mode and the mode in cache keys. Only the head presents.
- **The legacy adapter is permanent.** It serves the languages without a Rust implementation as well as languages not yet upgraded. Rule 2's refusal applies only to declared stages, and the chain's cache namespace includes every constituent's generation.
- **Interpreter declarations have their own manifest and version.** `REGISTRY_VERSION` bumps follow an expand/contract rollout, and plans keep their admitted version (plan P1b, P1c).
- *(Proposed)* **Compatibility is judged on interpreted results, and artifact compatibility across registry versions is declared**, defaulting to incompatible, with a documented rerun or republish otherwise.
- **Models serialize to plain JSON** without the interpreter. The Rust compiler matches the normalization the TypeScript `Renderer` does today.
- *(Proposed)* **Treat `start` as an immediate command, implemented now.** It has:
  - a required idempotency key bound to its input and model digest, except through the temporary compile-to-command bridge (plan D2);
  - a protocol recorded with the key at allocation that never changes, and a command-aware API as the rollback floor (plan D2a, D2b);
  - an atomic claim with a lease and a recovery owner;
  - inputs pinned before its first effect;
  - intents and occurrence ids carried by the model;
  - admission bound to the model digest;
  - `pending`, then `completed`, `failed`, `partial` or `uncertain`, never upgraded on retry.

  Command outcomes are separate from artifacts.
- *(Proposed)* **Separate model provenance from command admission.** Models name no caller and are reusable. Admission binds the ordered stage model digests, and intents are identified by `(command, stage, occurrence)`, with stage ids numbered from the head. Provenance is validated against registry-approved producer → interpreter pairs, the same mapping that routes interpretation.
- *(Proposed)* **A repair command, not a new key, re-runs failed intents.** It is bound to the original command and selects only `failed` operations.
  - Eligibility is claimed atomically in a repair ledger keyed by `(original command, stage, occurrence)`, shared across repair keys.
  - Repairs resume `not-reached` downstream stages from the repaired output.
  - Materialization replays recorded external reads or stage outputs, re-evaluating only declared-pure stages, and never touches the network.
  - Once every occurrence has completed, the artifact is rebuilt by a language-provided, pure `materialize` over the original model, the pinned inputs and the completed outputs. It is never built from a repair's subset.
- *(Proposed)* **Fence new effects at authorization.** Execution tokens carry the command's fencing generation, and the broker's receipt claim decides any race.
- *(Proposed)* **Aggregate command outcomes across all broker operations.** `failed` means no write anywhere in the command, and uncertainty is never dropped. Ownership changes are fenced by generation, and pinned inputs are installed once.
- *(Proposed)* **Cut over with a new interpreter generation**, in both URLs and store keys, following L0158's compile generation. The shared View carries the generation, legacy entries are rejected, and the CDN is purged at rollout.
- *(Proposed)* **`shared` is not public.** Cache-Control visibility follows the request (public only for anonymous reads), independently of the cache class.
- *(Withdrawn 2026-12-01, [c4-identity-alternative.md](c4-identity-alternative.md))* **L0182's assignment is the one declared get-or-create exception to a read-only `get`.** It is atomic, durable, stable across revisions, and frozen on submission.
- *(Proposed)* **Keep artifact and publication reads.** `get` interprets the selected artifact under the existing authority. A missing artifact never triggers an implicit run.
- *(Proposed)* **Constrain refresh.** Refresh before initialization or while idle, under the original authority, without losing user input.
- *(Proposed)* **Run `get` as policy stage `read`** with view-safe functions only, and send every `start`/`dispatch` effect through the broker under a policy invocation.
- **Durable executions are delivered by plan Track E**, driven by [L0188](l0188-language-design.md), instead of being deferred. B5 is their immediate-command foundation, and Track E extends it with run records, timers and overdue-wait recovery. `dispatch` is specified there.
- **L0013 snapshots become brokered commands.** They use item-scoped authorization within the chain's invocation, a capture sequence, and a dated compatibility exception for public items. Both runtime accounts lose direct write when the bridge is retired (plan C5).

- *(Proposed)* **Graffiticode owns the execution observation contracts** (§9), and protocol adapters translate them:
  - lifecycle classes: active, interrupted, terminal;
  - typed interrupts, with a resolver and a revision;
  - a per-run event sequence, separate from `stateVersion`;
  - the existing FAIL-01 registry (`failures.ts`), extended with new reasons, typed details and context-aware recovery guidance, keeping its five categories. Errors never manufacture or overwrite outcomes settled by Policy and the Broker;
  - presentation refresh ordered per audience, independent of the run lease;
  - artifacts made of immutable chunks with stable ordinals, behind a versioned, sealed manifest whose appends are idempotent;
  - capability preflight that keeps replay of existing keys;
  - representation as its own dimension, separate from mode;
  - account-scoped correlation ids.

  Polling comes first. Replay streams, webhooks and signed release records follow.

This document summarizes a proposed architecture, not an assertion that these interfaces or migrations have already been implemented.
