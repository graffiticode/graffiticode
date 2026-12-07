// The C7 drive (scripts/lib/c7-drive.js) against a fake api with two tags: c7-off (L0000
// compiled; all-legacy chains held in the whole-chain store under rust-1) and c7-on (L0000
// interpreted except its exempt shapes; store entries under interp-1). The fake evaluates
// the drive's own fixtures, answers per-stage evidence, and shares L0179's stage cache across
// tags as the api does.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { BUDGET, BudgetExceeded, DeadlinePassed, DriveFailed, SAMPLES, runDrive, selectL0179Fixture } from "../lib/c7-drive.js";

const FIXTURE = { ast: { 1: { tag: "STR", elts: ["sheet"] }, root: 1 }, base: { sheet: "s1", errors: null } };
const SMALL = { warmup: 12, warmupChainsPerShape: 1, internal: { cold: 4, warm: 3 }, external: { cold: 3, warm: 2 }, isolationPerShape: 2 };

const unbound = v => v === null || v === undefined || (typeof v === "object" && Object.keys(v).length === 0);
const strOf = code => Object.values(code).find(x => x?.tag === "STR")?.elts?.[0];
const evaluate = (task, input) => {
  const { lang, code } = task;
  const root = code[code.root]?.tag;
  if (lang === "0179") { const { errors: _e, ...rest } = unbound(input) ? {} : input; return { ...FIXTURE.base, ...rest }; }
  if (lang === "0002") { const data = unbound(input) ? {} : input; const v = { ...data, hello: data.hello ?? strOf(code) }; return { ...v, ...data }; }
  if (root === "JSON") return JSON.parse(strOf(code));
  if (Object.values(code).some(x => x?.tag === "USE")) return unbound(input) ? {} : { ...input };
  if (Object.values(code).some(x => x?.tag === "DATA")) return unbound(input) ? { n: strOf(code) } : { n: strOf(code), ...input };
  return { n: strOf(code), v: 3 };
};
const exempt = t => t.lang === "0000" && (t.code[t.code.root]?.tag === "JSON" || Object.values(t.code).some(x => x?.tag === "USE"));

const world = (opts = {}) => {
  const { ms = () => 5, corruptWarmOn = 0, wrongL0002 = false, diagnostics = false, omitStages = false, corruptIsolationThird = false, stallAfter = Infinity, serverErrors = 0 } = opts;
  const tasks = new Map();
  const store = new Map();
  const stageCache = new Set();
  const seen = { off: new Map(), on: new Map() };
  let ids = 0;
  let calls = 0;
  let errorsLeft = serverErrors;
  let corruptLeft = corruptWarmOn;
  const isoReads = new Map();
  const run = (tag, chain, id) => {
    const stages = [];
    let value = {};
    for (let i = chain.length - 1; i >= 0; i--) {
      const t = chain[i];
      const interpret = t.lang === "0179" || (tag === "on" && t.lang === "0000" && !exempt(t));
      if (interpret) {
        const key = `${t.lang}|${t.lang === "0000" ? tag : ""}|${JSON.stringify(t.code)}|${JSON.stringify(value)}`;
        const hit = stageCache.has(key);
        stageCache.add(key);
        stages.push({ stage: `s${i}`, lang: t.lang, run: "interpret", cache: hit ? "hit" : "miss" });
      } else {
        stages.push({ stage: `s${i}`, lang: t.lang, run: "legacy" });
      }
      value = evaluate(t, value);
      if (wrongL0002 && t.lang === "0002") value = { ...value, hello: "wrong" };
    }
    const interpreted = stages.some(s => s.run === "interpret");
    const storeKey = `${id}@${tag === "off" ? "rust-1" : "interp-1"}`;
    if (!interpreted && store.has(storeKey)) return { data: store.get(storeKey), evidence: { source: "compile", cache: "hit" } };
    const data = { data: value, errors: diagnostics ? [{ message: "warn", severity: "warning" }] : [] };
    if (!interpreted) store.set(storeKey, data);
    return { data, evidence: { source: "compile", ...(omitStages && tag === "on" ? {} : { stages }) } };
  };
  const http = async ({ tag, method, path, body }) => {
    calls += 1;
    if (calls > stallAfter) return new Promise(() => {});
    if (method === "POST" && path === "/task") {
      // As routes/tasks.js: each task stored on its own, one id or an array of them.
      const list = Array.isArray(body.task) ? body.task : [body.task];
      const posted = list.map(t => { const id = `id${ids++}`; tasks.set(id, t); return id; });
      return { status: 200, json: { data: { id: posted.length === 1 ? posted[0] : posted } }, ms: 1 };
    }
    if (errorsLeft > 0) { errorsLeft -= 1; return { status: 503, json: null, ms: 1 }; }
    let chain;
    let id;
    if (method === "POST") {
      chain = [{ lang: "0179", code: body.item.code }, { lang: "0000", code: { 1: { tag: "STR", elts: [JSON.stringify(body.item.data)] }, 2: { tag: "JSON", elts: [1] }, root: 2 } }];
      id = `view:${JSON.stringify(body.item.data)}`;
    } else {
      id = decodeURIComponent(path.match(/id=([^&]+)/)[1]);
      // A chain id is its tasks' ids joined with "+"; a comma would be two ids.
      if (id.includes(",")) return { status: 200, json: { data: [], evidence: [] }, ms: 1 };
      chain = id.split("+").map(x => tasks.get(x));
    }
    const n = (seen[tag].get(id) ?? 0) + 1;
    seen[tag].set(id, n);
    const { data, evidence } = run(tag, chain, id);
    let answer = data;
    if (tag === "on" && n > 1 && corruptLeft > 0 && !String(id).startsWith("view")) { corruptLeft -= 1; answer = { ...data, data: { ...data.data, corrupted: true } }; }
    if (corruptIsolationThird && JSON.stringify(chain).includes("c7-i-")) {
      const k = (isoReads.get(id) ?? 0) + 1;
      isoReads.set(id, k);
      if (k === 3) answer = { ...data, data: { ...data.data, corrupted: true } };
    }
    return { status: 200, json: { data: answer, evidence: [{ id, ...evidence }] }, ms: ms(tag, chain) };
  };
  const io = {
    authenticate: async () => (opts.stallAuth ? new Promise(() => {}) : "token"),
    http,
    isolationDocs: async list => list.map(id => ({ rust1: store.has(`${id}@rust-1`), interp1: store.has(`${id}@interp-1`) })),
  };
  return { io, calls: () => calls };
};

test("the default samples pass on a faithful api and fit the plan's budget exactly", async () => {
  const w = world();
  const r = await runDrive({ io: w.io, fixture: FIXTURE });
  assert.equal(r.gates, "passed");
  assert.deepEqual(r.budget.used, {
    auth: 1, apiTotal: 5345, "requests:off": 3105, "requests:on": 2240, posts: 805, isolation: 180, l0002: 620, verificationDocs: 40,
  });
  for (const [line, n] of Object.entries(r.budget.used)) assert.ok(n <= BUDGET[line], line);
  assert.equal(w.calls(), 5345);
  assert.equal(r.cold.attributed, 2 * (4 * SAMPLES.internal.cold + 2 * SAMPLES.external.cold));
  assert.deepEqual([r.isolation.onFirstMissed, r.isolation.onFirstExpected, r.isolation.offSecondHit, r.isolation.offSecondExpected, r.isolation.docsSeparate], [50, 50, 40, 40, 20]);
});

// Review of #556, point 1: the gates are enforced.
test("a slow c7-on fails the latency gate", async () => {
  const w = world({ ms: tag => (tag === "on" ? 10000 : 1) });
  await assert.rejects(runDrive({ io: w.io, fixture: FIXTURE, samples: SMALL }), e => e instanceof DriveFailed && /latency gates failed/.test(e.message));
});
test("an exempt shape more than 10% slower on c7-on fails its gate", async () => {
  const w = world({ ms: (tag, chain) => (tag === "on" && chain.every(t => t.lang !== "0179") && chain.some(exempt) && !chain.some(t => t.lang === "0000" && !exempt(t)) ? 20 : 10) });
  await assert.rejects(runDrive({ io: w.io, fixture: FIXTURE, samples: SMALL }), e => e instanceof DriveFailed && /exempt/.test(e.message));
});
test("samples without per-request cache evidence fail the drive, cold or warm", async () => {
  await assert.rejects(runDrive({ io: world({ omitStages: true }).io, fixture: FIXTURE, samples: SMALL }), e => e instanceof DriveFailed && /unattributable/.test(e.message));
});

// Review of #556, point 2: every measured reply is checked.
test("corrupted warm replies fail the drive", async () => {
  await assert.rejects(runDrive({ io: world({ corruptWarmOn: 3 }).io, fixture: FIXTURE, samples: SMALL }), e => e instanceof DriveFailed && /(differs from c7-off|expected value)/.test(e.message));
});
test("a value both tags get wrong fails against its expected value", async () => {
  await assert.rejects(runDrive({ io: world({ wrongL0002: true }).io, fixture: FIXTURE, samples: SMALL }), e => e instanceof DriveFailed && /expected value/.test(e.message));
});
test("diagnostics fail the drive, even a warning both tags report", async () => {
  await assert.rejects(runDrive({ io: world({ diagnostics: true }).io, fixture: FIXTURE, samples: SMALL }), e => e instanceof DriveFailed && /diagnostics/.test(e.message));
});
test("a corrupted final isolation read fails the drive", async () => {
  await assert.rejects(runDrive({ io: world({ corruptIsolationThird: true }).io, fixture: FIXTURE, samples: SMALL }), e => e instanceof DriveFailed && /isolation/.test(e.message));
});

// Review of #556, point 3: one deadline bounds every operation.
test("a stalled request ends the drive at its deadline", async () => {
  const t0 = Date.now();
  await assert.rejects(runDrive({ io: world({ stallAfter: 30 }).io, fixture: FIXTURE, samples: SMALL, deadlineMs: 100 }), e => e instanceof DeadlinePassed);
  assert.ok(Date.now() - t0 < 2000);
});
test("a stalled authentication ends the drive at its deadline", async () => {
  await assert.rejects(runDrive({ io: world({ stallAuth: true }).io, fixture: FIXTURE, samples: SMALL, deadlineMs: 50 }), e => e instanceof DeadlinePassed);
});
test("every io call receives the deadline's signal, aborted when it passes", async () => {
  let seen = null;
  const w = world();
  const io = { ...w.io, isolationDocs: async (_ids, { signal }) => { seen = signal; return new Promise(() => {}); } };
  await assert.rejects(runDrive({ io, fixture: FIXTURE, samples: SMALL, deadlineMs: 400 }), e => e instanceof DeadlinePassed);
  assert.equal(seen?.aborted, true);
});

// Review of #556, point 4: the committed corpus yields a fixture.
test("the committed L0179 corpus yields a fixture with a parsed expected value", async () => {
  const cases = JSON.parse(await readFile(new URL("../../languages/l0179/crates/core/tests/conformance/cases.json", import.meta.url), "utf8"));
  const f = selectL0179Fixture(cases);
  assert.ok(f, "a fixture is selected");
  assert.equal(typeof f.base, "object");
  assert.ok(f.ast && f.ast.root !== undefined);
  // The old predicate (`!c.data`) matched none: every case's data is {}.
  assert.equal(cases.filter(c => !c.data).length, 0);
});

// Review of #556, point 5: the budget counts what is fetched and sent.
test("posts and isolation requests count against their tag, and isolation documents two per chain", async () => {
  const r = await runDrive({ io: world().io, fixture: FIXTURE, samples: SMALL });
  const posts = 4 * 3 + 3 * 2 + 3 * 1 + 5 * 2;
  assert.equal(r.budget.used.posts, posts);
  assert.equal(r.budget.used["requests:off"], posts + 12 + (4 * 4 + 2 * 3) + (4 * 3 + 2 * 2) + 2 * 12);
  assert.equal(r.budget.used["requests:on"], 12 + (4 * 4 + 2 * 3) + (4 * 3 + 2 * 2) + 12);
  assert.equal(r.budget.used.verificationDocs, 2 * 4);
});
test("a call that would exceed its budget line is refused before it is sent", async () => {
  const w = world();
  await assert.rejects(runDrive({ io: w.io, fixture: FIXTURE, samples: SMALL, caps: { ...BUDGET, l0002: 5 } }), e => e instanceof BudgetExceeded && /l0002/.test(e.message));
});
test("more than 1% 5xx stops the drive", async () => {
  await assert.rejects(runDrive({ io: world({ serverErrors: 3 }).io, fixture: FIXTURE, samples: { ...SMALL, internal: { cold: 30, warm: 3 } } }), e => e instanceof DriveFailed);
});
test("its output carries no chain ids, nonces or programs", async () => {
  const r = await runDrive({ io: world().io, fixture: FIXTURE, samples: SMALL });
  const text = JSON.stringify(r);
  for (const leak of ["\"id0", "c7-c-", "c7-i-", "HELLO", "sheet"]) assert.equal(text.includes(leak), false, leak);
});

// A live finding before B (2026-12-07): POST /task answers an array of ids for a chain, and
// the chain's id is them joined with "+". The drive once required a single id string.
test("posts each chain as its tasks' ids joined with +", async () => {
  const seen = [];
  const w = world();
  const io = { ...w.io, http: async req => { if (req.method === "GET") seen.push(decodeURIComponent(req.path.match(/id=([^&]+)/)[1])); return w.io.http(req); } };
  await runDrive({ io, fixture: FIXTURE, samples: SMALL });
  assert.ok(seen.some(id => /^id\d+\+id\d+$/.test(id)), "a two-task chain is addressed as a+b");
  assert.ok(seen.every(id => !id.includes(",")));
});
