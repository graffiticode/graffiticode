// SPDX-License-Identifier: MIT
//
// A vitest setup file, used only by generate.mjs: while the TypeScript suite runs, it records
// every program the suite compiles, with the data it compiles it against, one JSON line per
// compile, to the file named by L0184_RECORD. Most of the suite builds its programs with
// template helpers, so reading them out of the test sources would miss them.
import { appendFileSync } from "fs";
import { dirname, join } from "path";
import { fileURLToPath, pathToFileURL } from "url";

// The mirror is its own npm project: patch the parser and kernel it loads (packages/core's
// node_modules), not the language root's, or nothing it compiles is recorded.
const core = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..", "packages", "core");
const from = (path) => import(pathToFileURL(join(core, "node_modules", path)).href);
const { parser } = await from("@graffiticode/parser/src/index.js");
const { Compiler } = await from("@graffiticode/l0000/dist/index.js");

const out = process.env.L0184_RECORD;
let last;

const parse = parser.parse;
parser.parse = function (lang, src, ...rest) {
  last = src;
  return parse.call(this, lang, src, ...rest);
};

const compile = Compiler.prototype.compile;
Compiler.prototype.compile = function (code, data, ...rest) {
  if (out && last !== undefined) {
    appendFileSync(out, JSON.stringify({ src: last, data: data ?? {} }) + "\n");
  }
  last = undefined;
  return compile.call(this, code, data, ...rest);
};
