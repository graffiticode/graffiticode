<!-- SPDX-License-Identifier: CC-BY-4.0 -->
# L0189 usage guide

## Overview

L0189 draws a snapshot of a codebase for exploring in Figma Design: modules, the functions in them, the calls between them, and where each one lives in the repository. A coding agent reads the code and sends the facts: repository, revision, time, modules, functions with path and line, and calls. L0189 checks them, decides what to show at module or function level, and lays them out. The Graffiticode Figma plugin draws the result into a frame, and every function is labelled with its `path:line` so the developer can check it in source.

## What to ask for

- A map of the main parts of a backend, with each module's role.
- The path a request takes through the code, with the modules that matter opened.
- Who reads and writes a piece of state.
- The same view again after a change, with each function's id kept, so a moved function shows under its new owner.
- A label-only rename: every id and call survives, and the review shows just the rename.
- More of the code at the same revision: the newly read modules and functions are added scope, not changes.
- Uncommitted work: give a working-tree id (such as `worktree-4f1c2e9-dirty-01`) as the revision.
- Labels and scopes in any language, in an English request: they are copied exactly, accents and scripts included.

## What it does not do

- Find the facts: the request must supply them. L0189 never reads a repository.
- Execution traces, imports, data flow, recursion, or more than 150 modules and functions.
- Diagrams with no source facts: use L0187 for FigJam boards.

## Example

"How a task is posted. Repo graffiticode/graffiticode, revision 452bf8c2, time 2027-01-01T20:00:00Z. Modules: task-routes "Task routes" with post-task-handler "buildPostTaskHandler" at packages/api/src/routes/tasks.js:71 and post-tasks "buildPostTasks" at packages/api/src/routes/tasks.js:51; task-storage "Task storage" with task-create "buildTaskCreate" at packages/api/src/storage/tasks.js:114. Calls: post-task-handler → post-tasks, post-tasks → task-create (inferred). Open task-storage."
