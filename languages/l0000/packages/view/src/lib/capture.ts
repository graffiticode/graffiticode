// SPDX-License-Identifier: MIT
//
// The display-only capture context (C5, docs/c5-l0013-commands-plan.md).
//
// A camera that photographs a form (L0013's capture, `languages/l0013/crates/capture`) runs
// a script before any page script that sets
//
//   window.__graffiticodeCapture = { displayOnly: true }
//
// In that context the View loads the item's data once, through GET /data, renders it, and
// never recompiles: a Form's own `update`/`response` reports (L0179's spreadsheet sends one
// as soon as its cells are ready) still update the model it renders, but no POST /compile is
// sent. A capture under a render grant may only read (`GET /form` and `/data`); a recompile
// is refused there, and its error would be what the camera photographs.
//
// Absent, or anything but `displayOnly: true`, the View behaves exactly as before. The flag
// only ever removes requests, so a page that set it itself could do no more than stop its
// own recompiles.

/** The global a camera sets before any page script runs. */
export const CAPTURE_CONTEXT_GLOBAL = "__graffiticodeCapture";

/** Whether this page was opened by a camera in the display-only capture context. */
export const isDisplayOnlyCapture = (win: unknown = typeof window === "undefined" ? undefined : window): boolean => {
  const context = (win as Record<string, unknown> | undefined)?.[CAPTURE_CONTEXT_GLOBAL];
  return typeof context === "object" && context !== null && (context as { displayOnly?: unknown }).displayOnly === true;
};

/**
 * The readiness protocol (version 1), offered by a camera alongside `displayOnly`:
 *
 *   window.__graffiticodeCapture = { displayOnly: true, readiness: 1, signal(phase, reason?), status() }
 *
 * A camera cannot tell a placeholder ("Loading…") from content by its pixels, and photographed
 * one: it decided its crop on the placeholder, then re-captured that rectangle after the form
 * had painted. So the View says where it is:
 *
 * - `loading`, before it paints anything (this declares that it takes part),
 * - `ready`, once its Form has committed (the camera then waits for the pixels to hold still),
 * - `failed`, with a reason, when it cannot render (final: the camera stops).
 *
 * A camera without the protocol (no `readiness: 1`) gets no calls, and an older View makes
 * none, so the camera falls back to judging readiness from pixels alone.
 */
export type CapturePhase = "loading" | "ready" | "failed";

/** Tells the camera, if one is listening, which phase the View is in. Returns whether it was. */
export const signalCapture = (
  phase: CapturePhase,
  reason?: string,
  win: unknown = typeof window === "undefined" ? undefined : window,
): boolean => {
  const context = (win as Record<string, unknown> | undefined)?.[CAPTURE_CONTEXT_GLOBAL] as
    | { readiness?: unknown; signal?: unknown }
    | undefined;
  if (typeof context !== "object" || context === null || context.readiness !== 1) return false;
  if (typeof context.signal !== "function") return false;
  try {
    (context.signal as (phase: CapturePhase, reason?: string) => void)(phase, reason);
  } catch {
    // A camera's failure to record a signal is its own; the View renders regardless.
  }
  return true;
};
