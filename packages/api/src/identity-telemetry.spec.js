// I4 T1 (docs/i4-rollout-plan.md §2): one bounded line per admitted request.
import express from "express";
import request from "supertest";
import { GRAFFITICODE, parseInstallationRegistry } from "@graffiticode/common/installations";
import { API_AUDIENCE, buildInstallationIdentity } from "./installation.js";
import { agentLabel, buildIdentityTelemetry, identityLine, languageOriginsFromEnv, originLabel, routeClass } from "./identity-telemetry.js";
import { buildHttpHandler } from "./routes/utils.js";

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
// A fake Google verifier: a token is "email|audience|verified".
const verifyIdToken = async (token, audience) => {
  const [email, aud, verified] = String(token).split("|");
  if (!email || aud !== audience) throw new Error("Wrong recipient");
  // eslint-disable-next-line camelcase -- Google's claim name
  return { email, email_verified: verified === "true" };
};
const identity = email => `${email}|${API_AUDIENCE}|true`;
const ENV = { INSTALLATION_IDENTITY_LENIENT: "1", BASE_URL_L0179: "https://l0179.graffiticode.org", BASE_URL_L0176: "https://l0176.graffiticode.org" };

// The identity middleware as app.js mounts it, with telemetry into `lines`,
// and a decision route that reports what the request was allowed to do.
const appWith = lines => {
  const telemetry = buildIdentityTelemetry({ env: ENV, log: line => lines.push(JSON.parse(line)) });
  const id = buildInstallationIdentity({ registry: REGISTRY, env: ENV, verifyIdToken, log: () => {}, telemetry });
  const app = express();
  app.use(buildHttpHandler(id.middleware));
  const answer = (req, res) => res.json({ installation: req.installation.installation, identity: req.installation.identity });
  for (const path of ["/data", "/compile", "/preview/sign", "/form", "/command/x", "/task/:id", "/tasks", "/other"]) {
    app.get(path, answer);
    app.post(path, answer);
  }
  app.use((err, _req, res, _next) => res.status(err.statusCode ?? 500).json({ error: err.message }));
  return app;
};

const HOSTILE = [
  "x".repeat(10_000),
  "graffiticode-app-console", // no version
  "graffiticode-app-console/abc extra/1", // more than one product
  "Graffiticode-App-Console/abc",
  "graffiticode-app-consolé/abc",
  "graffiticode-app-console\n/abc",
  "graffiticode-app-evil/abc",
  "Mozilla/5.0 (Macintosh)",
  "constructor/1",
  "__proto__/1",
];
const HOSTILE_ORIGINS = [
  "https://console.graffiticode.org.example.com",
  "http://console.graffiticode.org",
  "https://console.graffiticode.org:8443",
  "https://console.graffiticode.org/",
  "https://CONSOLE.graffiticode.org",
  "https://l0002.graffiticode.org", // not a configured language
  "https://l0179.graffiticode.org.evil.example",
  "null",
  "constructor",
  "x".repeat(10_000),
];

describe("identity telemetry labels", () => {
  it("maps exactly the four frontend agents, and everything else to unknown", () => {
    expect(agentLabel("graffiticode-app-console/1a2b3c")).toBe("console");
    expect(agentLabel("graffiticode-app-app/1a2b3c")).toBe("app");
    expect(agentLabel("graffiticode-app-mcp/unknown")).toBe("mcp");
    expect(agentLabel("graffiticode-app-openapi/1a2b3c")).toBe("openapi");
    expect(agentLabel(undefined)).toBe("unknown");
    expect(agentLabel("")).toBe("unknown");
    for (const value of HOSTILE) expect(agentLabel(value)).toBe("unknown");
  });

  it("maps exactly the approved origins and configured language sites, and everything else to unknown", () => {
    const languages = languageOriginsFromEnv(ENV);
    expect([...languages].sort()).toEqual(["https://l0176.graffiticode.org", "https://l0179.graffiticode.org"]);
    expect(originLabel("https://console.graffiticode.org", languages)).toBe("console");
    expect(originLabel("https://app.graffiticode.org", languages)).toBe("app");
    expect(originLabel("https://mcp.graffiticode.org", languages)).toBe("mcp");
    expect(originLabel("https://l0179.graffiticode.org", languages)).toBe("language");
    expect(originLabel(undefined, languages)).toBe("none");
    for (const value of HOSTILE_ORIGINS) expect(originLabel(value, languages)).toBe("unknown");
  });

  it("classifies routes by path alone", () => {
    expect(routeClass("/data")).toBe("data");
    expect(routeClass("/compile")).toBe("compile");
    expect(routeClass("/preview/sign")).toBe("sign");
    expect(routeClass("/preview")).toBe("other");
    expect(routeClass("/form")).toBe("form");
    expect(routeClass("/command/abc")).toBe("command");
    expect(routeClass("/task/abc")).toBe("task");
    expect(routeClass("/tasks")).toBe("task");
    expect(routeClass("/datax")).toBe("other");
    expect(routeClass("/lang-overrides")).toBe("other");
  });

  it("puts caller on verified lines only, and agent and origin on absent lines only", () => {
    const verified = identityLine({ found: { installation: GRAFFITICODE, identity: "verified", lenient: true, email: SA("console-run") }, path: "/data", userAgent: "graffiticode-app-console/x", origin: "https://console.graffiticode.org" });
    expect(verified).toEqual({ event: "installation-identity", outcome: "verified", route: "data", installation: GRAFFITICODE, lenient: true, caller: SA("console-run"), requestId: "none", attempt: "none" });
    const absent = identityLine({ found: { installation: GRAFFITICODE, identity: "absent", lenient: true }, path: "/compile", userAgent: "graffiticode-app-mcp/x", origin: undefined });
    expect(absent).toEqual({ event: "installation-identity", outcome: "absent", route: "compile", installation: GRAFFITICODE, lenient: true, agent: "mcp", origin: "none", requestId: "none", attempt: "none" });
  });
});

describe("identity telemetry in the installation middleware", () => {
  it("writes exactly one line per admitted request, for each outcome", async () => {
    const lines = [];
    const app = appWith(lines);
    await request(app).get("/data?id=secret-task-id&access_token=tok").set("User-Agent", "graffiticode-app-console/abc").expect(200);
    expect(lines).toEqual([{ event: "installation-identity", outcome: "absent", route: "data", installation: GRAFFITICODE, lenient: true, agent: "console", origin: "none", requestId: "none", attempt: "none" }]);
    lines.length = 0;
    await request(app).post("/compile").set("X-Caller-Identity", identity(SA("console-run"))).expect(200);
    expect(lines).toEqual([{ event: "installation-identity", outcome: "verified", route: "compile", installation: GRAFFITICODE, lenient: true, caller: SA("console-run"), requestId: "none", attempt: "none" }]);
  });

  it("logs no header text, token, id or query string, whatever the caller sends", async () => {
    const lines = [];
    const app = appWith(lines);
    // A header can't carry a newline over HTTP; the label test covers that value.
    const sendable = HOSTILE.filter(ua => !ua.includes("\n"));
    for (const ua of sendable) {
      for (const origin of HOSTILE_ORIGINS.slice(0, 3)) {
        await request(app).get("/task/secret-task-id?access_token=tok").set("User-Agent", ua).set("Origin", origin).expect(200);
      }
    }
    expect(lines).toHaveLength(sendable.length * 3);
    for (const line of lines) {
      expect(line).toEqual({ event: "installation-identity", outcome: "absent", route: "task", installation: GRAFFITICODE, lenient: true, agent: "unknown", origin: "unknown", requestId: "none", attempt: "none" });
      const text = JSON.stringify(line);
      expect(text).not.toMatch(/secret-task-id|tok|example|evil|Mozilla|xxxx/);
    }
  });

  it("is evidence only: the request's identity is the same whatever User-Agent and Origin say", async () => {
    const lines = [];
    const app = appWith(lines);
    const headerSets = [
      {},
      { "User-Agent": "graffiticode-app-console/abc", Origin: "https://console.graffiticode.org" },
      { "User-Agent": "graffiticode-app-evil/abc", Origin: "https://evil.example" },
    ];
    for (const headers of headerSets) {
      expect((await request(app).get("/data").set(headers)).body).toEqual({ installation: GRAFFITICODE, identity: "absent" });
      expect((await request(app).get("/data").set(headers).set("X-Caller-Identity", identity(SA("console-run")))).body).toEqual({ installation: GRAFFITICODE, identity: "verified" });
      // An unregistered caller is refused, labels or not.
      expect((await request(app).get("/data").set(headers).set("X-Caller-Identity", identity(SA("stranger")))).status).toBe(401);
    }
  });

  it("writes nothing for a refusal: those stay as they were", async () => {
    const lines = [];
    const refusals = [];
    const telemetry = buildIdentityTelemetry({ env: ENV, log: line => lines.push(line) });
    const id = buildInstallationIdentity({ registry: REGISTRY, env: ENV, verifyIdToken, log: line => refusals.push(line), telemetry });
    const app = express();
    app.use(buildHttpHandler(id.middleware));
    app.get("/data", (_req, res) => res.json({}));
    await request(app).get("/data").set("X-Caller-Identity", identity(SA("stranger"))).expect(401);
    expect(lines).toEqual([]);
  });

  it("never fails a request when logging throws", async () => {
    const telemetry = buildIdentityTelemetry({ env: ENV, log: () => { throw new Error("log down"); } });
    const id = buildInstallationIdentity({ registry: REGISTRY, env: ENV, verifyIdToken, log: () => {}, telemetry });
    const app = express();
    app.use(buildHttpHandler(id.middleware));
    app.get("/data", (_req, res) => res.json({ ok: true }));
    expect((await request(app).get("/data")).body).toEqual({ ok: true });
  });
});
