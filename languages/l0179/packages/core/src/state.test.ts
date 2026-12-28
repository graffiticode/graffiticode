// SPDX-License-Identifier: MIT
/**
 * Instance state (docs/form-state-and-instances.md §3.3–§3.5). The cross-check against the Rust is
 * crates/core/tests/conformance/state.json; these pin the rules themselves.
 */
import { test, expect } from "vitest";
import { parser } from "@graffiticode/parser";
import { compiler, lexicon } from "./index.js";
import { apply, overlay, MAX_CELLS } from "./state.js";

async function compileSrc(src: string) {
  const code = await parser.parse(179, src, lexicon);
  return await new Promise<any>((res, rej) =>
    compiler.compile(code, {}, {}, (e: any, v: any) => {
      const errs = Array.isArray(e) ? e.filter(Boolean) : e ? [e] : [];
      if (errs.length) rej(errs); else res(v);
    }));
}

const program = `sheets [ sheet "s1" [ cells [ cell A1 [text "10"] cell A2 [text "=A1*2"] cell B1 [text "k" protected true] ] {} ] ] {}..`;
const set = (cell: string, text: string) => ({ type: "set-cell", sheet: "s1", cell, text });

test("an edit is kept, and an edit back to the program's text is dropped", async () => {
  const baseline = await compileSrc(program);
  expect(apply(baseline, null, [set("A1", "20")], null)).toEqual({ state: { v: 1, sheets: { s1: { cells: { A1: { text: "20" } } } } } });
  expect(apply(baseline, null, [set("A1", "20"), set("A1", "10")], null)).toEqual({ state: { v: 1, sheets: {} } });
});

test("a clear is kept only where the program had text", async () => {
  const baseline = await compileSrc(program);
  expect(apply(baseline, null, [set("A1", "")], null)).toEqual({ state: { v: 1, sheets: { s1: { cells: { A1: { text: "" } } } } } });
  expect(apply(baseline, null, [set("B2", "")], null)).toEqual({ state: { v: 1, sheets: {} } });
});

test("a protected cell, or one outside the grid, is refused", async () => {
  const baseline = await compileSrc(program);
  expect(apply(baseline, null, [set("B1", "x")], null)).toMatchObject({ error: { code: "change-refused" } });
  expect(apply(baseline, null, [set("C1", "x")], null)).toMatchObject({ error: { code: "change-refused" } });
});

test("past the cell bound a state is refused", async () => {
  const baseline = await compileSrc(program);
  const cells: Record<string, any> = {};
  for (let i = 1; i <= MAX_CELLS; i++) cells[`A${i}`] = { text: "1" };
  const full = { v: 1, sheets: { s1: { cells } } };
  expect(apply(baseline, full, [set("B2", "1")], null)).toMatchObject({ error: { code: "state-too-large" } });
});

test("the overlay sets text and computed values, and nothing else", async () => {
  const baseline = await compileSrc(program);
  const state = {
    v: 1,
    sheets: { s1: { cells: { A1: { text: "20" } } } },
    derived: { sheets: { s1: { A2: { formattedValue: "40" }, B2: { formattedValue: "0" } } } },
  };
  const out = overlay(baseline, state);
  expect(out.interaction.cells).toEqual({
    A1: { text: "20" },
    A2: { text: "=A1*2", formattedValue: "40" },
    B1: { text: "k", protected: true },
  });
  expect({ ...out, interaction: { ...out.interaction, cells: undefined } })
    .toEqual({ ...baseline, interaction: { ...baseline.interaction, cells: undefined } });
  // The baseline itself is untouched.
  expect(baseline.interaction.cells.A1).toEqual({ text: "10" });
});
