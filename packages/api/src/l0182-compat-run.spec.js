// One bounded run of the L0182 compatibility report (l0182-compat-run.js), on the Firestore
// emulator: synthetic tasks and compiles. The report's process is a stand-in here that keeps the
// real one's contract (languages/l0182 `l0182-compat`, covered by its own tests): it requires the
// reader's end marker, writes nothing without it, and creates each report as a new 0600 file.
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { admin } from "./storage/firebase.js";
import { encodeId } from "./storage/tasks.js";
import { clearFirestore } from "./testing/firestore.js";
import { CompatIncompleteError, CompatRunError, FINAL, checkLimits, runCount, runFull, wholeNumber } from "./l0182-compat-run.js";

const db = () => admin.firestore();
const SECRET = "my private answer";
const program = session => ({ root: 1, 1: { tag: "PROG", elts: [2] }, 2: { tag: "STR", elts: [`${session} ${SECRET}`] } });

const seed = async () => {
  await db().doc("tasks/task-a").set({ lang: "0182", code: program("s-1") });
  await db().doc("tasks/task-b").set({ lang: "0182", code: program("s-2") });
  await db().doc(`compiles/${encodeId({ taskIds: ["task-a"] })}@L0182=rust-1`).set({ data: JSON.stringify({ survey: { id: "civic-priorities", instance: "civic-priorities-3", sessionId: "s-1" } }), count: 1 });
  await db().doc(`compiles/${encodeId({ taskIds: ["task-o"] })}`).set({ data: "{}", count: 1 });
};

// The stand-in report process: the real one's input and output contract, nothing more.
// `behaviour`: "ok"; "exit3" (fails); "hang" (never finishes); "slow" (finishes after 600 ms);
// "clobber" (finishes, but a file appears under the report's final name first).
const sawEnd = root => join(root, "saw-end");
const fakeBin = (root, { behaviour = "ok", out = "" } = {}) => {
  const path = join(root, `fake-compat-${behaviour}.mjs`);
  writeFileSync(path, `#!/usr/bin/env node
import { openSync, writeSync, closeSync, constants, writeFileSync } from "node:fs";
const behaviour = ${JSON.stringify(behaviour)};
if (behaviour === "die") process.exit(4);
const args = process.argv.slice(2);
const outFile = args[args.indexOf("--out") + 1], raw = args[args.indexOf("--raw-out") + 1];
let text = ""; for await (const c of process.stdin) text += c;
const lines = text.split("\\n").filter(Boolean).map(l => JSON.parse(l));
const end = lines.at(-1);
if (!end?.end || end.records !== lines.length - 1) { console.error("l0182-compat: incomplete; nothing was written"); process.exit(2); }
writeSync(openSync(${JSON.stringify(sawEnd(root))}, "a"), "end\\n");
if (behaviour === "exit3") { console.error("l0182-compat: can't create"); process.exit(3); }
if (behaviour === "hang") await new Promise(() => setInterval(() => {}, 1000));
if (behaviour === "slow") await new Promise(r => setTimeout(r, 600));
for (const [p, r] of [[outFile, false], [raw, true]]) {
  const fd = openSync(p, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
  writeSync(fd, JSON.stringify({ records: lines.length - 1, raw: r }) + "\\n"); closeSync(fd);
}
if (behaviour === "clobber") writeFileSync(${JSON.stringify(join(out, "report.json"))}, "someone else's");
`);
  chmodSync(path, 0o755);
  return path;
};

const mode = path => statSync(path).mode & 0o777;
let root;

describe("l0182-compat-run", () => {
  beforeEach(async () => {
    await clearFirestore();
    root = mkdtempSync(join(tmpdir(), "l0182-compat-run-"));
  });

  it("a complete run publishes both reports and the statistics, privately, from one input", async () => {
    await seed();
    const out = join(root, "run");
    const lines = [];
    const stats = await runFull({ db: db(), out, bin: fakeBin(root), log: l => lines.push(l) });
    expect(mode(out)).toBe(0o700);
    expect(readdirSync(out).sort()).toStrictEqual([FINAL.raw, FINAL.report, FINAL.stats].sort());
    for (const f of readdirSync(out)) expect(mode(join(out, f))).toBe(0o600);
    const report = JSON.parse(readFileSync(join(out, FINAL.report), "utf8"));
    const raw = JSON.parse(readFileSync(join(out, FINAL.raw), "utf8"));
    expect([report.records, raw.records]).toStrictEqual([stats.records, stats.records]);
    expect(readFileSync(sawEnd(root), "utf8")).toBe("end\n");
    const saved = JSON.parse(readFileSync(join(out, FINAL.stats), "utf8"));
    expect(saved).toMatchObject({ complete: true, tasks: 2, compilesRead: 2, records: 2 });
    expect(JSON.stringify(lines)).not.toContain(SECRET);
  });

  it("a reader that stops part way never looks finished: no report, incomplete statistics, nonzero", async () => {
    await seed();
    const out = join(root, "run");
    const lines = [];
    const err = await runFull({ db: db(), out, bin: fakeBin(root), limits: { maxCompiles: 1 }, log: l => lines.push(l) }).catch(e => e);
    expect(err).toBeInstanceOf(CompatIncompleteError);
    expect(err.message).toMatch(/cap on compiles/);
    // The report process was never handed the end marker, so it wrote nothing; nothing
    // temporary is left.
    expect(existsSync(sawEnd(root))).toBe(false);
    expect(readdirSync(out)).toStrictEqual([FINAL.incomplete]);
    const stats = JSON.parse(readFileSync(join(out, FINAL.incomplete), "utf8"));
    expect(stats).toMatchObject({ complete: false, reason: expect.stringMatching(/cap/) });
    expect(mode(join(out, FINAL.incomplete))).toBe(0o600);
    for (const text of [...lines, JSON.stringify(stats), err.message]) {
      expect(text).not.toContain(SECRET);
      expect(text).not.toContain("task-a");
    }
  });

  it("a past deadline is refused before reading, and a report process failure publishes nothing", async () => {
    await seed();
    // A deadline already past is refused before anything is read or created (the deadline
    // during a run is covered below).
    const late = join(root, "late");
    await expect(runFull({ db: db(), out: late, bin: fakeBin(root), limits: { deadlineAt: Date.now() - 1 } })).rejects.toBeInstanceOf(CompatRunError);
    expect(existsSync(late)).toBe(false);
    const failed = join(root, "failed");
    const err = await runFull({ db: db(), out: failed, bin: fakeBin(root, { behaviour: "exit3" }) }).catch(e => e);
    expect(err).toBeInstanceOf(CompatIncompleteError);
    expect(err.message).toMatch(/report process failed \(exit 3\)/);
    expect(readdirSync(failed)).toStrictEqual([FINAL.incomplete]);
  });

  it("refuses before reading anything: an existing output, or a directory that isn't private", async () => {
    await seed();
    const reads = { n: 0 };
    const counted = { collection: path => { reads.n += 1; return db().collection(path); } };
    const out = join(root, "run");
    mkdirSync(out, { mode: 0o700 });
    writeFileSync(join(out, FINAL.report), "an earlier report", { mode: 0o600 });
    await expect(runFull({ db: counted, out, bin: fakeBin(root) })).rejects.toBeInstanceOf(CompatRunError);
    expect(readFileSync(join(out, FINAL.report), "utf8")).toBe("an earlier report");
    const open = join(root, "open");
    mkdirSync(open, { mode: 0o755 });
    chmodSync(open, 0o755);
    await expect(runFull({ db: counted, out: open, bin: fakeBin(root) })).rejects.toThrow(/mode 0700/);
    await expect(runCount({ db: counted, out: open })).rejects.toThrow(/mode 0700/);
    expect(reads.n).toBe(0);
  });

  it("the count writes its aggregations privately, and fails without a fallback", async () => {
    await seed();
    const out = join(root, "count");
    expect(await runCount({ db: db(), out })).toStrictEqual({ tasks: { "0182": 2, L0182: 0 }, compiles: 2 });
    expect(mode(out)).toBe(0o700);
    expect(mode(join(out, FINAL.counts))).toBe(0o600);
    await expect(runCount({ db: db(), out })).rejects.toThrow(/already exists/);
    const broken = { collection: path => ({ ...db().collection(path), where: () => ({ count: () => ({ get: async () => { throw Object.assign(new Error("x"), { code: 7 }); } }) }), count: () => ({ get: async () => { throw Object.assign(new Error("x"), { code: 7 }); } }) }) };
    const out2 = join(root, "count2");
    await expect(runCount({ db: broken, out: out2 })).rejects.toBeInstanceOf(CompatIncompleteError);
    expect(existsSync(join(out2, FINAL.counts))).toBe(false);
  });

  // --- review regressions (9b38b21c) ---------------------------------------------------

  it("the deadline bounds the report process: a late finish publishes nothing, a hung one is killed", async () => {
    await seed();
    const late = join(root, "late");
    const t0 = Date.now();
    const err = await runFull({ db: db(), out: late, bin: fakeBin(root, { behaviour: "slow" }), limits: { deadlineAt: Date.now() + 250 } }).catch(e => e);
    expect(err).toBeInstanceOf(CompatIncompleteError);
    expect(err.message).toMatch(/deadline/);
    expect(readdirSync(late)).toStrictEqual([FINAL.incomplete]);
    const hung = join(root, "hung");
    const t1 = Date.now();
    const err2 = await runFull({ db: db(), out: hung, bin: fakeBin(root, { behaviour: "hang" }), limits: { deadlineAt: Date.now() + 250 } }).catch(e => e);
    expect(err2.message).toMatch(/deadline/);
    expect(Date.now() - t1).toBeLessThan(3_000);
    expect(readdirSync(hung)).toStrictEqual([FINAL.incomplete]);
    expect(Date.now() - t0).toBeLessThan(6_000);
  });

  it("a report process that can't start, or a publication that clashes, goes through the same cleanup", async () => {
    await seed();
    const missing = join(root, "missing");
    const err = await runFull({ db: db(), out: missing, bin: join(root, "no-such-binary") }).catch(e => e);
    expect(err).toBeInstanceOf(CompatIncompleteError);
    expect(err.message).toMatch(/couldn't run \(ENOENT\)|stopped reading/);
    expect(readdirSync(missing)).toStrictEqual([FINAL.incomplete]);
    expect(JSON.parse(readFileSync(join(missing, FINAL.incomplete), "utf8")).complete).toBe(false);
    const clash = join(root, "clash");
    mkdirSync(clash, { mode: 0o700 });
    chmodSync(clash, 0o700);
    const err2 = await runFull({ db: db(), out: clash, bin: fakeBin(root, { behaviour: "clobber", out: clash }) }).catch(e => e);
    expect(err2).toBeInstanceOf(CompatIncompleteError);
    // Nothing this run made is left: no temporary file, no raw report; the other file is untouched.
    expect(readdirSync(clash).sort()).toStrictEqual([FINAL.report, FINAL.incomplete].sort());
    expect(readFileSync(join(clash, FINAL.report), "utf8")).toBe("someone else's");
  });

  it("failure statistics are written, and count what was read", async () => {
    await seed();
    const out = join(root, "capped");
    await expect(runFull({ db: db(), out, bin: fakeBin(root), pageSize: 1, limits: { maxTasks: 1 } })).rejects.toBeInstanceOf(CompatIncompleteError);
    expect(JSON.parse(readFileSync(join(out, FINAL.incomplete), "utf8"))).toMatchObject({ complete: false, tasks: 1, reason: expect.stringMatching(/cap on tasks/) });
    const denied = { collection: () => ({ where: () => ({ count: () => ({ get: async () => { throw Object.assign(new Error("x"), { code: 7 }); } }) }) }) };
    const countOut = join(root, "count-denied");
    await expect(runCount({ db: denied, out: countOut })).rejects.toBeInstanceOf(CompatIncompleteError);
    expect(readdirSync(countOut)).toStrictEqual([FINAL.countsIncomplete]);
    expect(JSON.parse(readFileSync(join(countOut, FINAL.countsIncomplete), "utf8"))).toMatchObject({ complete: false, reason: expect.stringMatching(/code 7/) });
    expect(mode(join(countOut, FINAL.countsIncomplete))).toBe(0o600);
  });

  it("numeric bounds are safe integers in range, and a deadline still ahead, checked before reading", async () => {
    expect(wholeNumber("--max-compiles", "1000")).toBe(1000);
    for (const text of ["9".repeat(309), "1e3", "-1", "1.5", "", " 1", "0x10", "99999999999999999"]) {
      expect(() => wholeNumber("--max-compiles", text)).toThrow(CompatRunError);
    }
    expect(() => wholeNumber("--deadline-minutes", "0", { min: 1, max: 1440 })).toThrow(/from 1 to 1440/);
    expect(() => wholeNumber("--deadline-minutes", "1441", { min: 1, max: 1440 })).toThrow(/from 1 to 1440/);
    expect(() => checkLimits({ maxCompiles: Number("9".repeat(309)) })).toThrow(/whole number/);
    expect(() => checkLimits({ maxTasks: Infinity })).toThrow(/whole number/);
    expect(() => checkLimits({})).not.toThrow();
    expect(() => checkLimits({ maxTasks: -1 })).toThrow(/whole number/);
    expect(() => checkLimits({ deadlineAt: NaN })).toThrow(/deadline/);
    expect(() => checkLimits({ deadlineAt: Date.now() - 1 })).toThrow(/deadline/);
    await seed();
    const reads = { n: 0 };
    const counted = { collection: path => { reads.n += 1; return db().collection(path); } };
    await expect(runFull({ db: counted, out: join(root, "bad"), bin: fakeBin(root), limits: { maxCompiles: Infinity * -1 } })).rejects.toBeInstanceOf(CompatRunError);
    await expect(runCount({ db: counted, out: join(root, "bad2"), limits: { deadlineAt: NaN } })).rejects.toBeInstanceOf(CompatRunError);
    expect(reads.n).toBe(0);
  });

  // --- review regressions (66e1d305) ---------------------------------------------------

  it("a report process that can't start reads nothing; one that dies stops the scan at the next page", async () => {
    await seed();
    for (let i = 0; i < 30; i++) await db().doc(`compiles/${encodeId({ taskIds: [`unrelated-${i}`] })}`).set({ data: "{}" });
    const missing = counting(db());
    const err = await runFull({ db: missing.db, out: join(root, "missing"), bin: join(root, "no-such-binary"), pageSize: 1 }).catch(e => e);
    expect(err.message).toMatch(/couldn't run \(ENOENT\)/);
    expect(missing.log.gets).toBe(0);
    expect(readdirSync(join(root, "missing"))).toStrictEqual([FINAL.incomplete]);
    // Each page takes 100 ms, so the whole scan would ask for 34 pages over about 3.4 s.
    const dies = counting(db(), { delayMs: 100 });
    const err2 = await runFull({ db: dies.db, out: join(root, "dies"), bin: fakeBin(root, { behaviour: "die" }), pageSize: 1 }).catch(e => e);
    expect(err2).toBeInstanceOf(CompatIncompleteError);
    expect(err2.message).toMatch(/stopped reading/);
    // 2 tasks and 32 compiles, one per page: only the few asked for while the process started
    // and exited, then none.
    expect(dies.log.gets).toBeLessThan(8);
    expect(readdirSync(join(root, "dies"))).toStrictEqual([FINAL.incomplete]);
  });

  it("a count whose file appears meanwhile is incomplete, and the file is left as it was", async () => {
    await seed();
    const out = join(root, "count-clash");
    // The final aggregation is answered only after someone else's counts.json appears.
    const clashing = counting(db(), { beforeCount: path => { if (path === "compiles") writeFileSync(join(out, FINAL.counts), "someone else's", { mode: 0o600 }); } });
    const err = await runCount({ db: clashing.db, out }).catch(e => e);
    expect(err).toBeInstanceOf(CompatIncompleteError);
    expect(readFileSync(join(out, FINAL.counts), "utf8")).toBe("someone else's");
    expect(JSON.parse(readFileSync(join(out, FINAL.countsIncomplete), "utf8"))).toMatchObject({ complete: false, reason: expect.stringMatching(/internal error \(EEXIST\)/) });
  });
});

// A store that counts the documents reads it is asked for (optionally slowed, or with a hook before
// an aggregation), passing everything through.
function counting(real, { delayMs = 0, beforeCount = null } = {}) {
  const log = { gets: 0 };
  const wrap = (q, path) => ({
    where: (...a) => wrap(q.where(...a), path),
    orderBy: (...a) => wrap(q.orderBy(...a), path),
    limit: n => wrap(q.limit(n), path),
    startAfter: (...a) => wrap(q.startAfter(...a), path),
    get: async () => { log.gets += 1; if (delayMs) await new Promise(resolve => setTimeout(resolve, delayMs)); return q.get(); },
    count: () => ({ get: async () => { await beforeCount?.(path); return q.count().get(); } }),
    doc: id => q.doc(id)
  });
  return { db: /** @type {any} */ ({ collection: path => wrap(real.collection(path), path) }), log };
}
