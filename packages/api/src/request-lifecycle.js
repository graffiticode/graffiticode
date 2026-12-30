// B1 correlation (I4 attestation evidence; the B1 proposal and its addendum,
// 2026-12-30). A frontend relay that opts in sends each api attempt a fresh
// key (X-Graffiticode-Attempt-Id). When a request arrives this middleware takes
// one immutable snapshot of it: the request's own id (request-context.ts, the
// X-Request-Id it answers with), the attempt key, validated, and its route
// class. The identity line (identity-telemetry.js) and this module's one
// terminal line read that same snapshot, never the async context at the time
// they are written: a callback can run in another request's context, or none.
//
//   { event: "request-lifecycle", requestId, attempt, route,
//     status: "2xx" | "3xx" | "4xx" | "5xx" | "none",
//     outcome: "finished" | "closed-before-finish" | "error", durationMs }
//
// The terminal line is written only for a request that carries the attempt
// header, valid or not, so ordinary traffic writes nothing new. It is written
// once, on the first of the response's finish ("finished": handed to the
// operating system, not proof that anyone received it) or close (an errored
// response, "error"; otherwise "closed-before-finish"). No "error" listener
// is added: one would change how Node treats an unhandled response error.
//
// The attempt key is the caller's: untrusted input. It is logged only when it
// is exactly one header of 22 base64url characters; anything else is the
// fixed label "malformed" (or "none" when absent), never its text. It is
// evidence only: nothing in authorization, routing or rate limiting reads it,
// and a logging failure is never the request's failure.
import { currentRequestId } from "@graffiticode/common/request-context";
import { routeClass } from "./identity-telemetry.js";

export const ATTEMPT_HEADER = "X-Graffiticode-Attempt-Id";
const ATTEMPT_NAME = ATTEMPT_HEADER.toLowerCase();
const ATTEMPT_RE = /^[A-Za-z0-9_-]{22}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export const MAX_DURATION_MS = 3_600_000;

// The attempt header as a fixed label or the validated key. Counted from the
// raw headers: Node joins repeated headers into one value.
export const attemptLabel = rawHeaders => {
  if (!Array.isArray(rawHeaders)) return "none";
  const values = [];
  for (let i = 0; i + 1 < rawHeaders.length; i += 2) {
    if (String(rawHeaders[i]).toLowerCase() === ATTEMPT_NAME) values.push(rawHeaders[i + 1]);
  }
  if (values.length === 0) return "none";
  if (values.length !== 1 || typeof values[0] !== "string" || !ATTEMPT_RE.test(values[0])) return "malformed";
  return values[0];
};

export const statusClass = code => {
  if (!Number.isInteger(code) || code < 200 || code > 599) return "none";
  return `${Math.floor(code / 100)}xx`;
};

const snapshots = new WeakMap();
// The request's snapshot, or null if it was never taken.
export const requestSnapshot = req => (req && typeof req === "object" ? snapshots.get(req) ?? null : null);

// Mounted immediately after requestContextMiddleware, so the request's id is
// current when the snapshot is taken.
export const buildRequestLifecycle = ({ log = line => console.log(line), now = () => Date.now() } = {}) => (req, res, next) => {
  let snapshot = null;
  try {
    const id = currentRequestId();
    snapshot = Object.freeze({
      requestId: typeof id === "string" && UUID_RE.test(id) ? id : "none",
      attempt: attemptLabel(req.rawHeaders),
      route: routeClass(req.path),
      startedAt: now(),
    });
    snapshots.set(req, snapshot);
  } catch {
    // No snapshot: no correlation for this request, which still goes on.
  }
  if (snapshot && snapshot.attempt !== "none") {
    // The first event removes both listeners: one terminal line, whatever follows.
    const terminal = outcome => {
      res.off("finish", onFinish);
      res.off("close", onClose);
      try {
        const elapsed = Math.round(now() - snapshot.startedAt);
        log(JSON.stringify({
          event: "request-lifecycle",
          requestId: snapshot.requestId,
          attempt: snapshot.attempt,
          route: snapshot.route,
          status: res.headersSent ? statusClass(res.statusCode) : "none",
          outcome,
          durationMs: Number.isFinite(elapsed) ? Math.min(MAX_DURATION_MS, Math.max(0, elapsed)) : 0,
        }));
      } catch {
        // A logging failure is not the request's failure.
      }
    };
    const onFinish = () => terminal("finished");
    const onClose = () => terminal(res.errored ? "error" : "closed-before-finish");
    res.on("finish", onFinish);
    res.on("close", onClose);
  }
  next();
};
