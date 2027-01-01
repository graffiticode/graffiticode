# L0189 R1 slice 6: ship hygiene (design note)

Slice 6 of R1 (`docs/l0189-implementation-plan.md`, "Slices"): corpus seeding and embeddings, the model eval, catalog listing, the brief's archaeology and Mermaid-comparison checks, and the brief's checks 2, 6 and 7 run end to end. Listing needs the owner's go-ahead.

Builds on: slices 1–5 live (l0189 `l0189-rmyde6f4j-7432dc`, api with L0189 interpreted, console `console-rmydd2dep-8051c3`). Still open from earlier slices, and not part of this one: the Figma dev-build run of figma-plugin#6 with a real plugin acknowledgment, and check 6 on the canvas.

## What exists today (surveyed 2027-01-01, graffiticode-app cf172a8)

- **Examples.** `languages/l0189/spec/examples.md` has 8 numbered prompts (L0187 had 72 when it was seeded). Two of them (7, 8) are updates written as standalone requests. The seeding script runs each numbered entry as a new item, so these would be generated with no earlier snapshot. A conversation is written as one entry continued by `**Turn N** — …` lines (`create-items-from-prompts.ts`, `TURN_MARKER`).
- **Where the seeder reads examples.** `lang-examples.ts` tries a local path under `graffiticode-app/packages/`, which does not hold L0189, then the served asset `api.graffiticode.org/L0189/examples.md`. So the seeding reads whatever the **released** l0189 serves: new examples need an l0189 release first (static only; the compiler is unchanged).
- **Seeding.** `create-items-from-prompts.ts --lang 0189 --mark 1` generates each example on production into the eval account (`client: "training"`). Before storing, the corpus gate (`lang-gate.ts`) runs L0189's own `npm run check-corpus`, which compiles every program with the Rust compiler. Any failure blocks the store.
- **Embeddings.** `generate-embeddings-from-examples.ts --lang 0189` embeds the prompts of the eval account's mark-1 L0189 items (OpenAI `text-embedding-3-small`) into `training_examples`. It has a drift gate and the corpus gate, and only upserts. Retrieval: hybrid search, `MIN_COMBINED_SCORE` 0.50 (`code-generation-service.ts`).
- **Eval.** `eval-cases-from-mcp.ts` writes cases from the language's public `get_language_info` (hidden languages still answer it). `eval-holdout.ts` fails on any case that matches a training prompt. `model-eval.ts` runs the models, and `model-priority.ts` is set by hand from the results. The 0189 entry today is `["anthropic+quality", "openai+quality"]`, marked NOT EVALUATED.
- **Hard-coded lists without 0189.** `PING_LANGUAGES` (corpus ping and sweep), `eval-scope-gate.ts` `CASES`, `mcp-server/scripts/eval-routing.ts` cases, and the `routing-surface.test.ts` `IDS`.
- **Listing.** Three places hide L0189:
  - `languages.ts` (`hidden: true`);
  - `discovery.ts` `ABOVE_FLOOR_HIDE`;
  - the installation profile (`catalog.hidden`, `discovery.exclude`), pinned by console, app and openapi (407d26f) and by mcp (a19f210).

  Listing changes all three, the hidden-language tests and the catalog snapshot, and then needs a console, MCP, app and openapi release.
- **Native MCP widget.** Native rendering needs a published view package. `@graffiticode/l0189-view` is private, so MCP hosts show the content card. That is acceptable for R1.

## Design

### A. Examples (this repo, then an l0189 release)

Rewrite `spec/examples.md` to about 60 entries in the coding agent's voice, each giving its facts explicitly, as `instructions.md` requires. Categories:
1. Overviews: main parts of a system, at module level (about 8).
2. Paths through the code: a request path with functions and calls, some inferred (about 10).
3. State ownership: who reads and writes a piece of state (about 6).
4. Nested modules, `expand` and `show` choices, and the size cap: a snapshot near 150 nodes that asks to narrow (about 6).
5. Working-tree snapshots: uncommitted work with a working-tree ID instead of a commit SHA (about 4).
6. **Conversations** with `**Turn N**` markers (about 16), with turn 2 as an `update_item`-style request. They include:
   - a move between modules, keeping the ID (check 1);
   - **a label-only rename (check 2)**;
   - widening the scope at the same revision (archaeology);
   - narrowing the scope;
   - a new revision with a relocated line;
   - a removed function.
7. Multilingual content (about 8): **the request itself is in English**, as the MCP authoring rules require, but its module labels, scope and descriptions are in Spanish, Portuguese, Japanese or German. IDs, paths and identifiers stay as written in the code, and labels keep their accents and scripts. This tests that the content survives generation without asking the generator to follow non-English instructions.

About a third use this repository's real paths and lines at a pinned revision. A script checks each one (`git show <rev>:<path>`, and the line names the function), so the corpus never teaches wrong references. The rest use fictional repositories, as today. Each example must pass `npm run check-corpus` locally. The PR also updates `usage-guide.md` if the categories teach anything it lacks. Release: l0189, whose static files differ only in the examples, with the usual checks, separately approved.

### B. Seeding and embeddings (production Firestore, eval account)

After the l0189 release, run `create-items-from-prompts.ts --lang 0189 --mark 1`, then `generate-embeddings-from-examples.ts --lang 0189`, in chunks under an hour. This writes to production Firestore (eval account items and `training_examples`), so it is a separately approved step. Pass: every example is stored (N/N), the gate passes, and embedding finishes with no drift-gate refusal. Then add 0189 to `PING_LANGUAGES` and run one corpus ping.

### C. Model eval (graffiticode-app PR)

1. `eval:cases --lang 0189 --count 19 --out-dir data/model-eval`, with non-English cases.
2. `eval:holdout` clean.
3. `eval --lang 0189 --trials 2` with the six models from the weekly re-eval.

The cases are English requests, with multilingual content as in A.7, and include **multi-turn holdouts**: a move between modules, a label-only rename, a widened scope and a narrowed scope, each as a turn 2 on a turn 1 snapshot. None of them appears in the training examples (the hold-out gate checks each turn).

The scoring is L0189-specific, and checks **the graph's meaning as well as the copied fields**. A trial passes only if it compiles and its compiled source graph (all nodes and program edges, before view filtering) equals the case's expected graph on every one of these:
- **Copied fields:** every ID, label, path, line, revision, time and scope, exactly.
- **Node membership:** exactly the requested modules and functions, no more and no fewer.
- **Containment:** every function and nested module under the stated owner.
- **Call endpoints:** every call from and to the stated functions, with none added.
- **Inference flags:** `inferred` set exactly on the calls the case marks as inferred.
- **Preservation** (turn 2 only): every fact outside the requested update is unchanged from turn 1, IDs and endpoints included. The only differences from turn 1 are the ones the update asks for.

Each case carries its expected graph, written with the case and checked by compiling a reference program. The 90% first-pass threshold (D5) counts only trials that pass all of these. The PR sets the `model-priority.ts` 0189 entry by the owner's rule: one turn to a correct result, then speed. It also adds 0189 to `eval-scope-gate.ts` and `eval-routing.ts`. The weekly re-eval of the other languages is overdue (last 2026-11-03). That is a separate decision and not part of this slice.

### D. End-to-end checks

Run on production against scratch items on the full account, through Graffiticode MCP `create_item` and `update_item` with the language named explicitly, as in the R0 gate:
- **Check 2, label-only rename.** On an item with a move history, `update_item` renames one module label. Every node and edge ID and every endpoint survive (the compiled models are compared), and the display's change list has exactly one `renamed`. Repeat 3×.
- **Archaeology.** This repository at a pinned revision, with the question "How does a submitted task reach the interpreter?".
  - A script resolves every `path:line` at that revision, and every inferred call is flagged `inferred`.
  - Then `update_item` widens the scope at the same revision. The change list has only `in-scope` entries, with no source-change markers (contract §11).
- **Check 6, animation off.** The form part passed in slice 5: static highlights name the moved function, its old and new owners and its caller. The canvas part joins the Figma run (below).
- **Check 7, close the CLI.** Exit Claude Code after the last update. The console form and the bound Figma frame still show the last accepted display and respond to settings. R1 has no replay, so the "generated replay" half is not applicable until R2. The canvas half joins the Figma run.
- **The Figma run** (owner-run, with the plugin#6 dev build): it covers the pending slice 4 checks, check 6 on the canvas, check 7's canvas half and a real plugin acknowledgment, in one session.

### E. Mermaid comparison (the brief's "value against a static diagram")

A small, recorded comparison, not a study. Two arms on the same question and the same pinned revision of this repository, then on one later change:
- **L0189:** `create_item`, then `update_item`, viewed in the form or Figma.
- **Mermaid:** Claude Code writes a Mermaid diagram from the same evidence and then **maintains** it across the update. It may keep node identifiers, structure, subgraphs and layout directives from one version to the next, as a careful author would; it is not required to regenerate.

For each arm, record:
- time to a correct answer, first and on the return visit;
- refresh effort: agent turns, tokens and wall time;
- whether a teammate can verify each step from source (the paths and lines shown);
- **what each arm actually preserves** across the update, recorded by comparing its two versions: identifiers, structure (owners and calls), layout, and anything the viewer has to find again.

Claude runs both arms. The owner, as the developer, judges correctness and verifiability. The result goes in the evidence; listing does not wait on a win.

### F. Listing (owner go-ahead; graffiticode-app + installation profile)

Prerequisites, in order:
1. B passes.
2. C sets a route with at least 90% first-pass trials under C's scoring.
3. D's check 2 and archaeology pass.
4. The Figma run passes.
5. **The plugin with Design support is published** (figma-plugin#6 merged, then Figma Community review). Without it, a listed L0189 item could be viewed only in the form.

Then one PR in each repo:
- graffiticode-app: remove `hidden` and `ABOVE_FLOOR_HIDE`, then update the hidden-language test, the catalog snapshot and routing-surface.
- installation profile: remove 0189 from `catalog.hidden` and `discovery.exclude`, validate, and bump the pins.

Release console, MCP, app and openapi with the new profile, under the I4 ordering rule. After release, the effective-catalog check is reversed: `list_languages` includes L0189, and "diagram the modules of my backend" routes to it. Rollback is to the recorded revisions of all four.

## Decisions for the owner

- **D1 Example set:** about 60 entries, a third from this repository verified by script, with about 8 multilingual-content examples in English requests. **Approved 2027-01-01, amended:** the requests stay in English (MCP authoring rules).
- **D2 Conversations:** turn-marked conversations for every update example, including the two existing ones. **Approved 2027-01-01.**
- **D3 Mermaid comparison:** the light recorded form in E, with the owner judging. **Approved 2027-01-01, amended:** the Mermaid arm maintains its diagram, and each arm's actual preservation is recorded.
- **D4 Listing gate:** the prerequisites in F, including a published plugin. **Approved 2027-01-01.**
- **D5 Eval threshold:** 90% first-pass for the chosen route, scored on copied fields **and** graph meaning (C), with multi-turn holdouts. If no model reaches it, stop and bring the structured-snapshot option (R2) instead of listing. **Approved 2027-01-01, amended** as in C.

## Order and approvals

The owner approved D1–D5 on 2027-01-01 with the three amendments above (English requests, graph-meaning scoring with multi-turn holdouts, a maintained Mermaid arm). Seeding, embeddings, releases and listing keep their separate approvals.


A (PR) → l0189 release → B (production writes) → C (PR) → D (production scratch items) and E → the Figma run (owner) → F (owner go-ahead; PRs, then four releases). Each release, and B, is separately approved.
