// The C7 drive (docs/c7-l0000-interpreter-plan.md §6, §11 B): the same synthetic chains
// through `c7-off` (production, L0000 compiled) and `c7-on` (the staged candidate, L0000
// interpreted), as the verify account, within a budget that counts every call.
//
// Everything that talks to the world is injected (http, the stage-record counts, the
// isolation document reads), so the budget, the correctness rule and the isolation check
// are tested offline (scripts/test/c7-drive.test.js). The output is counts and latencies
// only: no ids, tokens or program text.

import { randomUUID } from "node:crypto";

// The plan's budget (§11 B). A call that would exceed a line is refused before it starts.
export const BUDGET = Object.freeze({
  auth: 5,
  posts: 1000,
  perTag: 2200,
  isolation: 200,
  apiTotal: 5500,
  l0002: 650,
  logQueries: 10,
  isolationDocs: 150,
});
export const SAMPLES = Object.freeze({
  warmup: 300,
  warmupChainsPerShape: 5,
  internal: { cold: 200, warm: 200 }, // shapes 1, 2, 5, 6
  external: { cold: 70, warm: 70 }, // shapes 3, 4 (L0002)
  isolationPerShape: 10,
});
export const LIMITS = Object.freeze({ concurrency: 16, minutes: 60, maxServerErrorRate: 0.01 });

export class BudgetExceeded extends Error {}
export class DriveFailed extends Error {}

export const budget = (caps = BUDGET) => {
  const used = {};
  return {
    used,
    // Reserve `n` on each named line, or refuse with nothing spent.
    spend(lines, n = 1) {
      for (const line of lines) {
        const cap = caps[line.split(":")[0]];
        if ((used[line] ?? 0) + n > cap) throw new BudgetExceeded(`${line}: ${used[line] ?? 0} + ${n} > ${cap}`);
      }
      for (const line of lines) used[line] = (used[line] ?? 0) + n;
    },
  };
};

// Programs, as the parser writes them.
const node = (tag, elts) => ({ tag, elts });
export const programs = {
  // `add 1 2` beside a nonce: authored and constant (a plan, D1b).
  authored: nonce => ({ 1: node("NUM", ["1"]), 2: node("NUM", ["2"]), 3: node("ADD", [1, 2]), 4: node("STR", [nonce]), 5: node("EXPRS", [3, 4]), 6: node("PROG", [5]), root: 6 }),
  // `data {}` beside a nonce: authored, reads its input.
  reader: nonce => ({ 1: node("RECORD", []), 2: node("DATA", [1]), 3: node("STR", [nonce]), 4: node("EXPRS", [2, 3]), 5: node("PROG", [4]), root: 5 }),
  // `data use "0179"` beside a nonce: exempt (D4).
  withUse: nonce => ({ 3: node("STR", ["0179"]), 5: node("USE", [3]), 7: node("DATA", [5]), 8: node("STR", [nonce]), 9: node("EXPRS", [7, 8]), 10: node("PROG", [9]), root: 10 }),
  // The JSON data-task shape (exempt, D1).
  dataTask: data => ({ 1: node("STR", [JSON.stringify(data)]), 2: node("JSON", [1]), root: 2 }),
  // L0002's pure fixture, `hello "<nonce>"..`: its input record merged with { hello }.
  l0002: nonce => ({ 1: node("STR", [nonce]), 2: node("HELLO", [1]), 3: node("EXPRS", [2]), 4: node("PROG", [3]), root: 4 }),
};

// Each shape's chain, head first. `item` is an L0179 conformance item's AST.
// `storedOff`: on c7-off the chain is entirely legacy, so a repeat is a whole-chain store hit.
// `exempt`: its only L0000 stages are exempt, so on c7-on too.
export const SHAPES = {
  1: { tasks: n => [{ lang: "0000", code: programs.authored(n) }, { lang: "0000", code: programs.dataTask({ c7: n }) }], storedOff: true },
  2: { tasks: (n, item) => [{ lang: "0179", code: item }, { lang: "0000", code: programs.reader(n) }] },
  3: { external: true, tasks: n => [{ lang: "0000", code: programs.reader(n) }, { lang: "0002", code: programs.l0002(n) }], storedOff: true },
  4: { external: true, tasks: n => [{ lang: "0002", code: programs.l0002(n) }, { lang: "0000", code: programs.dataTask({ c7: n }) }], storedOff: true, exempt: true },
  5: { view: true, tasks: (n, item) => [{ lang: "0179", code: item }] },
  6: { tasks: n => [{ lang: "0000", code: programs.withUse(n) }], storedOff: true, exempt: true },
};
const SHAPE_IDS = Object.keys(SHAPES).map(Number);

const percentile = (xs, p) => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.ceil((p / 100) * s.length) - 1)];
};
const stats = xs => ({ n: xs.length, p50: percentile(xs, 50), p95: percentile(xs, 95) });

// Runs `fns` with at most `limit` in flight; the first failure stops new work.
const pool = async (fns, limit) => {
  const out = new Array(fns.length);
  let next = 0;
  let failure = null;
  await Promise.all(Array.from({ length: Math.min(limit, fns.length) }, async () => {
    while (next < fns.length && !failure) {
      const i = next++;
      try { out[i] = await fns[i](); } catch (e) { failure ??= e; }
    }
  }));
  if (failure) throw failure;
  return out;
};

// io: {
//   http({ tag, method, path, body }) -> { status, json, ms }     (tag: "off" | "on")
//   stageCounts({ tag }) -> { miss, hit }   (the api's `stage` records of interpreted stages in
//                                             the drive's window on that revision; one log query)
//   isolationDocs(ids) -> [{ rust1, interp1 }]   (compiles/{id}@…L0000=… by id, field-masked)
// }
export const runDrive = async ({ io, item, samples = SAMPLES, caps = BUDGET, limits = LIMITS, now = Date.now, nonce = randomUUID }) => {
  const b = budget(caps);
  const started = now();
  const deadline = started + limits.minutes * 60 * 1000;
  const errors = { requests: 0, server: 0 };
  const latency = {};
  const cold = { confirmed: 0, unconfirmed: 0, byTelemetry: 0 };
  const fixtureFailures = { n: 0 };

  const call = async (tag, req, lines) => {
    if (now() > deadline) throw new DriveFailed(`the drive's ${limits.minutes} minutes are up`);
    b.spend(["apiTotal", ...lines]);
    const r = await io.http({ tag, ...req });
    errors.requests += 1;
    if (r.status >= 500) errors.server += 1;
    if (errors.requests >= 100 && errors.server / errors.requests > limits.maxServerErrorRate) {
      throw new DriveFailed(`more than ${limits.maxServerErrorRate * 100}% of requests answered 5xx`);
    }
    return r;
  };
  const request = (c, data) => (c.view
    ? { method: "POST", path: "/compile", body: { item: { lang: "0179", code: c.tasks[0].code, data: data ?? { c7: c.n } } } }
    : { method: "GET", path: `/data?id=${encodeURIComponent(c.id)}&evidence=generations` });
  // A fresh chain: a view chain is posted by its first POST /compile; any other is posted here.
  const make = async (shape, kind) => {
    const n = `c7-${kind}-${shape}-${nonce()}`;
    const s = SHAPES[shape];
    if (s.view) return { shape, n, view: true, tasks: s.tasks(n, item) };
    const r = await call("off", { method: "POST", path: "/task", body: { task: s.tasks(n, item) } }, ["posts"]);
    if (r.status !== 200 || typeof r.json?.data?.id !== "string") throw new DriveFailed(`shape ${shape}: posting a chain answered ${r.status}`);
    return { shape, n, id: r.json.data.id };
  };
  const sizes = shape => (SHAPES[shape].external ? samples.external : samples.internal);

  const chains = [];
  for (const shape of SHAPE_IDS) for (let i = 0; i < sizes(shape).cold; i++) chains.push(await make(shape, "c"));
  // Warm-up chains of their own, so the measured chains stay cold.
  const warmups = [];
  for (const shape of SHAPE_IDS.filter(s => !SHAPES[s].external)) {
    for (let i = 0; i < samples.warmupChainsPerShape; i++) warmups.push(await make(shape, "w"));
  }

  const ask = async (tag, c, phase) => {
    const external = Boolean(SHAPES[c.shape].external);
    const r = await call(tag, request(c), [`perTag:${tag}`, ...(external ? ["l0002"] : [])]);
    const evidence = r.json?.evidence?.[0];
    const hit = evidence?.cache === "hit";
    (latency[`${tag}:${c.shape}:${phase}:${hit ? "hit" : "miss"}`] ??= []).push(r.ms);
    if (phase === "cold") {
      // A view chain has no evidence: its cold miss is confirmed by the stage records.
      if (c.view) cold.byTelemetry += 1;
      else if (evidence && !hit) cold.confirmed += 1;
      else cold.unconfirmed += 1;
    }
    // L0002's fixture: its stage's { hello: nonce } is in the chain's answer.
    if (external && !(r.status === 200 && JSON.stringify(r.json?.data ?? null).includes(c.n))) fixtureFailures.n += 1;
    return { status: r.status, data: JSON.stringify(r.json?.data ?? null) };
  };

  const answers = { off: new Map(), on: new Map() };
  for (const tag of ["off", "on"]) {
    await pool(Array.from({ length: samples.warmup }, (_, i) => async () => {
      const c = warmups[i % warmups.length];
      await call(tag, request(c, { warm: i % 7 }), [`perTag:${tag}`]);
    }), limits.concurrency);
    const coldAnswers = await pool(chains.map(c => async () => [c, await ask(tag, c, "cold")]), limits.concurrency);
    for (const [c, a] of coldAnswers) answers[tag].set(c, a);
    const warm = SHAPE_IDS.flatMap(shape => chains.filter(c => c.shape === shape).slice(0, sizes(shape).warm));
    await pool(warm.map(c => async () => ask(tag, c, "warm")), limits.concurrency);
  }

  // Correctness fails the drive: every c7-on answer equals c7-off's for the same chain.
  let mismatches = 0;
  for (const c of chains) {
    const off = answers.off.get(c);
    const on = answers.on.get(c);
    if (!off || !on || off.status !== on.status || off.data !== on.data) mismatches += 1;
  }
  if (mismatches) throw new DriveFailed(`${mismatches} correctness mismatches between c7-on and c7-off`);
  if (fixtureFailures.n) throw new DriveFailed(`${fixtureFailures.n} L0002 answers didn't carry the fixture's value`);

  // Cache isolation, off -> on -> off, on fresh chains: a cache and rollback-path check.
  const iso = [];
  for (const shape of SHAPE_IDS) for (let i = 0; i < samples.isolationPerShape; i++) iso.push(await make(shape, "i"));
  const isolation = { chains: iso.length, onFirstMissed: 0, onFirstExpected: 0, offSecondHit: 0, offSecondExpected: 0 };
  for (const c of iso) {
    const lines = ["isolation", ...(SHAPES[c.shape].external ? ["l0002"] : [])];
    const first = await call("off", request(c), lines);
    const on = await call("on", request(c), lines);
    const second = await call("off", request(c), lines);
    if (JSON.stringify(first.json?.data ?? null) !== JSON.stringify(on.json?.data ?? null)) mismatches += 1;
    if (!c.view) {
      isolation.onFirstExpected += 1;
      if (on.json?.evidence?.[0] && on.json.evidence[0].cache !== "hit") isolation.onFirstMissed += 1;
    }
    if (SHAPES[c.shape].storedOff) {
      isolation.offSecondExpected += 1;
      if (second.json?.evidence?.[0]?.cache === "hit") isolation.offSecondHit += 1;
    }
  }
  if (mismatches) throw new DriveFailed(`${mismatches} correctness mismatches in the isolation check`);
  const exemptIds = iso.filter(c => SHAPES[c.shape].exempt).map(c => c.id);
  b.spend(["isolationDocs"], exemptIds.length);
  const docs = await io.isolationDocs(exemptIds);
  isolation.docsChecked = docs.length;
  isolation.docsSeparate = docs.filter(d => d.rust1 && d.interp1).length;
  if (isolation.onFirstMissed !== isolation.onFirstExpected || isolation.offSecondHit !== isolation.offSecondExpected || isolation.docsSeparate !== exemptIds.length) {
    throw new DriveFailed(`cache isolation not shown: ${JSON.stringify(isolation)}`);
  }

  b.spend(["logQueries"], 2);
  const telemetry = { off: await io.stageCounts({ tag: "off" }), on: await io.stageCounts({ tag: "on" }) };

  const latencyStats = {};
  for (const [key, xs] of Object.entries(latency)) latencyStats[key] = stats(xs);
  return {
    elapsedMs: now() - started,
    chains: chains.length,
    warmupChains: warmups.length,
    cold,
    latency: latencyStats,
    isolation,
    telemetry,
    errors,
    mismatches,
    budget: { caps, used: { ...b.used } },
  };
};
