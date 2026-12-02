// One bounded run of L0182's pre-release compatibility report (src/l0182-compat-run.js).
//
//   Count (aggregation queries only):
//     node packages/api/tools/l0182-compat-run.js count --project P --database "(default)" \
//       --impersonate ACCOUNT --out DIR --production-read-approved
//   Full read (both caps required; records stream into the report, never to disk):
//     node packages/api/tools/l0182-compat-run.js full --project P --database "(default)" \
//       --impersonate ACCOUNT --out DIR --max-tasks N --max-compiles M --deadline-minutes 30 \
//       --compat-bin languages/l0182/target/release/l0182-compat --production-read-approved
//
// Against the emulator (FIRESTORE_EMULATOR_HOST), the project must be a demo- project and nothing
// is impersonated. A real project is read only as the impersonated account, and only with
// --production-read-approved, since each production read is separately approved. Exit status:
// 0 complete; 1 incomplete or failed (see the stats file); 2 refused before reading.
import { compatFirestore, CompatCredentialError } from "../src/l0182-compat-firestore.js";
import { CompatIncompleteError, CompatRunError, runCount, runFull, wholeNumber } from "../src/l0182-compat-run.js";

const argv = process.argv.slice(2);
const mode = argv[0];
const flag = name => argv.includes(name);
const value = name => {
  const i = argv.indexOf(name);
  return i >= 0 && i + 1 < argv.length ? argv[i + 1] : undefined;
};
// A whole number argument: a safe integer in range (never a long digit string that becomes
// Infinity and defeats the bound).
const whole = (name, range) => wholeNumber(name, value(name), range);
// Caps up to a billion documents; a deadline from 1 minute to 24 hours.
const CAP = { min: 0, max: 1_000_000_000 };
const MINUTES = { min: 1, max: 24 * 60 };
const log = line => console.error(line);

const main = async () => {
  if (mode !== "count" && mode !== "full") throw new CompatRunError("the first argument is count or full");
  if (!process.env.FIRESTORE_EMULATOR_HOST && !flag("--production-read-approved")) {
    throw new CompatRunError("not the emulator; reading a real project needs --production-read-approved");
  }
  // Every argument is checked before any credential is touched or anything read.
  const deadlineAt = Date.now() + whole("--deadline-minutes", MINUTES) * 60_000;
  if (!Number.isSafeInteger(deadlineAt)) throw new CompatRunError("--deadline-minutes gives no valid deadline");
  const out = value("--out");
  const limits = mode === "count"
    ? { deadlineAt }
    : { maxTasks: whole("--max-tasks", CAP), maxCompiles: whole("--max-compiles", CAP), deadlineAt };
  const bin = value("--compat-bin");
  if (mode === "full" && !bin) throw new CompatRunError("--compat-bin must name the l0182-compat binary");
  const { db, principal } = await compatFirestore({ project: value("--project"), database: value("--database"), impersonate: value("--impersonate") });
  log(`l0182-compat-run: ${mode} as ${principal}`);
  if (mode === "count") return runCount({ db, out, limits, log });
  return runFull({ db, out, bin, limits, log });
};

main().then(
  () => process.exit(0),
  err => {
    // Fixed messages only (these errors carry nothing but): never another error's own detail.
    const known = err instanceof CompatCredentialError || err instanceof CompatRunError || err instanceof CompatIncompleteError;
    log(`l0182-compat-run: ${known ? err.message : `failed (${err?.code ?? err?.name ?? "unknown"})`}`);
    // Refused before reading: 2. Reading began and didn't finish, or anything else: 1.
    process.exit(err instanceof CompatCredentialError || err instanceof CompatRunError ? 2 : 1);
  }
);
