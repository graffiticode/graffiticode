import { callBudget, DEADLINE_EXCEEDED, fitsWait } from "../deadline.js";
import { loggableReason, readRefusal } from "./bounded-body.js";

// `baseUrl`, when given, is a pinned revision's URL (chain admission, W4): it
// is used as is, never resolved, so no override or redeploy can redirect it.
// `headers`, when given, ride with the compile (the api's identity, comp.js).
// `path` is the route posted to: /compile, or /interpret for an interpreted
// stage (interpreter plan B3).
// `retryReset`, for a call with no effects (an interpreted stage's model and
// read, comp.js), sends it again when the connection was reset before an
// answer: a pooled keep-alive socket the far end had just closed (ECONNRESET
// within milliseconds, seen under load on 2026-11-05). An immediate retry can
// take another stale socket from the same pool (the B5 drive saw resets
// survive one), so each retry waits first, long enough for closed sockets to
// leave the pool: RESET_RETRY_DELAYS_MS, at most two retries. A 503 is retried
// the same way: a language service answers it when the auth service couldn't
// judge the caller's token (the kernel's CachingVerifier), which says nothing
// about the token. A call that may act is never retried: its first attempt may
// already have.
export const RESET_CODES = new Set(["ECONNRESET", "EPIPE", "UND_ERR_SOCKET"]);
export const RESET_RETRY_DELAYS_MS = Object.freeze([50, 250]);
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
// A wait before a retry (error handling proposal, PR 2e): the backoff delay
// with jitter (half fixed, half random, so retries from many requests spread
// out), or longer when a 503 says when to come back (Retry-After, in seconds;
// one longer than MAX_RETRY_AFTER_MS isn't waited for). The wait is taken only
// when it and an attempt after it fit in the request's remaining budget
// (deadline.js); otherwise the failure stands as it is.
export const MAX_RETRY_AFTER_MS = 5_000;
const jittered = (ms, random) => ms / 2 + random() * (ms / 2);
// Retry-After is either whole seconds or an HTTP-date (RFC 9110 §10.2.3);
// either way, how long from `now` to wait (a date already past is no wait).
// Anything else is ignored.
export const retryAfterMs = (header, now = Date.now()) => {
  if (typeof header !== "string") return null;
  const value = header.trim();
  if (/^\d+$/.test(value)) return Number(value) * 1000;
  // The three forms a recipient accepts: IMF-fixdate and the obsolete RFC 850
  // form, both ending GMT, and asctime, which names no zone but is GMT.
  const asctime = /^[A-Za-z]{3} [A-Za-z]{3} [ \d]\d \d\d:\d\d:\d\d \d{4}$/.test(value);
  if (!asctime && !(/^[A-Za-z]{3}/.test(value) && / GMT$/.test(value))) return null;
  const at = Date.parse(asctime ? `${value} GMT` : value);
  return Number.isNaN(at) ? null : Math.max(0, at - now);
};
// Every call to a language service has a deadline: a request on a half-open
// pooled socket gets no reset and would otherwise wait until Cloud Run ends
// the api's request at 300 s (the B5 drive, 2026-11-05: a batch of POST
// /compile hung that way with nothing slow at the services). A read call with
// no effects (`retryReset`) gives up after 30 s and is sent again; any other
// call after 240 s, and its answer is lost (data.js decides what that means for
// the stage). The deadline aborts the request itself, body included, so
// abandoned work doesn't keep a socket (error handling proposal, PR 1c).
/** @type {Readonly<{ read: number, other: number }>} */
export const CALL_DEADLINES_MS = Object.freeze({ read: 30000, other: 240000 });
const LANG_TIMEOUT = "LANG_TIMEOUT";
// The reason a call never sent carries (common failures.ts).
export const NOT_SENT = "compile-not-sent";
// The answers a language gives: 200, or 202 for a call it accepted.
const ANSWERED = new Set([200, 202]);

// An answer with a 4xx status is a refusal the language gave: the call was
// answered, so it is not lost, and it ran nothing (language services refuse
// before executing: the caller's token, a malformed request, a preflight
// refusal). Its reason and category are kept (bounded-body.js). Any other
// failure, a 5xx included (it can follow an effect), is a lost answer.
const isRefusal = status => status >= 400 && status < 500;

// The diagnostic a refusal becomes: the reason in `code`, as the gateway's own
// diagnostics carry it (data.js failedWith), with its category and status.
const refusalEnvelope = ({ status, reason, category, message }) => ({
  errors: [{
    message: `Language server refused the call (${status}${reason ? `, ${reason}` : ""})${message ? `: ${message}` : ""}`,
    from: -1,
    to: -1,
    ...(reason ? { code: reason } : {}),
    category,
    status,
  }],
  refused: true,
});

// An answered body, as the language gave it, except `notSent`: only this
// client may say a call was never sent, so a body claiming it (a language's
// own field, or anything a program put there) is never read as one. A
// `responseLost` in a body is passed on as it always was.
const answered = body => {
  if (!body || typeof body !== "object" || Array.isArray(body) || !Object.hasOwn(body, "notSent")) return body;
  const { notSent: _claimed, ...rest } = body;
  return rest;
};

// One line per failed call, with allowlisted fields only: never a body, its
// message, or the request.
const logFailure = (log, fields) => log(`ERROR language call ${JSON.stringify(fields)}`);

// @ts-expect-error TS-MIGRATE: checkJs infers a destructured parameter's type from its default; optional fields read as missing
export const buildCompile = ({ getBaseUrlForLanguage, fetch: doFetch = fetch, delays = RESET_RETRY_DELAYS_MS, deadlines = CALL_DEADLINES_MS, log = console.log, random = Math.random }) => async (lang, req, { uid, baseUrl: pinned = null, headers = null, path = "/compile", retryReset = false } = {}) => {
  const baseUrl = pinned ?? await getBaseUrlForLanguage(lang, { uid });
  const cap = retryReset ? deadlines.read : deadlines.other;
  const what = `${path} to ${lang}`;
  // Whether any attempt reached the transport. Until one has, a failure
  // proves the call was never sent (definite-not-sent): the request's budget
  // was gone, or the request couldn't be built. Once fetch is called, nothing
  // establishes that: an abort, a timeout or a body cut short may come after
  // the far end acted, so that is a lost answer.
  let dispatched = false;
  const send = async () => {
    // The call's cap, cut to the request's remaining budget; none left, and it
    // isn't sent (DeadlineExceeded, below).
    const { ms: deadline, signal, clear } = callBudget(cap);
    try {
      /** @type {RequestInit} */
      const init = {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json", ...(headers ?? {}) },
        body: JSON.stringify(req),
        redirect: "manual",
        signal,
      };
      dispatched = true;
      const res = await doFetch(`${baseUrl}${path}`, init);
      if (ANSWERED.has(res.status)) return answered(await res.json());
      if (isRefusal(res.status)) {
        const refusal = await readRefusal(res);
        throw Object.assign(new Error(`${what} refused (${res.status})`), { statusCode: res.status, refusal });
      }
      await res.body?.cancel().catch(() => {});
      throw Object.assign(new Error(`${what} answered ${res.status}`), { statusCode: res.status, retryAfterMs: retryAfterMs(res.headers?.get?.("retry-after")) });
    } catch (e) {
      if (signal.aborted) {
        throw Object.assign(new Error(`${what} gave no answer in ${deadline} ms`), { code: LANG_TIMEOUT });
      }
      // fetch reports a socket failure as a TypeError whose cause names it.
      if (e?.statusCode === undefined && e?.code === undefined && typeof e?.cause?.code === "string") {
        throw Object.assign(new Error(`${what} failed (${e.cause.code})`), { code: e.cause.code });
      }
      throw e;
    } finally {
      clear();
    }
  };
  let attempt = 0;
  try {
    for (; ; attempt++) {
      try {
        return await send();
      } catch (x) {
        if (x?.code === LANG_TIMEOUT) log(`WARN ${x.message}`);
        const retryable = RESET_CODES.has(x?.code) || x?.code === LANG_TIMEOUT || x?.statusCode === 503;
        if (!retryReset || !retryable || attempt >= delays.length) throw x;
        // A Retry-After past MAX_RETRY_AFTER_MS isn't waited for.
        if (x?.retryAfterMs > MAX_RETRY_AFTER_MS) throw x;
        const wait = Math.max(jittered(delays[attempt], random), x?.retryAfterMs ?? 0);
        // The wait, and an attempt after it, must fit in the request's budget.
        if (!fitsWait(wait)) {
          log(`WARN ${what}: no time left in the request's deadline to send it again after ${Math.round(wait)} ms`);
          throw x;
        }
        log(`WARN ${what} ${x?.code ? `reset (${x.code})` : `answered ${x.statusCode}`}; sending it again in ${Math.round(wait)} ms`);
        await pause(wait);
      }
    }
  } catch (x) {
    const refusal = x?.refusal ?? null;
    logFailure(log, {
      lang,
      path,
      attempt,
      status: x?.statusCode ?? null,
      code: typeof x?.code === "string" ? x.code : null,
      sent: dispatched,
      ...(refusal ? { reason: loggableReason(refusal.reason), category: refusal.category, bytesRead: refusal.bytesRead, truncated: refusal.truncated } : {}),
    });
    if (refusal) return refusalEnvelope(refusal);
    // Never sent (error handling, definite-not-sent): no attempt reached the
    // transport, so the language did nothing. Still no answer (responseLost),
    // for a caller that only needs that; `notSent` lets one that settles
    // effects record that nothing happened instead of an uncertain effect.
    if (!dispatched) {
      return { errors: [{ message: `Language server error: ${x?.message ?? "not sent"}`, from: -1, to: -1, code: NOT_SENT }], responseLost: true, notSent: true };
    }
    // No usable answer: the compiler may have acted before it was lost. The
    // gateway decides what that means for the stage (data.js). The request's
    // deadline ending a call that was sent is the same: a lost answer (its
    // diagnostic names the reason, deadline-exceeded). A retry the budget
    // stopped before sending doesn't change that: an earlier attempt was sent.
    const deadline = x?.code === DEADLINE_EXCEEDED ? { code: "deadline-exceeded" } : {};
    return { errors: [{ message: `Language server error: ${x?.message ?? "no answer"}`, from: -1, to: -1, ...deadline }], responseLost: true };
  }
};
