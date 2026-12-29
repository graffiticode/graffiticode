<!-- SPDX-License-Identifier: CC-BY-4.0 -->
# L0189 Specification

L0189 describes **a snapshot of a codebase**: its modules, the functions in them, the calls between functions, where each one lives in the repository, and how to show them. The compiler checks the snapshot, decides what is visible, and lays it out for the Graffiticode Figma plugin and the form. The contract the compiler implements is `docs/l0189-language-design.md`.

# Program

A program is exactly one `software` snapshot, ending in `..`.

```gc
software [
  module [
    function id "post-task" name "postTask" path "packages/api/src/routes/task.js" line 20 {}
  ] id "api" name "Task API" role "HTTP routes" {}
  module [
    function id "save-state" name "saveState" path "packages/api/src/storage.js" line 48 {}
  ] id "storage" name "Task storage" {}
  calls from "post-task" to "save-state" {}
] repo "graffiticode/graffiticode" revision "cd1941eb" time "2026-12-29T10:00:00Z" scope "Task submission" {}..
```

There are four construct shapes:

| Construct | Arity | Form |
| --- | --- | --- |
| Container | 2 | `module [ items ] settings {}` |
| Member | 1 | `function id "f" name "f" path "src/f.ts" line 1 {}` |
| Property | 2 | `name "Task API" {}` |
| Tag | 0 | `MODULE`, `FUNCTION`, `CALLS` |

**Every member description and every container's settings end in `{}`.** Properties may come in any order, once each.

# Words

| Word | Arity | Meaning |
| --- | --- | --- |
| `software` | 2 | The snapshot: its modules and calls, where it was read from, and how to show it. |
| `module` | 2 | A module, package or component, holding functions and nested modules. |
| `function` | 1 | A function, method or handler in a module. |
| `calls` | 1 | One function calling another. |

| Container | Holds |
| --- | --- |
| `software` | `module`, `calls` |
| `module` | `module`, `function` |

Calls are written in the `software` list, even between functions in nested modules.

# Properties

| Property | Of | Value |
| --- | --- | --- |
| `repo` | `software` (required) | The repository the snapshot was read from. |
| `revision` | `software` (required) | The source revision: a commit SHA, or a working-tree snapshot id for uncommitted work. |
| `time` | `software` (required) | When the source was read, ISO-8601 with a zone: `"2026-12-29T10:00:00Z"`. |
| `scope` | `software` | What part of the system the snapshot covers. |
| `level` | `software` | `MODULE` (default) or `FUNCTION`. |
| `expand` | `software` | Module ids opened at level `MODULE`: `["lang" "store"]`. |
| `show` | `software` | The relationships drawn: `[CALLS]` (default), or `[]`. |
| `id` | `module` (required), `function` (required) | A stable id, unique across modules and functions. |
| `name` | `module` (required), `function` (required) | The name shown. |
| `role` | `module` | The module's responsibility, in a few words. |
| `path` | `module`, `function` (required) | A repository-relative path, such as `"packages/api/src/task.js"`. |
| `line` | `function` (required) | The line the function is defined on. |
| `from` | `calls` (required) | The calling function's id. |
| `to` | `calls` (required) | The called function's id. |
| `inferred` | `calls` | `true` when the call was inferred, not resolved from source. |

An id uses letters, digits, `-`, `_`, `.` and `:`, and starts with a letter or digit.

# What is shown

- Top-level modules are always shown.
- At level `MODULE`, a module shows its functions and nested modules only when `expand` names it. At level `FUNCTION`, every module is open.
- A call is drawn between the nearest shown owners of its two functions. If a function is hidden inside a closed module, the call is drawn from or to that module, but the call still names the function.
- Calls whose two ends land in the same shown box are not drawn. Calls that land on the same pair are drawn as one edge.
- An inferred call is drawn dashed. A static call never means the code ran.

```gc
software [
  module [
    function id "a1" name "first" path "src/a.ts" line 1 {}
    function id "a2" name "second" path "src/a.ts" line 9 {}
  ] id "a" name "A" {}
  module [
    function id "b1" name "third" path "src/b.ts" line 3 {}
  ] id "b" name "B" {}
  calls from "a1" to "b1" {}
  calls from "a2" to "b1" inferred true {}
] repo "acme/app" revision "4f1c2e9" time "2026-12-29T10:00:00Z" expand ["b"] {}..
```

# Identity

Ids are stable. When a function moves to another module, keep its `id`: change only its place in the program, its `path` and its `line`. Calls name functions by id, so they stay the same. A new id means a different function.

# Errors

Every error has a code and is reported at the word it concerns.

| Code | Meaning |
| --- | --- |
| `invalid-value` | A property's value breaks its rule. |
| `unknown-property` | A description has a key its word does not take. |
| `missing-property` | A required property is missing. |
| `repeated-property` | A property is given twice in one description. |
| `unterminated-description` | A description does not end in `{}`. |
| `invalid-description` | A member's or container's description is not a record. |
| `invalid-children` | A container's first argument is not a list. |
| `misplaced-item` | A list holds something its container cannot hold. |
| `program-shape` | The program is not exactly one `software`. |
| `duplicate-id` | Two modules or functions share an id. |
| `empty-software` | The snapshot declares no module. |
| `unknown-target` | A call names a function that is not declared. |
| `call-to-module` | A call names a module instead of a function. |
| `self-call` | A function calls itself (not drawn in this release). |
| `duplicate-call` | The same call is declared twice. |
| `unknown-expand` | `expand` names a module that is not declared. |
| `too-large` | More than 150 modules and functions, or more than 300 calls. |

```gc-invalid unknown-target
software [
  module [
    function id "f" name "f" path "src/f.ts" line 1 {}
  ] id "m" name "M" {}
  calls from "f" to "missing" {}
] repo "acme/app" revision "4f1c2e9" time "2026-12-29T10:00:00Z" {}..
```
