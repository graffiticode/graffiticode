// A service's client for calling Policy: the gateway (api) allocating
// invocations and managing publications, and Broker asking
// authorize-execution (W2). Each call carries the caller's two Google ID
// tokens, for the Cloud Run invoker check and for Policy's caller identity,
// and the end user's token when there is one.

// Policy refused the request (HTTP 403), with its reason. api re-exports this
// same class as InvocationRefused, so one `instanceof` covers both names.
export class PolicyRefused extends Error {
  declare reason: string;
  // What the refusal is about, when Policy says (B6: the occurrence a repair
  // can't claim, and the repair holding it).
  declare detail: Record<string, unknown> | null;
  constructor(reason: string, detail: Record<string, unknown> | null = null) {
    super(`policy refused: ${reason}`);
    this.reason = reason;
    this.detail = detail;
  }
}

// One call to Policy. A 403 is Policy's refusal, thrown with its reason;
// any other response is returned for the caller to judge. `signal` aborts the
// request (Broker bounds each authorization by it).
export const buildPolicyRequest = ({ policyUrl, idToken, fetch: doFetch = fetch }) =>
  async (method: string, path: string, { body, authToken = null, signal }: { body?: object, authToken?: string | null, signal?: AbortSignal } = {}) => {
    const [invoker, caller] = await Promise.all([idToken(policyUrl), idToken("urn:graffiticode:policy")]);
    const res = await doFetch(`${policyUrl}${path}`, {
      method,
      headers: {
        "Content-Type": "application/json",
        ...(authToken ? { Authorization: `Bearer ${authToken}` } : {}),
        "X-Serverless-Authorization": `Bearer ${invoker}`,
        "X-Caller-Identity": caller
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
      ...(signal ? { signal } : {})
    });
    const json: any = await res.json().catch(() => null);
    // With its detail, when Policy names one (B6's occurrence and holder,
    // M1/W6's attempt status): dropped here before, so no caller saw it.
    const detail = json?.error?.detail;
    if (res.status === 403) throw new PolicyRefused(json?.error?.reason ?? "denied", detail && typeof detail === "object" && !Array.isArray(detail) ? detail : null);
    return { status: res.status, ok: res.ok, body: json };
  };
