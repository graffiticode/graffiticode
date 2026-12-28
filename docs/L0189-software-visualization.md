# L0189 · Software Visualization

Graffiticode language design brief · Draft 2 · December 28, 2026

## Purpose

Give a developer working with Codex or Claude Code a persistent visual answer to two questions. **What is the agent changing? How does that change fit into the system?**

Keep the conversation in the CLI. Use Figma Design for spatial exploration and animated review. L0189 describes software entities, relationships and how to present changes over time. Its name leaves room for execution traces and other forms beyond Figma.

## The first experience

A developer asks, “Show me how a task reaches the interpreter. Keep the rest of the backend collapsed.” The agent inspects the repository and creates an L0189 item through Graffiticode MCP. The developer opens the GC form to check the snapshot and choose which relationships to show, then opens the Figma plugin, binds a frame to the item and moves the interpreter next to the compiler.

“Extract the persistence logic into a workflow store and show me what moved.” The agent edits the repository, checks the result and updates the same item. The store appears beside the interpreter. A function moves into it and its incoming call follows. Everything unrelated stays where the developer put it.

The developer can inspect the result on the canvas or replay the change. The test of success is whether they can explain who now owns persistence and who calls it.

## First release boundary

Use agent-supplied snapshots at meaningful checkpoints. The agent submits a complete description of the chosen scope through create_item and subsequent update_item calls. Each accepted revision compiles independently. The interpreter never calls the CLI. No filesystem watcher, persistent CLI session or new MCP operation is required for this workflow.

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

In the next snapshot the agent adds module store, changes the owner of save to store, updates its source path and expands store. The ID save survives the move. The call still targets save. Collapsing api draws the call from the module while retaining run as the actual caller.

Use stable logical IDs within an item. Paths, labels and Figma node IDs can change independently. Require explicit continuity for a move or rename. When identity is uncertain, show separate removal and addition. Distinguish inferred calls from observed trace events. A static call relationship alone never implies execution.

## GC form · Visualization control panel

At `/form/<uid>`, the developer controls the running visualization. Figma Design hosts the editable canvas and animated review. The form provides an **Open in Figma** link to the bound frame and leaves drawing, navigation and spatial editing to Figma. Before binding, it shows the item ID and instructions for connecting the plugin.

| Panel | First release |
|---|---|
| Snapshot | Show repository, branch or working-tree ID, source revision, snapshot time and scope |
| Synchronization | Compare the latest accepted item revision with the last revision the plugin confirmed. Show pending changes, last refresh time and any render error |
| View | Choose abstraction level, visible relationships and dependency depth within the supplied snapshot |
| Layout and motion | Preserve manual positions by default. Set transition duration or choose reduced motion |
| Recent changes | List additions, moves and removals since the review baseline. Link to the generated Figma replay when available |

**Example.** Choose “Calls only” and depth 2, then select **Apply**. The form records a pending view change for the bound frame. On refresh, the plugin reads the settings, reconciles the view and acknowledges the applied settings and item revision. Until then, the form shows “Pending refresh.” If the snapshot lacks call data, explain what the agent needs to supply instead of displaying an empty graph.

The prototype needs a small shared record keyed by item and bound frame. Store view overrides, a settings version and the last successful plugin acknowledgment. Mark the view current only when both the item revision and settings version match. On failure, retain the last good canvas and show the failed update in the form. A previous acknowledgment alone cannot establish that the plugin is online.

Form controls change the running view without recompiling the program. Label overrides as shared because they affect everyone viewing the frame. **Reset to program defaults** clears shared overrides while retaining manual positions and annotations. Ask the coding agent to update the GC item when a preference should become a program default.

**Later controls.** When user-scoped selection is available, show selected symbols and their source references. Add event history, stepping, pause and playback speed once the integration can reliably control replay. The first release opens replay in Figma.

## Controls and update semantics

| Control | Initial choice | Effect of a later change |
|---|---|---|
| Source and scope | Repository, snapshot, included subsystems | Compare only compatible scopes. Label entities outside scope separately from deletions |
| Detail | Module overview with named exceptions | Expand affected groups and redirect visible edges to their nearest visible owners |
| Relationships | Calls or imports, direction and depth | Recompute the visible neighborhood without moving unrelated objects |
| Layout | Layered placement, spacing and pins | Place new objects in free space. Reflow existing objects only on explicit request |
| Motion | Highlight changes, duration in ms, reduced motion | Apply to subsequent transitions. Zero duration gives a static diff |
| Review | Previous accepted snapshot or named baseline | Recompute the comparison without changing source facts |
| Interaction | Local focus and inspection | Keep temporary focus local. Persist shared defaults through an item revision |

Program edits recompile the model. Panning, selection and manual positioning do not. A temporary local expansion overrides the program default until cleared. Resetting a view clears those overrides only after an explicit request.

## Responsibilities

**Coding agent.** Inspect local source, assign stable identities, supply source references and update at agreed checkpoints. Send only the metadata needed for the view. Keep source bodies, secrets and runtime payloads out of snapshots by default.

**Compiler.** Validate unique IDs, endpoint references, acyclic containment, available view targets and valid motion settings. Normalize defaults into a versioned model containing the source graph, view rules and transition policy. Reject invalid revisions with actionable diagnostics. Structural validation cannot prove the submitted graph matches the repository.

**Interpreter.** Compare the accepted model with the previous one. Resolve visibility, preserve compatible state and emit an ordered set of semantic changes. A view filter produces a hide action. A confirmed source deletion produces a removal. Applying an identical revision twice produces no further changes.

**GC form.** Display snapshot and synchronization state, validate view overrides against the model and report which settings the plugin has applied.

**Figma Design plugin.** The plugin maps logical IDs to native objects, reads manual placement and applies the changes inside the bound frame. Reuse Figma components, text, selection, navigation and prototype playback. Preserve user annotations and unrelated layers. A visual edit never authorizes a source edit.

## Animation and recovery

For the first prototype, run reconciliation in the plugin against the last applied model and document mapping. Test a manual refresh before adding polling. Record the applied revision only after successful rendering. On reconnect, fetch the latest accepted model and reconcile from the last successful state. Ignore stale responses and repair partially applied changes by logical ID.

Maintain one editable current frame. Generate a separate before-and-after prototype for replay. Use a stable overlay layer for a moving function so a change in parent need not break layer matching. Sequence the arrival of the store, movement of the function and update of its call edge. Label the old and new owner in the static view as well.

Verify cross-frame matching and connector behavior in a Figma spike. If motion is unreliable, use labeled before-and-after highlights. Smooth live animation in the editor is an open feasibility question.

## Second milestone · Point and ask

Select two functions and ask the CLI, “Why are these coupled?” The plugin publishes the selected logical IDs, item revision and view identity to a user-scoped session. The agent explicitly retrieves that context through a proposed get_state operation and resolves the symbols locally. If the revision is stale, revalidate the references before answering. Selection supplies focus and grants no editing authority.

Add a separate event input only when frequent changes justify it. A local observer could then supply source updates or recorded traces without recompiling presentation rules. Neither extension requires the interpreter to initiate communication with a coding agent.

## Prototype acceptance tests

1. Move a function between modules. Preserve its identity and show the caller correctly at both abstraction levels.
2. Pin a module and annotate it. Refresh twice, close the plugin and reopen it. The position and note survive without duplicate objects.
3. Collapse a module. Its hidden functions never appear as deleted in the review.
4. Submit a dangling call reference. Keep the last good view and identify the missing target.
5. Disable animation. A reviewer can still identify the moved function, previous owner, new owner and caller.
6. Close the CLI. The last rendered canvas and generated replay remain usable.
7. Change only the relationship filter in the form. Verify that status remains pending until the plugin confirms the new settings, even though the item revision is unchanged.
8. Reset shared controls. Verify that program defaults return and manually positioned objects and notes remain intact.

## Decisions for the prototype

- Can agents preserve IDs reliably across independent sessions, or should GC supply an identity registry?
- Which checkpoint gives reviewers the clearest story — a completed refactor, a passing test run or an explicit request?
- How should the plugin retrieve accepted revisions and persist mappings across shared file edits?
- Does animated replay improve a reviewer’s ability to explain a refactor compared with a labeled static diff?

Start with one real extraction in the Graffiticode backend. Evaluate that last question before investing in continuous monitoring or trace playback.
