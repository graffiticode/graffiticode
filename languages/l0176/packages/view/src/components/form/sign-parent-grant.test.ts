// SPDX-License-Identifier: MIT
// L0176's signer under `?auth=parent` (G phase 3): it signs with the page's preview grant in
// Graffiticode-Preview-Grant and nothing else, to the host's relay or the api alike; ignores
// `?access_token=` then; renews once after a 401; and leaves the token and anonymous paths as
// they were.
import { describe, it, expect, vi, afterEach } from "vitest";
import { createParentGrant } from "@graffiticode/l0000-view";
import { parentSignerFor, signActivity, signGrantFor, signRelayFor, UNSIGNED_MESSAGE } from "./sign";

const HOST = "https://console.graffiticode.org";
const API = "https://api.graffiticode.org";
const G1 = "aaa.bbb.ccc";
const G2 = "ddd.eee.fff";
const ACTIVITY = { type: "items", data: { items: ["i1"] } };

afterEach(() => {
  window.history.replaceState({}, "", "/");
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

// A host that answers each ask with the next grant (null: it has none).
function host(grants: Array<string | null>) {
  const listeners = new Set<(e: MessageEvent) => void>();
  const parent = {
    postMessage: vi.fn((message: any) => {
      if (message?.type !== "auth-request") return;
      const grant = grants.shift() ?? null;
      queueMicrotask(() => {
        for (const fn of [...listeners])
          fn({
            data: { type: "auth", v: 1, grant },
            source: parent,
            origin: HOST,
          } as unknown as MessageEvent);
      });
    }),
  };
  const self = {
    addEventListener: (_: "message", fn: (e: MessageEvent) => void) => listeners.add(fn),
    removeEventListener: (_: "message", fn: (e: MessageEvent) => void) => listeners.delete(fn),
  };
  return { parent, grant: createParentGrant({ targetOrigin: HOST, parent, self, apiOrigin: API }) };
}

type Sent = { url: string; headers: Record<string, string>; body: any; redirect?: string };
function stubSign(statuses: number[] = []) {
  const sent: Sent[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init: any) => {
      sent.push({
        url: String(url),
        headers: { ...init.headers },
        body: JSON.parse(init.body),
        redirect: init.redirect,
      });
      const status = statuses.shift() ?? 200;
      return {
        status,
        ok: status === 200,
        json: async () =>
          status === 200 ? { request: { signed: true } } : { error: { message: "no" } },
      };
    }) as any,
  );
  return sent;
}
const credentialHeaders = (s: Sent) =>
  Object.keys(s.headers).filter((h) => /authorization|grant|token/i.test(h));

describe("signGrantFor", () => {
  it("is the page's grant only under ?auth=parent at a configured host", () => {
    expect(
      signGrantFor(`?auth=parent&origin=${encodeURIComponent("https://evil.example")}`),
    ).toBeUndefined();
    expect(signGrantFor(`?auth=parent&origin=${encodeURIComponent(HOST)}`)).toBeDefined();
    expect(signGrantFor(`?auth=parent&origin=*`)).toBeUndefined();
    expect(signGrantFor(`?auth=parent`)).toBeUndefined();
    expect(signGrantFor(`?origin=${encodeURIComponent(HOST)}&access_token=t`)).toBeUndefined();
  });
});

describe("signing under ?auth=parent", () => {
  it("stays unsigned and sends no activity when the parent origin is unapproved", async () => {
    const origin = "https://unapproved.example";
    const query = new URLSearchParams({
      id: "t1", auth: "parent", origin, url: `${origin}/api/view/data?id=t1`,
    });
    window.history.replaceState({}, "", `/form?${query}`);
    const sent = stubSign();
    const out = await signActivity(ACTIVITY);
    expect(out).toEqual({ message: UNSIGNED_MESSAGE });
    expect(sent).toHaveLength(0);
  });

  it("with both ?auth=parent and ?source=parent: signs with the grant, never by preview-sign to the parent", async () => {
    // The embedding page's signer (source=parent) is the same window as the grant's host.
    const search = `?id=t1&auth=parent&source=parent&origin=${encodeURIComponent(HOST)}`;
    window.history.replaceState({}, "", `/form${search}`);
    const sent = stubSign();
    const { parent, grant } = host([G1]);
    const signer = parentSignerFor(search, { parent } as unknown as Window);
    expect(signer).not.toBeNull();
    const out = await signActivity(ACTIVITY, API, null, { ...signer!, timeoutMs: 50 }, grant);
    expect(out.request).toEqual({ signed: true });
    expect(sent).toHaveLength(1);
    expect(sent[0].url).toBe(`${API}/preview/sign`);
    expect(credentialHeaders(sent[0])).toEqual(["Graffiticode-Preview-Grant"]);
    expect(sent[0].headers["Graffiticode-Preview-Grant"]).toBe(G1);
    // The handshake still ran; no preview-sign message went to the parent.
    expect(parent.postMessage.mock.calls).toEqual([[{ type: "auth-request", v: 1 }, HOST]]);
  });

  it("at the api: the grant only, in its own header", async () => {
    const sent = stubSign();
    const { grant } = host([G1]);
    const out = await signActivity(ACTIVITY, API, null, null, grant);
    expect(out.request).toEqual({ signed: true });
    expect(sent).toHaveLength(1);
    expect(sent[0].url).toBe(`${API}/preview/sign`);
    expect(credentialHeaders(sent[0])).toEqual(["Graffiticode-Preview-Grant"]);
    expect(sent[0].headers["Graffiticode-Preview-Grant"]).toBe(G1);
    expect(sent[0].body).toEqual({ activity: ACTIVITY });
    expect(sent[0].redirect).toBe("error");
  });

  it("through the host's relay: the grant only; ?access_token= is ignored", async () => {
    const search = `?id=t1&auth=parent&origin=${encodeURIComponent(HOST)}&access_token=stale-url-token&url=${encodeURIComponent(`${HOST}/api/view/data?id=t1`)}`;
    const relay = signRelayFor(search);
    expect(relay).toEqual({ url: `${HOST}/api/view/sign` });
    const sent = stubSign();
    const { grant } = host([G1]);
    await signActivity(ACTIVITY, API, relay, null, grant);
    expect(sent[0].url).toBe(`${HOST}/api/view/sign`);
    expect(credentialHeaders(sent[0])).toEqual(["Graffiticode-Preview-Grant"]);
    expect(sent[0].redirect).toBe("error");
  });

  it("anywhere but the host's origin or the api: unsigned, the host not asked, nothing sent", async () => {
    for (const [apiUrl, relay] of [
      ["https://api.evil.example", null],
      [API, { url: "https://evil.example/api/view/sign" }],
      [API, { url: "https://app.graffiticode.org/api/view/sign" }],
    ] as const) {
      const sent = stubSign();
      const { parent, grant } = host([G1]);
      const out = await signActivity(ACTIVITY, apiUrl, relay, null, grant);
      expect(out.message).toContain(UNSIGNED_MESSAGE);
      expect(sent).toHaveLength(0);
      expect(parent.postMessage).not.toHaveBeenCalled();
    }
  });

  it("a 401 asks the host again once and signs with the new grant", async () => {
    const sent = stubSign([401, 200]);
    const { parent, grant } = host([G1, G2]);
    const out = await signActivity(ACTIVITY, API, null, null, grant);
    expect(out.request).toEqual({ signed: true });
    expect(sent.map((s) => s.headers["Graffiticode-Preview-Grant"])).toEqual([G1, G2]);
    expect(parent.postMessage).toHaveBeenCalledTimes(2);
  });

  it("no grant from the host: unsigned, and nothing is sent", async () => {
    const sent = stubSign();
    const { grant } = host([null]);
    const out = await signActivity(ACTIVITY, API, null, null, grant);
    expect(out.message).toContain(UNSIGNED_MESSAGE);
    expect(sent).toHaveLength(0);
  });
});

describe("signing kept as before during migration", () => {
  it("the relay with ?access_token=: the token as Authorization", async () => {
    const search = `?id=t1&origin=${encodeURIComponent(HOST)}&access_token=legacy-token&url=${encodeURIComponent(`${HOST}/api/view/data?id=t1`)}`;
    const sent = stubSign();
    await signActivity(ACTIVITY, API, signRelayFor(search), null, undefined);
    expect(sent[0].headers).toEqual({
      "Content-Type": "application/json",
      Authorization: "legacy-token",
    });
  });

  it("the api with no relay: no credential at all", async () => {
    const sent = stubSign();
    await signActivity(ACTIVITY, API, null, null, undefined);
    expect(sent[0].headers).toEqual({ "Content-Type": "application/json" });
  });
});
