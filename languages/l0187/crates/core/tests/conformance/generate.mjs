// SPDX-License-Identifier: MIT
//
// Regenerates the fixtures the TypeScript mirror (packages/core) and the Rust L0187 share
// (docs/l0187-typescript-mirror-plan.md):
//
//   profile.json   the profile constants, printed by the Rust's test-path example
//                  (`cargo run --example profile`); the mirror reads them, tests/profile.rs
//                  checks they are current. Not written by `emit`, so a mirror fixture can never
//                  fail the release image's `emit --check`.
//
// Phase 1 has no compiled fixtures yet; later phases add cases.json, measure.json and
// verdicts.json here, from the mirror. Needs `npm run mirror:install` (the mirror is its own npm
// project, not a workspace) and cargo; `npm run rust:fixtures` builds the mirror first.
import { execFileSync } from "child_process";
import { writeFileSync } from "fs";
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
