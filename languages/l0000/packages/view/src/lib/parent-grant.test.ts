// SPDX-License-Identifier: MIT
// The parent-grant handshake (lib/parent-grant.ts): who it listens to, what it
// sends, and that concurrent requests share one ask.
import { describe, test, expect, vi, afterEach } from "vitest";
import {
  createParentGrant,
  exactOrigin,
  fetchWithParentGrant,
  grantHost,
  PREVIEW_GRANT_HEADER,
  PREVIEW_GRANT_HOSTS,
  PreviewGrantUnavailable,
  RENEW_BEFORE_MS,
} from "./parent-grant";

const HOST = "https://console.graffiticode.org";
const API = "https://api.graffiticode.org";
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
  const grants = createParentGrant({
    targetOrigin: HOST,
    parent,
    self,
    now,
    timeoutMs,
    pageHostname: "l0000.graffiticode.org",
    apiOrigin: API,
  });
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
      "http://console.graffiticode.org",
      "javascript:alert(1)",
      "console.example.test",
    ]) {
      expect(exactOrigin(bad as any), String(bad)).toBeUndefined();
    }
  });
});

describe("grantHost: ?origin= selects a configured host, never adds one", () => {
  const onPage = { pageHostname: "l0000.graffiticode.org" };
  test("the console and the app, exactly", () => {
    expect(PREVIEW_GRANT_HOSTS).toEqual([
      "https://console.graffiticode.org",
      "https://app.graffiticode.org",
    ]);
    for (const host of PREVIEW_GRANT_HOSTS) expect(grantHost(host, onPage)).toBe(host);
  });

  test("any other origin, however exact, is none", () => {
    for (const other of [
      "https://evil.example.test",
      "https://console.graffiticode.org.evil.test",
      "https://sub.console.graffiticode.org",
      "https://graffiticode.org",
      "https://api.graffiticode.org",
      "https://l0000.graffiticode.org",
      "https://console.graffiticode.org:8443",
      "http://console.graffiticode.org",
      "http://localhost:3000",
      "*",
    ]) {
      expect(grantHost(other, onPage), other).toBeUndefined();
    }
  });

  test("a localhost host only when the View itself is on localhost (development)", () => {
    expect(grantHost("http://localhost:3000", { pageHostname: "localhost" })).toBe(
      "http://localhost:3000",
    );
    expect(grantHost("http://127.0.0.1:3000", { pageHostname: "127.0.0.1" })).toBe(
      "http://127.0.0.1:3000",
    );
    expect(grantHost("https://evil.example.test", { pageHostname: "localhost" })).toBeUndefined();
  });

  test("a parent grant needs one", () => {
    for (const targetOrigin of ["*", "https://evil.example.test"]) {
      expect(() =>
        createParentGrant({
          targetOrigin,
          parent: { postMessage: vi.fn() },
          self: { addEventListener() {}, removeEventListener() {} },
          ...onPage,
        }),
      ).toThrow();
    }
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
    deliver(answer("evil.sub.grant"), { origin: "https://sub.console.graffiticode.org" });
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

describe("fetchWithParentGrant", () => {
  const ok = () => new Response("{}", { status: 200 });
  type Init = RequestInit & { headers: Record<string, string> };

  test("sends the grant in its own header and nothing else credential-bearing, never through a redirect", async () => {
    const { deliver, grants } = frame();
    const fetchFn = vi.fn(async (_url: string, _init: Init) => ok());
    const done = fetchWithParentGrant(
      grants,
      `${API}/compile`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: "x",
          "graffiticode-preview-grant": "smuggled.grant.value",
        },
        body: "{}",
      },
      fetchFn as any,
    );
    deliver(answer(G1));
    await done;
    expect(fetchFn).toHaveBeenCalledTimes(1);
    const [url, init] = fetchFn.mock.calls[0];
    expect(url).toBe(`${API}/compile`);
    expect(init.headers).toEqual({
      "Content-Type": "application/json",
      [PREVIEW_GRANT_HEADER]: G1,
    });
    expect(init.redirect).toBe("error");
    expect(init.method).toBe("POST");
  });

  test("to the host's own origin (its relays) or the api only: anywhere else is refused before asking", async () => {
    const { parent, deliver, grants } = frame();
    const fetchFn = vi.fn(async (_url: string, _init: Init) => ok());
    for (const url of [`${HOST}/api/view/data?id=t1`, `${API}/data?id=t1`]) {
      const done = fetchWithParentGrant(grants, url, {}, fetchFn as any);
      deliver(answer(G1));
      await done;
    }
    expect(fetchFn.mock.calls.map((c) => c[0])).toEqual([
      `${HOST}/api/view/data?id=t1`,
      `${API}/data?id=t1`,
    ]);
    const asked = parent.postMessage.mock.calls.length;
    for (const url of [
      "https://evil.example.test/api/view/data",
      "https://app.graffiticode.org/api/view/data",
      "https://l0000.graffiticode.org/data",
      `http://api.graffiticode.org/data`,
      "/api/view/data",
      "not a url",
    ]) {
      await expect(fetchWithParentGrant(grants, url, {}, fetchFn as any), url).rejects.toEqual(
        new PreviewGrantUnavailable("destination"),
      );
    }
    expect(fetchFn).toHaveBeenCalledTimes(2);
    expect(parent.postMessage).toHaveBeenCalledTimes(asked);
  });

  test("a 401 is retried once with a renewed grant; a second 401 is the answer", async () => {
    const { deliver, grants } = frame();
    const statuses = [401, 401, 200];
    const fetchFn = vi.fn(
      async (_url: string, _init: Init) => new Response("{}", { status: statuses.shift() }),
    );
    const done = fetchWithParentGrant(grants, `${API}/data?id=t1`, {}, fetchFn as any);
    deliver(answer(G1));
    await vi.waitFor(() => expect(fetchFn).toHaveBeenCalledTimes(1));
    deliver(answer(G2));
    const res = await done;
    expect(res.status).toBe(401);
    expect(fetchFn.mock.calls.map((c) => c[1].headers[PREVIEW_GRANT_HEADER])).toEqual([G1, G2]);
    expect(fetchFn.mock.calls.map((c) => c[1].redirect)).toEqual(["error", "error"]);
  });
});

describe("pageParentGrant", () => {
  test("one handshake per page, for a configured host only", async () => {
    vi.resetModules();
    const { pageParentGrant: page } = await import("./parent-grant");
    expect(page("*")).toBeUndefined();
    expect(page("https://evil.example.test")).toBeUndefined();
    const a = page(HOST);
    expect(a).toBeDefined();
    expect(page(HOST)).toBe(a);
    expect(page("https://other.example.test")).toBeUndefined();
  });
});
