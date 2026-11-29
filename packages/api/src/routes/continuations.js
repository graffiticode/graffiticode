// C4's internal continuation routes (continuations.js; docs/c4-runtime-lifecycle.md §7, §9).
// Mounted at /internal/continuations before user authentication, and ONLY when
// CONTINUATION_AUDIENCE and CONTINUATION_CALLERS are both set (parseContinuationConfig): by
// default the routes don't exist.
//
// Every call carries the calling SERVICE's identity: X-Caller-Identity, a Google ID token for
// audience CONTINUATION_AUDIENCE (required, no default, and never the caller-context audience,
// so a frontend's attestation token can't be replayed here), with a verified email that
// CONTINUATION_CALLERS lists with a role:
//   console    the console's own service account: every route.
//   recovery   a recovery runner's: it resumes operations that exist (activate; cancel, only
//              with reason "abandoned" and guarded by an observed UNACKNOWLEDGED phase,
//              `registered`, or `prepared` without the finalized acknowledgement, which the
//              store rechecks in its transaction; status; discovery). A prepared operation
//              with the acknowledgement only rolls forward (lifecycle §7 row 5): the runner
//              never discards it. The console may still cancel any operation before C4.
//              It can't create an operation, prepare one, or send any console acknowledgement
//              (finalized, settled): those are the console's word about its own store.
//
// A service identity alone never authorizes a claim or transfer. C0 also needs the
// RESPONDENT's credential, verified here, and the action proof is part of the request digest:
//   Authorization: Bearer <the user's Graffiticode access token>, validated by the auth service
//     (validateToken), for the uid;
//   X-Attested-Workspace: a free-plan workspace, attested by the console. It is read only
//     because the service identity verified as the console, as decision 3 reads it only from a
//     verified frontend.
// and the principals are built by the one rule both ingresses use (respondent.js principalOf):
//   claim     { kind: "claim", claimId }. The destination is the verified uid's `user`
//             principal (the shared trial uid can't claim). The source is the free-plan
//             principal of the attested workspace: the console attests it after checking the
//             claim token, as it attests a workspace for a submission.
//   transfer  { kind: "transfer" }, with `recipient` (a full principal) in the body. The source
//             is the verified uid's principal (free-plan only with an attested workspace); the
//             recipient is named by that verified holder. It must be a principal ingress can
//             build (principalOf), or activation would publish authority no caller can ever
//             present: a `user` never with the shared trial uid, a `freePlan` only with it.
// C0 then checks the source principal against the binding (or, unbound, the source item is the
// session, and the console proves its owner at C1). A replay must repeat the same credentials'
// principals and proof, or it is `operation-mismatch`.

import express from "express";
import { classify } from "@graffiticode/common/failures";
import { ContinuationError, PROOF_KINDS } from "../continuations.js";
import { AssignmentError, validPrincipal } from "../assignments.js";
import { ATTESTED_WORKSPACE_HEADER, FRONTEND_IDENTITY_HEADER, INSTALLATION, principalOf, verifierUnavailable } from "../respondent.js";
import { UnavailableError } from "../errors/http.js";

export const ROLES = ["console", "recovery"];

// The phases a recovery runner may cancel as abandoned (lifecycle §7 row 9).
const RECOVERY_CANCELLABLE = [{ state: "registered", ackFinalized: false }, { state: "prepared", ackFinalized: false }];

// Which roles may call each route.
const ALLOWED = {
  register: ["console"],
  prepare: ["console"],
  "ack-finalized": ["console"],
  activate: ["console", "recovery"],
  cancel: ["console", "recovery"],
  "ack-settled": ["console"],
  status: ["console", "recovery"],
  unsettled: ["console", "recovery"],
};

const STATUS = { authentication: 401, permission: 403, malformed: 400, conflict: 409, unavailable: 503 };

// CONTINUATION_AUDIENCE and CONTINUATION_CALLERS ("email=role,…"). Without both: null, and the
// routes aren't mounted. A malformed list, an unknown role, an email listed twice, or the
// caller-context audience reused: an error, and the routes aren't mounted either.
export const parseContinuationConfig = (env = process.env) => {
  const audience = env.CONTINUATION_AUDIENCE || null;
  const entries = String(env.CONTINUATION_CALLERS ?? "").split(",").map(s => s.trim()).filter(Boolean);
  if (!audience && entries.length === 0) return null;
  if (!audience || entries.length === 0) return { error: "CONTINUATION_AUDIENCE and CONTINUATION_CALLERS are both required" };
  if (audience === (env.CALLER_CONTEXT_AUDIENCE || "urn:graffiticode:api")) {
    return { error: "CONTINUATION_AUDIENCE must differ from the caller-context audience" };
  }
  const callers = new Map();
  for (const entry of entries) {
    const [email, role, ...rest] = entry.split("=").map(s => s.trim());
    if (!email || !ROLES.includes(role) || rest.length || callers.has(email)) return { error: `CONTINUATION_CALLERS entry ${JSON.stringify(entry)}` };
    callers.set(email, role);
  }
  return { audience, callers };
};

const refusal = ({ reason, message }) =>
  Object.assign(new Error(message), { reason, statusCode: STATUS[classify(reason).category] });
// Anything that isn't a refusal (Firestore unreachable, an unexpected error): temporary.
const UNAVAILABLE = { reason: "continuation-unavailable" };

const bearer = req => {
  const header = req.get("authorization") ?? "";
  return header.startsWith("Bearer ") ? header.slice("Bearer ".length) : header || null;
};

export const buildContinuationRouter = ({ store, verifyIdToken, audience, callers, validateToken, freePlanUid = null, log = console.warn }) => {
  if (!audience || !(callers instanceof Map) || callers.size === 0) throw new Error("continuation routes need an audience and callers");

  // The calling service's role, or a refusal.
  const roleOf = async req => {
    const idToken = req.get(FRONTEND_IDENTITY_HEADER);
    if (!idToken) throw refusal({ reason: "continuation-caller-invalid", message: "missing caller identity" });
    let claims;
    try {
      claims = await verifyIdToken(idToken, audience);
    } catch (err) {
      if (verifierUnavailable(err)) throw refusal({ reason: "continuation-caller-unavailable", message: "caller identity could not be verified; retry" });
      log(JSON.stringify({ event: "continuation-caller", outcome: "refused", why: "invalid" }));
      throw refusal({ reason: "continuation-caller-invalid", message: "invalid caller identity" });
    }
    if (!claims?.email || claims.email_verified !== true) throw refusal({ reason: "continuation-caller-invalid", message: "caller identity has no verified email" });
    const role = callers.get(claims.email);
    if (!role) throw refusal({ reason: "continuation-caller-not-allowed", message: "caller is not a continuation caller" });
    return role;
  };

  // The respondent's verified uid (C0 only).
  const respondentUid = async req => {
    const accessToken = bearer(req);
    if (!accessToken) throw refusal({ reason: "respondent-credential-missing", message: "the respondent's credential is required" });
    try {
      const context = await validateToken(accessToken);
      if (typeof context?.uid !== "string" || !context.uid) throw new Error("no uid");
      return context.uid;
    } catch (err) {
      if (err instanceof UnavailableError) throw refusal({ reason: "respondent-credential-unavailable", message: "the respondent's credential could not be checked; retry" });
      throw refusal({ reason: "respondent-credential-invalid", message: "the respondent's credential is invalid" });
    }
  };

  // A principal ingress could build for some caller (respondent.js principalOf): the shared
  // trial uid only as free-plan, any other uid only as a user, both in this installation.
  const constructible = p => validPrincipal(p) && p.installation === INSTALLATION &&
    (p.kind === "freePlan" ? Boolean(freePlanUid) && p.uid === freePlanUid : p.uid !== freePlanUid);

  // C0's principals, from the verified uid, the console's attestation and the proof.
  const principalsFor = (req, uid, body) => {
    const workspace = req.get(ATTESTED_WORKSPACE_HEADER) || null;
    const proof = body?.proof;
    if (!PROOF_KINDS.includes(proof?.kind)) throw refusal({ reason: "continuation-request-invalid", message: "proof must be a claim or a transfer" });
    if (proof.kind === "claim") {
      if (typeof proof.claimId !== "string" || !proof.claimId || proof.claimId.length > 512 || Object.keys(proof).length !== 2) {
        throw refusal({ reason: "continuation-request-invalid", message: "a claim proof is { kind, claimId }" });
      }
      const dest = principalOf({ uid, freePlanUid });
      if (dest?.kind !== "user") throw refusal({ reason: "claim-needs-user", message: "a claim needs a signed-in user" });
      if (!freePlanUid || !workspace) throw refusal({ reason: "claim-workspace-unattested", message: "a claim needs the console's attested workspace" });
      return { sourcePrincipal: principalOf({ uid: freePlanUid, workspace, freePlanUid }), destPrincipal: dest, proof: { kind: "claim", claimId: proof.claimId } };
    }
    if (Object.keys(proof).length !== 1) throw refusal({ reason: "continuation-request-invalid", message: "a transfer proof is { kind }" });
    const source = principalOf({ uid, workspace, freePlanUid });
    if (!validPrincipal(source)) throw refusal({ reason: "respondent-unattested", message: "a free-plan holder needs the console's attested workspace" });
    const recipient = body.recipient;
    if (!constructible(recipient)) throw refusal({ reason: "principal-invalid", message: "recipient must be a principal ingress can present" });
    return { sourcePrincipal: source, destPrincipal: recipient, proof: { kind: "transfer" } };
  };

  const steps = {
    register: async (req, body) => {
      const uid = await respondentUid(req);
      const principals = principalsFor(req, uid, body);
      return store.register({
        opId: body.opId,
        session: body.session,
        source: body.source,
        sourceVersion: body.sourceVersion,
        expectedRevision: body.expectedRevision,
        ...principals,
      });
    },
    prepare: (_req, body) => store.prepare({ opId: body.opId, namespace: body.namespace }),
    "ack-finalized": (_req, body) => store.ackFinalized({
      opId: body.opId,
      namespace: body.namespace,
      revision: body.revision,
      destination: body.destination,
      source: body.source,
    }),
    activate: (_req, body) => store.activate({ opId: body.opId, namespace: body.namespace }),
    cancel: (req, body, role) => {
      // A recovery runner cancels only what it observed, for the reason it may give.
      if (role === "recovery" && (!body.ifPhase || body.reason !== "abandoned")) {
        throw refusal({ reason: "recovery-cancel-unguarded", message: "a recovery cancel carries its observed phase and reason abandoned" });
      }
      // Only an unacknowledged phase is abandoned; the store rechecks it in its transaction.
      if (role === "recovery" && !RECOVERY_CANCELLABLE.some(p => p.state === body.ifPhase.state && p.ackFinalized === body.ifPhase.ackFinalized)) {
        throw refusal({ reason: "recovery-roll-forward-only", message: "an acknowledged or later phase rolls forward" });
      }
      return store.cancel({ opId: body.opId, namespace: body.namespace, reason: body.reason ?? null, ifPhase: body.ifPhase ?? null });
    },
    "ack-settled": (_req, body) => store.ackSettled({ opId: body.opId, namespace: body.namespace, outcome: body.outcome }),
    status: (_req, body) => store.status({ opId: body.opId }),
    unsettled: (_req, body) => store.unsettled({
      namespace: body.namespace,
      before: body.before,
      limit: body.limit ?? undefined,
      after: body.after ?? null,
    }),
  };

  const router = express.Router();
  router.use(express.json({ limit: "64kb" }));
  for (const [name, step] of Object.entries(steps)) {
    router.post(`/${name}`, async (req, res) => {
      res.set("Cache-Control", "no-store");
      try {
        const role = await roleOf(req);
        if (!ALLOWED[name].includes(role)) throw refusal({ reason: "continuation-role-not-allowed", message: `${role} may not ${name}` });
        const body = req.body && typeof req.body === "object" && !Array.isArray(req.body) ? req.body : {};
        res.status(200).json({ status: "success", data: await step(req, body, role), error: null });
      } catch (e) {
        const known = e instanceof ContinuationError || e instanceof AssignmentError;
        const reason = known ? e.code : e?.reason ?? UNAVAILABLE.reason;
        const { category } = classify(reason);
        const statusCode = e?.statusCode ?? (known ? STATUS[category] : 503);
        if (!known && !e?.reason) log(`ERROR continuation ${name}: ${e?.message}`);
        res.status(statusCode).json({
          status: "error",
          error: { code: statusCode, reason, category, temporary: Boolean(e?.temporary) || category === "unavailable", message: known || e?.reason ? e.message : "continuation unavailable; retry" },
          data: null,
        });
      }
    });
  }
  return router;
};
