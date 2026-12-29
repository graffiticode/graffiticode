// I4 (docs/i4-rollout-plan.md §4.1): every language's View ships
// @graffiticode/l0000-view 0.6.2 or later, the first with the attesting
// relay for both data and recompiles.
import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { MINIMUM, atLeast, caretFloor, languageViews, problems, viewResolution } from "../lib/view-lockfiles.js";

const LANGUAGES = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "languages");

// The 18 directories the plan names (l0003…l0187, l0176 included), and L0189, added since.
const EXPECTED = ["l0003", "l0010", "l0013", "l0014", "l0174", "l0175", "l0176", "l0177", "l0178", "l0179",
  "l0180", "l0181", "l0182", "l0183", "l0184", "l0185", "l0186", "l0187", "l0189"];

test("every language View declares and locks l0000-view 0.6.2 or later", () => {
  const views = languageViews(LANGUAGES);
  for (const lang of EXPECTED) assert.ok(views.some(v => v.lang === lang), `${lang}'s View is found`);
  const failing = views.map(v => [v.lang, problems(v)]).filter(([, p]) => p.length > 0);
  assert.deepEqual(failing, [], `below ${MINIMUM}: ${failing.map(([l, p]) => `${l}: ${p.join("; ")}`).join(" | ")}`);
});

test("l0175's legacy root dependency doesn't reach its View", () => {
  const l0175 = languageViews(LANGUAGES).find(v => v.lang === "l0175");
  // Its root still declares ^0.1.1 (0.1.5); the View resolves its own copy.
  assert.equal(l0175.resolution.from, "nested");
  assert.ok(atLeast(l0175.resolution.version));
});

test("versions and ranges compare as published semver", () => {
  assert.equal(atLeast("0.6.2"), true);
  assert.equal(atLeast("0.6.10"), true);
  assert.equal(atLeast("0.7.0"), true);
  assert.equal(atLeast("1.0.0"), true);
  assert.equal(atLeast("0.6.1"), false);
  assert.equal(atLeast("0.6.0"), false);
  assert.equal(atLeast("0.1.5"), false);
  assert.equal(atLeast("0.6.2-rc.1"), false);
  assert.equal(atLeast(undefined), false);
  assert.equal(caretFloor("^0.6.2"), "0.6.2");
  assert.equal(caretFloor("~0.6.2"), null);
  assert.equal(caretFloor("*"), null);
});

test("a View below 0.6.2, by range or by lockfile, is reported", () => {
  const lock = v => ({ packages: { "node_modules/@graffiticode/l0000-view": { version: v } } });
  assert.deepEqual(problems({ range: "^0.6.2", resolution: viewResolution(lock("0.6.2")) }), []);
  assert.equal(problems({ range: "^0.6.0", resolution: viewResolution(lock("0.6.2")) }).length, 1);
  assert.equal(problems({ range: "^0.6.2", resolution: viewResolution(lock("0.6.0")) }).length, 1);
  assert.equal(problems({ range: "^0.6.2", resolution: null }).length, 1);
  assert.equal(problems({ range: "^0.6.2", resolution: { version: "0.6.2", link: true, from: "hoisted" } }).length, 1);
  // The View's nested copy wins over the root's.
  const both = { packages: { "node_modules/@graffiticode/l0000-view": { version: "0.1.5" }, "packages/view/node_modules/@graffiticode/l0000-view": { version: "0.6.2" } } };
  assert.deepEqual(viewResolution(both), { version: "0.6.2", resolved: null, link: false, from: "nested" });
});
