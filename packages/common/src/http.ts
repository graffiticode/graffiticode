import cors from "cors";
import express from "express";
import type { Express, NextFunction, Request, Response } from "express";
import { accessLog, redactError } from "./redact.js";
import {
  ConflictError,
  DeadlineExceededError,
  InvalidArgumentError,
  NotFoundError,
  NotImplementedError,
  ResourceExhaustedError,
  UnauthenticatedError,
  UnauthorizedError,
  UnavailableError
} from "./errors.js";
import { isNonEmptyString } from "./utils.js";
import { categoryForStatus, isMalformedBody } from "./failures.js";
import type { FailureCategory } from "./failures.js";
import { withPublicFields } from "./public-error.js";
import { requestContextMiddleware, withinRequestContext } from "./request-context.js";

export type ErrorBody = { code: number; message: string; details?: unknown; category?: FailureCategory };

export const createError = (code: number, message: string, details?: unknown): ErrorBody => {
  const err: ErrorBody = { code, message };
  if (details !== undefined) err.details = details;
  return err;
};

// Every error body carries its failure category (failures.js, spec FAIL-01).
// The status is unchanged; a body the JSON parser rejected is the caller's
// malformed request whatever its status.
const categorized = (body: ErrorBody, err: unknown): ErrorBody =>
  ({ ...body, category: isMalformedBody(err) ? "malformed" : categoryForStatus(body.code) });

export const createErrorResponse = (error: ErrorBody) => ({ status: "error", error, data: null });

export const createSuccessResponse = (data: unknown) => ({ status: "success", error: null, data });

export const sendSuccessResponse = (res: Response, data: unknown) => res.status(200).json(createSuccessResponse(data));

export const translateError = (err: Error & { details?: unknown }): ErrorBody => {
  if (err instanceof ConflictError) {
    return createError(409, err.message, err.details);
  }
  if (err instanceof DeadlineExceededError) {
    return createError(504, err.message);
  }
  if (err instanceof InvalidArgumentError) {
    return createError(400, err.message);
  }
  if (err instanceof NotFoundError) {
    return createError(404, err.message);
  }
  if (err instanceof NotImplementedError) {
    return createError(501, err.message);
  }
  if (err instanceof ResourceExhaustedError) {
    return createError(429, err.message);
  }
  if (err instanceof UnauthenticatedError) {
    return createError(401, err.message);
  }
  if (err instanceof UnauthorizedError) {
    return createError(403, err.message);
  }
  if (err instanceof UnavailableError) {
    return createError(503, err.message);
  }
  return createError(500, err.message);
};

// The body also carries the public fields (PR 2b; public-error.ts), decided
// from the thrown error's own reason and details where it has them, with the
// category above. An error body is never cacheable.
const handleError = (err: Error, res: Response): void => {
  const error = categorized(translateError(err), err);
  const fields = (err && typeof err === "object" ? err : {}) as Record<string, unknown>;
  res.set("Cache-Control", "no-store");
  res.status(error.code).json(createErrorResponse(withPublicFields(error, { ...fields, category: error.category, status: error.code })));
};

// Handlers see the request as `any`: services attach their own fields (req.auth).
export const buildHttpHandler = (handler: (req: any, res: any, next: NextFunction) => unknown) => async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    await handler(req, res, next);
  } catch (err) {
    next(err);
  }
};

// Within the request's context (re-entered, or begun for an app that didn't
// mount it), so its body and its X-Request-Id name the request even when the
// error came from outside it (a body the parser rejected).
export const errorHandler = (err: Error, req: Request, res: Response, next: NextFunction): void => {
  if (res.headersSent) {
    console.error(redactError(err));
  } else {
    requestContextMiddleware(req, res, () => handleError(err, res));
  }
};

export const createHttpApp = (addRoutesFn: (app: Express) => void): Express => {
  const app = express();

  if (process.env.NODE_ENV === "production") {
    app.use(accessLog("combined"));
  } else {
    app.use(accessLog("dev"));
  }
  // Each request's id (request-context.ts), first, so every response names
  // it: a CORS preflight's, and a rejected body's. The parser's continuation
  // re-enters the context its stream callbacks lose.
  app.use(requestContextMiddleware);
  app.use(cors());
  app.use(withinRequestContext(express.json({ limit: "50mb" })));

  // Add Routes
  addRoutesFn(app);
  app.get("/", (req, res) => res.sendStatus(200));

  // Handle errors
  app.use(errorHandler);

  return app;
};

export const parseTokenFromRequest = (req: Request): string | null => {
  const { access_token: queryAccessToken } = req.query;
  if (isNonEmptyString(queryAccessToken)) {
    return queryAccessToken;
  }
  let headerAuthToken = req.get("Authorization");
  if (isNonEmptyString(headerAuthToken)) {
    if (headerAuthToken.startsWith("Bearer ")) {
      headerAuthToken = headerAuthToken.slice("Bearer ".length);
    }
    return headerAuthToken;
  }
  return null;
};
