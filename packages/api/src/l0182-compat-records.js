// The record reader for L0182's pre-release compatibility report (docs/c4-identity-alternative.md
// §6.2; the report itself is languages/l0182's `l0182-compat`, which computes the pick with the
// language's own draw). It lists every stored L0182 task and each compile the store saved with
// it at the head of the chain, as `{ task, compile?, program, output, errors }` records, one per
// (task, saved compile), or one with `output: null` for a task with no saved compile.
//
// READ-ONLY, by construction:
// - it reads the `tasks` and `compiles` collections directly, through readOnly(), a facade that
//   has no write method at all and hands back plain `{ id, data }` snapshots (no `ref`, so
//   nothing reachable from it can write);
// - it never goes through the compile store's helpers: buildCompileStorer's `get` moves a
//   compile's `count` and `lastCompile` on every read (storage/compile.js), so it is never
//   imported here, and no route (which would compile, store or count) is called.

import { admin } from "./storage/firebase.js";

const L0182 = ["0182", "L0182"];

const snapshot = doc => ({ id: doc.id, data: () => doc.data() });

// A query you can narrow and read, and nothing else.
const queryView = q => ({
  where: (...args) => queryView(q.where(...args)),
  orderBy: (...args) => queryView(q.orderBy(...args)),
  limit: n => queryView(q.limit(n)),
  startAfter: (...args) => queryView(q.startAfter(...args)),
  get: async () => (await q.get()).docs.map(snapshot),
  // An aggregation: how many documents match, without reading any of them.
  count: async () => (await q.count().get()).data().count
});

// The store, read-only: collections to query, documents to read.
export const readOnly = db => Object.freeze({
  collection: path => Object.freeze({
    ...queryView(db.collection(path)),
    doc: id => {
      const ref = db.collection(path).doc(id);
      return Object.freeze({ id: ref.id, get: async () => { const d = await ref.get(); return d.exists ? snapshot(d) : null; } });
    }
  })
});

const documentId = () => admin.firestore.FieldPath.documentId();

// A saved compile's output, as storage/compile.js encodes it (`data` a JSON string).
const decoded = data => {
  if (typeof data !== "string") return data ?? null;
  try {
    return JSON.parse(data);
  } catch {
    return null;
  }
};

// The task at the head of a compile doc's id, or null when the id can't be decoded. A compile's
// id is the encoded task id (storage/tasks.js encodeId: base64url of `{"taskIds":[…]}`, which
// can name several tasks at once), joined by `+` or a space for a composition, then any
// generation suffixes (`@<generation>`, `@L<lang>=<generation>`; base64url never holds `@`, `+`
// or a space). A chain compiles right to left, so its output is its head's: the first task of
// the first part.
export const headTask = docId => {
  const first = String(docId).split("@")[0].split(/[ +]/)[0];
  try {
    const taskIds = JSON.parse(Buffer.from(first, "base64url").toString("utf8"))?.taskIds;
    return Array.isArray(taskIds) && typeof taskIds[0] === "string" && taskIds[0] ? taskIds[0] : null;
  } catch {
    return null;
  }
};

// Every task named anywhere in a compile doc's id (for counting chains an L0182 task is in
// without heading them).
const tasksIn = docId => String(docId).split("@")[0].split(/[ +]/).flatMap(part => {
  try {
    const taskIds = JSON.parse(Buffer.from(part, "base64url").toString("utf8"))?.taskIds;
    return Array.isArray(taskIds) ? taskIds.filter(t => typeof t === "string") : [];
  } catch {
    return [];
  }
});

// A read that didn't finish. The message is fixed text naming what stopped it (never a document's
// id or content), so it can be logged; `kind` is "cap", "deadline", "upstream" or "stopped" (the
// caller's signal aborted it).
export class CompatReadError extends Error {
  constructor(kind, message) {
    super(message);
    this.name = "CompatReadError";
    this.kind = kind;
  }
}

// gRPC codes worth another attempt: DEADLINE_EXCEEDED, RESOURCE_EXHAUSTED, ABORTED, INTERNAL,
// UNAVAILABLE. Anything else (PERMISSION_DENIED above all) fails at once.
const RETRYABLE = new Set([4, 8, 10, 13, 14]);
const MAX_TIMER_MS = 2 ** 31 - 1;

// The limits one run reads under. `deadlineAt` is a time (ms); every call races it.
const limitsOf = ({ maxTasks = Infinity, maxCompiles = Infinity, deadlineAt = Infinity, retries = 3, backoffMs = 250, now = Date.now, sleep = ms => new Promise(resolve => setTimeout(resolve, ms)), signal = /** @type {AbortSignal | null} */ (null) } = {}) =>
  ({ maxTasks, maxCompiles, deadlineAt, retries, backoffMs, now, sleep, signal });

// One call, raced against the deadline, retried a bounded number of times on a retryable code.
const call = async (limits, what, fn) => {
  for (let attempt = 0; ; attempt++) {
    // Stopped from outside (the report process went away): no further request is made.
    if (limits.signal?.aborted) throw new CompatReadError("stopped", `the read was stopped before reading ${what}`);
    const left = limits.deadlineAt - limits.now();
    if (left <= 0) throw new CompatReadError("deadline", `the run's deadline passed while reading ${what}`);
    let timer;
    try {
      // No deadline, or one beyond a timer's range (Node fires a longer delay at once): no race.
      if (!Number.isFinite(left) || left > MAX_TIMER_MS) return await fn();
      return await Promise.race([
        fn(),
        new Promise((_resolve, reject) => { timer = setTimeout(() => reject(new CompatReadError("deadline", `the run's deadline passed while reading ${what}`)), left); })
      ]);
    } catch (err) {
      if (err instanceof CompatReadError) throw err;
      const code = typeof err?.code === "number" ? err.code : null;
      if (code === null || !RETRYABLE.has(code) || attempt >= limits.retries) {
        throw new CompatReadError("upstream", `reading ${what} failed (code ${code ?? "unknown"}, attempt ${attempt + 1})`);
      }
      await limits.sleep(Math.min(limits.backoffMs * 2 ** attempt, Math.max(0, limits.deadlineAt - limits.now())));
    } finally {
      clearTimeout(timer);
    }
  }
};

// The counts the full read would see, by aggregation queries only: never a document read, and no
// fallback to one if an aggregation fails.
/** @typedef {{ maxTasks?: number, maxCompiles?: number, deadlineAt?: number, retries?: number, backoffMs?: number, now?: () => number, sleep?: (ms: number) => Promise<void>, signal?: AbortSignal | null }} ReadLimits */

/** @param {{ db?: any } & ReadLimits} [options] */
export async function compatCounts({ db = admin.firestore(), ...limitOptions } = {}) {
  const store = readOnly(db);
  const limits = limitsOf(limitOptions);
  const tasks = {};
  for (const lang of L0182) {
    tasks[lang] = await call(limits, "the task count", () => store.collection("tasks").where("lang", "==", lang).count());
  }
  const compiles = await call(limits, "the compile count", () => store.collection("compiles").count());
  return { tasks, compiles };
}

// Records for every L0182 task: one per compile saved with it at the head (whatever the id's
// encoding: one task or several, a composition, generation suffixes), and one with `output: null`
// for a task with none. A compile id can't be found from its task's id by prefix (several task
// ids encode together), so the compiles are scanned, read-only, and each id decoded. `stats`
// counts what was read and passed over.
//
// Bounded: at most `maxTasks` task documents and `maxCompiles` compile documents are read (each
// page asks for no more than what's left); reaching a cap with more left to read is a "cap" error,
// found by an aggregation, never by reading past it. Every call races `deadlineAt`, and a
// retryable failure is tried again at most `retries` times. A failure throws CompatReadError, and
// the records already yielded are not a complete read.
/** @param {{ db?: any, pageSize?: number, stats?: Record<string, number> } & ReadLimits} [options] */
export async function * compatRecords({ db = admin.firestore(), pageSize = 200, stats = /** @type {Record<string, number>} */ ({}), ...limitOptions } = {}) {
  const store = readOnly(db);
  const limits = limitsOf(limitOptions);
  // Counted here, and kept in `stats` as they change, for the caller to read.
  const counts = Object.assign(stats, { tasks: 0, compilesRead: 0, compilesUndecodable: 0, compilesWithL0182NotHead: 0, records: 0 });
  const programs = new Map();
  const taskBudget = { left: limits.maxTasks };
  for (const lang of L0182) {
    for await (const task of pages(store.collection("tasks").where("lang", "==", lang), { pageSize, budget: taskBudget, limits, what: "tasks" })) {
      programs.set(task.id, task.data().code ?? null);
      // Counted as each is read, so a read that stops part way reports what it did read.
      counts.tasks = programs.size;
    }
  }
  const compiled = new Set();
  for await (const compile of pages(store.collection("compiles"), { pageSize, budget: { left: limits.maxCompiles }, limits, what: "compiles" })) {
    counts.compilesRead += 1;
    const head = headTask(compile.id);
    if (head === null) {
      counts.compilesUndecodable += 1;
      continue;
    }
    if (!programs.has(head)) {
      if (tasksIn(compile.id).some(t => programs.has(t))) counts.compilesWithL0182NotHead += 1;
      continue;
    }
    compiled.add(head);
    const output = decoded(compile.data().data);
    counts.records += 1;
    yield { task: head, compile: compile.id, program: programs.get(head), output, errors: Array.isArray(output?.errors) && output.errors.length > 0 };
  }
  for (const [task, program] of programs) {
    if (compiled.has(task)) continue;
    counts.records += 1;
    yield { task, program, output: null, errors: false };
  }
}

// A query's documents, page by page in document-id order, each page no larger than the budget
// left. With the budget spent, an aggregation says whether anything remains: if so, the cap.
async function * pages(query, { pageSize, budget, limits, what }) {
  let after = null;
  for (;;) {
    if (budget.left <= 0) {
      const rest = after === null ? query : query.where(documentId(), ">", after);
      const remaining = await call(limits, what, () => rest.count());
      if (remaining > 0) throw new CompatReadError("cap", `the cap on ${what} was reached with more left to read`);
      return;
    }
    const size = Math.min(pageSize, budget.left);
    let q = query.orderBy(documentId()).limit(size);
    if (after) q = q.startAfter(after);
    const page = await call(limits, what, () => q.get());
    budget.left -= page.length;
    yield * page;
    if (page.length < size) return;
    after = page[page.length - 1].id;
  }
}
