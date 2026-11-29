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
export const runWithDeadline = (ms, fn, { now = Date.now } = {}) => {
  const outer = budgets.getStore();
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

// Express middleware: every request gets REQUEST_DEADLINE_MS from when it
// reaches this point (after the body parsers, which are bounded by size).
export const deadlineMiddleware = ({ ms = REQUEST_DEADLINE_MS } = {}) => (_req, _res, next) => runWithDeadline(ms, next);
