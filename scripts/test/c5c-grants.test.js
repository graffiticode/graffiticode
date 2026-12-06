// C5c (scripts/lib/c5c-grants.js, scripts/c5c/old-bucket-grants.js): the old
// bucket's grants to both L0013 accounts, removed in one etag-protected edit.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { grantsCheck, L0013_ACCOUNTS, removeOldBucketGrants } from "../lib/c5c-grants.js";

// The old bucket's policy as read live on 2026-12-06 (etag CAQ=).
const OLD = {
  etag: "CAQ=",
  bindings: [
    { role: "roles/storage.admin", members: ["serviceAccount:firebase-storage@system.gserviceaccount.com"] },
    { role: "roles/storage.legacyBucketOwner", members: ["projectEditor:graffiticode", "projectOwner:graffiticode"] },
    { role: "roles/storage.legacyBucketReader", members: ["projectViewer:graffiticode"] },
    { role: "roles/storage.objectAdmin", members: [...L0013_ACCOUNTS] },
  ],
};
const NEW = {
  etag: "CAI=",
  bindings: [
    { role: "roles/storage.legacyBucketOwner", members: ["projectOwner:graffiticode"] },
    { role: "roles/storage.legacyObjectOwner", members: ["projectOwner:graffiticode"] },
    { role: "roles/storage.legacyObjectReader", members: ["allUsers"] },
    { role: "roles/storage.objectUser", members: ["serviceAccount:broker-run@graffiticode.iam.gserviceaccount.com"] },
  ],
};

test("the edit drops exactly objectAdmin's two L0013 members, keeps the etag and every other binding", () => {
  const next = removeOldBucketGrants(OLD);
  assert.equal(next.etag, "CAQ=");
  assert.deepEqual(next.bindings, OLD.bindings.slice(0, 3));
  assert.equal(grantsCheck({ old: next, new: NEW }).ok, true);
});

test("the edit keeps any other member of the objectAdmin binding", () => {
  const other = "serviceAccount:someone@graffiticode.iam.gserviceaccount.com";
  const withOther = { ...OLD, bindings: [...OLD.bindings.slice(0, 3), { role: "roles/storage.objectAdmin", members: [...L0013_ACCOUNTS, other] }] };
  assert.deepEqual(removeOldBucketGrants(withOther).bindings.at(-1), { role: "roles/storage.objectAdmin", members: [other] });
});

test("the edit refuses: no etag, already applied, one account missing, another role, a condition", () => {
  assert.throws(() => removeOldBucketGrants({ ...OLD, etag: undefined }), /etag/);
  assert.throws(() => removeOldBucketGrants(removeOldBucketGrants(OLD)), /expected one/);
  assert.throws(() => removeOldBucketGrants({ ...OLD, bindings: [...OLD.bindings.slice(0, 3), { role: "roles/storage.objectAdmin", members: [L0013_ACCOUNTS[0]] }] }), /already applied, or changed/);
  assert.throws(() => removeOldBucketGrants({ ...OLD, bindings: [...OLD.bindings, { role: "roles/storage.objectViewer", members: [L0013_ACCOUNTS[1]] }] }), /also holds roles\/storage\.objectViewer/);
  assert.throws(() => removeOldBucketGrants({ ...OLD, bindings: [...OLD.bindings, { role: "roles/storage.objectViewer", members: ["allUsers"], condition: { title: "x" } }] }), /conditional/);
});

test("the check fails while either bucket names an L0013 account", () => {
  const today = grantsCheck({ "graffiticode.appspot.com": OLD, "graffiticode-thumbnails": NEW });
  assert.equal(today.ok, false);
  assert.equal(today.problems.length, 2);
  const onNew = grantsCheck({ old: removeOldBucketGrants(OLD), new: { ...NEW, bindings: [...NEW.bindings, { role: "roles/storage.objectViewer", members: [L0013_ACCOUNTS[0]] }] } });
  assert.deepEqual(onNew.problems, [`new: ${L0013_ACCOUNTS[0]} holds roles/storage.objectViewer`]);
});

test("old-bucket-grants.js: edit prints the intended policy; check exits 1 until both buckets are clear", () => {
  const CLI = new URL("../c5c/old-bucket-grants.js", import.meta.url).pathname;
  const dir = mkdtempSync(join(tmpdir(), "c5c-"));
  const [oldFile, newFile, intended] = ["old.json", "new.json", "intended.json"].map(f => join(dir, f));
  writeFileSync(oldFile, JSON.stringify(OLD));
  writeFileSync(newFile, JSON.stringify(NEW));
  const out = execFileSync("node", [CLI, "edit", oldFile], { encoding: "utf8" });
  writeFileSync(intended, out);
  assert.deepEqual(JSON.parse(out).bindings.map(b => b.role), ["roles/storage.admin", "roles/storage.legacyBucketOwner", "roles/storage.legacyBucketReader"]);
  assert.throws(() => execFileSync("node", [CLI, "check", oldFile, newFile], { stdio: "pipe" }), e => e.status === 1);
  assert.equal(JSON.parse(execFileSync("node", [CLI, "check", intended, newFile], { encoding: "utf8" })).ok, true);
  assert.throws(() => execFileSync("node", [CLI, "edit"], { stdio: "pipe" }), e => e.status === 2);
});
