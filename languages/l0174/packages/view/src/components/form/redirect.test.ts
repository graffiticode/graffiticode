// SPDX-License-Identifier: MIT
import { describe, expect, it } from "vitest";
import { safeRedirect } from "./redirect";

const BASE = "https://l0174.graffiticode.org/form?id=abc";

describe("safeRedirect", () => {
  it.each([
    ["/thanks", "https://l0174.graffiticode.org/thanks"],
    ["https://example.com/done?x=1", "https://example.com/done?x=1"],
    ["http://example.com/", "http://example.com/"],
    ["//example.com/a", "https://example.com/a"],
  ])("follows %s", (value, expected) => {
    expect(safeRedirect(value, BASE)).toBe(expected);
  });

  it.each([
    "javascript:alert(1)",
    "JavaScript:alert(1)",
    "  javascript:alert(1)",
    "java\nscript:alert(1)",
    "\u0001javascript:alert(1)",
    "data:text/html,<script>alert(1)</script>",
    "vbscript:x",
    "blob:https://l0174.graffiticode.org/x",
    "file:///etc/hosts",
    "https://",
    "",
  ])("refuses %j", value => {
    expect(safeRedirect(value, BASE)).toBeUndefined();
  });

  it.each([undefined, null, 5, {}, ["javascript:alert(1)"]])("refuses a value that isn't a string (%j)", value => {
    expect(safeRedirect(value, BASE)).toBeUndefined();
  });
});
