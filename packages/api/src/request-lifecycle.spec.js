// B1 correlation (request-lifecycle.js): the entry-time snapshot, the one
// terminal line, and the identity line that shares the snapshot. No storage.
import { EventEmitter } from "node:events";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import express from "express";
import request from "supertest";
import { requestContextMiddleware, runInRequestContext } from "@graffiticode/common/request-context";
import { GRAFFITICODE, parseInstallationRegistry } from "@graffiticode/common/installations";
import { API_AUDIENCE, buildInstallationIdentity } from "./installation.js";
import { buildIdentityTelemetry } from "./identity-telemetry.js";
import { ATTEMPT_HEADER, MAX_DURATION_MS, attemptLabel, buildRequestLifecycle, requestSnapshot, statusClass } from "./request-lifecycle.js";
import { buildHttpHandler } from "./routes/utils.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const SA = name => `${name}@example.iam.gserviceaccount.com`;
const REGISTRY = parseInstallationRegistry({
  revision: 2,
  installations: [{
    id: GRAFFITICODE,
    callers: { api: { [SA("console-run")]: { role: "frontend" } }, policy: { [SA("gc-console")]: { role: "console" } } },
    itemAuthority: { url: "https://console.gc.example/item-authority", audience: "https://console.gc.example" },
    actAsSecret: "gc-act-as:1",
    internalKey: "gc-internal-key:1",
  }],
});
const verifyIdToken = async (token, audience) => {
  const [email, aud, verified] = String(token).split("|");
  if (!email || aud !== audience) throw new Error("Wrong recipient");
  // eslint-disable-next-line camelcase -- Google's claim name
  return { email, email_verified: verified === "true" };
};
const identity = email => `${email}|${API_AUDIENCE}|true`;
const ENV = { INSTALLATION_IDENTITY_LENIENT: "1" };
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const KEY = "AbCdEfGhIjKlMnOpQrStU_";
const KEY2 = "zyxwvutsrqponmlkjihg-0";

// The request-context, lifecycle and identity middleware in app.js's order,
// with a route that reports what the request was allowed to do.
/** @param {object[]} lines @param {{ lifecycleLog?: (line: string) => void }} [opts] */
const appWith = (lines, { lifecycleLog } = {}) => {
  const log = line => lines.push(JSON.parse(line));
  const telemetry = buildIdentityTelemetry({ env: ENV, log, snapshotOf: requestSnapshot });
  const id = buildInstallationIdentity({ registry: REGISTRY, env: ENV, verifyIdToken, log: () => {}, telemetry });
  const app = express();
  app.use(requestContextMiddleware);
  app.use(buildRequestLifecycle({ log: lifecycleLog ?? log }));
  app.use(buildHttpHandler(id.middleware));
  const answer = (req, res) => res.json({ installation: req.installation.installation, identity: req.installation.identity });
  for (const path of ["/data", "/form", "/compile"]) {
    app.get(path, answer);
    app.post(path, answer);
  }
  app.get("/redirect", (_req, res) => res.redirect("/elsewhere"));
  return app;
};
const byEvent = (lines, event) => lines.filter(l => l.event === event);
// A terminal line is written on the response's finish, which can follow the
// client's receipt by a tick.
const settle = () => new Promise(resolve => setImmediate(resolve));

describe("attempt key labels", () => {
  it("takes exactly one 22-character base64url header, and labels anything else", () => {
    expect(attemptLabel([ATTEMPT_HEADER, KEY])).toBe(KEY);
    expect(attemptLabel(["x-graffiticode-attempt-id", KEY])).toBe(KEY);
    expect(attemptLabel([])).toBe("none");
    expect(attemptLabel(undefined)).toBe("none");
    expect(attemptLabel(["Other", KEY])).toBe("none");
    for (const bad of ["", "short", KEY + "x", KEY.slice(0, 21), "AbCdEfGhIjKlMnOpQrSt+/", "AbCdEfGhIjKlMnOpQrStU=", "ÄbCdEfGhIjKlMnOpQrStU_", `${KEY} `, "x".repeat(4096)]) {
      expect(attemptLabel([ATTEMPT_HEADER, bad])).toBe("malformed");
    }
    expect(attemptLabel([ATTEMPT_HEADER, KEY, ATTEMPT_HEADER, KEY])).toBe("malformed");
    expect(attemptLabel([ATTEMPT_HEADER, KEY, "x-graffiticode-attempt-id", KEY2])).toBe("malformed");
  });
  it("classes statuses, and anything that is not one is none", () => {
    expect([200, 204, 302, 404, 502, 599].map(statusClass)).toEqual(["2xx", "2xx", "3xx", "4xx", "5xx", "5xx"]);
    expect([undefined, 0, 100, 600, 200.5, "200"].map(statusClass)).toEqual(["none", "none", "none", "none", "none", "none"]);
  });
});

describe("request lifecycle in the api's middleware order", () => {
  it("joins the identity line and the one terminal line by the request's own id and the caller's key", async () => {
    const lines = [];
    const res = await request(appWith(lines)).get("/data?id=abc&access_token=secret").set(ATTEMPT_HEADER, KEY).set("X-Caller-Identity", identity(SA("console-run")));
    await settle();
    expect(res.status).toBe(200);
    const q = res.headers["x-request-id"];
    expect(q).toMatch(UUID_RE);
    const [idLine] = byEvent(lines, "installation-identity");
    expect(idLine).toEqual({ event: "installation-identity", outcome: "verified", route: "data", installation: GRAFFITICODE, lenient: true, caller: SA("console-run"), requestId: q, attempt: KEY });
    expect(byEvent(lines, "request-lifecycle")).toEqual([{ event: "request-lifecycle", requestId: q, attempt: KEY, route: "data", status: "2xx", outcome: "finished", durationMs: expect.any(Number) }]);
    expect(JSON.stringify(lines)).not.toMatch(/secret|abc|access_token/);
  });

  it("writes no terminal line without the header, and labels the identity line none", async () => {
    const lines = [];
    const res = await request(appWith(lines)).get("/data");
    await settle();
    expect(byEvent(lines, "request-lifecycle")).toEqual([]);
    expect(byEvent(lines, "installation-identity")).toEqual([expect.objectContaining({ requestId: res.headers["x-request-id"], attempt: "none" })]);
  });

  it("labels a malformed or repeated key, and never logs its text", async () => {
    for (const set of [r => r.set(ATTEMPT_HEADER, "not-a-key"), r => r.set(ATTEMPT_HEADER, [KEY, KEY2]), r => r.set(ATTEMPT_HEADER, "Bearer eyJhbGciOi.secret")]) {
      const lines = [];
      const res = await set(request(appWith(lines)).get("/form"));
      await settle();
      expect(byEvent(lines, "installation-identity")).toEqual([expect.objectContaining({ attempt: "malformed", requestId: res.headers["x-request-id"] })]);
      expect(byEvent(lines, "request-lifecycle")).toEqual([expect.objectContaining({ attempt: "malformed", route: "form", status: "2xx", outcome: "finished" })]);
      expect(JSON.stringify(lines)).not.toMatch(/not-a-key|Bearer|secret|AbCdEf|zyxwv/);
    }
  });

  it("never changes what a request is allowed to do: the same answers with a valid, forged or no key", async () => {
    const cases = [
      r => r,
      r => r.set("X-Caller-Identity", identity(SA("console-run"))),
      r => r.set("X-Caller-Identity", identity(SA("stranger"))),
      r => r.set("X-Caller-Identity", "garbage"),
    ];
    for (const kase of cases) {
      const answers = [];
      for (const key of [null, KEY, "forged!", KEY2]) {
        const lines = [];
        let r = kase(request(appWith(lines)).post("/compile").send({ id: "x" }));
        if (key) r = r.set(ATTEMPT_HEADER, key);
        const res = await r;
        // An error body's requestRef names its own request: checked, then set aside.
        const text = JSON.stringify(res.body ?? null);
        const refs = [...text.matchAll(/"requestRef":"([^"]*)"/g)].map(m => m[1]);
        expect(refs.every(ref => ref === res.headers["x-request-id"])).toBe(true);
        answers.push({ status: res.status, body: text.replace(/"requestRef":"[^"]*"/g, "\"requestRef\":\"<own>\"") });
      }
      expect(answers).toEqual(answers.map(() => answers[0]));
    }
  });

  it("writes a terminal line for a refused request, with its status class and no identity line", async () => {
    const lines = [];
    const res = await request(appWith(lines)).get("/data").set(ATTEMPT_HEADER, KEY).set("X-Caller-Identity", identity(SA("stranger")));
    await settle();
    expect(res.status).toBe(401);
    expect(byEvent(lines, "installation-identity")).toEqual([]);
    expect(byEvent(lines, "request-lifecycle")).toEqual([expect.objectContaining({ requestId: res.headers["x-request-id"], attempt: KEY, status: "4xx", outcome: "finished" })]);
  });

  it("records a redirect as 3xx: the line says what the api answered", async () => {
    const lines = [];
    await request(appWith(lines)).get("/redirect").set(ATTEMPT_HEADER, KEY).redirects(0);
    await settle();
    expect(byEvent(lines, "request-lifecycle")).toEqual([expect.objectContaining({ route: "other", status: "3xx", outcome: "finished" })]);
  });

  it("records a client that hangs up before the answer as closed-before-finish, once", async () => {
    const lines = [];
    let reached;
    const atRoute = new Promise(resolve => { reached = resolve; });
    const app = express();
    app.use(requestContextMiddleware);
    app.use(buildRequestLifecycle({ log: l => lines.push(JSON.parse(l)) }));
    app.get("/data", () => reached());
    const server = app.listen(0, "127.0.0.1");
    await new Promise(resolve => server.once("listening", resolve));
    const { port } = /** @type {import("node:net").AddressInfo} */ (server.address());
    const ac = new AbortController();
    const pending = fetch(`http://127.0.0.1:${port}/data`, { headers: { [ATTEMPT_HEADER]: KEY }, signal: ac.signal }).catch(() => null);
    await atRoute;
    ac.abort();
    await pending;
    for (let i = 0; i < 50 && lines.length === 0; i++) await new Promise(resolve => setTimeout(resolve, 10));
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    expect(lines).toEqual([expect.objectContaining({ attempt: KEY, status: "none", outcome: "closed-before-finish" })]);
  });

  it("a logging failure is never the request's failure", async () => {
    const lines = [];
    const res = await request(appWith(lines, { lifecycleLog: () => { throw new Error("log down"); } })).get("/data").set(ATTEMPT_HEADER, KEY);
    expect(res.status).toBe(200);
  });
});

describe("the entry-time snapshot", () => {
  // A fake request and response: the snapshot needs no server.
  const fakeReq = headers => ({ rawHeaders: headers, path: "/data" });
  const fakeRes = () => Object.assign(new EventEmitter(), { headersSent: true, statusCode: 200, errored: null });

  it("is taken once, frozen, and used by a terminal event emitted in another request's context or none", () => {
    const lines = [];
    const mw = buildRequestLifecycle({ log: l => lines.push(JSON.parse(l)) });
    const req1 = fakeReq([ATTEMPT_HEADER, KEY]);
    const res1 = fakeRes();
    const req2 = fakeReq([ATTEMPT_HEADER, KEY2]);
    const res2 = fakeRes();
    runInRequestContext(req1, () => mw(req1, res1, () => {}));
    runInRequestContext(req2, () => mw(req2, res2, () => {}));
    const snap1 = requestSnapshot(req1);
    const snap2 = requestSnapshot(req2);
    expect(Object.isFrozen(snap1)).toBe(true);
    expect(snap1.requestId).toMatch(UUID_RE);
    expect(snap1.requestId).not.toBe(snap2.requestId);
    // Request 1's finish emitted inside request 2's context, then request 2's outside any.
    runInRequestContext(req2, () => res1.emit("finish"));
    res2.emit("finish");
    expect(lines).toEqual([
      expect.objectContaining({ requestId: snap1.requestId, attempt: KEY }),
      expect.objectContaining({ requestId: snap2.requestId, attempt: KEY2 }),
    ]);
  });

  it("writes exactly one terminal line, whichever events follow", () => {
    const cases = [
      { events: ["finish", "close"], errored: false, outcome: "finished" },
      { events: ["close", "finish"], errored: false, outcome: "closed-before-finish" },
      { events: ["close", "finish"], errored: true, outcome: "error" },
      { events: ["finish", "close", "finish"], errored: true, outcome: "finished" },
    ];
    for (const { events, errored, outcome } of cases) {
      const lines = [];
      const mw = buildRequestLifecycle({ log: l => lines.push(JSON.parse(l)) });
      const req = fakeReq([ATTEMPT_HEADER, KEY]);
      const res = fakeRes();
      runInRequestContext(req, () => mw(req, res, () => {}));
      expect(res.listenerCount("error")).toBe(0);
      if (errored) res.errored = new Error("x");
      for (const e of events) res.emit(e);
      expect(lines).toEqual([expect.objectContaining({ outcome })]);
      expect(res.listenerCount("finish") + res.listenerCount("close")).toBe(0);
    }
  });

  it("never throws from a terminal event when logging fails", () => {
    const mw = buildRequestLifecycle({ log: () => { throw new Error("log down"); } });
    const req = fakeReq([ATTEMPT_HEADER, KEY]);
    const res = fakeRes();
    mw(req, res, () => {});
    expect(() => res.emit("finish")).not.toThrow();
  });

  it("caps the duration, and labels a missing request id none", () => {
    const lines = [];
    let t = 0;
    const mw = buildRequestLifecycle({ log: l => lines.push(JSON.parse(l)), now: () => t });
    const req = fakeReq([ATTEMPT_HEADER, KEY]);
    const res = fakeRes();
    mw(req, res, () => {}); // outside any request context
    t = MAX_DURATION_MS * 5;
    res.emit("finish");
    expect(lines).toEqual([expect.objectContaining({ requestId: "none", durationMs: MAX_DURATION_MS })]);
  });

  it("goes on without a snapshot when one cannot be taken", () => {
    const mw = buildRequestLifecycle({ log: () => {} });
    let called = false;
    const req = { get rawHeaders() { throw new Error("broken"); }, path: "/data" };
    expect(() => mw(req, fakeRes(), () => { called = true; })).not.toThrow();
    expect(called).toBe(true);
    expect(requestSnapshot(req)).toBe(null);
  });
});

describe("scope", () => {
  const sources = dir => readdirSync(dir).flatMap(name => {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) return sources(p);
    return /\.js$/.test(name) && !/\.spec\.js$/.test(name) ? [p] : [];
  });

  it("app.js mounts the lifecycle immediately after the request context, and gives telemetry its snapshots", () => {
    const app = readFileSync(join(HERE, "app.js"), "utf8");
    const uses = [...app.matchAll(/^\s*app\.use\((.*)\);$/gm)].map(m => m[1]);
    expect(uses.slice(0, 2)).toEqual(["requestContextMiddleware", "buildRequestLifecycle()"]);
    expect(app).toMatch(/buildIdentityTelemetry\(\{ snapshotOf: requestSnapshot \}\)/);
  });

  it("nothing but the lifecycle module reads the attempt header or the snapshot", () => {
    const code = p => readFileSync(p, "utf8").split("\n").filter(l => !/^\s*\/\//.test(l)).join("\n");
    const readers = sources(HERE).filter(p => /attempt-id|ATTEMPT_HEADER|requestSnapshot|attemptLabel/i.test(code(p)));
    expect(readers.map(p => p.slice(HERE.length + 1)).sort()).toEqual(["app.js", "request-lifecycle.js"]);
  });
});
