// I4 attestation evidence (docs/i4-rollout-plan.md §2, T1): one structured
// line per request the installation middleware admits, saying whether its
// service identity was verified or absent.
//
//   { event: "installation-identity", outcome: "verified" | "absent", route,
//     installation, lenient,
//     caller,          verified only: the registered service account's email
//     agent, origin,   absent only: fixed labels, never header text
//     requestId,       B1 correlation: this request's id (X-Request-Id)
//     attempt }        B1: the caller's validated attempt key, or "none" / "malformed"
//
// requestId and attempt come from the request's entry-time snapshot
// (request-lifecycle.js), never the async context when the line is written.
// Without a snapshot both are "none".
//
// Refusals are logged where they happen (installation.js); this module never
// sees them.
//
// Bounded labels. User-Agent and Origin are set by the caller, so no text from
// either is ever logged: each is matched exactly against a fixed table and
// anything else is "unknown". The labels record what a request claimed, not
// who sent it. They are evidence only: nothing in authorization, routing or
// rate limiting reads them.

// The User-Agent product names graffiticode-app's frontends send (T2):
// `graffiticode-app-<service>/<commit>`. Only the name before the "/" is
// matched; the version is never logged.
const AGENT_LABELS = Object.freeze({
  "graffiticode-app-console": "console",
  "graffiticode-app-app": "app",
  "graffiticode-app-mcp": "mcp",
  "graffiticode-app-openapi": "openapi",
});

// The frontends' approved origins: scheme, host and port, exactly.
const FRONTEND_ORIGINS = Object.freeze({
  "https://console.graffiticode.org": "console",
  "https://app.graffiticode.org": "app",
  "https://mcp.graffiticode.org": "mcp",
});

const LANG_ENV_RE = /^BASE_URL_L(\d{4})$/;

// The language sites of the languages the api is configured for
// (`BASE_URL_LNNNN`): `https://lNNNN.graffiticode.org`.
export const languageOriginsFromEnv = (env = process.env) => {
  const origins = new Set();
  for (const key of Object.keys(env)) {
    const m = LANG_ENV_RE.exec(key);
    if (m) origins.add(`https://l${m[1]}.graffiticode.org`);
  }
  return origins;
};

// A whole User-Agent header, or nothing, to a fixed label.
export const agentLabel = value => {
  if (typeof value !== "string" || value === "") return "unknown";
  const slash = value.indexOf("/");
  // Exactly one product: `<name>/<version>` with no further tokens.
  if (slash <= 0 || /\s/.test(value)) return "unknown";
  const name = value.slice(0, slash);
  return Object.hasOwn(AGENT_LABELS, name) ? AGENT_LABELS[name] : "unknown";
};

// A whole Origin header to a fixed label. No header is "none".
export const originLabel = (value, languageOrigins = new Set()) => {
  if (value === undefined || value === null || value === "") return "none";
  if (typeof value !== "string") return "unknown";
  if (Object.hasOwn(FRONTEND_ORIGINS, value)) return FRONTEND_ORIGINS[value];
  if (languageOrigins.has(value)) return "language";
  return "unknown";
};

// A request's route class, from its path alone: never the path itself, so no
// id or token reaches the log.
export const routeClass = path => {
  if (typeof path !== "string") return "other";
  const first = path.split("?")[0];
  if (first === "/data" || first.startsWith("/data/")) return "data";
  if (first === "/compile" || first.startsWith("/compile/")) return "compile";
  if (first === "/preview/sign") return "sign";
  if (first === "/form" || first.startsWith("/form/")) return "form";
  if (first === "/command" || first.startsWith("/command/")) return "command";
  if (first === "/task" || first === "/tasks" || first.startsWith("/task/") || first.startsWith("/tasks/")) return "task";
  return "other";
};

// The line for one admitted request. `found` is the middleware's context:
// { installation, identity: "verified" | "absent", lenient, email? }.
export const identityLine = ({ found, path, userAgent, origin, languageOrigins = new Set(), snapshot = null }) => {
  const line = {
    event: "installation-identity",
    outcome: found.identity === "verified" ? "verified" : "absent",
    route: routeClass(path),
    installation: found.installation,
    lenient: found.lenient === true,
  };
  if (line.outcome === "verified") {
    line.caller = typeof found.email === "string" ? found.email : null;
  } else {
    line.agent = agentLabel(userAgent);
    line.origin = originLabel(origin, languageOrigins);
  }
  line.requestId = typeof snapshot?.requestId === "string" ? snapshot.requestId : "none";
  line.attempt = typeof snapshot?.attempt === "string" ? snapshot.attempt : "none";
  return line;
};

// Writes one line per admitted request. Telemetry never fails a request.
// `snapshotOf(req)` gives the request's entry-time snapshot (app.js passes
// request-lifecycle.js's requestSnapshot).
export const buildIdentityTelemetry = ({ env = process.env, log = line => console.log(line), snapshotOf = _req => null } = {}) => {
  const languageOrigins = languageOriginsFromEnv(env);
  return (req, found) => {
    try {
      log(JSON.stringify(identityLine({
        found,
        path: req.path,
        userAgent: req.get("user-agent"),
        origin: req.get("origin"),
        languageOrigins,
        snapshot: snapshotOf(req),
      })));
    } catch {
      // A logging failure is not the request's failure.
    }
  };
};
