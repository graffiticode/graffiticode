// SPDX-License-Identifier: MIT
//
// The mirror's lexicon is the one L0187 serves (generated/lexicon.json, emitted by the Rust), and
// every test program and documented program parses with it to known words.
import { readFileSync, readdirSync } from "fs";
import { dirname, join } from "path";
import { fileURLToPath } from "url";
import { parser } from "@graffiticode/parser";
import { describe, expect, it } from "vitest";
import { lexicon } from "./lexicon.js";
import { REMOVED_GEOMETRY, nodeTag } from "./vocab.js";

const root = join(dirname(fileURLToPath(import.meta.url)), "../../..");
const generated = JSON.parse(readFileSync(join(root, "generated/lexicon.json"), "utf8"));

describe("the lexicon", () => {
  it("equals generated/lexicon.json, word for word and in order", () => {
    expect(lexicon).toEqual(generated);
    expect(Object.keys(lexicon)).toEqual(Object.keys(generated));
  });

  it("has none of the removed geometry words", () => {
    for (const word of REMOVED_GEOMETRY) expect(lexicon[word], word).toBeUndefined();
  });
});

async function parse(src: string): Promise<any> {
  const log = console.log;
  console.log = () => {};
  try {
    return await parser.parse(187, src, structuredClone(lexicon));
  } finally {
    console.log = log;
  }
}

// The node tags an AST uses (its nodes are keyed by id; `root` names the top).
const tags = (ast: any): string[] =>
  Object.entries(ast)
    .filter(([k]) => k !== "root")
    .map(([, node]: [string, any]) => node.tag);

const l0187Tags = new Set(Object.keys(lexicon).filter((w) => /[a-z]/.test(w)).map(nodeTag));

describe("the test programs parse with the mirror's lexicon", () => {
  const programs = join(root, "crates/core/tests/programs");
  const files = readdirSync(programs).filter((f) => f.endsWith(".gc")).sort();

  it("finds the corpus", () => expect(files.length).toBeGreaterThan(50));

  // cases.json is what the published lexicon parses each program to (tools/parse-cases.mjs);
  // the mirror's lexicon must parse each one the same.
  const cases: { name: string; src: string; ast: unknown }[] = JSON.parse(
    readFileSync(join(root, "crates/core/tests/cases.json"), "utf8"),
  );
  for (const c of cases) {
    it(c.name, async () => {
      const ast = await parse(c.src);
      expect(ast).toEqual(c.ast);
      if (!c.name.startsWith("invalid-")) {
        expect(tags(ast)).not.toContain("ERROR");
        expect(tags(ast).some((t) => l0187Tags.has(t))).toBe(true);
      }
    });
  }
});
