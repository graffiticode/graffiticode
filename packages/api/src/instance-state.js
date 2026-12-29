// Instance state in the API (docs/form-state-and-instances.md §3.4-§3.5, plan
// Phase 3), behind INSTANCE_STATE=on (off by default):
//
// - A save (POST /state, routes/state.js) folds a form's snapshot into a state
//   through the head's interpreter (`apply`) and stores it (storage/states.js);
//   its handle (state-handle.js) names the program and the state.
// - A read (GET /data?id&handle) binds the handle to the request and gives the
//   state to the head's interpreted stage alone (data.js).
//
// The pilot takes standalone programs only: a chain of one task, whose
// language declares changes (common/interpreter-manifest) and whose stage this
// request would interpret. Anything else is refused, never compiled without
// its state: a handle never shows the template in its place.

import { taskRequiresProtected } from "@graffiticode/common/protected-registry";
import { INTERPRETER_DECLARATIONS, declaredChanges } from "@graffiticode/common/interpreter-manifest";
import { normalizeLang } from "./admission.js";
import { l0000FallsBack, legacyOnlyTask } from "./interpret.js";
import { stateRefusal } from "./instance-state-refusal.js";
import { parseHandle } from "./state-handle.js";

export { stateRefusal };

// Read at each request, as the interpreter flags are.
export const instanceStateEnabled = (env = process.env) => env.INSTANCE_STATE === "on";

// The snapshot bounds (plan Phase 4, format v1), which the View enforces too.
export const SNAPSHOT_LIMITS = Object.freeze({ bytes: 256 * 1024, changes: 5000, text: 8 * 1024 });
// The folded state's bounds, checked before it is stored.
export const STATE_LIMITS = Object.freeze({ bytes: 512 * 1024, cells: 20000 });

const byteLength = value => Buffer.byteLength(JSON.stringify(value), "utf8");

// Why a chain can't hold an instance state under this request's interpreter
// selection, or null when it can. Decided as data.js decides which stages it
// interprets (interpretable, l0000FallsBack), so a state is accepted only where
// it will reach an interpreter.
/** @param {{ tasks: any[], interpreterLangs: Set<string>, enabled: boolean, declarations?: any }} args */
export const stateIneligibility = ({ tasks, interpreterLangs, enabled, declarations = INTERPRETER_DECLARATIONS }) => {
  if (!enabled) return { reason: "state-unavailable", message: "instance states are not enabled on this server" };
  if (!Array.isArray(tasks) || tasks.length !== 1) {
    return { reason: "compound-state-unsupported", message: "an instance state is saved only for a standalone program (a chain of one task)" };
  }
  const [task] = tasks;
  const lang = normalizeLang(task?.lang);
  if (declaredChanges(lang, declarations).length === 0) {
    return { reason: "changes-not-understood", message: `L${lang} declares no changes, so it has no instance state` };
  }
  if (taskRequiresProtected(task)) {
    return { reason: "state-unavailable", message: "a program that calls a protected function has no instance state" };
  }
  const interpretable = t => interpreterLangs.has(normalizeLang(t?.lang)) && !legacyOnlyTask(t);
  const interpreted = interpretable(task) && !(l0000FallsBack(tasks, interpretable) && lang === "0000");
  if (!interpreted) return { reason: "state-unavailable", message: `L${lang} isn't interpreted on this server now` };
  return null;
};

export const requireStateEligible = args => {
  const why = stateIneligibility(args);
  if (why) throw stateRefusal(why.reason, why.message);
};

// The binding check (plan Phase 3), before anything is read from a cache: the
// handle names the request's own chain, its state is stored for that chain,
// and the reader is on the state's ACL. The chain's tasks were read under the
// caller's own auth before this, so the caller can read every one of them.
// Returns the state.
/** @param {{ handle: unknown, id: string, uid: string | null | undefined, stateStorer: any }} args */
export const bindState = async ({ handle, id, uid, stateStorer }) => {
  const parsed = parseHandle(handle);
  if (parsed.id !== id) throw stateRefusal("state-program-mismatch", "the handle was saved for another program");
  if (!stateStorer) throw stateRefusal("state-unavailable", "instance states are not available on this server");
  const stored = await stateStorer.get({ id: parsed.state, uid });
  if (stored.programId !== id) throw stateRefusal("state-program-mismatch", "the handle's state belongs to another program");
  return stored.state;
};

const REQUEST_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
const isObject = value => Boolean(value) && typeof value === "object" && !Array.isArray(value);
const malformed = message => stateRefusal("bad-request", message);

// A save's body, `{ id, snapshot, requestId }`, checked before anything is
// read. The snapshot is the form's (plan Phase 4, v1):
//   { v: 1, id, base, changes, derived, editSeq }
// bounded as SNAPSHOT_LIMITS; its `id` is the program the frame loaded, which
// must be the save's. What it holds is never logged or echoed: only its size
// and its change count.
export const checkSaveRequest = body => {
  if (!isObject(body)) throw malformed("the body must be { id, snapshot, requestId }");
  const { id, snapshot, requestId } = body;
  if (Object.keys(body).some(name => !["id", "snapshot", "requestId"].includes(name))) {
    throw malformed("the body takes only id, snapshot and requestId");
  }
  if (typeof id !== "string" || !id) throw malformed("id must be the program's chain id");
  if (typeof requestId !== "string" || !REQUEST_ID_RE.test(requestId)) throw malformed("requestId must be 1 to 128 letters, digits, - or _");
  if (!isObject(snapshot)) throw malformed("snapshot must be an object");
  const bytes = byteLength(snapshot);
  const { v, id: programId, base, changes, derived, editSeq } = snapshot;
  const counts = { requestId, bytes, changes: Array.isArray(changes) ? changes.length : 0 };
  if (bytes > SNAPSHOT_LIMITS.bytes) {
    throw Object.assign(stateRefusal("snapshot-too-large", `the snapshot is ${bytes} bytes, over ${SNAPSHOT_LIMITS.bytes}`), { counts });
  }
  const fail = message => Object.assign(malformed(message), { counts });
  if (Object.keys(snapshot).some(name => !["v", "id", "base", "changes", "derived", "editSeq"].includes(name))) {
    throw fail("the snapshot takes only v, id, base, changes, derived and editSeq");
  }
  if (v !== 1) throw fail("the snapshot's v must be 1");
  if (programId !== id) throw Object.assign(stateRefusal("state-program-mismatch", "the snapshot was taken of another program"), { counts });
  if (base !== null && typeof base !== "string") throw fail("the snapshot's base must be a handle or null");
  if (!Number.isInteger(editSeq) || editSeq < 0) throw fail("the snapshot's editSeq must be a non-negative integer");
  if (!Array.isArray(changes) || changes.length === 0) throw fail("the snapshot's changes must be a non-empty list");
  if (changes.length > SNAPSHOT_LIMITS.changes) {
    throw Object.assign(stateRefusal("snapshot-too-large", `the snapshot has ${changes.length} changes, over ${SNAPSHOT_LIMITS.changes}`), { counts });
  }
  for (const [n, change] of changes.entries()) {
    if (!isObject(change) || typeof change.type !== "string") throw fail(`change ${n} must be an object with a type`);
    if (typeof change.text === "string" && Buffer.byteLength(change.text, "utf8") > SNAPSHOT_LIMITS.text) {
      throw Object.assign(stateRefusal("snapshot-too-large", `change ${n}'s text is over ${SNAPSHOT_LIMITS.text} bytes`), { counts });
    }
  }
  if (derived !== null && !isObject(derived)) throw fail("the snapshot's derived must be an object or null");
  if (derived) {
    for (const sheet of Object.values(isObject(derived.sheets) ? derived.sheets : {})) {
      for (const cell of Object.values(isObject(sheet) ? sheet : {})) {
        if (isObject(cell) && typeof cell.formattedValue === "string" && Buffer.byteLength(cell.formattedValue, "utf8") > SNAPSHOT_LIMITS.text) {
          throw Object.assign(stateRefusal("snapshot-too-large", `a computed value is over ${SNAPSHOT_LIMITS.text} bytes`), { counts });
        }
      }
    }
  }
  return { id, requestId, snapshot, counts };
};

// The change types a save names, all declared by its language, or a refusal.
export const requireDeclaredChanges = ({ lang, changes, declarations = INTERPRETER_DECLARATIONS }) => {
  const declared = new Set(declaredChanges(lang, declarations));
  const unknown = changes.map(change => change.type).find(type => !declared.has(type));
  if (unknown !== undefined) {
    throw stateRefusal("changes-not-understood", `L${normalizeLang(lang)} declares no change of type ${JSON.stringify(String(unknown).slice(0, 64))}`);
  }
};

// The folded state's bounds (plan Phase 3, step 5), before it is stored: its
// JSON text and its overridden cells, across every sheet. Over either, the
// save is refused (state-too-large, a definitive 4xx), and nothing is stored.
export const requireStateWithinBounds = state => {
  const bytes = byteLength(state);
  if (bytes > STATE_LIMITS.bytes) throw stateRefusal("state-too-large", `the saved state would be ${bytes} bytes, over ${STATE_LIMITS.bytes}`);
  const sheets = isObject(state?.sheets) ? Object.values(state.sheets) : [];
  const cells = sheets.reduce((n, sheet) => n + (isObject(sheet?.cells) ? Object.keys(sheet.cells).length : 0), 0);
  if (cells > STATE_LIMITS.cells) throw stateRefusal("state-too-large", `the saved state would override ${cells} cells, over ${STATE_LIMITS.cells}`);
  return { bytes, cells };
};
