// The C7 inventory (scripts/lib/c7-inventory.js): its classification mirrors
// the API's exemptions and the kernel's reads_input, its reads stay within
// their caps and deadline, and its output is counts only.
import { test } from "node:test";
import assert from "node:assert/strict";
import { encodeChainId } from "@graffiticode/common/chain";
import { chainRole, classifyL0000, readsInput, runInventory } from "../lib/c7-inventory.js";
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
const world = () => {
  const tasks = {
    t1: { lang: "0179", code: { secret: "PROGRAM-TEXT-1" } },
    t2: { lang: "0000", code: dataTask({ marker: "PROGRAM-TEXT-2" }).code },
    t3: { lang: "0000", code: DATA_A },
    t4: { lang: "0002", code: { secret: "PROGRAM-TEXT-4" } },
    t5: { lang: "L0000", code: USE },
  };
  const compiles = [
    { name: `${encodeChainId(["t1", "t2"])}@L0000=rust-1`, count: 5 },
    { name: encodeChainId(["t3", "t2"]), count: 2 },
    { name: encodeChainId(["t4", "t3"]), count: 1 },
    { name: encodeChainId(["t4", "t5"]), count: 7 },
    { name: encodeChainId(["t1"]), count: 3 },
  ];
  const asked = { lang: [], code: [] };
  const reads = {
    async * compiles({ limit }) { for (const c of compiles.slice(0, limit)) yield c; },
    async taskLang(id) { asked.lang.push(id); return tasks[id]?.lang ?? null; },
    async taskCode(id) { asked.code.push(id); return tasks[id]?.code ?? null; },
    async l0000TaskTotals() { return { "0000": 1234, L0000: 5 }; },
    async * commands({ limit }) {
      const all = [
        { status: "pending", stages: [{ lang: "0176", revision: "l0176r-a" }, { lang: "0000", revision: "l0000r-rmx1" }] },
        { status: "completed", publicationState: "due", stages: [{ lang: "0013", revision: "l0013r-b" }] },
      ];
      for (const c of all.slice(0, limit)) yield c;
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
  assert.deepEqual(r.tasks.totals, { "0000": 1234, L0000: 5 });
  assert.deepEqual(r.chains.byRole, { "exempt-only": 2, head: 1, tail: 1, none: 1 });
  assert.deepEqual(r.chains.compileCountByRole, { "exempt-only": 12, head: 2, tail: 1, none: 3 });
  assert.deepEqual(r.chains.neighbours, { "0000:data-task": 1, "0002": 1 });
  assert.deepEqual(r.commands, { nonTerminal: 2, nonTerminalWithL0000ByRevision: { "l0000r-rmx1": 1 } });
  assert.deepEqual(r.plans, { "l0000-old": { service: "l0000", plans: 4 }, "l0000r-rmx1": { service: "l0000r", plans: 0 } });
  assert.deepEqual(asked.lang.sort(), ["t1", "t2", "t3", "t4", "t5"]);
  assert.deepEqual(asked.code.sort(), ["t2", "t3", "t5"]);
  assert.deepEqual(r.truncated, {});
  assert.equal(r.window.days, 30);
  assert.equal(r.window.since, "2026-11-07T00:00:00.000Z");
});

test("outputs counts only: no task id, chain id, program text or uid", async () => {
  const { reads } = world();
  const text = JSON.stringify(await runInventory({ reads }));
  for (const leak of ["t1", "t2", "t3", "PROGRAM-TEXT", "marker", encodeChainId(["t1", "t2"]), "0179\"", "TAG", "BINDING"]) {
    assert.equal(text.includes(leak), false, `output contains ${leak}`);
  }
});

test("stops each source at its cap and reports it as truncated", async () => {
  const { reads, asked } = world();
  const r = await runInventory({ reads, caps: { compiles: 2, taskLangs: 3, l0000Codes: 1, commands: 1 } });
  assert.equal(r.read.compiles, 2);
  assert.equal(r.truncated.compiles, true);
  assert.equal(asked.code.length, 1);
  assert.equal(r.truncated.l0000Codes, true);
  assert.equal(r.read.commands, 1);
  assert.equal(r.truncated.commands, true);
  assert.ok(asked.lang.length <= 3);
});

test("stops at the deadline and says so", async () => {
  const { reads } = world();
  let t = 0;
  const r = await runInventory({ reads, now: () => (t += 1000), deadlineMs: 2500 });
  assert.equal(r.truncated.deadline, true);
  assert.ok(r.read.compiles < 5);
});

// Against the Firestore emulator (FIRESTORE_EMULATOR_HOST), the real readers.
test("reads Firestore through field masks, within the window", { skip: !process.env.FIRESTORE_EMULATOR_HOST && "no Firestore emulator" }, async () => {
  const { initializeApp } = await import("firebase-admin/app");
  const { getFirestore } = await import("firebase-admin/firestore");
  const { firestoreReads } = await import("../lib/c7-inventory.js");
  const app = initializeApp({ projectId: "demo-test" }, `c7-${Date.now()}`);
  const apiDb = getFirestore(app);
  const policyDb = getFirestore(app, "policy");
  const now = Date.parse("2026-12-07T00:00:00Z");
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
  const r = await runInventory({ reads, now: () => now });
  assert.deepEqual(r.chains.byRole, { head: 1 });
  assert.equal(r.tasks.totals["0000"] >= 2, true);
  assert.deepEqual(r.commands.nonTerminalWithL0000ByRevision, { "l0000r-x": 1 });
  assert.equal(r.plans["l0000-old"].plans, 1);
  const text = JSON.stringify(r);
  for (const leak of ["COMPILED-DATA", "REQUEST", "https://x", "e1", "e2", "e3"]) assert.equal(text.includes(leak), false, leak);
});
