import { UnauthorizedError } from "@graffiticode/common/errors";

// Credentials (API keys, OAuth links) are managed only with a user's own
// session. Refused: a token obtained with an API key, and a delegated
// (act-as) token, which another service holds on the user's behalf for a
// few minutes and a named purpose (routes/internal.js); neither may mint or
// remove a lasting credential.
export const refuseNonSessionToken = (req, what = "manage credentials") => {
  if (req.auth.token.apiKey) {
    throw new UnauthorizedError(`Cannot ${what} with API key`);
  }
  if (req.auth.token.act) {
    throw new UnauthorizedError(`Cannot ${what} with a delegated token`);
  }
};
