// The compatibility report's record reader, on the Firestore emulator: synthetic tasks and saved
// compiles only. It must list every L0182 task with each compile saved for it, and change
// nothing: no task or compile is written, and no compile counter (count, lastCompile) moves.
import { readFileSync } from "node:fs";
import { admin } from "./storage/firebase.js";
import { encodeId } from "./storage/tasks.js";
import { clearFirestore } from "./testing/firestore.js";
import { CompatReadError, compatCounts, compatRecords, headTask, readOnly } from "./l0182-compat-records.js";

const db = () => admin.firestore();
const program = session => ({ root: 1, 1: { tag: "PROG", elts: [2] }, 2: { tag: "STR", elts: [session] } });
const shown = instance => JSON.stringify({ survey: { id: "civic-priorities", instance, sessionId: "s-1" } });

const seed = async () => {
  await db().doc("tasks/task-a").set({ lang: "0182", code: program("s-1"), count: 3 });
  await db().doc("tasks/task-b").set({ lang: "0182", code: program("s-2"), count: 1 });
  await db().doc("tasks/task-c").set({ lang: "L0182", code: program("s-3"), count: 1 });
  await db().doc("tasks/task-o").set({ lang: "0175", code: program("other"), count: 1 });
  const a = encodeId({ taskIds: ["task-a"] });
  const o = encodeId({ taskIds: ["task-o"] });
  const saved = { count: 5, firstCompile: "2026-11-01T00:00:00.000Z", lastCompile: "2026-11-02T00:00:00.000Z", timestamp: 1 };
  await db().doc(`compiles/${a}`).set({ ...saved, data: shown("civic-priorities-3") });
  await db().doc(`compiles/${a}@L0182=rust-1`).set({ ...saved, data: shown("civic-priorities-6") });
  await db().doc(`compiles/${a}+other`).set({ ...saved, data: JSON.stringify({ errors: [{ message: "x" }] }) });
  await db().doc(`compiles/${o}@L0175=rust-1`).set({ ...saved, data: "{}" });
};

// Every document in the two collections, with its update time.
const state = async () => {
  const out = {};
  for (const c of ["tasks", "compiles"]) {
    for (const d of (await db().collection(c).get()).docs) out[`${c}/${d.id}`] = { data: d.data(), at: d.updateTime.toMillis() };
  }
  return out;
};

const all = async (opts = {}) => {
  const out = [];
  for await (const r of compatRecords({ db: db(), ...opts })) out.push(r);
  return out;
};

describe("l0182-compat-records", () => {
  beforeEach(async () => {
    await clearFirestore();
  });

  it("lists every L0182 task with each compile saved for it, and one without", async () => {
    await seed();
    const records = await all();
    const a = encodeId({ taskIds: ["task-a"] });
    expect(records.map(r => [r.task, r.compile ?? null]).sort()).toStrictEqual([
      ["task-a", a], ["task-a", `${a}+other`], ["task-a", `${a}@L0182=rust-1`], ["task-b", null], ["task-c", null]
    ].sort());
    const byCompile = Object.fromEntries(records.filter(r => r.compile).map(r => [r.compile, r]));
    expect(byCompile[a].output).toStrictEqual({ survey: { id: "civic-priorities", instance: "civic-priorities-3", sessionId: "s-1" } });
    expect(byCompile[a].program).toStrictEqual(program("s-1"));
    expect(byCompile[`${a}+other`].errors).toBe(true);
    expect(records.find(r => r.task === "task-b")).toStrictEqual({ task: "task-b", program: program("s-2"), output: null, errors: false });
    expect(records.some(r => r.task === "task-o")).toBe(false);
  });

  it("pages through tasks without losing or repeating any", async () => {
    await seed();
    const one = await all({ pageSize: 1 });
    const many = await all({ pageSize: 100 });
    expect(one.map(r => `${r.task}/${r.compile}`).sort()).toStrictEqual(many.map(r => `${r.task}/${r.compile}`).sort());
  });

  it("changes nothing: no document is written, and no compile counter moves", async () => {
    await seed();
    const before = await state();
    await all();
    await all({ pageSize: 1 });
    expect(await state()).toStrictEqual(before);
  });

  // Review of 1d52c973: compile ids as the store actually writes them, not only one task's id.
  it("finds compiles under compound ids: several tasks encoded together, compositions, generations", async () => {
    await seed();
    const saved = { count: 5, lastCompile: "2026-11-02T00:00:00.000Z" };
    // The survey task with its input task, encoded together, under a language generation.
    const compound = `${encodeId({ taskIds: ["task-b", "task-in"] })}@L0182=rust-1`;
    // A composition, under a requested generation and a language generation.
    const composed = `${encodeId({ taskIds: ["task-c"] })}+${encodeId({ taskIds: ["task-up"] })}@g7@L0182=rust-1`;
    // Another language at the head, with an L0182 task as its input: not this report's.
    const notHead = `${encodeId({ taskIds: ["task-o", "task-a"] })}@L0175=rust-1`;
    await db().doc(`compiles/${compound}`).set({ ...saved, data: shown("civic-priorities-2") });
    await db().doc(`compiles/${composed}`).set({ ...saved, data: shown("civic-priorities-4") });
    await db().doc(`compiles/${notHead}`).set({ ...saved, data: "{}" });
    await db().doc("compiles/not~an~encoded~id").set({ ...saved, data: "{}" });
    const before = await state();
    const stats = {};
    const records = await all({ stats });
    const byCompile = Object.fromEntries(records.filter(r => r.compile).map(r => [r.compile, r]));
    expect(byCompile[compound]).toMatchObject({ task: "task-b", program: program("s-2") });
    expect(byCompile[compound].output.survey.instance).toBe("civic-priorities-2");
    expect(byCompile[composed]).toMatchObject({ task: "task-c", program: program("s-3") });
    expect(byCompile[notHead]).toBeUndefined();
    // task-b and task-c now have saved compiles: no "no compile" record for either.
    expect(records.filter(r => r.compile === undefined).map(r => r.task)).toStrictEqual([]);
    expect(stats).toMatchObject({ tasks: 3, compilesUndecodable: 1, compilesWithL0182NotHead: 1 });
    expect(await state()).toStrictEqual(before);
  });

  it("decodes a compile id's head task", () => {
    const two = encodeId({ taskIds: ["t-1", "t-2"] });
    expect(headTask(two)).toBe("t-1");
    expect(headTask(`${two}@L0182=rust-1`)).toBe("t-1");
    expect(headTask(`${two}@g1@L0182=rust-1`)).toBe("t-1");
    expect(headTask(`${encodeId({ taskIds: ["t-3"] })}+${two}`)).toBe("t-3");
    expect(headTask(`${encodeId({ taskIds: ["t-3"] })} ${two}`)).toBe("t-3");
    expect(headTask("not~an~encoded~id")).toBeNull();
    expect(headTask(encodeId({ taskIds: [] }))).toBeNull();
  });

  it("the facade has no way to write", async () => {
    await seed();
    const store = readOnly(db());
    const tasks = store.collection("tasks");
    for (const method of ["add", "set", "update", "delete", "create", "batch", "runTransaction", "bulkWriter", "recursiveDelete"]) {
      expect(store[method]).toBeUndefined();
      expect(tasks[method]).toBeUndefined();
      expect(tasks.doc("task-a")[method]).toBeUndefined();
    }
    const [first] = await tasks.limit(1).get();
    expect(first.ref).toBeUndefined();
    expect(Object.keys(first).sort()).toStrictEqual(["data", "id"]);
    expect(Object.isFrozen(store) && Object.isFrozen(tasks)).toBe(true);
    expect((await tasks.doc("task-a").get()).ref).toBeUndefined();
  });

  it("never uses the compile store's helpers, which count every read", () => {
    // Its code, without comments (which name the helper it avoids).
    const code = readFileSync(new URL("./l0182-compat-records.js", import.meta.url), "utf8")
      .split("\n").filter(line => !line.trim().startsWith("//")).join("\n");
    expect(code).not.toMatch(/storage\/compile\.js/);
    expect(code).not.toMatch(/buildCompileStorer|compileStorer/);
  });

  // --- bounds (the production run's prerequisites) ---------------------------------------

  it("reads to an exact cap at every page boundary, and refuses one short of it", async () => {
    await seed();
    for (let i = 0; i < 4; i++) await db().doc(`compiles/${encodeId({ taskIds: [`task-x${i}`] })}`).set({ data: "{}" });
    const total = (await db().collection("compiles").get()).size;
    for (const pageSize of [1, 2, 3, total, total + 1]) {
      const { db: idb, log } = instrumented(db());
      const stats = {};
      await all({ db: idb, pageSize, maxCompiles: total, stats });
      expect(stats.compilesRead).toBe(total);
      const limits = log.limits.filter(([path]) => path === "compiles").map(([, n]) => n);
      // Each page asks for no more than is left, and never more than the page size.
      expect(limits.reduce((a, b) => a + b, 0)).toBeLessThanOrEqual(total);
      expect(Math.max(...limits)).toBeLessThanOrEqual(pageSize);
    }
    for (const pageSize of [1, 2, total]) {
      const stats = {};
      await expect(all({ pageSize, maxCompiles: total - 1, stats })).rejects.toMatchObject({ name: "CompatReadError", kind: "cap" });
      expect(stats.compilesRead).toBeLessThanOrEqual(total - 1);
    }
    // A cap of nothing reads nothing.
    const { db: idb, log } = instrumented(db());
    await expect(all({ db: idb, maxCompiles: 0 })).rejects.toMatchObject({ kind: "cap" });
    expect(log.reads.compiles).toBe(0);
  });

  it("bounds the task read the same way, across both language labels", async () => {
    await seed();
    await expect(all({ pageSize: 1, maxTasks: 3 })).resolves.toBeDefined();
    await expect(all({ pageSize: 1, maxTasks: 2 })).rejects.toMatchObject({ kind: "cap" });
    await expect(all({ pageSize: 2, maxTasks: 2 })).rejects.toMatchObject({ kind: "cap" });
  });

  it("retries a retryable failure a bounded number of times, and never a permanent one", async () => {
    await seed();
    const failing = (code, times) => {
      let left = times;
      return instrumented(db(), { beforeGet: () => { if (left-- > 0) throw Object.assign(new Error("boom task-a"), { code }); } });
    };
    const noSleep = { sleep: async () => {} };
    const ok = failing(14, 2);
    await expect(all({ db: ok.db, retries: 2, ...noSleep })).resolves.toBeDefined();
    const tooMany = failing(14, 3);
    await expect(all({ db: tooMany.db, retries: 2, ...noSleep })).rejects.toMatchObject({ kind: "upstream" });
    expect(tooMany.log.attempts).toBe(3);
    const denied = failing(7, 1);
    const err = await all({ db: denied.db, retries: 5, ...noSleep }).catch(e => e);
    expect(err).toMatchObject({ kind: "upstream" });
    expect(denied.log.attempts).toBe(1);
    // The message is fixed text: nothing from the failure itself.
    expect(err.message).not.toMatch(/boom|task-a/);
  });

  it("enforces the deadline, before a call and during one", async () => {
    await seed();
    await expect(all({ deadlineAt: Date.now() - 1 })).rejects.toMatchObject({ kind: "deadline" });
    const slow = instrumented(db(), { beforeGet: () => new Promise(resolve => setTimeout(resolve, 300)) });
    await expect(all({ db: slow.db, deadlineAt: Date.now() + 50 })).rejects.toMatchObject({ kind: "deadline" });
  });

  it("counts by aggregation only, with no document read and no fallback to one", async () => {
    await seed();
    const { db: idb, log } = instrumented(db());
    expect(await compatCounts({ db: idb })).toStrictEqual({ tasks: { "0182": 2, L0182: 1 }, compiles: 4 });
    expect(log.reads.tasks + log.reads.compiles).toBe(0);
    const broken = instrumented(db(), { beforeCount: () => { throw Object.assign(new Error("x"), { code: 9 }); } });
    await expect(compatCounts({ db: broken.db })).rejects.toBeInstanceOf(CompatReadError);
    expect(broken.log.reads.tasks + broken.log.reads.compiles).toBe(0);
  });
});

// A Firestore whose queries record their page limits, document reads and aggregations, with
// optional faults before a read (`beforeGet`) or an aggregation (`beforeCount`).
function instrumented(real, hooks = {}) {
  const log = { limits: [], reads: { tasks: 0, compiles: 0 }, attempts: 0, counts: 0 };
  const wrap = (q, path) => ({
    where: (...a) => wrap(q.where(...a), path),
    orderBy: (...a) => wrap(q.orderBy(...a), path),
    limit: n => { log.limits.push([path, n]); return wrap(q.limit(n), path); },
    startAfter: (...a) => wrap(q.startAfter(...a), path),
    get: async () => {
      log.attempts += 1;
      await hooks.beforeGet?.(path);
      const snap = await q.get();
      log.reads[path] += snap.size;
      return snap;
    },
    count: () => ({ get: async () => { log.counts += 1; await hooks.beforeCount?.(path); return q.count().get(); } }),
    doc: id => q.doc(id)
  });
  // A stand-in for the reader's store: only what the reader calls.
  return { db: /** @type {any} */ ({ collection: path => wrap(real.collection(path), path) }), log };
}
