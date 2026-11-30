// Chain admission at the gateway (capability plan W4, section F; spec
// ADMIT-01, ADMIT-02, API-01, RUN-01). For a compile through a connection on
// a marked invocation, before any stage executes:
//
//   1. ask policy for the invocation's plan (a retry pins what it pinned),
//   2. preflight every stage at its compiler: the revision serving now, or the
//      one the plan pins (its tag URL); never a user's language override,
//   3. check each manifest's source digest against the stored task,
//   4. one admission decision for the whole chain,
//
// then execute through the pinned revisions with the admission token. A
// stage the gateway can't preflight, a refusal, or Policy unavailable blocks
// the chain with zero effects.

import { buildPolicyRequest, PolicyRefused } from "@graffiticode/policy/client";
import { readRefusal } from "./lang/bounded-body.js";
import { budgetedPolicyRequest, callBudget, runBounded, withinBudget } from "./deadline.js";

export const normalizeLang = lang => String(lang ?? "").replace(/^L/i, "").padStart(4, "0");
const languageAudience = lang => `urn:graffiticode:${normalizeLang(lang)}`;

export class PreflightUnavailable extends Error {}

// The compiler answered the preflight with a refusal (a 4xx): a definite
// answer, not an outage, so nothing is sent again (error handling proposal,
// PR 1c). `reason` is the compiler's, or `preflight-refused` when it named
// none; `category` was decided where the answer was read (bounded-body.js:
// the reason's, or with none the status's) and callers keep it as is, never
// reclassifying `reason`.
export class PreflightRefused extends Error {
  constructor(message, { reason, category, status }) {
    super(message);
    this.name = "PreflightRefused";
    this.reason = reason;
    this.category = category;
    this.status = status;
  }
}

// The reason a refusal that names none is given.
const PREFLIGHT_REFUSED_REASON = "preflight-refused";

// A preflight runs nothing, so it needs no more than a read's deadline; it
// covers the answer's body as well, and within a request it is cut to what the
// request has left (deadline.js, PR 2e). A preflight the deadline ends, before
// or after it was sent, is unreachable, as before: nothing runs.
export const PREFLIGHT_DEADLINE_MS = 30000;

// `CHAIN_ADMISSION`: off (the default), canary (only the connections named by
// CHAIN_ADMISSION_CONNECTIONS) or all. It decides whether a NEW invocation is
// allocated for admission; an invocation already marked always takes the
// admission path (policy invocations.js), whatever it says now.
export const parseChainAdmission = (env = process.env) => {
  const mode = env.CHAIN_ADMISSION || "off";
  if (!["off", "canary", "all"].includes(mode)) throw new Error(`CHAIN_ADMISSION must be off, canary or all, not ${mode}`);
  const connections = new Set((env.CHAIN_ADMISSION_CONNECTIONS ?? "").split(",").map(s => s.trim()).filter(Boolean));
  return { mode, wants: connectionId => mode === "all" || (mode === "canary" && connections.has(connectionId)) };
};

// `baseUrlFor(lang)`: the language's normal URL (env or config, never a
// user's override). `idToken(audience)`: this service's Google ID token.
export const buildChainAdmission = ({ policyUrl, idToken, baseUrlFor, fetch: doFetch = fetch, preflightDeadlineMs = PREFLIGHT_DEADLINE_MS }) => {
  // Each Policy call, its identity tokens and body included, is held to the
  // Policy call deadline and the request's budget; one the deadline ends
  // throws as an unreachable Policy does (deadline.js).
  const request = budgetedPolicyRequest(buildPolicyRequest, { policyUrl, idToken, fetch: doFetch });
  const policyData = async (path, authToken, body) => {
    const { ok, status, body: json } = await request("POST", path, { authToken, body });
    // Admission refuses with 409 (plan-mismatch, revision-retiring) and 503
    // (maintenance) as well as 403: any answer naming a reason is a refusal.
    if (!ok && typeof json?.error?.reason === "string") throw new PolicyRefused(json.error.reason);
    if (!ok || !json?.data) throw new Error(`policy ${path} failed (${status})`);
    return json.data;
  };
  // One stage's manifest, from its compiler, as the gateway (below).
  const preflightWithin = async ({ baseUrl, lang, stage, code }) => {
    // No identity token, no preflight: the compiler couldn't be asked.
    let identity;
    try {
      identity = await withinBudget(Promise.resolve().then(() => idToken(languageAudience(lang))));
    } catch (e) {
      throw new PreflightUnavailable(`preflight of ${stage} unreachable: no identity token (${e?.name ?? "error"})`);
    }
    let budget;
    try {
      budget = callBudget();
    } catch {
      throw new PreflightUnavailable(`preflight of ${stage} not sent: the request's deadline has passed`);
    }
    const { ms, signal, clear } = budget;
    try {
      let res;
      try {
        res = await doFetch(`${baseUrl}/preflight`, {
          method: "POST",
          headers: { "Content-Type": "application/json", "X-Caller-Identity": identity },
          body: JSON.stringify({ stage, lang: normalizeLang(lang), code }),
          signal,
        });
      } catch (e) {
        throw new PreflightUnavailable(`preflight of ${stage} unreachable: ${signal.aborted ? `no answer in ${ms} ms` : e?.message}`);
      }
      if (res.status >= 400 && res.status < 500) {
        let refusal;
        try {
          refusal = await readRefusal(res);
        } catch {
          // The refusal's body never arrived (the deadline): no answer.
          throw new PreflightUnavailable(`preflight of ${stage} gave no complete answer (${res.status})`);
        }
        const reason = refusal.reason ?? PREFLIGHT_REFUSED_REASON;
        throw new PreflightRefused(`preflight of ${stage} refused (${res.status}, ${reason})`, { reason, category: refusal.category, status: res.status });
      }
      /** @type {any} */
      const json = await res.json().catch(() => null);
      if (res.status !== 200 || json?.status !== "success" || !json.data) {
        throw new PreflightUnavailable(`preflight of ${stage} failed (${res.status}${json?.error?.reason ? `, ${json.error.reason}` : ""})`);
      }
      return json.data;
    } finally {
      clear();
    }
  };
  return {
    baseUrlFor,
    lookupPlan: ({ authToken, invocationToken }) => policyData("/v1/invocations/plan", authToken, { invocationToken }),
    admit: ({ authToken, invocationToken, taskIds, stages }) => policyData("/v1/admissions", authToken, { invocationToken, taskIds, stages }),
    // One stage's manifest, from its compiler, as the gateway. The body is
    // the compile request's own program and (absent) config, so the compiler
    // pins the options it will actually run with.
    // The whole preflight, its identity token and its answer's body included,
    // is held to preflightDeadlineMs and the request's budget (PR 2e).
    preflight(args) {
      return runBounded(preflightDeadlineMs, () => preflightWithin(args));
    },
  };
};

export { PolicyRefused };
