// SPDX-License-Identifier: MIT
/**
 * Saving from the grid (docs/form-state-and-instances.md §3.3, §4.1): which edits become
 * `set-cell` changes, the flush a save runs first, and the Form's bridge to the shared View's
 * SaveSession. At the level of ProseMirror state, so no DOM is needed.
 */
import { describe, expect, test, vi } from "vitest";
import { EditorState, TextSelection } from "prosemirror-state";
import { SaveSession } from "@graffiticode/l0000-view";

import { schema, makeEditorState, getCellNodeByName, buildCellPlugin } from "./TableEditor";
import { createSaveBridge } from "./save";
import { sheetValues, formatCellValue, fixText } from "../../sheet/index.js";

/** A grid over `cells`, reporting committed texts to `reportCell`. */
const gridOf = (cells: any, reportCell: (cell: string, text: string) => void) => {
  const formState = { data: { interaction: { type: "table", cells } }, apply: () => {}, reportCell };
  const plugin: any = buildCellPlugin(formState);
  const state = EditorState.fromJSON({ schema, plugins: [plugin] }, makeEditorState({ type: "table", cells }));
  return { plugin, state };
};

/** Put the caret in the named cell. */
const at = (state: any, name: string) => {
  const { pos } = getCellNodeByName({ state, name });
  return state.apply(state.tr.setSelection(TextSelection.near(state.doc.resolve(pos + 1))));
};

/**
 * Replace the named cell's text, as typing would, with the caret left in it. `system` marks it as
 * the engine's own write, which the plugin never reports.
 */
const type = (state: any, name: string, text: string, system = false) => {
  const { pos, node } = getCellNodeByName({ state, name });
  const tr = state.tr;
  if (system) tr.setMeta("systemFormatting", true);
  const paragraph = text ? schema.node("paragraph", null, schema.text(text)) : schema.node("paragraph");
  tr.replaceWith(pos + 1, pos + node.nodeSize - 1, paragraph);
  tr.setSelection(TextSelection.near(tr.doc.resolve(pos + 2)));
  return state.apply(tr);
};

describe("which edits are changes", () => {
  test("leaving an edited cell reports its text once; visiting it again without typing doesn't", () => {
    const reported: [string, string][] = [];
    let { state } = gridOf({ A1: { text: "2" }, B1: { text: "x" } }, (c, t) => reported.push([c, t]));
    state = at(state, "A1");
    state = type(state, "A1", "7");
    state = at(state, "B1");
    expect(reported).toEqual([["A1", "7"]]);
    state = at(state, "A1");
    at(state, "B1");
    expect(reported).toEqual([["A1", "7"]]);
  });

  test("a dependent recalculates but is never a change", () => {
    const reported: [string, string][] = [];
    const grid = gridOf({ A1: { text: "2" }, B1: { text: "=A1*10" } }, (c, t) => reported.push([c, t]));
    const { plugin } = grid;
    let { state } = grid;
    state = at(state, "A1");
    state = type(state, "A1", "5");
    state = at(state, "B1");
    expect(reported).toEqual([["A1", "5"]]);
    expect(plugin.getState(state).cells.B1.val).toBe("50");
  });

  test("clearing a cell reports an empty text", () => {
    const reported: [string, string][] = [];
    let { state } = gridOf({ A1: { text: "2" }, B1: { text: "x" } }, (c, t) => reported.push([c, t]));
    state = at(state, "A1");
    state = type(state, "A1", "");
    at(state, "B1");
    expect(reported).toEqual([["A1", ""]]);
  });

  test("typing reports the cell as it changes, before focus leaves it", () => {
    const reported: [string, string][] = [];
    let { state } = gridOf({ A1: { text: "2" }, B1: { text: "x" } }, (c, t) => reported.push([c, t]));
    state = at(state, "A1");
    state = type(state, "A1", "3");
    expect(reported).toEqual([["A1", "3"]]);
    state = type(state, "A1", "31");
    expect(reported).toEqual([["A1", "3"], ["A1", "31"]]);
    at(state, "B1");
    expect(reported).toEqual([["A1", "3"], ["A1", "31"]]);
  });

  test("typing a cell back to its own text reports it again, so the pending change is a no-op", () => {
    const reported: [string, string][] = [];
    let { state } = gridOf({ A1: { text: "2" }, B1: { text: "x" } }, (c, t) => reported.push([c, t]));
    state = at(state, "A1");
    state = type(state, "A1", "3");
    state = type(state, "A1", "2");
    at(state, "B1");
    expect(reported).toEqual([["A1", "3"], ["A1", "2"]]);
  });

  test("the engine's own writes into a cell are never reported", () => {
    const reported: [string, string][] = [];
    let { state } = gridOf({ A1: { text: "2" }, B1: { text: "x" } }, (c, t) => reported.push([c, t]));
    state = at(state, "A1");
    type(state, "A1", "2.00", true);
    expect(reported).toEqual([]);
  });
});

describe("a save's flush", () => {
  test("reports the focused cell's text while the caret is still in it, and only once", () => {
    // The safeguard behind per-keystroke reporting: text in the cell that no report has carried
    // (here, written without one) is a change once a save flushes.
    const reported: [string, string][] = [];
    const grid = gridOf({ A1: { text: "2" }, B1: { text: "x" } }, (c, t) => reported.push([c, t]));
    const { plugin } = grid;
    let { state } = grid;
    state = at(state, "A1");
    state = type(state, "A1", "9", true);
    expect(reported).toEqual([]);
    plugin.flush(state);
    expect(reported).toEqual([["A1", "9"]]);
    plugin.flush(state);
    at(state, "B1");
    expect(reported).toEqual([["A1", "9"]]);
  });

  test("with nothing focused, or the focused cell unchanged, reports nothing", () => {
    const reported: [string, string][] = [];
    const grid = gridOf({ A1: { text: "2" } }, (c, t) => reported.push([c, t]));
    const { plugin } = grid;
    let { state } = grid;
    plugin.flush(state);
    state = at(state, "A1");
    plugin.flush(state);
    expect(reported).toEqual([]);
  });
});

describe("derived matches the grid", () => {
  // What the mounted grid shows for each filled cell, read from its engine.
  const gridValues = (cells: any) => {
    const { plugin, state } = gridOf(cells, () => {});
    const { cells: evaluated, cache } = plugin.getState(state);
    const out: Record<string, { formattedValue: string }> = {};
    for (const name of Object.keys(evaluated)) {
      if (evaluated[name].covered || !evaluated[name].text) continue;
      out[name] = { formattedValue: fixText(formatCellValue({ env: { cells: evaluated }, name, cache })) };
    }
    return out;
  };

  test.each([
    ["an empty address a formula reads", { A1: { text: "5" }, C1: { text: "=A1*B1" } }],
    ["a range over gaps", { A1: { text: "1" }, A3: { text: "4" }, B4: { text: "=SUM(A1:A3)" }, C2: { text: "=A2&\"x\"" } }],
    ["a merge", { A1: { text: "5", colspan: 2 }, C1: { text: "=A1*B1" }, A2: { text: "=C1+B2" } }],
    ["formats and a link", { A1: { text: "1234.5", format: "$#,##0.00" }, B1: { text: "=A1*2" }, C1: { link: "https://example.com" } }],
  ])("the headless values equal the grid's: %s", (_, cells) => {
    expect(sheetValues({ cells })).toEqual(gridValues(cells));
  });

  test("an unopened sheet's formula over an empty cell saves the grid's value", () => {
    const bridge = createSaveBridge();
    bridge.load([
      { id: "s1", cells: { A1: { text: "1" } } },
      { id: "s2", cells: { A1: { text: "5" }, C1: { text: "=A1*B1" } } },
    ], () => {});
    expect(bridge.snapshot().derived.sheets.s2.C1).toEqual({ formattedValue: "5" });
  });
});

describe("the Form's bridge", () => {
  const sheets = [
    { id: "s1", cells: { A1: { text: "2" }, B1: { text: "=A1*10" } } },
    { id: "s2", cells: { A1: { text: "3" } } },
    // Never visited: no grid has run its formula.
    { id: "s3", cells: { A1: { text: "4" }, A2: { text: "=A1*A1" } } },
  ];

  test("a cell is a set-cell change for its own sheet, keyed by sheet and cell", () => {
    const change = vi.fn();
    const bridge = createSaveBridge();
    bridge.load(sheets, change);
    bridge.reportCell("s2", "A1", "8");
    expect(change).toHaveBeenCalledWith(
      { type: "set-cell", sheet: "s2", cell: "A1", text: "8" },
      { key: "s2!A1" },
    );
  });

  test("a snapshot flushes every grid, then has every sheet's values, the unvisited one's too", () => {
    const bridge = createSaveBridge();
    bridge.load(sheets, () => {});
    const flushed: string[] = [];
    bridge.registerFlush("s1", () => { flushed.push("s1"); bridge.reportCell("s1", "A1", "6"); });
    const off = bridge.registerFlush("s2", () => flushed.push("s2"));
    const { derived } = bridge.snapshot();
    expect(flushed).toEqual(["s1", "s2"]);
    expect(derived.sheets.s1).toEqual({ A1: { formattedValue: "6" }, B1: { formattedValue: "60" } });
    expect(derived.sheets.s2).toEqual({ A1: { formattedValue: "3" } });
    expect(derived.sheets.s3.A2).toEqual({ formattedValue: "16" });
    off();
    bridge.snapshot();
    expect(flushed).toEqual(["s1", "s2", "s1"]);
  });

  test("a new load starts the texts again; the same load keeps them", () => {
    const bridge = createSaveBridge();
    bridge.load(sheets, () => {});
    bridge.reportCell("s1", "A1", "6");
    bridge.load(sheets, () => {});
    expect(bridge.snapshot().derived.sheets.s1.A1).toEqual({ formattedValue: "6" });
    bridge.load([...sheets], () => {});
    expect(bridge.snapshot().derived.sheets.s1.A1).toEqual({ formattedValue: "2" });
  });
});

describe("end to end with the shared View's SaveSession", () => {
  const cells = { A1: { text: "2" }, B1: { text: "=A1*10" } };
  const setup = () => {
    const session = new SaveSession("program-1", null);
    const bridge = createSaveBridge();
    bridge.load([{ id: "s1", cells }], session.change.bind(session));
    session.registerSnapshot(() => bridge.snapshot());
    const grid = gridOf(cells, (c, t) => bridge.reportCell("s1", c, t));
    let state = grid.state;
    bridge.registerFlush("s1", () => grid.plugin.flush(state));
    return { session, set: (next: any) => { state = next; }, get: () => state };
  };

  test("Cmd-S while still in a cell saves that cell, with its dependent's value in derived", () => {
    const { session, set, get } = setup();
    set(at(get(), "A1"));
    set(type(get(), "A1", "7"));
    const reply: any = session.request("r1");
    expect(reply.snapshot).toMatchObject({
      v: 1,
      id: "program-1",
      base: null,
      changes: [{ type: "set-cell", sheet: "s1", cell: "A1", text: "7" }],
      derived: { sheets: { s1: { A1: { formattedValue: "7" }, B1: { formattedValue: "70" } } } },
    });
  });

  test("the first keystroke makes the frame dirty, before the learner leaves the cell or saves", () => {
    const { session, set, get } = setup();
    expect(session.dirty).toBe(false);
    set(at(get(), "A1"));
    expect(session.dirty).toBe(false);
    set(type(get(), "A1", "7"));
    expect(session.dirty).toBe(true);
  });

  test("a sheet whose id is __proto__ keeps its edits and values", () => {
    const session = new SaveSession("program-1", null);
    const bridge = createSaveBridge();
    bridge.load([{ id: "__proto__", cells: { A1: { text: "2" }, B1: { text: "=A1*10" } } }], session.change.bind(session));
    session.registerSnapshot(() => bridge.snapshot());
    bridge.reportCell("__proto__", "A1", "4");
    const reply: any = JSON.parse(JSON.stringify(session.request("r1")));
    expect(reply.snapshot.changes).toEqual([{ type: "set-cell", sheet: "__proto__", cell: "A1", text: "4" }]);
    expect(Object.keys(reply.snapshot.derived.sheets)).toEqual(["__proto__"]);
    expect(reply.snapshot.derived.sheets.__proto__).toEqual({ A1: { formattedValue: "4" }, B1: { formattedValue: "40" } });
  });

  test("saving from the first sheet beside a large, sparse, unopened sheet returns promptly", () => {
    const session = new SaveSession("program-1", null);
    const bridge = createSaveBridge();
    const sparse = { id: "s2", cells: { A1: { text: "1" }, Z100000: { text: "=A1" } } };
    bridge.load([{ id: "s1", cells: { A1: { text: "2" } } }, sparse], session.change.bind(session));
    session.registerSnapshot(() => bridge.snapshot());
    bridge.reportCell("s1", "A1", "3");
    const started = performance.now();
    const reply: any = session.request("r1");
    expect(performance.now() - started).toBeLessThan(200);
    expect(reply.snapshot.changes).toEqual([{ type: "set-cell", sheet: "s1", cell: "A1", text: "3" }]);
    expect(reply.snapshot.derived).toEqual({ sheets: { s1: { A1: { formattedValue: "3" } } } });
  });

  test("a sheet at the bound whose values overflow the snapshot is rejected, and the edits stay", () => {
    // 20 columns by 1,000 rows, every cell filled: calculable, but far past 256 KiB of values.
    const cells: Record<string, { text: string }> = {};
    for (let row = 1; row <= 1000; row++) {
      for (let col = 0; col < 20; col++) cells[`${String.fromCharCode(65 + col)}${row}`] = { text: "123456789" };
    }
    const session = new SaveSession("program-1", null);
    const bridge = createSaveBridge();
    bridge.load([{ id: "s1", cells: { A1: { text: "2" } } }, { id: "s2", cells }], session.change.bind(session));
    session.registerSnapshot(() => bridge.snapshot());
    bridge.reportCell("s1", "A1", "3");
    expect(session.request("r1")).toMatchObject({ rejected: "snapshot-too-large" });
    expect(session.dirty).toBe(true);
    expect(session.request("r2")).not.toHaveProperty("busy");
  }, 10_000);

  test("editing one cell many times is one change; an untouched form is clean", () => {
    const { session, set, get } = setup();
    expect(session.request("r0")).toMatchObject({ clean: true, handle: null });
    set(at(get(), "A1"));
    set(type(get(), "A1", "3"));
    set(at(get(), "B1"));
    set(at(get(), "A1"));
    set(type(get(), "A1", "4"));
    const reply: any = session.request("r1");
    expect(reply.snapshot.changes).toEqual([{ type: "set-cell", sheet: "s1", cell: "A1", text: "4" }]);
  });
});
