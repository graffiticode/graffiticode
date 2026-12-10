// Internal routes called by Graffiticode services, not by users.
//
// POST /internal/act-as {purpose, uid, subject, grant}
//
// Issues a short-lived token for `uid` to a worker that runs that user's work
// without them present: the console's generation worker, and the effects that
// follow a generation (capability plan, app tier Phase 3.5). Two independent
// checks, both required:
//   1. Caller identity: X-Caller-Identity is a Google-signed ID token for the
//      caller's Cloud Run service account, audience ACT_AS_AUDIENCE, and that
//      account is one of the registry's actAs callers (ACT_AS_CALLERS without
//      a registry), which names its installation. The shared X-Internal-API-Key is NOT
//      accepted here: other services hold it, so it can't name one caller.
//      auth is a public service, so this verified token is the only identity
//      gate (there is no Cloud Run IAM in front of it).
//   2. A job-bound grant (@graffiticode/common/act-as), signed when the work
//      was reserved, for exactly this purpose, uid and subject, and not
//      expired (I5, common's verifyPresentedActAsGrant): an act-as.v2 grant
//      under the caller's installation's own secret, naming that installation;
//      an act-as.v1 grant only from a Graffiticode caller, under Graffiticode's
//      secret.
// The token is the auth service's own 5-minute access token (what
// /oauth/verify accepts), carrying an `act` claim that marks it as delegated
// and names the installation it was issued for (`act.installation`), which
// the api checks against the request's attested installation (I3).
// Every request is audited, accepted or refused.
//
// The service-job purposes (docs/m1-w6-service-worker-design.md §4) are
// exchanged here too, but only by a caller whose registry role is
// "service-job", and only for an svc-grant.v1 grant auth itself issued
// (../service-job/service.js); never under a shared secret. Each role may
// exchange only its own purposes (common's ACT_AS_ROLE_PURPOSES): the console
// generation and effect, the service-job worker its two.
//
// POST /internal/service-job-grants[/renew|/reauthorize|/revoke]: the
// service-job grants themselves (../service-job/service.js).

import { Router } from "express";
import { buildHttpHandler, sendSuccessResponse } from "@graffiticode/common/http";
import { InvalidArgumentError, UnauthorizedError, UnavailableError } from "@graffiticode/common/errors";
import { ACT_AS_PURPOSES, isServiceJobPurpose, roleMayExchange } from "@graffiticode/common/act-as";
import { Refusal, toHttpError } from "../service-job/service.js";
import { MAX_SVC_GRANT_LENGTH } from "../service-job/grant.js";
import { PresentedGrantError, verifyPresentedActAsGrant } from "@graffiticode/common/installation-auth";

// Field bounds. A shared-secret grant (act-as.v1/v2) is held to 512, as
// before; an svc-grant.v1 to the longest its bounded fields can make
// (MAX_SVC_GRANT_LENGTH, about 1 KiB).
const MAX_FIELD = 512;
const isField = (v, max = MAX_FIELD) => typeof v === "string" && v.length > 0 && v.length <= max;

const buildActAs = ({ actAs, serviceJob, authService }) => async (req, res) => {
  if (!actAs) throw new UnavailableError("act-as is not configured");
  const { identifyCaller, credentials, audit, pseudonymize, now } = actAs;
  const body = req.body ?? {};
  const record = {
    event: "act-as",
    purpose: ACT_AS_PURPOSES.includes(body.purpose) || isServiceJobPurpose(body.purpose) ? body.purpose : null,
    uid: isField(body.uid) ? pseudonymize(body.uid) : null,
  };

  let caller;
  try {
    caller = await identifyCaller(req);
  } catch (err) {
    audit({ ...record, outcome: "denied", reason: "caller-rejected" });
    throw err;
  }
  record.caller = caller.email;
  record.installation = caller.installation;

  const { purpose, uid, subject, grant } = body;
  const serviceJobPurpose = isServiceJobPurpose(purpose);
  if ((!ACT_AS_PURPOSES.includes(purpose) && !serviceJobPurpose) || !isField(uid) || !isField(subject) ||
      !isField(grant, serviceJobPurpose ? MAX_SVC_GRANT_LENGTH : MAX_FIELD)) {
    audit({ ...record, outcome: "denied", reason: "bad-request" });
    throw new InvalidArgumentError("act-as needs purpose, uid, subject and grant");
  }
  if (!roleMayExchange(caller.role, purpose)) {
    audit({ ...record, outcome: "denied", reason: "purpose-not-permitted" });
    throw new UnauthorizedError("act-as refused: purpose-not-permitted");
  }

  if (serviceJobPurpose) {
    if (!serviceJob) {
      audit({ ...record, outcome: "denied", reason: "service-job-unconfigured" });
      throw new UnavailableError("service-job grants are not configured");
    }
    const sub = { ...record };
    try {
      const out = await serviceJob.exchange({ caller, purpose, uid, subject, token: grant, record: sub });
      audit({ ...record, outcome: "allowed", grantVersion: "svc-grant.v1" });
      sendSuccessResponse(res, out);
      return;
    } catch (err) {
      if (!(err instanceof Refusal)) throw err;
      audit({ ...record, outcome: "denied", reason: err.reason });
      throw toHttpError(err);
    }
  }

  let presented;
  try {
    presented = verifyPresentedActAsGrant({ credentials, caller, token: grant, expect: { purpose, uid, subject }, now: now() });
  } catch (err) {
    if (!(err instanceof PresentedGrantError)) throw err;
    audit({ ...record, outcome: "denied", reason: `grant-${err.reason}` });
    throw new UnauthorizedError(`act-as grant refused: ${err.reason}`);
  }

  const accessToken = await authService.createAccessToken({
    uid,
    additionalClaims: { act: { sub: caller.email, purpose, subject, installation: presented.installation } },
  });
  audit({ ...record, outcome: "allowed", grantVersion: presented.version });
  sendSuccessResponse(res, { accessToken, expiresIn: 300 });
};

// The service-job grant routes answer 503 until configured
// (SERVICE_JOB_GRANT_KEY and the installation registry, ../service-job/config.js).
const serviceJobRoute = (serviceJob, op) => buildHttpHandler(async (req, res) => {
  if (!serviceJob) throw new UnavailableError("service-job grants are not configured");
  sendSuccessResponse(res, await serviceJob[op](req));
});

export const buildInternalRouter = ({ actAs = null, serviceJob = null, authService }) => {
  const router = Router();
  router.post("/act-as", buildHttpHandler(buildActAs({ actAs, serviceJob, authService })));
  router.post("/service-job-grants", serviceJobRoute(serviceJob, "issue"));
  router.post("/service-job-grants/renew", serviceJobRoute(serviceJob, "renew"));
  router.post("/service-job-grants/reauthorize", serviceJobRoute(serviceJob, "reauthorize"));
  router.post("/service-job-grants/revoke", serviceJobRoute(serviceJob, "revoke"));
  return router;
};
