<!-- SPDX-License-Identifier: CC-BY-4.0 -->
# L0189 usage guide

## Overview

L0189 draws a snapshot of a codebase for exploring in Figma Design: modules, the functions in them, the calls between them, and where each one lives in the repository. A coding agent reads the code and sends the facts: repository, revision, time, modules, functions with path and line, and calls. L0189 checks them, decides what to show at module or function level, and lays them out. The Graffiticode Figma plugin draws the result into a frame, and every function is labelled with its `path:line` so the developer can check it in source.

## What to ask for

- A map of the main parts of a backend, with each module's role.
- The path a request takes through the code, with the modules that matter opened.
- Who reads and writes a piece of state.
- The same view again after a change, with each function's id kept, so a moved function shows under its new owner.

## What it does not do

- Find the facts: the request must supply them. L0189 never reads a repository.
- Execution traces, imports, data flow, recursion, or more than 150 modules and functions.
- Diagrams with no source facts: use L0187 for FigJam boards.

## Example

"Snapshot of graffiticode/graffiticode at revision cd1941eb, read 2026-12-29T10:00:00Z, scope: task submission. Modules: api "Task API" (role HTTP routes) with function post-task "postTask" at packages/api/src/routes/task.js:20; storage "Task storage" with function save-state "saveState" at packages/api/src/storage.js:48. Calls: post-task → save-state."
