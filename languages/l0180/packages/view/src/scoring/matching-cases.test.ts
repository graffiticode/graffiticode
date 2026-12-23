// SPDX-License-Identifier: MIT
/**
 * This copy of the matching rules against the shared table, `testdata/matching-cases.json`. The
 * View's scorer and the mirror's compiler each keep a copy (see matching.ts), and each runs this
 * test, so the two cannot drift apart.
 */
import { readFileSync } from "fs";
import { describe, expect, test } from "vitest";
import { normalize, parseNumber, permittedFormats, sameNumber, terminates } from "./matching.js";

const table = JSON.parse(readFileSync(new URL("../../../../testdata/matching-cases.json", import.meta.url), "utf-8"));

describe("the shared matching table", () => {
  test("parseNumber", () => {
    for (const c of table.parseNumber) {
      const r = parseNumber(c.in);
      expect(r ? { value: r.value.toString(), format: r.format } : null, JSON.stringify(c.in)).toEqual(
        c.value === null ? null : { value: c.value, format: c.format },
      );
    }
  });
  test("normalize", () => {
    for (const c of table.normalize) expect(normalize(c.in, c.caseSensitive), JSON.stringify(c)).toBe(c.out);
  });
  test("terminates", () => {
    for (const c of table.terminates) expect(terminates(c.in), JSON.stringify(c.in)).toBe(c.out);
  });
  test("permittedFormats", () => {
    for (const c of table.permittedFormats) expect([...permittedFormats(c.in ?? undefined)], JSON.stringify(c.in)).toEqual(c.out);
  });
  test("sameNumber", () => {
    for (const c of table.sameNumber) {
      const a = parseNumber(c.a)!.value, b = parseNumber(c.b)!.value;
      expect(sameNumber(a, b, c.tolerance), JSON.stringify(c)).toBe(c.out);
    }
  });
  test("the table is not empty", () => {
    for (const k of ["parseNumber", "normalize", "terminates", "permittedFormats", "sameNumber"]) expect(table[k].length, k).toBeGreaterThan(5);
  });
});
