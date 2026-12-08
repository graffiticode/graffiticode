import { Router } from "express";
import { InvalidArgumentError } from "../errors/http.js";
import {
  buildHttpHandler,
  createSuccessResponse,
  parseAuthTokenFromRequest,
  parseIdsFromRequest,
  setNoStoreCacheHeaders
} from "./utils.js";

// GET /model?id=<chain>&stage=<n> (console Model tab, plan PR B): the model of
// one stage of a chain, stage 0 (the default) being its head. Read with the
// caller's ordinary task-read auth: a render grant never reaches it (it isn't
// in render-grant.js's ALLOWED_PARAMS).
//
// A completed inspection is a 200, whatever it found:
//   { status: "success", data: { available, reason?, lang, taskId, stage,
//     stageCount, kind, revision, digest, model, errors } }
// `errors` holds the compiler's diagnostics, blocking ones included, and
// `model` is null when one blocks. A request that fails (auth, a bad id or
// stage, a compiler that didn't answer) is an error envelope.
//
// It is never held: what it answers depends on the caller (their access and
// language override) and on the compiler revision serving the language.
const parseStage = value => {
  if (value === undefined || value === "") return 0;
  if (typeof value !== "string" || !/^\d{1,4}$/.test(value)) throw new InvalidArgumentError("stage must be a non-negative integer");
  return Number(value);
};

export const buildGetModelHandler = ({ taskStorer, dataApi }) => buildHttpHandler(async (req, res) => {
  const ids = parseIdsFromRequest(req);
  if (ids.length !== 1) throw new InvalidArgumentError("must provide exactly one id");
  const stage = parseStage(req.query.stage);
  const data = await dataApi.model({
    taskStorer,
    id: ids[0],
    stage,
    auth: req.auth.context,
    authToken: parseAuthTokenFromRequest(req)
  });
  setNoStoreCacheHeaders(res);
  res.status(200).json(createSuccessResponse({ data }));
});

export default ({ taskStorer, dataApi }) => {
  const router = Router();
  router.get("/", buildGetModelHandler({ taskStorer, dataApi }));
  return router;
};
