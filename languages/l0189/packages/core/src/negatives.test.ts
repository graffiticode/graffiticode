// SPDX-License-Identifier: MIT
//
// Every program the Rust rejects (crates/core/tests/conformance/negatives.json, written by the
// Rust's `examples/negatives.rs`), rejected by the mirror with the same codes and positions.
import { readFileSync } from "fs";
import { dirname, join } from "path";
import { fileURLToPath } from "url";
import { describe, expect, it } from "vitest";
import { resolved } from "./index.js";

const tests = join(dirname(fileURLToPath(import.meta.url)), "../../../crates/core/tests");
const read = (f: string) => JSON.parse(readFileSync(join(tests, f), "utf8"));
const programs = new Map<string, unknown>(
  [...read("cases.json"), ...read("doc-cases.json")].map((c: any) => [c.name, c.ast]),
);
const negatives: { name: string; errors: { code: string | null; from: number; to: number }[] }[] =
  read("conformance/negatives.json");

const positioned = (errors: any[]) =>
  errors
    .map((e) => ({ code: e.code ?? null, from: e.from, to: e.to }))
    .sort((a, b) => a.from - b.from || a.to - b.to || String(a.code).localeCompare(String(b.code)));

describe("the Rust's rejections", () => {
  it("cover every invalid test program", () => {
    const invalid = [...programs.keys()].filter((n) => n.startsWith("invalid-"));
    expect(negatives.map((n) => n.name).filter((n) => n.startsWith("invalid-")).sort()).toEqual(invalid.sort());
  });
  for (const negative of negatives) {
    it(`rejects ${negative.name} the same way`, async () => {
      const { errors, view } = await resolved(programs.get(negative.name));
      expect(view).toBeUndefined();
      expect(positioned(errors)).toEqual(negative.errors);
    });
  }
});
