// SPDX-License-Identifier: MIT
//
// The shared profile fixture (crates/core/tests/conformance/profile.json, printed by the Rust's
// `examples/profile.rs`) agrees with what the spec says in prose, and names the font file it was
// calibrated with.
import { createHash } from "crypto";
import { readFileSync } from "fs";
import { dirname, join } from "path";
import { fileURLToPath } from "url";
import { describe, expect, it } from "vitest";
import { TAG_SETS } from "./vocab.js";

const root = join(dirname(fileURLToPath(import.meta.url)), "../../..");
const profile = JSON.parse(readFileSync(join(root, "crates/core/tests/conformance/profile.json"), "utf8"));
const spec = readFileSync(join(root, "spec/spec.md"), "utf8").replace(/\s+/g, " ");

describe("the shared profile fixture", () => {
  it("has a profile for every layout-profile tag, FIGJAM_V1 the default", () => {
    expect(Object.keys(profile.profiles)).toEqual(TAG_SETS.profile);
    expect(profile.default).toBe("FIGJAM_V1");
  });

  it("has the spec's font sizes and stroke widths", () => {
    expect(spec).toContain("Font sizes are 16, 24, 40, 64 and 96 pixels");
    expect(Object.keys(profile.fontSizes)).toEqual(TAG_SETS["font-size"]);
    expect(Object.values(profile.fontSizes)).toEqual([16, 24, 40, 64, 96]);
    expect(spec).toContain("Strokes are 4 and 8 pixels");
    expect(Object.keys(profile.strokeWidths)).toEqual(TAG_SETS["stroke-width"]);
    expect(Object.values(profile.strokeWidths)).toEqual([4, 8]);
  });

  it("names the embedded font by its hash", () => {
    const font = readFileSync(join(root, profile.font.file));
    const sha = createHash("sha256").update(font).digest("hex");
    expect(profile.font.revision).toBe(`Inter-Medium 3.19 sha256:${sha}`);
  });

  it("has the resource limits", () => {
    expect(profile.limits.objects).toBe(2000);
    expect(profile.limits.textChars).toBe(4000);
  });
});
