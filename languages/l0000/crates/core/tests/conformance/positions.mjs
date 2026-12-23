// SPDX-License-Identifier: MIT
//
// Regenerates positions.json: where each compile error is, as the TypeScript
// @graffiticode/l0000 reports it (error handling proposal, PR 2d). The Rust kernel must
// report the same `from` and `to` for the same program (../positions.rs).
//
// Cases: every failing program of the conformance corpus (cases.json, compiled from its own
// AST and data), and programs whose errors sit after or beside non-ASCII text: BMP
// characters, an astral emoji, combining marks, a ZWJ sequence, and source on several lines
// (LF, blank lines, CRLF). Each positioned error also records `text`, the source between
// `from` and `to` as JavaScript slices it: offsets are UTF-16 code units of the source.
//
// Build the TypeScript first (`npm run mirror:install && npm --prefix packages/core run build`), then
//   node crates/core/tests/conformance/positions.mjs
import { readFileSync, writeFileSync } from "fs";
import { dirname, join } from "path";
import { fileURLToPath, pathToFileURL } from "url";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..", "..", "..", "..");
const load = (path) => import(pathToFileURL(join(root, path)).href);
const { parser } = await load("packages/core/node_modules/@graffiticode/parser/src/index.js");
const { Compiler, lexicon, setSchemaFetcher, clearSchemaCache } = await load("packages/core/dist/index.js");

const SCHEMA = {
  $id: "conformance-0166",
  title: "L0166",
  type: "object",
  properties: { x: { type: "number" } },
  required: ["x"],
};

// Non-ASCII and multiline source around the two errors TypeScript positions: an undefined
// reference and too few arguments.
const SOURCES = [
  // ASCII baselines.
  "add 1..",
  "foo..",
  "add 1 foo..",
  // BMP: one UTF-16 unit each, two or three UTF-8 bytes.
  'add "é" foo..',
  'add "中文" foo..',
  'add "ß" (sub 1)..',
  // Astral: two UTF-16 units, one character, four UTF-8 bytes.
  'add "😀" foo..',
  'add "😀😀" (sub 1)..',
  'concat "😀" (add 1)..',
  // Combining mark: e + U+0301, two units and two characters for one grapheme.
  'add "é" foo..',
  'add "ä́" (sub 1)..',
  // A ZWJ sequence: three emoji joined, eight units for one grapheme.
  'add "👩‍👩‍👧" foo..',
  // An escape in the source is counted as written, not as the character it means.
  'add "\\u00e9" foo..',
  // Several lines: LF, blank lines, CRLF, and non-ASCII on an earlier line.
  'add "x"\nfoo..',
  'add "😀"\n\nfoo..',
  'add "中"\r\nfoo..',
  '"😀"\nadd 1..',
  'add\n  "é"\n  (sub 1)..',
  // Lists and records: a list element that is neither first nor last (placed one unit
  // right before @graffiticode/parser 1.11.2; see positions.rs); both kernels see the same AST.
  "[foo bar]..",
  "[1 foo]..",
  "[1 foo bar]..",
  '["😀" foo 1]..',
  "{a: foo b: 1}..",
  // Runtime errors after non-ASCII text: TypeScript doesn't position them; Rust positions
  // them at the function's name, in the same units (see positions.rs).
  'concat "😀" (hd [])..',
  'add "中"\n(hd [])..',
];

function run(ast, data) {
  const compiler = new Compiler({ langID: "0000", version: "v0" });
  const compiled = new Promise((resolve) =>
    compiler.compile(ast, data, {}, (err) => {
      const errors = (Array.isArray(err) ? err : []).filter(Boolean);
      resolve(errors.map((e) => ({ message: String(e.message).split("\n")[0], from: e.from ?? -1, to: e.to ?? -1 })));
    }),
  );
  const timeout = new Promise((resolve) => setTimeout(() => resolve(null), 2000));
  return Promise.race([compiled, timeout]);
}

process.on("uncaughtException", () => {});
const log = console.log;
const quiet = async (f) => {
  console.log = () => {};
  try {
    return await f();
  } finally {
    console.log = log;
  }
};

const corpus = JSON.parse(readFileSync(join(here, "cases.json"), "utf8")).filter((c) => c.expect.errors);
const inputs = [
  ...corpus.map(({ src, ast, data, schema }) => ({ src, ast, data, schema, from: "corpus" })),
  ...(await quiet(() => Promise.all(SOURCES.map(async (src) => ({ src, ast: await parser.parse(0, src, structuredClone(lexicon)), data: {}, from: "positions" }))))),
];

const cases = [];
for (const { src, ast, data, schema, from } of inputs) {
  clearSchemaCache();
  setSchemaFetcher(async () => (schema ? { ok: true, json: async () => SCHEMA } : { ok: false, status: 404, json: async () => null }));
  const errors = await quiet(() => run(ast, data));
  if (errors === null) {
    console.warn(`skipped (never resumed): ${src}`);
    continue;
  }
  if (errors.length === 0) throw new Error(`expected errors: ${src}`);
  // The source between from and to as JavaScript slices it (UTF-16 code units).
  const located = errors.map((e) => (e.from >= 0 && e.to >= e.from ? { ...e, text: src.slice(e.from, e.to) } : e));
  const entry = { src, set: from, data, ast, errors: located };
  if (schema !== undefined) entry.schema = schema;
  cases.push(entry);
}
writeFileSync(join(here, "positions.json"), JSON.stringify(cases, null, 1) + "\n");
console.log(`positions.json: ${cases.length} cases (${corpus.length} from the corpus)`);
