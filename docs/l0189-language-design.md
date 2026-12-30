# L0189 language design · R0 contract

**Status:** R0 contract, 2026-12-29. Brief: [l0189-software-visualization.md](l0189-software-visualization.md). Plan: [l0189-implementation-plan.md](l0189-implementation-plan.md).

This document is the contract for L0189's compiler up to its resolved view. The Rust compiler (`languages/l0189/crates/core`) implements it. The TypeScript test mirror (`languages/l0189/packages/core`) is written from it and from `languages/l0189/spec/spec.md`, never from the Rust. A rule the mirror needs that this document does not state is added here first.

Layout and edge routing (§9) are Rust-only and are not compared.

## 1. Program

A program is one `software` snapshot, ending in `..`. It evaluates on the L0000 kernel. Base-language expressions and bindings (`set-var`, `get-var`, lists, records) stay available, and values that come from them are checked exactly like literal ones. No L0189 word reads upstream `data`, and the output never contains it.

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

The plugin and the form paint this geometry as given.
