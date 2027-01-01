# L0189 R1 slice 3: acceptance log and frame records (design note)

Status: D1, D3, D4 approved and D2(c) approved with owner clarifications (2026-12-31), incorporated below. No code yet. Parent: `docs/l0189-implementation-plan.md`, Release 1, "Acceptance order (app)", "Frame records (app)" and "GraphQL (console)". This note turns those paragraphs into a buildable spec, checked against graffiticode-app `origin/main` (`1f3fb07`), and names the decisions the plan left open.

Slices 1 and 2 are live: `l0189-rmyakc9yg-650a56` reads the view input, and `api-rmybve5u9-88cdb1` interprets L0189 on `interp-1`. So the display this slice serves already exists. A `POST /compile {id, data}` with the input of §10 of `docs/l0189-language-design.md` returns it, as the slice 2 view-input canary showed.

## What the slice adds, and what it leaves alone

It adds two things, both in graffiticode-app (`packages/core` and the console GraphQL):
1. An **acceptance log** on L0189 items: the revisions that were accepted, in commit order.
2. **Frame records**: each bound Figma frame's view, overrides, pins, baseline and acknowledgment. They come with four GraphQL operations that compute and record a frame's display.

It leaves these alone:
- **Plugin:** no change (slice 4).
- **Form:** no change (slice 5).
- **The language and the api:** no change.
- **Other languages' items:** no change. They get no new fields and no new writes.
- **Version records** (`users/{uid}/versions/…`): no change. They stay "every version that existed", which is restore's job. The acceptance log is a separate thing: "what was accepted, in order".

The slice is inert until slice 4. Nothing calls the new GraphQL operations yet, and the only new writes are the acceptance entries on L0189 items.

## Survey: where an item's task ID changes

Every write that sets `taskId` on `users/{uid}/items/{itemId}` (graffiticode-app `packages/core/src`):

| Path | Where | Verified before commit? | Acceptance rule |
|---|---|---|---|
| Generation completion (MCP `create_item`/`update_item`, console chat) | `generation-jobs.ts` `completeJob` | Yes. The worker verified the program; `generationValidation.kind = "model"` marks a model-only check | Append in its transaction, when `taskIdChanged` |
| Console direct save, conditional or not | `items.ts` `updateItem` (both transactions) | **No**: the code is saved whether or not it compiles | See D2 |
| Restore | `items.ts` `restoreItemVersion` | No. A version record exists even for a save that never compiled | Append in its transaction if the target is already in the log; otherwise treat it as a direct save (D2) |
| Create with a task ID | `items.ts` `createItem` | Not by `createItem`; MCP creates go through generation | As a direct save (D2) |
| Lazy repost (claim, share) | `items.ts` `commitRepostedTask` | Same program, new owner | Adds nothing: the program doesn't change |
| Copy, share, claim (new item) | `shareItem`, `claims.ts` | The source's program | The new item starts with an empty log; its first frame fetch accepts the current revision by the repair rule (D2) |

A write that leaves `taskId` unchanged adds nothing: a recompile, a metadata edit, a regeneration that produced the same program, a restore of the current version, or a repeated read. A return to an earlier task ID is a new entry.

## Acceptance log

A field on the item document, written only on items whose head language is `0189` (D1):
```
acceptance: { seq: n, recent: [{ seq, taskId, contentRevision, at }] }   // last 50 kept, oldest first
```
- **`seq`** only increases, by one for each appended entry. An entry's `seq` is the item's `seq` after that append.
- **`contentRevision`** is the item's `contentRevision` that the entry's write produced. It already increases on every content write (`nextContentRevision`), and it orders the log.
- **Ordering rule:** an entry is appended only if its `contentRevision` is greater than that of the last entry. A revision that was superseded before it was accepted is never accepted. Without this rule a slow verification could land after a newer save and put the log out of commit order.
- **What counts as accepted:** a compile that returns status 200 with an empty or absent `errors`. L0189's diagnostics (the dangling reference, the size cap) come back as `errors`. This matches what generation's verification refuses.

## Frame records

`users/{uid}/frames/{itemId}__{frameId}`. The frame ID is a UUID the plugin makes when it binds a frame; that is plan decision 3.
```
{ itemId, frameId,
  viewId: "default",
  overrides: { <viewId>: { level?, expand?, collapse?, show? } },
  pins: { <top-level module id>: [x, y] },
  baseline: null | { taskId },           // null = the default baseline
  settings: n,                           // only increases
  bindSeq: n,                            // the item's acceptance.seq when the frame was bound
  location?: { fileKey, nodeId },
  ack?: { viewId, taskId, displayVersion, at, error? },
  createdAt, updatedAt }
```
Rules, from the plan, made exact:
- **Default baseline:** none while `acceptance.seq <= bindSeq`, so a newly bound frame shows no change list. After that, it is the task ID of the entry just before the newest entry in `recent`. With A, B, C, A, B that is A, and with B, C, B it is C.
- **Named baseline:** it must be an entry in `recent`, so it is accepted, belongs to the same item, and has the same owner. If a stored named baseline has aged out of the 50, the fetch reports `baseline-unavailable`, the plugin keeps the last good display, and the form offers Reset.
- **Current item revision:** the item's `taskId`, but only when it is the newest accepted entry. If the current `taskId` isn't accepted (a direct save that failed to compile, or one not yet verified), the frame keeps displaying the newest accepted entry and reports `pending-acceptance`. A rejected revision is never displayed or used as a baseline (check 5).
- **Display version:** `settings + acceptance.seq`. `settings` goes up by one when the view, the overrides, the pins or the named baseline change, or on reflow. `seq` goes up on every acceptance. Both only increase, so the sum only increases, and an acceptance doesn't have to rewrite every frame. The sum changes on B → C → B (check 13) and on switching the view back to an earlier one (check 11).
- **Frame state**, checked in this order (the first match wins):
  1. **`pending-acceptance`**, when the item's current `taskId` isn't the newest accepted entry. This holds even if the stored ack still matches: after a rejected save, the displayed task, `seq` and `settings` can all stay the same, so the previous ack would otherwise read as current.
  2. **`render-error`**, when the stored ack has an `error`.
  3. **`current`**, when the stored ack's `viewId`, `taskId` and `displayVersion` all equal what `softwareFrame` would serve now.
  4. **`pending`**, otherwise.
- **Pins from the plugin:** an acknowledgment may carry pins, the user's deliberate moves.
  - They are applied **only if the ack's `displayVersion` equals the frame's current display version**. An older ack is recorded as sent, but its pins are dropped. Otherwise an ack that arrives after the user unpins a module or asks for a reflow would put back the positions just cleared.
  - Applying pins bumps `settings`, so the frame is pending until the next fetch, which lays out around the moved module. That redraw applies the same pins, so the plugin reports no new move and the frame settles after one round.

## GraphQL (console `pages/api/index.ts`)

Every operation uses `resolveAuth`, which covers API-key callers like the plugin, and works only on the caller's own items under `users/{uid}`, like `itemData`. An item whose head language isn't `0189` is refused with `not-software-view`.

- **`softwareFrame(itemId, frameId): SoftwareFrame`**
  - **Repairs first, then binds.** It applies the repair rule (D2) before anything else. Then, if the frame is new, a transaction reads the item's resulting `acceptance.seq` and creates the record with that as `bindSeq` and no baseline. Binding first would let the repair add an entry after the binding point: with A accepted and B saved but unverified, a new frame bound at A would show an A → B change list straight away. Repairing first keeps the rule that a new frame starts with no default baseline.
  - Builds the input: `view`, the effective overrides for that view, `pins`, and the baseline. The baseline's source graph is `nodes` plus the program's `edges` (not `view.edges`), read with `GET /data?id=<baseline>`; that compile has no input and is cached.
  - Calls `POST /compile {id: <displayed task id>, data: input}`.
  - Returns `{viewId, taskId, displayVersion, data, error?}`, where `data` is the display computed for exactly those values.
  - Each distinct input becomes one content-addressed data task (the api's normal `POST /compile`), so repeated fetches of an unchanged frame write nothing new.
- **`acknowledgeFrame(itemId, frameId, viewId, taskId, displayVersion, error, fileKey, nodeId, pins): FrameAck`**
  - Records what the plugin drew, or its error, exactly as sent.
  - Saves `location`. Applies the ack's pins (which bump `settings`) only if its `displayVersion` is still the frame's current one; an older ack's pins are dropped, in the same transaction that reads the current version.
  - Returns whether the frame is current.
  - An ack for a display version that is no longer served is stored as sent; the frame then reads as pending.
- **`softwareFrames(itemId): [SoftwareFrameRecord]`**, for the form (slice 5): every frame of the item, each with its current-or-pending state.
- **`setSoftwareFrame(itemId, frameId, {viewId?, overrides?, baseline?, unpin?, reflow?, reset?})`**, for the form.
  - Validates its input: a named baseline must be in `recent`, overrides must have the §10 shape, `unpin` takes a module ID, and `reflow` clears all pins.
  - Bumps `settings`.
  - `reset` clears the current view's overrides and keeps pins.

The resolvers are thin. The record logic (bind, default baseline, display version, current, repair) goes in a new `packages/core/src/software-frames.ts`, so it is tested at the record level without the console.

## Decisions for the owner

**D1. Which items get the log.** Recommended: **L0189 items only**, chosen by the item's head language through a core list (`ACCEPTANCE_LANGS = ["0189"]`). Every other item's writes stay byte-for-byte as they are, and the extra work stays within one hidden language. The alternative, every item, would add a field and a write path to all content writes for no current consumer.

**D2. Direct saves, which never compile.** The plan says "the direct `updateItem` path only after its compile succeeds", but `updateItem` doesn't compile, and an autosave shouldn't wait on one. Three options:
- (a) Compile inside `updateItem` before committing. This adds a round trip to every L0189 autosave, and to restore and create.
- (b) Accept lazily on the first successful frame fetch only. A revision nobody fetched is never accepted, so the default baseline can skip a real step.
- (c) **Approved: commit, then verify, plus a repair rule.**
  - After a direct save, restore or create on an L0189 item commits, the same request **awaits** `GET /data` on the new task ID before it responds. So the response waits for verification even though the content is already saved.
  - On success, a second transaction appends the entry under the ordering rule; it is fenced on `contentRevision`, so a newer save wins.
  - **A failed or errored verification is not fatal to the save.** The content stays saved, the response reports success for the save, and the revision is simply not accepted. A compile with `errors` is a rejection, and so is a verification that times out or fails, which the repair rule can retry.
  - If the step is interrupted (a crash, a dropped connection), `softwareFrame` repairs it: if the item's current `taskId` compiles and its `contentRevision` is newer than the last entry's, it is appended.
  - Editor autosaves that are superseded before they verify are never accepted, which is the intended meaning of "accepted".
  - The verification has a bounded timeout, the same 20 s the plugin's fetch uses, so a slow compile can't hold an autosave longer than that.

**D3. Free-plan items.** Recommended: **frames need a full account** (`requireFullAccount`) in R1. Free-plan items are read-only and expire, and the plugin signs in with an API key. A free-plan item gets no log entries either, since nothing will read them.

**D4. Frame cleanup.** Core has no item-delete path today, and version records are never removed. Recommended: frame records are kept the same way, with no cleanup in R1. A frame the user deletes in Figma leaves a record nobody fetches, which is harmless. A sweep can come later if records pile up.

## Tests (record level, `packages/core`, Firestore emulator)

1. **Check 5, a rejected revision is never accepted:** a direct save whose compile returns `errors` adds no entry. The frame keeps displaying the previous accepted revision and reports `pending-acceptance`. Restoring it still adds no entry.
2. **Check 12, A, B, C, A, B:** five accepted writes give `recent` = A, B, C, A, B, `seq` + 5, and the default baseline A.
3. **Check 13, B, C, B:** the display version increases at each step, even though the task ID repeats.
4. **Check 11, switching back to an earlier view:** switch the view to v2, then ack it, then switch back to v1; the frame is pending until an ack carries the new display version.
4a. **Pending acceptance wins:** after a rejected save, the previous ack still matches the view, task and display version, but the state is `pending-acceptance`, not `current`.
5. **New frame:** no baseline until the next acceptance, then the default baseline applies. That includes the case where A is accepted and B is saved but unverified: the first fetch repairs B, then binds at B's `seq`, so there is no change list.
6. **Ordering:** a verification that finishes after a newer save adds nothing.
7. **Repair:** with the post-commit step skipped, `softwareFrame` accepts the current revision exactly once, even when two fetches race.
8. **Named baseline:** outside `recent` it is refused at set time; aged out it is reported as `baseline-unavailable`.
9. **Pins:** an ack with pins bumps `settings`; acking the redraw with the same pins bumps nothing.
9a. **Stale ack after a reflow:** fetch at display version v, then reflow (now v + 1), then an ack for v arrives carrying pins. The ack is recorded, its pins are not applied, the pins stay cleared and `settings` doesn't change.
9b. **Save waits on verification without failing:** a direct save whose verification times out, or returns `errors`, still commits and responds as saved, and adds no entry.
10. **Idempotence:** a repeated `completeJob` for the same task ID, a recompile, or a metadata edit adds nothing.
11. **Other languages:** writes to non-L0189 items are unchanged.
12. **Auth:** another user's item, or a free-plan caller, is refused.

The GraphQL layer gets resolver tests with core mocked. One console-level test runs `softwareFrame` against a stubbed api, to check how the input is built: the baseline's source graph, not `view.edges`.

## Release

- **One console release.** Core is bundled into the console, and generation completion runs in the console worker. MCP and the app site are unchanged; MCP's `update_item` reaches `completeJob` through that worker.
- **Inert check before release:** writes to non-L0189 items are unchanged (test 11). The release diff gets the usual new-PR check against the plan.
- **I4 rule, decided at release** (owner, 2026-12-30): if I4's console promotion is imminent, it goes first. Otherwise this console release goes separately, and I4 is re-staged from the new production revision and its checks rerun.
- **Check on a tagged console revision with no traffic, before promotion:**
  - call `softwareFrame` on the demo item `38WfnOMAWiNGci33LQGS`;
  - **compare its `data` byte for byte with a direct `POST /compile` of the same task ID with the same effective input.** That input is `view: "default"`, empty overrides, no pins and no baseline. A frame display can't be compared with the no-input bytes, because any input adds `view.id`, `view.overrides` and `view.pins`;
  - separately, check that default settings keep the graph and geometry: `nodes`, `edges`, the visible set and the layout (boxes and routes) equal the no-input output's, and only the `view` fields an input adds differ;
  - check that a second fetch writes nothing new.
  - The demo item was edited before this slice, so its log starts empty. The first fetch accepts its current revision by the repair rule, and there is no baseline until the next acceptance.
- **Temporary limitation of the console-only release (owner, 2026-12-31).** MCP runs `update_item` restores in its own process, and it isn't released with this slice. Until it is, an L0189 restore through MCP records no acceptance. The next frame fetch repairs the current restored revision, but several MCP restores between fetches leave the intermediate ones absent from the acceptance log. Console restores, saves and every generation (which completes in the console worker) are covered. The limitation ends with the first MCP release that carries this slice.
- **Profile pins on main.** Main's `deploy.json` pins the console's profile to `352309a4` and MCP's to `2156583b`, older than the live `407d26fe` and `a19f2104`. Correct both before either service is next released from main, or L0189 is unhidden.
- **Rollback:** console rollback. Acceptance fields and frame records left behind are ignored by the earlier revision.

Implementation is one graffiticode-app PR (core plus GraphQL plus tests) after this note is approved. The release is approved separately.
