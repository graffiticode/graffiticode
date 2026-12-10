// The PolicyReader: auth's two read-only questions to Policy for service-job
// observation (docs/m1-w6-service-worker-design.md §4, "Renewal",
// "Reauthorization" and "Binding the execution reference"). Policy answers
// them on its own routes (graffiticode#603); ./policy-http.js is the client.
//
// Both take the issuance record's immutable principal and save authorization
// and the execution reference the worker or the MCP server names:
//
//   args = {
//     installation: string, uid: string,
//     authorization: { identity, connectionId, taskId, inputDigest, definitionDigest,
//                      action: "learnosity.write-items", maxOperations: 1, deadlineAt },
//     ref: { protocol: "command", commandId: string } | { protocol: "legacy", invocationId: string },
//   }
//
//   validateExecution(args): Promise<{ valid: true, admittedAt: number } | { valid: false }>
//     Whether `ref` is an execution of exactly this save for this principal,
//     and when Policy admitted it (epoch ms, from its stored record).
//
//   isUnsettled(args): Promise<{ state: "unsettled", admittedAt: number } | { state: "settled" } | { state: "mismatch" }>
//     Whether that execution is still unsettled: a command not yet settled,
//     an occurrence still `pending`, or an `uncertain` one with no settled
//     reconciliation or ledger entry; an adopted legacy invocation as the
//     legacy read answers it. "mismatch": `ref` isn't this principal's
//     save's execution.
//
// Auth acts only on an explicit `valid: true` or `state: "unsettled"`, each
// with an admission time. Any other answer, an unknown reference included,
// and a reader that throws (an unreachable or unconfigured Policy) are
// refusals (judgeValidation and judgeUnsettled below): nothing is bound and
// no grant is issued. A missing admission time is "can't establish".

export class PolicyUnavailableError extends Error {
  constructor(message = "policy-unavailable") {
    super(message);
    this.name = "PolicyUnavailableError";
  }
}

/**
 * @typedef {{ installation: string, uid: string, authorization: object, ref: object }} PolicyReadArgs
 * @typedef {{ validateExecution(args: PolicyReadArgs): Promise<{ valid: boolean, admittedAt?: number }>,
 *   isUnsettled(args: PolicyReadArgs): Promise<{ state: string, admittedAt?: number }> }} PolicyReader
 */

// Until Policy answers auth: every question is refused.
/** @type {PolicyReader} */
export const unconfiguredPolicyReader = Object.freeze({
  validateExecution: async () => { throw new PolicyUnavailableError("policy-reader-unconfigured"); },
  isUnsettled: async () => { throw new PolicyUnavailableError("policy-reader-unconfigured"); },
});

const UNAVAILABLE = Symbol("unavailable");
const ask = async (fn) => {
  try {
    return await fn();
  } catch {
    // Never a decision: whatever went wrong, auth can't establish the fact.
    return UNAVAILABLE;
  }
};
const isObject = v => !!v && typeof v === "object";
export const isAdmissionTime = t => Number.isSafeInteger(t) && t > 0;

/**
 * "valid" (with admittedAt) | "invalid" | "admission-unknown" | "unavailable"
 * @param {PolicyReader} policy @param {PolicyReadArgs} args
 * @returns {Promise<{ verdict: string, admittedAt?: number }>}
 */
export const judgeValidation = async (policy, args) => {
  const answer = await ask(() => policy.validateExecution(args));
  if (answer === UNAVAILABLE) return { verdict: "unavailable" };
  if (!isObject(answer) || answer.valid !== true) return { verdict: "invalid" };
  if (!isAdmissionTime(answer.admittedAt)) return { verdict: "admission-unknown" };
  return { verdict: "valid", admittedAt: answer.admittedAt };
};

/**
 * "unsettled" (with admittedAt) | "settled" | "mismatch" | "admission-unknown" | "unknown" | "unavailable"
 * @param {PolicyReader} policy @param {PolicyReadArgs} args
 * @returns {Promise<{ verdict: string, admittedAt?: number }>}
 */
export const judgeUnsettled = async (policy, args) => {
  const answer = await ask(() => policy.isUnsettled(args));
  if (answer === UNAVAILABLE) return { verdict: "unavailable" };
  if (!isObject(answer)) return { verdict: "unknown" };
  if (answer.state === "unsettled") {
    return isAdmissionTime(answer.admittedAt) ? { verdict: "unsettled", admittedAt: answer.admittedAt } : { verdict: "admission-unknown" };
  }
  if (answer.state === "settled") return { verdict: "settled" };
  if (answer.state === "mismatch") return { verdict: "mismatch" };
  return { verdict: "unknown" };
};
