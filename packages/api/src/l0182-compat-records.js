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
  get: async () => (await q.get()).docs.map(snapshot)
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

// Records for every L0182 task: one per compile saved with it at the head (whatever the id's
// encoding: one task or several, a composition, generation suffixes), and one with `output: null`
// for a task with none. A compile id can't be found from its task's id by prefix (several task
// ids encode together), so the compiles are scanned, read-only, and each id decoded. `stats`
// counts what was read and passed over.
export async function * compatRecords({ db = admin.firestore(), pageSize = 200, stats = /** @type {Record<string, number>} */ ({}) } = {}) {
  const store = readOnly(db);
  // Counted here, and kept in `stats` as they change, for the caller to read.
  const counts = Object.assign(stats, { tasks: 0, compilesRead: 0, compilesUndecodable: 0, compilesWithL0182NotHead: 0, records: 0 });
  const programs = new Map();
  for (const lang of L0182) {
    for await (const task of pages(store.collection("tasks").where("lang", "==", lang), pageSize)) {
      programs.set(task.id, task.data().code ?? null);
    }
  }
  counts.tasks = programs.size;
  const compiled = new Set();
  for await (const compile of pages(store.collection("compiles"), pageSize)) {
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

// A query's documents, page by page in document-id order.
async function * pages(query, pageSize) {
  let after = null;
  for (;;) {
    let q = query.orderBy(documentId()).limit(pageSize);
    if (after) q = q.startAfter(after);
    const page = await q.get();
    yield * page;
    if (page.length < pageSize) return;
    after = page[page.length - 1].id;
  }
}
