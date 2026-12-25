// SPDX-License-Identifier: MIT
// The parent-grant handshake (lib/parent-grant.ts): who it listens to, what it
// sends, and that concurrent requests share one ask.
import { describe, test, expect, vi, afterEach } from "vitest";
import {
  createParentGrant,
  exactOrigin,
  withParentGrant,
  PREVIEW_GRANT_HEADER,
  PreviewGrantUnavailable,
  RENEW_BEFORE_MS,
} from "./parent-grant";

const HOST = "https://console.example.test";
const G1 = "aaa.bbb.ccc";
const G2 = "ddd.eee.fff";

// A host window and the View's own window, as postMessage sees them.
function frame({
  now = (): number => 0,
  timeoutMs = 1000,
}: { now?: () => number; timeoutMs?: number } = {}) {
  const parent = { postMessage: vi.fn() };
  const listeners = new Set<(e: MessageEvent) => void>();
  const self = {
    addEventListener: (_: "message", fn: (e: MessageEvent) => void) => listeners.add(fn),
    removeEventListener: (_: "message", fn: (e: MessageEvent) => void) => listeners.delete(fn),
  };
  const deliver = (data: unknown, { source = parent as unknown, origin = HOST } = {}) => {
    for (const fn of [...listeners]) fn({ data, source, origin } as unknown as MessageEvent);
  };
  const grants = createParentGrant({ targetOrigin: HOST, parent, self, now, timeoutMs });
  return { parent, deliver, grants, listeners };
}
const answer = (grant: string | null, expiresAt?: string) => ({
  type: "auth",
  v: 1,
  grant,
  ...(expiresAt ? { expiresAt } : {}),
});

afterEach(() => vi.useRealTimers());

describe("exactOrigin", () => {
  test("is an https origin exactly, or http on localhost", () => {
    expect(exactOrigin(HOST)).toBe(HOST);
    expect(exactOrigin("http://localhost:3000")).toBe("http://localhost:3000");
    expect(exactOrigin("http://127.0.0.1:3000")).toBe("http://127.0.0.1:3000");
    for (const bad of [
      undefined,
      null,
      "",
      "*",
      "null",
      `${HOST}/`,
      `${HOST}/path`,
      "http://console.example.test",
      "javascript:alert(1)",
      "console.example.test",
    ]) {
      expect(exactOrigin(bad as any), String(bad)).toBeUndefined();
    }
  });

  test("a parent grant needs one", () => {
    expect(() =>
      createParentGrant({
        targetOrigin: "*",
        parent: { postMessage: vi.fn() },
        self: { addEventListener() {}, removeEventListener() {} },
      }),
    ).toThrow();
  });
});

describe("the ask", () => {
  test("is posted to the host's origin only, and answered by the host's window at that origin", async () => {
    const { parent, deliver, grants } = frame();
    const got = grants.get();
    expect(parent.postMessage).toHaveBeenCalledTimes(1);
    expect(parent.postMessage).toHaveBeenCalledWith({ type: "auth-request", v: 1 }, HOST);
    deliver(answer(G1));
    await expect(got).resolves.toBe(G1);
  });

  test("ignores an answer from another window or another origin", async () => {
    const { deliver, grants } = frame();
    const got = grants.get();
    const settled = vi.fn();
    got.then(settled, settled);
    deliver(answer("evil.window.grant"), { source: { postMessage() {} } });
    deliver(answer("evil.origin.grant"), { origin: "https://evil.example.test" });
    deliver(answer("evil.sub.grant"), { origin: "https://sub.console.example.test" });
    deliver(answer("evil.null.grant"), { origin: "null" });
    await Promise.resolve();
    expect(settled).not.toHaveBeenCalled();
    deliver(answer(G1));
    await expect(got).resolves.toBe(G1);
  });

  test("ignores anything that isn't a grant: other messages, other shapes, oversize, header injection", async () => {
    const { deliver, grants } = frame();
    const got = grants.get();
    const settled = vi.fn();
    got.then(settled, settled);
    for (const junk of [
      null,
      "auth",
      { type: "data-updated", grant: G1 },
      { type: "auth", grant: 42 },
      { type: "auth", grant: "not a jws" },
      { type: "auth", grant: `${G1}\r\nX-Injected: 1` },
      { type: "auth", grant: `a.${"b".repeat(9000)}.c` },
    ]) {
      deliver(junk);
    }
    await Promise.resolve();
    expect(settled).not.toHaveBeenCalled();
    deliver(answer(G1));
    await expect(got).resolves.toBe(G1);
  });

  test("concurrent requests share one ask", async () => {
    const { parent, deliver, grants } = frame();
    const all = Promise.all([grants.get(), grants.get(), grants.get()]);
    expect(parent.postMessage).toHaveBeenCalledTimes(1);
    deliver(answer(G1));
    await expect(all).resolves.toEqual([G1, G1, G1]);
  });

  test("a held grant is used until a minute before it expires, then asked for again", async () => {
    let t = 0;
    const { parent, deliver, grants } = frame({ now: () => t });
    const exp = 5 * 60_000;
    const first = grants.get();
    deliver(answer(G1, new Date(exp).toISOString()));
    await expect(first).resolves.toBe(G1);
    t = exp - RENEW_BEFORE_MS - 1;
    await expect(grants.get()).resolves.toBe(G1);
    expect(parent.postMessage).toHaveBeenCalledTimes(1);
    t = exp - RENEW_BEFORE_MS;
    const renewed = grants.get();
    expect(parent.postMessage).toHaveBeenCalledTimes(2);
    deliver(answer(G2, new Date(2 * exp).toISOString()));
    await expect(renewed).resolves.toBe(G2);
  });

  test("the host's refusal (grant: null) fails the ask, and nothing is held", async () => {
    const { parent, deliver, grants } = frame();
    const got = grants.get();
    deliver(answer(null));
    await expect(got).rejects.toEqual(new PreviewGrantUnavailable("no-grant"));
    grants.get().catch(() => {});
    expect(parent.postMessage).toHaveBeenCalledTimes(2);
  });

  test("no answer in time fails the ask; the next request asks again", async () => {
    vi.useFakeTimers();
    const { parent, grants } = frame({ timeoutMs: 1000 });
    const got = grants.get();
    vi.advanceTimersByTime(1000);
    await expect(got).rejects.toEqual(new PreviewGrantUnavailable("timeout"));
    grants.get().catch(() => {});
    expect(parent.postMessage).toHaveBeenCalledTimes(2);
  });

  test("disposed: stops listening and fails what's pending", async () => {
    const { grants, listeners } = frame();
    const got = grants.get();
    grants.dispose();
    await expect(got).rejects.toEqual(new PreviewGrantUnavailable("disposed"));
    expect(listeners.size).toBe(0);
    await expect(grants.get()).rejects.toEqual(new PreviewGrantUnavailable("disposed"));
  });
});

describe("renewal after a refusal (401)", () => {
  test("concurrent refusals of the same grant share one ask, and the refused grant is never sent again", async () => {
    const { parent, deliver, grants } = frame();
    const first = grants.get();
    deliver(answer(G1));
    await first;
    const renewals = Promise.all([grants.renewAfter(G1), grants.renewAfter(G1)]);
    expect(parent.postMessage).toHaveBeenCalledTimes(2);
    deliver(answer(G2));
    await expect(renewals).resolves.toEqual([G2, G2]);
  });

  test("while a refused grant is being renewed, a new request waits for the new grant", async () => {
    const { deliver, grants } = frame();
    const first = grants.get();
    deliver(answer(G1));
    await first;
    const renewal = grants.renewAfter(G1);
    const meanwhile = grants.get();
    deliver(answer(G2));
    await expect(Promise.all([renewal, meanwhile])).resolves.toEqual([G2, G2]);
  });

  test("a refusal of an older grant uses the newer one the host already sent", async () => {
    const { parent, deliver, grants } = frame();
    const first = grants.get();
    deliver(answer(G1));
    await first;
    const renewal = grants.renewAfter(G1);
    deliver(answer(G2));
    await renewal;
    // A request sent with G1 before the renewal comes back 401 now.
    await expect(grants.renewAfter(G1)).resolves.toBe(G2);
    expect(parent.postMessage).toHaveBeenCalledTimes(2);
  });
});

describe("withParentGrant", () => {
  test("sends the grant in its own header and nothing else", async () => {
    const { deliver, grants } = frame();
    const send = vi.fn(
      async (_headers: Record<string, string>) => new Response("{}", { status: 200 }),
    );
    const done = withParentGrant(grants, send);
    deliver(answer(G1));
    await done;
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0][0]).toEqual({ [PREVIEW_GRANT_HEADER]: G1 });
  });

  test("a 401 is retried once with a renewed grant; a second 401 is the answer", async () => {
    const { deliver, grants } = frame();
    const statuses = [401, 401, 200];
    const send = vi.fn(
      async (_headers: Record<string, string>) => new Response("{}", { status: statuses.shift() }),
    );
    const done = withParentGrant(grants, send);
    deliver(answer(G1));
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    deliver(answer(G2));
    const res = await done;
    expect(res.status).toBe(401);
    expect(send.mock.calls.map((c) => c[0][PREVIEW_GRANT_HEADER])).toEqual([G1, G2]);
  });
});

describe("pageParentGrant", () => {
  test("one handshake per page, for its exact origin only", async () => {
    vi.resetModules();
    const { pageParentGrant: page } = await import("./parent-grant");
    expect(page("*")).toBeUndefined();
    const a = page(HOST);
    expect(a).toBeDefined();
    expect(page(HOST)).toBe(a);
    expect(page("https://other.example.test")).toBeUndefined();
  });
});
