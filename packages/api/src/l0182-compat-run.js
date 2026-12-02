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

export const FINAL = { report: "report.json", raw: "report-raw.json", stats: "stats.json", incomplete: "stats.incomplete.json", counts: "counts.json", countsIncomplete: "counts.incomplete.json" };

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

const reasonOf = err => (err instanceof CompatReadError || err instanceof CompatRunError || err instanceof CompatIncompleteError ? err.message : `internal error (${err?.code ?? err?.name ?? "unknown"})`);

// A run's numeric bounds, checked before anything is read. A cap that is given is a non-negative
// safe integer (Infinity included is refused: it is what a too-long digit string becomes); only an
// absent cap is unbounded, which only a test leaves. A deadline that is given is a finite time
// still ahead.
/** @typedef {{ maxTasks?: number, maxCompiles?: number, deadlineAt?: number, retries?: number, backoffMs?: number, now?: () => number, sleep?: (ms: number) => Promise<void> }} CompatLimits */

/** @param {CompatLimits} [limits] */
export const checkLimits = ({ maxTasks, maxCompiles, deadlineAt } = {}, now = Date.now()) => {
  /** @type {Array<[string, number | undefined]>} */
  const caps = [["maxTasks", maxTasks], ["maxCompiles", maxCompiles]];
  for (const [name, v] of caps) {
    if (v !== undefined && !(Number.isSafeInteger(v) && v >= 0)) throw new CompatRunError(`${name} must be a whole number of documents`);
  }
  if (deadlineAt !== undefined && !(Number.isFinite(deadlineAt) && deadlineAt > now)) throw new CompatRunError("the deadline must be a time still ahead");
};

// A whole number from the command line: digits only, and a safe integer within [min, max] (a
// 309-digit string is all digits, and Infinity).
export const wholeNumber = (name, text, { min = 0, max = Number.MAX_SAFE_INTEGER } = {}) => {
  if (typeof text !== "string" || !/^\d{1,16}$/.test(text)) throw new CompatRunError(`${name} must be a whole number`);
  const n = Number(text);
  if (!Number.isSafeInteger(n) || n < min || n > max) throw new CompatRunError(`${name} must be a whole number from ${min} to ${max}`);
  return n;
};

// A promise that settles no later than the deadline: past it, `onTimeout` runs and the result is
// a deadline failure.
const byDeadline = (promise, deadlineAt, what) => {
  const left = deadlineAt - Date.now();
  if (left <= 0) return Promise.reject(new CompatIncompleteError(`the run's deadline passed while ${what}`));
  if (!Number.isFinite(left) || left > 2 ** 31 - 1) return promise;
  let timer;
  return Promise.race([
    promise,
    new Promise((_resolve, reject) => { timer = setTimeout(() => reject(new CompatIncompleteError(`the run's deadline passed while ${what}`)), left); })
  ]).finally(() => clearTimeout(timer));
};

// The count: aggregations only. A failure still leaves its statistics (counts.incomplete.json).
/** @param {{ db: any, out: string, limits?: CompatLimits, log?: (line: string) => void }} options */
export async function runCount({ db, out, limits = {}, log = /** @param {string} _line */ _line => {} }) {
  checkLimits(limits);
  prepareOut(out, [FINAL.counts, FINAL.countsIncomplete]);
  const started = new Date().toISOString();
  let counts;
  try {
    counts = await compatCounts({ db, ...limits });
    // Publication too: a name that appeared meanwhile is a failure, never overwritten.
    writeNew(join(out, FINAL.counts), `${JSON.stringify({ complete: true, started, finished: new Date().toISOString(), ...counts }, null, 2)}\n`);
  } catch (err) {
    const reason = reasonOf(err);
    try {
      writeNew(join(out, FINAL.countsIncomplete), `${JSON.stringify({ complete: false, reason, started, finished: new Date().toISOString() }, null, 2)}\n`);
    } catch { /* the reason is still logged and thrown */ }
    log(`l0182-compat-run: count incomplete: ${reason}`);
    throw new CompatIncompleteError(reason);
  }
  log(`l0182-compat-run: counts ${JSON.stringify(counts)}`);
  return counts;
}

// How long a report process may take to exit once told to stop, before it is killed.
const STOP_GRACE_MS = 5_000;

// The full read: records into the report's process, both reports published on success. Every
// failure (reading, the deadline, the process failing to start, exit or write, publication) goes
// through one path: the process is stopped, temporary and partly published files are removed,
// and stats.incomplete.json is written.
/** @param {{ db: any, out: string, bin: string, limits?: CompatLimits, pageSize?: number, log?: (line: string) => void }} options */
export async function runFull({ db, out, bin, limits = {}, pageSize = 200, log = /** @param {string} _line */ _line => {} }) {
  checkLimits(limits);
  prepareOut(out, [FINAL.report, FINAL.raw, FINAL.stats, FINAL.incomplete]);
  const deadlineAt = limits.deadlineAt ?? Infinity;
  const tmp = { report: join(out, `.${FINAL.report}.partial`), raw: join(out, `.${FINAL.raw}.partial`) };
  const published = [];
  const stats = /** @type {Record<string, number>} */ ({});
  const started = new Date().toISOString();
  let failure = null;
  let child = null;
  let exited = Promise.resolve(/** @type {number | null} */ (null));
  let startError = null;
  let childStderr = "";
  try {
    child = spawn(bin, ["--out", tmp.report, "--raw-out", tmp.raw], { stdio: ["pipe", "ignore", "pipe"] });
    const proc = child;
    // A process that can't start (no such file, not executable) reports it here, not as a throw.
    // Any sign the process is gone stops the read at its next page or aggregation.
    const stop = new AbortController();
    exited = new Promise(resolve => {
      proc.once("error", err => { startError = err; stop.abort(); resolve(null); });
      proc.once("close", code => { stop.abort(); resolve(code); });
    });
    // Started, or not, before anything is read: a process that can't start reads nothing.
    await byDeadline(new Promise(resolve => {
      proc.once("spawn", () => resolve(undefined));
      proc.once("error", () => resolve(undefined));
    }), deadlineAt, "the report process started");
    proc.stderr.on("data", chunk => { if (childStderr.length < 4096) childStderr += chunk; });
    let stdinError = null;
    let stdinClosed = false;
    proc.stdin.on("error", err => { stdinError = err; stop.abort(); });
    proc.stdin.on("close", () => { stdinClosed = true; });
    const stopped = () => new CompatIncompleteError(startError ? `the report process couldn't run (${startError.code ?? "error"})` : "the report process stopped reading");
    if (startError) throw stopped();
    // One line, with backpressure; its listeners are removed once it settles, so none pile up.
    const write = line => byDeadline(new Promise((resolve, reject) => {
      if (stdinError || stdinClosed || startError) return reject(stopped());
      if (proc.stdin.write(`${line}\n`)) return resolve(undefined);
      const settle = fn => () => {
        proc.stdin.off("drain", onDrain);
        proc.stdin.off("error", onFail);
        proc.stdin.off("close", onFail);
        fn();
      };
      const onDrain = settle(() => resolve(undefined));
      const onFail = settle(() => reject(stopped()));
      proc.stdin.once("drain", onDrain);
      proc.stdin.once("error", onFail);
      proc.stdin.once("close", onFail);
    }), deadlineAt, "writing to the report");
    let records = 0;
    try {
      for await (const record of compatRecords({ db, pageSize, stats, signal: stop.signal, ...limits })) {
        await write(JSON.stringify(record));
        records += 1;
      }
    } catch (err) {
      // Stopped because the process went away: that is the failure to report.
      if (err instanceof CompatReadError && err.kind === "stopped") throw stopped();
      throw err;
    }
    await write(JSON.stringify({ end: true, records }));
    proc.stdin.end();
    const code = await byDeadline(exited, deadlineAt, "the report was written");
    if (startError) throw stopped();
    if (code !== 0) throw new CompatIncompleteError(`the report process failed (exit ${code}): ${childStderr.trim().split("\n")[0]}`);
    if (Date.now() >= deadlineAt) throw new CompatIncompleteError("the run's deadline passed while the report was written");
    for (const [from, to] of [[tmp.report, FINAL.report], [tmp.raw, FINAL.raw]]) {
      linkSync(from, join(out, to));
      published.push(join(out, to));
      unlinkSync(from);
    }
    writeNew(join(out, FINAL.stats), `${JSON.stringify({ complete: true, started, finished: new Date().toISOString(), ...stats }, null, 2)}\n`);
  } catch (err) {
    failure = err;
  }
  if (!failure) {
    log(`l0182-compat-run: complete ${JSON.stringify(stats)}`);
    return stats;
  }
  // Stop the process: its input ends without the end marker, and if it hasn't exited within the
  // grace (or the deadline has passed), it is killed.
  if (child) {
    try { child.stdin.end(); } catch { /* already closed */ }
    const grace = Math.max(0, Math.min(STOP_GRACE_MS, deadlineAt - Date.now()));
    const done = await Promise.race([exited.then(() => true), new Promise(resolve => setTimeout(() => resolve(false), grace))]);
    if (!done) {
      child.kill("SIGKILL");
      await Promise.race([exited, new Promise(resolve => setTimeout(resolve, 1_000))]);
    }
  }
  for (const path of [...Object.values(tmp), ...published]) {
    try { if (existsSync(path)) unlinkSync(path); } catch { /* best effort; reported below */ }
  }
  const reason = reasonOf(failure);
  try {
    writeNew(join(out, FINAL.incomplete), `${JSON.stringify({ complete: false, reason, started, finished: new Date().toISOString(), ...stats }, null, 2)}\n`);
  } catch { /* the reason is still logged and thrown */ }
  log(`l0182-compat-run: incomplete: ${reason}`);
  throw new CompatIncompleteError(reason);
}
