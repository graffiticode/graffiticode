# Form state and instances

Status: **draft proposal**, 2026-12-28. Pilot: **L0179** (spreadsheets).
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
- **Host:** loads the View in an iframe and knows nothing of the Form or its state. It talks to the View by postMessage only, and holds at most an opaque handle the View gave it (§4.1). A host relay (I4) forwards the View's requests with the host's identity and reads none of them.

### 3.2 Changes

A **change** is a pure, foldable description of one user edit, defined by the language:

```json
{ "type": "set-cell", "sheet": "s1", "cell": "B2", "text": "=A1*2" }
```

- A language declares its change types in the interpreter manifest, as `changes: [...]`. These are distinct from `dispatchEvents`, which stay for durable executions (Track E) and carry idempotency and authority. A change has neither: folding the same change twice onto the same base gives the same state.
- **Local-only state is not a change.** L0003's theme toggle, hover and open menus stay in the browser (design §8). A Form may still report them to its host by `postMessage`, but nothing is sent to the API.
- **Changes with side effects are commands, not changes.** Saving to a Learnosity item bank stays `start`, under policy and the broker.

### 3.3 State

- **Inputs, not outputs.** For L0179 the state is what the user entered: cell text and formulas, per sheet. No `formattedValue`, no copy of validation, title or layout. Anything derived is computed again when presented.
- **Canonical and language-owned.** The interpreter defines its shape and validates it. A change the program wouldn't accept, such as a cell the program protects, is refused when folded.
- **Content-addressed.** The state id is the digest of the canonical state together with the program it applies to. The same edits on the same program give the same id.
- **Not a task.** States live in their own store, with the same access model as tasks. A state never appears in a chain id and is never compiled.

Proposed L0179 state (v1):

```json
{
  "v": 1,
  "sheets": {
    "s1": { "cells": { "A1": { "text": "10" }, "B2": { "text": "=A1*2" } } }
  }
}
```

A single-sheet program uses the first sheet's id. Only cells whose text differs from the program's initial text are kept.

### 3.4 The save fold

Changes don't go to the API one at a time. The form accumulates them, and a save sends them all:

```
POST /state { id: <program chain id>, base: <stateId | null>, changes: [...] }
  → { stateId, result? }
```

1. The API loads `base` (or the program's initial state when `base` is null).
2. It calls the head's `/interpret { operation: "apply", model, state: base, changes }` and gets `state'` back, or the first refused change.
3. It stores `state'` under its digest and returns the `stateId`.

**Autosave is the same call**, made on a debounce or on blur. Between saves the edits exist only in the browser. A tab closed before an autosave loses them, which is the trade for no per-edit writes. A server-side draft (each change sent to the API as it happens) is possible later if that turns out to matter (§9, Q3).

**Concurrency.** `base` names the state the changes were made against. If an instance item's current state is no longer `base`, the save is refused as a `conflict` with the current state id. The form either replays its changes onto the new base or tells the user.

### 3.5 Reading an instance

```
GET /data?id=<program chain id>&state=<stateId>
```

The API runs the program's chain as today. Its upstream stages are part of the program and get no state. The head is interpreted as `get` with `state` and `mode: present`. The stage cache key adds the state digest for the head, so a given program, input and state is computed once.

`/form` passes `state` through in the `?url=` it builds. The View loads the instance by sending `state` along with `id`.

## 4. Templates and instances

- **A template** is an item whose `taskId` is the program. Its state is the program's own initial state, so it has no state id. This is every item today.
- **An instance** is an item that references a template and a state:

  ```
  { taskId: <program chain id>, state: <stateId>, template: <template item id> }
  ```

- **Save as instance** (the first save from a template's form) creates a new instance item. The template doesn't change.
- **Save** on an instance updates its `state` in place. The item is a mutable pointer, as items are today, and its version rows record each state id.
- **Make this the initial state** is an authoring act on a template. It is out of scope for v1: today it means editing the program (L0179 cell text is in the code). It's listed so it isn't confused with save.
- **An instance pins its program.** Its `taskId` is content-addressed, so editing the template doesn't move existing instances. Moving an instance to a new program version means folding its state onto the new model. For L0179 that works when cells keep their addresses: the interpreter refuses cells the new program doesn't have.
- **Handles:**
  - **Inside a host:** the instance item, which holds the opaque handle from `state-saved` (§4.1).
  - **For sharing, without an item:** `/form?id=<program chain id>&state=<stateId>`. This replaces the app's chain id in the location bar.

### 4.1 Saving

Today there is no way to save an item's dynamic state (§2.2). **The host asks; the View saves.** The host knows nothing of the Form or its state (§3.1), so it can't save the state itself, and the Form doesn't own saving either.

**Why not the Form.** Save isn't a change (§3.2). It folds the pending changes and stores the result, which is the same platform operation for every language. A save in each Form would be reimplemented per language, the same mistake as L0179's `reduce` (§2.3). The shared View runs it.

**The protocol.** Two messages and one opaque handle:

1. **`save-request`**, host to View. The host sends it from its own controls (a Save button, a toolbar, Cmd-S, leaving the item).
2. The View folds its pending changes and calls `POST /state` (§3.4), through the host's relay when it was opened through one.
3. **`state-saved { handle }`**, View to host, or **`state-saved { conflict }`** when the save was refused (§3.4); the View tells the user, and nothing is saved. With no pending changes the View replies with the current handle.
4. The host stores the handle and later passes it back to `/form` to reopen the instance. It never reads it: what the handle encodes (the program id and state id, §9 Q2) is the View's and the API's business.

**What each host does with the handle.**

| Host | With the handle |
|---|---|
| Console | the first save from a template creates an instance item holding it; later saves update that item |
| App | puts it in the location bar; no item |
| MCP widget, ChatGPT | passes it to the claim flow: free-plan items are read-only (Tin) |
| Learnosity (cqt) | never sends `save-request`: the host already stores responses |

A host that never sends `save-request` never saves, so existing embeds, Learnosity and the gallery included, see no change.

**What the View may offer, if the host announces it** in the postMessage handshake:
- **`save-button`**: the View shows its own Save button under the Form, as it shows Check (`score`, `languages/l0000/packages/view/src/view.tsx`), enabled only while there are unsaved changes. Pressing it runs the same save and posts the same `state-saved`.
- **`autosave`**, on an instance: the View saves on a debounce and posts `state-saved` after each one. From a template the first save stays explicit, or casual edits would fill a user's list with stray instances.

Whatever triggers it, there is one save path. The View always tracks unsaved changes and warns on `beforeunload` while there are some.

A language's only part is declaring its `changes`. For a language that declares none, legacy and read-only languages included, the View answers `save-request` with no handle.

## 5. L0179 pilot

### 5.1 What changes

| Piece | Today | Pilot |
|---|---|---|
| Form | reports `update { cells: { A1: { text, formattedValue } } }` | reports `set-cell { sheet, cell, text }` changes as well; computes locally as now |
| View | `reduce` merges cells into `data.interaction.cells`; posts the whole model to `/compile` | accumulates changes; saves with `POST /state`; `reduce` stays only for the Form's own display |
| Interpreter (`crates/core`) | `PROG` lays upstream data over the output | `apply` folds changes into the v1 state; `get` lays the state's cell text over the program's cells, and stops laying a full model over the output for an instance |
| Manifest | `dispatchEvents: []` | `changes: ["set-cell"]` |
| API | `POST /compile { id, data }` | `POST /state`, `GET /data?state=`; `/compile` unchanged for everything else |
| Console / app | console discards edits; app puts a chain id in the URL | save-as-instance and save; app puts `id&state` in the URL |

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
3. **API.** The state store, `POST /state`, `GET /data?state=`, the stage cache key, the `changes` declaration. Behind a flag, off.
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
- Real-time collaboration on one instance. `base` refuses a conflicting save; merging is out of scope.
- Changing how Learnosity stores responses.
- Editing a template's program from its form.

## 9. Open questions

- **Q1. State store.** Is it its own Firestore collection, or tasks with a different kind that can never be compiled? Its own collection is the cleaner boundary. The access model must match tasks either way (`firestore.rules`).
- **Q2. State id.** Is it a digest of state alone, or of state plus program? With the program, one program's state can never be presented against another. Without it, identical edits share a state across program versions. Proposed: with the program.
- **Q3. Durability.** Is losing edits since the last autosave acceptable everywhere, or does the console need a server-side draft?
- **Q4. Computed values.** §5.2 (c) for the pilot, then (a) or (b)?
- **Q5. Scoring responses.** L0179's `response` action (sheet-qualified answers for Check) is derived from cell text. Is it ever state of its own, or always computed from state?
- **Q6. Change granularity.** Is `set-cell` enough for v1, or are row and column operations and sheet creation needed? They are structural edits to the program, so they're proposed as out of scope.
- **Q7. Instance access.** Who can read an instance: its owner, anyone with the template, anyone with the link? It is the same question as task visibility, asked for states.
- **Q8. Handshake capabilities (§4.1).** `save-button` and `autosave` are proposed as capabilities the host announces in the postMessage handshake, which keeps them out of `/form` URLs and the per-URL Cloudflare cache. Does the existing handshake carry them, or does the host protocol need a version bump (v3)?
