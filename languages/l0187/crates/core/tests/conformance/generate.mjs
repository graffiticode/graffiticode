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
//   negatives.json the validator's rejection cases, written by the Rust's own tests/validate.rs
//                  (run with L0187_NEGATIVES set): `{"test", "n", "program", "check",
//                  "candidate"}`, sorted by test. Rust-written, like profile.json, and checked
//                  current only by the differential; the mirror's suite must reject each
//                  candidate on the same check.
//   verdicts.json  the mirror's validator on the board the current Rust compiles for every
//                  program that compiles (`cargo run --example boards`, to a temporary file):
//                  `{"name", "checks": [{"name", "scope", "required", "status"}]}`. If the
//                  mirror rejects a board the Rust accepted, this script exits 1 naming the
//                  program and the failed checks (the differential's GEN-FAIL).
//                  tests/verdicts.rs compares the Rust validator's report with it.
//
// The mirror is loaded from its build (packages/core/dist), never from the Rust. Needs
// `npm run mirror:install` (the mirror is its own npm project, not a workspace) and cargo;
// `npm run rust:fixtures` builds the mirror first.
import { execFileSync } from "child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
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

const { semantic, measured, validate } = await import(join(root, "packages/core/dist/index.js"));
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

const scratch = mkdtempSync(join(tmpdir(), "l0187-conformance-"));
try {
  const negDir = join(scratch, "negatives");
  execFileSync("mkdir", ["-p", negDir]);
  execFileSync("cargo", ["test", "-q", "--test", "validate"], {
    cwd: join(root, "crates/core"),
    env: { ...process.env, L0187_NEGATIVES: negDir },
    stdio: ["ignore", "ignore", "inherit"],
  });
  const negatives = readdirSync(negDir)
    .sort()
    .map((f) => readFileSync(join(negDir, f), "utf8").trim());
  writeFileSync(join(here, "negatives.json"), `[\n${negatives.join(",\n")}\n]\n`);
  console.log(`wrote crates/core/tests/conformance/negatives.json (${negatives.length} cases)`);

  const boardsPath = join(scratch, "boards.json");
  execFileSync("cargo", ["run", "-q", "--example", "boards", "--", boardsPath], {
    cwd: join(root, "crates/core"),
    stdio: ["ignore", "ignore", "inherit"],
  });
  const boards = JSON.parse(readFileSync(boardsPath, "utf8"));
  const asts = new Map(programs.map((p) => [p.name, p.ast]));
  const verdicts = [];
  const rejected = [];
  for (const { name, board } of boards) {
    const { board: declared } = await semantic(asts.get(name));
    const report = validate(declared, board);
    const checks = report.checks.map(({ name, scope, required, status }) => ({ name, scope, required, status }));
    if (!report.accepted) {
      const failed = report.checks.filter((c) => c.required && c.status !== "pass").map((c) => c.name);
      rejected.push(`${name}: ${failed.join(", ")}`);
    }
    verdicts.push(JSON.stringify({ name, checks }));
  }
  writeFileSync(join(here, "verdicts.json"), `[\n${verdicts.join(",\n")}\n]\n`);
  console.log(`wrote crates/core/tests/conformance/verdicts.json (${verdicts.length} boards)`);
  if (rejected.length > 0) {
    console.error(`the mirror's validator rejected ${rejected.length} board(s) the Rust accepted:\n  ${rejected.join("\n  ")}`);
    process.exitCode = 1;
  }
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
