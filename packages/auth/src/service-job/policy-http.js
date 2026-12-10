// The PolicyReader over HTTP (./policy-reader.js), against Policy's two
// read-only save-execution reads (graffiticode#603):
//
//   POST {POLICY_URL}/v1/save-heads/:identity/validate-execution
//   POST {POLICY_URL}/v1/save-heads/:identity/unsettled
//     body { connectionId, taskId, inputDigest, ref, principal: { installation, uid } }
//
// Auth calls as itself, Policy caller role "auth": the two Google ID tokens
// every Policy caller sends (X-Serverless-Authorization for Cloud Run's
// invoker check, audience POLICY_URL; X-Caller-Identity, audience
// urn:graffiticode:policy), and no user token: the principal is the
// service-job grant's, named in the body.
//
// What counts as an answer, and nothing else does:
//   validate-execution  200 { data: { valid: true, protocol, commandId | invocationId, admittedAt } }
//                         naming this ref                         -> { valid: true, admittedAt }
//                       403 reason execution-mismatch             -> { valid: false }
//   unsettled           200 { data: { state: "unsettled" | "settled", protocol, commandId | invocationId, admittedAt } }
//                         naming this ref                         -> { state, admittedAt }
//                       404 reason execution-mismatch             -> { state: "mismatch" }
// Every other status (another 403 or 404, 5xx), a malformed body, an answer
// about another execution, a timeout or a network error throws
// PolicyUnavailableError, which auth refuses as policy-unavailable.
// `admittedAt` (#603, 8367ce29) is on every successful answer: epoch ms, or
// an explicit null when Policy can't establish it. Null is passed through,
// and policy-reader.js refuses it as "can't establish"; anything else that
// isn't a positive integer (missing, a string, zero, negative, fractional) is
// a malformed answer, refused as policy-unavailable. Never defaulted.

import { PolicyUnavailableError } from "./policy-reader.js";

export const POLICY_CALLER_AUDIENCE = "urn:graffiticode:policy";
const METADATA_IDENTITY = "http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/identity";
export const POLICY_READ_TIMEOUT_MS = 5000;

// The service's own Google ID token for an audience, from the metadata
// server, cached until a minute before it expires.
export const buildMetadataIdToken = ({ fetch: doFetch = fetch, timeoutMs = 2000 } = {}) => {
  const cache = new Map();
  return async audience => {
    const hit = cache.get(audience);
    if (hit && hit.exp - 60 > Date.now() / 1000) return hit.token;
    const res = await doFetch(`${METADATA_IDENTITY}?audience=${encodeURIComponent(audience)}&format=full`, {
      headers: { "Metadata-Flavor": "Google" }, signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) throw new Error(`metadata identity token failed (${res.status})`);
    const token = await res.text();
    const payload = JSON.parse(Buffer.from(token.split(".")[1] ?? "", "base64url").toString("utf8"));
    cache.set(audience, { token, exp: Number(payload.exp) || 0 });
    return token;
  };
};

const isObject = v => !!v && typeof v === "object" && !Array.isArray(v);
const admission = data => (data.admittedAt === null ? null : Number.isSafeInteger(data.admittedAt) && data.admittedAt > 0 ? data.admittedAt : undefined);
const namesRef = (data, ref) => data.protocol === ref.protocol &&
  (ref.protocol === "command" ? data.commandId === ref.commandId : data.invocationId === ref.invocationId);

/**
 * @param {{ policyUrl: string, idToken: (audience: string) => Promise<string>, fetch?: typeof fetch, timeoutMs?: number }} options
 * @returns {import("./policy-reader.js").PolicyReader}
 */
export const createHttpPolicyReader = ({ policyUrl, idToken, fetch: doFetch = fetch, timeoutMs = POLICY_READ_TIMEOUT_MS }) => {
  if (typeof policyUrl !== "string" || !/^https?:\/\//.test(policyUrl)) throw new Error("POLICY_URL must be a URL");
  const base = policyUrl.replace(/\/+$/, "");
  const post = async (read, { installation, uid, authorization, ref }) => {
    let res;
    /** @type {any} */
    let json = null;
    try {
      const [invoker, caller] = await Promise.all([idToken(base), idToken(POLICY_CALLER_AUDIENCE)]);
      res = await doFetch(`${base}/v1/save-heads/${encodeURIComponent(authorization.identity)}/${read}`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Serverless-Authorization": `Bearer ${invoker}`, "X-Caller-Identity": caller },
        body: JSON.stringify({
          connectionId: authorization.connectionId,
          taskId: authorization.taskId,
          inputDigest: authorization.inputDigest,
          ref,
          principal: { installation, uid },
        }),
        signal: AbortSignal.timeout(timeoutMs),
      });
      json = await res.json().catch(() => null);
    } catch (err) {
      throw new PolicyUnavailableError(`policy-unreachable: ${err?.name ?? "error"}`);
    }
    return { status: res.status, data: isObject(json) && isObject(json.data) ? json.data : null, reason: isObject(json?.error) ? json.error.reason : undefined };
  };
  return {
    validateExecution: async args => {
      const { status, data, reason } = await post("validate-execution", args);
      if (status === 200 && data && data.valid === true && namesRef(data, args.ref) && admission(data) !== undefined) {
        return { valid: true, admittedAt: admission(data) };
      }
      if (status === 403 && reason === "execution-mismatch") return { valid: false };
      throw new PolicyUnavailableError(`policy-answer: ${status}`);
    },
    isUnsettled: async args => {
      const { status, data, reason } = await post("unsettled", args);
      if (status === 200 && data && (data.state === "unsettled" || data.state === "settled") && namesRef(data, args.ref) && admission(data) !== undefined) {
        return { state: data.state, admittedAt: admission(data) };
      }
      if (status === 404 && reason === "execution-mismatch") return { state: "mismatch" };
      throw new PolicyUnavailableError(`policy-answer: ${status}`);
    },
  };
};
