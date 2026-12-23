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
//                       or its message, then its fields), redacted, with
//                       every sensitive field's value removed recursively
//   redactValue(v)      a copy with sensitive fields removed, recursively
//   redactHeaders(h)    request headers fit to log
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
// A JWT (header.payload.signature, base64url, the header starting `{"`):
// what `eyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]*` matches,
// found in linear time. As a regular expression it tries every `eyJ` as a
// start and runs each to the end of its segment, so a string of `eyJ`s costs
// time quadratic in its length (about 60 ms for 15 KB). Instead each maximal
// run of base64url characters and dots is read once, as its `.`-separated
// segments: a match starts at the first `eyJ` of a segment with at least 5
// characters after it, takes the next segment (at least 5) and the one after
// that (any length), and the search goes on after them.
const RUN_RE = /[A-Za-z0-9_.-]+/g;
const redactJwts = (run: string): string => {
  if (!run.includes("eyJ")) return run;
  const segments = run.split(".");
  const parts: string[] = [];
  for (let i = 0; i < segments.length; i++) {
    const s = segments[i];
    const p = s.indexOf("eyJ");
    if (p >= 0 && s.length - p - 3 >= 5 && i + 2 < segments.length && segments[i + 1].length >= 5) {
      parts.push(s.slice(0, p) + REDACTED); // the match's three segments
      i += 2;
    } else {
      parts.push(s);
    }
  }
  return parts.join(".");
};
const BEARER_RE = /\b(Bearer)\s+[^\s"',;]+/gi;

export const redactText = (text: unknown): string => {
  if (text === undefined || text === null) return "";
  return String(text)
    .replace(PARAM_RE, (_m, name) => `${name}${REDACTED}`)
    .replace(BEARER_RE, (_m, scheme) => `${scheme} ${REDACTED}`)
    .replace(RUN_RE, redactJwts);
};

export const redactUrl = (url: unknown): string => redactText(url);

// A field whose name says it holds a credential: its value is never logged,
// whatever it looks like (an opaque refresh token matches no text pattern).
const SENSITIVE_KEY_RE = /^(?:access_?token|id_?token|refresh_?token|token|auth|authorization|proxy-authorization|cookie|set-cookie|api[_-]?key|apikey|key|secret|client_?secret|password|passwd|grant|signature|sig|credentials?|x-api-key|x-internal-api-key|x-caller-identity|x-serverless-authorization|x-render-grant)$|(?:token|secret|password|credential|api[_-]?key)s?$/i;
export const isSensitiveKey = (name: string): boolean => SENSITIVE_KEY_RE.test(name);

type Options = { secrets?: Array<string | null | undefined> };
// Values the caller knows are credentials (an opaque token it holds), removed
// wherever they appear, before the patterns.
const withoutSecrets = (text: string, secrets: Options["secrets"]): string =>
  (secrets ?? []).reduce<string>((t, s) => (typeof s === "string" && s.length >= 8 ? t.split(s).join(REDACTED) : t), text);

// A copy of a value with every sensitive field's value replaced, recursively
// (arrays, plain objects, nested errors), and every string redacted. Cycles
// and depth are bounded.
export const redactValue = (value: unknown, options: Options = {}, seen = new WeakSet<object>(), depth = 0): unknown => {
  if (typeof value === "string") return redactText(withoutSecrets(value, options.secrets));
  if (value === null || typeof value !== "object") return value;
  if (seen.has(value)) return "[circular]";
  if (depth > 8) return "[depth]";
  seen.add(value);
  if (Array.isArray(value)) return value.map(v => redactValue(v, options, seen, depth + 1));
  const source: Record<string, unknown> = value instanceof Error
    ? { name: value.name, message: value.message, ...Object.fromEntries(Object.entries(value)), ...(value.cause !== undefined ? { cause: value.cause } : {}) }
    : Object.fromEntries(Object.entries(value));
  return Object.fromEntries(Object.entries(source).map(([k, v]) => [k, isSensitiveKey(k) ? REDACTED : redactValue(v, options, seen, depth + 1)]));
};

// What console.error(err) would have shown, as one redacted string: the
// stack (which starts with the message) or the message, then the error's own
// fields and cause, each sensitive field's value removed before serializing.
// `secrets`: credential values the caller holds, removed wherever they appear.
export const redactError = (err: unknown, options: Options = {}): string => {
  if (err instanceof Error) {
    const own = Object.fromEntries(Object.entries(err).filter(([k]) => k !== "stack" && k !== "message"));
    if (err.cause !== undefined) own.cause = err.cause;
    const extra = Object.keys(own).length ? ` ${safeJson(redactValue(own, options))}` : "";
    return redactText(withoutSecrets(`${err.stack ?? `${err.name}: ${err.message}`}${extra}`, options.secrets));
  }
  return typeof err === "string" ? redactText(withoutSecrets(err, options.secrets)) : safeJson(redactValue(err, options));
};

// Request headers fit to log: a credential header's value removed, and every
// other value (a Referer or Location carrying a token in its URL) redacted.
export const redactHeaders = (headers: Record<string, unknown> | undefined | null): Record<string, unknown> =>
  Object.fromEntries(Object.entries(headers ?? {}).map(([name, value]) => [name, isSensitiveKey(name) ? REDACTED : redactValue(value)]));

const safeJson = (value: unknown): string => {
  try {
    return JSON.stringify(value) ?? String(value);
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
