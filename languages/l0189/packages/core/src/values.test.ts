// SPDX-License-Identifier: MIT
//
// The value rules of docs/l0189-language-design.md §3.
import { describe, expect, it } from "vitest";
import { isId, isLine, isPath, isText, isTime, satisfies } from "./values.js";

describe("value rules", () => {
  it("ids", () => {
    for (const ok of ["a", "save-state", "A_1.b:c", "9", "x".repeat(120)]) expect(isId(ok)).toBe(true);
    for (const bad of ["", "-a", ".a", "a b", "a/b", "é", "x".repeat(121), 7]) expect(isId(bad)).toBe(false);
  });
  it("text", () => {
    expect(isText("Task API")).toBe(true);
    expect(isText("😀".repeat(400))).toBe(true);
    for (const bad of ["", "   ", "x".repeat(401), 3]) expect(isText(bad)).toBe(false);
  });
  it("paths", () => {
    for (const ok of ["a", "packages/api/src/task.js", "a/./b", ".github/x.yml"]) expect(isPath(ok)).toBe(true);
    for (const bad of ["", "/a", "a//b", "a/../b", "..", "a\\b", "https://x/y", "a/", "é".repeat(201)]) {
      expect(isPath(bad)).toBe(false);
    }
  });
  it("lines", () => {
    for (const ok of [1, 48, 10_000_000]) expect(isLine(ok)).toBe(true);
    for (const bad of [0, -1, 1.5, 10_000_001, "3"]) expect(isLine(bad)).toBe(false);
  });
  it("times", () => {
    for (const ok of ["2026-12-29T10:00Z", "2026-12-29T10:00:00Z", "2026-12-29T10:00:00.125-08:00", "2026-12-29T10:00+05:30"]) {
      expect(isTime(ok)).toBe(true);
    }
    for (const bad of ["2026-12-29T10:00:00", "2026-12-29 10:00Z", "2026-12-29T10:00.5Z", "2026-12-29", "2026-12-29T10:00:00+0530"]) {
      expect(isTime(bad)).toBe(false);
    }
  });
  it("tags and lists", () => {
    expect(satisfies("level", { tag: "FUNCTION" })).toBe(true);
    expect(satisfies("level", { tag: "CALLS" })).toBe(false);
    expect(satisfies("show", [])).toBe(true);
    expect(satisfies("show", [{ tag: "MODULE" }])).toBe(false);
    expect(satisfies("id-list", ["a", "b"])).toBe(true);
    expect(satisfies("id-list", ["a", 7])).toBe(false);
    expect(satisfies("bool", true)).toBe(true);
    expect(satisfies("bool", "true")).toBe(false);
  });
});
