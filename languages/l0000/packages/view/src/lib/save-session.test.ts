// SPDX-License-Identifier: MIT
// Host protocol v3's save session (lib/save-session.ts): snapshots, their outcomes, and the
// rules that keep edits pending.
import { describe, test, expect, vi } from "vitest";
import { SaveSession, SNAPSHOT_LIMITS } from "./save-session";

const cell = (cellName: string, text: string) => ({ type: "set-cell", sheet: "s1", cell: cellName, text });
const key = (c: { cell: string }) => `s1!${c.cell}`;
const edit = (session: SaveSession, cellName: string, text: string) => {
  const c = cell(cellName, text);
  session.change(c, { key: key(c) });
};
const snapshotOf = (reply: any) => {
  expect(reply).toHaveProperty("snapshot");
  return reply.snapshot;
};

describe("SaveSession", () => {
  test("a snapshot is the pending changes, the program, its base and the Form's computed values", () => {
    const session = new SaveSession("prog", "h1.base");
    session.registerSnapshot(() => ({ derived: { sheets: { s1: { A1: { formattedValue: "10" } } } } }));
    edit(session, "A1", "10");
    const reply = session.request("r1");
    expect(reply).toEqual({
      type: "state-snapshot",
      v: 3,
      requestId: "r1",
      snapshot: { v: 1, id: "prog", base: "h1.base", changes: [cell("A1", "10")], derived: { sheets: { s1: { A1: { formattedValue: "10" } } } }, editSeq: 1 },
    });
  });

  test("a Form that never reported a change is clean, with its current handle", () => {
    const session = new SaveSession("prog", null);
    expect(session.request("r1")).toEqual({ type: "state-snapshot", v: 3, requestId: "r1", clean: true, handle: null });
    expect(session.busy).toBe(false);
  });

  test("a second save after a commit is clean, with the new handle", () => {
    const session = new SaveSession("prog");
    edit(session, "A1", "10");
    session.request("r1");
    session.committed("r1", "h1.one");
    expect(session.dirty).toBe(false);
    expect(session.request("r2")).toEqual({ type: "state-snapshot", v: 3, requestId: "r2", clean: true, handle: "h1.one" });
  });

  test("the Form is flushed before the save decides it's clean: a focused cell's text is saved", () => {
    const session = new SaveSession("prog");
    // The first edit is still in the focused editor; the flush reports it.
    session.registerSnapshot(() => {
      edit(session, "A1", "typed");
      return { derived: null };
    });
    expect(snapshotOf(session.request("r1")).changes).toEqual([cell("A1", "typed")]);
  });

  test("an uncertain outcome keeps the frozen request: its retry replays it, without flushing, and newer edits wait", () => {
    const session = new SaveSession("prog");
    let flushes = 0;
    session.registerSnapshot(() => {
      flushes++;
      return { derived: null };
    });
    edit(session, "A1", "1");
    const first = snapshotOf(session.request("r1"));
    session.failed("r1", "uncertain");
    edit(session, "B1", "2");
    edit(session, "A1", "3");
    // The retry is the same snapshot, and the Form isn't flushed again.
    expect(snapshotOf(session.request("r1"))).toEqual(first);
    expect(flushes).toBe(1);
    // Another save meanwhile is busy.
    expect(session.request("r2")).toEqual({ type: "state-snapshot", v: 3, requestId: "r2", busy: true });
    session.committed("r1", "h1.one");
    // The newer edits are still pending, and are the next save.
    expect(session.dirty).toBe(true);
    const next = snapshotOf(session.request("r3"));
    expect(next.base).toBe("h1.one");
    expect(next.changes).toEqual([cell("B1", "2"), cell("A1", "3")]);
  });

  test("a rejected outcome releases the request: the next save isn't busy, and once it commits nothing is pending", () => {
    const session = new SaveSession("prog", "h1.base");
    edit(session, "A1", "1");
    session.request("r1");
    expect(session.busy).toBe(true);
    session.failed("r1", "rejected");
    expect(session.busy).toBe(false);
    expect(session.dirty).toBe(true);
    const retry = snapshotOf(session.request("r2"));
    expect(retry).toMatchObject({ base: "h1.base", changes: [cell("A1", "1")] });
    session.committed("r2", "h1.two");
    expect(session.dirty).toBe(false);
    expect(session.handle).toBe("h1.two");
  });

  test("an outcome for another request is ignored", () => {
    const session = new SaveSession("prog");
    edit(session, "A1", "1");
    session.request("r1");
    session.committed("r0", "h1.other");
    session.failed("r0", "rejected");
    expect(session.busy).toBe(true);
    expect(session.handle).toBeNull();
    expect(session.dirty).toBe(true);
    // And a commit with no handle isn't one.
    session.committed("r1", "");
    expect(session.busy).toBe(true);
  });

  test("an oversized snapshot is rejected at once, its edits kept, and nothing is in flight", () => {
    const session = new SaveSession("prog");
    edit(session, "A1", "x".repeat(SNAPSHOT_LIMITS.text + 1));
    expect(session.request("r1")).toEqual({ type: "state-snapshot", v: 3, requestId: "r1", rejected: "snapshot-too-large" });
    expect(session.busy).toBe(false);
    expect(session.dirty).toBe(true);
    // The same holds for too many changes, and for computed values over their bound.
    const many = new SaveSession("prog");
    for (let i = 0; i <= SNAPSHOT_LIMITS.changes; i++) many.change(cell(`A${i + 1}`, "1"));
    expect(many.request("r1")).toMatchObject({ rejected: "snapshot-too-large" });
    const derived = new SaveSession("prog");
    derived.registerSnapshot(() => ({ derived: { sheets: { s1: { A1: { formattedValue: "y".repeat(SNAPSHOT_LIMITS.text + 1) } } } } }));
    edit(derived, "A1", "1");
    expect(derived.request("r1")).toMatchObject({ rejected: "snapshot-too-large" });
  });

  test("editing one cell many times is one pending change; a change without a key is kept as is", () => {
    const session = new SaveSession("prog");
    for (let i = 0; i < 10; i++) edit(session, "A1", String(i));
    session.change(cell("B1", "a"));
    session.change(cell("B1", "b"));
    const snapshot = snapshotOf(session.request("r1"));
    expect(snapshot.changes).toEqual([cell("A1", "9"), cell("B1", "a"), cell("B1", "b")]);
    expect(snapshot.editSeq).toBe(12);
  });

  test("a frozen snapshot is a copy: changes after it never alter it", () => {
    const session = new SaveSession("prog");
    const c = cell("A1", "1");
    session.change(c, { key: "s1!A1" });
    c.text = "mutated";
    const first = snapshotOf(session.request("r1"));
    edit(session, "A1", "2");
    expect(snapshotOf(session.request("r1"))).toEqual(first);
    expect(first.changes).toEqual([cell("A1", "1")]);
  });

  test("a Form whose flush throws is rejected, never clean, and logs nothing of what it held", () => {
    const session = new SaveSession("prog", "h1.base");
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    // Nothing pending yet: the focused edit was never flushed. Without the rejection this
    // would answer clean, as saved.
    session.registerSnapshot(() => {
      throw new Error("SECRET focused text");
    });
    expect(session.request("r1")).toEqual({ type: "state-snapshot", v: 3, requestId: "r1", rejected: "snapshot-failed" });
    expect(session.busy).toBe(false);
    expect(session.handle).toBe("h1.base");
    expect(log).toHaveBeenCalledWith("the Form's snapshot failed; nothing was saved");
    expect(JSON.stringify(log.mock.calls)).not.toContain("SECRET");
    log.mockRestore();
  });

  test("a Form that throws after its flush, before its values are ready, is rejected and keeps every edit", () => {
    const session = new SaveSession("prog");
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    edit(session, "B1", "2");
    let fail = true;
    session.registerSnapshot(() => {
      edit(session, "A1", "flushed");
      if (fail) throw new Error("SECRET");
      return { derived: { sheets: { s1: { A1: { formattedValue: "flushed" } } } } };
    });
    // Never a snapshot with null computed values in place of the Form's.
    expect(session.request("r1")).toMatchObject({ requestId: "r1", rejected: "snapshot-failed" });
    expect(session.busy).toBe(false);
    expect(session.dirty).toBe(true);
    // The next save, once the Form recovers, has both edits and its values.
    fail = false;
    const snapshot = snapshotOf(session.request("r2"));
    expect(snapshot.changes).toEqual([cell("B1", "2"), cell("A1", "flushed")]);
    expect(snapshot.derived).toEqual({ sheets: { s1: { A1: { formattedValue: "flushed" } } } });
    log.mockRestore();
  });

  test("a new request is answered only when allowed; a retry of the one in flight always is", () => {
    const session = new SaveSession("prog");
    let flushes = 0;
    session.registerSnapshot(() => {
      flushes++;
      return null;
    });
    edit(session, "A1", "1");
    expect(session.request("r1", { allowNew: false })).toBeUndefined();
    expect(flushes).toBe(0);
    expect(session.busy).toBe(false);
    const first = snapshotOf(session.request("r1"));
    expect(snapshotOf(session.request("r1", { allowNew: false }))).toEqual(first);
    expect(session.request("r2", { allowNew: false })).toBeUndefined();
  });

  test("a request id that isn't one gets no answer", () => {
    const session = new SaveSession("prog");
    expect(session.request("a b")).toBeUndefined();
    expect(session.request(undefined)).toBeUndefined();
  });
});
