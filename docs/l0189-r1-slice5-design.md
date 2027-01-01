# L0189 R1 slice 5: form panels (design note)

Slice 5 of R1 (`docs/l0189-implementation-plan.md`, "Form"). The L0189 form gets the brief's panels: Snapshot, Synchronization, View, Layout and motion, Recent changes, Reset, and Open in Figma. It reads and changes the frame records that slice 3 added (`docs/l0189-r1-slice3-design.md`) through its host. Brief checks 8, 9 and 10.

Builds on: the frame records and their GraphQL (console `console-rmyc3ea5g-a7bdc1`, live), and the plugin's binding and acknowledgments (figma-plugin#6, draft).

## What the form can reach today

- **The form knows only a task ID.** `/form` is served by the language, which loads the item's data through the shared View (`@graffiticode/l0000-view`). The View's data is the no-input display, R0's output: it has no baseline and no `changes`, and it isn't any frame's display.
- **Only the host can sign in.** Frame records are per user and reached through console GraphQL with the user's auth. The form is a cross-origin iframe with a preview grant for compiles, and it has no console auth.
- **The console's preview already has a verified channel.** The item preview (`gallery.tsx` → `FormView` → `VerifiedFormFrame` → `FormIFrame`) knows the selected item and the form's verified origin (`preview-snapshot.ts` `isInspectableMessage`). The form already knows its host's exact origin (`?origin=`, `exactOrigin`).
- **The iframe host treats some messages as form data.** `FormIFrame` feeds `data-updated`, and any message keyed by the task ID, into `setData`, which the console compiles with. The frame protocol must use neither.
- **One view.** A program has one view, `"default"` (contract §10). The View panel edits its overrides: `level`, `show` (`CALLS` or nothing) and `expand`/`collapse`.
- **Nothing exposes the acceptance log.** `softwareFrames(itemId)` returns frame records but not `acceptance.recent`, which the baseline picker needs (check 10: "select a pre-refactor baseline by task ID").

## Design

### The frame protocol (form ↔ console host)

The messages are versioned (`v: "l0189-frames/1"`) and posted only to an exact origin:
- The form accepts messages only from `window.parent` at its `?origin=`.
- The host accepts messages only from its iframe's `contentWindow` at the form's verified origin, the same check the State inspector uses.

Any other message is ignored. No message is `data-updated` or keyed by the task ID, so `FormIFrame`'s data path never sees these messages.

| Direction | Type | Carries |
|---|---|---|
| form → host | `frames-hello` | the form's task ID. Repeated until the host answers (rule 2); the host answers only if it is signed in and hosts this task's item. |
| host → form | `frames` | `context` (rule 1), `itemId`, `writable`, `frames` (each record's `frameId`, `viewId`, `displayVersion`, `state`, `displayedTaskId`, `ack`, `location`, `overrides`, `pins`, `baseline`), `acceptance` (the log's `recent`: `seq`, `taskId`, `at`), `selected`. Sent after hello, after every change, and on each poll. |
| form → host | `frame-select` | `frameId`. The host answers with `frame-display`. |
| host → form | `frame-display` | `context`, `frameId`, `viewId`, `taskId`, `displayVersion`, `state`, and `data` or `error`, exactly as `softwareFrame` returns them. |
| form → host | `frame-settings` | `frameId`, `settings` in `setSoftwareFrame`'s shape (`overrides`, `baseline`, `unpin`, `reflow`, `reset`). The host calls `setSoftwareFrame`, then sends `frames` and `frame-display`, or `frame-error` with the refusal. |

- **Polling.** While the preview is mounted and visible, the host polls `softwareFrames` every 3 s (the plugin's interval), so the Synchronization panel moves from Pending refresh to current once the plugin acknowledges (check 8). It fetches `softwareFrame` again when the selected frame's `displayVersion` or `displayedTaskId` changes, and also when the last display fetch failed (rule 2).
- **No frame yet.** If the item has no frame, the form shows the View's own data and says how to bind one: watch the item in the Figma plugin.
- **The form never binds.** `frame-select` and `frame-settings` take only a `frameId` from the latest `frames`, and the host enforces that (rule 3), so a form can't create records. (`softwareFrame` binds when it is new; the host checks the ID against `softwareFrames` before calling it.)
- **The host holds no state of its own.** Every answer comes from the records.
### Implementation rules (owner, 2027-01-01)

1. **Fence asynchronous responses.**
   - Each host context has an ID. A new context starts on an item change, an iframe reload (a new `frames-hello` from a new window load) and a frame selection. Every `frames` and `frame-display` carries its `context`, and the host drops any GraphQL response that arrives after its context ended. The form drops any message whose `context` isn't its latest.
   - Within one selected frame, a `frame-display` never replaces a newer one: the host and the form both keep the highest `displayVersion` shown for that frame and drop a response with a lower one. (Equal versions replace, so a retried fetch still lands.)
   - Tests deliver delayed responses out of order: an old item's `softwareFrames` after the item changed, the previous frame's display after a new selection, and version N's display after N+1's.
2. **Make the handshake and display fetch recoverable.**
   - The form repeats `frames-hello` (every 500 ms, backing off to 3 s) until it receives `frames`, then stops. It also stops on unmount. A hello that arrives before the host is ready is answered by the next one.
   - The host retries a failed `softwareFrame` fetch on the next poll even when the frame's `displayedTaskId` and `displayVersion` haven't changed. Only a successful display clears the retry.
   - Tests: a hello lost before the host mounts, then answered; a transient display failure that recovers with no change in version.
3. **Enforce editability in the host handler.**
   - Before processing `frame-settings`, the host checks the message's origin and source window, that the `frameId` is in the latest `softwareFrames` for the current item, and that the context is `writable`. A failed check calls nothing and answers `frame-error`.
   - `frame-select` gets the same origin, window and listed-frame checks.
   - The form's disabled controls are only feedback; the host is what enforces the permission.
   - Tests: `frame-settings` with `writable: false`, with an unlisted frame, and from another window or origin each call no GraphQL.

- **Concurrent writers.** Two tabs that edit the same frame race, and the last write wins. `setSoftwareFrame` already serializes each write, and `settings` only increases.

### The preview's data

- **With a frame selected,** the form paints that frame's display (the host's `frame-display`). The display includes the frame's overrides, pins, baseline and `changes`.
- **Form state.** The frame display is kept in the Form's own state and never passed to the View's `apply`. So the View never posts it as `data-updated`, and the console never compiles with it.
- **Without a frame, or outside the console,** the form paints the View's data as in R0.

### Panels

- **Snapshot:** repository, revision, read time and scope (from the display), plus the displayed task ID.
- **Synchronization:** the requested view, the item revision shown (`displayedTaskId`) and the display version, against the last acknowledgment (`ack.viewId`, `ack.taskId`, `ack.displayVersion`).
  - Each frame state maps to one line:

    | State | The panel says |
    |---|---|
    | `pending` | **Pending refresh** |
    | `current` | **Current** |
    | `pending-acceptance` | **Waiting for the latest revision to compile** |
    | `render-error` | **Render error**, with `ack.error` |

  - It also shows the time of the last acknowledgment, as the last refresh.
  - With several frames, a picker names each frame by its ID and its location node.
- **View:**
  - Controls: the level (`MODULE`/`FUNCTION`), relationships (calls shown or hidden), and each module's expand or collapse.
  - A change sends `frame-settings` with the view's whole `overrides` object.
  - The panel reports what the display says is in effect (`view.level`, `view.show`, `view.expand`, `view.overrides`), not what was sent.
- **Layout and motion:** R1 has reduced motion only.
  - The panel says so and explains the static highlights.
  - The preview marks each change at its `at` (contract §11): added, moved (with the old owner named), renamed, relocated and removed. So a reviewer can identify the moved function, its previous owner, its new owner and its caller without animation.
  - It also shows the frame's pins, each with Unpin, and a Reflow action that clears them all.
- **Recent changes:** the display's `changes` list, grouped by entity, and a baseline picker.
  - Default baseline: "the revision before the latest".
  - Named baselines: any entry of `acceptance.recent`, by time and task ID.
  - `baseline-unavailable` shows with a button to go back to the default.
- **Reset to program defaults:** sends `reset`, which clears the current view's overrides. Pins and the canvas's notes are kept (check 9).
- **Open in Figma:** shown once the plugin has reported a location. `https://www.figma.com/design/<fileKey>?node-id=<nodeId with : as ->`; with only a node ID, the panel shows the ID instead.

**Read-only** means the controls are disabled and the panels show what the records say. That happens:
- when the host sends `writable: false` (signed out, a free-plan account, or not the owner);
- when no host answers `frames-hello` (MCP hosts, the standalone `/form` page). Then the panels show the snapshot and the default view only, with a line pointing to the console.

### App changes (graffiticode-app)

- **`softwareAcceptance(itemId): [AcceptedRevision!]!`**, a new query with `{seq, taskId, at}`. It uses the same owner and `not-software-view` checks as the other frame operations. It reads only; no repair.
- **The console host**, a small `useSoftwareFrames` hook mounted by the preview when the selected item's language is `0189`.
  - It speaks the protocol above through `FormIFrame`'s verified origin.
  - It calls `softwareFrames`, `softwareAcceptance`, `softwareFrame` (for listed frame IDs only) and `setSoftwareFrame`.
  - `writable` requires a signed-in full account (`requireFullAccount("frames")` already refuses the rest).
- **No MCP change.** The MCP widget mounts the Form without a host, so it is read-only.

### Language changes (graffiticode `languages/l0189`)

- **`packages/view` gets the panels and the form side of the protocol.** It depends on nothing new from `@graffiticode/l0000-view`, so nothing is published.
- **The compiler and contract are unchanged.** `changes`, `view.overrides` and `view.pins` already exist (slice 1).

## Decisions (approved by the owner 2027-01-01, as recommended)

**D1. Who fetches the frame display.** Recommended: **the console host, over the protocol.** The form has no console auth, and the host already has a verified channel. The alternative, a form-side relay to console GraphQL, would give the form's origin the user's frame access.

**D2. How the form gets the acceptance log.** Recommended: **a new read-only `softwareAcceptance` query.** `softwareFrames` could return it too, but that mixes item data into frame records.

**D3. Where the frame panels are writable.** Recommended: **only in the console's item preview, for the owner's full account.** Everywhere else is read-only. The standalone `/form` page has no item, so it stays read-only.

**D4. Static highlights in the Figma canvas.** Recommended: **the form preview only, in slice 5.** The plugin draws the display without highlighting; adding highlights there is a small follow-up to figma-plugin#6. The display already carries `changes`, so it needs no app or language change. **Check 6 on the Figma canvas stays pending** until that plugin follow-up; slice 5 satisfies it in the form preview only.

## Tests

- **`packages/view` (vitest):**
  - hello retry until answered and stop on unmount; stale-context and lower-version messages dropped;
  - each panel from a fixture display with `changes`, pins and a baseline;
  - the protocol's origin and source checks (a message from another origin or window is ignored);
  - `frame-settings` for every control;
  - read-only with `writable: false` and with no host;
  - reset keeping pins (check 9);
  - the state lines, including Pending refresh until the ack matches (check 8);
  - a named baseline's change list staying the same on a refresh of the same display (check 10).
- **Console:**
  - the hook against a fake iframe (messages from another window or origin are ignored; `frame-select` or `frame-settings` with an unlisted ID, and `frame-settings` when not writable, call nothing);
  - out-of-order responses and the retry cases from rules 1 and 2;
  - `softwareAcceptance` at the record level in the baseline suite (Firestore emulator).
- **Release check:** on a tagged console revision with the released l0189 form, a frame's panels show the plugin's acknowledgment and a reset keeps pins.

## Release

- **Two releases, either first,** each separately approved: `l0189` (the form) and the console (the host and the query). The form is read-only until both are out. An l0189 form without the host shows what R0 did plus the read-only panels.
- **The console release** comes from main only after app#218 (profile pins, merged `d31751ff`). Its order with I4 is decided when the code and the release diff are ready.
- **No api, MCP or plugin release.**
