# L0189 · Software Visualization

Graffiticode language design brief · Draft 3 · December 29, 2026

## Purpose

Help developers working with coding agents understand existing software and how it changes. L0189 describes software entities and relationships, how to present them and how they evolve over time. The developer’s question guides the scope and level of detail.

A single snapshot can support code archaeology, such as following a request through unfamiliar code or finding which component owns a responsibility. Comparing snapshots can help a developer understand a change and how it fits into the surrounding system. Either can be a starting point.

The proposed integration keeps the conversation in the CLI and uses Figma Design for spatial exploration and animated review. The language leaves room for execution traces and other forms of visualization.

## Value proposition

A coding agent can already answer a focused question with an explanation and a static diagram. L0189 adds a versioned model that developers can revisit, explore and share. A developer can change abstraction levels or follow a dependency within the supplied snapshot without asking the agent to inspect the code again. Across revisions, stable identities let the view show what moved while preserving useful layout and notes. A teammate can open the view after the coding session ends, check the source revision and verify the relevant relationships in the repository.

The extra generation step and canvas setup have to earn their cost. The case for L0189 is strongest when the view saves work on a follow-up question, an update or a handoff. A one-off explanation may be faster to deliver as a static diagram.

## Example · Explore an existing codebase

In an unfamiliar backend, a developer might ask, “What are the main parts of this system?”, “How does a submitted task reach the interpreter?” or “Who reads and writes task state?” Each question suggests a different view of the same codebase, from a module overview to a focused call path or a map of who owns and uses a piece of state. Source references let the developer check what they see against the code.

The agent can inspect the repository and create an L0189 item through Graffiticode MCP. The developer can inspect the snapshot in the GC form and bind a Figma frame to the item. Follow-up questions can focus facts already in the snapshot or lead the agent to inspect more of the repository. A quick follow-up can adjust the current view. A perspective worth revisiting or sharing can be saved as a named view alongside it, sharing the same facts. A bound frame shows one view at a time.

## Example · Understand a change

A developer might ask, “What changed when persistence moved into a workflow store?” A comparison can show the function changing owners, its incoming call following it and surrounding modules staying in place. The developer may be reviewing an existing change or asking an agent to visualize work as it progresses. To review an existing change, the agent first submits a snapshot at the revision before it, then updates the item to the revision after it. If the earlier snapshot is already in the item’s history, the view can select it as a named baseline by its immutable task ID. A frame bound after both snapshots were accepted has no default baseline yet, so the agent names the earlier task ID.

The developer can inspect the result on the canvas or replay the change. In this example, the view should help them explain who now owns persistence and who calls it.

## First release boundary

Use agent-supplied snapshots for exploration and at meaningful change checkpoints. The agent creates an item with `create_item` and can describe subsequent changes with `update_item`. Each accepted item revision represents a complete snapshot of its chosen scope and compiles independently. An exploration can use one source revision across several views. A follow-up that widens the inspected scope can add facts at that same source revision. The interpreter never calls the CLI. No filesystem watcher, persistent CLI session or new MCP operation is required for this workflow.

Show the source revision and snapshot time on the frame. For uncommitted work include a working-tree snapshot identifier. Between updates the view represents the last submitted snapshot. It cannot establish everything the agent read, changed or executed.

## What the language expresses

Separate facts about the software from decisions about what to show. The same facts can support an architecture overview and a focused review. The following is illustrative syntax for a small example, pending grammar design.

```text
software "backend"
  snapshot "worktree-42"
  scope "task persistence"
  module "api"   "Task API"
  module "itp"   "Interpreter"
  function "save" "saveState" in "itp" at "src/interpreter.ts"
  function "run"  "runTask"   in "api" at "src/api.ts"
  calls "run" "save"

  view "review"
    level "module"
    expand ["itp"]
    show ["calls"]
    layout "layered"
    preserve "manual-positions"
    motion "changes" 500
..
```

In the next snapshot the agent adds module store, changes the owner of save to store, updates its source path and expands store.

```text
software "backend"
  snapshot "worktree-43"
  scope "task persistence"
  module "api"   "Task API"
  module "itp"   "Interpreter"
  module "store" "Workflow Store"
  function "save" "saveState" in "store" at "src/store.ts"
  function "run"  "runTask"   in "api"   at "src/api.ts"
  calls "run" "save"

  view "review"
    level "module"
    expand ["store"]
    show ["calls"]
    layout "layered"
    preserve "manual-positions"
    motion "changes" 500
..
```

The ID save survives the move. The call still targets save. Collapsing api draws the call from the module while retaining run as the actual caller.

Use stable logical IDs within an item. Paths, labels and Figma node IDs can change independently. Require explicit continuity for a move or rename. When identity is uncertain, show separate removal and addition. Distinguish inferred calls from observed trace events. A static call relationship alone never implies execution.

## GC form · Visualization control panel

At `/form/<uid>`, the developer controls the running visualization. Figma Design hosts the editable canvas and animated review. The form provides an **Open in Figma** link to the bound frame and leaves drawing, navigation and spatial editing to Figma. Before binding, it shows the item ID and instructions for connecting the plugin.

| Panel | First release |
|---|---|
| Snapshot | Show repository, branch or working-tree ID, source revision, snapshot time and scope |
| Synchronization | Match the requested view ID, latest accepted item revision and display version against the plugin’s last acknowledgment. Show pending changes, last refresh time and any render error |
| View | Choose abstraction level, visible relationships and dependency depth within the supplied snapshot |
| Layout and motion | Preserve manual positions by default. Set transition duration or choose reduced motion |
| Recent changes | List additions, moves and removals since the review baseline. Link to the generated Figma replay when available |

**Example.** Choose “Calls only” and depth 2, then select **Apply**. The form records a pending view change for the bound frame. On refresh, the plugin fetches the view computed by the interpreter, reconciles the frame and acknowledges the view ID, item revision and display version it rendered. Until then, the form shows “Pending refresh.” If the snapshot lacks call data, explain what the agent needs to supply instead of displaying an empty graph.

The prototype needs a small shared record for each item and bound frame. It holds the requested view ID, the overrides saved for each view, a frame-level display version and the last successful plugin acknowledgment. It also determines the frame’s default review baseline: the task ID accepted immediately before the current one, in the order GC accepted the item’s revisions. A revision is accepted when GC compiles it successfully. GC records acceptance order at that point. A rejected revision can still become the item’s current task ID, but it never enters acceptance order, becomes a default baseline or advances the display version. Acceptance order matters because revisiting an earlier state reuses its task ID. Item version history is keyed by task ID and ordered by first appearance, so it cannot supply that order. A newly bound frame has no default baseline until GC accepts a revision after the binding. Storing the default in each bound frame’s record on every acceptance is one implementation. Tracking acceptance order per item and comparing it with each frame’s binding point is another. The prototype can choose. The display version increases whenever the frame switches views, the shown view’s overrides change or the effective baseline changes. Without the last case, revisions B, C, B would let an acknowledgment of the first B match the second B even though its comparison changed from A → B to C → B. The plugin acknowledges the view ID, item revision and display version it rendered. Mark the frame current only when all three match, so an old acknowledgment for a view cannot make a switch back to it look complete before Figma redraws. On failure, retain the last good canvas and show the failed update in the form. A previous acknowledgment alone cannot establish that the plugin is online.

The form passes shared overrides to the interpreter as input data. The interpreter applies them to the compiled model without recompiling the program. Label overrides as shared because they affect everyone viewing the frame. **Reset to program defaults** clears the shared overrides for the frame’s view while retaining manual positions and annotations. Ask the coding agent to update the GC item when a preference should become a program default.

**Later controls.** When user-scoped selection is available, show selected symbols and their source references. Add event history, stepping, pause and playback speed once the integration can reliably control replay. The first release opens replay in Figma.

## Controls and update semantics

| Control | Initial choice | Effect of a later change |
|---|---|---|
| Source and scope | Repository, snapshot, included subsystems | Compare only compatible scopes. Label entities outside scope separately from deletions |
| Detail | Module overview with named exceptions | Expand affected groups and redirect visible edges to their nearest visible owners |
| Relationships | Calls or imports, direction and depth | Recompute the visible neighborhood without moving unrelated objects |
| Layout | Layered placement, spacing and pins | Place new objects in free space. Reflow existing objects only on explicit request |
| Motion | Highlight changes, duration in ms, reduced motion | Apply to subsequent transitions. Zero duration gives a static diff |
| Review | Revision accepted before the current one (none for a newly bound frame until the next acceptance), or named baseline referencing an earlier accepted task ID | Recompute the comparison without changing source facts |
| Interaction | Local focus and inspection | Keep temporary focus local. Persist program defaults through an item revision |

Program edits recompile the model. Panning, selection and manual positioning do not. A temporary local expansion overrides the program default until cleared. Resetting a view clears those overrides only after an explicit request.

## Responsibilities

**Coding agent and local tools.** The MCP client interprets the developer’s question, scopes the investigation and checks which claims the evidence supports. Search and file reads help with discovery. Git supplies revisions and diffs. Where available, language servers, compiler APIs or static analyzers can resolve definitions, references and some call targets. Tests and traces can supply evidence of observed behavior when relevant. The choice of tools depends on the question and the repository. The agent supplies source references, distinguishes static evidence, inference and observed execution, and carries stable identities across revisions where it can establish continuity. Send only the metadata needed for the view. Keep source bodies, secrets and runtime payloads out of snapshots by default.

**Graffiticode generator.** The agent calls `create_item(language="L0189", description=…)` with a natural-language brief that includes the question, source revision, scope, relevant facts and desired view. For a follow-up, `update_item(item_id, modification=…)` can describe what changed, what retains its identity and how to present it. The language-specific LLM turns that request into an L0189 program and can choose labels, grouping and an initial view. Repository claims come from the submitted evidence. Stable IDs and exact relationships pass through this generation step, and identity across revisions depends on it. If they cannot be carried faithfully in prose, a structured snapshot alongside the prompt can preserve exact IDs, relationships and provenance. Decide this early, because the change review checks depend on it.

**Compiler.** Parse and validate the L0189 program deterministically. Check unique IDs, endpoint references, acyclic containment, available view targets and valid motion settings. Normalize defaults into a versioned model containing the source graph, view rules and transition policy. Reject invalid revisions with actionable diagnostics. Structural validation cannot prove the submitted graph matches the repository.

**Interpreter.** Use the compiled model and form overrides to compute the view, including dependency depth and edges between the nearest visible owners. Compare with the selected review baseline, which is always an accepted revision. The default is the task ID accepted immediately before the current one, as the synchronization record determines it. A named baseline resolves to an earlier accepted revision of the same item, under the same owner, through its content-addressed task ID. With no baseline the view shows the current snapshot without change markers. When both snapshots identify the same source state, including the same working-tree snapshot for uncommitted work, newly included facts count as expanded scope and produce no source-change markers. A view filter produces a hide action. A confirmed source deletion produces a removal.

Replay and the Recent changes panel use the same ordered change list. With a named baseline, a later label-only update still shows the earlier refactor. The same revision, baseline and effective view settings produce the same change list. The plugin tracks what it has applied and reconciles an already applied display without changing the canvas or replaying the transition.

**GC form.** Display snapshot and synchronization state, validate view overrides against the model and report which settings the plugin has applied.

**Figma Design plugin.** The plugin maps logical IDs to native objects, reads manual placement and applies the changes inside the bound frame. Reuse Figma components, text, selection, navigation and prototype playback. Preserve user annotations and unrelated layers. A visual edit never authorizes a source edit.

## Animation and recovery

For the first prototype, reconcile the interpreter’s desired view in the plugin against the last applied view and document mapping. This lets a frame that skipped revisions converge on the requested display. The interpreter’s change list describes the review baseline comparison. Test a manual refresh before adding polling. Acknowledge the view ID, item revision and display version only after successful rendering. On reconnect, fetch the latest desired view and reconcile from the last successful state. Ignore stale responses and repair partially applied changes by logical ID.

Maintain one editable current frame. A separate before-and-after prototype can support replay. For the persistence example, a replay could show the store appearing, the function moving and its call edge following. A stable overlay layer is one option to test for matching a function across parents. The static view can label the old and new owner.

Verify cross-frame matching and connector behavior in a Figma spike. If motion is unreliable, use labeled before-and-after highlights. Smooth live animation in the editor is an open feasibility question.

## Second milestone · Point and ask

Select two functions and ask the CLI, “Why are these coupled?” The plugin publishes the selected logical IDs, item revision, view ID and display version to a user-scoped session, so the agent can tell which view and comparison the selection was made on. The agent explicitly retrieves that context through a proposed get_state operation and resolves the symbols locally. If the revision is stale, revalidate the references before answering. Selection supplies focus and grants no editing authority.

Add a separate event input only when frequent changes justify it. A local observer could then supply source updates or recorded traces without recompiling presentation rules. Neither extension requires the interpreter to initiate communication with a coding agent.

## Prototype checks

### Value against a static diagram

One possible baseline is a coding agent using the same repository evidence to produce and maintain a Mermaid diagram. Compare time to a correct answer on the first question and on a return visit after a change. Include setup and refresh effort, and check whether a teammate can verify the answer from source. Look for savings on revisiting, updating or sharing the view.

### Code archaeology

Use one source revision of the Graffiticode backend and ask, “How does a submitted task reach the interpreter?” The check passes when a developer can follow the path from the view, every step resolves to a real repository path and line at that revision, and inferred calls are labeled as inferred. Then widen the exploration at the same source revision. Newly included facts appear as part of the expanded scope and produce no source-change markers.

### Change review and synchronization

1. Move a function between modules. Preserve its identity and show the caller correctly at both abstraction levels.
2. Rename only a label through `update_item`. Every ID and relationship from the previous revision survives.
3. Pin a module and annotate it. Refresh twice, close the plugin and reopen it. The position and note survive without duplicate objects.
4. Collapse a module. Its hidden functions never appear as deleted in the review.
5. Submit a dangling call reference. Keep the last good view and identify the missing target. The rejected revision does not become the next default baseline.
6. Disable animation. A reviewer can still identify the moved function, previous owner, new owner and caller.
7. Close the CLI. The last rendered canvas and generated replay remain usable.
8. Change only the relationship filter in the form. Verify that status remains pending until the plugin acknowledges the new display version, even though the view ID and item revision are unchanged.
9. Reset shared controls. Verify that program defaults return and manually positioned objects and notes remain intact.
10. Select a pre-refactor baseline by task ID, then submit a label-only update. Recent changes and replay both still show the refactor along with the rename. Refresh the same display again and verify that the change list stays the same and the canvas needs no update.
11. Switch the frame to another named view and back without changing the item. Status stays pending after each switch until the plugin acknowledges that view at the new display version.
12. Accept revisions A, B, C, A and B in that order. The default baseline is A, the revision accepted just before the current B, even though version history lists C as the newest other state.
13. Accept A, B, C and B while the plugin renders the first B and then misses C. After the second B, the frame shows Pending refresh until the plugin applies the C → B comparison, even though the item revision matches its last acknowledgment.

## Decisions for the prototype

- Which developer questions benefit from a visual answer, and what level of detail helps in each case?
- Can the generator carry exact IDs and relationships from a prose description, or does the agent need to submit a structured snapshot with it?
- Can agents preserve IDs reliably across independent sessions, or should GC supply an identity registry?
- Which checkpoint gives reviewers the clearest story — a completed refactor, a passing test run or an explicit request?
- How should the plugin retrieve accepted revisions and persist mappings across shared file edits?
- Does animated replay improve a reviewer’s ability to explain a refactor compared with a labeled static diff?
