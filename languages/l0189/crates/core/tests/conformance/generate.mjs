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
//   inputs.json     every case in tests/inputs.json through the mirror's `resolved(ast, input)`,
//                   with the exact input given (its baseline built from the mirror's view of the
//                   baseline program): `{"name", "program", "input", "errors" | "view"}`.
//                   tests/conformance.rs compares the Rust's `resolved_with(code, input)` with it.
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

// inputs.json: every case in tests/inputs.json (a test program with an input, design §10–§11)
// through the mirror's `resolved(ast, input)`. A case's `baseline` names a program whose source
// graph (from the mirror's own resolved view) becomes the input's baseline, as the app passes it.
// Each line records the exact input given, so the Rust compares on the same bytes.
const byName = new Map(programs.map((p) => [p.name, p.ast]));
const inputLines = [];
for (const c of JSON.parse(readFileSync(join(tests, "inputs.json"), "utf8"))) {
  let input = c.input ?? {};
  if (c.baseline) {
    const { view: base } = await resolved(byName.get(c.baseline));
    input = { ...input, baseline: { taskId: `task:${c.baseline}`, snapshot: base.snapshot, nodes: base.nodes, edges: base.edges } };
  }
  const { errors, view } = await resolved(byName.get(c.program), input);
  inputLines.push(JSON.stringify(errors.length > 0 ? { name: c.name, program: c.program, input, errors: positioned(errors) } : { name: c.name, program: c.program, input, view }));
}
writeFileSync(join(here, "inputs.json"), `[\n${inputLines.join(",\n")}\n]\n`);
console.log(`wrote crates/core/tests/conformance/inputs.json (${inputLines.length} inputs)`);
