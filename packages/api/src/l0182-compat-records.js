// The record reader for L0182's pre-release compatibility report (docs/c4-identity-alternative.md
// §6.2; the report itself is languages/l0182's `l0182-compat`, which computes the pick with the
// language's own draw). It lists every stored L0182 task and each compile the store saved for
// it, as `{ task, compile?, program, output, errors }` records, one per (task, saved compile),
// or one with `output: null` for a task with no saved compile.
//
// READ-ONLY, by construction:
// - it reads the `tasks` and `compiles` collections directly, through readOnly(), a facade that
//   has no write method at all and hands back plain `{ id, data }` snapshots (no `ref`, so
//   nothing reachable from it can write);
// - it never goes through the compile store's helpers: buildCompileStorer's `get` moves a
//   compile's `count` and `lastCompile` on every read (storage/compile.js), so it is never
//   imported here, and no route (which would compile, store or count) is called.

import { admin } from "./storage/firebase.js";
import { encodeId } from "./storage/tasks.js";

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

// Whether a compile doc id is this task's: the task's encoded id alone, under a generation
// (`@…`), or heading a composition (`+…`). An encoded id never holds `@` or `+`.
const isOf = (docId, encoded) => docId === encoded || docId.startsWith(`${encoded}@`) || docId.startsWith(`${encoded}+`);

export async function * compatRecords({ db = admin.firestore(), pageSize = 200 } = {}) {
  const store = readOnly(db);
  for (const lang of L0182) {
    let after = null;
    for (;;) {
      let q = store.collection("tasks").where("lang", "==", lang).orderBy(documentId()).limit(pageSize);
      if (after) q = q.startAfter(after);
      const page = await q.get();
      for (const task of page) {
        const program = task.data().code ?? null;
        const encoded = encodeId({ taskIds: [task.id] });
        const compiles = (await store.collection("compiles")
          .where(documentId(), ">=", encoded)
          .where(documentId(), "<", `${encoded}`)
          .get()).filter(c => isOf(c.id, encoded));
        if (compiles.length === 0) {
          yield { task: task.id, program, output: null, errors: false };
          continue;
        }
        for (const compile of compiles) {
          const output = decoded(compile.data().data);
          yield { task: task.id, compile: compile.id, program, output, errors: Array.isArray(output?.errors) && output.errors.length > 0 };
        }
      }
      if (page.length < pageSize) break;
      after = page[page.length - 1].id;
    }
  }
}
