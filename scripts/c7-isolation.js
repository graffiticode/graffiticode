#!/usr/bin/env node
// The C7 isolation-only run (docs/c7-l0000-interpreter-plan.md §6; scripts/lib/c7-drive.js
// runIsolation): the drive's cache-isolation check alone, against an unchanged candidate,
// within ISOLATION_BUDGET (60 fresh chains: 50 posts and 180 comparison requests, 230 api
// requests; at most 60 involving L0002, 60 verification documents, one key exchange).
// Running it is a production run that needs its own approval.
//
//   node scripts/c7-isolation.js --off <production URL> --on <c7-on tag URL> [--project graffiticode] [--out <file>]
//
// As the verify account (Secret Manager `verify-api-key`, exchanged at the api's AUTH_URL),
// on synthetic tasks only. Every operation (the key read, the exchange, each request and its
// body, the isolation documents) runs under the drive's one deadline. Writes the result
// (counts and latencies only) to --out and prints it. Exits non-zero on any budget refusal,
// failed reply, unattributable sample, failed gate, failed isolation check or the deadline.

import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { initializeApp, applicationDefault } from "firebase-admin/app";
import { getFirestore } from "firebase-admin/firestore";
import { runIsolation, selectL0179Fixture } from "./lib/c7-drive.js";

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
const bases = { off: flag("--off"), on: flag("--on") };
if (!bases.off || !bases.on) fail("usage: c7-isolation.js --off <url> --on <url>");

const ROOT = new URL("..", import.meta.url).pathname;
const deploy = JSON.parse(await readFile(path.join(ROOT, "deploy.json"), "utf8")).services;
const authUrl = deploy.api.env.AUTH_URL;
const out = flag("--out") ?? path.join(ROOT, ".gc-deploy", "evidence", `c7-isolation-${new Date().toISOString().slice(0, 10)}.json`);
const fixture = selectL0179Fixture(JSON.parse(await readFile(path.join(ROOT, "languages/l0179/crates/core/tests/conformance/cases.json"), "utf8")));
if (!fixture) fail("no L0179 fixture in the corpus");

const authenticate = async ({ signal }) => {
  const { stdout } = await run("gcloud", ["secrets", "versions", "access", "latest", "--secret=verify-api-key", `--project=${project}`], { encoding: "utf8", signal });
  const r = await fetch(new URL("/authenticate/api-key", authUrl), { method: "POST", signal, headers: { "content-type": "application/json" }, body: JSON.stringify({ token: stdout.trim() }) });
  const token = (await r.json())?.data?.accessToken;
  if (!token) throw new Error(`the verify key exchange answered ${r.status}`);
  return token;
};
// The signal bounds the request and its body read alike.
const http = async ({ tag, method, path: p, body, token, signal }) => {
  const t0 = Date.now();
  const r = await fetch(new URL(p, bases[tag]), { method, signal, headers: { "content-type": "application/json", authorization: token }, ...(body ? { body: JSON.stringify(body) } : {}) });
  const json = await r.json().catch(() => null);
  return { status: r.status, json, ms: Date.now() - t0 };
};
const db = getFirestore(initializeApp({ credential: applicationDefault(), projectId: project }));
// Two documents per chain, `count` only. (The drive abandons this read at its deadline.)
const isolationDocs = async ids => {
  if (!ids.length) return [];
  const refs = ids.flatMap(id => [db.doc(`compiles/${id}@L0000=rust-1`), db.doc(`compiles/${id}@L0000=interp-1`)]);
  const docs = await db.getAll(...refs, { fieldMask: ["count"] });
  return ids.map((_, i) => ({ rust1: docs[2 * i].exists, interp1: docs[2 * i + 1].exists }));
};

const startedAt = new Date().toISOString();
let result;
try {
  result = { ok: true, ...(await runIsolation({ io: { authenticate, http, isolationDocs }, fixture })) };
} catch (e) {
  // Counts only: the failure, how far it got, and the budget it used.
  result = { ok: false, failure: `${e.name}: ${e.message}`, ...(e.progress ? { progress: e.progress } : {}) };
}
const report = { project, startedAt, ...result };
await mkdir(path.dirname(out), { recursive: true });
await writeFile(out, `${JSON.stringify(report, null, 2)}\n`);
console.log(JSON.stringify(report, null, 2));
// Reads the deadline abandoned may still be pending: stop here.
process.exit(result.ok ? 0 : 1);
