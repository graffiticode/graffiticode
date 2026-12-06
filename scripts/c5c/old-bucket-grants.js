#!/usr/bin/env node
// C5c at D4: remove both L0013 accounts' objectAdmin on the old thumbnails
// bucket (scripts/lib/c5c-grants.js), by one etag-protected
// read/modify/write; then check both buckets name neither account.
//
//   node scripts/c5c/old-bucket-grants.js edit  <old-bucket-policy.json>  > intended.json
//   node scripts/c5c/old-bucket-grants.js check <old-bucket-policy.json> <new-bucket-policy.json>
//                                               exits 1 if either names an L0013 account
import { readFileSync } from "node:fs";
import { grantsCheck, NEW_BUCKET, OLD_BUCKET, removeOldBucketGrants } from "../lib/c5c-grants.js";

const [command, ...files] = process.argv.slice(2);
const read = f => JSON.parse(readFileSync(f, "utf8"));
if (command === "edit" && files.length === 1) {
  process.stdout.write(`${JSON.stringify(removeOldBucketGrants(read(files[0])), null, 2)}\n`);
} else if (command === "check" && files.length === 2) {
  const result = grantsCheck({ [OLD_BUCKET]: read(files[0]), [NEW_BUCKET]: read(files[1]) });
  console.log(JSON.stringify(result, null, 2));
  if (!result.ok) process.exitCode = 1;
} else {
  console.error("usage: old-bucket-grants.js edit <old-policy.json> | check <old-policy.json> <new-policy.json>");
  process.exit(2);
}
