// SPDX-License-Identifier: MIT
// A frame's save session: host protocol v3 (docs/form-state-and-instances.md §3.4 and §4.1;
// form-state plan, "Save protocol"). The View records the Form's changes and, when its host
// asks, answers a snapshot of them. The host saves it on its own server as its user; the View
// never saves and never calls the API's POST /state.
//
//   host → View   { type: "host-capabilities", v: 3, save }       whether this host saves this frame
//   View → host   { type: "save-intent", v: 3 }                   Cmd-S / Ctrl-S in the frame, once save is on
//   host → View   { type: "save-request", v: 3, requestId }       a new id per user save; the same id only to retry
//   View → host   { type: "state-snapshot", v: 3, requestId, snapshot }               the frozen snapshot
//                 { type: "state-snapshot", v: 3, requestId, clean: true, handle }    nothing to save; the current base
//                 { type: "state-snapshot", v: 3, requestId, rejected: "snapshot-too-large" | "snapshot-failed" }
//                 { type: "state-snapshot", v: 3, requestId, busy: true }             another save is in flight
//   host → View   { type: "save-committed", v: 3, requestId, handle }
//                 { type: "save-failed", v: 3, requestId, outcome: "uncertain" | "rejected", reason, head? }
//
// The snapshot (format v1) is { v: 1, id, base, changes, derived, editSeq }:
// - `id` is the program the frame loaded, and `base` the handle it loaded or last committed
//   (null for the program's own state).
// - `changes` holds the pending changes up to `editSeq`, the count of the last one; there is
//   always at least one.
// - `derived` is what the Form computed for display (its `registerSnapshot` function).
// It is bounded (SNAPSHOT_LIMITS, which the API enforces too): over a bound, the View answers
// `rejected` at once, and keeps every edit. A Form whose snapshot function throws, in its flush
// or in computing its values, is never reported clean or saved with what it had: the View
// answers `rejected: "snapshot-failed"`, and keeps every edit, any the flush reported included.
// A new request is answered only while the host saves this frame (`allowNew`); the View
// decides that from `host-capabilities`.
//
// A new requestId first flushes the Form (its snapshot function), so text still in a focused
// editor becomes a pending change. Only then is the save clean, oversized or a snapshot. A
// snapshot is frozen under its requestId: a retry of that id (an uncertain outcome) replays it
// exactly, without flushing again, so edits made since stay pending for the next save.
//
// Outcomes, for the frozen requestId only (any other is ignored):
// - committed: the base becomes the new handle, the changes up to the snapshot's `editSeq` are
//   dropped, and the request is released. Later edits stay pending.
// - uncertain: the request stays frozen, for the host to retry with the same id.
// - rejected: the request is released, and every edit stays pending.
// `busy` is answered only while a request is in flight: from its snapshot to its commit or its
// rejection.

export const SAVE_PROTOCOL = 3;
export const SNAPSHOT_FORMAT = 1;
/** The snapshot's bounds (plan Phase 4), the same as the API's (instance-state.js SNAPSHOT_LIMITS). */
export const SNAPSHOT_LIMITS = Object.freeze({ bytes: 256 * 1024, changes: 5000, text: 8 * 1024 });

/** A change a Form reports: its language's (L0179's `set-cell`), opaque to the View. */
export type StateChange = { type: string; [field: string]: unknown };

/** What a Form's snapshot function answers: its computed values, or null for none. */
export type SnapshotDerived = { derived: unknown } | null | undefined;
/** Flushes the Form's active editor (reporting what it holds as changes) and answers its computed values. */
export type SnapshotFn = () => SnapshotDerived;

export interface Snapshot {
  v: typeof SNAPSHOT_FORMAT;
  id: string;
  base: string | null;
  changes: StateChange[];
  derived: unknown;
  editSeq: number;
}

export type SaveReply =
  | { type: "state-snapshot"; v: 3; requestId: string; snapshot: Snapshot }
  | { type: "state-snapshot"; v: 3; requestId: string; clean: true; handle: string | null }
  | { type: "state-snapshot"; v: 3; requestId: string; rejected: "snapshot-too-large" | "snapshot-failed" }
  | { type: "state-snapshot"; v: 3; requestId: string; busy: true };

interface Pending {
  seq: number;
  key?: string;
  change: StateChange;
}

const isRequestId = (value: unknown): value is string =>
  typeof value === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(value);
const utf8 = (text: string) => new TextEncoder().encode(text).length;
const isObject = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === "object" && !Array.isArray(value);

/** Whether a snapshot is within SNAPSHOT_LIMITS, as the API checks it. */
export function withinLimits(snapshot: Snapshot): boolean {
  if (snapshot.changes.length > SNAPSHOT_LIMITS.changes) return false;
  if (utf8(JSON.stringify(snapshot)) > SNAPSHOT_LIMITS.bytes) return false;
  if (snapshot.changes.some((c) => typeof c.text === "string" && utf8(c.text) > SNAPSHOT_LIMITS.text)) return false;
  const derived = snapshot.derived;
  if (isObject(derived) && isObject(derived.sheets)) {
    for (const sheet of Object.values(derived.sheets)) {
      for (const cell of Object.values(isObject(sheet) ? sheet : {})) {
        if (isObject(cell) && typeof cell.formattedValue === "string" && utf8(cell.formattedValue) > SNAPSHOT_LIMITS.text) {
          return false;
        }
      }
    }
  }
  return true;
}

export class SaveSession {
  private pending: Pending[] = [];
  private seq = 0;
  private inFlight: { requestId: string; snapshot: Snapshot } | null = null;
  private snapshotFn: SnapshotFn | null = null;
  private listeners = new Set<() => void>();

  constructor(
    /** The program the frame loaded. */
    readonly id: string,
    /** The handle it loaded, or null for the program's own state. */
    private base: string | null = null,
  ) {}

  /** The handle the next save folds onto. */
  get handle(): string | null {
    return this.base;
  }

  /** Whether any change hasn't been committed. */
  get dirty(): boolean {
    return this.pending.length > 0;
  }

  /** Whether a save is in flight. */
  get busy(): boolean {
    return this.inFlight !== null;
  }

  /** Told when `dirty` or `busy` may have changed. */
  subscribe(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private changed() {
    for (const fn of this.listeners) fn();
  }

  /**
   * A change the Form made. With a `key` (L0179: the sheet and cell), a later change with the
   * same key replaces the earlier pending one, so editing one cell many times stays one change.
   * A change already in a frozen snapshot is unaffected: the snapshot is a copy.
   */
  change(change: StateChange, { key }: { key?: string } = {}): void {
    if (!isObject(change) || typeof change.type !== "string") return;
    if (key !== undefined) this.pending = this.pending.filter((p) => p.key !== key);
    this.pending.push({ seq: ++this.seq, ...(key !== undefined ? { key } : {}), change: { ...change } });
    this.changed();
  }

  /** The Form's snapshot function, replacing any earlier one. Returns its unregistration. */
  registerSnapshot(fn: SnapshotFn): () => void {
    this.snapshotFn = fn;
    return () => {
      if (this.snapshotFn === fn) this.snapshotFn = null;
    };
  }

  /**
   * The reply to a `save-request`, or undefined for none. `allowNew` false (the host hasn't
   * said it saves this frame, or has said it doesn't) answers only a retry of the request in
   * flight.
   */
  request(requestId: unknown, { allowNew = true }: { allowNew?: boolean } = {}): SaveReply | undefined {
    if (!isRequestId(requestId)) return undefined;
    const reply = <T extends object>(fields: T) => ({ type: "state-snapshot" as const, v: 3 as const, requestId, ...fields });
    if (this.inFlight?.requestId === requestId) return reply({ snapshot: this.inFlight.snapshot });
    if (!allowNew) return undefined;
    if (this.inFlight) return reply({ busy: true as const });
    // A new save: flush the Form first, so a focused editor's text is a pending change.
    let derived: unknown;
    try {
      const answered = this.snapshotFn?.();
      derived = answered && "derived" in answered ? answered.derived ?? null : null;
    } catch {
      // Never the exception: it may carry what the Form holds.
      console.error("the Form's snapshot failed; nothing was saved");
      return reply({ rejected: "snapshot-failed" as const });
    }
    if (this.pending.length === 0) return reply({ clean: true as const, handle: this.base });
    const snapshot: Snapshot = {
      v: SNAPSHOT_FORMAT,
      id: this.id,
      base: this.base,
      changes: this.pending.map((p) => p.change),
      derived,
      editSeq: this.pending[this.pending.length - 1].seq,
    };
    if (!withinLimits(snapshot)) return reply({ rejected: "snapshot-too-large" as const });
    this.inFlight = { requestId, snapshot: JSON.parse(JSON.stringify(snapshot)) };
    this.changed();
    return reply({ snapshot: this.inFlight.snapshot });
  }

  /** `save-committed`: the frozen request landed as `handle`. */
  committed(requestId: unknown, handle: unknown): void {
    if (!this.inFlight || this.inFlight.requestId !== requestId || typeof handle !== "string" || !handle) return;
    const { editSeq } = this.inFlight.snapshot;
    this.base = handle;
    this.pending = this.pending.filter((p) => p.seq > editSeq);
    this.inFlight = null;
    this.changed();
  }

  /** `save-failed`: uncertain keeps the frozen request for a retry; rejected releases it. */
  failed(requestId: unknown, outcome: unknown): void {
    if (!this.inFlight || this.inFlight.requestId !== requestId) return;
    if (outcome === "rejected") {
      this.inFlight = null;
      this.changed();
    }
  }
}
