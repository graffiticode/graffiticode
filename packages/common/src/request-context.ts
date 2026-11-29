// Each request's id, for correlation (error handling proposal, step 2: the
// "request reference"). Moved here from Policy's audit module, which
// re-exports it, so any service can read it without depending on Policy.
// One request's work runs within its context (requestContextMiddleware), so
// an audit record or a public error made within it carries the same id.
import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";

const requestContext = new AsyncLocalStorage<{ requestId: string }>();
// Each response names its request (X-Request-Id), as its error body's
// `requestRef` does. An id a caller sends is never taken: the records it
// correlates are this service's own.
type HeaderTarget = { setHeader?: (name: string, value: string) => unknown };
export const requestContextMiddleware = (_req: unknown, res: unknown, next: () => void) => {
  const requestId = randomUUID();
  (res as HeaderTarget | null)?.setHeader?.("X-Request-Id", requestId);
  return requestContext.run({ requestId }, next);
};
export const currentRequestId = (): string | undefined => requestContext.getStore()?.requestId;
