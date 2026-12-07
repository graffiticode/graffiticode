// The C7 inventory (docs/c7-l0000-interpreter-plan.md §5a): how L0000 is used,
// as counts only, from bounded reads. Its reads are injected, so the bounds and
// the output's content are tested offline; scripts/c7-inventory.js gives it
// Firestore.
//
// Program content (an L0000 task's `code`) is classified here, in memory, and
// dropped: nothing derived from it but a class leaves this module. No task id,
// chain id, uid or URL is returned.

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

const isL0000 = lang => String(lang ?? "").replace(/^L/i, "").padStart(4, "0") === "0000";
const normalizeLang = lang => String(lang ?? "").replace(/^L/i, "").padStart(4, "0");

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

// reads: {
//   compiles({ since, limit, deadline }) -> async iterable of { name, count }
//     (the document name, i.e. the chain id with its generation suffix, and
//     the compile count; never `data`)
//   taskLang(taskId) -> lang | null           (field mask: lang)
//   taskCode(taskId) -> code | null           (field mask: code; L0000 only)
//   l0000TaskTotals() -> { "0000": n, "L0000": n }   (count aggregations)
//   commands({ limit }) -> async iterable of { status, publicationState, stages: [{ lang, revision }] }
//   plansFor(revision) -> n                   (count aggregation)
//   revisions() -> [{ service, name }]        (gcloud run revisions list)
// }
export const runInventory = async ({ reads, now = Date.now, windowDays = DEFAULT_WINDOW_DAYS, caps = DEFAULT_CAPS, deadlineMs = DEFAULT_DEADLINE_MS }) => {
  const started = now();
  const deadline = started + deadlineMs;
  const late = () => now() >= deadline;
  const since = new Date(started - windowDays * 24 * 60 * 60 * 1000).toISOString();
  const truncated = {};
  const read = { compiles: 0, taskLangs: 0, l0000Codes: 0, commands: 0 };

  // Each task once: its language, and for L0000 its class (content dropped).
  const langs = new Map();
  const classes = new Map();
  const classOf = async taskId => {
    if (!langs.has(taskId)) {
      if (read.taskLangs >= caps.taskLangs) { truncated.taskLangs = true; return null; }
      if (late()) { truncated.deadline = true; return null; }
      read.taskLangs += 1;
      langs.set(taskId, await reads.taskLang(taskId));
    }
    const lang = langs.get(taskId);
    if (!isL0000(lang)) return { lang: normalizeLang(lang), class: null };
    if (!classes.has(taskId)) {
      if (read.l0000Codes >= caps.l0000Codes) { truncated.l0000Codes = true; return { lang: "0000", class: "unread" }; }
      read.l0000Codes += 1;
      const code = await reads.taskCode(taskId);
      classes.set(taskId, code ? classifyL0000({ lang, code }) : "unread");
    }
    return { lang: "0000", class: classes.get(taskId) };
  };

  const chains = { byRole: {}, compileCountByRole: {}, neighbours: {}, incomplete: 0 };
  for await (const doc of reads.compiles({ since, limit: caps.compiles, deadline })) {
    if (late()) { truncated.deadline = true; break; }
    read.compiles += 1;
    const chainId = String(doc.name).split("@")[0];
    let taskIds;
    try { taskIds = decodeChainId(chainId); } catch { chains.incomplete += 1; continue; }
    const stages = [];
    for (const taskId of taskIds) {
      const stage = await classOf(taskId);
      if (!stage) break;
      stages.push(stage);
    }
    if (stages.length !== taskIds.length) { chains.incomplete += 1; continue; }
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

  const tasks = { byClass: {} };
  for (const c of classes.values()) bump(tasks.byClass, c);
  tasks.totals = await reads.l0000TaskTotals();

  const commands = { nonTerminalWithL0000ByRevision: {}, nonTerminal: 0 };
  for await (const c of reads.commands({ limit: caps.commands })) {
    if (late()) { truncated.deadline = true; break; }
    read.commands += 1;
    commands.nonTerminal += 1;
    for (const s of c.stages ?? []) if (isL0000(s.lang)) bump(commands.nonTerminalWithL0000ByRevision, s.revision ?? "unknown");
  }
  if (read.commands >= caps.commands) truncated.commands = true;

  const plans = {};
  for (const { service, name } of await reads.revisions()) {
    if (late()) { truncated.deadline = true; break; }
    plans[name] = { service, plans: await reads.plansFor(name) };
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
};

// The reads, over Firestore (firebase-admin), each with a field mask: no read
// asks for a field the inventory doesn't count. `revisions` is injected (the
// CLI lists them with gcloud, metadata only).
const PAGE = 500;
export const firestoreReads = ({ apiDb, policyDb, revisions }) => ({
  async * compiles({ since, limit }) {
    let last = null;
    let n = 0;
    while (n < limit) {
      let q = apiDb.collection("compiles").where("lastCompile", ">=", since).orderBy("lastCompile").select("count").limit(Math.min(PAGE, limit - n));
      if (last) q = q.startAfter(last);
      const page = await q.get();
      for (const doc of page.docs) { n += 1; yield { name: doc.id, count: doc.get("count") }; }
      if (page.size < PAGE) return;
      last = page.docs[page.docs.length - 1];
    }
  },
  async taskLang(taskId) {
    const [doc] = await apiDb.getAll(apiDb.doc(`tasks/${taskId}`), { fieldMask: ["lang"] });
    return doc.exists ? doc.get("lang") ?? null : null;
  },
  async taskCode(taskId) {
    const [doc] = await apiDb.getAll(apiDb.doc(`tasks/${taskId}`), { fieldMask: ["code"] });
    return doc.exists ? doc.get("code") ?? null : null;
  },
  async l0000TaskTotals() {
    const count = async lang => (await apiDb.collection("tasks").where("lang", "==", lang).count().get()).data().count;
    return { "0000": await count("0000"), L0000: await count("L0000") };
  },
  async * commands({ limit }) {
    let n = 0;
    for (const [field, value] of [["status", "pending"], ["publication.state", "due"]]) {
      let last = null;
      while (n < limit) {
        let q = policyDb.collection("commands").where(field, "==", value).select("status", "publication.state", "admission.stages").limit(Math.min(PAGE, limit - n));
        if (last) q = q.startAfter(last);
        const page = await q.get();
        for (const doc of page.docs) {
          // A pending command that is also due is counted once, under status.
          if (field !== "status" && doc.get("status") === "pending") continue;
          n += 1;
          const stages = Object.values(doc.get("admission.stages") ?? {}).map(s => ({ lang: s?.lang ?? null, revision: s?.revision ?? null }));
          yield { status: doc.get("status"), publicationState: doc.get("publication.state") ?? null, stages };
        }
        if (page.size < PAGE) break;
        last = page.docs[page.docs.length - 1];
      }
    }
  },
  async plansFor(revision) {
    return (await policyDb.collection("plans").where("revisions", "array-contains", revision).count().get()).data().count;
  },
  revisions,
});
