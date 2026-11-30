// The gateway's side of publications, which policy holds (see policy
// publications.js). Publishing names the caller's current artifact for a task
// and connection; a view of a published item carries no user, and policy
// answers it with an invocation confined to viewSafe functions.

import { buildPolicyRequest } from "./invocations.js";
import { budgetedPolicyRequest } from "./deadline.js";

const expectData = ({ ok, status, body }, what) => {
  if (!ok || !body?.data) throw new Error(`policy ${what} failed (${status})`);
  return body.data;
};

export const buildPublicationClient = ({ policyUrl, idToken, fetch: doFetch = fetch }) => {
  // Each call, its identity tokens and body included, is held to the Policy
  // call deadline and the request's budget (deadline.js, PR 2e); one the
  // deadline ends throws as an unreachable Policy does.
  const request = budgetedPolicyRequest(buildPolicyRequest, { policyUrl, idToken, fetch: doFetch });
  return {
    async create({ authToken, connectionId, taskId, lang, artifactInvocationId }) {
      const res = await request("POST", "/v1/publications", {
        authToken, body: { connectionId, taskId, lang, artifactInvocationId }
      });
      return { publicationId: expectData(res, "publish").publicationId };
    },
    async remove({ authToken, publicationId }) {
      expectData(await request("DELETE", `/v1/publications/${encodeURIComponent(publicationId)}`, { authToken }), "unpublish");
    },
    async authorizeView({ publicationId }) {
      return expectData(await request("POST", `/v1/publications/${encodeURIComponent(publicationId)}/view`), "view");
    }
  };
};
