import { InvalidArgumentError, UnauthorizedError } from "@graffiticode/common/errors";
import { isNonEmptyString } from "@graffiticode/common/utils";
import { buildHttpHandler, sendSuccessResponse } from "@graffiticode/common/http";
import { Router } from "express";
import { refuseNonSessionToken } from "./credential-guard.js";

const buildCreate = ({ apiKeyService }) => buildHttpHandler(async (req, res) => {
  if (!req.auth) {
    throw new UnauthorizedError();
  }
  refuseNonSessionToken(req, "manage API keys");
  const { uid } = req.auth;

  const { id, token } = await apiKeyService.create({ uid });

  sendSuccessResponse(res, { id, token });
});

const buildDelete = ({ apiKeyService }) => buildHttpHandler(async (req, res) => {
  if (!req.auth) {
    throw new UnauthorizedError();
  }
  refuseNonSessionToken(req, "manage API keys");
  const { uid } = req.auth;

  const { id } = req.params;
  if (!isNonEmptyString(id)) {
    throw new InvalidArgumentError("must provide an id");
  }

  await apiKeyService.remove({ requestingUid: uid, id });

  sendSuccessResponse(res, {});
});

export const buildApiKeysRouter = deps => {
  // @ts-expect-error TS-MIGRATE: express Router is callable; its types reject `new`
  const router = new Router();
  router.post("/", buildCreate(deps));
  router.delete("/:id", buildDelete(deps));
  return router;
};
