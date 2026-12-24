// Policy HTTP routes. Each route names the caller roles allowed to use it; a
// caller outside that set is refused (403) and audited before any decision is
// made. The end user comes only from Authorization (verified with the auth
// service); the caller only from X-Caller-Identity (see caller.js).
//
//   POST /v1/invocations gateway  { connectionId, taskId, inputDigest, idempotencyKey?, admission? }
//                                 -> { invocationToken, invocationId, seq, reused, ownerUid, contract, planDigest }
//   POST /v1/commands  gateway + user  { connectionId, taskId, inputDigest, idempotencyKey, lang, request, worker }
//                                 -> { protocol: "legacy", invocationId, seq } | { protocol: "command", commandId, …, owned }
//   POST /v1/commands/:id/repairs gateway + user  { idempotencyKey, occurrences?, worker }  a repair of the command (B6)
//   POST /v1/commands/:id/lease gateway  { worker, generation, takeOver?, recording?, repairs? }  renew, or take over once expired
//   GET  /v1/commands/:id gateway (+ user, who must own it)  the command's summary
//   Save heads (M1/W6), gateway + user, refused save-heads-disabled until SAVE_HEADS=on:
//   GET  /v1/save-heads/:identity            the head, or attempt 1's key -> { found, attempt?, ref?, source? }
//   POST /v1/save-heads/:identity/attempts   as /v1/commands/scoped, no key -> attempt 1, or the attempt there
//                                            { headOutcome: new | reused | adoptable, attempt, adoptable, … }
//   POST /v1/save-heads/:identity/retries    { fromAttempt, … }  attempt n + 1, from a cleanly failed n
//   POST /v1/save-heads/:identity/validate-execution { connectionId, taskId, inputDigest, ref }  read only
//                                            -> { valid: true, protocol, commandId | invocationId, attempt, admittedAt }; 403 execution-mismatch
//   POST /v1/save-heads/:identity/unsettled  { connectionId, taskId, inputDigest, ref }  read only (§4)
//                                            -> { state: "unsettled" | "settled", reason, protocol, commandId | invocationId, attempt, admittedAt };
//                                               admittedAt: the record's own creation time, epoch ms, or null when it has none
//                                               404 execution-mismatch for anything but this principal's save's execution
//   These two reads, and no other route, also take caller role `auth` (§4
//   renewal and reauthorization, which hold a service-job grant, not a user
//   token): auth sends no user token and names the grant's principal in the
//   body, `principal: { installation, uid }`, an installation this registry
//   lists. The gateway never sends `principal`.
//   Owner writes and bookkeeping, gateway only, each with { generation, … } (fenced):
//   PUT  /v1/commands/:id/models/:stage   { text, revision?, tagUrl? }   installed once
//   PUT  /v1/commands/:id/inputs/:stage   { text }                       installed once
//   POST /v1/commands/:id/observations    { stage, key, text? }          find, or install once
//   PUT  /v1/commands/:id/occurrences/:stage/:occ { intentId, expansionKey?, args, argd?, observations? }
//   POST /v1/commands/:id/stages/:stage/close { occurrences: { intentId: [occurrenceId] } }
//   POST /v1/commands/:id/not-reached     { stages }
//   POST /v1/commands/:id/settle          outcomes from Broker's receipts
//   POST /v1/commands/:id/lost            { stage }   a lost stage response
//   POST /v1/commands/:id/stages/:stage/failure  { reason, category, phase }  why it failed (2f)
//   POST /v1/commands/:id/finish          { result?, failure? } the terminal status, aggregated here
//   POST /v1/commands/:id/published       the publication delivered
//   POST /v1/commands/:id/transition      extension point (Track E2); no intent in B5
//   POST /v1/commands/:id/admit   { generation, taskIds, stages }  the first admission, under the stored principal
//   POST /v1/commands/:id/session { generation, stage }  a stage's session, with cmd and fg (live permission checked)
//   POST /v1/command-occurrences  compiler  { sessionToken, occurrenceId, intentId, expansionKey?, args, argd, observations? }
//                                 a command stage's occurrence, bound under its session before mint
//   POST /v1/command-observations compiler { sessionToken, key, text? }  find, or record once
//   GET  /v1/commands-due?limit=&recording=&repairs=  gateway  commands to take over: pending, or publication due, with an expired lease
//   GET  /v1/commands/:id/records/:what   request | models | input?stage= | result | occurrences | outcomes
//   POST /v1/invocations/plan gateway { invocationToken }   the invocation's plan, before a retry
//                                 resolves compiler URLs   -> { contract, plan: null | { planDigest, stages } }
//   POST /v1/admissions gateway   { invocationToken, taskIds, stages: [manifest per task] }
//                                 one decision for the chain -> { planDigest, admissionToken, stages }
//   POST   /v1/publications          gateway  { connectionId, taskId, lang, artifactInvocationId } -> { publicationId }
//   DELETE /v1/publications/:id      gateway  the publisher unpublishes
//   POST   /v1/publications/:id/view gateway  NO user: a view of the published item
//                                             -> { invocationToken, publisherUid, connectionId, lang, taskId, artifactInvocationId }
//   POST /v1/snapshot  compiler   { lang, connectionId, fns, invocationToken, stage, admissionToken?, manifest? }
//                                 (no user for a publication's invocation token)
//                                                                 -> { allowed, sessionToken }
//   POST /v1/preview-session  compiler  { lang }  NO user, NO invocation: a session on the
//                                 system connection for the lang's backend, carrying only its
//                                 system-preview functions (sub "system-preview", sys: true)
//                                                                 -> { allowed, sessionToken }
//                                 I3p: the installation is the preview context's, from
//                                 X-Graffiticode-Preview-Context (absent: Graffiticode only
//                                 while lenient); never from the body or the compiler
//   POST /v1/preview-contexts gateway  { lang }  the attested installation (X-Graffiticode-
//                                 Installation) for a system preview of lang, signed, 60 s
//                                                                 -> { previewContext }
//   POST /v1/preview-grants gateway + user  { taskId, lang }  a preview grant for the user's
//                                 view of one task chain (tokens.ts `preview`), 5 min
//                                                                 -> { previewGrant, expiresAt }
//   POST /v1/mint      compiler   { sessionToken, fn, op, occurrenceId, argsDigest }
//                                                                 -> { executionToken, operationId }
//                                 (429 `rate-limited` with Retry-After when this instance's
//                                 system preview signing bucket is empty)
//   GET    /v1/connections              console  the user's connections (no secrets)
//   POST   /v1/connections              console  { backend, label?, credential: { key, secret } }
//   POST   /v1/connections/:id/rotate   console  { credential: { key, secret } }
//   POST   /v1/connections/:id/disable  console
//   DELETE /v1/connections/:id          console
//   GET    /v1/connections/:id/grants            console  the owner's grants on it
//   GET    /v1/connections/:id/shareable         console  the (lang, fn, kind) a grant on it can include
//   GET    /v1/connections/:id/functions         console  every protected function on its backend
//                                                         { lang, fn, kind, implicit, delegable }
//   PUT    /v1/connections/:id/owner-permissions console  { permissions: [{ lang, fn }] | null } the owner's own use
//   POST   /v1/connections/:id/grants            console  { recipientUid | recipientEmailHash, recipientLabel?, permissions, expiresAt? }
//   PATCH  /v1/connections/:id/grants/:grantId   console  { permissions, expiresAt? } edit
//   DELETE /v1/connections/:id/grants/:grantId   console  revoke
//   GET    /v1/shared                            console  connections shared with the user
//   DELETE /v1/shared/:id                        console  the recipient leaves
//   POST   /v1/grants/claim                      console  { emailHashes } pending grants for the user's emails
//   GET  /v1/jwks      anyone     the public keys that verify policy tokens
//   GET  /v1/installations anyone { revision }  the installation registry revision this instance runs under (I2.1)
//
// Installations (I2.1, installations.js): a gateway route acts for the
// installation the API attests in X-Graffiticode-Installation (absent:
// Graffiticode), a console route for the caller's own registry entry. A
// worker says it knows installations with `installations: 1` (allocation,
// repair, lease, commands-due), as it says `scopes: 1`.
//   GET  /v1/protected-execution  anyone  { enabled, source } (maintenance.js)

import { Router } from "express";
import { buildHttpHandler, createHttpApp, sendSuccessResponse, parseTokenFromRequest } from "@graffiticode/common/http";
import { UnauthenticatedError, UnauthorizedError, UnavailableError } from "@graffiticode/common/errors";
import { classify } from "@graffiticode/common/failures";
import { PolicyDenied, PolicyMaintenance, PolicyNotFound, PolicyUnavailable } from "./policy.js";
import { isInstallationId } from "@graffiticode/common/installations";
import { withPublicFields } from "@graffiticode/common/public-error";
import { CALLER_HEADER, GATEWAY_REQUEST_HEADER, INSTALLATION_HEADER, PREVIEW_CONTEXT_HEADER, createInstallations } from "./installations.js";

const ROUTE_ROLES = Object.freeze({
  invocations: ["gateway"],
  commands: ["gateway"],
  "command-compiler": ["compiler"],
  admissions: ["gateway"],
  publications: ["gateway"],
  snapshot: ["compiler"],
  "preview-session": ["compiler"],
  "preview-contexts": ["gateway"],
  "preview-grants": ["gateway"],
  mint: ["compiler"],
  "authorize-execution": ["broker"],
  connections: ["console"],
  // M1/W6 §4: validate-execution and unsettled only.
  "save-head-reads": ["gateway", "auth"],
});
const PRINCIPAL_UID_RE = /^[A-Za-z0-9_:.-]{1,128}$/;

// The auth service couldn't be asked about a user token: a network error, or
// an answer that isn't auth's (the client accepts only 200, 400 and 401, so a
// 5xx or an edge error page arrives as a status error). Auth's own refusal
// is a 400 or 401 it answered, never this. 2026-10-27: a snapshot's call to
// auth never arrived (auth logged nothing), and Policy answered 401
// "invalid user token" for a valid token.
const NETWORK_CODES = new Set(["ECONNRESET", "ECONNREFUSED", "ETIMEDOUT", "EAI_AGAIN", "ENOTFOUND", "EPIPE", "UND_ERR_SOCKET", "UND_ERR_CONNECT_TIMEOUT"]);
export const authUnreachable = err => {
  const status = err?.statusCode;
  return NETWORK_CODES.has(String(err?.code)) || NETWORK_CODES.has(String(err?.cause?.code)) ||
    (typeof status === "number" && (status >= 500 || status === 429)) ||
    /socket hang up|fetch failed/i.test(String(err?.message));
};

// An answer from auth that doesn't come within `ms` counts as auth being
// unreachable (code ETIMEDOUT). 2026-10-27 18:52Z: a gateway verify was
// written to a connection that never answered, and with no timeout it waited
// out Cloud Run's 300 s; auth logged nothing. The abandoned call is left to
// fail on its own; its result is ignored.
export const withTimeout = (promise, ms) => {
  let timer;
  const timeout = new Promise((_resolve, reject) => {
    timer = setTimeout(() => reject(Object.assign(new Error(`auth did not answer within ${ms} ms`), { code: "ETIMEDOUT" })), ms);
    timer.unref?.();
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
};

// Asks auth once more when it couldn't be reached (an error, or no answer
// within `timeoutMs`): verifying a token only reads, so a retry is safe.
export const verifyUserWithRetry = (verifyUser, { timeoutMs = 5000 } = {}) => async token => {
  const attempt = () => withTimeout(verifyUser(token), timeoutMs);
  try {
    return await attempt();
  } catch (err) {
    if (!authUnreachable(err)) throw err;
    return attempt();
  }
};

export const createPolicyApp = ({ policy, manager, identifyCaller, verifyUser, publicJwks, audit, installations = createInstallations(), log = line => console.warn(line) }) => {
  const authorize = route => async req => {
    let caller;
    try {
      caller = await identifyCaller(req);
    } catch (err) {
      await audit({ event: route, outcome: "denied", reason: "caller-rejected" });
      throw err;
    }
    if (!ROUTE_ROLES[route].includes(caller.role)) {
      await audit({ event: route, outcome: "denied", reason: "route-not-allowed-for-caller" });
      throw new UnauthorizedError("route not allowed for this caller");
    }
    return caller;
  };
  const user = async req => {
    const token = parseTokenFromRequest(req);
    if (!token) throw new UnauthenticatedError("missing user token");
    try {
      const { uid } = await verifyUser(token);
      if (!uid) throw new Error("no uid");
      return { uid };
    } catch (err) {
      // Not the user's fault when auth couldn't be asked: 503, so the caller
      // can retry, instead of a 401 for a token that may be valid.
      const unreachable = authUnreachable(err);
      log(JSON.stringify({ event: "user-token", outcome: "refused", reason: unreachable ? "auth-unreachable" : "invalid", detail: String(err?.code ?? err?.statusCode ?? "").slice(0, 40) }));
      if (unreachable) throw new UnavailableError("the user token could not be verified; retry");
      throw new UnauthenticatedError("invalid user token");
    }
  };
  // A snapshot for a published item's view has no user; any other token that
  // is present must still verify.
  const optionalUser = async req => (parseTokenFromRequest(req) ? user(req) : null);
  // A refusal's category (common/failures, spec FAIL-01) beside its reason.
  // A reason the vocabulary doesn't know is reported as unavailable, and
  // audited as such without echoing it.
  const categoryOf = async (reason, route) => {
    const { category, classified } = classify(reason);
    if (!classified) await audit({ event: route ?? "policy", outcome: "denied", reason: "unclassified-reason" });
    return category;
  };
  // A refusal's body: its existing fields, unchanged, and the public ones
  // (common/public-error, PR 2b). A refusal is never cached.
  // `temporary`: a PolicyUnavailable, which may be sent again (its existing
  // `retryable: true` and its recovery agree).
  const refuse = (res, error, { details = undefined, temporary = false } = {}) => {
    res.set("Cache-Control", "no-store");
    res.status(error.code).json({ status: "error", error: withPublicFields(error, { ...error, status: error.code, ...(details ? { details } : {}) }, { temporary }), data: null });
  };
  const decide = async (res, fn) => {
    try {
      sendSuccessResponse(res, await fn());
    } catch (err) {
      if (err instanceof PolicyMaintenance) {
        refuse(res, { code: 503, message: "protected execution is paused", reason: err.reason, category: await categoryOf(err.reason, null) });
        return;
      }
      // Busy, not denied (rate-limit.js): 429 with when to try again, never
      // cached.
      // Temporary (C5): retry later, and never a definite refusal.
      if (err instanceof PolicyUnavailable) {
        refuse(res, { code: 503, message: "policy can't decide now", reason: err.reason, category: await categoryOf(err.reason, null), retryable: true }, { temporary: true });
        return;
      }
      if (err instanceof PolicyDenied && err.retryAfter !== undefined) {
        res.set("Retry-After", String(err.retryAfter));
        refuse(res, { code: 429, message: "policy busy", reason: err.reason, category: await categoryOf(err.reason, null), retryAfter: err.retryAfter }, { details: { retryAfter: err.retryAfter } });
        return;
      }
      // Not this principal's save's execution (the unsettled read): 404,
      // whether or not it exists for anyone else.
      if (err instanceof PolicyNotFound) {
        refuse(res, { code: 404, message: "no such execution for this save", reason: err.reason, category: await categoryOf(err.reason, null) });
        return;
      }
      if (err instanceof PolicyDenied) {
        refuse(res, { code: 403, message: "policy denied", reason: err.reason, category: await categoryOf(err.reason, null), ...(err.detail ? { detail: err.detail } : {}) });
        return;
      }
      throw err;
    }
  };

  // A gateway request's installation (attested) and a console caller's
  // (registered). An unknown one is refused before any decision, audited.
  // Called inside `decide`, so the refusal has the usual body.
  const refuseInstallation = async (route, reason) => {
    await audit({ event: route, outcome: "denied", reason });
    throw new PolicyDenied(reason);
  };
  const gatewayInstallation = async (req, caller, route) => {
    const { context, refusal } = installations.gateway(caller, req.get(INSTALLATION_HEADER) ?? undefined);
    if (refusal) return refuseInstallation(route, refusal);
    return context;
  };
  const consoleInstallation = async (caller, route) => {
    const { installation, refusal } = installations.console(caller);
    if (refusal) return refuseInstallation(route, refusal);
    return installation;
  };
  const capability = value => (value === undefined ? 0 : Number(value));

  // express's Router is callable; its types reject `new`, which works.
  const router = new (Router as unknown as new () => ReturnType<typeof Router>)();
  router.post("/invocations", buildHttpHandler(async (req, res) => {
    const caller = await authorize("invocations")(req);
    const u = await user(req);
    const { connectionId, taskId, inputDigest, idempotencyKey = null, admission = false } = req.body ?? {};
    await decide(res, async () => {
      const { installation } = await gatewayInstallation(req, caller, "invocation");
      return policy.allocateInvocation({ caller, user: u, connectionId, taskId, inputDigest, idempotencyKey, admission, installation });
    });
  }));
  // Commands (B5). Only allocation reads a user token.
  // D-3 (docs/service-scope-contract.md): a scoped allocation has its own
  // route, so an older Policy answers it 404 and allocates nothing. Its
  // issuer is the API caller the gateway names in X-Graffiticode-Caller,
  // checked against the registry. A scope on the unscoped route is refused,
  // never dropped.
  const allocateCommand = (scoped: boolean) => buildHttpHandler(async (req, res) => {
    const caller = await authorize("commands")(req);
    const {
      connectionId = null, taskId, inputDigest, idempotencyKey, lang, request, worker, create = true, anonymous = false, scopes = 0, installations: knows = 0,
      serviceScope = undefined, deadline = undefined, serviceScopes = 0, dispatch = undefined
    } = req.body ?? {};
    // C5 (decision 4): an anonymous capture, from the bridge, carries no user
    // token; any token that is present must still verify.
    const u = anonymous === true ? await optionalUser(req) : await user(req);
    res.set("Cache-Control", "no-store");
    await decide(res, async () => {
      const { installation } = await gatewayInstallation(req, caller, "command");
      return policy.allocateCommand({
        caller,
        user: u,
        connectionId,
        taskId,
        inputDigest,
        idempotencyKey,
        lang,
        request,
        worker,
        create,
        anonymous,
        scopes,
        installation,
        installations: knows,
        scoped,
        serviceScope,
        deadline,
        serviceScopes,
        dispatch,
        callerHeader: req.get(CALLER_HEADER) ?? undefined,
        gatewayRequestId: req.get(GATEWAY_REQUEST_HEADER) ?? undefined,
        preview: req.get(PREVIEW_CONTEXT_HEADER) !== undefined,
      });
    });
  });
  router.post("/commands", allocateCommand(false));
  router.post("/commands/scoped", allocateCommand(true));
  // A repair of the command (B6 slice 3): reads the user's token, as
  // allocation does.
  router.post("/commands/:id/repairs", buildHttpHandler(async (req, res) => {
    const caller = await authorize("commands")(req);
    const u = await user(req);
    const { idempotencyKey, occurrences = null, worker, installations: knows = 0, serviceScope = undefined, deadline = undefined, serviceScopes = 0 } = req.body ?? {};
    res.set("Cache-Control", "no-store");
    await decide(res, async () => {
      const { installation } = await gatewayInstallation(req, caller, "command-repair");
      return policy.allocateRepair({
        caller,
        user: u,
        commandId: req.params.id,
        idempotencyKey,
        occurrences,
        worker,
        installation,
        installations: knows,
        serviceScope,
        deadline,
        serviceScopes,
        callerHeader: req.get(CALLER_HEADER) ?? undefined,
        gatewayRequestId: req.get(GATEWAY_REQUEST_HEADER) ?? undefined,
        preview: req.get(PREVIEW_CONTEXT_HEADER) !== undefined,
      });
    });
  }));
  router.post("/commands/:id/lease", buildHttpHandler(async (req, res) => {
    const caller = await authorize("commands")(req);
    const { worker, generation, takeOver = false, recording = 0, repairs = 0, scopes = 0, installations: knows = 0, serviceScopes = 0 } = req.body ?? {};
    res.set("Cache-Control", "no-store");
    await decide(res, () => policy.leaseCommand({ caller, commandId: req.params.id, worker, generation, takeOver, recording, repairs, scopes, installations: knows, serviceScopes }));
  }));
  // Save heads (M1/W6, docs/m1-w6-service-worker-design.md §6), each for the
  // user the token proves, in the attested installation. Refused
  // `save-heads-disabled` until SAVE_HEADS is on. Submit and retry take what
  // POST /commands/scoped takes but the idempotency key, which is the
  // attempt's; a scope here is accepted on the same terms (no older Policy
  // has these routes, so none can drop it).
  const saveHeadAllocation = (op: "submit" | "retry") => buildHttpHandler(async (req, res) => {
    const caller = await authorize("commands")(req);
    const u = await user(req);
    const {
      connectionId = null, taskId, inputDigest, lang, request, worker, scopes = 0, installations: knows = 0,
      serviceScope = undefined, deadline = undefined, serviceScopes = 0, dispatch = undefined, fromAttempt = undefined
    } = req.body ?? {};
    res.set("Cache-Control", "no-store");
    await decide(res, async () => {
      const { installation } = await gatewayInstallation(req, caller, "save-head");
      const args = {
        caller,
        user: u,
        identity: req.params.identity,
        connectionId,
        taskId,
        inputDigest,
        lang,
        request,
        worker,
        scopes,
        installation,
        installations: knows,
        serviceScope,
        deadline,
        serviceScopes,
        dispatch,
        callerHeader: req.get(CALLER_HEADER) ?? undefined,
        gatewayRequestId: req.get(GATEWAY_REQUEST_HEADER) ?? undefined,
        preview: req.get(PREVIEW_CONTEXT_HEADER) !== undefined,
      };
      return op === "submit" ? policy.submitSave(args) : policy.claimSaveRetry({ ...args, fromAttempt });
    });
  });
  router.get("/save-heads/:identity", buildHttpHandler(async (req, res) => {
    const caller = await authorize("commands")(req);
    const u = await user(req);
    res.set("Cache-Control", "no-store");
    await decide(res, async () => {
      const { installation } = await gatewayInstallation(req, caller, "save-head");
      return policy.resolveSave({ caller, user: u, identity: req.params.identity, installation });
    });
  }));
  router.post("/save-heads/:identity/attempts", saveHeadAllocation("submit"));
  router.post("/save-heads/:identity/retries", saveHeadAllocation("retry"));
  // The two read-only execution reads (§4). The gateway asks for the user
  // its token proves, in the installation it attests, as before. Auth asks
  // for the principal it names, from a service-job grant it verified: it
  // sends no user token, and the installation must be one this registry
  // lists. Neither may send what belongs to the other.
  const saveExecutionRead = (route: string, read: (args: Record<string, unknown>) => Promise<unknown>) => buildHttpHandler(async (req, res) => {
    const caller = await authorize("save-head-reads")(req);
    const { connectionId, taskId, inputDigest, ref, principal } = req.body ?? {};
    const u = caller.role === "auth" ? null : await user(req);
    res.set("Cache-Control", "no-store");
    await decide(res, async () => {
      if (caller.role !== "auth") {
        if (principal !== undefined) return refuseInstallation(route, "bad-request");
        const { installation } = await gatewayInstallation(req, caller, route);
        return read({ caller, user: u, identity: req.params.identity, connectionId, taskId, inputDigest, ref, installation });
      }
      if (parseTokenFromRequest(req) || !principal || typeof principal !== "object" || typeof principal.uid !== "string" || !PRINCIPAL_UID_RE.test(principal.uid) ||
        !isInstallationId(principal.installation)) return refuseInstallation(route, "bad-request");
      if (!installations.registered(principal.installation)) return refuseInstallation(route, "installation-unknown");
      return read({ caller, user: { uid: principal.uid }, identity: req.params.identity, connectionId, taskId, inputDigest, ref, installation: principal.installation });
    });
  });
  router.post("/save-heads/:identity/validate-execution", saveExecutionRead("save-head-validate", args => policy.validateSaveExecution(args)));
  router.post("/save-heads/:identity/unsettled", saveExecutionRead("save-head-unsettled", args => policy.saveExecutionState(args)));
  router.get("/commands/:id", buildHttpHandler(async (req, res) => {
    const caller = await authorize("commands")(req);
    const u = await optionalUser(req);
    res.set("Cache-Control", "no-store");
    await decide(res, async () => {
      const { installation, attested } = await gatewayInstallation(req, caller, "command-read");
      return policy.getCommand({ caller, user: u, commandId: req.params.id, installation, attested });
    });
  }));
  const write = (fn, args = req => ({})) => buildHttpHandler(async (req, res) => {
    const caller = await authorize("commands")(req);
    const { generation } = req.body ?? {};
    res.set("Cache-Control", "no-store");
    await decide(res, () => policy.commandWrite({ caller, commandId: req.params.id, generation, fn, args: args(req) }));
  });
  const body = req => req.body ?? {};
  router.put("/commands/:id/models/:stage", write("installModel", req => ({ stage: req.params.stage, text: body(req).text, revision: body(req).revision ?? null, tagUrl: body(req).tagUrl ?? null })));
  router.put("/commands/:id/inputs/:stage", write("installInput", req => ({ stage: req.params.stage, text: body(req).text })));
  router.put("/commands/:id/outputs/:stage", write("installOutput", req => ({ stage: req.params.stage, text: body(req).text })));
  router.post("/commands/:id/observations", write("observation", req => ({ stage: body(req).stage, key: body(req).key, text: body(req).text })));
  router.put("/commands/:id/occurrences/:stage/:occ", write("bindOccurrence", req => ({
    stage: req.params.stage, occurrenceId: req.params.occ, intentId: body(req).intentId, expansionKey: body(req).expansionKey ?? null, args: body(req).args, argd: body(req).argd ?? null, observations: body(req).observations ?? [],
  })));
  router.post("/commands/:id/stages/:stage/close", write("closeStage", req => ({ stage: req.params.stage, occurrences: body(req).occurrences })));
  router.post("/commands/:id/not-reached", write("markNotReached", req => ({ stages: Array.isArray(body(req).stages) ? body(req).stages : [] })));
  router.post("/commands/:id/lost", write("recordLost", req => ({ stage: body(req).stage })));
  // Error handling 2f: a stage's failure, and the run's on finish.
  router.post("/commands/:id/stages/:stage/failure", write("recordStageFailure", req => ({ stage: req.params.stage, reason: body(req).reason, category: body(req).category, phase: body(req).phase })));
  router.post("/commands/:id/finish", write("finish", req => ({ result: body(req).result ?? null, failure: body(req).failure ?? null })));
  router.post("/commands/:id/published", write("published"));
  router.post("/commands/:id/settle", buildHttpHandler(async (req, res) => {
    const caller = await authorize("commands")(req);
    res.set("Cache-Control", "no-store");
    await decide(res, () => policy.settleCommand({ caller, commandId: req.params.id, generation: body(req).generation }));
  }));
  router.post("/commands/:id/admit", buildHttpHandler(async (req, res) => {
    const caller = await authorize("commands")(req);
    res.set("Cache-Control", "no-store");
    const { generation, taskIds, stages, recording = 0, scopes = 0 } = body(req);
    await decide(res, () => policy.admitCommand({ caller, commandId: req.params.id, generation, taskIds, stages, recording, scopes }));
  }));
  router.post("/commands/:id/session", buildHttpHandler(async (req, res) => {
    const caller = await authorize("commands")(req);
    res.set("Cache-Control", "no-store");
    await decide(res, () => policy.commandSession({ caller, commandId: req.params.id, generation: body(req).generation, stage: body(req).stage }));
  }));
  router.get("/commands-due", buildHttpHandler(async (req, res) => {
    const caller = await authorize("commands")(req);
    res.set("Cache-Control", "no-store");
    const limit = req.query.limit === undefined ? 20 : Number(req.query.limit);
    const recording = req.query.recording === undefined ? 0 : Number(req.query.recording);
    const repairs = req.query.repairs === undefined ? 0 : Number(req.query.repairs);
    const scopes = req.query.scopes === undefined ? 0 : Number(req.query.scopes);
    const knows = capability(req.query.installations);
    const serviceScopes = capability(req.query.serviceScopes);
    await decide(res, () => policy.dueCommands({ caller, limit, recording, repairs, scopes, installations: knows, serviceScopes }));
  }));
  router.post("/command-occurrences", buildHttpHandler(async (req, res) => {
    const caller = await authorize("command-compiler")(req);
    res.set("Cache-Control", "no-store");
    const { sessionToken, occurrenceId, intentId, expansionKey = null, args, argd, observations = [] } = body(req);
    await decide(res, () => policy.commandBind({ caller, sessionToken, occurrenceId, intentId, expansionKey, args, argd, observations }));
  }));
  // C5 (decision 9): a capture's reservation and staging, by the stage's
  // compiler under its command session.
  router.post("/command-reservations", buildHttpHandler(async (req, res) => {
    const caller = await authorize("command-compiler")(req);
    res.set("Cache-Control", "no-store");
    const { sessionToken, occurrenceId, intentId, expansionKey = null, item = null } = body(req);
    await decide(res, () => policy.commandReserve({ caller, sessionToken, occurrenceId, intentId, expansionKey, item }));
  }));
  router.post("/command-stagings", buildHttpHandler(async (req, res) => {
    const caller = await authorize("command-compiler")(req);
    res.set("Cache-Control", "no-store");
    const { sessionToken, occurrenceId, png } = body(req);
    await decide(res, () => policy.commandStage({ caller, sessionToken, occurrenceId, png }));
  }));
  router.post("/command-observations", buildHttpHandler(async (req, res) => {
    const caller = await authorize("command-compiler")(req);
    res.set("Cache-Control", "no-store");
    const { sessionToken, key, text } = body(req);
    await decide(res, () => policy.commandObserve({ caller, sessionToken, key, text }));
  }));
  router.post("/commands/:id/transition", buildHttpHandler(async (req, res) => {
    const caller = await authorize("commands")(req);
    res.set("Cache-Control", "no-store");
    await decide(res, () => policy.transitionCommand({ caller, commandId: req.params.id, generation: body(req).generation, intent: body(req).intent ?? null }));
  }));
  router.get("/commands/:id/records/:what", buildHttpHandler(async (req, res) => {
    const caller = await authorize("commands")(req);
    res.set("Cache-Control", "no-store");
    const stage = typeof req.query.stage === "string" ? req.query.stage : null;
    await decide(res, async () => {
      const { installation, attested } = await gatewayInstallation(req, caller, "command-read");
      return policy.commandRead({ caller, commandId: req.params.id, what: req.params.what, stage, installation, attested });
    });
  }));
  // Chain admission (W4): the invocation's plan, if any, before a retry
  // resolves compiler URLs; and one decision for every stage of the chain.
  router.post("/invocations/plan", buildHttpHandler(async (req, res) => {
    const caller = await authorize("admissions")(req);
    const u = await user(req);
    const { invocationToken } = req.body ?? {};
    res.set("Cache-Control", "no-store");
    await decide(res, async () => {
      const { installation } = await gatewayInstallation(req, caller, "plan-lookup");
      return policy.planLookup({ caller, user: u, invocationToken, installation });
    });
  }));
  router.post("/admissions", buildHttpHandler(async (req, res) => {
    const caller = await authorize("admissions")(req);
    const u = await user(req);
    const { invocationToken, taskIds, stages } = req.body ?? {};
    res.set("Cache-Control", "no-store");
    await decide(res, async () => {
      const { installation } = await gatewayInstallation(req, caller, "admission");
      return policy.admit({ caller, user: u, invocationToken, taskIds, stages, installation });
    });
  }));
  router.post("/publications", buildHttpHandler(async (req, res) => {
    const caller = await authorize("publications")(req);
    const u = await user(req);
    const { connectionId, taskId, lang, artifactInvocationId } = req.body ?? {};
    await decide(res, async () => {
      const { installation } = await gatewayInstallation(req, caller, "publication-create");
      return policy.createPublication({ caller, user: u, connectionId, taskId, lang, artifactInvocationId, installation });
    });
  }));
  router.delete("/publications/:id", buildHttpHandler(async (req, res) => {
    const caller = await authorize("publications")(req);
    const u = await user(req);
    await decide(res, async () => {
      const { installation } = await gatewayInstallation(req, caller, "publication-delete");
      return policy.deletePublication({ caller, user: u, publicationId: req.params.id, installation });
    });
  }));
  router.post("/publications/:id/view", buildHttpHandler(async (req, res) => {
    const caller = await authorize("publications")(req);
    await decide(res, async () => {
      const { installation } = await gatewayInstallation(req, caller, "publication-view");
      return policy.authorizeView({ caller, publicationId: req.params.id, installation });
    });
  }));
  router.post("/snapshot", buildHttpHandler(async (req, res) => {
    const caller = await authorize("snapshot")(req);
    const u = await optionalUser(req);
    const { lang, connectionId, fns, invocationToken, stage, admissionToken = null, manifest = null } = req.body ?? {};
    await decide(res, () => policy.snapshot({ caller, user: u, lang, connectionId, fns, invocationToken, stage, admissionToken, manifest }));
  }));
  // No user token is read: the session is the system's, not a user's.
  // I3p: the preview context only from its header, which the language
  // server forwards from the gateway; anything else in the body is ignored.
  router.post("/preview-session", buildHttpHandler(async (req, res) => {
    const caller = await authorize("preview-session")(req);
    const { lang } = req.body ?? {};
    const previewContext = req.get(PREVIEW_CONTEXT_HEADER) ?? null;
    await decide(res, () => policy.previewSession({ caller, lang, previewContext }));
  }));
  router.post("/preview-contexts", buildHttpHandler(async (req, res) => {
    const caller = await authorize("preview-contexts")(req);
    const { lang } = req.body ?? {};
    res.set("Cache-Control", "no-store");
    await decide(res, async () => {
      const { installation } = await gatewayInstallation(req, caller, "preview-context");
      return policy.issuePreviewContext({ caller, lang, installation });
    });
  }));
  // The gateway, for the user whose own token it forwards: Policy verifies
  // that token itself (auth), so the grant's subject is never the gateway's
  // word. A credential: never cacheable.
  router.post("/preview-grants", buildHttpHandler(async (req, res) => {
    const caller = await authorize("preview-grants")(req);
    res.set("Cache-Control", "no-store");
    const { uid } = await user(req);
    const { taskId, lang } = req.body ?? {};
    await decide(res, async () => {
      const { installation } = await gatewayInstallation(req, caller, "preview-grant");
      return policy.issuePreviewGrant({ caller, uid, taskId, lang, installation });
    });
  }));
  // Broker only. A decision is for one step, now: never cacheable.
  router.post("/authorize-execution", buildHttpHandler(async (req, res) => {
    const caller = await authorize("authorize-execution")(req);
    // `attempt` only for a conditional step's later attempts (C5 decision 5);
    // policy.authorizeExecution validates it against the registry.
    const { executionToken, op, argsDigest, step, purpose, after, attempt } = req.body ?? {};
    res.set("Cache-Control", "no-store");
    await decide(res, () => policy.authorizeExecution({ caller, executionToken, op, argsDigest, step, purpose, after, attempt }));
  }));
  router.post("/mint", buildHttpHandler(async (req, res) => {
    const caller = await authorize("mint")(req);
    const { sessionToken, fn, op, occurrenceId, argsDigest } = req.body ?? {};
    await decide(res, () => policy.mint({ caller, sessionToken, fn, op, occurrenceId, argsDigest }));
  }));
  const manage = handler => buildHttpHandler(async (req, res) => {
    const caller = await authorize("connections")(req);
    const u = await user(req);
    await decide(res, async () => handler({ caller, user: u, body: req.body ?? {}, id: req.params.id, installation: await consoleInstallation(caller, "connections") }));
  });
  router.get("/connections", manage(({ caller, user, installation }) => manager.list({ caller, user, installation })));
  // Reconciliation (WRITE-02, W5): the console, for the signed-in user's save.
  router.post("/receipts/reconcile", manage(({ caller, user, body, installation }) => policy.reconcile({
    caller, user, connectionId: body.connectionId, itemId: body.itemId ?? null, idempotencyKey: body.idempotencyKey ?? null, invocationId: body.invocationId ?? null, installation,
  })));
  router.post("/connections", manage(({ caller, user, body, installation }) =>
    manager.create({ caller, user, backend: body.backend, label: body.label ?? null, credential: body.credential, installation })));
  router.post("/connections/:id/rotate", manage(({ caller, user, id, body, installation }) =>
    manager.rotate({ caller, user, connectionId: id, credential: body.credential, installation })));
  router.post("/connections/:id/disable", manage(({ caller, user, id, installation }) =>
    manager.disable({ caller, user, connectionId: id, installation })));
  router.delete("/connections/:id", manage(({ caller, user, id, installation }) =>
    manager.remove({ caller, user, connectionId: id, installation })));
  router.get("/connections/:id/shareable", manage(({ caller, user, id, installation }) => manager.shareable({ caller, user, connectionId: id, installation })));
  router.get("/connections/:id/functions", manage(({ caller, user, id, installation }) => manager.functions({ caller, user, connectionId: id, installation })));
  router.put("/connections/:id/owner-permissions", manage(({ caller, user, id, body, installation }) =>
    manager.setOwnerPermissions({ caller, user, connectionId: id, permissions: body.permissions ?? null, installation })));
  router.get("/connections/:id/grants", manage(({ caller, user, id, installation }) => manager.grants({ caller, user, connectionId: id, installation })));
  router.post("/connections/:id/grants", manage(({ caller, user, id, body, installation }) => manager.share({
    caller,
    user,
    installation,
    connectionId: id,
    recipientUid: body.recipientUid ?? null,
    recipientEmailHash: body.recipientEmailHash ?? null,
    recipientLabel: body.recipientLabel ?? null,
    permissions: body.permissions ?? null,
    expiresAt: body.expiresAt ?? null
  })));
  router.patch("/connections/:id/grants/:grantId", buildHttpHandler(async (req, res) => {
    const caller = await authorize("connections")(req);
    const u = await user(req);
    const body = req.body ?? {};
    await decide(res, async () => manager.update({
      caller,
      user: u,
      installation: await consoleInstallation(caller, "connections"),
      connectionId: req.params.id,
      grantId: req.params.grantId,
      permissions: body.permissions ?? null,
      expiresAt: body.expiresAt ?? null
    }));
  }));
  router.delete("/connections/:id/grants/:grantId", buildHttpHandler(async (req, res) => {
    const caller = await authorize("connections")(req);
    const u = await user(req);
    await decide(res, async () => manager.revoke({ caller, user: u, connectionId: req.params.id, grantId: req.params.grantId, installation: await consoleInstallation(caller, "connections") }));
  }));
  router.get("/shared", manage(({ caller, user, installation }) => manager.shared({ caller, user, installation })));
  router.delete("/shared/:id", manage(({ caller, user, id, installation }) => manager.leave({ caller, user, connectionId: id, installation })));
  router.post("/grants/claim", manage(({ caller, user, body, installation }) => manager.claim({ caller, user, emailHashes: body.emailHashes, installation })));
  router.get("/jwks", (req, res) => res.status(200).json(publicJwks));
  router.get("/installations", (req, res) => res.status(200).json({ revision: installations.revision }));
  router.get("/protected-execution", buildHttpHandler(async (req, res) => {
    res.status(200).json(await policy.protectedExecution());
  }));

  // Every record written while handling a request names it (audit.js).
  return createHttpApp(app => app.use("/v1", router));
};
