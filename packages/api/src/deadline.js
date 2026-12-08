// One deadline for a request, shared by every call it makes (error handling
// proposal, PR 2e). Cloud Run ends an api request at 300 s; a request's budget
// ends REQUEST_RESPONSE_MARGIN_MS before that, so there is time left to answer.
// Each outbound call (a language's compile or preflight, any Policy call) is
// given its own cap cut to what the request has left; its body read is under
// the same signal, and a wait before a retry is taken only when it fits.
//
// Work with no request (the command sweeper's own runs, tests) has no budget:
// each call keeps only its own cap, as before.
//
// A call the budget ends is treated exactly as the call failing in that way
// would be today: a lost answer, an unreachable preflight or an unreachable
// Policy. No refusal, pending-command or uncertain-effect rule changes.

import { attestingFetch } from "./installation.js";
import { AsyncLocalStorage } from "node:async_hooks";

export const CLOUD_RUN_REQUEST_TIMEOUT_MS = 300_000;
export const REQUEST_RESPONSE_MARGIN_MS = 20_000;
export const REQUEST_DEADLINE_MS = CLOUD_RUN_REQUEST_TIMEOUT_MS - REQUEST_RESPONSE_MARGIN_MS;
// The shortest time a call is worth starting with: a retry whose wait leaves
// less than this is not sent.
export const MIN_ATTEMPT_MS = 1_000;
export const DEADLINE_EXCEEDED = "DEADLINE_EXCEEDED";
// A Policy call, body included, never takes longer than this (it had no limit
// before PR 2e); within a request, no longer than the request has left.
export const POLICY_CALL_DEADLINE_MS = 60_000;

// Thrown when a call is abandoned for the deadline: before it was sent (the
// budget was gone), or while it waited for its answer or its body.
export class DeadlineExceeded extends Error {
  constructor(message, { sent }) {
    super(message);
    this.name = "DeadlineExceeded";
    this.code = DEADLINE_EXCEEDED;
    // Whether the request had been sent (and so may have been acted on).
    this.sent = sent;
  }
}

const budgets = new AsyncLocalStorage();

// Runs `fn` with a budget of `ms` from now. A budget already running is kept
// when it ends sooner: a request's calls never get more than it has.
export const runWithDeadline = (ms, fn, { now = undefined } = {}) => {
  const outer = budgets.getStore();
  now ??= outer?.now ?? Date.now;
  const at = Math.min(now() + ms, outer?.at ?? Infinity);
  return budgets.run({ at, now }, fn);
};

// Runs `fn` with no request budget: for work that outlives the request.
export const runWithoutDeadline = fn => budgets.run(undefined, fn);

// What the current request has left, in ms; Infinity with no request budget.
export const remainingMs = () => {
  const budget = budgets.getStore();
  return budget ? Math.max(0, budget.at - budget.now()) : Infinity;
};

// Whether a wait of `ms`, and an attempt after it, fit in what is left.
export const fitsWait = (ms, { minAttemptMs = MIN_ATTEMPT_MS } = {}) => remainingMs() > ms + minAttemptMs;

// One call's limit: its own cap, cut to what the request has left. Throws
// DeadlineExceeded (not sent) when nothing is left. `signal` aborts at the
// limit; `clear()` stops the timer once the call, body included, is done.
/** @type {(capMs?: number) => { ms: number, signal: globalThis.AbortSignal, clear: () => void }} */
export const callBudget = (capMs = Infinity) => {
  const ms = Math.min(capMs, remainingMs());
  if (ms <= 0) throw new DeadlineExceeded("the request's deadline has passed", { sent: false });
  const controller = new AbortController();
  const timer = Number.isFinite(ms) ? setTimeout(() => controller.abort(), ms) : null;
  // A body never read leaves the timer to fire; it holds nothing open.
  timer?.unref?.();
  return { ms, signal: controller.signal, clear: () => timer && clearTimeout(timer) };
};

// A fetch whose every call, and its body read, is held to `capMs` and the
// request's budget. A call the limit ends throws DeadlineExceeded, as an
// unreachable service's fetch throws; the caller handles it as it handles
// that. For clients that read the whole body (Policy's, preflight's).
export const budgetedFetch = (doFetch, { capMs }) => async (url, init = {}) => {
  const call = callBudget(capMs);
  const signal = init.signal ? AbortSignal.any([init.signal, call.signal]) : call.signal;
  const abandoned = () => new DeadlineExceeded(`no complete answer from ${new URL(url).host} in ${call.ms} ms`, { sent: true });
  let res;
  try {
    res = await doFetch(url, { ...init, signal });
  } catch (e) {
    call.clear();
    throw call.signal.aborted ? abandoned() : e;
  }
  // The body is read under the same signal; the timer ends with it.
  const read = method => async () => {
    try {
      return await res[method]();
    } catch (e) {
      throw call.signal.aborted ? abandoned() : e;
    } finally {
      call.clear();
    }
  };
  return new Proxy(res, {
    get(target, prop) {
      if (prop === "json" || prop === "text" || prop === "arrayBuffer") return read(prop);
      const value = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
};

// Waits for `work`, but no longer than the budget allows: past it, throws
// DeadlineExceeded (not sent) and stops waiting, though the work may still
// settle for whoever else holds it (a shared refresh, a token provider).
// `work` is a promise, or a function that starts one: a function is not called
// at all once the budget is gone. Every promise that was started stays
// observed, so one that settles later (a rejection included) never escapes as
// an unhandled rejection.
const observe = promise => {
  promise.catch(() => {});
  return promise;
};
export const withinBudget = (work, capMs = Infinity) => {
  const ms = Math.min(capMs, remainingMs());
  if (ms <= 0) {
    if (typeof work !== "function") observe(Promise.resolve(work));
    return Promise.reject(new DeadlineExceeded("the request's deadline has passed", { sent: false }));
  }
  const promise = observe(typeof work === "function" ? Promise.resolve().then(work) : Promise.resolve(work));
  if (!Number.isFinite(ms)) return promise;
  let timer;
  const expired = new Promise((_resolve, reject) => {
    timer = setTimeout(() => reject(new DeadlineExceeded(`no answer within ${ms} ms`, { sent: false })), ms);
  });
  return Promise.race([promise, expired]).finally(() => clearTimeout(timer));
};

// An operation of several steps (an identity token, then a call and its body)
// held to one limit: `capMs`, cut to what the request has left. Everything it
// waits for inside reads that limit (callBudget, withinBudget).
export const runBounded = (capMs, fn) => runWithDeadline(capMs, fn);

// An identity-token provider whose every token is waited for within the
// current limit. A token not given in time is DeadlineExceeded (not sent).
export const boundedIdToken = idToken => audience => withinBudget(() => idToken(audience));

// A Policy client (`buildPolicyRequest`) whose every call, the caller's two
// identity tokens, the request and its body included, is one operation held to
// POLICY_CALL_DEADLINE_MS and the request's budget.
// Within a request, each call also attests the request's installation
// (installation.js, I3).
export const budgetedPolicyRequest = (buildPolicyRequest, { policyUrl, idToken, fetch: doFetch }) => {
  const request = buildPolicyRequest({ policyUrl, idToken: boundedIdToken(idToken), fetch: budgetedFetch(attestingFetch(doFetch ?? ((url, init) => fetch(url, init))), { capMs: Infinity }) });
  return (...args) => runBounded(POLICY_CALL_DEADLINE_MS, () => request(...args));
};

// The request's budget, kept with the request: set once, when it arrives, and
// found again by middleware whose continuation runs outside it (a body
// parser's stream callbacks).
const requestBudgets = new WeakMap();

// Express middleware, mounted first: every request gets REQUEST_DEADLINE_MS
// from when it arrives, so uploading and parsing its body spend it too.
export const deadlineMiddleware = ({ ms = REQUEST_DEADLINE_MS, now = Date.now } = {}) => (req, _res, next) => {
  const budget = { at: now() + ms, now };
  if (req && typeof req === "object") requestBudgets.set(req, budget);
  return budgets.run(budget, next);
};

// A middleware whose continuation, and any error it passes on, runs within
// the request's budget (the one deadlineMiddleware set). A body parser calls
// next from its stream callbacks, where the budget is lost.
export const withinDeadline = middleware => (req, res, next) => middleware(req, res, err => {
  const budget = req && typeof req === "object" ? requestBudgets.get(req) : undefined;
  return budget ? budgets.run(budget, () => next(err)) : next(err);
});
