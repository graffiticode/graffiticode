// The C7 drive (scripts/lib/c7-drive.js) against a fake api with two tags: c7-off (L0000
// compiled; legacy chains held in the whole-chain store under rust-1) and c7-on (L0000
// interpreted, except its exempt shapes, stored under interp-1).
import { test } from "node:test";
import assert from "node:assert/strict";
import { BUDGET, BudgetExceeded, DriveFailed, SAMPLES, SHAPES, runDrive } from "../lib/c7-drive.js";

const ITEM = { 1: { tag: "STR", elts: ["sheet"] }, root: 1 };

const world = ({ breakOn = null, leak = false, dropFixture = false, serverErrors = 0 } = {}) => {
  const tasks = new Map();
  const store = new Map(); // `${id}@${generation}` -> data
  let ids = 0;
  let errorsLeft = serverErrors;
  const calls = { total: 0, byTag: { off: 0, on: 0 }, l0002: 0 };
  const answer = (chain, n) => ({ by: chain.map(t => t.lang).join("+"), n, ...(chain.some(t => t.lang === "0002") ? { hello: n } : {}) });
  const http = async ({ tag, method, path, body }) => {
    calls.total += 1;
    calls.byTag[tag] += 1;
    if (method === "POST" && path === "/task") {
      const id = `id${ids++}`;
      const n = JSON.stringify(body.task).match(/c7-[a-z]-\d-[0-9a-f-]+/)[0];
      tasks.set(id, { chain: body.task, n });
      return { status: 200, json: { data: { id } }, ms: 1 };
    }
    if (method === "POST" && path === "/compile") return { status: 200, json: { data: { by: "0179", form: body.item.data } }, ms: 5 };
    if (errorsLeft > 0) { errorsLeft -= 1; return { status: 503, json: null, ms: 1 }; }
    const id = decodeURIComponent(path.match(/id=([^&]+)/)[1]);
    const { chain, n } = tasks.get(id);
    if (chain.some(t => t.lang === "0002")) calls.l0002 += 1;
    const shape = Number(Object.entries(SHAPES).find(([, s]) => s.tasks(n, ITEM).length === chain.length && JSON.stringify(s.tasks(n, ITEM)) === JSON.stringify(chain))?.[0]);
    const stored = tag === "off" ? SHAPES[shape].storedOff : SHAPES[shape].exempt;
    const gen = tag === "off" || leak ? "rust-1" : "interp-1";
    const key = `${id}@${gen}`;
    let data = answer(chain, n);
    if (breakOn && tag === "on" && shape === breakOn) data = { ...data, changed: true };
    if (dropFixture && shape === 3) data = { by: "x" };
    const hit = stored && store.has(key);
    if (stored && !hit) store.set(key, data);
    return { status: 200, json: { data: hit ? store.get(key) : data, evidence: [{ id, source: "compile", ...(hit ? { cache: "hit" } : {}) }] }, ms: hit ? 2 : 10 };
  };
  const io = {
    http,
    stageCounts: async () => ({ miss: 1, hit: 1, other: 0 }),
    isolationDocs: async list => list.map(id => ({ rust1: store.has(`${id}@rust-1`), interp1: store.has(`${id}@interp-1`) })),
  };
  return { io, calls, store };
};
const SMALL = { warmup: 12, warmupChainsPerShape: 1, internal: { cold: 4, warm: 3 }, external: { cold: 3, warm: 2 }, isolationPerShape: 2 };

test("the default samples fit the plan's budget exactly as §11 B reconciles it", async () => {
  const w = world();
  const r = await runDrive({ io: w.io, item: ITEM });
  const used = r.budget.used;
  assert.equal(used.posts, 740 + 15 + 50);
  assert.equal(used["perTag:off"], 2180);
  assert.equal(used["perTag:on"], 2180);
  assert.equal(used.isolation, 180);
  assert.equal(used.apiTotal, 805 + 2 * 2180 + 180);
  assert.equal(used.l0002, 2 * 280 + 60);
  assert.equal(w.calls.l0002 <= used.l0002, true);
  for (const [line, n] of Object.entries(used)) assert.ok(n <= BUDGET[line.split(":")[0]], `${line} ${n}`);
  assert.equal(w.calls.total, used.apiTotal);
  assert.equal(r.mismatches, 0);
  // Every measured cold request was confirmed by its evidence, the view ones by telemetry.
  assert.equal(r.cold.unconfirmed, 0);
  assert.equal(r.cold.byTelemetry, 2 * SAMPLES.internal.cold);
  assert.deepEqual(
    [r.isolation.onFirstMissed, r.isolation.onFirstExpected, r.isolation.offSecondHit, r.isolation.offSecondExpected, r.isolation.docsSeparate],
    [50, 50, 40, 40, 20]);
});

test("a correctness mismatch fails the drive", async () => {
  await assert.rejects(runDrive({ io: world({ breakOn: 2 }).io, item: ITEM, samples: SMALL }), e => e instanceof DriveFailed && /mismatch/.test(e.message));
});

test("an L0002 answer without the fixture's value fails the drive", async () => {
  await assert.rejects(runDrive({ io: world({ dropFixture: true }).io, item: ITEM, samples: SMALL }), e => e instanceof DriveFailed && /L0002/.test(e.message));
});

test("a call that would exceed its budget line is refused before it is sent", async () => {
  const w = world();
  await assert.rejects(runDrive({ io: w.io, item: ITEM, samples: SMALL, caps: { ...BUDGET, l0002: 5 } }), e => e instanceof BudgetExceeded && /l0002/.test(e.message));
  assert.ok(w.calls.l0002 <= 5);
});

test("more than 1% 5xx stops the drive", async () => {
  await assert.rejects(runDrive({ io: world({ serverErrors: 3 }).io, item: ITEM, samples: { ...SMALL, internal: { cold: 40, warm: 3 } } }), e => e instanceof DriveFailed && /5xx/.test(e.message));
});

test("cache isolation fails if c7-on is served c7-off's entries", async () => {
  await assert.rejects(runDrive({ io: world({ leak: true }).io, item: ITEM, samples: SMALL }), e => e instanceof DriveFailed && /isolation/.test(e.message));
});

test("its output carries no chain ids, nonces or programs", async () => {
  const r = await runDrive({ io: world().io, item: ITEM, samples: SMALL });
  const text = JSON.stringify(r);
  for (const leak of ["\"id0", "c7-c-", "c7-i-", "HELLO", "sheet"]) assert.equal(text.includes(leak), false, leak);
});
