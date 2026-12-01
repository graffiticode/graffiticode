// Writes the L0182 compatibility report's records (src/l0182-compat-records.js), one JSON object
// per line, to standard output; pipe them to languages/l0182's `l0182-compat`:
//
//   node packages/api/tools/l0182-compat-records.js | l0182-compat > report.json
//
// Read-only. Against the emulator (FIRESTORE_EMULATOR_HOST) it runs as is; against any real
// project it refuses unless --production-read-approved is given, since reading production is a
// separately approved step.
import { compatRecords } from "../src/l0182-compat-records.js";

if (!process.env.FIRESTORE_EMULATOR_HOST && !process.argv.includes("--production-read-approved")) {
  console.error("l0182-compat-records: not the emulator; reading a real project needs --production-read-approved");
  process.exit(2);
}
const stats = {};
for await (const record of compatRecords({ stats })) {
  process.stdout.write(`${JSON.stringify(record)}\n`);
}
console.error(`l0182-compat-records: ${JSON.stringify(stats)}`);
