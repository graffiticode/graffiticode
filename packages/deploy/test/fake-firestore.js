// A Firestore REST stand-in (shared by the coordination tests; no tests of its own).
// It enforces the preconditions the coordination records rely on, and, like production (the IAM deny policy
// firestore-no-deletes), refuses every document DELETE: nothing in coordination may depend on deleting.
export function fakeFirestore() {
  const docs = new Map();
  let version = 0;
  const calls = [];
  let fail = null; // (method, path) -> response | null: injected failures
  const firestore = async (method, resource, body) => {
    calls.push([method, resource]);
    const [path, query = ""] = resource.split("?");
    const injected = fail?.(method, path, body);
    if (injected) return injected;
    const params = new URLSearchParams(query);
    const doc = docs.get(path);
    const err = (status, s) => ({ status, json: { error: { status: s } } });
    if (method === "GET") return doc ? { status: 200, json: doc } : err(404, "NOT_FOUND");
    if (params.get("currentDocument.exists") === "false" && doc) return err(409, "ALREADY_EXISTS");
    const ut = params.get("currentDocument.updateTime");
    if (ut !== null && (!doc || doc.updateTime !== ut)) return err(doc ? 400 : 404, doc ? "FAILED_PRECONDITION" : "NOT_FOUND");
    if (method === "DELETE") return err(403, "PERMISSION_DENIED");
    const next = { fields: body.fields, updateTime: `v${++version}` };
    docs.set(path, next);
    return { status: 200, json: next };
  };
  return { firestore, docs, calls, inject: f => { fail = f; } };
}

// An injection that fails only the write replacing the lock's lease with a free record (release or clear).
export const failFreeWrite = response => (method, path, body) =>
  (method === "PATCH" && path.endsWith("/locks/release-canary") && body?.fields?.state?.stringValue === "free" ? response : null);
