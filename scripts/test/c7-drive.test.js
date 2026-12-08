// The C7 drive (scripts/lib/c7-drive.js) against a fake api with two tags: c7-off (L0000
// compiled; all-legacy chains held in the whole-chain store under rust-1) and c7-on (L0000
// interpreted except its exempt shapes; store entries under interp-1). The fake evaluates
// the drive's own fixtures, answers per-stage evidence, and shares L0179's stage cache across
// tags as the api does.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { BUDGET, BudgetExceeded, DeadlinePassed, DriveFailed, GATES, ISOLATION_BUDGET, SAMPLES, SHAPES, evaluateGates, evaluateGatesFromReport, programs, runDrive, runIsolation, runOf, selectL0179Fixture } from "../lib/c7-drive.js";

const FIXTURE = { ast: { 1: { tag: "STR", elts: ["sheet"] }, root: 1 }, base: { sheet: "s1", errors: null } };
const SMALL = { warmup: 12, warmupChainsPerShape: 1, internal: { cold: 4, warm: 3 }, external: { cold: 3, warm: 2 }, isolationPerShape: 2 };

const unbound = v => v === null || v === undefined || (typeof v === "object" && Object.keys(v).length === 0);
const strOf = code => Object.values(code).find(x => x?.tag === "STR")?.elts?.[0];
// The api hands each stage its upstream stage's envelope ({ data, errors }); the tail gets {}.
// Kernel languages (L0000, L0179) unwrap it; L0002, a legacy TypeScript language, doesn't.
const isEnvelope = v => Boolean(v) && typeof v === "object" && "data" in v && Array.isArray(v.errors);
const unwrap = v => (isEnvelope(v) ? v.data : v);
// L0002's compile, as ../l0002/packages/api/src/compile.js and compiler.js define it:
// HELLO gives { ...data, hello: data.hello ?? str }, PROG merges { ...val, ...data }, with
// `data` the input exactly as received.
export const l0002Contract = (input, str) => {
  const data = input || {};
  const val = { ...data, hello: data.hello !== undefined ? data.hello : str };
  return { ...val, ...data };
};
const evaluate = (task, envelope) => {
  const { lang, code } = task;
  const root = code[code.root]?.tag;
  const input = unwrap(envelope);
  if (lang === "0179") { const { errors: _e, ...rest } = unbound(input) ? {} : input; return { ...FIXTURE.base, ...rest }; }
  if (lang === "0002") return l0002Contract(envelope, strOf(code));
  if (root === "JSON") return JSON.parse(strOf(code));
  if (Object.values(code).some(x => x?.tag === "USE")) return unbound(input) ? {} : { ...input };
  if (Object.values(code).some(x => x?.tag === "DATA")) return unbound(input) ? { n: strOf(code) } : { n: strOf(code), ...input };
  return { n: strOf(code), v: 3 };
};
const exempt = t => t.lang === "0000" && (t.code[t.code.root]?.tag === "JSON" || Object.values(t.code).some(x => x?.tag === "USE"));

const world = (opts = {}) => {
  const { ms = () => 5, corruptWarmOn = 0, wrongL0002 = false, diagnostics = false, omitStages = false, corruptIsolationThird = false, stallAfter = Infinity, serverErrors = 0, leak = false } = opts;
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
    let envelope = {};
    for (let i = chain.length - 1; i >= 0; i--) {
      const t = chain[i];
      // As the api decides (D1c): an authored L0000 stage beside only legacy languages falls back.
      const others = chain.filter(x => x.lang !== "0000");
      const fallsBack = others.some(x => x.lang !== "0179") && !others.some(x => x.lang === "0179");
      const interpret = t.lang === "0179" || (tag === "on" && t.lang === "0000" && !exempt(t) && !fallsBack);
      if (interpret) {
        const key = `${t.lang}|${t.lang === "0000" ? tag : ""}|${JSON.stringify(t.code)}|${JSON.stringify(envelope)}`;
        const hit = stageCache.has(key);
        stageCache.add(key);
        stages.push({ stage: `s${i}`, lang: t.lang, run: "interpret", cache: hit ? "hit" : "miss" });
      } else {
        stages.push({ stage: `s${i}`, lang: t.lang, run: "legacy" });
      }
      let value = evaluate(t, envelope);
      if (wrongL0002 && t.lang === "0002") value = { ...value, hello: "wrong" };
      envelope = { data: value, errors: [] };
    }
    const value = envelope.data;
    const interpreted = stages.some(s => s.run === "interpret");
    // `leak`: c7-on reads and writes c7-off's namespace (an isolation failure).
    const storeKey = `${id}@${tag === "off" || leak ? "rust-1" : "interp-1"}`;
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
    auth: 1, apiTotal: 5345, "requests:off": 3105, "requests:on": 2240, posts: 805, isolation: 180, l0002: 620, verificationDocs: 60,
  });
  for (const [line, n] of Object.entries(r.budget.used)) assert.ok(n <= BUDGET[line], line);
  assert.equal(w.calls(), 5345);
  assert.equal(r.cold.attributed, 2 * (4 * SAMPLES.internal.cold + 2 * SAMPLES.external.cold));
  assert.deepEqual([r.isolation.onFirstMissed, r.isolation.onFirstExpected, r.isolation.offSecondHit, r.isolation.offSecondExpected, r.isolation.docsSeparate], [50, 50, 40, 40, 30]);
  assert.deepEqual(r.warmPairs, { total: 940, offFirst: 470, onFirst: 470 });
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
  // Shapes 3, 4 and 6 are exempt (3 by the D1c fallback): two documents per chain.
  assert.equal(r.budget.used.verificationDocs, 2 * 6);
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

// The live drive's first stop (2026-12-07): shape 4's expected value assumed L0002 unwraps its
// upstream envelope. It doesn't: the data task's envelope gains `hello`.
test("shape 4's expected value is L0002's contract applied to the data task's envelope", () => {
  const n = "N";
  const envelope = { data: { c7: n }, errors: [] };
  assert.deepEqual(SHAPES[4].expected(n), l0002Contract(envelope, n));
  assert.deepEqual(SHAPES[4].expected(n), { data: { c7: n }, errors: [], hello: n });
  // Shape 3's L0002 is the tail, given {}; its reader unwraps L0002's envelope.
  assert.deepEqual(l0002Contract({}, n), { hello: n });
  assert.deepEqual(SHAPES[3].expected(n), { n, hello: n });
});

// The actual L0002 compiler, when its repository is checked out beside this one.
const L0002 = new URL("../../../l0002/packages/api/src/compile.js", import.meta.url);
const haveL0002 = await readFile(L0002).then(() => true, () => false);
test("L0002's actual compiler gives shapes 3 and 4 their expected values", { skip: !haveL0002 && "../l0002 isn't checked out" }, async () => {
  const { compile } = await import(L0002.href);
  const n = "c7-nonce";
  const shape4 = await compile({ code: programs.l0002(n), data: { data: { c7: n }, errors: [] } });
  assert.deepEqual(shape4, { data: SHAPES[4].expected(n), errors: [] });
  const tail = await compile({ code: programs.l0002(n), data: {} });
  assert.deepEqual(tail, { data: { hello: n }, errors: [] });
});

// A failed drive reports how far it got and what it used, as counts only.
test("a failed drive keeps its progress: attempted, answered and confirmed per tag, and the budget used", async () => {
  const err = await runDrive({ io: world({ wrongL0002: true }).io, fixture: FIXTURE, samples: SMALL }).then(() => null, e => e);
  assert.ok(err instanceof DriveFailed);
  const p = err.progress;
  assert.ok(p, "progress is attached");
  assert.match(p.phase, /^cold off$/);
  // Both tags warm up before any cold request (interleaving): c7-on has only its warm-up.
  assert.ok(p.attempted.off > 0);
  assert.equal(p.attempted.on, SMALL.warmup);
  assert.equal(p.confirmed.on, SMALL.warmup);
  assert.ok(p.answered.off <= p.attempted.off);
  assert.ok(p.confirmed.off < p.answered.off, "the failing reply was answered but not confirmed");
  assert.equal(p.budgetUsed.apiTotal, p.attempted.off + p.attempted.on);
  assert.equal(p.budgetUsed.auth, 1);
  const text = JSON.stringify(p);
  for (const leak of ["\"id", "c7-c-", "HELLO", "sheet"]) assert.equal(text.includes(leak), false, leak);
});

// D1c (owner, 2026-12-07): an authored L0000 stage beside only legacy languages runs legacy
// on c7-on; with another interpreted stage, or none but L0000, it is interpreted.
test("runOf mirrors the api's fallback, so the drive's attribution expects it", () => {
  const authored = { lang: "0000", code: programs.reader("n") };
  const l0002 = { lang: "0002", code: programs.l0002("n") };
  const item = { lang: "0179", code: FIXTURE.ast };
  const dataTask = { lang: "0000", code: programs.dataTask({ a: 1 }) };
  assert.equal(runOf("on", [authored, l0002], authored), "legacy");
  assert.equal(runOf("on", [authored, l0002, dataTask], authored), "legacy");
  assert.equal(runOf("on", [authored, dataTask], authored), "interpret");
  assert.equal(runOf("on", [item, authored, l0002], authored), "interpret");
  assert.equal(runOf("off", [item, authored], authored), "legacy");
  assert.equal(runOf("on", [authored, dataTask], dataTask), "legacy");
  assert.equal(runOf("on", [authored, l0002], l0002), "legacy");
  assert.equal(runOf("off", [item], item), "interpret");
});

test("warm samples are paired and interleaved, alternating which tag goes first; cold keeps off then on", async () => {
  const w = world();
  const seen = [];
  const io = { ...w.io, http: async req => { if (req.method === "GET" || req.method === "POST" && req.path.startsWith("/compile")) seen.push(req.tag); return w.io.http(req); } };
  const r = await runDrive({ io, fixture: FIXTURE, samples: SMALL, limits: { concurrency: 1, minutes: 60, maxServerErrorRate: 0.01 } });
  const warmCount = 4 * 3 + 2 * 2;
  assert.deepEqual(r.warmPairs, { total: warmCount, offFirst: warmCount / 2, onFirst: warmCount / 2 });
  // With one request in flight the order is exact: warm-ups, then every cold off, every cold
  // on, then pairs off,on / on,off alternating.
  const coldN = 4 * 4 + 2 * 3;
  const afterWarmups = seen.slice(2 * SMALL.warmup);
  assert.deepEqual(afterWarmups.slice(0, coldN), Array(coldN).fill("off"));
  assert.deepEqual(afterWarmups.slice(coldN, 2 * coldN), Array(coldN).fill("on"));
  const pairs = afterWarmups.slice(2 * coldN, 2 * coldN + 2 * warmCount);
  for (let i = 0; i < warmCount; i++) assert.deepEqual(pairs.slice(2 * i, 2 * i + 2), i % 2 === 0 ? ["off", "on"] : ["on", "off"], `pair ${i}`);
  assert.equal(r.budget.used["requests:off"] - r.budget.used.posts, r.budget.used["requests:on"] + 12);
});

test("a failed gate keeps the latency percentiles and warm hit counts it was judged on", async () => {
  const w = world({ ms: tag => (tag === "on" ? 10000 : 1) });
  const err = await runDrive({ io: w.io, fixture: FIXTURE, samples: SMALL }).then(() => null, e => e);
  assert.ok(err instanceof DriveFailed && /latency gates failed/.test(err.message));
  assert.equal(err.progress.phase, "gates");
  assert.ok(Object.keys(err.progress.latency).some(k => k.startsWith("on:1:warm:")));
  assert.ok(err.progress.latency[Object.keys(err.progress.latency).find(k => k.startsWith("on:1:warm:"))].p95 >= 10000);
  assert.ok(err.progress.warmHitRates["off:4"].n > 0);
  assert.ok(err.progress.warmPairs.total > 0);
});

// The one-sided exempt gate (owner, 2026-12-08): p95(on) <= 1.10 x p95(off), same hit rate.
const judge = (on, off, hits = { on: [10, 10], off: [10, 10] }) => {
  const p95 = (tag, shape) => (SHAPES[shape].exempt ? (tag === "on" ? on : off) : 100);
  const hitCounts = {};
  for (const shape of [1, 2, 3, 4, 5, 6]) for (const tag of ["on", "off"]) hitCounts[`${tag}:${shape}`] = { hit: hits[tag][0], n: hits[tag][1] };
  return evaluateGates({ p95, count: () => 0, hitCounts, gates: GATES });
};
test("exempt shapes: faster passes, up to 10% slower passes, beyond 10% fails, a changed hit rate fails", () => {
  assert.deepEqual(judge(174, 315), []);
  assert.deepEqual(judge(110, 100), []);
  assert.equal(judge(111, 100).length, 3);
  assert.match(judge(111, 100)[0], /\(exempt\): p95 111 ms > 1\.1 x 100 ms/);
  const changed = judge(100, 100, { on: [9, 10], off: [10, 10] });
  assert.equal(changed.length, 3);
  assert.ok(changed.every(f => /warm hit rate changed/.test(f)));
});
test("a faster c7-on passes the drive's exempt gates", async () => {
  const w = world({ ms: (tag, chain) => (tag === "on" && chain.some(exempt) ? 5 : 10) });
  const r = await runDrive({ io: w.io, fixture: FIXTURE, samples: SMALL });
  assert.equal(r.gates, "passed");
});
test("the third drive's saved report passes under the amended rule (it failed the symmetric one)", async () => {
  const report = JSON.parse(await readFile(new URL("../../docs/evidence/c7-plan/drives/drive-3-2026-12-08.json", import.meta.url), "utf8"));
  assert.equal(report.ok, false);
  assert.match(report.failure, /more than 10% apart/);
  assert.deepEqual(evaluateGatesFromReport({ latency: report.progress.latency, warmHitRates: report.progress.warmHitRates }), []);
});

// The isolation-only run (owner, 2026-12-08).
test("the isolation-only run uses exactly its budget, and shows isolation", async () => {
  const w = world();
  const r = await runIsolation({ io: w.io, fixture: FIXTURE });
  assert.equal(r.mode, "isolation");
  assert.deepEqual(r.budget.used, { auth: 1, apiTotal: 230, "requests:off": 170, "requests:on": 60, posts: 50, isolation: 180, l0002: 60, verificationDocs: 60 });
  for (const [line, n] of Object.entries(r.budget.used)) assert.ok(n <= ISOLATION_BUDGET[line], line);
  assert.equal(w.calls(), 230);
  assert.deepEqual([r.isolation.chains, r.isolation.onFirstMissed, r.isolation.onFirstExpected, r.isolation.offSecondHit, r.isolation.offSecondExpected, r.isolation.docsSeparate], [60, 50, 50, 40, 40, 30]);
});
test("the isolation-only run fails when c7-on is served c7-off's entries, or a read is corrupted", async () => {
  await assert.rejects(runIsolation({ io: world({ leak: true }).io, fixture: FIXTURE }), e => e instanceof DriveFailed);
  await assert.rejects(runIsolation({ io: world({ corruptIsolationThird: true }).io, fixture: FIXTURE }), e => e instanceof DriveFailed && /isolation/.test(e.message));
});
test("the isolation-only run keeps at most 16 requests in flight, stops at its deadline, and outputs no ids", async () => {
  const w = world();
  let inFlight = 0;
  let peak = 0;
  const io = { ...w.io, http: async req => { inFlight++; peak = Math.max(peak, inFlight); await new Promise(resolve => setImmediate(resolve)); try { return await w.io.http(req); } finally { inFlight--; } } };
  const r = await runIsolation({ io, fixture: FIXTURE });
  assert.ok(peak <= 16, `peak ${peak}`);
  const text = JSON.stringify(r);
  for (const leak of ["\"id", "c7-i-", "HELLO", "sheet"]) assert.equal(text.includes(leak), false, leak);
  await assert.rejects(runIsolation({ io: world({ stallAfter: 10 }).io, fixture: FIXTURE, deadlineMs: 100 }), e => e instanceof DeadlinePassed);
});

// Review of #567: unusable measurements never pass. Each case corrupts the committed third
// report, which itself passes.
const THIRD = new URL("../../docs/evidence/c7-plan/drives/drive-3-2026-12-08.json", import.meta.url);
const corrupted = async mutate => {
  const report = JSON.parse(await readFile(THIRD, "utf8"));
  const { latency, warmHitRates } = report.progress;
  mutate(latency, warmHitRates);
  return { latency, warmHitRates };
};
test("malformed saved measurements fail: bad p95s, empty samples, inconsistent hit counts", async () => {
  const cases = {
    "every p95 a string": l => { for (const k of Object.keys(l)) l[k].p95 = "invalid"; },
    "a null p95": l => { l["on:4:warm:hit"].p95 = null; },
    "a negative p95": l => { l["off:6:warm:hit"].p95 = -1; },
    "an infinite p95 (as JSON writes it, null)": l => { l["on:1:warm:hit"].p95 = JSON.parse(JSON.stringify(Infinity)); },
    "zero samples": l => { l["on:3:warm:hit"].n = 0; },
    "a fractional sample count": l => { l["off:2:warm:hit"].n = 1.5; },
    "hits beyond n": (l, h) => { h["on:5"].hit = h["on:5"].n + 1; },
    "hit counts missing for a shape": (l, h) => { delete h["off:3"]; },
    "hit counts that disagree with the samples": (l, h) => { h["on:6"].n -= 1; h["on:6"].hit -= 1; },
    "zero hit counts with samples": (l, h) => { h["off:1"] = { hit: 0, n: 0 }; },
  };
  for (const [name, mutate] of Object.entries(cases)) {
    const failures = evaluateGatesFromReport(await corrupted(mutate));
    assert.ok(failures.length > 0, `${name} passed`);
  }
  assert.deepEqual(evaluateGatesFromReport(await corrupted(() => {})), []);
  assert.ok(evaluateGatesFromReport({}).length > 0);
});
test("evaluateGates itself refuses unusable p95s and hit counts", () => {
  const hitCounts = Object.fromEntries([1, 2, 3, 4, 5, 6].flatMap(s => [[`on:${s}`, { hit: 5, n: 5 }], [`off:${s}`, { hit: 5, n: 5 }]]));
  for (const bad of ["invalid", Number.NaN, -5, Infinity]) {
    assert.ok(evaluateGates({ p95: () => bad, count: () => 0, hitCounts }).length > 0, String(bad));
  }
  assert.ok(evaluateGates({ p95: () => 100, count: () => 0, hitCounts: {} }).length > 0);
  assert.deepEqual(evaluateGates({ p95: () => 100, count: () => 0, hitCounts }), []);
});
test("scripts/c7-gates.js exits non-zero for a malformed report, zero for the third report", async () => {
  const { execFileSync } = await import("node:child_process");
  const { mkdtempSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const CLI = new URL("../c7-gates.js", import.meta.url).pathname;
  const dir = mkdtempSync(join(tmpdir(), "c7-gates-"));
  const bad = join(dir, "bad.json");
  const report = JSON.parse(await readFile(THIRD, "utf8"));
  for (const k of Object.keys(report.progress.latency)) report.progress.latency[k].p95 = "invalid";
  writeFileSync(bad, JSON.stringify(report));
  assert.throws(() => execFileSync("node", [CLI, bad], { stdio: "pipe" }), e => e.status === 1 && JSON.parse(e.stdout).passed === false);
  assert.equal(JSON.parse(execFileSync("node", [CLI, THIRD.pathname], { encoding: "utf8" })).passed, true);
});
