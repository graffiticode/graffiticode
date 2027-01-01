// SPDX-License-Identifier: MIT
/**
 * The form side of the frame protocol (graffiticode docs/l0189-r1-slice5-design.md): the L0189
 * form asks its host, the console's item preview, for the item's frame records, a frame's display
 * and settings changes. The host answers through console GraphQL with the user's own sign-in; the
 * form has none.
 *
 * - Messages go only to `window.parent` at the host's exact origin (`?origin=`), and are accepted
 *   only from that window at that origin, in this protocol.
 * - Rule 1 (fencing): every host answer carries a `context`. The form keeps the newest context
 *   from `frames` and drops a `frame-display` or `frame-error` of another one, a display for a
 *   frame other than the selected one, and a display older than the one shown.
 * - Rule 2 (recovery): `frames-hello` is repeated, backing off from 500 ms to 3 s, until `frames`
 *   answers it, and stops then or on `dispose`.
 * - The form holds the display in its own state and never passes it to the View's `apply`, so it
 *   never reaches the host's compile path.
 */

export const FRAMES_PROTOCOL = "l0189-frames/1";
const HELLO_DELAYS = [500, 1000, 2000, 3000];

export interface FrameRow {
  frameId: string;
  viewId: string;
  displayVersion: number;
  state: "pending" | "current" | "pending-acceptance" | "render-error" | string;
  displayedTaskId: string | null;
  ack: { viewId: string; taskId: string; displayVersion: number; at: number; error?: string } | null;
  location: { fileKey?: string | null; nodeId?: string | null } | null;
  overrides: Record<string, unknown>;
  pins: Record<string, [number, number]>;
  baseline: { taskId: string } | null;
}

export interface FrameDisplay {
  frameId: string;
  viewId: string;
  taskId: string | null;
  displayVersion: number;
  state: string;
  data: any;
  error: string | null;
}

export interface FramesState {
  /** A host answered the hello. Until then the form is read-only. */
  answered: boolean;
  context: number;
  itemId: string | null;
  writable: boolean;
  frames: FrameRow[];
  acceptance: { seq: number; taskId: string; at: number }[];
  selected: string | null;
  display: FrameDisplay | null;
  /** The last refusal or failure the host reported, a stable code. */
  error: string | null;
}

export const initialFrames: FramesState = {
  answered: false, context: -1, itemId: null, writable: false, frames: [], acceptance: [], selected: null, display: null, error: null,
};

export interface FramesHostLink {
  /** Where messages arrive: the form's own window. */
  self: { addEventListener: (t: "message", f: (e: any) => void) => void; removeEventListener: (t: "message", f: (e: any) => void) => void };
  /** The host's window, `window.parent`. */
  parent: { postMessage: (m: unknown, origin: string) => void };
  /** The host's exact origin. */
  origin: string;
  taskId: string;
}

const isObject = (v: unknown): v is Record<string, any> => typeof v === "object" && v !== null && !Array.isArray(v);

/** The next state for one host message, or the same state when the message is dropped. */
export function reduceFrames(s: FramesState, m: Record<string, any>): FramesState {
  const context = typeof m.context === "number" ? m.context : NaN;
  if (m.type === "frames") {
    if (!(context >= s.context)) return s;
    const selected = typeof m.selected === "string" ? m.selected : null;
    const keep = context === s.context && s.display?.frameId === selected;
    return {
      answered: true,
      context,
      itemId: typeof m.itemId === "string" ? m.itemId : null,
      writable: m.writable === true,
      frames: Array.isArray(m.frames) ? m.frames : [],
      acceptance: Array.isArray(m.acceptance) ? m.acceptance : [],
      selected,
      display: keep ? s.display : null,
      error: typeof m.error === "string" ? m.error : context === s.context ? s.error : null,
    };
  }
  if (context !== s.context) return s;
  if (m.type === "frame-display") {
    if (m.frameId !== s.selected) return s;
    if (s.display && s.display.frameId === m.frameId && m.displayVersion < s.display.displayVersion) return s;
    const { frameId, viewId, taskId, displayVersion, state, data, error } = m;
    return { ...s, display: { frameId, viewId, taskId, displayVersion, state, data, error: error ?? null }, error: null };
  }
  if (m.type === "frame-error") return { ...s, error: typeof m.error === "string" ? m.error : "unavailable" };
  return s;
}

export function createFramesClient(link: FramesHostLink, onChange: (s: FramesState) => void) {
  let state = initialFrames;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let tries = 0;
  let disposed = false;
  const post = (type: string, body: Record<string, unknown> = {}) => link.parent.postMessage({ v: FRAMES_PROTOCOL, type, ...body }, link.origin);

  const hello = () => {
    timer = null;
    if (disposed || state.answered) return;
    post("frames-hello", { taskId: link.taskId });
    timer = setTimeout(hello, HELLO_DELAYS[Math.min(tries++, HELLO_DELAYS.length - 1)]);
  };
  const listener = (e: any) => {
    if (disposed || e?.source !== link.parent || e?.origin !== link.origin) return;
    const m = e.data;
    if (!isObject(m) || m.v !== FRAMES_PROTOCOL) return;
    const next = reduceFrames(state, m);
    if (next === state) return;
    state = next;
    if (state.answered && timer) { clearTimeout(timer); timer = null; }
    onChange(state);
  };
  link.self.addEventListener("message", listener);
  hello();

  return {
    get state() { return state; },
    select(frameId: string) { if (!disposed) post("frame-select", { frameId }); },
    settings(frameId: string, settings: Record<string, unknown>) { if (!disposed && state.writable) post("frame-settings", { frameId, settings }); },
    dispose() {
      disposed = true;
      if (timer) clearTimeout(timer);
      link.self.removeEventListener("message", listener);
    },
  };
}

export type FramesClient = ReturnType<typeof createFramesClient>;

/**
 * The host link from this page's location: the form is framed (`window.parent` is another
 * window) and names its host's exact origin and its task. Null for the standalone `/form` page
 * or an MCP host without an origin, where the panels are read-only.
 */
export function hostLinkFromLocation(win: Window, exactOrigin: (o: string | null) => string | undefined): FramesHostLink | null {
  if (!win || win.parent === win) return null;
  const q = new URLSearchParams(win.location.search);
  const origin = exactOrigin(q.get("origin"));
  const taskId = q.get("id");
  if (!origin || !taskId) return null;
  return { self: win, parent: win.parent, origin, taskId };
}
