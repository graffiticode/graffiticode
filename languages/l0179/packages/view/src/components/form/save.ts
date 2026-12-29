// SPDX-License-Identifier: MIT
/**
 * What the Form gives the shared View's save (docs/form-state-and-instances.md §3.3, §4.1),
 * kept free of React and the DOM so it can be tested in bare Node.
 *
 * Each grid reports a cell whose own text it committed (TableEditor's cell plugin); this turns
 * it into the change L0179 declares, `{ type: "set-cell", sheet, cell, text }`, keyed by sheet
 * and cell so the View keeps one pending change per cell however often it is edited. A save's
 * `snapshot` flushes every mounted grid first, so text still in a focused cell is a change, and
 * then returns `derived`: every sheet's display values, unvisited sheets included, computed by
 * the sheet engine from the loaded model with the reported texts laid over it.
 */
import { derivedValues } from "../../sheet/values.js";
import type { SheetModel } from "../../sheet/values.js";

/** The View's `state.change`, as the Form receives it (absent when the frame isn't saved). */
export type ChangeFn = (change: { type: string; [field: string]: unknown }, options?: { key?: string }) => void;

export interface SaveBridge {
  /** The sheets as loaded, and the View's `change`. A new load starts the texts again. */
  load(sheets: Array<SheetModel & { id: string }>, change: ChangeFn | undefined): void;
  /** A grid committed `text` as the cell's own text. */
  reportCell(sheet: string, cell: string, text: string): void;
  /** A mounted grid's flush; the returned function unregisters it. */
  registerFlush(sheet: string, flush: () => void): () => void;
  /** For the View's `registerSnapshot`: flush every grid, then every sheet's values. */
  snapshot(): { derived: ReturnType<typeof derivedValues> };
}

/**
 * A dictionary keyed by authored names (sheet ids, addresses). Never a plain object: a sheet whose
 * id is `__proto__` would set its prototype instead of adding an entry.
 */
const dictionary = <T>(): Record<string, T> => Object.create(null);

export const createSaveBridge = (): SaveBridge => {
  const flushers = new Map<string, () => void>();
  let sheets: Array<SheetModel & { id: string }> = [];
  let texts = dictionary<Record<string, string>>();
  let change: ChangeFn | undefined;
  return {
    load(next, nextChange) {
      // A new load is a new baseline: its grids re-seed from it, and so do the texts.
      if (next !== sheets) {
        sheets = next;
        texts = dictionary();
      }
      change = nextChange;
    },
    reportCell(sheet, cell, text) {
      (texts[sheet] ||= dictionary())[cell] = text;
      change?.({ type: "set-cell", sheet, cell, text }, { key: `${sheet}!${cell}` });
    },
    registerFlush(sheet, flush) {
      flushers.set(sheet, flush);
      return () => {
        if (flushers.get(sheet) === flush) flushers.delete(sheet);
      };
    },
    snapshot() {
      for (const flush of flushers.values()) flush();
      return { derived: derivedValues(sheets, texts) };
    },
  };
};
