#!/usr/bin/env node
// The C7 drive (docs/c7-l0000-interpreter-plan.md §6, §11 B; scripts/lib/c7-drive.js).
// Running it is a production drive that needs its own approval.
//
//   node scripts/c7-drive.js --off <production revision URL> --on <c7-on tag URL> \
//     --off-revision <name> --on-revision <name> [--project graffiticode] [--out <file>]
//
// As the verify account (Secret Manager `verify-api-key`, exchanged at the api's AUTH_URL),
// on synthetic tasks only. Reads: the api's `stage` log records for the two revisions in the
// drive's window (counts of cache miss/hit, two queries), and the isolation chains' own
// compile documents by id with a field mask. Writes the result (counts and latencies only)
// to --out and prints it. Exits non-zero on any budget refusal, mismatch or failed check.

import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { initializeApp, applicationDefault } from "firebase-admin/app";
import { getFirestore } from "firebase-admin/firestore";
import { runDrive } from "./lib/c7-drive.js";

const run = promisify(execFile);
const args = process.argv.slice(2);
const flag = name => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const fail = message => {
  console.error(message);
  process.exit(2);
};
const project = flag("--project") ?? "graffiticode";
const off = flag("--off");
const on = flag("--on");
const offRevision = flag("--off-revision");
const onRevision = flag("--on-revision");
if (!off || !on || !offRevision || !onRevision) fail("usage: c7-drive.js --off <url> --on <url> --off-revision <name> --on-revision <name>");

const ROOT = new URL("..", import.meta.url).pathname;
const deploy = JSON.parse(await readFile(path.join(ROOT, "deploy.json"), "utf8")).services;
const authUrl = deploy.api.env.AUTH_URL;
const out = flag("--out") ?? path.join(ROOT, ".gc-deploy", "evidence", `c7-drive-${new Date().toISOString().slice(0, 10)}.json`);
const cases = JSON.parse(await readFile(path.join(ROOT, "languages/l0179/crates/core/tests/conformance/cases.json"), "utf8"));
const item = cases.find(c => !c.data && c.expect && JSON.stringify(c.ast).length < 600 && !JSON.stringify(c.expect).includes("error"))?.ast;
if (!item) fail("no L0179 fixture in the corpus");

// One key exchange (the budget's `auth` line allows five across the drive's processes).
const { stdout: key } = await run("gcloud", ["secrets", "versions", "access", "latest", "--secret=verify-api-key", `--project=${project}`], { encoding: "utf8" });
const authRes = await fetch(new URL("/authenticate/api-key", authUrl), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ token: key.trim() }) });
const token = (await authRes.json())?.data?.accessToken;
if (!token) fail(`the verify key exchange answered ${authRes.status}`);

const startedAt = new Date().toISOString();
const bases = { off, on };
const http = async ({ tag, method, path: p, body }) => {
  const t0 = Date.now();
  const r = await fetch(new URL(p, bases[tag]), { method, headers: { "content-type": "application/json", authorization: token }, ...(body ? { body: JSON.stringify(body) } : {}) });
  const json = await r.json().catch(() => null);
  return { status: r.status, json, ms: Date.now() - t0 };
};
const stageCounts = async ({ tag }) => {
  const revision = tag === "off" ? offRevision : onRevision;
  const filter = `resource.type="cloud_run_revision" AND resource.labels.service_name="api" AND resource.labels.revision_name="${revision}" AND textPayload:"stage {" AND textPayload:"\\"run\\":\\"interpret\\"" AND timestamp>="${startedAt}"`;
  const { stdout } = await run("gcloud", ["logging", "read", filter, `--project=${project}`, "--format=value(textPayload)", "--limit=50000"], { encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
  const counts = { miss: 0, hit: 0, other: 0 };
  for (const line of stdout.split("\n")) {
    const m = /"cache":"(hit|miss|skip)"/.exec(line);
    if (!line.trim()) continue;
    if (m?.[1] === "hit") counts.hit += 1;
    else if (m?.[1] === "miss") counts.miss += 1;
    else counts.other += 1;
  }
  return counts;
};
const db = getFirestore(initializeApp({ credential: applicationDefault(), projectId: project }));
const isolationDocs = async ids => {
  if (!ids.length) return [];
  const refs = ids.flatMap(id => [db.doc(`compiles/${id}@L0000=rust-1`), db.doc(`compiles/${id}@L0000=interp-1`)]);
  const docs = await db.getAll(...refs, { fieldMask: ["count"] });
  return ids.map((_, i) => ({ rust1: docs[2 * i].exists, interp1: docs[2 * i + 1].exists }));
};

let result;
try {
  result = { ok: true, ...(await runDrive({ io: { http, stageCounts, isolationDocs }, item })) };
} catch (e) {
  result = { ok: false, failure: `${e.name}: ${e.message}` };
}
await mkdir(path.dirname(out), { recursive: true });
await writeFile(out, `${JSON.stringify({ project, startedAt, offRevision, onRevision, ...result }, null, 2)}\n`);
console.log(JSON.stringify({ project, startedAt, offRevision, onRevision, ...result }, null, 2));
process.exit(result.ok ? 0 : 1);
