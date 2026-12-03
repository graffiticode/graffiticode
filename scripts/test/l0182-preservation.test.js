// L0182's static preservation (languages/l0182/crates/core/src/preserve.rs).
// - Its keys must be the same bytes in Rust and JavaScript: the program key is
//   @graffiticode/common/canonical's canonicalDigest of the stored program, and
//   the identity key is SHA-256 of "<survey>\n<session>". The Rust tests check
//   the same vectors file.
// - Its lock (crates/core/preservation.lock.json) names the generation a
//   manifest ships under. With a manifest, the API must be configured with that
//   generation, so a manifest change can't reach production under a generation
//   whose caches hold another manifest's versions. With no manifest there is
//   nothing to bind: the API's generation moves independently (the interpreter
//   activation's interp-1, for one), but may not carry a manifest label.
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

const MANIFEST_LABEL = /-p[0-9a-f]{8}$/;

// What the API's COMPILE_GENERATION_L0182 must be for a lock: the lock's own
// label with a manifest; with none, any generation that claims no manifest.
export const generationProblem = (lock, apiGeneration) => {
  if (lock.schema !== 1) return "the lock's schema must be 1";
  if (!(lock.manifest === null || /^[0-9a-f]{64}$/.test(lock.manifest))) return "the lock's manifest must be a full SHA-256 or null";
  if (typeof apiGeneration !== "string" || !apiGeneration) return "the API must name an L0182 generation";
  if (lock.manifest) {
    if (!lock.generation.endsWith(`-p${lock.manifest.slice(0, 8)}`)) return "the lock's label must name its manifest";
    if (apiGeneration !== lock.generation) return `with a manifest, the API must run L0182 under the lock's generation ${lock.generation}`;
    return null;
  }
  if (MANIFEST_LABEL.test(lock.generation)) return "no manifest, no manifest label in the lock";
  if (MANIFEST_LABEL.test(apiGeneration)) return "no manifest, so the API's generation may not carry a manifest label";
  return null;
};

test("the API runs L0182 under a generation the preservation lock allows", () => {
  assert.equal(generationProblem(lock, deploy.services.api.env.COMPILE_GENERATION_L0182), null);
});

test("a real manifest binds the API's generation strictly; an empty one does not", () => {
  const digest = "0123456789abcdef".repeat(4);
  const withManifest = { schema: 1, generation: "interp-2-p01234567", manifest: digest };
  assert.equal(generationProblem(withManifest, "interp-2-p01234567"), null);
  assert.match(generationProblem(withManifest, "interp-1"), /lock's generation/);
  assert.match(generationProblem(withManifest, "rust-1"), /lock's generation/);
  assert.match(generationProblem({ ...withManifest, generation: "interp-2-pffffffff" }, "interp-2-pffffffff"), /label must name/);
  const empty = { schema: 1, generation: "rust-1", manifest: null };
  assert.equal(generationProblem(empty, "rust-1"), null);
  assert.equal(generationProblem(empty, "interp-1"), null);
  assert.match(generationProblem(empty, "interp-1-p01234567"), /may not carry a manifest label/);
  assert.match(generationProblem({ ...empty, generation: "rust-1-p01234567" }, "rust-1"), /no manifest label in the lock/);
  assert.match(generationProblem(empty, ""), /must name/);
  assert.match(generationProblem(empty, undefined), /must name/);
  assert.match(generationProblem({ ...empty, manifest: "abc" }, "interp-1"), /full SHA-256/);
});
