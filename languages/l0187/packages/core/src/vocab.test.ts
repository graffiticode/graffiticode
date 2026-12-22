// SPDX-License-Identifier: MIT
//
// The mirror's vocabulary must say what spec/spec.md says: its words and arities, property words,
// allowed-property sets, container children, closed tag sets, required properties and removed
// geometry words.
import { readFileSync } from "fs";
import { dirname, join } from "path";
import { fileURLToPath } from "url";
import { describe, expect, it } from "vitest";
import { CONTAINERS, MEMBERS, PROPERTIES, REMOVED_GEOMETRY, SAVE_TO_FIGJAM, TAG_SETS, tagSetOf } from "./vocab.js";

const spec = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "../../../spec/spec.md"), "utf8");
const lines = spec.split("\n");

// The rows of the markdown table whose header line starts with `header`, each cell as its raw text.
function rows(header: string): string[][] {
  const start = lines.findIndex((line) => line.startsWith(header));
  if (start < 0) throw new Error(`spec.md has no table headed ${header}`);
  const out: string[][] = [];
  for (const line of lines.slice(start + 2)) {
    if (!line.startsWith("|")) break;
    out.push(
      line
        .replace(/^\||\|$/g, "")
        .split("|")
        .map((cell) => cell.trim()),
    );
  }
  return out;
}

// The `backticked` words of a cell.
const words = (cell: string): string[] => [...cell.matchAll(/`([^`]*)`/g)].map((m) => m[1]);
const sorted = (xs: Iterable<string>) => [...xs].sort();

describe("the vocabulary matches spec.md", () => {
  it("words and arities", () => {
    const table = Object.fromEntries(rows("| Word | Arity | Meaning |").map(([w, arity]) => [words(w)[0], Number(arity)]));
    const ours: Record<string, number> = {};
    for (const c of CONTAINERS) ours[c.word] = 2;
    for (const m of MEMBERS) ours[m.word] = 1;
    ours[SAVE_TO_FIGJAM] = 1;
    expect(ours).toEqual(table);
  });

  it("property words", () => {
    const table = rows("| Word | Value | Meaning |").flatMap(([w]) => words(w));
    expect(PROPERTIES.map((p) => p.word)).toEqual(table);
  });

  it("allowed properties of each member", () => {
    const table = rows("| Description | Allowed properties |");
    expect(table.map(([w]) => words(w)[0])).toEqual(MEMBERS.map((m) => m.word));
    for (const [w, allowed] of table) {
      const m = MEMBERS.find((x) => x.word === words(w)[0])!;
      expect(sorted(m.properties), m.word).toEqual(sorted(words(allowed)));
    }
  });

  it("allowed settings of each container", () => {
    const table = rows("| Container settings | Allowed properties |");
    expect(table.map(([w]) => words(w)[0])).toEqual(CONTAINERS.map((c) => c.word));
    for (const [w, allowed] of table) {
      const c = CONTAINERS.find((x) => x.word === words(w)[0])!;
      expect(sorted(c.settings), c.word).toEqual(sorted(words(allowed)));
    }
  });

  it("allowed children of each container", () => {
    const table = rows("| Container | Allowed children |");
    expect(table.map(([w]) => words(w)[0])).toEqual(CONTAINERS.map((c) => c.word));
    for (const [w, children] of table) {
      const c = CONTAINERS.find((x) => x.word === words(w)[0])!;
      expect(sorted(c.children), c.word).toEqual(sorted(words(children)));
    }
  });

  it("closed tag sets, and every tag-valued property has one", () => {
    const covered = new Set<readonly string[]>();
    for (const [props, tags] of rows("| Property | Initial tags |")) {
      for (const word of words(props)) {
        const set = tagSetOf(word);
        expect(set, word).toBeDefined();
        expect(set, word).toEqual(words(tags));
        covered.add(set!);
      }
    }
    expect(covered.size).toBe(Object.keys(TAG_SETS).length);
    for (const p of PROPERTIES) {
      const valueCell = rows("| Word | Value | Meaning |").find(([w]) => words(w).includes(p.word))![1];
      expect(p.value.kind === "tag", p.word).toBe(/\btag\b/.test(valueCell));
    }
  });

  it("required properties", () => {
    // "`id` is required on every page, section, group, mark and connector. `text` is required on
    // stickies, shapes and textboxes. `name` is required on pages and sections. `from` and `to` are
    // required on connectors."
    expect(spec).toContain("`id` is required on every page, section, group, mark and connector.");
    expect(spec).toContain("`text` is required on\nstickies, shapes and textboxes.");
    expect(spec).toContain("`name` is required on pages and sections.");
    expect(spec).toContain("`from` and `to` are\nrequired on connectors.");
    const required = Object.fromEntries([...MEMBERS, ...CONTAINERS].map((x) => [x.word, sorted(x.required)]));
    expect(required).toEqual({
      sticky: ["id", "text"],
      shape: ["id", "text"],
      textbox: ["id", "text"],
      connector: ["from", "id", "to"],
      board: [],
      page: ["id", "name"],
      section: ["id", "name"],
      group: ["id"],
    });
  });

  it("removed geometry words", () => {
    const sentence = spec.split("The authoring vocabulary excludes")[1].split(". ")[0];
    expect(sorted(REMOVED_GEOMETRY)).toEqual(sorted(words(sentence)));
  });
});
