// SPDX-License-Identifier: MIT
//
// The release image's TransLaTeX (tools/, which the Rust server runs) and the mirror's
// (packages/core, which the conformance fixtures are generated with) are separate installs, so
// they could drift: a fixture would then expect one translator's output and production would give
// another's. Their lockfiles must pin the same versions.
//
//   node --test tools/worker-deps.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const locked = (file) => {
  const { packages } = JSON.parse(readFileSync(new URL(file, import.meta.url), "utf8"));
  return Object.fromEntries(
    Object.entries(packages)
      .filter(([k]) => /^node_modules\/@graffiticode\/(translatex|parselatex)$/.test(k))
      .map(([k, v]) => [k.slice(13), v.version]),
  );
};

test("the worker and the mirror lock the same TransLaTeX and ParseLaTeX", () => {
  const worker = locked("./package-lock.json");
  assert.ok(worker["@graffiticode/translatex"], "tools/package-lock.json locks @graffiticode/translatex");
  assert.deepEqual(worker, locked("../packages/core/package-lock.json"));
});
