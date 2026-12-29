# Form state and instances

Status: **accepted for the L0179 pilot**, 2026-12-28 (save flow amended the same day). Pilot: **L0179** (spreadsheets).
Related: [graffiticode-interpreter-design.md](graffiticode-interpreter-design.md) (the interpreter pass, §5 pipelines, §8 forms, §12 the shared View), [interpreter-storage.md](interpreter-storage.md).

## 1. The principle

**A compiled model is the program's static, initial model. Dynamic state is never part of a task id.**

Two things that today share one channel (`data`) become separate:

| | What it is | Identity | Produced by |
|---|---|---|---|
| **Program** | code compiled to static models, one per stage | a task id, possibly compound (`id0+id1+…`), content-addressed | the Graffiticode micro-agent builds it; the compiler compiles each stage |
| **Instance state** | what a user did to one copy of the program | a state id, referenced by an instance item | the interpreter, folded from changes |

A compound program is still a program. When one language's static output feeds another (L0185 fetches, L0184 charts), that stage is part of the program's task chain, built by the micro-agent, and is as static as the rest of it. Running the chain right to left passes each stage's result to the stage on its left as `input`; that is evaluation inside the program, not a third kind of identity.

The head stage's interpreter receives the instance state as its own argument:

```
interpret(model, input /* the program's upstream stage, if any */, state /* instance */, mode) → result
```

What stops is using the chain to persist form state.

The design doc's interpreter pass predates this. Its §12 keeps the shared View working by posting form state to `POST /compile`, which stores the state as a data task and appends it to the chain. This document replaces that path for languages that opt in.

## 2. Today

### 2.1 The flow

1. The Form reports an edit to the shared View as a state action. For L0179 that's `update { cells: { A1: { text, formattedValue } }, sheetId? }`.
2. The View folds it into its live model with the language's `reduce` (`languages/l0179/packages/view/src/components/form/reduce.ts`). The live model is the **whole compiled output**: title, instructions, validation, interaction, with the cells merged in.
3. The View posts that whole model as `POST /compile { id, data }`, with `x-graffiticode-storage-type: persistent` (`languages/l0000/packages/view/src/lib/api.ts:162`). It does this after every edit.
4. The API stores `data` as an L0000 JSON data task, appends it to the chain as `id+dataId` (or, for a preview grant, replaces a generated tail) and runs `getData` (`packages/api/src/routes/compile.js`).
5. L0179's `PROG` builds the output and then **lays the upstream data over all of it** (`spread_into(&mut out, &Js::Obj(data))`, `languages/l0179/crates/core/src/lib.rs`, `fn prog`).

### 2.2 Who keeps the id

- **Console:** it never records the new id on the item. `FormView` is mounted with `setNewTask={() => {}}`. Form edits are forwarded, compiled again, to an opener window (`useFormForwarding`, `gallery.tsx`) and are otherwise discarded. A persistent data task is still written per edit.
- **App:** `FormHarness` posts state to `/api/data-task`, which calls `/compile` and puts the returned chain id in the location bar (`packages/app/src/app/api/data-task/route.ts`). The URL is the instance's only handle.
- **Learnosity (cqt):** the host stores the learner's responses itself. This design doesn't change that.

### 2.3 Why it's fragile

- **State is a copy of the program's output.** The data task holds everything the program produced, so `PROG`'s overlay re-applies a frozen copy of the title, validation and interaction on top of what the program now computes. The state can mask the program.
- **Computed values are persisted as if they were input.** `formattedValue` is what the form's evaluator produced, stored as data.
- **The API has to guess what the tail is.** These exist only to tell form state apart from program:
  - `isGeneratedDataTask` and `replaceLastTask` in the preview compile;
  - `generationDataTask` in the generation checks;
  - C7's D1 exemption, which keeps JSON data tasks on the legacy path (`legacyOnlyTask`, `packages/api/src/interpret.js`);
  - the console splitting `taskId` into task and data parts.
- **The View carries language logic.** L0179's `reduce` exists because the generic merge writes cells to the wrong place (`languages/l0179/CLAUDE.md`, "not optional wiring"). `formModel: "loaded"` exists because feeding an uncontrolled Form its own edits re-seeds it.
- **Every edit is a persistent write**, whether or not anyone will ever reference it.

## 3. The model

### 3.1 Responsibilities

- **Form:** renders, edits and **computes**. For L0179 it evaluates formulas, formats values and recalculates locally, with no round trip. It reports each change, written in the language's vocabulary, never its internal representation (the ProseMirror document stays private).
- **Compiler:** compiles code to the static model. It is unchanged, and the model cache stays a pure function of code.
- **Interpreter:**
  - folds changes into the canonical state (`apply`);
  - presents a result from model, input and state (`get`, `present` mode).

  It holds no state between calls.
- **API:** stores the state the interpreter returns, under a state id, at save time. A language server never writes to storage.
- **Host:** loads the View in an iframe and knows nothing of the Form or its state. It talks to the View by postMessage only. It carries two opaque values, a **snapshot** on its way to being saved and the **handle** a save returns, and never reads, stores or logs the snapshot (§4.1). A host relay (I4) forwards the View's reads with the host's identity and reads none of them.

### 3.2 Changes

A **change** is a pure, foldable description of one user edit, defined by the language:

```json
{ "type": "set-cell", "sheet": "s1", "cell": "B2", "text": "=A1*2" }
```

- A language declares its change types in the interpreter manifest, as `changes: [...]`. These are distinct from `dispatchEvents`, which stay for durable executions (Track E) and carry idempotency and authority. A change has neither: folding the same change twice onto the same base gives the same state.
- **Local-only state is not a change.** L0003's theme toggle, hover and open menus stay in the browser (design §8). A Form may still report them to its host by `postMessage`, but nothing is sent to the API.
- **Changes with side effects are commands, not changes.** Saving to a Learnosity item bank stays `start`, under policy and the broker.

### 3.3 State

- **Inputs, not outputs.** For L0179 the state is what the user entered: cell text and formulas, per sheet. There is no copy of validation, title or layout. The one exception is a display-only cache of the values the form computed (`derived`, §5.2), which a reader may show and which `apply` never validates edits against.
- **Canonical and language-owned.** The interpreter defines its shape and validates it. A change the program wouldn't accept, such as a cell the program protects, is refused when folded.
- **Content-addressed.** The state id is a digest of the program it applies to and the state's exact JSON serialization, key order included (`packages/api/src/storage/states.js`). The fold is deterministic, so the same edits folded onto the same base on the same program give the same id. Two states equal as values but serialized in a different key order are different states.
- **Not a task.** States live in their own store, with the same access model as tasks. A state never appears in a chain id and is never compiled.

Proposed L0179 state (v1):

```json
{
  "v": 1,
  "sheets": {
    "s1": { "cells": { "A1": { "text": "10" }, "B2": { "text": "=A1*2" } } }
  },
  "derived": { "sheets": { "s1": { "B2": { "formattedValue": "20" } } } }
}
```

A single-sheet program uses the first sheet's id. Only cells whose text differs from the program's initial text are kept; an empty text is a clear, kept when the program's cell had text. `derived` holds only `formattedValue`s for known sheets and addresses, and each save replaces it whole.

**How the L0179 View fills them** (`packages/view/src/components/form/save.ts`, `src/sheet/values.ts`):
- **Changes as typed.** A user edit to a cell reports `set-cell` at once, keyed `sheet!cell`, so one cell's keystrokes coalesce into one pending change. When the host has enabled saving (`host-capabilities { save: true }`, §4.1), the frame is dirty, and warns before unload, from the first keystroke; otherwise the frame behaves as it does today. Leaving the cell and a save's flush report again only if the text moved. The engine's own writes and a recalculated dependent are never changes.
- **`derived` for every sheet, unvisited ones included,** calculated by the sheet engine from the loaded model with the learner's texts over it. Each sheet is built as the grid builds it: a cell at every address of its extent that a merge doesn't cover, empty where the model names nothing, because the engine reads an empty cell differently from a missing one (with A1=5, `=A1*B1` is 5, not 51).
- **A sheet too large to calculate is left out.** A sheet whose extent exceeds 20,000 grid cells, checked from the extent before any address is listed, has no `derived`; its readers show the program's own values, as for a value over 8 KiB. The save itself goes ahead.

**Bounds.** The folded state's canonical JSON is at most 512 KiB, with at most 20,000 overridden cells. A save that would exceed them is refused as `state-too-large`.

### 3.4 The save fold

Changes don't go to the API one at a time. The form accumulates them, and a save sends them all as a **snapshot**:

```
{ v: 1, id: <program chain id>, base: <handle | null>, changes: [...], derived, editSeq }
```

The snapshot is at most 256 KiB, with at most 5,000 changes and each `text` or `formattedValue` at most 8 KiB. It always has at least one change.

```
POST /state { id, snapshot, requestId }  →  { handle }
```

1. The API requires `snapshot.id === id`, the bounds, a single-task chain the caller can read, an interpreter-active head that declares every change type, and, when there is a `base`, the binding check (§3.5).
2. It calls the head's `/interpret { operation: "apply", model, state, changes, derived }` and gets `state'` back, or the first refused change.
3. It checks the folded bounds (§3.3), stores `state'` and returns its handle.

`POST /state` is content-addressed: the same snapshot gives the same handle, and it **never conflicts**. Concurrency belongs to the item that records the handle: a host commits a handle under the item's revision check (§4.1), and a stale revision is refused there.

It requires the user's own credential. It isn't allowed under a preview grant, and there are no anonymous states.

**Autosave**, when it comes, is the same call. Between saves the edits exist only in the browser (§9, Q3).

**Eligibility.** `GET /state/eligibility?id=` answers `{ eligible, reason? }` from the same checks, writing nothing, so a host can decide whether to offer Save at all.

### 3.5 Reading an instance

```
GET /data?id=<program chain id>&handle=<handle>
```

**The handle** is `h1.<base64url({ id, state })>`, minted and parsed only by the API. It carries no authority. Every use runs the **binding check** before any cache lookup:
1. the handle's `id` equals the request's chain id;
2. the stored state's program equals it;
3. the caller is on the state's ACL;
4. the caller can read every task of the chain.

The API runs the program's chain as today, passing the state only to the head, interpreted as `get` in `present` mode.

**Caching.** A handle-backed read **bypasses the stage-result cache**: the stage that reads the state is never looked up in it or stored to it. The **model cache is kept**, since the model is a pure function of the program's code and never of state. Handle reads are `no-store`. A cacheable handle read is deferred.

A handle is refused, never rendered as the template, when the head won't actually be interpreted by this request (the feature flag or the language's interpreter is off), when the head declares no changes, or with `connection` or `publication`. A preview grant may read a handle for the chain it pins, but never save.

`/form?id=…&handle=…` passes `handle` through in the `?url=` it builds.

**Standalone programs only in the pilot.** A handle or save on a chain of more than one task is refused. For compound programs later, the order is upstream composition first, then the state overlay, and edits and clears are validated against that composed baseline.

## 4. Templates and instances

- **A template** is an item whose `taskId` is the program. Its state is the program's own initial state, so it has no state id. This is every item today.
- **An instance** is an item that references a template and a state:

  ```
  { taskId: <program chain id>, state: <stateId>, template: <template item id> }
  ```

- **Save as instance** (the first save from a template's form) creates a new instance item. The template doesn't change.
- **Save** on an instance updates its handle in place. The item is a mutable pointer, as items are today. A handle change is a content change: it advances the item's revision, and each `(taskId, handle)` pair is its own version.
- **When an instance's program changes**, its handle is cleared, and the old `(taskId, handle)` pair stays in history. A content update never carries a handle: only a save writes one (§4.1).
- **Make this the initial state** is an authoring act on a template. It is out of scope for v1: today it means editing the program (L0179 cell text is in the code). It's listed so it isn't confused with save.
- **An instance pins its program.** Its `taskId` is content-addressed, so editing the template doesn't move existing instances. Moving an instance to a new program starts it from that program's initial state; the old state isn't carried over. Folding an old state onto a new program is deferred.
- **Handles:**
  - **Inside a host:** the instance item, which holds the handle a save returned (§4.1).
  - **Without an item:** `/form?id=<program chain id>&handle=<handle>`. It opens the instance only for a reader already on the state's ACL who can read the chain (§3.5). Possessing the URL grants no access.

### 4.1 Saving

Today there is no way to save an item's dynamic state (§2.2). **The host asks; the View snapshots; the host's server saves under the signed-in user.**

**Why not the Form.** Save isn't a change (§3.2). It folds the pending changes and stores the result, which is the same platform operation for every language. The shared View prepares it, so no Form reimplements it.

**Why the host's server.** The View's own credential may be a preview grant, which grants preview and recompile, never saves. The host already owns the save gesture and the item, so its server saves under the user's credential and commits the handle in the same step.

**The host-boundary change.** Under the earlier version of this section the host received only a handle. Now its browser and server also carry the **snapshot** (§3.4), which holds cell edits and computed values. The host treats it as opaque: it never reads, stores or logs it, and every hop logs only its request id, byte size and change count.

**Eligibility and capabilities.**
- The host checks `GET /state/eligibility` and its own conditions: the language has an `instance` save target, the user can author the target, and a create is within the item limits.
- Only then does it send `host-capabilities { save: true }` and show Save. Otherwise it sends `{ save: false }`, and the frame behaves as it does today.
- With `save: true`, the View catches Cmd-S inside the frame (keys never reach the parent) and posts `save-intent`. The host starts every save.

**The protocol.**
1. Host → View: `save-request { requestId }`. The id is new per user save and reused only to retry an uncertain one.
2. On a new `requestId` the View first flushes the active editor, so text in a focused cell counts. Then:
   - **clean** (no pending changes): `state-snapshot { requestId, clean: true, handle }`, and the host doesn't call its server;
   - **oversized**: `state-snapshot { requestId, rejected: "snapshot-too-large" }`, and the edits stay dirty;
   - **snapshot failed** (the Form's snapshot threw): `state-snapshot { requestId, rejected: "snapshot-failed" }`, and every edit stays dirty, any the flush reported included;
   - otherwise it **freezes** a snapshot and replies `state-snapshot { requestId, snapshot }`. A repeated `requestId` gets the same frozen snapshot, never a fresh one.
3. The host's server, under the user: `POST /state`, then one item transaction that commits the handle, the revision, the version, a per-request receipt and any outbox intent.
4. Host → View: `save-committed { requestId, handle }`, or `save-failed { requestId, outcome: "uncertain" | "rejected", reason, head? }`.

**Outcomes.**
- **Committed:** the View advances its base handle in place and drops the changes the snapshot covered. Later edits stay pending.
- **Uncertain** (a timeout, a network failure, a 5xx): the frozen request stays, and the host retries with the same id. The server is idempotent on it, so a commit that landed is reported, not repeated.
- **Rejected** (a revision conflict, a binding, authorization or validation refusal, or the View's own `snapshot-too-large` or `snapshot-failed`, which the host reports at once without calling its server): the request is released, and every edit stays dirty. A rejection is definitive and never retried as uncertain. On a conflict the host offers Overwrite only when the program hasn't changed; otherwise only Reload.

Only one save is in flight per frame. The host bounds each wait, and a bundle that never answers simply can't save.

**A save never remounts the frame that made it**, including the switch from a template to its new instance. The host keeps a frame identity of its own, changed only by outside navigation.

**Save targets.** A save runs the language's save targets, the mechanism L0176's item-bank save already uses:

| Target | What a save does |
|---|---|
| `instance` (L0179) | commits the handle on the item; done when the transaction commits |
| `itembank` (L0176) | records an outbox intent in the same transaction; the existing worker makes the external write and records it in `lastWrite` |

**What each host does with a save.**

| Host | With the save |
|---|---|
| Console | the first save from a template creates an instance item; later saves update it |
| App | the first save from a raw `/form/<taskId>` creates an item and moves the URL to it; later saves update it |
| MCP widget, ChatGPT | none in the pilot: read-only, and the claim flow |
| Learnosity (cqt) | none: the host already stores responses |

A host that never sends `save: true` never saves, so existing embeds see no change. The View's own Save button and autosave are later capabilities on the same path.

## 5. L0179 pilot

### 5.1 What changes

| Piece | Today | Pilot |
|---|---|---|
| Form | reports `update { cells: { A1: { text, formattedValue } } }` | reports `set-cell { sheet, cell, text }` changes as well; computes locally as now |
| View | `reduce` merges cells into `data.interaction.cells`; posts the whole model to `/compile` | accumulates changes and prepares the snapshot when the host asks; never calls `POST /state`. The per-edit `/compile` path stays unchanged in the pilot |
| Interpreter (`crates/core`) | `PROG` lays upstream data over the output | `apply` folds changes into the v1 state; `get` lays the state's cell text over the program's cells, and stops laying a full model over the output for an instance |
| Manifest | `dispatchEvents: []` | `changes: ["set-cell"]` |
| API | `POST /compile { id, data }` | `POST /state` (called by the host's server), `GET /state/eligibility`, `GET /data?handle=`; `/compile` unchanged |
| Console / app | console discards edits; app puts a chain id in the URL | save-as-instance and save (§4.1); the app keeps `/api/data-task` wherever Save isn't offered |

`PROG`'s upstream overlay stays for a compound program. L0179 reads `params` and `limit` from its upstream stage to expand template variables; that stage is part of the program, not state.

### 5.2 Computed values and headless consumers

The form computes cell values. Headless consumers don't run the form:
- MCP `render_item`;
- thumbnails (L0013 capture);
- `/data` readers.

Today they see values only because `formattedValue` was persisted from a form. With state holding inputs only, there are three options:

- **(a) A Rust port of the sheet engine** (`packages/view/src/sheet/`) in `crates/core`, kept in agreement with the TypeScript one by a conformance test, the same pattern as the TypeScript mirrors and `scripts/lang-differential.sh`. The interpreter then presents computed values.
- **(b) The engine compiled to WASM** and run by the server. One implementation, at the cost of a WASM runtime in `l0179r`.
- **(c) Values the form computed, kept as a derived cache in the state** and marked non-authoritative. A headless reader shows them, and `apply` discards them. This is the cheapest, but it puts form output back into persisted state.

Recommendation: **(c) for the pilot, (a) before general rollout.** The pilot proves the change, state and instance model without a second evaluator. The conformance requirement is what keeps (a) honest later. `src/sheet/` already has its own tests and an `eval-equivalence` suite to build on.

### 5.3 Phases

1. **Design accepted** (this document): principle, state v1, the `POST /state` contract, the instance item.
2. **Interpreter.** `apply` and state-aware `get` in `crates/core`, with fixtures, and the mirror updated so `lang-differential.sh` covers them. Not released.
3. **API.** The state store, `POST /state`, `GET /state/eligibility`, `GET /data?handle=` (bypassing the stage-result cache, keeping the model cache), the `changes` and `saveTargets` declarations. Behind a flag, off.
4. **View and Form.** `set-cell` changes, change accumulation, save. Published as a new `l0179-view`. The shared View gains the generic save path, and `l0000-view` gets a minor bump.
5. **Hosts.** Console save-as-instance and save; app URL handle. Each is a separate release.
6. **Activation for L0179**, separately approved.
7. **Migration** (§6) and the decision on §5.2 (a).

## 6. Migration and the legacy path

- **Existing L0179 chains `program+dataId`.** Read them on the legacy path as today. A lazy split converts one on read when its tail is a generated data task: the interpreter derives v1 state by keeping the cell text that differs from the program's. A batch script can do the same for good. The console never recorded these ids on items (§2.2), so the only ones in use are in app URLs and opener-window forwards.
- **Languages that declare no `changes`** keep `POST /compile { id, data }` and data tasks indefinitely, including the roughly 20 legacy languages outside this repository. The View chooses the path from what the language's own bundle declares, so it never needs to read the API's manifest.
- **Retired for opted-in languages** once migration is done: per-edit persistent compiles, form-state data tasks, and the View's whole-model posting. The API's data-task heuristics (§2.3) stay until no language uses them.

## 7. Pipelines

The program is the whole task chain, compound or not. State belongs to its **head**, the stage whose form produced it. Upstream stages are static parts of the program and get no state.

Today form data enters at the **tail** and every stage reruns. For single-stage items, the common L0179 case, the two are the same (how many L0179 items are chained is not yet counted). For a real chain they differ, and this design deliberately chooses the head: a form edits its program's instance, not one of the program's stages. Static data a program needs upstream is a stage the micro-agent puts in the chain, never form state.

## 8. Non-goals

- Durable executions, `dispatch`, subscriptions and run selection (Track E).
- Real-time collaboration on one instance. The item's revision check refuses a conflicting save; merging is out of scope.
- Changing how Learnosity stores responses.
- Editing a template's program from its form.

## 9. Open questions

- **Q1. State store.** *Decided 2026-12-28:* its own Firestore collection, `states`, server-only, with a uid ACL merged atomically when two users save identical states.
- **Q2. State id.** *Decided:* a digest of the program and the state's exact JSON serialization, and the handle is bound to its program on every use (§3.5).
- **Q3. Durability.** Is losing edits since the last autosave acceptable everywhere, or does the console need a server-side draft?
- **Q4. Computed values.** *Decided:* (c) for the pilot; (a) or (b) before general rollout.
- **Q5. Scoring responses.** L0179's `response` action (sheet-qualified answers for Check) is derived from cell text. Is it ever state of its own, or always computed from state?
- **Q6. Change granularity.** Is `set-cell` enough for v1, or are row and column operations and sheet creation needed? They are structural edits to the program, so they're proposed as out of scope.
- **Q7. Instance access.** *Decided for the pilot:* only users on the state's ACL who can also read the chain. There are no anonymous or public states. Wider sharing comes later.
- **Q8. Handshake capabilities (§4.1).** *Decided:* host protocol v3, with a `host-capabilities` message after load. `save` comes first; `save-button` and `autosave` come later on the same message.
