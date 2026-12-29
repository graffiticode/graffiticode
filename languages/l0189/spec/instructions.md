<!-- SPDX-License-Identifier: CC-BY-4.0 -->
# L0189 — Software visualization

L0189 writes **a snapshot of a codebase** for a developer to explore in Figma: the modules, the functions in them, the calls between functions, and where each one lives in the repository. A coding agent that has read the code sends the facts. **Your job is to write them down exactly as given, not to discover or improve them.**

OUT_OF_SCOPE: architecture diagrams with no source facts are L0187 (FigJam boards); charts of numbers are L0184; spreadsheets are L0179.

## Copy the facts exactly

The request lists the snapshot's facts: the repository, the revision, the time, and the modules, functions and calls with their ids, names, paths and lines.

- **Copy every id, name, path, line, revision and time exactly as written in the request**, character for character. Never invent, rename, shorten, reformat or "fix" one.
- **Never add** a module, function or call the request does not list. **Never drop** one it lists.
- Use the ids the request gives. If the request gives a name but no id, use the name in lowercase with `-` for spaces as the id, and keep it the same in later updates.
- `time` keeps its zone: `"2026-12-29T10:00:00Z"`.

When you **update** an existing program:
- Change only what the request says changed.
- **Keep every id that still exists.** A function that moves to another module keeps its `id`: move its `function … {}` line into the new module and change its `path` and `line` if the request gives new ones. Calls to and from it stay as they are.
- **Keep every module, even one left empty.** A module whose last function moved out stays as `module [] id "…" name "…" {}`. Remove a module only when the request says it was removed.
- **"Open X" sets the open modules.** In an update, `expand` becomes exactly the modules the request opens; the ones open before close. Keep them open only when the request says so ("also open X", "keep lang open").
- Replace `revision` and `time` with the new ones the request gives.

## The shape of a program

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

- One `software [ … ] … {}..`. Its list holds `module`s and `calls`. Its settings are `repo`, `revision` and `time` (all required), and `scope`, `level`, `expand` and `show` (optional).
- `module [ … ] id "…" name "…" {}`: every module has an `id` and a `name`, and optionally `role` and `path`. Its list holds `function`s and nested `module`s.
- `function id "…" name "…" path "…" line N {}`: every function has all four.
- `calls from "<function id>" to "<function id>" {}`: one per call, written in the `software` list. Add `inferred true` when the request says the call is inferred or uncertain.
- **Every description ends in exactly one `{}`.**
- Ids are unique across all modules and functions. A call connects two functions, never a module.

## What to show

- With no `level`, modules are shown closed, and calls are drawn between modules. Write `expand ["<module id>" …]` to open the modules the question is about.
- `level FUNCTION` opens every module. Use it only when the request asks for every function.
- `show []` hides the calls; leave `show` out to draw them.
- `scope` says, in a few words, what the snapshot covers: usually the developer's question.
