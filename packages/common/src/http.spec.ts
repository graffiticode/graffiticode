import express from "express";
import request from "supertest";

import { buildHttpHandler, createError, createHttpApp, createSuccessResponse, errorHandler, sendSuccessResponse, translateError } from "./http.js";
import { currentRequestId } from "./request-context.js";
import { InvalidArgumentError, NotFoundError, UnauthenticatedError, UnauthorizedError, NotImplementedError } from "./errors.js";

describe("http", () => {
  describe("translateError", () => {
    it("should translate unknown error to server error with code 500", async () => {
      expect(translateError(new Error("must provide have foo"))).toEqual({
        code: 500,
        message: "must provide have foo",
      });
    });
    it("should translate InvalidArgumentError", async () => {
      expect(translateError(new InvalidArgumentError("must provide have foo"))).toEqual({
        code: 400,
        message: "must provide have foo",
      });
    });
    it("should translate NotFoundError", async () => {
      expect(translateError(new NotFoundError("must provide have foo"))).toEqual({
        code: 404,
        message: "must provide have foo",
      });
    });
    it("should translate UnauthenticatedError", async () => {
      expect(translateError(new UnauthenticatedError("must provide have foo"))).toEqual({
        code: 401,
        message: "must provide have foo",
      });
    });
    it("should translate UnauthorizedError", async () => {
      expect(translateError(new UnauthorizedError("must provide have foo"))).toEqual({
        code: 403,
        message: "must provide have foo",
      });
    });
    it("should translate NotImplementedError", async () => {
      expect(translateError(new NotImplementedError("must provide have foo"))).toEqual({
        code: 501,
        message: "must provide have foo",
      });
    });
  });

  describe("buildHttpHandler", () => {
    it("should send data returned from handler", async () => {
      const handler = async (req, res) => sendSuccessResponse(res, 42);
      const app = express();
      app.use(buildHttpHandler(handler));
      app.use(errorHandler);

      await request(app)
        .get("/")
        .expect(200, createSuccessResponse(42));
    });

    it("should send error returned from handler", async () => {
      const err = new InvalidArgumentError();
      const handler = async () => {
        throw err;
      };
      const app = express();
      app.use(buildHttpHandler(handler));
      app.use(errorHandler);

      const res = await request(app).get("/").expect(400);
      // Every error body names its failure category (failures.js, spec
      // FAIL-01). Its existing fields are unchanged; the public ones are added
      // beside them (public-error.ts, PR 2b), and it is never cached.
      expect(res.body).toEqual({
        status: "error",
        error: { ...createError(400, ""), category: "malformed", version: 1, recovery: { action: "none", operation: null }, requestRef: res.headers["x-request-id"] },
        data: null,
      });
      expect(res.headers["cache-control"]).toBe("no-store");
      // Named even in an app that didn't mount the request context.
      expect(res.headers["x-request-id"]).toMatch(/^[0-9a-f-]{36}$/);
    });
  });

  // Error handling 2b: every response names its request, including one that
  // ends before any route (a CORS preflight, a body the parser rejects), and
  // a route after the parser runs within that request's context.
  describe("request ids", () => {
    const app = createHttpApp(a => {
      a.post("/echo", buildHttpHandler(async (req, res) => res.json({ seen: currentRequestId(), body: req.body })));
    });

    it("names a CORS preflight's request", async () => {
      const res = await request(app).options("/echo").set("Origin", "https://x.test").set("Access-Control-Request-Method", "POST").expect(204);
      expect(res.headers["x-request-id"]).toMatch(/^[0-9a-f-]{36}$/);
    });

    it("names a rejected body's request, in the header and the body", async () => {
      const res = await request(app).post("/echo").set("Content-Type", "application/json").send("{ not json");
      expect(res.body.error).toMatchObject({ category: "malformed", version: 1 });
      expect(res.headers["x-request-id"]).toMatch(/^[0-9a-f-]{36}$/);
      expect(res.body.error.requestRef).toBe(res.headers["x-request-id"]);
    });

    it("keeps the request's context through the body parser", async () => {
      const res = await request(app).post("/echo").send({ a: 1 }).expect(200);
      expect(res.body).toEqual({ seen: res.headers["x-request-id"], body: { a: 1 } });
    });
  });
});
