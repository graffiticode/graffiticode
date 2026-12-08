// The C7 drive (docs/c7-l0000-interpreter-plan.md §6, §11 B): the same synthetic chains
// through `c7-off` (production, L0000 compiled) and `c7-on` (the staged candidate, L0000
// interpreted), as the verify account, within a budget that counts every call, under one
// deadline that bounds every operation.
//
// A sample counts only with attributable evidence: the api's per-request
// `?evidence=generations` (its `cache` and per-stage `stages`, api #558). Every reply
// (warm-up included) must carry its shape's expected value and no diagnostics, and every
// c7-on reply must equal c7-off's for the same chain. The acceptance gates are enforced,
// not just reported. The output is counts and latencies only: no ids, tokens or programs.
//
// Everything that talks to the world is injected, so it is all tested offline
// (scripts/test/c7-drive.test.js).

import { randomUUID } from "node:crypto";

// The plan's budget (§11 B). A call that would exceed a line is refused before it starts.
//   requests:off / requests:on  every api request to that tag (posts go to c7-off)
//   apiTotal                    every api request
//   posts                       chain posts (also on requests:off)
//   isolation                   the off -> on -> off requests (also on requests:<tag>)
//   l0002                       requests whose chain has an L0002 stage
//   verificationDocs            documents fetched to check cache isolation (two per chain)
//   auth                        verify key exchanges
export const BUDGET = Object.freeze({
  "requests:off": 3150,
  "requests:on": 2300,
  apiTotal: 5500,
  posts: 1000,
  isolation: 200,
  l0002: 650,
  verificationDocs: 150,
  auth: 5,
});
// The isolation-only run (owner, 2026-12-08): 60 fresh chains (50 posted; the 10 view chains
// are posted by their first POST /compile), 180 comparison requests.
export const ISOLATION_BUDGET = Object.freeze({
  "requests:off": 170,
  "requests:on": 60,
  apiTotal: 230,
  posts: 50,
  isolation: 180,
  l0002: 60,
  verificationDocs: 60,
  auth: 1,
});
export const SAMPLES = Object.freeze({
  warmup: 300,
  warmupChainsPerShape: 5,
  internal: { cold: 200, warm: 200 }, // shapes 1, 2, 5, 6
  external: { cold: 70, warm: 70 }, // shapes 3, 4 (L0002)
  isolationPerShape: 10,
});
// The gates (§6): warm p95(on) <= 1.5 x p95(off) + 100 ms per shape (and per hit/miss class
// when both tags have at least `minClassSamples`). Exempt shapes: one-sided (owner,
// 2026-12-08), failing only when p95(on) > 1.10 x p95(off), with the same warm hit rate.
export const GATES = Object.freeze({ ratio: 1.5, slackMs: 100, exemptTolerance: 0.1, minClassSamples: 20 });
export const LIMITS = Object.freeze({ concurrency: 16, minutes: 60, maxServerErrorRate: 0.01 });

export class BudgetExceeded extends Error {}
export class DriveFailed extends Error {}
export class DeadlinePassed extends Error {}
const DEADLINE = Symbol("deadline");

export const budget = (caps = BUDGET) => {
  const used = {};
  return {
    used,
    spend(lines, n = 1) {
      for (const line of lines) if ((used[line] ?? 0) + n > caps[line]) throw new BudgetExceeded(`${line}: ${used[line] ?? 0} + ${n} > ${caps[line]}`);
      for (const line of lines) used[line] = (used[line] ?? 0) + n;
    },
  };
};

// Programs, as the parser writes them. A program's value is its last expression.
const node = (tag, elts) => ({ tag, elts });
export const programs = {
  // `{n: "<nonce>" v: add 1 2}..`: authored, constant (a plan, D1b). Value { n, v: 3 }.
  authored: n => ({ 1: node("TAG", ["n"]), 2: node("STR", [n]), 3: node("BINDING", [1, 2]), 4: node("TAG", ["v"]), 5: node("NUM", ["1"]), 6: node("NUM", ["2"]), 7: node("ADD", [5, 6]), 8: node("BINDING", [4, 7]), 9: node("RECORD", [3, 8]), 10: node("EXPRS", [9]), 11: node("PROG", [10]), root: 11 }),
  // `data {n: "<nonce>"}..`: authored, reads its input. Value: { n } with a bound record
  // input laid over it, or { n } alone when the input is unbound.
  reader: n => ({ 1: node("TAG", ["n"]), 2: node("STR", [n]), 3: node("BINDING", [1, 2]), 4: node("RECORD", [3]), 5: node("DATA", [4]), 6: node("EXPRS", [5]), 7: node("PROG", [6]), root: 7 }),
  // `"<nonce>" data use "0179"..`: exempt (D4). Value: `data use`'s, {} for an unbound input.
  withUse: n => ({ 1: node("STR", [n]), 3: node("STR", ["0179"]), 5: node("USE", [3]), 7: node("DATA", [5]), 9: node("EXPRS", [1, 7]), 10: node("PROG", [9]), root: 10 }),
  // The JSON data-task shape (exempt, D1).
  dataTask: data => ({ 1: node("STR", [JSON.stringify(data)]), 2: node("JSON", [1]), root: 2 }),
  // L0002's pure fixture, `hello "<nonce>"..`: { ...input, hello } (../l0002 compiler.js).
  l0002: n => ({ 1: node("STR", [n]), 2: node("HELLO", [1]), 3: node("EXPRS", [2]), 4: node("PROG", [3]), root: 4 }),
};

// The L0179 fixture: a conformance item with no input of its own and a clean expected value.
// Its PROG lays its upstream data (less `errors`) over its value (crates/core/src/lib.rs, prog).
export const selectL0179Fixture = cases => {
  const c = cases.find(x => x && Object.keys(x.data ?? {}).length === 0 && typeof x.expect?.text === "string" &&
    !/error/i.test(x.expect.text) && JSON.stringify(x.ast).length < 600);
  if (!c) return null;
  const base = JSON.parse(c.expect.text);
  if (!base || typeof base !== "object" || Array.isArray(base)) return null;
  return { ast: c.ast, base };
};
const overlay = (base, upstream) => {
  const { errors: _e, ...rest } = upstream ?? {};
  return { ...base, ...rest };
};

// Each shape: its chain (head first), the L0000 stages it has (by position), whether those
// are exempt, its expected value, and how its request is sent.
export const SHAPES = {
  1: { tasks: (n) => [{ lang: "0000", code: programs.authored(n) }, { lang: "0000", code: programs.dataTask({ c7: n }) }], expected: n => ({ n, v: 3 }) },
  2: { tasks: (n, f) => [{ lang: "0179", code: f.ast }, { lang: "0000", code: programs.reader(n) }], expected: (n, f) => overlay(f.base, { n }) },
  // An authored L0000 stage beside only a legacy language: on c7-on it falls back to the
  // legacy path (D1c), so the chain keeps the whole-chain store, as an exempt shape does.
  3: { external: true, exempt: true, tasks: n => [{ lang: "0000", code: programs.reader(n) }, { lang: "0002", code: programs.l0002(n) }], expected: n => ({ n, hello: n }) },
  // L0002 is a legacy TypeScript language: the api hands a stage its upstream envelope
  // ({ data, errors }), and L0002's compile passes it to HELLO and PROG as it is, without
  // unwrapping (../l0002/packages/api/src/compile.js). So the data task's envelope gains
  // `hello`. (Kernel languages unwrap an envelope; shape 3's L0002 is the tail, given {}.)
  4: { external: true, exempt: true, tasks: n => [{ lang: "0002", code: programs.l0002(n) }, { lang: "0000", code: programs.dataTask({ c7: n }) }], expected: n => ({ data: { c7: n }, errors: [], hello: n }) },
  5: { view: true, tasks: (n, f) => [{ lang: "0179", code: f.ast }], expected: (n, f) => overlay(f.base, { c7: n }) },
  6: { exempt: true, tasks: n => [{ lang: "0000", code: programs.withUse(n) }], expected: () => ({}) },
};
const SHAPE_IDS = Object.keys(SHAPES).map(Number);
// How each stage runs on a tag, as the api decides it (interpret.js legacyOnlyTask and
// l0000FallsBack): L0179 is interpreted on both tags; an authored L0000 stage is interpreted
// on c7-on only, and not in a chain whose only other languages are legacy (D1c); L0000's
// exempt stages and every other language run legacy.
const exemptL0000 = task => task.code?.[task.code.root]?.tag === "JSON" || Object.values(task.code ?? {}).some(x => x?.tag === "USE");
export const runOf = (tag, chain, task) => {
  if (task.lang === "0179") return "interpret";
  if (task.lang !== "0000" || tag !== "on" || exemptL0000(task)) return "legacy";
  const others = chain.filter(t => t.lang !== "0000");
  const fallsBack = others.some(t => t.lang !== "0179") && !others.some(t => t.lang === "0179");
  return fallsBack ? "legacy" : "interpret";
};

// Key-order-insensitive equality, for expected values (c7-on vs c7-off compares exact text).
const canon = v => (Array.isArray(v) ? v.map(canon) : v && typeof v === "object" ? Object.fromEntries(Object.keys(v).sort().map(k => [k, canon(v[k])])) : v);
const sameValue = (a, b) => JSON.stringify(canon(a)) === JSON.stringify(canon(b));

// Usable evidence only: a p95 is a finite, nonnegative number of milliseconds; a hit count is
// integers with 0 <= hit <= n and n > 0. Anything else fails, never passes by comparison.
const usableMs = v => typeof v === "number" && Number.isFinite(v) && v >= 0;
const usableHits = h => Boolean(h) && Number.isInteger(h.n) && h.n > 0 && Number.isInteger(h.hit) && h.hit >= 0 && h.hit <= h.n;

// The gates, judged from accessors: p95(tag, shape, cls?) over warm samples (all classes
// when cls is omitted), count(tag, shape, cls), and the warm hit counts. Returns the failures.
export const evaluateGates = ({ p95, count, hitCounts, gates = GATES }) => {
  const failures = [];
  for (const shape of SHAPE_IDS) {
    const on = p95("on", shape);
    const off = p95("off", shape);
    if (on === null || off === null || on === undefined || off === undefined) { failures.push(`shape ${shape}: no warm samples`); continue; }
    if (!usableMs(on) || !usableMs(off)) { failures.push(`shape ${shape}: unusable p95 (${JSON.stringify(on)} on, ${JSON.stringify(off)} off)`); continue; }
    const h = hitCounts?.[`on:${shape}`];
    const g = hitCounts?.[`off:${shape}`];
    if (!usableHits(h) || !usableHits(g)) { failures.push(`shape ${shape}: unusable warm hit counts`); continue; }
    if (SHAPES[shape].exempt) {
      if (on > (1 + gates.exemptTolerance) * off) failures.push(`shape ${shape} (exempt): p95 ${on} ms > ${1 + gates.exemptTolerance} x ${off} ms`);
      if (h.hit / h.n !== g.hit / g.n) failures.push(`shape ${shape} (exempt): warm hit rate changed`);
      continue;
    }
    if (on > gates.ratio * off + gates.slackMs) failures.push(`shape ${shape}: p95 ${on} ms > ${gates.ratio} x ${off} ms + ${gates.slackMs} ms`);
    for (const cls of ["hit", "miss"]) {
      if (count("on", shape, cls) >= gates.minClassSamples && count("off", shape, cls) >= gates.minClassSamples) {
        const a = p95("on", shape, cls);
        const z = p95("off", shape, cls);
        if (!usableMs(a) || !usableMs(z)) { failures.push(`shape ${shape} ${cls}: unusable p95`); continue; }
        if (a > gates.ratio * z + gates.slackMs) failures.push(`shape ${shape} ${cls}: p95 ${a} ms > ${gates.ratio} x ${z} ms + ${gates.slackMs} ms`);
      }
    }
  }
  return failures;
};

// The gates re-evaluated from a saved report's latency stats (`<tag>:<shape>:warm:<cls>` ->
// { n, p50, p95 }) and warm hit counts. A shape's overall p95 is its `all` entry, or its one
// class when only one was measured; with two classes and no `all`, it can't be judged.
// The report must hold usable evidence: every warm entry a positive integer n and a finite,
// nonnegative p95, and each shape's hit counts agreeing with its hit and miss sample counts.
export const evaluateGatesFromReport = ({ latency, warmHitRates }, gates = GATES) => {
  if (!latency || typeof latency !== "object" || !warmHitRates || typeof warmHitRates !== "object") return ["the report has no latency stats or warm hit counts"];
  const problems = [];
  const entry = (tag, shape, cls) => {
    const e = latency[`${tag}:${shape}:warm:${cls}`];
    if (e === undefined) return undefined;
    if (!e || !Number.isInteger(e.n) || e.n <= 0 || !usableMs(e.p95)) {
      problems.push(`${tag}:${shape}:warm:${cls}: unusable (n ${JSON.stringify(e?.n)}, p95 ${JSON.stringify(e?.p95)})`);
      return null;
    }
    return e;
  };
  for (const tag of ["off", "on"]) {
    for (const shape of SHAPE_IDS) {
      const hit = entry(tag, shape, "hit");
      const miss = entry(tag, shape, "miss");
      const all = entry(tag, shape, "all");
      const h = warmHitRates[`${tag}:${shape}`];
      if (hit === null || miss === null || all === null) continue;
      const n = (hit?.n ?? 0) + (miss?.n ?? 0);
      if (!usableHits(h) || h.n !== n || h.hit !== (hit?.n ?? 0) || (all && all.n !== n)) {
        problems.push(`${tag}:${shape}: warm hit counts don't agree with the samples`);
      }
    }
  }
  if (problems.length) return problems;
  const p95 = (tag, shape, cls) => {
    if (cls) return latency[`${tag}:${shape}:warm:${cls}`]?.p95 ?? null;
    if (latency[`${tag}:${shape}:warm:all`]) return latency[`${tag}:${shape}:warm:all`].p95;
    const present = ["hit", "miss"].filter(c => latency[`${tag}:${shape}:warm:${c}`]);
    return present.length === 1 ? latency[`${tag}:${shape}:warm:${present[0]}`].p95 : null;
  };
  const count = (tag, shape, cls) => latency[`${tag}:${shape}:warm:${cls}`]?.n ?? 0;
  return evaluateGates({ p95, count, hitCounts: warmHitRates, gates });
};

const percentile = (xs, p) => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.ceil((p / 100) * s.length) - 1)];
};
const stats = xs => ({ n: xs.length, p50: percentile(xs, 50), p95: percentile(xs, 95) });

// io (each call gets the deadline's { signal } as its last argument):
//   authenticate({ signal }) -> token
//   http({ tag, method, path, body, token, signal }) -> { status, json, ms }
//   isolationDocs(ids, { signal }) -> [{ rust1, interp1 }]   (two documents per id)
export const runDrive = async ({ io, fixture, mode = "drive", samples = SAMPLES, caps = mode === "isolation" ? ISOLATION_BUDGET : BUDGET, gates = GATES, limits = LIMITS, now = Date.now, nonce = randomUUID, deadlineMs = limits.minutes * 60 * 1000 }) => {
  if (!fixture) throw new DriveFailed("no L0179 fixture");
  const b = budget(caps);
  const started = now();
  const controller = new AbortController();
  const expired = new Promise(resolve => controller.signal.addEventListener("abort", () => resolve(DEADLINE), { once: true }));
  const timer = setTimeout(() => controller.abort(), deadlineMs);
  // Every operation runs under the deadline: none starts after it, and one still pending when
  // it passes is abandoned (its signal aborted) and fails the drive.
  const bounded = async fn => {
    if (controller.signal.aborted) throw new DeadlinePassed("the drive's deadline passed");
    const result = await Promise.race([fn(controller.signal), expired]);
    if (result === DEADLINE) throw new DeadlinePassed("the drive's deadline passed with an operation pending");
    return result;
  };
  // Progress, kept on failure too: requests attempted (sent), answered (a response came
  // back), and confirmed (answered and passed every check), per tag; and the phase reached.
  const progress = { phase: "start", attempted: { off: 0, on: 0 }, answered: { off: 0, on: 0 }, confirmed: { off: 0, on: 0 }, coldAttributed: 0 };
  try {
    return await drive();
  } catch (e) {
    e.progress = { ...progress, budgetUsed: { ...b.used } };
    throw e;
  } finally {
    clearTimeout(timer);
    controller.abort();
  }

  async function drive() {
    b.spend(["auth"]);
    const token = await bounded(signal => io.authenticate({ signal }));
    const errors = { requests: 0, server: 0 };
    const latency = {};
    const cold = { attributed: 0 };
    const failures = [];

    const call = async (tag, req, lines) => {
      b.spend(["apiTotal", `requests:${tag}`, ...lines]);
      progress.attempted[tag] += 1;
      const r = await bounded(signal => io.http({ tag, ...req, token, signal }));
      progress.answered[tag] += 1;
      errors.requests += 1;
      if (r.status >= 500) errors.server += 1;
      if (errors.requests >= 100 && errors.server / errors.requests > limits.maxServerErrorRate) {
        throw new DriveFailed(`more than ${limits.maxServerErrorRate * 100}% of requests answered 5xx`);
      }
      return r;
    };
    const request = (c, data) => (c.view
      ? { method: "POST", path: "/compile?evidence=generations", body: { item: { lang: "0179", code: c.tasks[0].code, data: data ?? { c7: c.n } } } }
      : { method: "GET", path: `/data?id=${encodeURIComponent(c.id)}&evidence=generations` });
    const make = async (shape, kind) => {
      const n = `c7-${kind}-${shape}-${nonce()}`;
      const s = SHAPES[shape];
      const tasks = s.view ? [s.tasks(n, fixture)[0], { lang: "0000", code: programs.dataTask({ c7: n }) }] : s.tasks(n, fixture);
      if (s.view) return { shape, n, view: true, tasks };
      const r = await call("off", { method: "POST", path: "/task", body: { task: tasks } }, ["posts"]);
      // POST /task stores each task and answers its id, or an array of them for several;
      // the chain's id is them joined with "+", head first (routes/tasks.js, getIdFromIds).
      const ids = r.json?.data?.id;
      const id = Array.isArray(ids) && ids.length === tasks.length && ids.every(x => typeof x === "string") ? ids.join("+") : tasks.length === 1 && typeof ids === "string" ? ids : null;
      if (r.status !== 200 || !id) throw new DriveFailed(`shape ${shape}: posting a chain answered ${r.status} without its ids`);
      progress.confirmed.off += 1;
      return { shape, n, id, tasks };
    };
    const sizes = shape => (SHAPES[shape].external ? samples.external : samples.internal);

    // What a reply must be: 200, its shape's expected value, no diagnostics.
    const validate = (c, r, data) => {
      const envelope = r.json?.data;
      const expected = c.view && data ? overlay(fixture.base, data) : SHAPES[c.shape].expected(c.n, fixture);
      if (r.status !== 200) return `answered ${r.status}`;
      if (!envelope || typeof envelope !== "object" || !("data" in envelope)) return "no data envelope";
      if (!Array.isArray(envelope.errors) || envelope.errors.length) return `diagnostics: ${envelope.errors?.length ?? "none listed"}`;
      if (!sameValue(envelope.data, expected)) return "not its expected value";
      return null;
    };
    // The request's own evidence: was it a cold miss, and which stages ran how.
    const attribute = (tag, c, r) => {
      const e = r.json?.evidence?.[0];
      if (!e || e.source !== "compile") return { ok: false, why: "no compile evidence" };
      if (e.cache === "hit") return { ok: true, hit: true, wholeHit: true };
      if (!Array.isArray(e.stages) || e.stages.length !== c.tasks.length) return { ok: false, why: "no per-stage evidence" };
      for (const [i, task] of c.tasks.entries()) {
        const st = e.stages.find(s => s.stage === `s${i}`);
        const run = runOf(tag, c.tasks, task);
        if (!st || st.run !== run) return { ok: false, why: `s${i} ran ${st?.run ?? "unreported"}, expected ${run}` };
      }
      const interpreted = e.stages.filter(s => s.run === "interpret");
      // Cold: every interpreted L0000 stage missed; another interpreted language's stage
      // missed too on the first tag (c7-off). On c7-on it may hit the entry c7-off just wrote
      // for the same chain: L0179 is the same revision and generation on both tags, and its
      // stage key doesn't involve L0000's generation.
      const cold = interpreted.every(s => s.cache === "miss" || (tag === "on" && s.lang !== "0000" && s.cache === "hit"));
      return { ok: true, hit: interpreted.length > 0 && interpreted.every(s => s.cache === "hit"), wholeHit: false, cold };
    };

    const answers = { off: new Map(), on: new Map() };
    // Which tag went first in each warm pair (for the report and its tests).
    const order = [];
    const hitCounts = {};
    const ask = async (tag, c, phase) => {
      const external = Boolean(SHAPES[c.shape].external);
      const r = await call(tag, request(c), external ? ["l0002"] : []);
      const bad = validate(c, r);
      if (bad) failures.push(`${tag} shape ${c.shape} ${phase}: ${bad}`);
      const a = attribute(tag, c, r);
      if (!a.ok) failures.push(`${tag} shape ${c.shape} ${phase}: unattributable (${a.why})`);
      if (phase === "cold") {
        if (a.ok && !a.wholeHit && a.cold) cold.attributed += 1;
        else failures.push(`${tag} shape ${c.shape} cold: not an attributed cold miss`);
      }
      if (phase === "warm") {
        const k = `${tag}:${c.shape}`;
        hitCounts[k] ??= { hit: 0, n: 0 };
        hitCounts[k].n += 1;
        if (a.hit) hitCounts[k].hit += 1;
      }
      (latency[`${tag}:${c.shape}:${phase}:${a.hit ? "hit" : "miss"}`] ??= []).push(r.ms);
      const text = JSON.stringify({ status: r.status, data: r.json?.data ?? null });
      // c7-on must equal c7-off for the same chain, cold and warm.
      if (tag === "off" && phase === "cold") answers.off.set(c, text);
      else if (answers.off.has(c) && answers.off.get(c) !== text) failures.push(`${tag} shape ${c.shape} ${phase}: differs from c7-off`);
      if (failures.length) throw new DriveFailed(failures[0]);
      progress.confirmed[tag] += 1;
      if (phase === "cold") progress.coldAttributed = cold.attributed;
    };
    const pool = async (fns, limit) => {
      let next = 0;
      let failure = null;
      await Promise.all(Array.from({ length: Math.min(limit, fns.length) }, async () => {
        while (next < fns.length && !failure) {
          const i = next++;
          try { await fns[i](); } catch (e) { failure ??= e; }
        }
      }));
      if (failure) throw failure;
    };

    // Cache isolation, off -> on -> off, on fresh chains: a cache and rollback-path check.
    // Chains run concurrently (up to the concurrency limit); each chain's three reads in order.
    async function isolationPhase() {
      progress.phase = "isolation";
      const iso = [];
      for (const shape of SHAPE_IDS) for (let i = 0; i < samples.isolationPerShape; i++) iso.push(await make(shape, "i"));
      const isolation = { chains: iso.length, onFirstMissed: 0, onFirstExpected: 0, offSecondHit: 0, offSecondExpected: 0 };
      await pool(iso.map(c => async () => {
        const lines = ["isolation", ...(SHAPES[c.shape].external ? ["l0002"] : [])];
        const reads = [];
        for (const tag of ["off", "on", "off"]) {
          const r = await call(tag, request(c), lines);
          const bad = validate(c, r);
          if (bad) throw new DriveFailed(`isolation ${tag} shape ${c.shape}: ${bad}`);
          const a = attribute(tag, c, r);
          if (!a.ok) throw new DriveFailed(`isolation ${tag} shape ${c.shape}: unattributable (${a.why})`);
          reads.push({ r, a });
          progress.confirmed[tag] += 1;
        }
        const texts = reads.map(({ r }) => JSON.stringify(r.json?.data ?? null));
        if (new Set(texts).size !== 1) throw new DriveFailed(`isolation shape ${c.shape}: the three reads differ`);
        // Every chain with an L0000 stage: c7-on's first read can't be served from c7-off's
        // caches (the whole-chain key has L0000's generation; L0000 runs interpreted only on
        // c7-on). Shape 5 has no L0000 stage the caches separate.
        if (c.tasks.some(t => t.lang === "0000") && !c.view) {
          isolation.onFirstExpected += 1;
          if (!reads[1].a.hit) isolation.onFirstMissed += 1;
        }
        // On c7-off an all-legacy chain's second read is its own store entry.
        const allLegacyOff = c.tasks.every(t => t.lang !== "0179");
        if (allLegacyOff) {
          isolation.offSecondExpected += 1;
          if (reads[2].a.hit) isolation.offSecondHit += 1;
        }
      }), limits.concurrency);
      const exempt = iso.filter(c => SHAPES[c.shape].exempt);
      b.spend(["verificationDocs"], 2 * exempt.length);
      const docs = await bounded(signal => io.isolationDocs(exempt.map(c => c.id), { signal }));
      isolation.docsChecked = docs.length;
      isolation.docsSeparate = docs.filter(d => d.rust1 && d.interp1).length;
      if (isolation.onFirstMissed !== isolation.onFirstExpected || isolation.offSecondHit !== isolation.offSecondExpected || isolation.docsSeparate !== exempt.length) {
        throw new DriveFailed(`cache isolation not shown: ${JSON.stringify(isolation)}`);
      }
      return isolation;
    }

    // The isolation-only run (owner, 2026-12-08): just the isolation check, under its own budget.
    if (mode === "isolation") {
      const isolation = await isolationPhase();
      return { mode, elapsedMs: now() - started, isolation, errors, progress: { ...progress, phase: "done" }, budget: { caps, used: { ...b.used } } };
    }

    progress.phase = "posting chains";
    const chains = [];
    for (const shape of SHAPE_IDS) for (let i = 0; i < sizes(shape).cold; i++) chains.push(await make(shape, "c"));
    const warmups = [];
    for (const shape of SHAPE_IDS.filter(s => !SHAPES[s].external)) {
      for (let i = 0; i < samples.warmupChainsPerShape; i++) warmups.push(await make(shape, "w"));
    }
    // Warm-up both revisions first: unmeasured, but every reply is still validated.
    for (const tag of ["off", "on"]) {
      progress.phase = `warm-up ${tag}`;
      await pool(Array.from({ length: samples.warmup }, (_, i) => async () => {
        const c = warmups[i % warmups.length];
        const data = c.view ? { warm: i % 7 } : undefined;
        const r = await call(tag, request(c, data), []);
        const bad = validate(c, r, data);
        if (bad) throw new DriveFailed(`${tag} warm-up shape ${c.shape}: ${bad}`);
        progress.confirmed[tag] += 1;
      }), limits.concurrency);
    }
    // Cold: all of c7-off, then all of c7-on (L0179's shared stage cache makes that order
    // part of the cold rule, see attribute()).
    for (const tag of ["off", "on"]) {
      progress.phase = `cold ${tag}`;
      await pool(chains.map(c => () => ask(tag, c, "cold")), limits.concurrency);
    }
    // Warm: paired and interleaved. Each pair asks both tags for the same chain, one after
    // the other, alternating which goes first, so load and warmth fall on both alike.
    progress.phase = "warm (paired)";
    const warm = SHAPE_IDS.flatMap(shape => chains.filter(c => c.shape === shape).slice(0, sizes(shape).warm));
    order.length = 0;
    await pool(warm.map((c, i) => async () => {
      const first = i % 2 === 0 ? "off" : "on";
      const second = first === "off" ? "on" : "off";
      order.push(first);
      await ask(first, c, "warm");
      await ask(second, c, "warm");
    }), limits.concurrency);

    progress.phase = "gates";
    // The gates (§6), on warm latency.
    const p95 = (tag, shape, cls) => percentile(Object.entries(latency).filter(([k]) => k.startsWith(`${tag}:${shape}:warm:`) && (!cls || k.endsWith(`:${cls}`))).flatMap(([, xs]) => xs), 95);
    const count = (tag, shape, cls) => (latency[`${tag}:${shape}:warm:${cls}`] ?? []).length;
    const gateFailures = evaluateGates({ p95, count, hitCounts, gates });
    const latencyStats = {};
    for (const [key, xs] of Object.entries(latency)) latencyStats[key] = stats(xs);
    // Each shape's warm samples over both classes, so a saved report can be re-judged.
    for (const tag of ["off", "on"]) {
      for (const shape of SHAPE_IDS) {
        const all = Object.entries(latency).filter(([k]) => k.startsWith(`${tag}:${shape}:warm:`)).flatMap(([, xs]) => xs);
        if (all.length) latencyStats[`${tag}:${shape}:warm:all`] = stats(all);
      }
    }
    // Kept on failure too: the percentiles and hit counts the gates were judged on.
    progress.latency = latencyStats;
    progress.warmHitRates = hitCounts;
    progress.warmPairs = { total: order.length, offFirst: order.filter(t => t === "off").length, onFirst: order.filter(t => t === "on").length };
    if (gateFailures.length) throw new DriveFailed(`latency gates failed: ${gateFailures.join("; ")}`);

    const isolation = await isolationPhase();

    return {
      elapsedMs: now() - started,
      chains: chains.length,
      warmupChains: warmups.length,
      cold,
      warmHitRates: hitCounts,
      latency: latencyStats,
      warmPairs: progress.warmPairs,
      isolation,
      errors,
      gates: "passed",
      progress: { ...progress, phase: "done" },
      budget: { caps, used: { ...b.used } },
    };
  }
};

// The isolation-only run against an unchanged candidate: the drive's own isolation check
// (fresh chains, off -> on -> off, the exempt chains' compile documents), within
// ISOLATION_BUDGET.
export const runIsolation = opts => runDrive({ ...opts, mode: "isolation" });
