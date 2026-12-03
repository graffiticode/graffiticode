// L0182's static preservation (languages/l0182/crates/core/src/preserve.rs).
// - Its keys must be the same bytes in Rust and JavaScript: the program key is
//   @graffiticode/common/canonical's canonicalDigest of the stored program, and
//   the identity key is SHA-256 of "<survey>\n<session>". The Rust tests check
//   the same vectors file.
// - Its lock (crates/core/preservation.lock.json) names the generation a
//   manifest ships under; the API must be configured with that generation, so a
//   manifest change can't reach production under a generation whose caches hold
//   another manifest's versions.
import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { canonicalDigest, canonicalJSON } from "@graffiticode/common/canonical";

const read = path => JSON.parse(readFileSync(new URL(`../../${path}`, import.meta.url), "utf8"));
const vectors = read("languages/l0182/crates/core/tests/preservation-vectors.json");
const lock = read("languages/l0182/crates/core/preservation.lock.json");
const deploy = read("deploy.json");

test("program keys are common's canonical digest of the stored program", () => {
  assert.ok(vectors.programs.length >= 5);
  for (const { name, program, canonical, programKey } of vectors.programs) {
    assert.equal(canonicalJSON(program), canonical, name);
    assert.equal(canonicalDigest(program), programKey, name);
  }
});

test("identity keys are SHA-256 of survey, newline, session", () => {
  assert.ok(vectors.identities.length >= 4);
  for (const { survey, session, identityKey } of vectors.identities) {
    assert.equal(createHash("sha256").update(`${survey}\n${session}`).digest("hex"), identityKey);
  }
});

test("the API runs L0182 under the generation the preservation lock names", () => {
  assert.equal(lock.schema, 1);
  assert.ok(lock.manifest === null || /^[0-9a-f]{64}$/.test(lock.manifest), "a full SHA-256 or null");
  if (lock.manifest) assert.ok(lock.generation.endsWith(`-p${lock.manifest.slice(0, 8)}`), "the label names the manifest");
  else assert.ok(!/-p[0-9a-f]{8}$/.test(lock.generation), "no manifest, no manifest label");
  assert.equal(deploy.services.api.env.COMPILE_GENERATION_L0182, lock.generation);
});
