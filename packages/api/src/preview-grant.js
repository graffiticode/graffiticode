// Preview grants (Policy's tokens.ts `preview` profile). A form page that
// shows a signed-in user's item gets a preview grant in place of the user's
// own token, which never reaches the page or any URL. The host (the console,
// the app) asks the API for it, with the user's token as Authorization, at
// GET /form/target, which answers a form URL that carries no credential:
//
//   GET /form/target?id&lang[&origin]   (Authorization: the user's token)
//     -> { url, origin, previewGrant?, expiresAt? }   no-store
//
// The API asks Policy (POST /v1/preview-grants, as the gateway, with the
// user's token, which Policy verifies itself), so a grant's subject is
// always the user whose token asked for it.
//
// The page sends the grant only in its own request header, never in a URL:
//
//   Graffiticode-Preview-Grant: <grant>
//
// It is a preview context, never a user's identity:
// - It is accepted only on GET /data and POST /compile for exactly `tsk`
//   (`id` equal to it, byte for byte), with only the parameters those need,
//   and on POST /preview/sign, which is stateless and acts as no user.
//   Any other route (a save, a command, a publication, a task write, an
//   account or override route), another or an altered chain, a connection,
//   a publication, an idempotency key, or any credential beside it (a user's
//   token, in a header or a query, or a render grant) is refused.
// - The chain's tasks are read under `sub`'s ACLs, exactly as `sub`'s own read
//   would be, and a recompile's data task is written as `sub`'s, private, as
//   the user's own recompile would be.
// - Nothing else runs as `sub`: the compile runs with no user context or
//   token, so it reaches no connection and no command, and no stage that can
//   write outside Policy and Broker command control is ever dispatched.
// - It is its installation's: Policy names the installation the request for
//   it was attested as (`ins`; absent, Graffiticode), and a request under it
//   must be attested as that installation, or it is refused (installation.js
//   actCheck), exactly as a user token's act-as installation is.
// - Nothing a grant's compile makes is kept: no compile store, stage cache or
//   command write (data.js `persist`). Its answers are no-store, and the
//   grant is never logged: only its id (`jti`).

import { writesOutsideCommandControl } from "@graffiticode/common/protected-registry";
import { claimedInstallation, verifyToken } from "@graffiticode/policy/tokens";
import { buildPolicyRequest, PolicyRefused } from "@graffiticode/policy/client";
import { HttpError } from "./errors/http.js";
import { budgetedPolicyRequest } from "./deadline.js";
import { KeysUnavailable, RENDER_GRANT_HEADER } from "./render-grant.js";

export const PREVIEW_GRANT_HEADER = "graffiticode-preview-grant";

// The routes a grant may be used on, and the query parameters each may carry.
const ALLOWED = {
  // `handle`: an instance's state, read as the grant's subject on its pinned
  // chain (routes/data.js). A grant never saves one: POST /state isn't here.
  "GET /data": new Set(["id", "generation", "generations", "handle"]),
  "POST /compile": new Set(),
  "POST /preview/sign": new Set(),
};

// The fields a recompile's body may carry under a grant: the chain, the
// form's data, and the generation the page loaded it under.
const COMPILE_FIELDS = new Set(["id", "data", "generation"]);

// A query parameter that names a credential: never accepted beside a grant,
// and never by GET /form/target, which takes the user's token only as
// Authorization.
export const namesCredential = name => /token/i.test(name);

export class PreviewGrantRefused extends HttpError {
  /** @param {number} status @param {string} grantReason */
  constructor(status, grantReason) {
    super({ code: status, message: grantReason });
    this.status = status;
    this.grantReason = grantReason;
  }
}

// Verifies a grant as exactly Policy's `preview` profile. `jwks` is a key set
// (tests) or a key function (render-grant.js buildPolicyJwks). Without one,
// every grant is refused as unavailable. An expired grant has its own reason,
// so the page knows to ask its host for a fresh one.
export const buildPreviewGrantVerifier = ({ jwks = null } = {}) => async token => {
  if (!jwks) throw new PreviewGrantRefused(503, "preview-grants-unavailable");
  try {
    return (await verifyToken(jwks, "preview", token)).claims;
  } catch (e) {
    if (e instanceof KeysUnavailable) throw new PreviewGrantRefused(503, "preview-grants-unavailable");
    if (e?.code === "ERR_JWT_EXPIRED") throw new PreviewGrantRefused(401, "preview-grant-expired");
    throw new PreviewGrantRefused(401, "bad-preview-grant");
  }
};

const nonEmpty = value => typeof value === "string" && value.trim() !== "";

// What a request under a grant may ask, checked before the grant itself, so
// a malformed request learns nothing about its grant.
const checkRequest = req => {
  const route = `${req.method} ${req.path}`;
  // One context per request: never beside a user's credential or a render
  // grant. (The View sends an empty Authorization when it has no token.)
  if (nonEmpty(req.get("Authorization")) || req.get(RENDER_GRANT_HEADER) !== undefined ||
      Object.keys(req.query).some(namesCredential)) {
    throw new PreviewGrantRefused(400, "mixed-credentials");
  }
  const allowed = Object.prototype.hasOwnProperty.call(ALLOWED, route) ? ALLOWED[route] : null;
  if (!allowed) throw new PreviewGrantRefused(403, "preview-grant-not-allowed");
  for (const [name, value] of Object.entries(req.query)) {
    if (!allowed.has(name) || typeof value !== "string") throw new PreviewGrantRefused(400, "bad-request");
  }
  if (route === "POST /compile") {
    const body = req.body;
    if (body === null || typeof body !== "object" || Array.isArray(body) ||
        !Object.keys(body).every(name => COMPILE_FIELDS.has(name)) || typeof body.id !== "string") {
      throw new PreviewGrantRefused(400, "bad-request");
    }
    if (req.get("Idempotency-Key") !== undefined) throw new PreviewGrantRefused(400, "bad-request");
  }
  return route;
};

// The chain a request names, compared with the grant's byte for byte.
const namedChain = (route, req) => (route === "GET /data" ? req.query.id : route === "POST /compile" ? req.body.id : undefined);

// Mounted before every route and before user authentication, after the
// render grant's. A request with no grant header passes untouched.
export const previewGrantMiddleware = ({ verify, log = line => console.log(line) }) => async (req, res, next) => {
  const header = req.get(PREVIEW_GRANT_HEADER);
  if (header === undefined) return next();
  res.set("Cache-Control", "no-store");
  const refuse = (/** @type {PreviewGrantRefused} */ e) => {
    log(`preview grant refused: ${e.grantReason} ${req.method} ${req.path}`);
    res.status(e.status).json({ status: "error", error: { code: e.status, message: e.grantReason }, data: null });
  };
  try {
    const route = checkRequest(req);
    const claims = await verify(header.trim());
    const chain = namedChain(route, req);
    if (chain !== undefined && chain !== claims.tsk) throw new PreviewGrantRefused(403, "grant-scope-mismatch");
    // The installation Policy issued it for (absent: Graffiticode), which the
    // request's own attested installation must be (installation.js actCheck).
    req.previewGrant = Object.freeze({ sub: claims.sub, tsk: claims.tsk, lang: claims.lang, jti: claims.jti, installation: claimedInstallation(claims) });
    log(`preview grant ${claims.jti}: ${req.method} ${req.path}`);
    next();
  } catch (e) {
    if (e instanceof PreviewGrantRefused) return refuse(e);
    next(e);
  }
};

// The ACL context a grant's task reads and its recompile's data task use:
// `sub`'s. Never a request's auth context, and never passed to a compile.
export const previewGrantAuth = grant => ({ uid: grant.sub, preview: grant.jti });

// A grant's chain never dispatches a stage that could act outside Policy
// (L0013's direct uploader, as the registry marks it): a preview grant
// loads and recompiles, and never saves.
export const requirePreviewableChain = tasks => {
  if (tasks.flat().some(task => writesOutsideCommandControl(task?.lang))) throw new PreviewGrantRefused(403, "preview-not-read-only");
};

// `async ({ authToken, taskId, lang }) => { previewGrant, expiresAt }`, asked
// of Policy as the gateway with the user's own token. Without Policy, every
// request is refused as unavailable.
export const buildPreviewGrantIssuer = ({ policyUrl, idToken = undefined, fetch: doFetch = undefined }) => {
  if (!policyUrl) {
    return async () => {
      throw new PreviewGrantRefused(503, "preview-grants-unavailable");
    };
  }
  const request = budgetedPolicyRequest(buildPolicyRequest, { policyUrl, idToken, fetch: doFetch });
  return async ({ authToken, taskId, lang }) => {
    let answer;
    try {
      answer = await request("POST", "/v1/preview-grants", { authToken, body: { taskId, lang } });
    } catch (e) {
      if (e instanceof PolicyRefused) throw new PreviewGrantRefused(403, e.reason);
      throw new PreviewGrantRefused(503, "preview-grants-unavailable");
    }
    const { ok, status, body } = answer;
    const previewGrant = body?.data?.previewGrant;
    const expiresAt = body?.data?.expiresAt;
    if (status === 401) throw new PreviewGrantRefused(401, "invalid user token");
    if (!ok || typeof previewGrant !== "string" || !previewGrant || typeof expiresAt !== "string") {
      throw new PreviewGrantRefused(503, "preview-grants-unavailable");
    }
    return { previewGrant, expiresAt };
  };
};
