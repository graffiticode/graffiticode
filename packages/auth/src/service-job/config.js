// Configuration for the service-job grants (./service.js). Null, and the
// routes and the service-job exchange answer 503, unless all of it is present:
//
//   SERVICE_JOB_GRANT_KEY   auth-only HMAC key for svc-grant.v1 (>= 32 chars),
//                           mounted on auth and nothing else; never equal to an
//                           act-as secret
//   INSTALLATION_REGISTRY   the registry (installation-config.js): issuers are
//                           exactly its `serviceJobGrants` callers, an explicit
//                           allowlist per installation (Graffiticode: mcp-run@
//                           only); being an `api` caller confers nothing.
//                           Workers are its `actAs` callers, of which only role
//                           "service-job" renews or exchanges a service-job grant
//   AUDIT_PSEUDONYM_SECRET  as for act-as
//
//   POLICY_URL              optional: Policy's run.app URL, for the two
//                           read-only save-execution reads (./policy-http.js,
//                           graffiticode#603), asked as caller role "auth".
//                           Without it, the unconfigured reader refuses every
//                           renewal and every reference binding. Policy also
//                           has to list auth-run@ as an `auth` caller and grant
//                           it run.invoker; both are separately gated.

import { createCallerIdentity, buildGoogleIdTokenVerifier } from "@graffiticode/common/caller";
import { registryCallers } from "@graffiticode/common/installations";
import { auditSink, createPseudonymizer } from "../act-as-config.js";
import { createFirestoreInstallationRevocations, createFirestoreIssuanceStore } from "../storage/service-job-grants.js";
import { createRevocationChecks } from "./revocation.js";
import { checkServiceJobGrantKey } from "./grant.js";
import { buildMetadataIdToken, createHttpPolicyReader } from "./policy-http.js";
import { unconfiguredPolicyReader } from "./policy-reader.js";
import { createServiceJobGrants } from "./service.js";

/**
 * @param {Record<string, string | undefined>} env
 * @param {{ OAuth2Client?: any, verifyIdToken?: any, installations?: { registry: any, credentials: any } | null,
 *   authService: { verifyToken: (args: { token: string }) => Promise<any>, createAccessToken: (args: any) => Promise<string> },
 *   firebaseAuth?: any, apiKeyStorer?: any, refreshTokenStorer?: any, revocation?: any,
 *   store?: any, policy?: any, audit?: (record: object) => void, now?: () => number }} deps
 */
export const buildServiceJobConfig = (env, {
  OAuth2Client = undefined, verifyIdToken = undefined, installations = null, authService,
  firebaseAuth = undefined, apiKeyStorer = undefined, refreshTokenStorer = undefined, revocation = undefined,
  store = undefined, policy = undefined, audit = auditSink, now = () => Date.now(),
}) => {
  const { SERVICE_JOB_GRANT_KEY: key, AUDIT_PSEUDONYM_SECRET } = env;
  if (!key || !installations || !AUDIT_PSEUDONYM_SECRET) {
    console.warn("service-job grants: not configured (SERVICE_JOB_GRANT_KEY, INSTALLATION_REGISTRY, AUDIT_PSEUDONYM_SECRET); /internal/service-job-grants answers 503");
    return null;
  }
  checkServiceJobGrantKey(key);
  const actAsSecrets = Object.values(installations.credentials ?? {}).map(c => c?.actAsSecret);
  if (key === env.ACT_AS_GRANT_SECRET || actAsSecrets.includes(key)) {
    throw new Error("SERVICE_JOB_GRANT_KEY must not be an act-as grant secret");
  }
  const identify = callers => createCallerIdentity({
    verifyIdToken: verifyIdToken ?? buildGoogleIdTokenVerifier({ OAuth2Client }),
    audience: env.ACT_AS_AUDIENCE || "urn:graffiticode:auth",
    callers,
    requireServerlessMatch: false,
  });
  return createServiceJobGrants({
    key,
    store: store ?? createFirestoreIssuanceStore(),
    policy: policy ?? (env.POLICY_URL ? createHttpPolicyReader({ policyUrl: env.POLICY_URL, idToken: buildMetadataIdToken() }) : unconfiguredPolicyReader),
    revocation: revocation ?? createRevocationChecks({
      firebaseAuth, apiKeyStorer, refreshTokenStorer, installationRevocations: createFirestoreInstallationRevocations(),
    }),
    identifyIssuer: identify(registryCallers(installations.registry, "serviceJobGrants")),
    identifyWorker: identify(registryCallers(installations.registry, "actAs")),
    verifyCredential: token => authService.verifyToken({ token }),
    createAccessToken: args => authService.createAccessToken(args),
    audit,
    pseudonymize: createPseudonymizer({ secret: AUDIT_PSEUDONYM_SECRET }),
    now,
  });
};
