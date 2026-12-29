import { jest } from "@jest/globals";

// Mock bent to avoid slow HTTP calls to external language compilers
jest.unstable_mockModule("bent", () => ({
  // @ts-expect-error TS-MIGRATE: test double or fixture does not match the type checkJs infers for the real dependency
  default: jest.fn(() => jest.fn().mockResolvedValue({})),
}));

// Dynamic imports after mock setup
const { startAuthApp } = await import("@graffiticode/auth/testing");
const { default: request } = await import("supertest");
const { createApp } = await import("../app.js");
const { clearFirestore } = await import("../testing/firestore.js");
const { createStorers } = await import("../storage/index.js");
const { buildFormRouter } = await import("./form.js");
const { default: express } = await import("express");
const { TASK1 } = await import("../testing/fixture.js");
const { createError, createErrorResponse } = await import("./utils.js");

describe("routes/form", () => {
  beforeEach(async () => {
    await clearFirestore();
  });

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

  it("should get a form by id for a task that has been created", async () => {
    const res = await request(app)
      .post("/task")
      .set("x-graffiticode-storage-type", "ephemeral")
      .send({ task: TASK1 })
      .expect(200);
    expect(res).toHaveProperty("body.status", "success");
    const id = res.body.data.id;
    const redirect = await request(app)
      .get("/form")
      .query({ id })
      .expect(302);
    // The redirect names the chain's generations, so no CDN may keep it.
    expect(redirect.headers["cache-control"]).toBe("no-store");
  });

  it("should carry a publication through to the view and its data url", async () => {
    const res = await request(app)
      .post("/task")
      .set("x-graffiticode-storage-type", "ephemeral")
      .send({ task: TASK1 })
      .expect(200);
    const id = res.body.data.id;
    const redirect = await request(app)
      .get("/form")
      .query({ id, publication: "pub-1234" })
      .expect(302);
    const location = new URL(redirect.headers.location);
    expect(location.searchParams.get("publication")).toBe("pub-1234");
    expect(new URL(location.searchParams.get("url")).searchParams.get("publication")).toBe("pub-1234");
  });

  // An instance (form-state plan Phase 3): the View reads its handle from its
  // own URL, and its data URL reads the instance. /form doesn't read it.
  it("should carry an instance's handle through to the view and its data url", async () => {
    const res = await request(app)
      .post("/task")
      .set("x-graffiticode-storage-type", "ephemeral")
      .send({ task: TASK1 })
      .expect(200);
    const id = res.body.data.id;
    const handle = "h1.eyJpZCI6IngiLCJzdGF0ZSI6InkifQ";
    const redirect = await request(app).get("/form").query({ id, handle }).expect(302);
    const location = new URL(redirect.headers.location);
    expect(location.searchParams.get("handle")).toBe(handle);
    expect(new URL(location.searchParams.get("url")).searchParams.get("handle")).toBe(handle);
    // Not a handle, or beside a publication: refused.
    await request(app).get("/form").query({ id, handle: "not-a-handle" }).expect(400);
    await request(app).get("/form").query({ id, handle, publication: "pub-1234" }).expect(400);
  });

  it("should refuse a connection from an anonymous caller", async () => {
    const res = await request(app)
      .post("/task")
      .set("x-graffiticode-storage-type", "ephemeral")
      .send({ task: TASK1 })
      .expect(200);
    await request(app)
      .get("/form")
      .query({ id: res.body.data.id, connection: "conn-1" })
      .expect(400);
  });

  it("should handle missing params", async () => {
    const res = await request(app).get("/form").expect(400);
    // `category` (spec FAIL-01, W3) and the public fields (error handling PR 2b,
    // requestRef naming this request) are the reviewed additions to this body.
    expect(res.body).toEqual(createErrorResponse({ ...createError(400, "Missing or invalid parameters"), category: "malformed", requestRef: res.headers["x-request-id"] }));
    expect(res.headers["x-request-id"]).toMatch(/^[0-9a-f-]{36}$/);
  });

  describe("GET /form/origin", () => {
    it("names the origin the /form redirect goes to, never stored", async () => {
      const res = await request(app)
        .post("/task")
        .set("x-graffiticode-storage-type", "ephemeral")
        .send({ task: TASK1 })
        .expect(200);
      const id = res.body.data.id;
      const redirect = await request(app).get("/form").query({ id }).expect(302);
      const origin = await request(app).get("/form/origin").query({ id }).expect(200);
      expect(origin.body).toEqual({ status: "success", data: { origin: new URL(redirect.headers.location).origin } });
      expect(origin.headers["cache-control"]).toBe("no-store");
    });

    it("refuses what /form refuses", async () => {
      await request(app).get("/form/origin").expect(400);
      const res = await request(app)
        .post("/task")
        .set("x-graffiticode-storage-type", "ephemeral")
        .send({ task: TASK1 })
        .expect(200);
      await request(app)
        .get("/form/origin")
        .query({ id: res.body.data.id, connection: "conn-1" })
        .expect(400);
    });
  });

  it.skip("should handle bad id param", async () => {
    await request(app)
      .get("/form?id=xxx")
      .expect(400, createErrorResponse(createError(4001)));
  });

  // The compile generation (generation.js): with COMPILE_GENERATION_L0158 set,
  // an L0158 item renders in L0176's View and reads its data under it.
  describe("L0158 compile generation", () => {
    const L0158_TASK = { lang: "0158", code: TASK1.code };
    const ENV = ["COMPILE_GENERATION_L0158", "BASE_URL_L0158", "BASE_URL_L0176", "BASE_URL_L0000"];
    let saved;
    beforeEach(() => {
      saved = Object.fromEntries(ENV.map(k => [k, process.env[k]]));
      delete process.env.COMPILE_GENERATION_L0158;
      process.env.BASE_URL_L0158 = "https://l0158.test";
      process.env.BASE_URL_L0176 = "https://l0176.test";
      process.env.BASE_URL_L0000 = "https://l0000.test";
    });
    afterEach(() => {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    });

    const postTask = async task => {
      const res = await request(app)
        .post("/task")
        .set("x-graffiticode-storage-type", "ephemeral")
        .send({ task })
        .expect(200);
      return res.body.data.id;
    };
    const formLocation = async (query, status = 302) => {
      const res = await request(app).get("/form").query(query).expect(status);
      return status === 302 ? new URL(res.headers.location) : res;
    };

    it("redirects an L0158 task to L0158's form when no generation is set", async () => {
      const id = await postTask(L0158_TASK);
      const location = await formLocation({ id });
      expect(location.origin).toBe("https://l0158.test");
      expect(location.pathname).toBe("/form");
      expect(location.searchParams.get("id")).toBe(id);
      const dataUrl = new URL(location.searchParams.get("url"));
      expect(dataUrl.pathname).toBe("/data");
      expect(dataUrl.searchParams.get("id")).toBe(id);
      expect(dataUrl.searchParams.has("generation")).toBe(false);
    });

    it("redirects an L0158 task to L0176's form with the generation on its data url", async () => {
      process.env.COMPILE_GENERATION_L0158 = "rel-2026-10-15.1";
      const id = await postTask(L0158_TASK);
      const location = await formLocation({ id, origin: "https://console.test" });
      expect(location.origin).toBe("https://l0176.test");
      expect(location.pathname).toBe("/form");
      expect(location.searchParams.get("id")).toBe(id);
      expect(location.searchParams.get("origin")).toBe("https://console.test");
      // The View's own URL doesn't carry it; only its data source does.
      expect(location.searchParams.has("generation")).toBe(false);
      const dataUrl = new URL(location.searchParams.get("url"));
      expect(dataUrl.pathname).toBe("/data");
      expect(dataUrl.searchParams.get("id")).toBe(id);
      expect(dataUrl.searchParams.get("generation")).toBe("rel-2026-10-15.1");
    });

    // A signed-in viewer, on the form router alone: bent is mocked in this
    // file, so the app can't validate a real token.
    const signedInForm = () => {
      const { taskStorer } = createStorers();
      const pingLang = jest.fn(async () => true);
      const getBaseUrlForLanguage = jest.fn(async (/** @type {string} */ lang) => `https://${lang.toLowerCase()}.test`);
      const formApp = express();
      formApp.use(express.json());
      formApp.use((req, _res, next) => {
        // The shape routes/auth.js gives a validated token.
        /** @type {any} */ (req).auth = { token: "tok", uid: "u1", context: { uid: "u1" } };
        next();
      });
      formApp.use("/form", buildFormRouter({ pingLang, getBaseUrlForLanguage })({ taskStorer }));
      return { formApp, taskStorer, pingLang, getBaseUrlForLanguage };
    };

    it("resolves L0176's base url for the viewer and keeps the access token on both urls", async () => {
      process.env.COMPILE_GENERATION_L0158 = "g1";
      const { formApp, taskStorer, pingLang, getBaseUrlForLanguage } = signedInForm();
      const id = await taskStorer.create({ task: L0158_TASK, auth: null });
      const res = await request(formApp).get("/form").query({ id, access_token: "tok" }).expect(302);
      const location = new URL(res.headers.location);
      expect(location.origin).toBe("https://l0176.test");
      // The viewer's uid, so a language override on L0176 still applies.
      expect(getBaseUrlForLanguage).toHaveBeenCalledWith("L0176", { uid: "u1" });
      expect(pingLang).toHaveBeenCalledWith("L0176", { uid: "u1" });
      expect(location.searchParams.get("access_token")).toBe("tok");
      const dataUrl = new URL(location.searchParams.get("url"));
      expect(dataUrl.searchParams.get("access_token")).toBe("tok");
      expect(dataUrl.searchParams.get("generation")).toBe("g1");
    });

    // A token validated from the Authorization header (no ?access_token) is
    // the one the data url carries.
    it("forwards a header-validated token on both urls", async () => {
      const { formApp, taskStorer } = signedInForm();
      const id = await taskStorer.create({ task: L0158_TASK, auth: null });
      const res = await request(formApp).get("/form").set("Authorization", "Bearer tok").query({ id }).expect(302);
      const location = new URL(res.headers.location);
      expect(location.searchParams.get("access_token")).toBe("tok");
      expect(new URL(location.searchParams.get("url")).searchParams.get("access_token")).toBe("tok");
    });

    it("refuses an L0158 view through a connection once a generation is set", async () => {
      const { formApp, taskStorer } = signedInForm();
      const id = await taskStorer.create({ task: L0158_TASK, auth: null });
      // Unset, a connection is carried as today.
      const before = await request(formApp).get("/form").query({ id, connection: "conn-1" }).expect(302);
      expect(new URL(before.headers.location).origin).toBe("https://l0158.test");
      expect(new URL(before.headers.location).searchParams.get("connection")).toBe("conn-1");
      process.env.COMPILE_GENERATION_L0158 = "g1";
      const res = await request(formApp).get("/form").query({ id, connection: "conn-1" }).expect(400);
      expect(res.body.error.message).toMatch(/can't be viewed through a connection/);
    });

    it("treats a malformed generation as unset", async () => {
      process.env.COMPILE_GENERATION_L0158 = "a/b";
      const id = await postTask(L0158_TASK);
      const location = await formLocation({ id });
      expect(location.origin).toBe("https://l0158.test");
      expect(new URL(location.searchParams.get("url")).searchParams.has("generation")).toBe(false);
    });

    it.each([[undefined], ["g1"]])("leaves a non-L0158 task alone (generation %s)", async (generation) => {
      if (generation) process.env.COMPILE_GENERATION_L0158 = generation;
      const id = await postTask(TASK1);
      const location = await formLocation({ id });
      expect(location.origin).toBe("https://l0000.test");
      expect(new URL(location.searchParams.get("url")).searchParams.has("generation")).toBe(false);
    });

    it("names the chain's switch generations on its data url, and nothing when none is set", async () => {
      const id = await postTask(TASK1);
      const dataUrl = async () => new URL((await formLocation({ id })).searchParams.get("url"));
      const savedGeneration = process.env.COMPILE_GENERATION_L0000;
      try {
        delete process.env.COMPILE_GENERATION_L0000;
        expect((await dataUrl()).searchParams.has("generations")).toBe(false);
        process.env.COMPILE_GENERATION_L0000 = "rust-1";
        expect((await dataUrl()).searchParams.get("generations")).toBe("@L0000=rust-1");
      } finally {
        if (savedGeneration === undefined) delete process.env.COMPILE_GENERATION_L0000;
        else process.env.COMPILE_GENERATION_L0000 = savedGeneration;
      }
    });

    it("leaves a chain with a non-L0158 stage on its head's form", async () => {
      process.env.COMPILE_GENERATION_L0158 = "g1";
      const { taskStorer } = createStorers();
      const id = taskStorer.appendIds(await postTask(L0158_TASK), await postTask(TASK1));
      const location = await formLocation({ id });
      expect(location.origin).toBe("https://l0158.test");
      expect(new URL(location.searchParams.get("url")).searchParams.has("generation")).toBe(false);
    });

    // GET /form/origin resolves through the same path as the redirect, so a
    // host that trusts it trusts the View's actual host.
    const originOf = async (target, query) => {
      const res = await request(target).get("/form/origin").query(query).expect(200);
      return res.body.data.origin;
    };

    it("names L0176's origin for an L0158 task once a generation is set, as the redirect does", async () => {
      const id = await postTask(L0158_TASK);
      expect(await originOf(app, { id })).toBe("https://l0158.test");
      process.env.COMPILE_GENERATION_L0158 = "g1";
      expect(await originOf(app, { id })).toBe("https://l0176.test");
      expect(await originOf(app, { id })).toBe((await formLocation({ id })).origin);
    });

    it("resolves the viewer's host through a connection, and refuses what /form refuses", async () => {
      const { formApp, taskStorer, getBaseUrlForLanguage } = signedInForm();
      const id = await taskStorer.create({ task: L0158_TASK, auth: null });
      const redirect = await request(formApp).get("/form").query({ id, connection: "conn-1" }).expect(302);
      expect(await originOf(formApp, { id, connection: "conn-1" })).toBe(new URL(redirect.headers.location).origin);
      // The viewer's uid, so a language override applies to the origin too.
      expect(getBaseUrlForLanguage).toHaveBeenLastCalledWith("L0158", { uid: "u1" });
      process.env.COMPILE_GENERATION_L0158 = "g1";
      const res = await request(formApp).get("/form/origin").query({ id, connection: "conn-1" }).expect(400);
      expect(res.body.error.message).toMatch(/can't be viewed through a connection/);
    });

    it("names only an origin, not the base url's path", async () => {
      const { taskStorer } = createStorers();
      const pingLang = jest.fn(async () => true);
      const getBaseUrlForLanguage = jest.fn(async () => "https://lang.test/some/path");
      const formApp = express();
      formApp.use((req, _res, next) => {
        /** @type {any} */ (req).auth = { token: "tok", uid: "u1", context: { uid: "u1" } };
        next();
      });
      formApp.use("/form", buildFormRouter({ pingLang, getBaseUrlForLanguage })({ taskStorer }));
      const id = await taskStorer.create({ task: TASK1, auth: null });
      expect(await originOf(formApp, { id })).toBe("https://lang.test");
    });
  });
});
