// Each request's id, for correlation (error handling proposal, step 2: the
// "request reference"). Moved here from Policy's audit module, which
// re-exports it, so any service can read it without depending on Policy.
// One request's work runs within its context (requestContextMiddleware), so
// an audit record or a public error made within it carries the same id.
import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";

const requestContext = new AsyncLocalStorage<{ requestId: string }>();
export const currentRequestId = (): string | undefined => requestContext.getStore()?.requestId;

// A request's id is assigned once, the first time the request is seen, and
// kept with it: middleware that runs again (an app mounts it first, and a
// router again) and any continuation re-entered below see the same id.
const ids = new WeakMap<object, string>();
const idOf = (req: unknown): string => {
  if (!req || typeof req !== "object") return randomUUID();
  let id = ids.get(req);
  if (!id) {
    id = randomUUID();
    ids.set(req, id);
  }
  return id;
};

// Each response names its request (X-Request-Id), as its error body's
// `requestRef` does. An id a caller sends is never taken: the records it
// correlates are this service's own. Mounted first, so a response that ends
// early (a CORS preflight, a body the parser rejects) still names it.
type HeaderTarget = { setHeader?: (name: string, value: string) => unknown, headersSent?: boolean };
export const requestContextMiddleware = (req: unknown, res: unknown, next: () => void) => {
  const requestId = idOf(req);
  const target = res as HeaderTarget | null;
  if (target && !target.headersSent) target.setHeader?.("X-Request-Id", requestId);
  return requestContext.run({ requestId }, next);
};

// Runs `fn` within the request's context: for code that a stream or socket
// callback reaches outside it (a body parser's continuation, an error
// handler it calls).
export const runInRequestContext = <T>(req: unknown, fn: () => T): T => requestContext.run({ requestId: idOf(req) }, fn);

// A middleware whose continuation, and any error it passes on, runs within
// the request's context. A body parser calls next from its stream callbacks,
// where the context is lost.
type Middleware = (req: any, res: any, next: (err?: unknown) => void) => unknown;
export const withinRequestContext = (middleware: Middleware): Middleware =>
  (req, res, next) => middleware(req, res, (err?: unknown) => runInRequestContext(req, () => next(err)));
