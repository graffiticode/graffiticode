// SPDX-License-Identifier: MIT
/**
 * Instance state (docs/form-state-and-instances.md §3.3–§3.5): what a user did to one copy of a
 * spreadsheet, kept apart from the program.
 *
 *   { v: 1, sheets: { <id>: { cells: { A1: { text: "10" } } } }, derived? }
 *
 * `sheets` holds the cells whose text differs from the program's own (its baseline): an empty
 * `text` is a clear, kept only where the baseline cell had text. `derived` is the form's
 * display-only cache of computed values, `{ sheets: { <id>: { A1: { formattedValue } } } }`.
 *
 * `apply` folds a save's `set-cell` changes into a state; `overlay` lays a state over the
 * program's output, touching only `text` and `formattedValue` on `interaction.cells` and
 * `interaction.sheets[].cells`. Which cells may be edited follows the form exactly (packages/view:
 * `gridExtent`, `spansOf`, `getCell`).
 *
 * Mirrors `crates/core/src/state.rs`; `crates/core/tests/conformance/state.json` holds the two to
 * the same text.
 */

export const MAX_TEXT = 8 * 1024;
export const MAX_CELLS = 20_000;
export const MAX_STATE = 512 * 1024;
export const SET_CELL = "set-cell";
const SOLE_SHEET = "s1";

export interface Refusal {
  code: string;
  message: string;
}
export type Applied = { state: any } | { error: Refusal };

const isObject = (v: any): v is Record<string, any> =>
  v !== null && typeof v === "object" && !Array.isArray(v);
const object = (v: any): Record<string, any> | undefined => (isObject(v) ? v : undefined);
const has = (o: any, key: string) => isObject(o) && Object.prototype.hasOwnProperty.call(o, key);
const bytes = (s: string) => new TextEncoder().encode(s).length;
const JS_SPACE = /[\t\n\v\f\r \u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]/;

/** `/^([A-Z])([1-9][0-9]*)$/`: the column index (A is 1) and the row. */
function address(name: string): [number, number] | undefined {
  const m = /^([A-Z])([1-9][0-9]*)$/.exec(name);
  return m ? [m[1].charCodeAt(0) - 64, Number(m[2])] : undefined;
}
const letter = (index: number) => String.fromCharCode(64 + index);
const count = (v: any) => (Number.isInteger(v) && v >= 1 ? v : 1);

function isWebAddress(v: any): boolean {
  if (typeof v !== "string") return false;
  const lower = v.toLowerCase();
  const rest = lower.startsWith("https://")
    ? lower.slice(8)
    : lower.startsWith("http://")
      ? lower.slice(7)
      : undefined;
  return rest !== undefined && rest.length > 0 && !JS_SPACE.test(rest);
}

interface Sheet {
  id: string;
  cells?: Record<string, any>;
  columns?: Record<string, any>;
  rows?: Record<string, any>;
  protected: boolean;
  width: number;
  height: number;
  covered: Set<string>;
}

function sheetOf(id: string, entry: Record<string, any>): Sheet {
  const cells = object(entry.cells);
  let width = 0;
  let height = 0;
  const covered = new Set<string>();
  for (const [name, cell] of Object.entries(cells || {})) {
    const [first, ...rest] = [...name];
    if (first && /^[A-Z]$/.test(first)) width = Math.max(width, first.charCodeAt(0) - 64);
    const row = +rest.join("");
    if (Number.isFinite(row) && row > height) height = row;
    const at = address(name);
    if (!at) continue;
    const attrs = object(cell?.attrs);
    const cs = count(cell?.colspan ?? attrs?.colspan);
    const rs = count(cell?.rowspan ?? attrs?.rowspan);
    if (cs === 1 && rs === 1) continue;
    const [c1, r1] = at;
    const c2 = Math.min(c1 + cs - 1, 26);
    const r2 = r1 + rs - 1;
    width = Math.max(width, c2);
    height = Math.max(height, r2);
    for (let r = r1; r <= r2; r++) {
      for (let c = c1; c <= c2; c++) {
        if (r !== r1 || c !== c1) covered.add(`${letter(c)}${r}`);
      }
    }
  }
  return {
    id,
    cells,
    columns: object(entry.columns),
    rows: object(entry.rows),
    protected: entry.protected === true,
    width,
    height,
    covered,
  };
}

function refuses(sheet: Sheet, name: string): string | undefined {
  const at = address(name);
  if (!at) return "is not a cell address";
  const [column, row] = at;
  if (column > sheet.width || row > sheet.height) return "is outside the sheet's grid";
  if (sheet.covered.has(name)) return "is covered by a merged cell";
  const cell = object(sheet.cells?.[name]);
  const layers = [
    object(sheet.rows?.[String(row)]),
    object(sheet.columns?.[letter(column)]),
    cell,
    object(cell?.attrs),
  ];
  const merged = (key: string) => {
    for (const layer of [...layers].reverse()) if (has(layer, key)) return { value: layer![key] };
    return undefined;
  };
  const p = merged("protected");
  const isProtected = p === undefined || p.value === null ? sheet.protected : Boolean(p.value);
  if (isProtected || isWebAddress(merged("link")?.value)) return "is protected";
  return undefined;
}

const baselineText = (sheet: Sheet, name: string): string => {
  const text = object(sheet.cells?.[name])?.text;
  return typeof text === "string" ? text : "";
};

function sheetsOf(baseline: any): Sheet[] {
  const interaction = object(baseline?.interaction);
  if (!interaction) return [];
  const listed = Array.isArray(interaction.sheets) && interaction.sheets.length ? interaction.sheets : null;
  if (!listed) return [sheetOf(SOLE_SHEET, interaction)];
  return listed
    .filter((entry: any) => isObject(entry) && typeof entry.id === "string")
    .map((entry: any) => sheetOf(entry.id, entry));
}

class Refused extends Error {
  constructor(public refusal: Refusal) {
    super(refusal.message);
  }
}
const refuse = (code: string, message: string): never => {
  throw new Refused({ code, message });
};

function prior(state: any, sheets: Sheet[]): Record<string, any> {
  const mismatch = () => refuse("state-program-mismatch", "Error: the instance state doesn't fit this program.");
  if (state === null || state === undefined) return {};
  if (!isObject(state) || state.v !== 1) mismatch();
  const listed = object(state.sheets) ?? mismatch();
  for (const [id, entry] of Object.entries(listed)) {
    const sheet = sheets.find((s) => s.id === id) ?? mismatch();
    const cells = object((entry as any)?.cells) ?? mismatch();
    for (const [name, cell] of Object.entries(cells)) {
      if (!address(name) || sheet.covered.has(name) || typeof (cell as any)?.text !== "string") mismatch();
    }
  }
  return structuredClone(listed);
}

function checkedDerived(derived: any, sheets: Sheet[]): any {
  const no = (why: string) => refuse("derived-refused", `Error: derived values: ${why}.`);
  if (!isObject(derived)) no("expected an object");
  if (Object.keys(derived).some((key) => key !== "sheets")) no("only `sheets` is allowed");
  const listed = object(derived.sheets) ?? no("`sheets` must be an object");
  for (const [id, values] of Object.entries(listed)) {
    const sheet = sheets.find((s) => s.id === id) ?? no(`no sheet "${id}"`);
    if (!isObject(values)) no(`sheet "${id}" must be an object`);
    for (const [name, value] of Object.entries(values as Record<string, any>)) {
      const at = address(name);
      if (!at) no(`"${name}" is not a cell address`);
      const [column, row] = at!;
      if (column > sheet.width || row > sheet.height || sheet.covered.has(name)) {
        no(`${id}!${name} is not in the sheet's grid`);
      }
      const formatted = isObject(value) ? value.formattedValue : undefined;
      if (!isObject(value) || Object.keys(value).length !== 1 || typeof formatted !== "string") {
        no(`${id}!${name} must be { formattedValue: string }`);
      }
      if (bytes(formatted) > MAX_TEXT) no(`${id}!${name} is too long`);
    }
  }
  return structuredClone(derived);
}

/**
 * Folds `changes` into `state` against the program's `baseline` (its result with no input and no
 * state). Each change is `{ type: "set-cell", sheet, cell, text }`, applied in order; a cell whose
 * text comes back to the baseline's is dropped. `derived` replaces the state's whole; `null` leaves
 * the new state without one.
 */
export function apply(baseline: any, state: any, changes: any[], derived: any): Applied {
  try {
    const sheets = sheetsOf(baseline);
    const overrides = prior(state, sheets);
    changes.forEach((change, index) => {
      const no = (why: string) => refuse("change-refused", `Error: change ${index + 1}: ${why}.`);
      if (!isObject(change)) no("expected an object");
      const kind = typeof change.type === "string" ? change.type : "";
      if (kind !== SET_CELL) no(`L0179 has no change "${kind}"`);
      const extra = Object.keys(change).find((key) => !["type", "sheet", "cell", "text"].includes(key));
      if (extra !== undefined) no(`set-cell takes no "${extra}"`);
      const { sheet: id, cell: name, text } = change;
      if (typeof id !== "string" || typeof name !== "string" || typeof text !== "string") {
        no("set-cell needs a sheet, a cell and a text, each a string");
      }
      const sheet = sheets.find((s) => s.id === id) ?? no(`no sheet "${id}"`);
      const why = refuses(sheet, name);
      if (why) no(`${id}!${name} ${why}`);
      if (bytes(text) > MAX_TEXT) no(`${id}!${name}'s text is too long`);
      const entry = (overrides[id] ??= { cells: {} });
      if (text === baselineText(sheet, name)) delete entry.cells[name];
      else entry.cells[name] = { text };
    });
    for (const id of Object.keys(overrides)) {
      if (!Object.keys(overrides[id].cells).length) delete overrides[id];
    }
    const total = Object.values(overrides).reduce((n: number, e: any) => n + Object.keys(e.cells).length, 0);
    const folded: any = { v: 1, sheets: overrides };
    if (derived !== null && derived !== undefined) folded.derived = checkedDerived(derived, sheets);
    if (total > MAX_CELLS || bytes(JSON.stringify(folded)) > MAX_STATE) {
      refuse("state-too-large", "Error: the instance state is too large to save.");
    }
    return { state: folded };
  } catch (e) {
    if (e instanceof Refused) return { error: e.refusal };
    throw e;
  }
}

function overlayCells(cells: any, edits: any, values: any): any | undefined {
  const some = (o: any) => isObject(o) && Object.keys(o).length > 0;
  if (!some(edits) && !some(values)) return undefined;
  const out: Record<string, any> = { ...(object(cells) || {}) };
  for (const [name, edit] of Object.entries(object(edits) || {})) {
    if (typeof (edit as any)?.text !== "string") continue;
    out[name] = { ...(object(out[name]) || {}), text: (edit as any).text };
  }
  for (const [name, value] of Object.entries(object(values) || {})) {
    if (typeof (value as any)?.formattedValue !== "string" || !isObject(out[name])) continue;
    out[name] = { ...out[name], formattedValue: (value as any).formattedValue };
  }
  return out;
}

/**
 * Lays `state` over a program's output, after the upstream composition. The flat
 * `interaction.cells` mirrors the first sheet, so it gets that sheet's. Returns a new output.
 */
export function overlay(output: any, state: any): any {
  const interaction = object(output?.interaction);
  if (!interaction) return output;
  const edits = (id: string) => object(object(object(state?.sheets)?.[id])?.cells);
  const derived = object(object(state?.derived)?.sheets);
  const values = (id: string) => object(derived?.[id]);
  const listed = Array.isArray(interaction.sheets) && interaction.sheets.length ? interaction.sheets : null;
  const flatId = listed ? (typeof listed[0]?.id === "string" ? listed[0].id : undefined) : SOLE_SHEET;
  const next: Record<string, any> = { ...interaction };
  if (Array.isArray(interaction.sheets)) {
    next.sheets = interaction.sheets.map((entry: any) => {
      if (typeof entry?.id !== "string" || !isObject(entry)) return entry;
      const cells = overlayCells(entry.cells, edits(entry.id), values(entry.id));
      return cells === undefined ? entry : { ...entry, cells };
    });
  }
  if (flatId !== undefined) {
    const cells = overlayCells(interaction.cells, edits(flatId), values(flatId));
    if (cells !== undefined) next.cells = cells;
  }
  return { ...output, interaction: next };
}
