// L0000's Rust kernel carries a generated copy of common's failure table and a
// copy of the shared public-error fixtures (error handling proposal, PR 2c;
// scripts/export-failure-table.js), because it can't import common. Each must
// equal what common gives now, so a reason, rule or fixture added there and
// not regenerated fails here instead of drifting.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { failureTable, TABLE_PATH, FIXTURES_PATH, FIXTURES_COPY_PATH } from "../export-failure-table.js";

const regenerate = "regenerate it: npm run build && node scripts/export-failure-table.js";

test("the kernel's failure table is common's", () => {
  assert.equal(readFileSync(TABLE_PATH, "utf8"), failureTable(), `languages/l0000/crates/core/src/failures.json is stale; ${regenerate}`);
});

test("the kernel's public-error fixtures are common's, byte for byte", () => {
  const shared = readFileSync(FIXTURES_PATH);
  assert.ok(JSON.parse(shared).cases.length >= 27);
  assert.ok(readFileSync(FIXTURES_COPY_PATH).equals(shared), `languages/l0000/crates/core/tests/fixtures/public-errors.json is stale; ${regenerate}`);
});
