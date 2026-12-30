# L0189 language design · R1 contract

**Status:** R0 contract, 2026-12-29; R1 adds the input (§10) and changes (§11), 2026-12-30. Brief: [l0189-software-visualization.md](l0189-software-visualization.md). Plan: [l0189-implementation-plan.md](l0189-implementation-plan.md).

This document is the contract for L0189's compiler up to its resolved view, and for the input that adjusts it. The Rust compiler (`languages/l0189/crates/core`) implements it. The TypeScript test mirror (`languages/l0189/packages/core`) is written from it and from `languages/l0189/spec/spec.md`, never from the Rust. A rule the mirror needs that this document does not state is added here first.

Layout and edge routing (§9) are Rust-only and are not compared.

## 1. Program

A program is one `software` snapshot, ending in `..`. It evaluates on the L0000 kernel. Base-language expressions and bindings (`set-var`, `get-var`, lists, records) stay available, and values that come from them are checked exactly like literal ones. No L0189 word reads upstream `data`, and the output never contains it. The program as a whole reads its input as view settings (§10).

## 2. Words

There are three construct shapes, and a closed set of tags.

| Shape | Arity | Form | Evaluates to |
| --- | --- | --- | --- |
| Container | 2 | `module [ items ] settings {}` | `{module: {settings, children}}` |
| Member | 1 | `function id "f" … {}` | `{function: description}` |
| Property | 2 | `name "Task API" rest` | the record `rest` with `name` added first |

| Container | Settings | Required | Children |
| --- | --- | --- | --- |
| `software` | `repo`, `revision`, `time`, `scope`, `level`, `expand`, `show` | `repo`, `revision`, `time` | `module`, `calls` |
| `module` | `id`, `name`, `role`, `path` | `id`, `name` | `module`, `function` |

| Member | Properties | Required |
| --- | --- | --- |
| `function` | `id`, `name`, `path`, `line` | `id`, `name`, `path`, `line` |
| `calls` | `from`, `to`, `inferred` | `from`, `to` |

| Tag set | Tags |
| --- | --- |
| level | `MODULE`, `FUNCTION` |
| relationship | `CALLS` |

## 3. Values

| Property | Value | Rule |
| --- | --- | --- |
| `id`, `from`, `to` | id | a string of 1 to 120 characters; the first is an ASCII letter or digit, and every other one is an ASCII letter, digit, `-`, `_`, `.` or `:` |
| `name`, `role`, `repo`, `revision`, `scope` | text | a string that is not empty or all whitespace, of at most 400 characters (Unicode scalar values) |
| `path` | path | a string of 1 to 400 bytes with no leading `/`, no `\`, no `://`, and no part (split on `/`) that is empty or `..` |
| `line` | line | a number that is a whole number from 1 to 10,000,000 |
| `time` | time | `YYYY-MM-DDTHH:MM`, then optionally `:SS` (itself optionally followed by `.` and one or more digits: a fraction needs seconds), then `Z` or `±HH:MM`. Only the digit positions and separators are checked, not the calendar. |
| `level` | tag | `MODULE` or `FUNCTION` |
| `expand` | id list | a list whose items are all ids |
| `show` | tag list | a list whose items are all `CALLS` (it may be empty) |
| `inferred` | bool | `true` or `false` |

## 4. Diagnostics

Every L0189 diagnostic has a `code` and a position: the span of the node it is reported at. The mirror is compared on the multiset of `(code, from, to)` for each program. Message text is product surface pinned by the Rust snapshot (`tests/expected.json`), and is not part of the mirror comparison.

Parser errors (an unknown word, a missing `{}` at the end of the program) come from the parser before compilation and are outside this contract.

## 5. Evaluation rules

Each word evaluates its arguments first, in order.

**Property** `p v rest`:
1. If `v` breaks `p`'s rule (§3), report `invalid-value` at the property. Evaluation continues.
2. If `rest` is not a record, report `unterminated-description` at the property and evaluate to `{}`.
3. If `rest` already has `p`, report `repeated-property` at the property and evaluate to `rest` unchanged.
4. Otherwise evaluate to a record with `p: v` first, then `rest`'s entries.

**Member** `m desc`. If evaluating `desc` reported any diagnostic, evaluate to `{}` and report nothing more. Otherwise check the description (below) at the member, and evaluate to `{m: desc}`, or to `{}` if any check failed.

**Description check** for an owner with allowed properties `A` and required `R`, reported at node `N`:
1. If the description is not a record, report `invalid-description` at `N` and stop.
2. Each key not in `A`: report `unknown-property`. Each key in `A` whose value breaks its rule: report `invalid-value`.
3. Only if step 2 found nothing: each property of `R` that is missing reports `missing-property`.

**Container** `c items settings`. If evaluating `items` or `settings` reported any diagnostic, evaluate to `{}` and report nothing more. Otherwise, all at the container:
1. `settings`: if it is not a record, report `invalid-description`. If it is, check it as a description with `c`'s settings and required settings, reporting each problem. The container continues either way.
2. `items`: if it is not a list, report `invalid-children` and treat it as empty.
3. Each item, in order:
   - A single-key record whose key is one of `c`'s allowed children:
     - a container child is kept as it is (its own word already checked it);
     - a member child's description is checked at **this container** with the member's properties. It is kept when the check passes and dropped otherwise.
   - A single-key record whose key is some other L0189 container or member: report `misplaced-item`.
   - Anything else, including `{}`: report `misplaced-item`.
4. Evaluate to `{c: {settings, children}}`.

**Program.** If evaluating the top-level expressions reported anything, the program reports nothing more. Otherwise, unless there is exactly one top-level value and it is a single-key record `{software: …}`, report `program-shape` at the program, which has no position (`from` and `to` are -1). Then the whole-program checks (§6) run.

## 6. Whole-program checks

These run on the evaluated `software`. All problems are collected, and if any were found, all are reported and the program has no output.

**Declaration order.** Walk the software's children in order. For each `module`, walk it depth first: declare the module, then its children in order. A child function is declared there; a child module is walked recursively. Every declaration is the module's or function's id.

| Code | When | Reported at |
| --- | --- | --- |
| `duplicate-id` | An id is declared that was already declared, by a module or a function. The later declaration is skipped, along with a skipped module's children. | the later declaration's word: the `module` container, or the `function` member. A function written as a record literal in a list is reported at the container holding it. |
| `empty-software` | No module is declared. | `software` |
| `unknown-target` | A call's `from` or `to` names no declared id. Checked for `from`, then `to`. | the `calls` member, or its container when it is a record literal |
| `call-to-module` | A call's `from` or `to` names a module. | as `unknown-target` |
| `self-call` | Both ends are valid functions and `from` equals `to`. | as `unknown-target` |
| `duplicate-call` | Both ends are valid, it is not a self-call, and an earlier valid call had the same `from` and `to`. | as `unknown-target` |
| `unknown-expand` | An `expand` id names no declared module. One per id. | `software` |
| `too-large` | More than 150 declared modules and functions, or more than 300 calls that passed their own checks. | `software` |

Calls are checked in the order they appear in the software's list.

## 7. Resolved view

The resolved view is the output before layout:

```json
{
  "type": "software-view",
  "version": 1,
  "snapshot": { "repo": "…", "revision": "…", "time": "…" },
  "scope": "…",
  "nodes": [ … ],
  "edges": [ … ],
  "view": { "level": "…", "expand": [ … ], "show": [ … ], "visible": [ … ], "open": [ … ], "edges": [ … ] }
}
```

- `scope` is omitted when the program has none.
- `nodes`, in declaration order (§6):
  - a module is `{id, kind: "module", name, parent, role?, source?}`, where `source` is `{path}` when the module has a `path`;
  - a function is `{id, kind: "function", name, parent, source: {path, line}}`;
  - `parent` is the id of the enclosing module, or `null`;
  - `role` and `source` are omitted when absent.
- `edges`, the calls in order: `{id: "<from>-><to>", from, to, inferred}`, where `inferred` is `false` unless given as `true`.
- `view.level` is the given level, default `"MODULE"`. `view.expand` is the given list, default `[]`. `view.show` is the given list, default `["CALLS"]`.
- **Open:** a module is open when the level is `FUNCTION`, or when `expand` names it. `view.open` lists every open module in declaration order, whether or not it is visible.
- **Visible:** a node with no parent is visible. Any other node is visible when its parent is visible and open. `view.visible` lists the visible ids in declaration order.
- **Owner:** a node's visible owner is the node itself when it is visible, otherwise the nearest visible ancestor.
- **Drawn edges:** `view.edges` is empty unless `show` contains `CALLS`. Otherwise, for each call in order, take the visible owners `F` and `T` of its ends:
  - if `F` equals `T`, the call is not drawn;
  - otherwise the edge is `{id: "<F>-><T>", from: F, to: T, calls: [call ids], inferred}`;
  - the first call landing on a pair creates its edge, and later ones append their call id to `calls`;
  - `inferred` is true only when every call in the edge is inferred.

  Edges are ordered by their first call.

## 8. Identity

Ids are stable logical identities within an item. A function keeps its id when it moves to another module, and calls name functions by id, so a call keeps its id and endpoints across the move. Paths, lines and names may change independently. The R0 demo checks this on two compiled models.

## 9. Layout (Rust only)

The compiled output adds `layout: {width, height, boxes: [{id, x, y, w, h, open}], routes: [{edge, points: [[x, y], …]}]}` in whole pixels, with the frame's origin at the top left (`crates/core/src/layout.rs`):
- Top-level modules sit in columns ranked by the longest chain of drawn edges lifted to top-level modules. Edges that would close a cycle are ignored, in order.
- Open modules stack their visible children inside them.
- Edges are orthogonal. A call leaves its caller's right side and enters the left side of a callee further right, or the right side of one in the same column or to the left. The calls on one side of one box get their own ports, spread across its row (or a module's header) in the order of their other ends' heights. A call to a box further right then takes one height at both ends where it can, so that it can run straight: the end on the side with fewer ports (the callee's on ties) moves to the other end's height, if that height is in its band, keeps its side's order, and stays at least `PORT_GAP` (6) from the side's other ports.
- Between its ports a call keeps a clearance from every top-level module box and never passes through a module it doesn't start or end in. It runs on the lines round those boxes, lanes across each column gap and right of the last column, and lanes below everything. Calls are routed shortest first (declaration order on ties), each on its cheapest path: length, plus a cost per bend, per pixel run on a segment an earlier call uses, per earlier call crossed, and, dearer, per earlier call met at one of its ends or corners (where two calls would read as one line); a vertical run in a gap also costs its length times its distance from the gap's middle over 1000, so runs gather mid-gap and crossings fall away from arrowheads. Calls don't share a segment while the gaps have lanes for them; a dense graph may.

- **Pins** (§10) place a top-level module's box at the pinned position, its contents with it, and the box carries `pinned: true`. Pinned boxes are placed first, in declaration order; two pins that overlap keep both positions. The other top-level modules are then placed in their columns as above, each moved down until it is at least 32 pixels clear of every pinned box. Boxes are listed in declaration order either way. Routes are computed on the final boxes; a route from a box that another pinned box overlaps may cross it. Routes keep their clearance from pinned boxes like any other. `width` and `height` cover every box and route.

The plugin and the form paint this geometry as given.

## 10. Input

The program's input (upstream `data`, which a frame's display passes through `POST /compile`) adjusts the view without changing the program. An absent input, or an object with no fields, is no input: the output is exactly as §7 and §9 describe. Otherwise the input is an object with these optional fields, and any other field, or a field of the wrong shape, is the error `bad-input` (or `bad-baseline` for the `baseline` field), reported at the program, like `program-shape` (the program has no source span: `from` and `to` are −1). The input is checked only when the program has no errors of its own, and only its first problem is reported, checking unknown fields first, then `view`, `overrides`, `pins` and `baseline`:

| Field | Shape | Effect |
|---|---|---|
| `view` | a string | The view to show. A program has one view, `"default"`; any other id is `bad-input`. |
| `overrides` | an object with optional `level` (`"MODULE"` or `"FUNCTION"`), `expand` (a list of strings), `collapse` (a list of strings), `show` (a list of `"CALLS"`, possibly empty) | Shared view settings, applied over the program's. Any other key is `bad-input`. |
| `pins` | an object from ids to `[x, y]`, two finite numbers | Layout only (§9). |
| `baseline` | `{taskId, snapshot: {repo, revision, time}, nodes, edges}`: strings, a node list and a call list shaped as in §7, with the leniencies below | The revision to compare with (§11). |

- **Effective settings:** `level` is the override's, else the program's. `expand` is the program's list followed by the override's ids that are not already in it, then without the override's `collapse` ids. `show` is the override's, else the program's. §7 then applies with these settings, with one change: a module named in `collapse` is never open, even at level `FUNCTION`. `view.level`, `view.expand` and `view.show` report the effective settings.
- **Stale ids are ignored:** an `expand` or `collapse` id that names no declared module (a function id included), and a pin whose id names no top-level module, are dropped without an error, because an override can outlive the module it named. A duplicate in any override list (`expand`, `collapse`, `show`) keeps its first occurrence. The program's own `expand` list is used as given.
- **The baseline is read leniently,** because it is a compiled output, possibly of an older or newer compiler: a field the table and §7 do not name, in the baseline, its snapshot, a node or a call, is ignored; a node's `source` is optional for either kind (when present, an object with a string `path`), and `role` is read when it is a string; `source.line`, when present, is a whole number from 0 to 4294967295. `id`, `kind` (`"module"` or `"function"`), `name` and `parent` (a string or `null`) are required on a node, and `id`, `from`, `to` (strings) and `inferred` (a boolean) on a call. When ids repeat, the first node or call with that id counts.
- **Pins** give a top-level module box's top-left corner in frame coordinates. They are rounded to whole pixels (halves away from zero), and a coordinate below 10 (the routes' clearance) counts as 10, so routes round a pinned box stay inside the frame. A pin of a module that is not visible is kept by the caller but unused.
- **Output:** with an input, `view` also has `pins`, an object from each pinned top-level module id to its `[x, y]` after rounding and the floor of 10 (stale ids dropped; `{}` when there are none), `id` (the view shown, `"default"` when `view` is absent) and `overrides`: an object with the effective override fields that were given (`level`, `expand`, `collapse`, `show`), with stale and duplicate ids dropped; `{}` when `overrides` is absent. With a `baseline`, the output also has `baseline: {taskId, revision}` and `changes` (§11).

## 11. Changes

With a `baseline`, `changes` lists how the program's source graph differs from the baseline's. It compares the two source graphs (`nodes` and `edges`), never what is visible, so a module that is collapsed or a call that is hidden never shows as removed. A node is matched by id and kind; a node whose kind differs counts as removed and added.

The two snapshots are the **same source** when their `repo` and `revision` are equal. Then an entity only in the program is `in-scope` (the inspection widened) rather than `added`, and one only in the baseline is `out-of-scope` rather than `removed`.

Each change is `{kind, entity, id, from?, to?, at}`, where `entity` is `"module"`, `"function"` or `"call"`. In this order:
1. For each node of the program, in declaration order: `added` (or `in-scope`) when the baseline has no such node; otherwise, each that applies, in this order: `moved` (`from` and `to` are the old and new `parent`), `renamed` (old and new `name`), `relocated` (old and new `source`, `null` when absent).
2. For each baseline node the program has not, in the baseline's order: `removed` (or `out-of-scope`).
3. For each call of the program, in order: `added` (or `in-scope`) when the baseline has no call with its id; otherwise `reclassified` when `inferred` differs (`from` and `to` are the old and new values).
4. For each baseline call the program has not, in the baseline's order: `removed` (or `out-of-scope`).

`at` says where the change shows in the current view: for a node of the program, its visible owner (§7); for a removed node, the visible owner of its nearest baseline ancestor that the program still declares, or `null`; for a call of the program, the id of the drawn edge that lists it, or `null` when it is not drawn; for a removed call, `null`. The same program, input and baseline always give the same list.
