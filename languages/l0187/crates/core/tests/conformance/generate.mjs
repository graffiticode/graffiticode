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
//                  tests/doc-cases.json, in file order, evaluated by the mirror (stage S before
//                  resolution, phase 2): `{"name", "errors"}`, `errors` empty when evaluation
//                  passes, else each error's message, from, to, code and category, in that order.
//                  tests/conformance.rs compares the Rust's `evaluated(code)` with it.
//
// Later phases complete cases.json (resolution) and add measure.json and verdicts.json. The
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

const { evaluate } = await import(join(root, "packages/core/dist/index.js"));
const tests = join(root, "crates/core/tests");
const programs = [
  ...JSON.parse(readFileSync(join(tests, "cases.json"), "utf8")),
  ...JSON.parse(readFileSync(join(tests, "doc-cases.json"), "utf8")),
];
const lines = [];
for (const { name, ast } of programs) {
  const { errors } = await evaluate(ast);
  const fields = ["message", "from", "to", "code", "category"];
  const ordered = errors.map((e) => Object.fromEntries(fields.filter((k) => e[k] !== undefined).map((k) => [k, e[k]])));
  lines.push(JSON.stringify({ name, errors: ordered }));
}
writeFileSync(join(here, "cases.json"), `[\n${lines.join(",\n")}\n]\n`);
console.log(`wrote crates/core/tests/conformance/cases.json (${lines.length} programs)`);
