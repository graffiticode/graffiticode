#!/usr/bin/env node
// The C7 inventory (docs/c7-l0000-interpreter-plan.md §5a; scripts/lib/c7-inventory.js):
// how L0000 is used in production, as counts only. Read-only, and bounded: the caps and
// the deadline are the plan's, and a source that reaches one is reported as truncated.
// Running it is a production read that needs its own approval.
//
//   node scripts/c7-inventory.js [--days 30] [--project graffiticode] [--region us-central1] [--out <file>]
//
// Reads, with the operator's application-default credentials and field masks: api's
// `compiles` (name and count, never data) and `tasks` (lang; code for L0000 tasks only,
// classified in memory and never written), Policy's `commands` (status and admitted stages)
// and `plans` (counts), and the l0000/l0000r revision names (gcloud, metadata). No request
// logs. Writes the counts to --out (default .gc-deploy/inventory/c7-inventory-<date>.json)
// and prints them.

import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { initializeApp, applicationDefault } from "firebase-admin/app";
import { getFirestore } from "firebase-admin/firestore";
import { DEFAULT_WINDOW_DAYS, firestoreReads, runInventory } from "./lib/c7-inventory.js";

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
const region = flag("--region") ?? "us-central1";
const days = flag("--days") ? Number(flag("--days")) : DEFAULT_WINDOW_DAYS;
if (!(Number.isInteger(days) && days > 0 && days <= 30)) fail("--days must be a whole number from 1 to 30");

const ROOT = new URL("..", import.meta.url).pathname;
const deploy = JSON.parse(await readFile(path.join(ROOT, "deploy.json"), "utf8")).services;
const policyDatabase = deploy.policy?.env?.POLICY_FIRESTORE_DB;
if (!policyDatabase) fail("deploy.json names no POLICY_FIRESTORE_DB for policy");
const out = flag("--out") ?? path.join(ROOT, ".gc-deploy", "inventory", `c7-inventory-${new Date().toISOString().slice(0, 10)}.json`);

// The revision names (metadata only), each listing a child process the
// deadline's signal kills, and never longer than two minutes.
const run = promisify(execFile);
const revisions = async ({ signal }) => {
  const out = [];
  // The TypeScript l0000 was retired (A7, 2026-12-22); its revisions went with it.
  for (const service of ["l0000r"]) {
    const { stdout } = await run("gcloud", ["run", "revisions", "list", `--service=${service}`, `--region=${region}`, `--project=${project}`, "--format=value(metadata.name)"], { encoding: "utf8", signal, timeout: 120_000 });
    out.push(...stdout.split("\n").map(s => s.trim()).filter(Boolean).map(name => ({ service, name })));
  }
  return out;
};

const app = initializeApp({ credential: applicationDefault(), projectId: project });
const result = await runInventory({
  reads: firestoreReads({ apiDb: getFirestore(app), policyDb: getFirestore(app, policyDatabase), revisions }),
  windowDays: days,
});
await mkdir(path.dirname(out), { recursive: true });
await writeFile(out, `${JSON.stringify({ project, ...result }, null, 2)}\n`);
console.log(JSON.stringify({ project, ...result }, null, 2));
console.log(`written to ${out}`);
// Reads the deadline abandoned may still be pending: stop here.
process.exit(0);
