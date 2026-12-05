// Credentials never reach a log line (2026-12-04: the api's access log wrote
// `GET /data?…&access_token=<token>` for every 4xx, and its HTTPS redirect
// line wrote the whole request URL). Every line a service writes about a
// request or an error goes through one of these:
//
//   redactText(text)    any string: credential query parameters, in plain,
//                       percent-encoded or doubly encoded form (a URL carried
//                       inside another URL's parameter, as /form's `url=`
//                       does), Bearer credentials, and JWT-shaped strings
//   redactUrl(url)      the same, for a URL or a request path
//   redactError(err)    an error as console.error would show it (its stack,
//                       or its message), redacted
//   accessLog(format)   morgan's `combined` or `dev` line, with the URL and
//                       the referrer redacted
//
// Cloud Run's own request log (httpRequest.requestUrl) is outside a service's
// code: a token in a URL is written there whatever these do, so a credential
// belongs in a header, never a URL. See the residuals in the PR.
import morgan from "morgan";
import type { Request, Response } from "express";

export const REDACTED = "[redacted]";

// Query parameters that carry a credential.
export const CREDENTIAL_PARAMS = Object.freeze([
  "access_token", "id_token", "refresh_token", "token", "auth", "authorization",
  "api_key", "apikey", "key", "secret", "client_secret", "code", "grant", "password", "signature", "sig",
]);

const names = CREDENTIAL_PARAMS.map(n => n.replace(/_/g, "(?:_|%5F|%255F)")).join("|");
// A parameter starts after `?`, `&`, `#` or `;`, or their percent-encodings
// (once or twice); its value runs to the next separator in the same encoding
// or any whitespace, quote or angle bracket.
const PARAM_RE = new RegExp(
  `((?:^|[?&#;]|%3F|%26|%23|%253F|%2526|%2523)(?:${names})(?:=|%3D|%253D))([^&#;\\s"'<>]*?)(?=$|[&#;\\s"'<>]|%26|%23|%2526|%2523)`,
  "gi",
);
// A JWT (header.payload.signature, base64url, the header starting `{"`).
const JWT_RE = /eyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]*/g;
const BEARER_RE = /\b(Bearer)\s+[^\s"',;]+/gi;

export const redactText = (text: unknown): string => {
  if (text === undefined || text === null) return "";
  return String(text)
    .replace(PARAM_RE, (_m, name) => `${name}${REDACTED}`)
    .replace(BEARER_RE, (_m, scheme) => `${scheme} ${REDACTED}`)
    .replace(JWT_RE, REDACTED);
};

export const redactUrl = (url: unknown): string => redactText(url);

// What console.error(err) would have shown, as one redacted string: the
// stack (which starts with the message) or the message, and an error's own
// enumerable fields a caller attached.
export const redactError = (err: unknown): string => {
  if (err instanceof Error) {
    const own = Object.fromEntries(Object.entries(err).filter(([k]) => k !== "stack" && k !== "message"));
    const extra = Object.keys(own).length ? ` ${safeJson(own)}` : "";
    return redactText(`${err.stack ?? `${err.name}: ${err.message}`}${extra}`);
  }
  return redactText(typeof err === "string" ? err : safeJson(err));
};

const safeJson = (value: unknown): string => {
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
};

// morgan's own formats with :url and :referrer replaced (morgan 1.10), so the
// line is otherwise exactly what it was. `dev` is its uncoloured form.
const FORMATS = {
  combined: ":remote-addr - :remote-user [:date[clf]] \":method :gc-redacted-url HTTP/:http-version\" :status :res[content-length] \":gc-redacted-referrer\" \":user-agent\"",
  dev: ":method :gc-redacted-url :status :response-time ms - :res[content-length]",
} as const;

type MorganReq = Request & { originalUrl?: string };
morgan.token("gc-redacted-url", (req: MorganReq) => redactUrl(req.originalUrl || req.url));
morgan.token("gc-redacted-referrer", (req: MorganReq) => {
  const ref = req.headers.referer || req.headers.referrer;
  return ref === undefined ? "-" : redactUrl(Array.isArray(ref) ? ref[0] : ref);
});

export const accessLog = (format: keyof typeof FORMATS, options?: morgan.Options<Request, Response>) =>
  morgan<Request, Response>(FORMATS[format], options);
