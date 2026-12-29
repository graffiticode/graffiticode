import { Router } from "express";
import { InvalidArgumentError, NotFoundError } from "../errors/http.js";
import { allInGenerationLang, getActiveGeneration, getLanguageGenerations, languageGenerationSuffix, GENERATION_LANG } from "../generation.js";
import { buildGetTasks } from "./tasks.js";
import { renderReadAuth, requireReadOnlyChain } from "../render-grant.js";
import { namesCredential } from "../preview-grant.js";
import { MAX_HANDLE } from "../state-handle.js";
import {
  buildHttpHandler,
  createSuccessResponse,
  parseIdsFromRequest,
  parseOriginFromRequest,
  parseConnectionId,
  parsePublicationId,
} from "./utils.js";

// The language whose View renders L0158 items once a generation is active.
const RENDER_LANG = "0176";

const checkLangParam = async ({ lang, pingLang, uid }) => {
  if (/^\d+$/.test(lang)) {
    lang = `L${lang}`;
  }
  if (!/^[Ll]\d+$/.test(lang)) {
    throw new InvalidArgumentError(`Invalid lang ${lang}`);
  }
  if (!await pingLang(lang, { uid })) {
    throw new NotFoundError(`Language not found ${lang}`);
  }
  return lang;
};

// Where a view of this request is served: the language host's base URL and
// the query its /form page is opened with. GET /form redirects there and
// GET /form/origin names its origin, from this one path so the two can't
// disagree (a host checking the View's messages trusts that origin).
// `credentialFree`: neither URL carries the request's token (GET /form/target,
// whose page gets a preview grant instead).
const resolveFormTarget = async ({ req, getTasks, pingLang, getBaseUrlForLanguage, credentialFree = false }) => {
  const ids = parseIdsFromRequest(req);
  const params = new URLSearchParams();
  if (req.auth.token && !credentialFree) {
    params.set("access_token", req.auth.token);
  }
  const origin = parseOriginFromRequest(req);
  if (origin) {
    params.set("origin", origin);
  }
  // A view through a connection (the caller's stored result) or of a
  // publication. The View reads these from its own URL for its data load.
  const connection = parseConnectionId(req.query.connection, { auth: req.auth.context });
  const publication = parsePublicationId(req.query.publication);
  if (connection && publication) {
    throw new InvalidArgumentError("choose a connection or a publication, not both");
  }
  // An instance (?handle=, form-state plan Phase 3): the View reads it from
  // its own URL as its save base, and its data URL reads the instance. The
  // handle is opaque here; /data binds it to the id and its reader.
  const handle = req.query.handle;
  if (handle !== undefined && (typeof handle !== "string" || !handle.startsWith("h1.") || handle.length > MAX_HANDLE)) {
    throw new InvalidArgumentError("handle must be an instance handle");
  }
  if (handle !== undefined && (connection || publication)) {
    throw new InvalidArgumentError("an instance isn't viewed through a connection or a publication");
  }
  const protocol = req.headers.host.indexOf("localhost") !== -1 && "http" || "https";
  let lang;
  if (ids.length === 1) {
    const id = ids[0];
    const dataParams = new URLSearchParams();
    dataParams.set("id", id);
    if (req.auth.token && !credentialFree) {
      dataParams.set("access_token", req.auth.token);
    }
    if (connection) {
      params.set("connection", connection);
      dataParams.set("connection", connection);
    }
    if (publication) {
      params.set("publication", publication);
      dataParams.set("publication", publication);
    }
    if (handle !== undefined) {
      params.set("handle", handle);
      dataParams.set("handle", handle);
    }
    // Under a render grant, the pinned chain's tasks are read under its
    // subject's ACLs, and nothing else is (render-grant.js).
    const auth = req.renderGrant ? renderReadAuth(req.renderGrant) : req.auth.context;
    const tasks = await getTasks({ auth, ids, req });
    if (req.renderGrant) requireReadOnlyChain(tasks);
    lang = tasks[0].lang;
    // With a compile generation active, an L0158 item renders in L0176's
    // View, which signs its preview through Broker for L0176's host, and
    // reads the item's data under that generation (generation.js). Unset,
    // nothing changes.
    const generation = getActiveGeneration();
    if (generation && allInGenerationLang(tasks)) {
      // L0158 isn't connectable; a connection must not reach L0176's View
      // with an L0158 item.
      if (connection) {
        throw new InvalidArgumentError(`L${GENERATION_LANG} items can't be viewed through a connection`);
      }
      lang = RENDER_LANG;
      dataParams.set("generation", generation);
    }
    // The switch generations the item's data is answered under (B4), so the
    // data URL names its namespace and a new one is a new URL. None set, the
    // URL is as before.
    const suffix = languageGenerationSuffix(tasks, getLanguageGenerations());
    if (suffix) {
      dataParams.set("generations", suffix);
    }
    params.set("id", id);
    params.set("url", `${protocol}://${req.headers.host}/data?${dataParams.toString()}`);
  } else {
    throw new InvalidArgumentError("Missing or invalid parameters");
  }
  const uid = req.auth?.uid;
  lang = await checkLangParam({ lang, pingLang, uid });
  const baseUrl = await getBaseUrlForLanguage(lang, { uid });
  return { baseUrl, params, id: ids[0], lang, connection, publication };
};

const buildGetFormHandler = ({ pingLang, getBaseUrlForLanguage }) => ({ taskStorer }) => {
  const getTasks = buildGetTasks({ taskStorer });
  return buildHttpHandler(async (req, res) => {
    const { baseUrl, params } = await resolveFormTarget({ req, getTasks, pingLang, getBaseUrlForLanguage });
    const formUrl = `${baseUrl}/form?${params.toString()}`;
    // The redirect names the chain's current generations in its data URL, so it
    // must never be kept: a CDN that cached it (Cloudflare did, for an hour, the
    // B5 rehearsal of 2026-11-06) would send browsers a previous generation's
    // URL after a flag change or rollback, which is then answered no-store.
    res.set("Cache-Control", "no-store");
    res.redirect(formUrl);
  });
};

// GET /form/origin: the origin GET /form would redirect this request to, so a
// host embedding the View can accept its postMessages from that origin alone.
// Same parameters and authorization as /form. Not under a render grant: the
// grant's allowlist names /form and /data only (render-grant.js), and a host
// verifying messages is a signed-in console, not a grant holder.
const buildGetFormOriginHandler = ({ pingLang, getBaseUrlForLanguage }) => ({ taskStorer }) => {
  const getTasks = buildGetTasks({ taskStorer });
  return buildHttpHandler(async (req, res) => {
    const { baseUrl } = await resolveFormTarget({ req, getTasks, pingLang, getBaseUrlForLanguage });
    // Like the redirect, it follows generation and override flags: never kept.
    res.set("Cache-Control", "no-store");
    res.status(200).json(createSuccessResponse({ data: { origin: new URL(baseUrl).origin } }));
  });
};

// GET /form/target: what a host frames instead of GET /form, for a page that
// gets its credential from its host (preview-grant.js): the form URL, with no
// credential in it or in its data URL, the origin it is served from, and, for
// a signed-in user, a preview grant for exactly this chain. The user's token
// comes only as Authorization: one in the query is refused, never used. Not
// under a render or preview grant: neither allows this route. Never kept: it
// carries a credential.
//
// A grant names no connection: a view through one is refused here, and stays
// on GET /form. A publication's view is public and gets no grant.
const buildGetFormTargetHandler = ({ pingLang, getBaseUrlForLanguage, issuePreviewGrant }) => ({ taskStorer }) => {
  const getTasks = buildGetTasks({ taskStorer });
  return buildHttpHandler(async (req, res) => {
    res.set("Cache-Control", "no-store");
    if (Object.keys(req.query).some(namesCredential)) {
      throw new InvalidArgumentError("credential-in-query: send the token as Authorization");
    }
    const { baseUrl, params, id, lang, connection, publication } = await resolveFormTarget({ req, getTasks, pingLang, getBaseUrlForLanguage, credentialFree: true });
    if (connection) {
      throw new InvalidArgumentError("a preview grant can't name a connection");
    }
    const signedIn = Boolean(req.auth.context?.uid && req.auth.token);
    const grant = signedIn && !publication
      ? await issuePreviewGrant({ authToken: req.auth.token, taskId: id, lang: String(lang).replace(/^L/i, "") })
      : null;
    // The page asks its host for its credential (`auth=parent`) only when
    // there is one to give.
    if (grant) params.set("auth", "parent");
    const url = `${baseUrl}/form?${params.toString()}`;
    res.status(200).json(createSuccessResponse({
      data: { url, origin: new URL(baseUrl).origin, ...(grant ? { previewGrant: grant.previewGrant, expiresAt: grant.expiresAt } : {}) },
    }));
  });
};

export const buildFormRouter = ({ pingLang, getBaseUrlForLanguage, issuePreviewGrant = null }) => ({ taskStorer }) => {
  // @ts-expect-error TS-MIGRATE: express Router is callable; its types reject `new`
  const router = new Router();
  router.get("/", buildGetFormHandler({ pingLang, getBaseUrlForLanguage })({ taskStorer }));
  router.get("/origin", buildGetFormOriginHandler({ pingLang, getBaseUrlForLanguage })({ taskStorer }));
  if (issuePreviewGrant) {
    router.get("/target", buildGetFormTargetHandler({ pingLang, getBaseUrlForLanguage, issuePreviewGrant })({ taskStorer }));
  }
  return router;
};
