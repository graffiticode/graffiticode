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
import { CompatIncompleteError, CompatRunError, FINAL, runCount, runFull } from "./l0182-compat-run.js";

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
// Where the stand-in notes each end marker it accepted.
const sawEnd = root => join(root, "saw-end");

const fakeBin = (root, { exit = 0 } = {}) => {
  const path = join(root, `fake-compat-${exit}.mjs`);
  writeFileSync(path, `#!/usr/bin/env node
import { openSync, writeSync, closeSync, constants } from "node:fs";
const args = process.argv.slice(2);
const out = args[args.indexOf("--out") + 1], raw = args[args.indexOf("--raw-out") + 1];
let text = ""; for await (const c of process.stdin) text += c;
const lines = text.split("\\n").filter(Boolean).map(l => JSON.parse(l));
const end = lines.at(-1);
if (!end?.end || end.records !== lines.length - 1) { console.error("l0182-compat: incomplete; nothing was written"); process.exit(2); }
writeSync(openSync(${JSON.stringify(sawEnd(root))}, "a"), "end\\n");
if (${exit}) { console.error("l0182-compat: can't create"); process.exit(${exit}); }
for (const [path, r] of [[out, false], [raw, true]]) {
  const fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
  writeSync(fd, JSON.stringify({ records: lines.length - 1, raw: r }) + "\\n"); closeSync(fd);
}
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

  it("a deadline or a report process failure is incomplete too, and publishes nothing", async () => {
    await seed();
    const late = join(root, "late");
    await expect(runFull({ db: db(), out: late, bin: fakeBin(root), limits: { deadlineAt: Date.now() - 1 } })).rejects.toBeInstanceOf(CompatIncompleteError);
    expect(readdirSync(late)).toStrictEqual([FINAL.incomplete]);
    const failed = join(root, "failed");
    const err = await runFull({ db: db(), out: failed, bin: fakeBin(root, { exit: 3 }) }).catch(e => e);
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
});
