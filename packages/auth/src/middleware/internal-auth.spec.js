// Characterization tests: these pin the behavior of middleware/internal-auth.js
// (written before the TypeScript migration), not a judgment of it. Without a
// registry (I5) every internal route behaves as before; the registry's
// per-route authorization is tested at the end.
import { jest } from "@jest/globals";
import { createHttpApp } from "@graffiticode/common/http";
import { parseInstallationRegistry } from "@graffiticode/common/installations";
import { INTERNAL_ROUTES, loadInstallationCredentials } from "@graffiticode/common/installation-auth";
import request from "supertest";
import { buildInternalAuth, defaultInternalAuth } from "./internal-auth.js";

const { requireCleanupAuth } = defaultInternalAuth;
const requireInternalAuth = defaultInternalAuth.requireInternalRoute("linked-emails");

describe("middleware/internal-auth", () => {
  const saved = process.env.INTERNAL_API_KEY;
  let app;
  let errorSpy;
  beforeEach(() => {
    errorSpy = jest.spyOn(console, "error").mockImplementation(() => {});
    app = createHttpApp(app => {
      app.get("/internal", requireInternalAuth, (req, res) => res.json({ reached: true }));
    });
  });

  afterEach(() => {
    if (saved === undefined) delete process.env.INTERNAL_API_KEY;
    else process.env.INTERNAL_API_KEY = saved;
    errorSpy.mockRestore();
  });

  it("answers 500 with its own body when INTERNAL_API_KEY is not configured", async () => {
    delete process.env.INTERNAL_API_KEY;
    const res = await request(app).get("/internal").set("X-Internal-API-Key", "anything");
    expect(res.status).toBe(500);
    expect(res.body).toEqual({ status: "error", error: { message: "Internal API key not configured" } });
    expect(errorSpy).toHaveBeenCalledWith("INTERNAL_API_KEY not configured");
  });

  it("treats an empty INTERNAL_API_KEY as not configured", async () => {
    process.env.INTERNAL_API_KEY = "";
    const res = await request(app).get("/internal").set("X-Internal-API-Key", "");
    expect(res.status).toBe(500);
  });

  it("rejects a missing key with 403 through the app error handler", async () => {
    process.env.INTERNAL_API_KEY = "secret";
    const res = await request(app).get("/internal");
    expect(res.status).toBe(403);
    // `category` (spec FAIL-01, W3) and the public fields (error handling PR
    // 2b, requestRef naming this request) are the reviewed additions to this
    // body; it is never cached.
    expect(res.body).toEqual({ status: "error", error: { code: 403, message: "Invalid internal API key", category: "permission", version: 1, recovery: { action: "none", operation: null }, requestRef: res.headers["x-request-id"] }, data: null });
    expect(res.headers["cache-control"]).toBe("no-store");
  });

  it("rejects a wrong key, compared exactly", async () => {
    process.env.INTERNAL_API_KEY = "secret";
    for (const key of ["wrong", "SECRET", "secretx", "Bearer secret"]) {
      const res = await request(app).get("/internal").set("X-Internal-API-Key", key);
      expect(res.status).toBe(403);
    }
  });

  it("sees header values with surrounding whitespace already trimmed by HTTP parsing", async () => {
    process.env.INTERNAL_API_KEY = "secret";
    for (const key of ["secret ", " secret"]) {
      const res = await request(app).get("/internal").set("X-Internal-API-Key", key);
      expect(res.status).toBe(200);
    }
  });

  it("passes the matching key through", async () => {
    process.env.INTERNAL_API_KEY = "secret";
    const res = await request(app).get("/internal").set("X-Internal-API-Key", "secret");
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ reached: true });
  });
});

describe("middleware/internal-auth rotation: INTERNAL_API_KEY_PREVIOUS (2026-10-24)", () => {
  const saved = { current: process.env.INTERNAL_API_KEY, previous: process.env.INTERNAL_API_KEY_PREVIOUS };
  let app;
  let errorSpy;
  beforeEach(() => {
    errorSpy = jest.spyOn(console, "error").mockImplementation(() => {});
    app = createHttpApp(app => {
      app.get("/internal", requireInternalAuth, (req, res) => res.json({ reached: true }));
    });
  });
  afterEach(() => {
    for (const [name, value] of [["INTERNAL_API_KEY", saved.current], ["INTERNAL_API_KEY_PREVIOUS", saved.previous]]) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    errorSpy.mockRestore();
  });
  const status = async key => (await request(app).get("/internal").set("X-Internal-API-Key", key)).status;

  it("accepts the current key and the previous key while both are set", async () => {
    process.env.INTERNAL_API_KEY = "new-key";
    process.env.INTERNAL_API_KEY_PREVIOUS = "old-key";
    expect(await status("new-key")).toBe(200);
    expect(await status("old-key")).toBe(200);
  });

  it("refuses any other key, including near misses of either", async () => {
    process.env.INTERNAL_API_KEY = "new-key";
    process.env.INTERNAL_API_KEY_PREVIOUS = "old-key";
    for (const key of ["", "new", "old-key2", "NEW-KEY", "new-keyold-key"]) {
      expect(await status(key)).toBe(403);
    }
  });

  it("refuses the old key once the previous key is removed", async () => {
    process.env.INTERNAL_API_KEY = "new-key";
    delete process.env.INTERNAL_API_KEY_PREVIOUS;
    expect(await status("old-key")).toBe(403);
    expect(await status("new-key")).toBe(200);
  });

  it("ignores an empty previous key rather than accepting an empty header", async () => {
    process.env.INTERNAL_API_KEY = "new-key";
    process.env.INTERNAL_API_KEY_PREVIOUS = "";
    expect((await request(app).get("/internal")).status).toBe(403);
  });

  it("still fails closed when only the previous key is set", async () => {
    delete process.env.INTERNAL_API_KEY;
    process.env.INTERNAL_API_KEY_PREVIOUS = "old-key";
    expect(await status("old-key")).toBe(500);
  });
});

describe("middleware/internal-auth requireCleanupAuth (2026-10-21)", () => {
  const saved = { internal: process.env.INTERNAL_API_KEY, cleanup: process.env.CLEANUP_API_KEY };
  let app;
  let errorSpy;
  beforeEach(() => {
    errorSpy = jest.spyOn(console, "error").mockImplementation(() => {});
    process.env.INTERNAL_API_KEY = "internal-key";
    process.env.CLEANUP_API_KEY = "cleanup-key";
    app = createHttpApp(app => {
      app.post("/clean", requireCleanupAuth, (req, res) => res.json({ reached: true }));
      app.post("/internal", requireInternalAuth, (req, res) => res.json({ reached: true }));
    });
  });
  afterEach(() => {
    for (const [k, v] of [["INTERNAL_API_KEY", saved.internal], ["CLEANUP_API_KEY", saved.cleanup]]) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
    errorSpy.mockRestore();
  });

  it("accepts the cleanup key on the cleanup route", async () => {
    const res = await request(app).post("/clean").set("X-Cleanup-API-Key", "cleanup-key");
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ reached: true });
  });

  it("refuses a wrong cleanup key, including one of another length", async () => {
    for (const key of ["cleanup-kez", "x", "cleanup-key-and-more"]) {
      expect((await request(app).post("/clean").set("X-Cleanup-API-Key", key)).status).toBe(403);
    }
  });

  it("refuses the internal key sent as the cleanup key", async () => {
    expect((await request(app).post("/clean").set("X-Cleanup-API-Key", "internal-key")).status).toBe(403);
  });

  it("answers 500 when a cleanup key is sent but CLEANUP_API_KEY isn't configured", async () => {
    delete process.env.CLEANUP_API_KEY;
    const res = await request(app).post("/clean").set("X-Cleanup-API-Key", "cleanup-key");
    expect(res.status).toBe(500);
    expect(errorSpy).toHaveBeenCalledWith("CLEANUP_API_KEY not configured");
  });

  it("falls back to the internal key when no cleanup key is sent", async () => {
    expect((await request(app).post("/clean").set("X-Internal-API-Key", "internal-key")).status).toBe(200);
    expect((await request(app).post("/clean").set("X-Internal-API-Key", "wrong")).status).toBe(403);
    expect((await request(app).post("/clean")).status).toBe(403);
  });

  it("doesn't open any other internal route: the cleanup key isn't the internal key", async () => {
    expect((await request(app).post("/internal").set("X-Cleanup-API-Key", "cleanup-key")).status).toBe(403);
    expect((await request(app).post("/internal").set("X-Internal-API-Key", "cleanup-key")).status).toBe(403);
  });
});

describe("middleware/internal-auth without a registry: every route is Graffiticode's, as before (I5)", () => {
  const saved = process.env.INTERNAL_API_KEY;
  afterEach(() => { if (saved === undefined) delete process.env.INTERNAL_API_KEY; else process.env.INTERNAL_API_KEY = saved; });

  it("lets the internal key reach every internal route", async () => {
    process.env.INTERNAL_API_KEY = "secret";
    const app = createHttpApp(a => {
      for (const route of Object.keys(INTERNAL_ROUTES)) a.get(`/${route}`, defaultInternalAuth.requireInternalRoute(route), (req, res) => res.json({ installation: /** @type {any} */ (req).internalInstallation }));
    });
    for (const route of Object.keys(INTERNAL_ROUTES)) {
      const res = await request(app).get(`/${route}`).set("X-Internal-API-Key", "secret");
      expect([route, res.status, res.body.installation]).toEqual([route, 200, "graffiticode"]);
    }
  });

  it("refuses a route id it doesn't know, when the route is built", () => {
    expect(() => defaultInternalAuth.requireInternalRoute("oauth-everything")).toThrow(/unknown internal route/);
  });
});

// I5, with the registry: whose key, and which routes it reaches.
describe("middleware/internal-auth with the installation registry (I5)", () => {
  const entry = (id, n, extra = {}) => ({
    id,
    callers: {},
    itemAuthority: { url: `https://console.${id}.example/a`, audience: `https://console.${id}.example` },
    actAsSecret: `${id}-act-as:${n}`,
    internalKey: `${id}-internal:${n}`,
    ...extra,
  });
  const values = {
    "graffiticode-act-as:2": "g".repeat(32),
    "graffiticode-internal:2": "gc-key-current",
    "graffiticode-internal:1": "gc-key-previous",
    "artcompiler-act-as:1": "a".repeat(32),
    "artcompiler-internal:1": "b-key",
    "granted-act-as:1": "c".repeat(32),
    "granted-internal:1": "c-key",
  };
  const installationsOf = installations => {
    const registry = parseInstallationRegistry({ revision: 2, installations });
    return { registry, credentials: loadInstallationCredentials(registry, ref => values[ref]) };
  };
  const installations = installationsOf([
    entry("graffiticode", 2, { internalKeyPrevious: "graffiticode-internal:1", internalRoutes: ["linked-emails", "authenticate-exists"] }),
    entry("artcompiler", 1),
    entry("granted", 1, { internalRoutes: ["linked-emails"] }),
  ]);
  const saved = { internal: process.env.INTERNAL_API_KEY, cleanup: process.env.CLEANUP_API_KEY };
  let app;
  let errorSpy;
  beforeEach(() => {
    errorSpy = jest.spyOn(console, "error").mockImplementation(() => {});
    // The environment's keys are not the registry's, and are never read with one.
    process.env.INTERNAL_API_KEY = "env-key";
    const auth = buildInternalAuth({ installations, env: { CLEANUP_API_KEY: "cleanup-key", INTERNAL_API_KEY: "env-key" } });
    app = createHttpApp(a => {
      for (const route of Object.keys(INTERNAL_ROUTES)) a.get(`/${route}`, auth.requireInternalRoute(route), (req, res) => res.json({ installation: /** @type {any} */ (req).internalInstallation }));
      a.post("/clean", auth.requireCleanupAuth, (req, res) => res.json({ reached: true }));
    });
  });
  afterEach(() => {
    for (const [k, v] of [["INTERNAL_API_KEY", saved.internal], ["CLEANUP_API_KEY", saved.cleanup]]) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
    errorSpy.mockRestore();
  });
  const get = (route, key) => request(app).get(`/${route}`).set("X-Internal-API-Key", key);
  const GC_ONLY = Object.keys(INTERNAL_ROUTES).filter(r => INTERNAL_ROUTES[r] === "graffiticode-only");

  it("Graffiticode's key still reaches every route it reaches today, the cleanup fallback included", async () => {
    for (const route of Object.keys(INTERNAL_ROUTES)) {
      const res = await get(route, "gc-key-current");
      expect([route, res.status, res.body.installation]).toEqual([route, 200, "graffiticode"]);
    }
    expect((await request(app).post("/clean").set("X-Internal-API-Key", "gc-key-current")).status).toBe(200);
  });

  it("another installation's key is refused by every Graffiticode-only route, as a wrong key is", async () => {
    expect(GC_ONLY).toEqual(["oauth-tokens", "oauth-clients", "oauth-pending", "oauth-codes", "oauth-migration", "refresh-tokens-cleanup", "certs-rotate"]);
    for (const route of GC_ONLY) {
      const refused = await get(route, "b-key");
      const wrong = await get(route, "no-such-key");
      expect([route, refused.status, refused.body.error.message]).toEqual([route, 403, "Invalid internal API key"]);
      expect(wrong.status).toBe(403);
      expect(refused.body.error.message).toBe(wrong.body.error.message);
    }
    expect((await request(app).post("/clean").set("X-Internal-API-Key", "b-key")).status).toBe(403);
  });

  it("a grantable route admits an installation only when its entry grants it", async () => {
    expect((await get("linked-emails", "b-key")).status).toBe(403);
    expect((await get("authenticate-exists", "b-key")).status).toBe(403);
    const granted = await get("linked-emails", "c-key");
    expect([granted.status, granted.body.installation]).toEqual([200, "granted"]);
    expect((await get("authenticate-exists", "c-key")).status).toBe(403);
  });

  it("during a rotation both of Graffiticode's keys work; the environment's key is never read", async () => {
    expect((await get("oauth-tokens", "gc-key-previous")).status).toBe(200);
    expect((await get("oauth-tokens", "env-key")).status).toBe(403);
    const rotated = installationsOf([entry("graffiticode", 2, { internalRoutes: ["linked-emails", "authenticate-exists"] })]);
    const after = buildInternalAuth({ installations: rotated, env: {} });
    const app2 = createHttpApp(a => a.get("/t", after.requireInternalRoute("oauth-tokens"), (req, res) => res.json({})));
    expect((await request(app2).get("/t").set("X-Internal-API-Key", "gc-key-previous")).status).toBe(403);
    expect((await request(app2).get("/t").set("X-Internal-API-Key", "gc-key-current")).status).toBe(200);
  });

  it("the cleanup route judges a cleanup header alone: an invalid one fails beside a valid internal key", async () => {
    expect((await request(app).post("/clean").set("X-Cleanup-API-Key", "cleanup-key")).status).toBe(200);
    expect((await request(app).post("/clean").set("X-Cleanup-API-Key", "wrong").set("X-Internal-API-Key", "gc-key-current")).status).toBe(403);
    expect((await request(app).post("/clean")).status).toBe(403);
  });

  it("a registry whose Graffiticode entry grants no routes refuses its key on them (why revision 2 grants both)", async () => {
    const bare = buildInternalAuth({ installations: installationsOf([entry("graffiticode", 2)]), env: {} });
    const app3 = createHttpApp(a => a.get("/le", bare.requireInternalRoute("linked-emails"), (req, res) => res.json({})));
    expect((await request(app3).get("/le").set("X-Internal-API-Key", "gc-key-current")).status).toBe(403);
  });
});
