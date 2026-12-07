// The C7 inventory (scripts/lib/c7-inventory.js): its classification mirrors
// the API's exemptions and the kernel's reads_input, its reads stay within
// their caps and deadline, and its output is counts only.
import { test } from "node:test";
import assert from "node:assert/strict";
import { encodeChainId } from "@graffiticode/common/chain";
import { DEFAULT_CAPS, chainRole, classifyL0000, readsInput, runInventory } from "../lib/c7-inventory.js";
import { dataTask } from "../../packages/api/src/routes/chain.js";

// Parser-shaped programs.
const DATA_A = { 2: { tag: "TAG", elts: ["a"] }, 3: { tag: "NUM", elts: ["1"] }, 9: { tag: "BINDING", elts: [2, 3] }, 10: { tag: "RECORD", elts: [9] }, 11: { tag: "DATA", elts: [10] }, 13: { tag: "EXPRS", elts: [11] }, 14: { tag: "PROG", elts: [13] }, root: 14 };
const USE = { 3: { tag: "STR", elts: ["0179"] }, 5: { tag: "USE", elts: [3] }, 7: { tag: "DATA", elts: [5] }, 9: { tag: "EXPRS", elts: [7] }, 10: { tag: "PROG", elts: [9] }, root: 10 };
const ADD = { 2: { tag: "NUM", elts: ["1"] }, 3: { tag: "NUM", elts: ["2"] }, 6: { tag: "ADD", elts: [2, 3] }, 7: { tag: "EXPRS", elts: [6] }, 8: { tag: "PROG", elts: [7] }, root: 8 };
const getVar = name => ({ 1: name, 2: { tag: "GET_VAR", elts: [1] }, 3: { tag: "EXPRS", elts: [2] }, 4: { tag: "PROG", elts: [3] }, root: 4 });

test("classifies L0000 programs as the API exempts them and the kernel reads input", () => {
  assert.equal(classifyL0000(dataTask({ a: 1 })), "data-task");
  assert.equal(classifyL0000({ lang: "0000", code: { 1: { tag: "STR", elts: ["[1]"] }, 2: { tag: "JSON", elts: [1] }, root: 2 } }), "data-task");
  assert.equal(classifyL0000({ lang: "0000", code: USE }), "use");
  assert.equal(classifyL0000({ lang: "0000", code: { ...ADD, 20: { tag: "STR", elts: ["x"] }, 21: { tag: "USE", elts: [20] } } }), "use");
  assert.equal(classifyL0000({ lang: "0000", code: DATA_A }), "reads-input");
  assert.equal(classifyL0000({ lang: "0000", code: ADD }), "constant");
  // get-var: "data" reads the input; another literal name doesn't; a computed one may.
  assert.equal(readsInput(getVar({ tag: "STR", elts: ["data"] })), true);
  assert.equal(readsInput(getVar({ tag: "STR", elts: ["x"] })), false);
  assert.equal(readsInput(getVar({ tag: "IDENT", elts: ["x"] })), true);
  // Unreachable DATA doesn't count.
  assert.equal(readsInput({ ...ADD, 30: { tag: "DATA", elts: [] } }), false);
});

test("names a chain's L0000 role by its first authored L0000 stage", () => {
  assert.equal(chainRole([{ lang: "0179" }]), "none");
  assert.equal(chainRole([{ lang: "0179" }, { lang: "0000", class: "data-task" }]), "exempt-only");
  assert.equal(chainRole([{ lang: "0000", class: "use" }, { lang: "0000", class: "data-task" }]), "exempt-only");
  assert.equal(chainRole([{ lang: "0000", class: "constant" }, { lang: "0000", class: "data-task" }]), "head");
  assert.equal(chainRole([{ lang: "0179" }, { lang: "0000", class: "reads-input" }, { lang: "0000", class: "data-task" }]), "middle");
  assert.equal(chainRole([{ lang: "0002" }, { lang: "0000", class: "constant" }]), "tail");
});

// A small production-shaped world, behind fake reads that count what they're asked.
const world = (extra = {}) => {
  const tasks = {
    t1: { lang: "0179", code: { secret: "PROGRAM-TEXT-1" } },
    t2: { lang: "0000", code: dataTask({ marker: "PROGRAM-TEXT-2" }).code },
    t3: { lang: "0000", code: DATA_A },
    t4: { lang: "0002", code: { secret: "PROGRAM-TEXT-4" } },
    t5: { lang: "L0000", code: USE },
    ...extra.tasks,
  };
  const compiles = extra.compiles ?? [
    { name: `${encodeChainId(["t1", "t2"])}@L0000=rust-1`, count: 5 },
    { name: encodeChainId(["t3", "t2"]), count: 2 },
    { name: encodeChainId(["t4", "t3"]), count: 1 },
    { name: encodeChainId(["t4", "t5"]), count: 7 },
    { name: encodeChainId(["t1"]), count: 3 },
  ];
  const commandDocs = extra.commands ?? [
    { status: "pending", stages: [{ lang: "0176", revision: "l0176r-a" }, { lang: "0000", revision: "l0000r-rmx1" }] },
    { status: "completed", publicationState: "due", stages: [{ lang: "0013", revision: "l0013r-b" }] },
  ];
  const asked = { lang: [], code: [], after: [] };
  const reads = {
    async * compiles({ limit }, { meter } = {}) {
      const page = compiles.slice(0, limit);
      meter?.start(limit)(page.length);
      for (const c of page) yield c;
    },
    async task(id, field, { meter } = {}) {
      meter?.start(1)(1);
      asked[field].push(id);
      const t = tasks[id];
      return t ? { exists: true, value: t[field] ?? null } : { exists: false, value: null };
    },
    async l0000TaskTotals() { return { "0000": 1234, L0000: 5 }; },
    async * commands({ limit }, { meter } = {}) {
      const page = commandDocs.slice(0, limit);
      meter?.start(limit)(page.length);
      for (const c of page) yield c;
    },
    async plansFor(name) { return name === "l0000-old" ? 4 : 0; },
    async revisions() { return [{ service: "l0000", name: "l0000-old" }, { service: "l0000r", name: "l0000r-rmx1" }]; },
  };
  return { reads, asked };
};

test("counts L0000 use from the reads, reading each task once and code only for L0000", async () => {
  const { reads, asked } = world();
  const r = await runInventory({ reads, now: () => Date.parse("2026-12-07T00:00:00Z") });
  assert.deepEqual(r.tasks.byClass, { "data-task": 1, "reads-input": 1, use: 1 });
  assert.deepEqual(r.tasks.unresolved, {});
  assert.deepEqual(r.tasks.totals, { "0000": 1234, L0000: 5 });
  assert.deepEqual(r.chains.byRole, { "exempt-only": 2, head: 1, tail: 1, none: 1 });
  assert.deepEqual(r.chains.unresolved, {});
  assert.deepEqual(r.chains.compileCountByRole, { "exempt-only": 12, head: 2, tail: 1, none: 3 });
  assert.deepEqual(r.chains.neighbours, { "0000:data-task": 1, "0002": 1 });
  assert.deepEqual(r.commands, { nonTerminal: 2, withL0000ByRevision: { "l0000r-rmx1": 1 } });
  assert.deepEqual(r.plans, { "l0000-old": { service: "l0000", plans: 4 }, "l0000r-rmx1": { service: "l0000r", plans: 0 } });
  assert.deepEqual(asked.lang.sort(), ["t1", "t2", "t3", "t4", "t5"]);
  assert.deepEqual(asked.code.sort(), ["t2", "t3", "t5"]);
  assert.deepEqual(r.truncated, {});
  assert.deepEqual(r.fetched, { compiles: 5, tasks: 8, commands: 2 });
  assert.deepEqual(r.inFlight, { compiles: 0, tasks: 0, commands: 0 });
  assert.equal(r.queries.counts, 0);
  assert.equal(r.window.since, "2026-11-07T00:00:00.000Z");
});

test("outputs counts only: no task id, chain id, program text or uid", async () => {
  const { reads } = world();
  const text = JSON.stringify(await runInventory({ reads }));
  for (const leak of ["\"t1", "\"t2", "\"t3", "PROGRAM-TEXT", "marker", encodeChainId(["t1", "t2"]), "BINDING"]) {
    assert.equal(text.includes(leak), false, `output contains ${leak}`);
  }
});

// Review of #552, issue 4: a task that can't be resolved is never counted as a stage.
test("reports missing tasks, missing languages and missing code as unresolved, never as authored L0000", async () => {
  const { reads } = world({
    tasks: { nolang: { code: DATA_A }, badlang: { lang: 42, code: DATA_A }, nocode: { lang: "0000" } },
    compiles: [
      { name: encodeChainId(["gone"]), count: 1 },
      { name: encodeChainId(["nolang", "t2"]), count: 1 },
      { name: encodeChainId(["badlang"]), count: 1 },
      { name: encodeChainId(["t1", "nocode"]), count: 1 },
      { name: "not-a-chain-id", count: 1 },
      { name: encodeChainId(["t3", "t2"]), count: 1 },
    ],
  });
  const r = await runInventory({ reads });
  assert.deepEqual(r.chains.byRole, { head: 1 });
  assert.deepEqual(r.chains.unresolved, { "missing-task": 1, "no-language": 2, "no-code": 1, "bad-chain-id": 1 });
  assert.deepEqual(r.tasks.unresolved, { "missing-task": 1, "no-language": 2, "no-code": 1 });
  assert.deepEqual(r.tasks.byClass, { "data-task": 1, "reads-input": 1 });
});

test("a chain past a task cap is unresolved, and the cap is reported", async () => {
  const { reads } = world();
  const r = await runInventory({ reads, caps: { compiles: 100, taskLangs: 3, l0000Codes: 1, commands: 100 } });
  assert.equal(r.processed.taskLangs, 3);
  assert.equal(r.processed.l0000Codes, 1);
  assert.equal(r.fetched.tasks, 4);
  assert.equal(r.truncated.taskLangs, true);
  assert.equal(r.truncated.l0000Codes, true);
  assert.ok(r.chains.unresolved.cap >= 1);
});

test("stops the compiles at their cap", async () => {
  const { reads } = world();
  const r = await runInventory({ reads, caps: { compiles: 2, taskLangs: 100, l0000Codes: 100, commands: 100 } });
  assert.equal(r.fetched.compiles, 2);
  assert.equal(r.processed.compiles, 2);
  assert.equal(r.truncated.compiles, true);
});

// Review of #552, issue 2: the cap bounds documents read, duplicates included.
test("counts every command document read toward the cap, duplicates included", async () => {
  const docs = [];
  for (let i = 0; i < 1500; i++) docs.push(i % 3 === 0 ? { duplicate: true } : { status: "pending", stages: [] });
  const { reads } = world({ commands: docs });
  const r = await runInventory({ reads, caps: { ...DEFAULT_CAPS, commands: 1000 } });
  assert.equal(r.fetched.commands, 1000);
  assert.equal(r.processed.commands, 1000);
  assert.equal(r.commands.nonTerminal, 1000 - Math.ceil(1000 / 3));
  assert.equal(r.truncated.commands, true);
});

// Review of #552, issue 3: the deadline is global.
test("starts nothing after the deadline, abandons what is pending, and kills a subprocess through its signal", async () => {
  const started = [];
  let revisionSignal = null;
  const never = () => new Promise(() => {});
  const reads = {
    async * compiles() { yield { name: encodeChainId(["t1"]), count: 1 }; },
    async task(id, field) { started.push(`task:${field}`); return never(); },
    async l0000TaskTotals() { started.push("totals"); return never(); },
    async * commands() { started.push("commands"); yield * []; },
    async plansFor() { started.push("plans"); return 0; },
    async revisions({ signal }) { started.push("revisions"); revisionSignal = signal; return never(); },
  };
  const t0 = Date.now();
  const r = await runInventory({ reads, deadlineMs: 50 });
  assert.ok(Date.now() - t0 < 2000);
  assert.equal(r.truncated.deadline, true);
  // The task read was pending at the deadline; nothing after it started.
  assert.deepEqual(started, ["task:lang"]);
  assert.deepEqual(r.chains.unresolved, { deadline: 1 });
  assert.equal(r.tasks.totals, null);
  assert.equal(revisionSignal, null);
});

test("gives a pending read the deadline's signal, aborted when the deadline passes", async () => {
  let seen = null;
  const reads = {
    async * compiles() {},
    async task() { return { exists: false }; },
    async l0000TaskTotals() { return { "0000": 0, L0000: 0 }; },
    async * commands() {},
    async plansFor() { return 0; },
    async revisions({ signal }) { seen = signal; return new Promise(() => {}); },
  };
  const r = await runInventory({ reads, deadlineMs: 50 });
  assert.equal(r.truncated.deadline, true);
  assert.equal(seen.aborted, true);
  assert.deepEqual(r.plans, {});
});

// The real Firestore adapter over a fake database: each query records when it
// started, and its result arrives when the test releases it.
const fakeFirestore = ({ pages = {} } = {}) => {
  const started = [];
  const pending = [];
  const answer = value => new Promise(resolve => pending.push(() => resolve(value)));
  const query = (collection, filters = []) => ({
    where: (f, op, v) => query(collection, [...filters, `${f}${op}${v}`]),
    orderBy: () => query(collection, filters),
    select: () => query(collection, filters),
    startAfter: () => query(collection, filters),
    limit: n => ({
      ...query(collection, filters),
      get: () => {
        started.push(`${collection}:page:${n}`);
        const docs = pages[collection]?.shift() ?? [];
        return Promise.resolve({ size: docs.length, docs });
      },
    }),
    count: () => ({ get: () => { started.push(`${collection}:count:${filters.join(",")}`); return answer({ data: () => ({ count: 7 }) }); } }),
  });
  const db = {
    collection: name => query(name),
    doc: path => ({ path }),
    // A task lookup never answers.
    getAll: ref => { started.push(`get:${ref.path}`); return new Promise(() => {}); },
  };
  return { db, started, release: () => pending.shift()?.() };
};

// Review of #552 (after 956da173): a count that finishes after the deadline
// never starts the next one.
test("the Firestore adapter starts no count after its signal aborts", async () => {
  const { firestoreReads } = await import("../lib/c7-inventory.js");
  const f = fakeFirestore();
  const reads = firestoreReads({ apiDb: f.db, policyDb: f.db, revisions: async () => [], documentId: () => "__name__" });
  const controller = new AbortController();
  const totals = reads.l0000TaskTotals({ signal: controller.signal });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(f.started, ["tasks:count:lang==0000"]);
  controller.abort();
  f.release();
  assert.equal(await totals, null);
  assert.deepEqual(f.started, ["tasks:count:lang==0000"]);
  // And none starts at all once aborted.
  assert.equal(await reads.plansFor("r", { signal: controller.signal }), null);
  assert.deepEqual((await reads.task("t", "lang", { signal: controller.signal })).aborted, true);
  assert.deepEqual(f.started, ["tasks:count:lang==0000"]);
});

test("through the inventory, a late count reports truncation and starts nothing after it", async () => {
  const { firestoreReads } = await import("../lib/c7-inventory.js");
  const f = fakeFirestore();
  const base = firestoreReads({ apiDb: f.db, policyDb: f.db, revisions: async () => [], documentId: () => "__name__" });
  const reads = { ...base, async * compiles() {}, async * commands() {} };
  const run = runInventory({ reads, deadlineMs: 50 });
  await new Promise(resolve => setTimeout(resolve, 80));
  f.release();
  const r = await run;
  assert.equal(r.truncated.deadline, true);
  assert.equal(r.tasks.totals, null);
  assert.deepEqual(f.started, ["tasks:count:lang==0000"]);
  assert.equal(r.queries.counts, 1);
});

// Review of #552 (after 956da173): a page fetched in full counts in full, even
// when the deadline stops its processing after one record.
test("reports a page's documents as fetched when the deadline stops processing mid-page", async () => {
  const { firestoreReads } = await import("../lib/c7-inventory.js");
  const page = Array.from({ length: 500 }, (_, i) => ({ id: encodeChainId([`m${i}`]), get: field => (field === "count" ? 1 : "2026-12-06") }));
  const f = fakeFirestore({ pages: { compiles: [page] } });
  const reads = firestoreReads({ apiDb: f.db, policyDb: f.db, revisions: async () => [], documentId: () => "__name__" });
  const r = await runInventory({ reads, deadlineMs: 50 });
  assert.equal(r.truncated.deadline, true);
  assert.equal(r.fetched.compiles, 500);
  assert.equal(r.processed.compiles, 1);
  // The task lookup was requested and never returned: in flight, not fetched.
  assert.equal(r.fetched.tasks, 0);
  assert.equal(r.inFlight.tasks, 1);
  assert.deepEqual(f.started, ["compiles:page:500", "get:tasks/m0"]);
});

// Against the Firestore emulator (FIRESTORE_EMULATOR_HOST), the real readers.
const emulated = { skip: !process.env.FIRESTORE_EMULATOR_HOST && "no Firestore emulator" };
const emulator = async () => {
  const { initializeApp } = await import("firebase-admin/app");
  const { getFirestore } = await import("firebase-admin/firestore");
  const app = initializeApp({ projectId: "demo-test" }, `c7-${Math.random()}`);
  const apiDb = getFirestore(app);
  const policyDb = getFirestore(app, "policy");
  for (const db of [apiDb, policyDb]) {
    for (const col of ["compiles", "tasks", "commands", "plans"]) {
      const docs = await db.collection(col).listDocuments();
      await Promise.all(docs.map(d => d.delete()));
    }
  }
  return { apiDb, policyDb };
};

test("reads Firestore through field masks, within the window", emulated, async () => {
  const { firestoreReads } = await import("../lib/c7-inventory.js");
  const { apiDb, policyDb } = await emulator();
  await apiDb.doc("tasks/e1").set({ lang: "0179", code: { secret: "x" } });
  await apiDb.doc("tasks/e2").set({ lang: "0000", code: dataTask({ a: 1 }).code });
  await apiDb.doc("tasks/e3").set({ lang: "0000", code: DATA_A });
  await apiDb.doc(`compiles/${encodeChainId(["e3", "e2"])}`).set({ data: { leak: "COMPILED-DATA" }, count: 3, lastCompile: "2026-12-06T00:00:00.000Z" });
  await apiDb.doc(`compiles/${encodeChainId(["e1", "e2"])}`).set({ data: { leak: "COMPILED-DATA" }, count: 9, lastCompile: "2026-10-01T00:00:00.000Z" });
  await policyDb.doc("commands/c1").set({ status: "pending", admission: { stages: { s0: { lang: "0000", revision: "l0000r-x", tagUrl: "https://x" } } }, request: { leak: "REQUEST" } });
  await policyDb.doc("plans/p1").set({ revisions: ["l0000-old"] });
  const reads = firestoreReads({ apiDb, policyDb, revisions: async () => [{ service: "l0000", name: "l0000-old" }] });
  const seen = [];
  for await (const c of reads.compiles({ since: "2026-11-07T00:00:00.000Z", limit: 10 })) seen.push(c);
  assert.equal(seen.length, 1);
  assert.deepEqual(Object.keys(seen[0]).sort(), ["count", "name"]);
  const r = await runInventory({ reads, now: () => Date.parse("2026-12-07T00:00:00Z") });
  assert.deepEqual(r.chains.byRole, { head: 1 });
  assert.equal(r.tasks.totals["0000"], 2);
  assert.deepEqual(r.commands.withL0000ByRevision, { "l0000r-x": 1 });
  assert.equal(r.plans["l0000-old"].plans, 1);
  const text = JSON.stringify(r);
  for (const leak of ["COMPILED-DATA", "REQUEST", "https://x", "\"e1", "\"e2", "\"e3"]) assert.equal(text.includes(leak), false, leak);
});

// Review of #552, issue 1: pages after the first.
test("pages compiles and commands past their first page, and caps commands by documents read", emulated, async () => {
  const { firestoreReads } = await import("../lib/c7-inventory.js");
  const { apiDb, policyDb } = await emulator();
  for (let i = 0; i < 7; i++) {
    await apiDb.doc(`compiles/${encodeChainId([`p${i}`])}`).set({ data: {}, count: i + 1, lastCompile: `2026-12-0${(i % 3) + 1}T00:00:00.000Z` });
  }
  // 5 pending (2 of them also due) and 3 completed-but-due: 10 documents read, 8 commands.
  for (let i = 0; i < 5; i++) await policyDb.doc(`commands/pend${i}`).set({ status: "pending", ...(i < 2 ? { publication: { state: "due" } } : {}), admission: { stages: {} } });
  for (let i = 0; i < 3; i++) await policyDb.doc(`commands/due${i}`).set({ status: "completed", publication: { state: "due" }, admission: { stages: {} } });
  const reads = firestoreReads({ apiDb, policyDb, pageSize: 2, revisions: async () => [] });
  const names = [];
  for await (const c of reads.compiles({ since: "2026-11-07T00:00:00.000Z", limit: 100 })) names.push(c.name);
  assert.equal(names.length, 7);
  assert.equal(new Set(names).size, 7);
  const all = [];
  for await (const c of reads.commands({ limit: 100 })) all.push(c);
  assert.equal(all.length, 10);
  assert.equal(all.filter(c => c.duplicate).length, 2);
  const capped = [];
  for await (const c of reads.commands({ limit: 6 })) capped.push(c);
  assert.equal(capped.length, 6);
  const compilesCapped = [];
  for await (const c of reads.compiles({ since: "2026-11-07T00:00:00.000Z", limit: 5 })) compilesCapped.push(c);
  assert.equal(compilesCapped.length, 5);
});
