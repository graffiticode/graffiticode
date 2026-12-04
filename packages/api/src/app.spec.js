import { startAuthApp } from "@graffiticode/auth/testing";
import request from "supertest";
import { createApp } from "./app.js";

describe("api", () => {
  let authApp;
  let app;
  beforeEach(async () => {
    authApp = await startAuthApp();
    app = createApp({ authUrl: authApp.url });
  });

  afterEach(async () => {
    if (authApp) {
      await authApp.cleanUp();
    }
  });

  it("GET /", (done) => {
    request(app)
      .get("/")
      .expect(200, "OK", done);
  });

  // cors() answers every preflight before any router sees it.
  it.each(["/data", "/compile", "/task", "/form", "/preview/sign", "/publications", "/lang-overrides"])("OPTIONS %s is a CORS preflight", async path => {
    const res = await request(app)
      .options(path)
      .set("Origin", "https://console.test")
      .set("Access-Control-Request-Method", "POST")
      .expect(204);
    expect(res.headers["access-control-allow-origin"]).toBe("*");
    // It names its request, though no router saw it (error handling 2b).
    expect(res.headers["x-request-id"]).toMatch(/^[0-9a-f-]{36}$/);
  });

  // Error handling 2b: a response that ends in a body parser names its
  // request, in the header and in the body's requestRef.
  it("names the request when the preview parser rejects the body", async () => {
    const res = await request(app).post("/preview/sign").set("Content-Type", "application/json").send("{ not json").expect(400);
    expect(res.headers["x-request-id"]).toMatch(/^[0-9a-f-]{36}$/);
    expect(res.body.error).toMatchObject({ code: 400, category: "malformed", version: 1, requestRef: res.headers["x-request-id"] });
  });

  it("names the request when the general parser rejects the body", async () => {
    const res = await request(app).post("/compile").set("Content-Type", "application/json").send("{ not json").expect(400);
    expect(res.headers["x-request-id"]).toMatch(/^[0-9a-f-]{36}$/);
    expect(res.headers["cache-control"]).toBe("no-store");
    // A body that isn't JSON is the caller's 400, not the final handler's 500.
    expect(res.body).toMatchObject({ status: "error", error: { code: 400, message: "body must be JSON", category: "malformed", version: 1, requestRef: res.headers["x-request-id"] } });
  });

  it("refuses a body in an unsupported encoding with the parser's own client status", async () => {
    const res = await request(app).post("/compile").set("Content-Type", "application/json").set("Content-Encoding", "x-unknown").send("{}");
    expect(res.status).toBe(415);
    expect(res.body.error).toMatchObject({ code: 415, category: "malformed" });
    expect(res.headers["cache-control"]).toBe("no-store");
  });

  it("GET / with auth token", async () => {
    const { accessToken: token } = await authApp.authService.generateTokens({ uid: "1" });

    await request(app)
      .get("/")
      .set("Authorization", token)
      .expect(200);
  });

  it("GET / with invalid auth token", async () => {
    const token = "header.payload.signature";

    await request(app)
      .get("/")
      .set("Authorization", token)
      .expect(401);
  });
});
