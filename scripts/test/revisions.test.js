import test from "node:test";
import assert from "node:assert/strict";
import { parse, serviceExists } from "../revisions.js";

// The retirement flow itself is tested against the Firestore emulator
// (packages/policy/src/revisions.spec.ts); these are the operator's options.
test("retire takes a release and at most one mode; status takes a service", () => {
  assert.deepEqual(parse(["status", "l0176"]), { command: "status", service: "l0176", release: null, confirmUnrecoverable: false, resume: false, cancel: false, serviceDeleted: false });
  assert.equal(parse(["retire", "l0176", "--release", "rmux-1a2b3c"]).release, "rmux-1a2b3c");
  assert.equal(parse(["retire", "l0176", "--release", "r1", "--confirm-unrecoverable"]).confirmUnrecoverable, true);
  assert.equal(parse(["retire", "l0176", "--release", "r1", "--resume", "--confirm-unrecoverable"]).resume, true);
  assert.equal(parse(["retire", "l0176", "--release", "r1", "--cancel"]).cancel, true);
  assert.throws(() => parse(["retire", "l0176"]), /requires --release/);
  assert.throws(() => parse(["retire", "l0176", "--release", "r1", "--cancel", "--resume"]), /stands alone/);
  assert.throws(() => parse(["retire", "l0176", "--release", "R1!"]), /unknown or incomplete/);
  assert.throws(() => parse(["drop", "l0176"]), /usage/);
  assert.throws(() => parse(["retire"]), /usage/);
});

test("--service-deleted is parsed, alone or with --confirm-unrecoverable", () => {
  assert.equal(parse(["retire", "l0176", "--release", "rmvv31tuj-fa4690", "--service-deleted"]).serviceDeleted, true);
  const both = parse(["retire", "l0176", "--release", "rmvv31tuj-fa4690", "--service-deleted", "--confirm-unrecoverable"]);
  assert.equal(both.serviceDeleted && both.confirmUnrecoverable, true);
  assert.equal(parse(["retire", "l0176", "--release", "rmvv31tuj-fa4690"]).serviceDeleted, false);
});

test("serviceExists: only Cloud Run's not-found counts as deleted", () => {
  assert.equal(serviceExists(() => "{}"), true);
  const fail = (stderr) => () => { const e = new Error("Command failed"); e.stderr = stderr; throw e; };
  assert.equal(serviceExists(fail("ERROR: (gcloud.run.services.describe) Cannot find service [l0176]")), false);
  assert.throws(() => serviceExists(fail("ERROR: (gcloud.auth) You do not currently have an active account selected.")), /Command failed/);
  assert.throws(() => serviceExists(fail("ERROR: network unreachable")), /Command failed/);
});
