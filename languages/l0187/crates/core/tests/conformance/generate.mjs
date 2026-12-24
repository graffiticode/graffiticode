// SPDX-License-Identifier: MIT
//
// Regenerates the fixtures the TypeScript mirror (packages/core) and the Rust L0187 share
// (docs/l0187-typescript-mirror-plan.md):
//
//   profile.json   the profile constants, printed by the Rust's test-path example
//                  (`cargo run --example profile`); the mirror reads them, and the differential
//                  test checks they are current by regenerating them. No `cargo test` checks
//                  them and `emit` does not write them, so a mirror fixture can never fail the
//                  deploy's `cargo test --locked` or the release image's `emit --check`.
//   cases.json     every program in tests/cases.json, then every documented program in
//                  tests/doc-cases.json, in file order, through the mirror's stage S (evaluation
//                  and resolution, phase 3): `{"name", "errors"}` with each error's message, from,
//                  to, code and category, in that order, or `{"name", "board"}`, the semantic
//                  board (semantic-board.md). tests/conformance.rs compares the Rust's
//                  `semantic(code)` with it.
//
//   measure.json   the same programs through the mirror's stages R and M (phase 4): `{"name",
//                  "stage": "S"}` for a program stage S stops (its errors are in cases.json),
//                  `{"name", "errors"}` for one stopped by a resource or content limit, else
//                  `{"name", "measurement"}` (measurement.md). tests/measure.rs compares the
//                  Rust's `measured(code)` with it.
//
// Phase 5 adds verdicts.json. The
// mirror is loaded from its build (packages/core/dist), never from the Rust. Needs
// `npm run mirror:install` (the mirror is its own npm project, not a workspace) and cargo;
// `npm run rust:fixtures` builds the mirror first.
import { execFileSync } from "child_process";
import { readFileSync, writeFileSync } from "fs";
import { dirname, join } from "path";
import { fileURLToPath } from "url";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..", "..", "..", "..");

const profile = execFileSync("cargo", ["run", "-q", "--example", "profile"], {
  cwd: join(root, "crates/core"),
  encoding: "utf8",
  stdio: ["ignore", "pipe", "inherit"],
});
JSON.parse(profile);
writeFileSync(join(here, "profile.json"), profile);
console.log("wrote crates/core/tests/conformance/profile.json");

const { semantic, measured } = await import(join(root, "packages/core/dist/index.js"));
const tests = join(root, "crates/core/tests");
const programs = [
  ...JSON.parse(readFileSync(join(tests, "cases.json"), "utf8")),
  ...JSON.parse(readFileSync(join(tests, "doc-cases.json"), "utf8")),
];
const lines = [];
const measures = [];
const fields = ["message", "from", "to", "code", "category"];
const ordered = (errors) =>
  errors.map((e) => Object.fromEntries(fields.filter((k) => e[k] !== undefined).map((k) => [k, e[k]])));
for (const { name, ast } of programs) {
  const { errors, board } = await semantic(ast);
  if (errors.length > 0) {
    lines.push(JSON.stringify({ name, errors: ordered(errors) }));
    measures.push(JSON.stringify({ name, stage: "S" }));
  } else {
    lines.push(JSON.stringify({ name, board }));
    const m = await measured(ast);
    measures.push(
      JSON.stringify(m.errors.length > 0 ? { name, errors: ordered(m.errors) } : { name, measurement: m.measurement }),
    );
  }
}
writeFileSync(join(here, "cases.json"), `[\n${lines.join(",\n")}\n]\n`);
console.log(`wrote crates/core/tests/conformance/cases.json (${lines.length} programs)`);
writeFileSync(join(here, "measure.json"), `[\n${measures.join(",\n")}\n]\n`);
console.log(`wrote crates/core/tests/conformance/measure.json (${measures.length} programs)`);
