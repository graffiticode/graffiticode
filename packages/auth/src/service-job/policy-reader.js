// The PolicyReader: auth's two read-only questions to Policy for service-job
// observation (docs/m1-w6-service-worker-design.md §4, "Renewal" and "Binding
// the execution reference"). Policy's side is its own change (the "unsettled"
// answer, and auth's access to it and to #599's validate-execution); this file
// is only the contract auth calls.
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
//   validateExecution(args): Promise<{ valid: true } | { valid: false }>
//     Whether `ref` is an execution of exactly this save for this principal
//     (Policy's POST /v1/save-heads/:identity/validate-execution, #599).
//
//   isUnsettled(args): Promise<{ state: "unsettled" } | { state: "settled" } | { state: "mismatch" }>
//     Whether that execution is still unsettled: a command not yet settled,
//     an occurrence still `pending`, or an `uncertain` one with no settled
//     reconciliation or ledger entry; an adopted legacy invocation as the
//     legacy read answers it. "mismatch": `ref` isn't this principal's
//     save's execution.
//
// ./policy-http.js implements both against Policy's routes (graffiticode#603).
//
// Auth acts only on an explicit `valid: true` or `state: "unsettled"`. Any
// other answer, an unknown reference included, and a reader that throws (an
// unreachable or unconfigured Policy) are refusals (judgeValidation and
// judgeUnsettled below): nothing is bound and no grant is issued.

export class PolicyUnavailableError extends Error {
  constructor(message = "policy-unavailable") {
    super(message);
    this.name = "PolicyUnavailableError";
  }
}

/**
 * @typedef {{ installation: string, uid: string, authorization: object, ref: object }} PolicyReadArgs
 * @typedef {{ validateExecution(args: PolicyReadArgs): Promise<{ valid: boolean }>,
 *   isUnsettled(args: PolicyReadArgs): Promise<{ state: string }> }} PolicyReader
 */

// Until Policy offers both answers to auth: every question is refused.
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

// "valid" | "invalid" | "unavailable"
/** @param {PolicyReader} policy @param {PolicyReadArgs} args */
export const judgeValidation = async (policy, args) => {
  const answer = await ask(() => policy.validateExecution(args));
  if (answer === UNAVAILABLE) return "unavailable";
  return answer && typeof answer === "object" && answer.valid === true ? "valid" : "invalid";
};

// "unsettled" | "settled" | "mismatch" | "unknown" | "unavailable"
/** @param {PolicyReader} policy @param {PolicyReadArgs} args */
export const judgeUnsettled = async (policy, args) => {
  const answer = await ask(() => policy.isUnsettled(args));
  if (answer === UNAVAILABLE) return "unavailable";
  if (answer && typeof answer === "object" && answer.state === "unsettled") return "unsettled";
  if (answer && typeof answer === "object" && answer.state === "settled") return "settled";
  if (answer && typeof answer === "object" && answer.state === "mismatch") return "mismatch";
  return "unknown";
};
