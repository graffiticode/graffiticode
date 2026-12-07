// The C7 inventory (docs/c7-l0000-interpreter-plan.md §5a): how L0000 is used,
// as counts only, from bounded reads. Its reads are injected, so the bounds and
// the output's content are tested offline; scripts/c7-inventory.js gives it
// Firestore.
//
// Program content (an L0000 task's `code`) is classified here, in memory, and
// dropped: nothing derived from it but a class leaves this module. No task id,
// chain id, uid or URL is returned.

import { FieldPath } from "firebase-admin/firestore";
import { decodeChainId } from "@graffiticode/common/chain";
import { hasUseNode } from "../../packages/api/src/interpret.js";
import { isGeneratedDataTask } from "../../packages/api/src/generation.js";

export const DEFAULT_CAPS = Object.freeze({
  compiles: 100_000,
  taskLangs: 50_000,
  l0000Codes: 20_000,
  commands: 5_000,
});
export const DEFAULT_DEADLINE_MS = 30 * 60 * 1000;
export const DEFAULT_WINDOW_DAYS = 30;

// A task's language, normalized, or null when it isn't one (missing, not a
// string, not a language id): never defaulted to L0000.
const LANG_RE = /^L?(\d{1,4})$/i;
export const langOf = lang => {
  const m = typeof lang === "string" ? LANG_RE.exec(lang.trim()) : null;
  return m ? m[1].padStart(4, "0") : null;
};
const isL0000 = lang => lang === "0000";

// Whether a program can read its input, as the kernel decides it
// (crates/core/src/ast.rs, Ast::reads_input): a reachable DATA form, or a
// reachable GET_VAR whose name isn't a string literal other than "data".
const LITERALS = new Set(["STR", "NUM", "IDENT", "TAG", "BOOL", "NULL"]);
export const readsInput = code => {
  if (!code || typeof code !== "object") return false;
  const seen = new Set();
  const pending = [code.root];
  while (pending.length) {
    const id = String(pending.pop());
    if (seen.has(id)) continue;
    seen.add(id);
    const node = code[id];
    if (!node || typeof node !== "object") continue;
    if (node.tag === "DATA") return true;
    if (node.tag === "GET_VAR") {
      const name = code[String(node.elts?.[0])];
      if (!(name?.tag === "STR" && name.elts?.[0] !== "data")) return true;
    }
    if (!LITERALS.has(node.tag)) for (const e of node.elts ?? []) pending.push(e);
  }
  return false;
};

// An L0000 task's class: "data-task" (the JSON data-task shape, exempt, D1),
// "use" (a `use` node anywhere, exempt, D4), "reads-input", or "constant".
export const classifyL0000 = task => {
  if (isGeneratedDataTask(task)) return "data-task";
  if (hasUseNode(task?.code)) return "use";
  return readsInput(task?.code) ? "reads-input" : "constant";
};
const EXEMPT = new Set(["data-task", "use"]);

// A chain's L0000 role: "none", "exempt-only" (its only L0000 stages are
// exempt), or where its first authored L0000 stage is ("head", "middle",
// "tail"; the head is position 0, compiled last).
export const chainRole = stages => {
  const authored = stages.map((s, i) => (isL0000(s.lang) && !EXEMPT.has(s.class) ? i : -1)).filter(i => i >= 0);
  if (!stages.some(s => isL0000(s.lang))) return "none";
  if (!authored.length) return "exempt-only";
  const i = authored[0];
  return i === 0 ? "head" : i === stages.length - 1 ? "tail" : "middle";
};

const bump = (counts, key, by = 1) => { counts[key] = (counts[key] ?? 0) + by; };
const EXPIRED = Symbol("deadline");

// reads (each takes a final { signal }, aborted at the deadline):
//   compiles({ since, limit }) -> async iterable of { name, count }: the
//     document name (chain id and generation suffix) and its compile count,
//     never `data`; at most `limit` documents read
//   task(taskId, "lang" | "code") -> { exists, value }   (that field only)
//   l0000TaskTotals() -> { "0000": n, "L0000": n }      (count aggregations)
//   commands({ limit }) -> async iterable, one item per document read (at
//     most `limit`): { duplicate: true } for one already counted, else
//     { status, publicationState, stages: [{ lang, revision }] }
//   plansFor(revision) -> n                              (count aggregation)
//   revisions() -> [{ service, name }]                   (gcloud, metadata)
//
// The deadline is global: no read starts after it, and a read still pending
// when it passes is abandoned (its signal aborted) and reported as truncation.
export const runInventory = async ({ reads, now = Date.now, windowDays = DEFAULT_WINDOW_DAYS, caps = DEFAULT_CAPS, deadlineMs = DEFAULT_DEADLINE_MS }) => {
  const started = now();
  const deadline = started + deadlineMs;
  const since = new Date(started - windowDays * 24 * 60 * 60 * 1000).toISOString();
  const truncated = {};
  const read = { compiles: 0, taskLangs: 0, l0000Codes: 0, commands: 0 };
  const controller = new AbortController();
  const expired = new Promise(resolve => controller.signal.addEventListener("abort", () => resolve(EXPIRED), { once: true }));
  const timer = setTimeout(() => controller.abort(), Math.max(0, deadline - now()));
  const late = () => controller.signal.aborted || now() >= deadline;
  // Runs one read, unless the deadline has passed; abandons it when it passes.
  const bounded = async fn => {
    if (late()) { controller.abort(); truncated.deadline = true; return EXPIRED; }
    const result = await Promise.race([fn(controller.signal), expired]);
    if (result === EXPIRED) truncated.deadline = true;
    return result;
  };
  const each = async function * (iterable) {
    const it = iterable[Symbol.asyncIterator]();
    for (;;) {
      const step = await bounded(() => it.next());
      if (step === EXPIRED) { it.return?.().catch(() => {}); return; }
      if (step.done) return;
      yield step.value;
    }
  };

  try {
    // Each task once: its language, and for an L0000 task its class (its code
    // is classified here and dropped). One that can't be resolved (missing, no
    // language, no code, or past a cap or the deadline) says why, and a chain
    // with one is counted as unresolved, never as a role.
    const stagesById = new Map();
    const stageOf = async taskId => {
      if (stagesById.has(taskId)) return stagesById.get(taskId);
      let stage;
      if (read.taskLangs >= caps.taskLangs) {
        truncated.taskLangs = true;
        return { unresolved: "cap" };
      }
      const got = await bounded(signal => { read.taskLangs += 1; return reads.task(taskId, "lang", { signal }); });
      if (got === EXPIRED) return { unresolved: "deadline" };
      const lang = got?.exists ? langOf(got.value) : null;
      if (!got?.exists) stage = { unresolved: "missing-task" };
      else if (!lang) stage = { unresolved: "no-language" };
      else if (!isL0000(lang)) stage = { lang };
      else if (read.l0000Codes >= caps.l0000Codes) {
        truncated.l0000Codes = true;
        return { unresolved: "cap" };
      } else {
        const code = await bounded(signal => { read.l0000Codes += 1; return reads.task(taskId, "code", { signal }); });
        if (code === EXPIRED) return { unresolved: "deadline" };
        stage = code?.exists && code.value && typeof code.value === "object"
          ? { lang, class: classifyL0000({ lang, code: code.value }) }
          : { unresolved: "no-code" };
      }
      stagesById.set(taskId, stage);
      return stage;
    };

    const chains = { byRole: {}, compileCountByRole: {}, neighbours: {}, unresolved: {} };
    for await (const doc of each(reads.compiles({ since, limit: caps.compiles }, { signal: controller.signal }))) {
      read.compiles += 1;
      let taskIds;
      try { taskIds = decodeChainId(String(doc.name).split("@")[0]); } catch { bump(chains.unresolved, "bad-chain-id"); continue; }
      const stages = [];
      let unresolved = null;
      for (const taskId of taskIds) {
        const stage = await stageOf(taskId);
        if (stage.unresolved) { unresolved = stage.unresolved; break; }
        stages.push(stage);
      }
      if (unresolved) { bump(chains.unresolved, unresolved); if (unresolved === "deadline") break; continue; }
      const role = chainRole(stages);
      bump(chains.byRole, role);
      bump(chains.compileCountByRole, role, Number(doc.count) || 1);
      if (role === "head" || role === "middle" || role === "tail") {
        stages.forEach((s, i) => {
          if (!isL0000(s.lang) || EXEMPT.has(s.class)) return;
          for (const j of [i - 1, i + 1]) if (stages[j]) bump(chains.neighbours, isL0000(stages[j].lang) ? `0000:${stages[j].class}` : stages[j].lang);
        });
      }
    }
    if (read.compiles >= caps.compiles) truncated.compiles = true;

    const tasks = { byClass: {}, unresolved: {} };
    for (const s of stagesById.values()) {
      if (s.unresolved) bump(tasks.unresolved, s.unresolved);
      else if (isL0000(s.lang)) bump(tasks.byClass, s.class);
    }
    const totals = await bounded(signal => reads.l0000TaskTotals({ signal }));
    tasks.totals = totals === EXPIRED ? null : totals;

    const commands = { nonTerminal: 0, withL0000ByRevision: {} };
    for await (const c of each(reads.commands({ limit: caps.commands }, { signal: controller.signal }))) {
      read.commands += 1;
      if (c.duplicate) continue;
      commands.nonTerminal += 1;
      for (const s of c.stages ?? []) if (langOf(s.lang) === "0000") bump(commands.withL0000ByRevision, s.revision ?? "unknown");
    }
    if (read.commands >= caps.commands) truncated.commands = true;

    const plans = {};
    const revisions = await bounded(signal => reads.revisions({ signal }));
    if (revisions !== EXPIRED) {
      for (const { service, name } of revisions) {
        const n = await bounded(signal => reads.plansFor(name, { signal }));
        if (n === EXPIRED) break;
        plans[name] = { service, plans: n };
      }
    }

    return {
      window: { since, until: new Date(started).toISOString(), days: windowDays },
      caps,
      deadlineMs,
      read,
      truncated,
      elapsedMs: now() - started,
      tasks,
      chains,
      commands,
      plans,
    };
  } finally {
    clearTimeout(timer);
  }
};

// The reads, over Firestore (firebase-admin), each with a field mask: no read
// asks for a field the inventory doesn't count. A paginated query orders by
// what its cursor names and selects those fields, so a page's last document
// can start the next. `revisions` is injected (the CLI lists them with
// gcloud). `pageSize` is for tests.
export const firestoreReads = ({ apiDb, policyDb, revisions, pageSize = 500, documentId = () => FieldPath.documentId() }) => ({
  async * compiles({ since, limit }) {
    let last = null;
    let n = 0;
    while (n < limit) {
      let q = apiDb.collection("compiles").where("lastCompile", ">=", since)
        .orderBy("lastCompile").orderBy(documentId())
        .select("count", "lastCompile").limit(Math.min(pageSize, limit - n));
      if (last) q = q.startAfter(last);
      const page = await q.get();
      for (const doc of page.docs) { n += 1; yield { name: doc.id, count: doc.get("count") }; }
      if (page.size < pageSize || !page.size) return;
      last = page.docs[page.docs.length - 1];
    }
  },
  async task(taskId, field) {
    const [doc] = await apiDb.getAll(apiDb.doc(`tasks/${taskId}`), { fieldMask: [field] });
    return { exists: doc.exists, value: doc.exists ? doc.get(field) ?? null : null };
  },
  async l0000TaskTotals() {
    const count = async lang => (await apiDb.collection("tasks").where("lang", "==", lang).count().get()).data().count;
    return { "0000": await count("0000"), L0000: await count("L0000") };
  },
  // One item per document read, so the cap bounds reads: a command that is
  // both pending and due is read twice and counted once.
  async * commands({ limit }) {
    let n = 0;
    for (const [field, value] of [["status", "pending"], ["publication.state", "due"]]) {
      let last = null;
      while (n < limit) {
        let q = policyDb.collection("commands").where(field, "==", value).orderBy(documentId())
          .select("status", "publication.state", "admission.stages").limit(Math.min(pageSize, limit - n));
        if (last) q = q.startAfter(last);
        const page = await q.get();
        for (const doc of page.docs) {
          n += 1;
          if (field !== "status" && doc.get("status") === "pending") { yield { duplicate: true }; continue; }
          const stages = Object.values(doc.get("admission.stages") ?? {}).map(st => ({ lang: st?.lang ?? null, revision: st?.revision ?? null }));
          yield { status: doc.get("status"), publicationState: doc.get("publication.state") ?? null, stages };
        }
        if (page.size < pageSize || !page.size) break;
        last = page.docs[page.docs.length - 1];
      }
    }
  },
  async plansFor(revision) {
    return (await policyDb.collection("plans").where("revisions", "array-contains", revision).count().get()).data().count;
  },
  revisions,
});
