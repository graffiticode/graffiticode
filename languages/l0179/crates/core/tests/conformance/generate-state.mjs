// SPDX-License-Identifier: MIT
//
// Regenerates state.json, the instance-state fixtures (docs/form-state-and-instances.md §3.3–§3.5)
// the Rust L0179 is tested against, from the TypeScript mirror (packages/core/src/state.ts):
//
//   apply  a program, a prior state, a save's changes and derived values, and the folded state
//          (or the refusal) the mirror gives against the program's baseline
//   get    a program and a state, and the program's output with the state laid over it
//
// Run by `npm run rust:fixtures` after generate.mjs. `cargo test` reads the committed output.
import { writeFileSync } from "fs";
import { dirname, join } from "path";
import { fileURLToPath, pathToFileURL } from "url";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..", "..", "..", "..");
const load = (path) => import(pathToFileURL(join(root, path)).href);

const { parser } = await load("packages/core/node_modules/@graffiticode/parser/src/index.js");
const { compiler, lexicon, applyState, overlayState } = await load("packages/core/dist/index.js");

const sheet = (body) => `sheets [ sheet "s1" [ ${body} ] ] {}..`;

const SINGLE = sheet(
  `cells [ cell A1 [text "10"] cell A2 [text "=A1*2"] cell B1 [text "x" protected true] cell C3 [text "c"] ] {}`,
);
const MULTI = `sheets [
  sheet "s1" [ columns [ column C [protected true] ] {} cells [ cell A1 [text "Title" colspan 2] cell A2 [text "1"] cell B2 [text "=A2+1"] cell C3 [text "z"] ] {} ]
  sheet "s2" [ protected true rows [ row "2" [protected false] ] {} cells [ cell A1 [text "locked"] cell B1 [text "open" protected false] cell A2 [text "r"] cell B3 [text "go" link "https://example.com" protected false] ] {} ]
] {}..`;
const BIG = sheet(`cells [ cell A1 [text "a"] cell Z100 [text "z"] ] {}`);
const PROTECTED = sheet(`protected true cells [ cell A1 [text "a"] cell B2 [text "b" protected false] ] {}`);

const set = (sheet, cell, text) => ({ type: "set-cell", sheet, cell, text });
const s1 = (cell, text) => set("s1", cell, text);
const derivedOf = (sheets) => ({ sheets });
const long = (n) => "x".repeat(n);

// [program, prior state, changes, derived]. A prior state of the form { from: i } is case i's
// folded state.
const applies = [
  [SINGLE, null, [s1("A1", "20")], null],
  [SINGLE, null, [s1("A1", "10")], null],
  [SINGLE, null, [s1("A1", "")], null],
  [SINGLE, null, [s1("C2", "")], null],
  [SINGLE, null, [s1("C2", "new")], null],
  [SINGLE, null, [s1("B1", "y")], null],
  [SINGLE, null, [s1("D1", "y")], null],
  [SINGLE, null, [s1("C4", "y")], null],
  [SINGLE, null, [s1("a1", "y")], null],
  [SINGLE, null, [s1("A01", "y")], null],
  [SINGLE, null, [set("s2", "A1", "y")], null],
  [SINGLE, null, [{ type: "drop-table" }], null],
  [SINGLE, null, ["A1"], null],
  [SINGLE, null, [{ ...s1("A1", "y"), formula: "=1" }], null],
  [SINGLE, null, [s1("A1", 5)], null],
  [SINGLE, null, [{ type: "set-cell", cell: "A1", text: "y" }], null],
  [SINGLE, null, [s1("A1", long(8192))], null],
  [SINGLE, null, [s1("A1", long(8193))], null],
  [SINGLE, null, [s1("A1", "é".repeat(4097))], null],
  [SINGLE, null, [s1("A1", "1"), s1("A1", "2"), s1("A1", "10"), s1("A2", "5"), s1("A2", "=A1")], null],
  [SINGLE, null, [s1("A1", "20"), s1("B1", "y")], null],
  [SINGLE, null, [s1("A1", "20")], derivedOf({ s1: { A2: { formattedValue: "40" }, C1: { formattedValue: "" } } })],
  [SINGLE, null, [s1("A1", "20")], derivedOf({ s2: { A1: { formattedValue: "1" } } })],
  [SINGLE, null, [s1("A1", "20")], { sheets: {}, extra: 1 }],
  [SINGLE, null, [s1("A1", "20")], derivedOf({ s1: { A2: { formattedValue: 40 } } })],
  [SINGLE, null, [s1("A1", "20")], derivedOf({ s1: { A2: { formattedValue: "40", text: "x" } } })],
  [SINGLE, null, [s1("A1", "20")], derivedOf({ s1: { D9: { formattedValue: "1" } } })],
  [SINGLE, null, [s1("A1", "20")], derivedOf({ s1: { A2: { formattedValue: long(8193) } } })],
  [SINGLE, null, [s1("A1", "20")], derivedOf([])],
  [SINGLE, null, [s1("A1", "20")], "values"],
  // Folded onto earlier states.
  [SINGLE, { from: 0 }, [s1("A2", "3")], null],
  [SINGLE, { from: 21 }, [s1("C2", "q")], null],
  [SINGLE, { from: 21 }, [s1("A1", "10")], derivedOf({ s1: { A2: { formattedValue: "20" } } })],
  [SINGLE, { v: 2, sheets: {} }, [s1("A1", "1")], null],
  [SINGLE, { v: 1, sheets: { s9: { cells: {} } } }, [s1("A1", "1")], null],
  [SINGLE, { v: 1, sheets: { s1: { cells: { A1: { text: 1 } } } } }, [s1("A1", "1")], null],
  [SINGLE, { v: 1 }, [s1("A1", "1")], null],
  [SINGLE, "state", [s1("A1", "1")], null],
  // Several sheets: merges, a protected column, a protected sheet with an open row and cell, a link.
  [MULTI, null, [s1("A2", "7"), set("s2", "B1", "x"), set("s2", "A2", "y"), set("s2", "B2", "z")], null],
  [MULTI, null, [s1("B1", "x")], null],
  [MULTI, null, [s1("A1", "New title")], null],
  [MULTI, null, [s1("C1", "x")], null],
  [MULTI, null, [set("s2", "A1", "x")], null],
  [MULTI, null, [set("s2", "A3", "x")], null],
  [MULTI, null, [set("s2", "B3", "x")], null],
  [MULTI, null, [s1("A2", "7")], derivedOf({ s1: { B2: { formattedValue: "8" } }, s2: { A1: { formattedValue: "locked" } } })],
  [MULTI, null, [s1("A2", "7")], derivedOf({ s1: { B1: { formattedValue: "x" } } })],
  [PROTECTED, null, [s1("A1", "x")], null],
  [PROTECTED, null, [s1("B2", "x")], null],
  [PROTECTED, null, [s1("B2", "x"), s1("A2", "x")], null],
  [BIG, null, Array.from({ length: 63 }, (_, i) => s1(`B${i + 1}`, long(8192))), null],
  [BIG, null, Array.from({ length: 65 }, (_, i) => s1(`B${i + 1}`, long(8192))), null],
];

// [program, state index (from applies) or a state].
const gets = [
  [SINGLE, 0],
  [SINGLE, 2],
  [SINGLE, 4],
  [SINGLE, 21],
  [SINGLE, 30],
  [SINGLE, { v: 1, sheets: {} }],
  [SINGLE, { v: 1, sheets: {}, derived: { sheets: { s1: { A2: { formattedValue: "20" }, C2: { formattedValue: "0" } } } } }],
  [MULTI, 38],
  [MULTI, 45],
  [MULTI, { v: 1, sheets: { s2: { cells: { B1: { text: "only s2" } } } } }],
  [PROTECTED, 48],
];

function compile(ast) {
  return new Promise((resolve, reject) =>
    compiler.compile(structuredClone(ast), {}, {}, (err, val) => {
      const errors = (Array.isArray(err) ? err : err ? [err] : []).filter(Boolean);
      if (errors.length) reject(new Error(`baseline failed: ${errors.map((e) => e.message ?? e).join("; ")}`));
      else resolve(val);
    }),
  );
}

const log = console.log;
const parsed = new Map();
async function program(src) {
  if (!parsed.has(src)) {
    console.log = () => {};
    try {
      const ast = await parser.parse(179, src, structuredClone(lexicon));
      parsed.set(src, { ast, baseline: await compile(ast) });
    } finally {
      console.log = log;
    }
  }
  return parsed.get(src);
}

const cases = [];
const folded = [];
for (const [src, given, changes, derived] of applies) {
  const { ast, baseline } = await program(src);
  const state = given && typeof given === "object" && "from" in given ? folded[given.from] : given;
  if (state === undefined) throw new Error(`case ${cases.length} folds onto a refused state`);
  const applied = applyState(baseline, state, changes, derived);
  folded.push(applied.state);
  const expect = "state" in applied ? { text: JSON.stringify(applied.state) } : { error: applied.error };
  cases.push({ op: "apply", src, ast, state, changes, derived, expect });
}
for (const [src, given] of gets) {
  const { ast, baseline } = await program(src);
  const state = typeof given === "number" ? folded[given] : given;
  if (state === undefined) throw new Error(`get ${given} reads a refused state`);
  cases.push({ op: "get", src, ast, state, expect: { text: JSON.stringify(overlayState(baseline, state)) } });
}
writeFileSync(join(here, "state.json"), "[\n" + cases.map((c) => JSON.stringify(c)).join(",\n") + "\n]\n");
console.log(
  `wrote ${cases.length} state cases (${cases.filter((c) => c.expect.error).length} refusals)`,
);
process.exit(0);
