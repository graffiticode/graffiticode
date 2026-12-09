// I3 (docs/installation-boundary-plan.md, I-2 and I-8): the installation a
// request acts for, from a verified service identity, attested to Policy.
//
// A frontend server calls the api with its user's token, as before, and with
// `X-Caller-Identity`: a Google ID token for its own service account, with
// audience `urn:graffiticode:api`. It is verified against the registry's `api`
// callers (common's createCallerIdentity); the verified email names the
// installation. This verifier is the api's inbound one and has its own
// audience: the api's outbound identity on compiles to L0176
// (caller-identity.js, `urn:graffiticode:0176`) is never accepted here.
//
//   supplied and valid    the caller's installation
//   supplied, not valid   refused, on every route, public reads included
//                         (401; wrong audience, unregistered or unverified
//                         email, expired, malformed); never read as anonymous
//                         or as Graffiticode
//   absent                Graffiticode, while INSTALLATION_IDENTITY_LENIENT=1
//                         (refused at startup with any other installation
//                         registered). Strict, a protected path is refused:
//                         every Policy call made for the request answers
//                         `caller-rejected` before it is sent, so whatever
//                         allocates, admits, repairs, materializes or reads
//                         evidence through Policy is refused, and a public
//                         read that asks Policy nothing is still served.
//
// Policy is told the installation by `X-Graffiticode-Installation` on the
// gateway's calls made for the request; Graffiticode's calls carry no header,
// exactly as before (absent means Graffiticode, I-3), unless the request's
// identity verified. D-3 (docs/service-scope-contract.md): a verified
// request's calls also name the caller, `X-Graffiticode-Caller` (its service
// account), with the installation, Graffiticode's too, so Policy can look
// the caller up in its own registry before it accepts a service scope. The api's own internal
// work outside a request (sweep, recovery) attests nothing, and Policy acts on
// each record's installation.
//
// A user token's `act` claim (act-as, from auth's /oauth/verify) names the
// installation it was issued for (I5); without one it is Graffiticode's. A
// request whose `act` installation isn't its own is refused.
import { AsyncLocalStorage } from "node:async_hooks";
import { createCallerIdentity } from "@graffiticode/common/caller";
import { UnavailableError as CommonUnavailableError } from "@graffiticode/common/errors";
import { GRAFFITICODE, identityLeniency, parseInstallationRegistry, registryCallers } from "@graffiticode/common/installations";
import { UnauthenticatedError, UnavailableError } from "./errors/http.js";
import { randomUUID } from "node:crypto";
import { currentRequestId } from "@graffiticode/common/request-context";

export const API_AUDIENCE = "urn:graffiticode:api";
export const CALLER_IDENTITY_HEADER = "X-Caller-Identity";
export const INSTALLATION_HEADER = "X-Graffiticode-Installation";
export const CALLER_HEADER = "X-Graffiticode-Caller";
// D-3 activation evidence (docs/service-scope-activation.md): each call the
// gateway makes to Policy carries its own fresh id, which Policy records
// (gateway request id) beside its own. Correlation only: no part of
// authorization or command binding reads it.
export const GATEWAY_REQUEST_ID_HEADER = "X-Graffiticode-Request-Id";
export const INSTALLATION_REGISTRY_ENV = "INSTALLATION_REGISTRY";

// What the api runs under without a registry: Graffiticode alone, with no
// registered callers, so a supplied identity is always refused and an absent
// one is Graffiticode's (as Policy without one, policy/installations.ts).
// Only where no service runs (tests, local runs): a Cloud Run service must
// name its registry (loadApiRegistry), and with one, strict is the default.
const graffiticodeOnly = () => ({ revision: 0, unconfigured: true, installations: { [GRAFFITICODE]: { id: GRAFFITICODE, callers: { api: {}, policy: {}, actAs: {} } } } });

// The pinned registry (deploy.json secrets.INSTALLATION_REGISTRY), parsed by
// common's parser. Throws, and the api refuses to start, when it's invalid, or
// missing on Cloud Run.
export const loadApiRegistry = (env = process.env) => {
  const text = env[INSTALLATION_REGISTRY_ENV];
  if (typeof text !== "string" || text.trim() === "") {
    if (env.K_SERVICE) throw new Error(`${INSTALLATION_REGISTRY_ENV} is required`);
    return graffiticodeOnly();
  }
  return parseInstallationRegistry(text);
};

// One request's installation context. `identity` is "verified" or "absent".
const context = new AsyncLocalStorage();
export const currentInstallation = () => context.getStore() ?? null;

// A request strict identity refuses: no service identity, and not lenient.
// Nothing made for it may reach Policy or act as the gateway.
export const identityRefused = (found = currentInstallation()) => !!found && found.identity === "absent" && !found.lenient;

// The installation a user token's `act` claim names: absent, Graffiticode's.
const actInstallation = act => (act && typeof act === "object" && act.installation !== undefined ? act.installation : GRAFFITICODE);

// Startup: the registry, its leniency (common's identityLeniency throws on
// leniency with a second installation), and the verifier. Throws to refuse
// to start.
export const buildInstallationIdentity = ({ registry, env = process.env, verifyIdToken, log = line => console.warn(line) }) => {
  const lenient = registry.unconfigured === true ? true : identityLeniency(registry, env);
  if (typeof verifyIdToken !== "function") throw new Error("buildInstallationIdentity needs verifyIdToken");
  const identify = createCallerIdentity({
    verifyIdToken,
    audience: API_AUDIENCE,
    callers: registryCallers(registry, "api"),
    // Frontends call the api's public URL: there is no invoker token to match.
    requireServerlessMatch: false,
    log,
  });
  // Verifies the service identity, if any, and runs the rest of the request
  // in its context. Mounted after routes that verify their own (the sweep),
  // through routes/utils.js buildHttpHandler, which answers a thrown HttpError.
  const middleware = async (req, _res, next) => {
    let found;
    if (!req.get(CALLER_IDENTITY_HEADER)) {
      found = { installation: GRAFFITICODE, identity: "absent", lenient };
    } else {
      let caller;
      try {
        caller = await identify(req);
      } catch (err) {
        // The verifier couldn't be reached: the identity may be fine.
        if (err instanceof CommonUnavailableError) throw new UnavailableError("caller identity could not be verified; retry");
        // Unregistered, unverified or invalid: always refused here.
        throw new UnauthenticatedError("invalid caller identity");
      }
      found = { installation: caller.installation, identity: "verified", lenient, email: caller.email };
    }
    req.installation = found;
    return context.run(found, next);
  };
  // After the user token is verified (routes/auth.js): its act-as claim must
  // be this request's installation's.
  const actCheck = async (req, _res, next) => {
    const act = req.auth?.context?.act;
    const own = req.installation?.installation ?? GRAFFITICODE;
    if (act !== undefined && act !== null && actInstallation(act) !== own) {
      log(JSON.stringify({ event: "installation-identity", outcome: "refused", why: "act-installation-mismatch" }));
      throw new UnauthenticatedError("the token was issued for another installation");
    }
    return next();
  };
  return { lenient, revision: registry.revision, middleware, actCheck };
};

// A fetch for the gateway's Policy client: within a request, it attests the
// request's installation (another installation's, or any verified one, with
// its caller), and, strict with no
// identity, refuses before anything is sent, as Policy refuses an unknown
// caller (PolicyRefused `caller-rejected`, category authentication). Outside
// a request (the sweep, recovery) it attests nothing.
//
// Every call it sends, inside a request or not, carries a fresh
// server-generated id in X-Graffiticode-Request-Id: never one a caller sent
// (any value already in the headers, in any letter case, is replaced). One
// line, `trace`, links it to the API request that made the call (its
// X-Request-Id, null outside a request), with the method and the route,
// identifiers masked: correlation ids and safe metadata, nothing else.
export const attestingFetch = (doFetch, { log = line => console.warn(line), trace = line => console.log(line), newId = randomUUID } = {}) => async (url, init = {}) => {
  const send = (attested = {}) => {
    const policyRequestId = newId();
    const headers = Object.fromEntries(Object.entries(init.headers ?? {}).filter(([name]) => name.toLowerCase() !== GATEWAY_REQUEST_ID_HEADER.toLowerCase()));
    trace(JSON.stringify({ event: "policy-call", policyRequestId, requestId: currentRequestId() ?? null, method: String(init.method ?? "GET").toUpperCase(), route: safeRoute(url) }));
    return doFetch(url, { ...init, headers: { ...headers, ...attested, [GATEWAY_REQUEST_ID_HEADER]: policyRequestId } });
  };
  const found = currentInstallation();
  if (!found) return send();
  if (identityRefused(found)) {
    log(JSON.stringify({ event: "installation-identity", outcome: "refused", why: "identity-missing" }));
    return new Response(JSON.stringify({ status: "error", error: { code: 403, reason: "caller-rejected", message: "a service identity is required" }, data: null }), { status: 403, headers: { "Content-Type": "application/json" } });
  }
  if (found.identity === "verified" && typeof found.email === "string") {
    return send({ [INSTALLATION_HEADER]: found.installation, [CALLER_HEADER]: found.email });
  }
  if (found.installation === GRAFFITICODE) return send();
  return send({ [INSTALLATION_HEADER]: found.installation });
};

// A Policy URL's path for a log line: no query, and every segment that isn't
// a plain lowercase word (a command id, an encoded key, a stage) masked.
export const safeRoute = url => {
  let path;
  try {
    path = new URL(String(url)).pathname;
  } catch {
    return null;
  }
  return path.split("/").map(seg => (seg === "" || /^[a-z][a-z-]*$/.test(seg) || /^v[0-9]+$/.test(seg) ? seg : ":id")).join("/");
};
