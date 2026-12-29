// SPDX-License-Identifier: MIT
//
// Regenerates the fixtures the TypeScript mirror (packages/core) and the Rust L0189 share
// (docs/l0189-language-design.md; PROVENANCE.md):
//
//   cases.json      every program in tests/cases.json, then every documented program in
//                   tests/doc-cases.json, in file order, through the mirror's `resolved(ast)`:
//                   `{"name", "errors"}` with each error's code, from and to, sorted, or
//                   `{"name", "view"}`, the resolved view. tests/conformance.rs compares the
//                   Rust's `resolved(code)` with it.
//   negatives.json  every program the Rust rejects, with its errors' codes and positions, sorted
//                   (`cargo run --example negatives`). Rust-written; the mirror's suite must
//                   reject each with the same errors.
//
// The mirror is loaded from its build (packages/core/dist), never from the Rust. Needs
// `npm run mirror:install` and cargo; `npm run rust:fixtures` builds the mirror first.
import { execFileSync } from "child_process";
import { readFileSync, writeFileSync } from "fs";
import { dirname, join } from "path";
import { fileURLToPath } from "url";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..", "..", "..", "..");

const negatives = execFileSync("cargo", ["run", "-q", "--example", "negatives"], {
  cwd: join(root, "crates/core"),
  encoding: "utf8",
  stdio: ["ignore", "pipe", "inherit"],
});
JSON.parse(negatives);
writeFileSync(join(here, "negatives.json"), negatives);
console.log("wrote crates/core/tests/conformance/negatives.json");

const { resolved } = await import(join(root, "packages/core/dist/index.js"));
const tests = join(root, "crates/core/tests");
const programs = [
  ...JSON.parse(readFileSync(join(tests, "cases.json"), "utf8")),
  ...JSON.parse(readFileSync(join(tests, "doc-cases.json"), "utf8")),
];
export const positioned = (errors) =>
  errors
    .map((e) => ({ code: e.code ?? null, from: e.from, to: e.to }))
    .sort((a, b) => a.from - b.from || a.to - b.to || String(a.code).localeCompare(String(b.code)));
const lines = [];
for (const { name, ast } of programs) {
  const { errors, view } = await resolved(ast);
  lines.push(JSON.stringify(errors.length > 0 ? { name, errors: positioned(errors) } : { name, view }));
}
writeFileSync(join(here, "cases.json"), `[\n${lines.join(",\n")}\n]\n`);
console.log(`wrote crates/core/tests/conformance/cases.json (${lines.length} programs)`);
