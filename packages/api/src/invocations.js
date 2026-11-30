// The gateway is the authenticated entry point for compiles, so it allocates
// the logical invocation (policy's POST /v1/invocations) before dispatching a
// compile through a selected connection. Every stage of the task chain runs
// under that one invocation; policy scopes each stage's operations by stage.
//
// Retries and redispatches send the same idempotency key and get the same
// invocation, so their writes return recorded outcomes instead of running
// again. Without a key, every request is a new invocation.

import { createHash } from "node:crypto";
import { buildPolicyRequest, PolicyRefused } from "@graffiticode/policy/client";
import { budgetedFetch, budgetedPolicyRequest } from "./deadline.js";

// The client and its refusal live in @graffiticode/policy (shared with
// Broker); re-exported here so api's imports and `instanceof` checks are
// unchanged. InvocationRefused is the same class object as PolicyRefused.
// The ./client subpath keeps api from loading the rest of Policy.
export { buildPolicyRequest, PolicyRefused as InvocationRefused };

const canonical = value => {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value).sort().map(k => `${JSON.stringify(k)}:${canonical(value[k])}`).join(",")}}`;
  }
  return JSON.stringify(value ?? null);
};

export const inputDigest = options => createHash("sha256").update(canonical(options ?? {})).digest("hex");

// Google ID tokens for this service's own account, from the Cloud Run
// metadata server, cached until shortly before they expire.
const METADATA_IDENTITY =
  "http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/identity";

// A token request, body included, never takes longer than METADATA_DEADLINE_MS,
// nor longer than what the operation waiting for it has left (deadline.js).
export const METADATA_DEADLINE_MS = 10_000;

export const buildMetadataIdToken = ({ fetch: plainFetch = fetch } = {}) => {
  const doFetch = budgetedFetch(plainFetch, { capMs: METADATA_DEADLINE_MS });
  const cache = new Map();
  return async audience => {
    const hit = cache.get(audience);
    if (hit && hit.exp - 60 > Date.now() / 1000) return hit.token;
    const res = await doFetch(`${METADATA_IDENTITY}?audience=${encodeURIComponent(audience)}&format=full`, {
      headers: { "Metadata-Flavor": "Google" }
    });
    if (!res.ok) throw new Error(`metadata identity token failed (${res.status})`);
    const token = await res.text();
    const payload = JSON.parse(Buffer.from(token.split(".")[1] ?? "", "base64url").toString("utf8"));
    cache.set(audience, { token, exp: Number(payload.exp) || 0 });
    return token;
  };
};

export const buildAllocateInvocation = ({ policyUrl, idToken, fetch: doFetch = fetch }) => {
  // Each call, its identity tokens and body included, is held to the Policy
  // call deadline and the request's budget (deadline.js, PR 2e); one the
  // deadline ends throws as an unreachable Policy does.
  const request = budgetedPolicyRequest(buildPolicyRequest, { policyUrl, idToken, fetch: doFetch });
  return async ({ authToken, connectionId, taskId, options, idempotencyKey = null, admission = false }) => {
    const { ok, status, body } = await request("POST", "/v1/invocations", {
      authToken,
      body: {
        connectionId,
        taskId,
        inputDigest: inputDigest(options),
        ...(idempotencyKey ? { idempotencyKey } : {}),
        // Chain admission (W4): mark a new invocation; a retry keeps its own.
        ...(admission ? { admission: true } : {})
      }
    });
    const data = body?.data;
    if (!ok || typeof data?.invocationToken !== "string" || typeof data.invocationId !== "string" ||
        !Number.isInteger(data.seq) || typeof data.ownerUid !== "string") {
      throw new Error(`policy invocation failed (${status})`);
    }
    const { invocationToken, invocationId, seq, ownerUid } = data;
    // The invocation's marker (an older Policy sends none: contract 1), and
    // Policy's minimum contract version (from the cutover, 2).
    return { invocationToken, invocationId, seq, ownerUid, contract: data.contract === 2 ? 2 : 1, minContractVersion: data.minContractVersion === 2 ? 2 : 1 };
  };
};
