import { InvalidArgumentError, UnauthorizedError } from "@graffiticode/common/errors";
import { isNonEmptyString } from "@graffiticode/common/utils";
import { buildHttpHandler, sendSuccessResponse } from "@graffiticode/common/http";
import { Router } from "express";
import { verifyGoogleIdToken } from "./google-id-token.js";

const buildCreate = ({ firebaseAuth, oauthService }) => buildHttpHandler(async (req, res) => {
  if (!req.auth) {
    throw new UnauthorizedError();
  }
  if (req.auth.token.apiKey) {
    throw new UnauthorizedError("Cannot create OAuth link with API key");
  }
  const { uid } = req.auth;

  // The linked-emails registry holds only addresses their owner proved: sign-in and connection sharing both trust it.
  // So an address comes from a verified ID token and nowhere else; an `email` in the body is ignored.
  const { provider, idToken } = req.body;
  if (!isNonEmptyString(provider)) {
    throw new InvalidArgumentError("must provide provider");
  }
  if (!isNonEmptyString(idToken)) {
    throw new InvalidArgumentError("must provide idToken");
  }

  // Verify the Google ID token, checking revocation (google-id-token.js): a revoked or otherwise refused token
  // stops here, before any OAuth link or linked-email record is written.
  const decodedToken = await verifyGoogleIdToken(firebaseAuth, idToken);
  const providerId = decodedToken.uid;
  // An account can carry an address nobody verified (email_verified false): the link is made without it.
  const email = decodedToken.email_verified === true && decodedToken.email ? decodedToken.email : null;

  const oauthLink = await oauthService.createLink({ uid, provider, providerId, email });

  sendSuccessResponse(res, {
    id: oauthLink.id,
    provider: oauthLink.provider,
    email: oauthLink.email
  });
});

const buildList = ({ oauthService }) => buildHttpHandler(async (req, res) => {
  if (!req.auth) {
    throw new UnauthorizedError();
  }
  const { uid } = req.auth;

  const oauthLinks = await oauthService.listLinks({ uid });

  const links = oauthLinks.map(link => ({
    id: link.id,
    provider: link.provider,
    email: link.email,
    createdAt: link.createdAt,
  }));

  sendSuccessResponse(res, { links });
});

const buildDelete = ({ oauthService }) => buildHttpHandler(async (req, res) => {
  if (!req.auth) {
    throw new UnauthorizedError();
  }
  if (req.auth.token.apiKey) {
    throw new UnauthorizedError("Cannot delete OAuth link with API key");
  }
  const { uid } = req.auth;

  const { provider } = req.params;
  if (!isNonEmptyString(provider)) {
    throw new InvalidArgumentError("must provide provider");
  }

  await oauthService.removeLink({ uid, provider });

  sendSuccessResponse(res, {});
});

export const buildOAuthLinksRouter = deps => {
  // @ts-expect-error TS-MIGRATE: express Router is callable; its types reject `new`
  const router = new Router();
  router.post("/", buildCreate(deps));
  router.get("/", buildList(deps));
  router.delete("/:provider", buildDelete(deps));
  return router;
};
