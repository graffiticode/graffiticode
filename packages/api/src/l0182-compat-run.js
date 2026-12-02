// One bounded run of L0182's pre-release compatibility report (docs/c4-identity-alternative.md
// §6.2): the count (aggregations only) or the full read, into a private output directory.
//
// - The full read streams the reader's records (l0182-compat-records.js) straight into the
//   report's process (languages/l0182 `l0182-compat`) over a pipe. Records are never written to
//   disk and never logged; on success the stream ends with the reader's end marker,
//   `{ end: true, records: n }`, and on any failure it ends WITHOUT it, so the report refuses to
//   write anything: a reader that failed part way never looks like a finished one.
// - Both reports (redacted and raw) come from that one input. They are written to temporary
//   names and published under their final names only after the reader and the report both
//   finished; a failure removes the temporary files.
// - The directory is mode 0700 (created so, or refused if it exists with any other mode), every
//   file is 0600, and an existing file is never overwritten: a run refuses before reading
//   anything if any of its final names exists.
// - Statistics are always written: `stats.json` (complete) on success, `stats.incomplete.json`
//   (complete: false, with the reason) on failure, which also exits nonzero.
// - Error text is fixed (CompatReadError, the report's own messages): no record, document id or
//   survey content reaches a log.

import { spawn } from "node:child_process";
import { closeSync, constants, existsSync, linkSync, mkdirSync, openSync, statSync, unlinkSync, writeSync } from "node:fs";
import { join } from "node:path";
import { CompatReadError, compatCounts, compatRecords } from "./l0182-compat-records.js";

export const FINAL = { report: "report.json", raw: "report-raw.json", stats: "stats.json", incomplete: "stats.incomplete.json", counts: "counts.json" };

// Refused before anything was read (arguments, the output directory).
export class CompatRunError extends Error {
  constructor(message) {
    super(message);
    this.name = "CompatRunError";
  }
}

// Reading began and didn't finish: the reason is fixed text, and the statistics say incomplete.
export class CompatIncompleteError extends Error {
  constructor(message) {
    super(message);
    this.name = "CompatIncompleteError";
  }
}

// The output directory, private: created 0700, or an existing one that is exactly 0700. Refuses
// if any of `names` (or their temporary forms) is already there.
export const prepareOut = (dir, names) => {
  if (typeof dir !== "string" || !dir) throw new CompatRunError("--out must name a directory");
  if (existsSync(dir)) {
    const st = statSync(dir);
    if (!st.isDirectory()) throw new CompatRunError("--out exists and is not a directory");
    if ((st.mode & 0o777) !== 0o700) throw new CompatRunError("--out must have mode 0700");
  } else {
    mkdirSync(dir, { mode: 0o700 });
    if ((statSync(dir).mode & 0o777) !== 0o700) throw new CompatRunError("--out couldn't be created with mode 0700");
  }
  for (const name of names) {
    for (const path of [join(dir, name), join(dir, `.${name}.partial`)]) {
      if (existsSync(path)) throw new CompatRunError(`${name} already exists in --out; a run never overwrites one`);
    }
  }
};

// A new file, 0600, refused if it exists.
const writeNew = (path, text) => {
  const fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
  try {
    writeSync(fd, text);
  } finally {
    closeSync(fd);
  }
};

// Moves a finished temporary file to its final name, refusing to replace one.
const publish = (tmp, final) => {
  linkSync(tmp, final);
  unlinkSync(tmp);
};

const reasonOf = err => (err instanceof CompatReadError || err instanceof CompatRunError || err instanceof CompatIncompleteError ? err.message : `internal error (${err?.code ?? err?.name ?? "unknown"})`);

// The count: aggregations only.
export async function runCount({ db, out, limits = {}, log = /** @param {string} _line */ _line => {} }) {
  prepareOut(out, [FINAL.counts]);
  const started = new Date().toISOString();
  let counts;
  try {
    counts = await compatCounts({ db, ...limits });
  } catch (err) {
    throw new CompatIncompleteError(reasonOf(err));
  }
  writeNew(join(out, FINAL.counts), `${JSON.stringify({ started, finished: new Date().toISOString(), ...counts }, null, 2)}\n`);
  log(`l0182-compat-run: counts ${JSON.stringify(counts)}`);
  return counts;
}

// The full read: records into the report's process, both reports published on success.
export async function runFull({ db, out, bin, limits = {}, pageSize = 200, log = /** @param {string} _line */ _line => {} }) {
  prepareOut(out, [FINAL.report, FINAL.raw, FINAL.stats, FINAL.incomplete]);
  const tmp = { report: join(out, `.${FINAL.report}.partial`), raw: join(out, `.${FINAL.raw}.partial`) };
  const stats = /** @type {Record<string, number>} */ ({});
  const started = new Date().toISOString();
  const child = spawn(bin, ["--out", tmp.report, "--raw-out", tmp.raw], { stdio: ["pipe", "ignore", "pipe"] });
  let childStderr = "";
  child.stderr.on("data", chunk => { if (childStderr.length < 4096) childStderr += chunk; });
  const exited = new Promise(resolve => child.on("close", code => resolve(code)));
  let stdinError = null;
  child.stdin.on("error", err => { stdinError = err; });
  const write = line => new Promise((resolve, reject) => {
    if (stdinError) return reject(new CompatIncompleteError("the report process stopped reading"));
    if (child.stdin.write(`${line}\n`)) return resolve();
    child.stdin.once("drain", resolve);
    child.stdin.once("error", () => reject(new CompatIncompleteError("the report process stopped reading")));
  });
  let failure = null;
  let records = 0;
  try {
    for await (const record of compatRecords({ db, pageSize, stats, ...limits })) {
      await write(JSON.stringify(record));
      records += 1;
    }
    await write(JSON.stringify({ end: true, records }));
  } catch (err) {
    failure = err;
  }
  // On failure the stream ends without the end marker: the report writes nothing.
  child.stdin.end();
  const code = await exited;
  if (!failure && code !== 0) failure = new CompatIncompleteError(`the report process failed (exit ${code}): ${childStderr.trim().split("\n")[0]}`);
  const finished = new Date().toISOString();
  if (failure) {
    for (const path of Object.values(tmp)) if (existsSync(path)) unlinkSync(path);
    const reason = reasonOf(failure);
    writeNew(join(out, FINAL.incomplete), `${JSON.stringify({ complete: false, reason, started, finished, ...stats }, null, 2)}\n`);
    log(`l0182-compat-run: incomplete: ${reason}`);
    throw new CompatIncompleteError(reason);
  }
  publish(tmp.report, join(out, FINAL.report));
  publish(tmp.raw, join(out, FINAL.raw));
  writeNew(join(out, FINAL.stats), `${JSON.stringify({ complete: true, started, finished, ...stats }, null, 2)}\n`);
  log(`l0182-compat-run: complete ${JSON.stringify(stats)}`);
  return stats;
}
