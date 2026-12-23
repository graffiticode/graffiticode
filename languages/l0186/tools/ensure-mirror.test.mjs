import test from "node:test";
import assert from "node:assert/strict";
import { staleReason } from "./ensure-mirror.mjs";

const lock = {
  "": { name: "core" },
  "node_modules/@graffiticode/parser": { version: "1.11.2" },
  "node_modules/@rolldown/binding-android-arm64": { version: "1.5.1", optional: true },
};
const installed = { "node_modules/@graffiticode/parser": { version: "1.11.2" } };

test("a current install is left alone; other platforms' optional packages are not needed", () => {
  assert.equal(staleReason(lock, installed), null);
});
test("no install, a missing package, a wrong version or an extra package is stale", () => {
  assert.equal(staleReason(lock, null), "not installed");
  assert.match(staleReason(lock, {}), /parser missing/);
  assert.match(
    staleReason(lock, { "node_modules/@graffiticode/parser": { version: "1.11.1" } }),
    /1\.11\.1, lockfile 1\.11\.2/,
  );
  assert.match(
    staleReason(lock, { ...installed, "node_modules/x": { version: "1" } }),
    /x not in the lockfile/,
  );
});
