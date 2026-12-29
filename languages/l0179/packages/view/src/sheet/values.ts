// SPDX-License-Identifier: MIT
/**
 * A sheet's display values, computed without a grid: what a save sends as `derived`
 * (docs/form-state-and-instances.md §3.3), the form's display-only cache of computed values for
 * readers that don't run this engine.
 *
 * A save needs them for EVERY sheet, and only visited sheets have a mounted grid. A fresh
 * template's formulas have no values anywhere but in an engine that has run them, so an unvisited
 * sheet is calculated here, from the loaded model's cells with the learner's texts laid over them.
 * A visited sheet is calculated the same way, from the same inputs, rather than read out of its
 * grid: one path, and the grid's values are a function of exactly these texts.
 *
 * The cells are built the way the grid builds them (TableEditor `makeEditorState`, `getCell` and
 * the cell plugin's `init`): a cell at every address of the grid's extent that a merge doesn't
 * cover (`gridAddresses`), an empty one where the model names nothing, its format merged row, then
 * column, then cell, a link with no label read as its address, and the addresses under a merge as
 * blanks, which the engine keeps and the result never carries. The fold (L0179 crates/core
 * state.rs `checked_derived`) refuses an address outside the grid's extent or under a merge, so
 * neither ever appears.
 */
import { formatCellValue, fixText } from "./formula.js";
import { buildGraph } from "./graph.js";
import { recalculate } from "./recalc.js";
import { createSheetCache } from "./cache.js";
import { spansOf, columnIndex, gridAddresses, gridExtent } from "./spans.js";

/** A cell's text or computed value may hold at most this, in UTF-8 bytes (state.rs MAX_TEXT). */
export const MAX_VALUE_BYTES = 8 * 1024;

/**
 * The most grid cells a sheet may have for a save to calculate its values (state.rs MAX_CELLS, the
 * most a state may override). Evaluating a sheet builds a cell at every address of its extent, so
 * one authored cell far down an unopened sheet (A1 and Z100000) would otherwise have a save
 * allocate millions of them. Checked from the extent, before any address is listed; a sheet over
 * it has no `derived`, and its readers show the program's own values, as for a value too long to
 * keep. The save itself goes ahead: its changes don't depend on it.
 */
export const MAX_GRID_CELLS = 20_000;

/** Whether a sheet is small enough for a save to calculate. O(authored cells). */
export const calculable = (sheet: SheetModel): boolean => {
  const { x, y } = gridExtent(sheet.cells || {});
  return x * y <= MAX_GRID_CELLS;
};

const ADDRESS = /^([A-Z])([1-9][0-9]*)$/;
const WEB_ADDRESS = /^https?:\/\/[^\s]+$/i;

export interface SheetModel {
  cells?: Record<string, any>;
  columns?: Record<string, any>;
  rows?: Record<string, any>;
}

const utf8Bytes = (text: string) => new TextEncoder().encode(text).length;

/** The format a cell renders with: row, then column, then the cell, then its `attrs`. */
const formatOf = (name: string, cell: any, columns: any, rows: any) => {
  const [, column, row] = ADDRESS.exec(name) || [];
  const merged = {
    ...(rows?.[row] || {}),
    ...(columns?.[column] || {}),
    ...(cell || {}),
    ...(cell?.attrs || {}),
  };
  return { format: merged.format, link: merged.link };
};

/**
 * `{ <address>: { formattedValue } }` for every cell of the sheet that shows something, with
 * `texts` (address to text, the learner's edits) laid over the model's own. A value longer than a
 * cell may hold is left out, so a reader shows the cell as the program has it rather than the
 * save being refused.
 */
export const sheetValues = (
  sheet: SheetModel,
  texts: Record<string, string> = {},
): Record<string, { formattedValue: string }> => {
  const model = sheet.cells || {};
  if (!calculable(sheet)) return Object.create(null);
  const { covered } = spansOf(model);
  // Every cell the grid has, blanks included: a blank and a missing cell evaluate differently.
  // A text outside them is one no grid could have produced, and the fold refuses it.
  const names = gridAddresses(model);
  const own = (name: string) => Object.prototype.hasOwnProperty.call(texts, name);

  const cells: any = {};
  for (const name of names) {
    const { format, link } = formatOf(name, model[name], sheet.columns, sheet.rows);
    const authored = model[name]?.text;
    const text = own(name)
      ? texts[name]
      : authored || (typeof link === "string" && WEB_ADDRESS.test(link) ? link : "");
    cells[name] = {
      name,
      text: typeof text === "string" ? text : String(text ?? ""),
      type: "text",
      format,
      row: +name.slice(1) + 1,
      col: columnIndex(name.slice(0, 1)) + 1,
      deps: [],
    };
  }
  // The engine reads an address under a merge as an empty cell, never a missing one.
  for (const name of covered.keys()) {
    if (cells[name]) continue;
    cells[name] = {
      name, text: "", type: "text", covered: true,
      row: +name.slice(1) + 1, col: columnIndex(name.slice(0, 1)) + 1, deps: [],
    };
  }

  const graph = buildGraph(cells);
  const cache = createSheetCache();
  const filled = names.filter((name) => cells[name].text);
  const { cells: evaluated } = recalculate({ cells, graph, changed: filled, cache });

  const values: Record<string, { formattedValue: string }> = Object.create(null);
  for (const name of filled) {
    const formattedValue = fixText(formatCellValue({ env: { cells: evaluated }, name, cache }));
    if (utf8Bytes(formattedValue) > MAX_VALUE_BYTES) continue;
    values[name] = { formattedValue };
  }
  return values;
};

/** `sheetValues` for each sheet, keyed by its id: a save's whole `derived`. A sheet too large to
 * calculate (`calculable`) is left out, which the fold accepts. */
export const derivedValues = (
  sheets: Array<SheetModel & { id: string }>,
  texts: Record<string, Record<string, string>> = {},
) => {
  // Keyed by authored sheet ids, so never a plain object: `out["__proto__"] = ...` would set the
  // prototype rather than add the sheet, and the sheet would vanish from the serialized snapshot.
  const out: Record<string, Record<string, { formattedValue: string }>> = Object.create(null);
  const has = (key: string) => Object.prototype.hasOwnProperty.call(texts, key);
  for (const sheet of sheets) if (calculable(sheet)) out[sheet.id] = sheetValues(sheet, has(sheet.id) ? texts[sheet.id] : {});
  return { sheets: out };
};

