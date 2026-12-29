import { Router } from "express";
import { InvalidArgumentError } from "../errors/http.js";
import { parseEvidenceParam, parseGenerationParam, parseGenerationsParam } from "../generation.js";
import { countSigningStages } from "../signing-limit.js";
import {
  buildHttpHandler,
  createSuccessResponse,
  parseIdsFromRequest,
  parseAuthTokenFromRequest,
  parseConnectionId,
  parsePublicationId,
  setBoundedCacheHeaders,
  setImmutableCacheHeaders,
  setNoStoreCacheHeaders
} from "./utils.js";
import { renderReadAuth, requireReadOnlyChain } from "../render-grant.js";
import { previewGrantAuth, requirePreviewableChain } from "../preview-grant.js";
import { bindState } from "../instance-state.js";

export const buildGetData = ({ taskStorer, compileStorer, dataApi }) => {
  // `action` is an out-param the caller can supply to learn about the compile
  // (see data.js): `compiled` for logging, `noStore` when the result expires.
  // Callers that don't care (routes/compile.js) can omit it.
  return async ({
    auth, authToken, ids, action = {}, refresh = false, connectionId = null, idempotencyKey = null, client = null,
    read = false, publicationId = null, generation = /** @type {string | undefined} */ (undefined),
    namedGenerations = /** @type {string | undefined} */ (undefined), generationDataTask = false,
    // Each id's tasks, already loaded by the route (or undefined).
    preloadedTasks = /** @type {any[] | undefined} */ (undefined),
    // ?evidence=generations: one object per id, filled with that id's evidence.
    evidence = /** @type {any[] | null} */ (null),
    // False under a preview grant: nothing the compile makes is kept (data.js).
    persist = true,
    // An instance's state, bound to the one id (?handle=, instance-state.js).
    state = /** @type {any} */ (null)
  }) => {
    if (ids.length < 1) {
      throw new InvalidArgumentError("must provide at least one id");
    }
    // One key per id, so a multi-id request's invocations stay distinct.
    const keyFor = i => (idempotencyKey && ids.length > 1 ? `${idempotencyKey}.${i}` : idempotencyKey);
    const objs = await Promise.all(ids.map((id, i) => dataApi.get({
      taskStorer,
      compileStorer,
      id,
      auth,
      authToken,
      action,
      refresh,
      connectionId,
      idempotencyKey: keyFor(i),
      client,
      read,
      publicationId,
      generation,
      namedGenerations,
      generationDataTask,
      persist,
      ...(state !== null ? { state } : {}),
      ...(evidence ? { evidence: evidence[i] } : {}),
      ...(preloadedTasks ? { preloadedTasks: preloadedTasks[i] } : {})
    })));
    let data;
    if (objs.length > 1) {
      data = objs;
    } else {
      data = objs[0];
    }
    return data;
  };
};

// Whether a response's data (one id's result, or an array of them) reports
// an error anywhere.
const carriesErrors = data => (Array.isArray(data) ? data.some(carriesErrors) : Boolean(data?.errors?.length));

// ?handle=<h> (form-state plan Phase 3): read one id as an instance, its
// state given to the head's interpreted stage. Bound before anything is
// compiled or read from a cache (instance-state.js bindState): the handle
// names this id, its state was saved for this id, and `uid` (the caller, or a
// preview grant's subject) is on its ACL. The chain's tasks are read first,
// under the reader's own ACLs. One id, no connection, no publication.
const readHandle = (req, ids) => {
  const handle = req.query.handle;
  if (handle === undefined) return null;
  if (typeof handle !== "string") throw new InvalidArgumentError("handle must be one value");
  if (ids.length !== 1) throw new InvalidArgumentError("a handle names one id");
  if (req.query.connection !== undefined || req.query.publication !== undefined) {
    throw new InvalidArgumentError("an instance's state isn't read through a connection or a publication");
  }
  return handle;
};

const buildGetDataHandler = ({ taskStorer, compileStorer, dataApi, signingLimiter = null, stateStorer = null }) => {
  const getData = buildGetData({ taskStorer, compileStorer, dataApi });
  return buildHttpHandler(async (req, res) => {
    if (req.renderGrant || req.previewGrant) return grantData(req, res);
    const auth = req.auth.context;
    const authToken = parseAuthTokenFromRequest(req);
    const ids = parseIdsFromRequest(req);
    const handle = readHandle(req, ids);
    // ?refresh=1 recompiles instead of answering from the compile cache, and
    // writes the fresh result back. A taskId is content-addressed over
    // {lang, code} and carries no compiler version, so after a language ships a
    // breaking change its cached compiles keep reporting the old verdict —
    // clean 200s for programs the checker now rejects. Callers that ASSERT
    // "this compiles" (the corpus ping, the sweep, the corpus generator) need
    // the compiler, not the record.
    //
    // Authenticated callers only: a recompile costs real work, so an anonymous
    // request must not be able to force one. The flag is ignored rather than
    // rejected, which keeps a public read working instead of 401-ing on a
    // query param.
    const refresh = auth !== null && ["1", "true"].includes(String(req.query.refresh || ""));
    const connectionId = parseConnectionId(req.query.connection, { auth });
    const publicationId = parsePublicationId(req.query.publication);
    if (connectionId && publicationId) {
      throw new InvalidArgumentError("choose a connection or a publication, not both");
    }
    // ?generation=<value> reads and writes L0158's compile store under the
    // active compile generation (generation.js); any other value is refused.
    // It changes no response header: the parameter alone makes the URL distinct
    // for browsers and the CDN.
    const generation = parseGenerationParam(req.query.generation);
    // ?generations=<suffix>, from /form's data URL (B4): the switch generations
    // the URL was made under. It only decides whether an interpreted result
    // may be held as immutable.
    const namedGenerations = parseGenerationsParam(req.query.generations);
    // ?evidence=generations (opt-in): report, per id, the generation snapshot
    // its result came from. The data itself is the same either way.
    const wantsEvidence = parseEvidenceParam(req.query.evidence);
    // The per-client signing limit (signing-limit.js): with no connection and
    // no publication, each L0176 stage of each id signs under the system
    // preview session, so each is charged, before anything dispatches. The
    // tasks are loaded once, here, and handed on.
    let preloadedTasks;
    if ((signingLimiter || handle !== null) && !connectionId && !publicationId && ids.length > 0) {
      preloadedTasks = await Promise.all(ids.map(id => taskStorer.get({ id, auth })));
      if (signingLimiter) await signingLimiter.charge(req, preloadedTasks.reduce((n, tasks) => n + countSigningStages(tasks), 0));
    }
    const state = handle === null ? null : await bindState({ handle, id: ids[0], uid: auth?.uid, stateStorer });
    const action = {};
    // GET /data is a view: through a connection it reads the caller's stored
    // result; through a publication, the published one.
    const evidence = wantsEvidence ? ids.map(id => ({ id })) : null;
    const data = await getData({ auth, authToken, ids, action, refresh, connectionId, publicationId, read: true, generation, namedGenerations, preloadedTasks, evidence, state });
    // A refreshed response must not be held anywhere. The id is immutable but
    // we just proved its data is not, and the whole point of asking was to get
    // past a stale copy — an immutable header here would plant another one in
    // the CDN and in the caller's browser.
    // Optional refresh metadata (B4): when the result expires, the time to
    // load it again. Absent, nothing expires, as before.
    const answer = action.expiresAt !== undefined
      ? { ...createSuccessResponse({ data }), refreshAt: new Date(action.expiresAt).toISOString() }
      : createSuccessResponse({ data });
    const body = evidence ? { ...answer, evidence } : answer;
    // Evidence describes the generations in service when this request ran, so
    // an answer carrying it is never held: a later read must ask again.
    // An instance is its reader's own: never held.
    if (refresh || evidence || state !== null) {
      setNoStoreCacheHeaders(res);
      res.status(200).json(body);
      return;
    }
    if (action.noStore || connectionId || publicationId || carriesErrors(data)) {
      // At least one of these ids compiles to output that expires, or failed:
      // a failure is never held, since the next attempt may succeed.
      setNoStoreCacheHeaders(res);
    } else if (action.cacheClass === "shared") {
      // Every id may be held, at least one only until it expires (C3): for the
      // seconds left until the earliest expiry, or not at all once it's past.
      const maxAge = Math.floor(((action.expiresAt ?? 0) - Date.now()) / 1000);
      if (maxAge > 0) {
        setBoundedCacheHeaders(res, { isPublic: auth === null, maxAge });
      } else {
        setNoStoreCacheHeaders(res);
      }
    } else {
      // No auth context means the request was anonymous; a 200 can only have
      // returned public tasks (private ones throw NotFound), so it's shareable.
      setImmutableCacheHeaders(res, { isPublic: auth === null });
    }
    res.status(200).json(body);
  });

  // Under a render grant (render-grant.js) or a preview grant
  // (preview-grant.js): the grant's chain only, its tasks read under the
  // grant's subject's ACLs, compiled with no user context or token, never
  // refreshed, through no connection or publication, and answered no-store.
  // A preview grant's compile keeps nothing either (`persist`); a render
  // grant's still uses the compile caches, as it always has.
  async function grantData(req, res) {
    const ids = parseIdsFromRequest(req);
    const handle = readHandle(req, ids);
    const readAuth = req.renderGrant ? renderReadAuth(req.renderGrant) : previewGrantAuth(req.previewGrant);
    const preloadedTasks = await Promise.all(ids.map(id => taskStorer.get({ id, auth: readAuth })));
    // Read-only: no stage that could act outside Policy is ever dispatched.
    if (req.renderGrant) requireReadOnlyChain(preloadedTasks);
    else requirePreviewableChain(preloadedTasks);
    if (signingLimiter) await signingLimiter.charge(req, preloadedTasks.reduce((n, tasks) => n + countSigningStages(tasks), 0));
    // A preview grant reads an instance as its subject, on the grant's pinned
    // chain (preview-grant.js namedChain) only. A render grant reads none.
    if (handle !== null && !req.previewGrant) throw new InvalidArgumentError("a render grant reads no instance");
    const state = handle === null ? null : await bindState({ handle, id: ids[0], uid: readAuth.uid, stateStorer });
    const generation = parseGenerationParam(req.query.generation);
    const namedGenerations = parseGenerationsParam(req.query.generations);
    const action = {};
    // A preview grant keeps nothing (data.js `persist`); a render grant's read
    // is as before.
    const persist = !req.previewGrant;
    const data = await getData({ auth: null, authToken: null, ids, action, read: true, generation, namedGenerations, preloadedTasks, persist, state });
    const body = action.expiresAt !== undefined
      ? { ...createSuccessResponse({ data }), refreshAt: new Date(action.expiresAt).toISOString() }
      : createSuccessResponse({ data });
    setNoStoreCacheHeaders(res);
    res.status(200).json(body);
  }
};

// `signingLimiter` (signing-limit.js), when given, charges each request's
// system signing stages; without one nothing is charged.
export default ({ taskStorer, compileStorer, dataApi, signingLimiter = null, stateStorer = null }) => {
  // @ts-expect-error TS-MIGRATE: express Router is callable; its types reject `new`
  const router = new Router();
  router.get("/", buildGetDataHandler({ taskStorer, compileStorer, dataApi, signingLimiter, stateStorer }));
  return router;
};
