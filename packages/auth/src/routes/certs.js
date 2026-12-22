import { buildHttpHandler } from "@graffiticode/common/http";
import { Router } from "express";
import { defaultInternalAuth } from "../middleware/internal-auth.js";

const buildGetKeys = ({ keysService }) => buildHttpHandler(async (req, res) => {
  const certs = await keysService.getPublicCerts();
  res.status(200).json({ keys: certs });
});

const buildRotateKey = ({ keysService }) => buildHttpHandler(async (req, res) => {
  await keysService.rotateKey();

  res.status(200).json({});
});

export const buildCertsRouter = ({ keysService, internalAuth = defaultInternalAuth }) => {
  // @ts-expect-error TS-MIGRATE: express Router is callable; its types reject `new`
  const router = new Router();
  router.get("/", buildGetKeys({ keysService }));
  // Rotation switches the signing key and adds one to the published set, so only an internal caller may ask for it.
  router.post("/", internalAuth.requireInternalRoute("certs-rotate"), buildRotateKey({ keysService }));
  return router;
};
