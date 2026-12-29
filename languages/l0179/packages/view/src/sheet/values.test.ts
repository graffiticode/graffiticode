// SPDX-License-Identifier: MIT
/**
 * A save's `derived`: display values computed without a grid (./values.ts).
 */
import { describe, expect, test } from "vitest";
import { sheetValues, derivedValues, calculable, MAX_VALUE_BYTES } from "./index.js";

describe("sheetValues", () => {
  test("a fresh template's formula has its value, though no grid ever ran it", () => {
    const values = sheetValues({ cells: { A1: { text: "2" }, A2: { text: "3" }, A3: { text: "=A1+A2" } } });
    expect(values.A3).toEqual({ formattedValue: "5" });
    expect(values.A1).toEqual({ formattedValue: "2" });
  });

  test("the learner's texts are laid over the model, and a dependent recalculates", () => {
    const sheet = { cells: { A1: { text: "2" }, B1: { text: "=A1*10" } } };
    expect(sheetValues(sheet, { A1: "7" })).toEqual({
      A1: { formattedValue: "7" },
      B1: { formattedValue: "70" },
    });
  });

  test("a cleared cell shows nothing and leaves the result; what reads it recalculates", () => {
    const sheet = { cells: { A1: { text: "2" }, A2: { text: "3" }, A3: { text: "=SUM(A1:A2)" } } };
    const values = sheetValues(sheet, { A1: "" });
    expect(values.A1).toBeUndefined();
    expect(values.A3).toEqual({ formattedValue: "3" });
  });

  test("an edit to an empty cell inside the grid counts; one outside the grid never appears", () => {
    const sheet = { cells: { A1: { text: "1" }, B2: { text: "=A2+1" } } };
    const values = sheetValues(sheet, { A2: "4", Z9: "9" });
    expect(values.A2).toEqual({ formattedValue: "4" });
    expect(values.B2).toEqual({ formattedValue: "5" });
    expect(values.Z9).toBeUndefined();
  });

  test("an address the model doesn't name is an empty cell, as in the grid, not a missing one", () => {
    // A missing B1 makes `=A1*B1` read 51; the grid's empty B1 makes it 5.
    const values = sheetValues({ cells: { A1: { text: "5" }, C1: { text: "=A1*B1" } } });
    expect(values.C1).toEqual({ formattedValue: "5" });
    expect(values.B1).toBeUndefined();
  });

  test("addresses under a merge never appear, and read as empty", () => {
    const sheet = { cells: { A1: { text: "5", colspan: 2 }, C1: { text: "=A1+B1" } } };
    const values = sheetValues(sheet, { B1: "100" });
    expect(values.B1).toBeUndefined();
    expect(values.C1).toEqual({ formattedValue: "5" });
  });

  test("a link with no label shows its address", () => {
    const values = sheetValues({ cells: { A1: { attrs: { link: "https://example.com/a" } } } });
    expect(values.A1).toEqual({ formattedValue: "https://example.com/a" });
  });

  test("a value longer than a cell may hold is left out rather than refused", () => {
    const long = "x".repeat(MAX_VALUE_BYTES + 1);
    const values = sheetValues({ cells: { A1: { text: "short" }, A2: { text: "" } } }, { A2: long });
    expect(values.A1).toEqual({ formattedValue: "short" });
    expect(values.A2).toBeUndefined();
  });
});

describe("derivedValues", () => {
  test("every sheet, by id, each with its own texts: the shape the fold takes", () => {
    const sheets = [
      { id: "s1", cells: { A1: { text: "1" } } },
      { id: "s2", cells: { A1: { text: "4" }, A2: { text: "=A1*A1" } } },
    ];
    expect(derivedValues(sheets, { s1: { A1: "9" } })).toEqual({
      sheets: {
        s1: { A1: { formattedValue: "9" } },
        s2: { A1: { formattedValue: "4" }, A2: { formattedValue: "16" } },
      },
    });
  });

  test("any authored sheet id survives serialization, __proto__ included", () => {
    const sheets = [
      { id: "__proto__", cells: { A1: { text: "2" } } },
      { id: "constructor", cells: { A1: { text: "3" } } },
    ];
    const texts = JSON.parse('{"__proto__":{"A1":"7"}}');
    const derived = JSON.parse(JSON.stringify(derivedValues(sheets, texts)));
    expect(Object.keys(derived.sheets)).toEqual(["__proto__", "constructor"]);
    expect(derived.sheets.__proto__).toEqual({ A1: { formattedValue: "7" } });
    expect(derived.sheets.constructor).toEqual({ A1: { formattedValue: "3" } });
  });

  test("a sheet too large to calculate is left out, without listing its addresses", () => {
    const sparse = { id: "big", cells: { A1: { text: "1" }, Z100000: { text: "=A1" } } };
    expect(calculable(sparse)).toBe(false);
    expect(calculable({ cells: { T1000: { text: "1" } } })).toBe(true);
    const started = performance.now();
    const { sheets } = derivedValues([{ id: "s1", cells: { A1: { text: "2" } } }, sparse]);
    expect(performance.now() - started).toBeLessThan(200);
    expect(Object.keys(sheets)).toEqual(["s1"]);
    expect(sheetValues(sparse)).toEqual({});
  });
});
