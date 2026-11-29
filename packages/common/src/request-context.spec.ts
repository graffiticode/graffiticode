import { currentRequestId, requestContextMiddleware, runInRequestContext, withinRequestContext } from "./request-context.js";

describe("request context", () => {
  it("gives each request its own id, and none outside a request", async () => {
    const ids: (string | undefined)[] = [];
    const run = () => new Promise<void>(resolve => requestContextMiddleware({}, {}, () => {
      // Across an await, still the same request.
      Promise.resolve().then(() => {
        ids.push(currentRequestId());
        resolve();
      });
    }));
    await run();
    await run();
    expect(ids[0]).toMatch(/^[0-9a-f-]{36}$/);
    expect(ids[1]).toMatch(/^[0-9a-f-]{36}$/);
    expect(ids[0]).not.toBe(ids[1]);
    expect(currentRequestId()).toBeUndefined();
  });

  it("names each response's request in X-Request-Id, the id its records carry", async () => {
    const headers: Record<string, string> = {};
    const res = { setHeader: (name: string, value: string) => { headers[name] = value; } };
    let seen: string | undefined;
    await new Promise<void>(resolve => requestContextMiddleware({}, res, () => {
      seen = currentRequestId();
      resolve();
    }));
    expect(headers["X-Request-Id"]).toBe(seen);
  });

  it("keeps one id per request, however often it is seen", async () => {
    const req = {};
    const seen: (string | undefined)[] = [];
    await new Promise<void>(resolve => requestContextMiddleware(req, {}, () => {
      seen.push(currentRequestId());
      requestContextMiddleware(req, {}, () => {
        seen.push(currentRequestId());
        resolve();
      });
    }));
    expect(seen[1]).toBe(seen[0]);
    expect(runInRequestContext(req, currentRequestId)).toBe(seen[0]);
  });

  it("re-enters the request's context when a middleware continues from outside it", () => {
    // As a body parser does: it calls next later, from a stream callback
    // outside the context.
    const later: (() => void)[] = [];
    const parser = (_req: unknown, _res: unknown, next: () => void) => { later.push(() => next()); };
    const seen: Record<string, string | undefined> = {};
    const req = {};
    requestContextMiddleware(req, {}, () => {
      seen.first = currentRequestId();
      withinRequestContext(parser)(req, {}, () => { seen.wrapped = currentRequestId(); });
      parser(req, {}, () => { seen.bare = currentRequestId(); });
    });
    expect(currentRequestId()).toBeUndefined();
    for (const go of later) go();
    expect(seen.first).toMatch(/^[0-9a-f-]{36}$/);
    expect(seen.wrapped).toBe(seen.first);
    // Without it, the continuation has no request.
    expect(seen.bare).toBeUndefined();
  });
});
