import { Router } from "express";
import { NotFoundError, UnauthenticatedError } from "../errors/http.js";
import {
  bindState, checkSaveRequest, requireDeclaredChanges, requireStateEligible, requireStateWithinBounds, stateIneligibility,
} from "../instance-state.js";
import { normalizeLang } from "../admission.js";
import { encodeHandle } from "../state-handle.js";
import { buildHttpHandler, createSuccessResponse, parseAuthTokenFromRequest, setNoStoreCacheHeaders } from "./utils.js";

// Instance states (docs/form-state-and-instances.md §3.4, plan Phase 3),
// behind INSTANCE_STATE=on. Both routes run under the signed-in user's own
// token: neither is allowed under a preview or render grant (preview-grant.js
// ALLOWED, render-grant.js), so a frame's own credential never saves. The host
// saves, from its server, as its user.
//
//   POST /state { id, snapshot, requestId }  -> { handle }
//     folds the form's snapshot (instance-state.js checkSaveRequest) into a
//     state for the program `id` and stores it. `snapshot.base`, when set, is
//     the handle the frame loaded, and the save folds onto its state.
//   GET /state/eligibility?id=  -> { eligible, reason? }
//     whether POST /state could save for `id` now, from the checks it makes
//     before applying anything. It writes nothing.
//
// Both answer no-store. A snapshot's contents are never logged and never in
// an error: only the request id, the snapshot's size and its change count.

const logSave = record => console.log("state save", JSON.stringify(record));

const signedIn = req => {
  const uid = req.auth?.context?.uid;
  // The token the auth middleware validated (routes/auth.js), as /form reads it.
  const authToken = req.auth?.token ?? parseAuthTokenFromRequest(req);
  if (!uid || !authToken) throw new UnauthenticatedError("an instance's state is saved by a signed-in user");
  return { auth: req.auth.context, uid, authToken };
};

const singleId = value => {
  if (typeof value !== "string" || !value) throw new NotFoundError("Task not found");
  return value;
};

export const buildPostStateHandler = ({ taskStorer, stateStorer, dataApi, log = logSave }) => buildHttpHandler(async (req, res) => {
  setNoStoreCacheHeaders(res);
  const { auth, uid, authToken } = signedIn(req);
  let counts = null;
  try {
    // 1. The request and its snapshot, bounded, bound to the program the frame loaded.
    const checked = checkSaveRequest(req.body);
    counts = checked.counts;
    const { id, snapshot } = checked;
    // Every task of the chain, read as the caller, with or without a base.
    const tasks = await taskStorer.get({ id, auth });
    if (!tasks) throw new NotFoundError("Task not found");
    // A standalone program, interpreted now, declaring every change it names.
    requireStateEligible({ tasks, interpreterLangs: dataApi.interpreterLanguages(), enabled: dataApi.instanceState(), declarations: dataApi.declarations, saving: true });
    const lang = normalizeLang(tasks[0].lang);
    requireDeclaredChanges({ lang, changes: snapshot.changes, declarations: dataApi.declarations });
    // 2. The state it starts from: its base's, bound to this program and this caller.
    const prior = snapshot.base === null ? null : await bindState({ handle: snapshot.base, id, uid, stateStorer });
    // 4. Folded by the head's interpreter.
    const state = await dataApi.apply({ tasks, auth, authToken, state: prior, changes: snapshot.changes, derived: snapshot.derived });
    // 5. Bounded before it is kept.
    const bounds = requireStateWithinBounds(state);
    // 6. Stored, and named.
    const stateId = await stateStorer.create({ programId: id, lang, state, uid });
    log({ ...counts, outcome: "saved", stateBytes: bounds.bytes, cells: bounds.cells });
    res.status(200).json(createSuccessResponse({ data: { handle: encodeHandle({ id, state: stateId }) } }));
  } catch (e) {
    const { counts: refusedCounts } = /** @type {any} */ (e);
    log({ ...(counts ?? refusedCounts ?? {}), outcome: "refused", reason: e?.reason ?? null, status: e?.statusCode ?? 500 });
    throw e;
  }
});

export const buildGetEligibilityHandler = ({ taskStorer, dataApi }) => buildHttpHandler(async (req, res) => {
  setNoStoreCacheHeaders(res);
  const { auth } = signedIn(req);
  const id = singleId(req.query.id);
  let tasks;
  try {
    tasks = await taskStorer.get({ id, auth });
  } catch (e) {
    // A chain the caller can't read is as one that isn't there.
    if (e?.statusCode === 404 || e?.statusCode === 400) {
      res.status(200).json(createSuccessResponse({ data: { eligible: false, reason: "not-found" } }));
      return;
    }
    throw e;
  }
  // The reason POST /state would refuse with.
  const why = stateIneligibility({ tasks, interpreterLangs: dataApi.interpreterLanguages(), enabled: dataApi.instanceState(), declarations: dataApi.declarations, saving: true });
  res.status(200).json(createSuccessResponse({ data: why ? { eligible: false, reason: why.reason } : { eligible: true } }));
});

export default ({ taskStorer, stateStorer, dataApi, log = logSave }) => {
  const router = Router();
  router.post("/", buildPostStateHandler({ taskStorer, stateStorer, dataApi, log }));
  router.get("/eligibility", buildGetEligibilityHandler({ taskStorer, dataApi }));
  return router;
};
