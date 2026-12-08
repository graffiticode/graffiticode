#!/usr/bin/env node
// Re-judge a saved C7 drive report's latency gates offline (scripts/lib/c7-drive.js,
// evaluateGatesFromReport), under the gates as they now stand. Reads only the report: its
// latency stats and warm hit counts, from `latency`/`warmHitRates` or, for a drive that
// stopped at its gates, `progress.latency`/`progress.warmHitRates`. No requests.
//
//   node scripts/c7-gates.js <report.json>
import { readFile } from "node:fs/promises";
import { GATES, evaluateGatesFromReport } from "./lib/c7-drive.js";

const file = process.argv[2];
if (!file) {
  console.error("usage: c7-gates.js <report.json>");
  process.exit(2);
}
const report = JSON.parse(await readFile(file, "utf8"));
const latency = report.latency ?? report.progress?.latency;
const warmHitRates = report.warmHitRates ?? report.progress?.warmHitRates;
if (!latency || !warmHitRates) {
  console.error("the report has no latency stats or warm hit counts");
  process.exit(2);
}
const failures = evaluateGatesFromReport({ latency, warmHitRates });
console.log(JSON.stringify({ gates: GATES, exemptRule: `p95(on) <= ${1 + GATES.exemptTolerance} x p95(off), same warm hit rate`, passed: failures.length === 0, failures }, null, 2));
process.exit(failures.length ? 1 : 0);
