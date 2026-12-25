// SPDX-License-Identifier: MIT
/**
 * `?auth=parent` through the shared View (G phase 3): its data load and its recompiles carry
 * the host's preview grant in `Graffiticode-Preview-Grant` and nothing else, ask for it only
 * from the framing window at `?origin=`, renew it after a 401, and leave the public and
 * `?access_token=` paths as they were.
 */
import { describe, test, expect, beforeEach, afterEach, vi } from "vitest";
import { render, screen, waitFor, act, cleanup } from "@testing-library/react";
import { SWRConfig } from "swr";
import React from "react";
import type { FormProps } from "./view";

const HOST = "https://console.graffiticode.org";
const G1 = "aaa.bbb.ccc";
const G2 = "ddd.eee.fff";

let apply!: (a: { type: string; args?: any }) => void;
let lastData: any;
const Form = ({ state }: FormProps) => {
  apply = state.apply;
  lastData = state.data;
  return <div data-testid="form">{JSON.stringify(state.data)}</div>;
};
const Wrapper = ({ children }: { children: React.ReactNode }) => (
  <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>{children}</SWRConfig>
);
async function loadView() {
  vi.resetModules();
  return (await import("./view")).View;
}
const setSearch = (qs: string) => window.history.replaceState({}, "", `/form${qs}`);
const tick = (ms: number) =>
  act(async () => {
    await new Promise((r) => setTimeout(r, ms));
  });

// What each request carried: its URL and its headers, as sent.
type Sent = {
  url: string;
  method: string;
  headers: Record<string, string>;
  redirect?: string;
  body?: any;
};
function stubApi(statuses: number[] = []) {
  const sent: Sent[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init: any = {}) => {
      sent.push({
        url: String(url),
        method: init.method ?? "GET",
        headers: { ...(init.headers ?? {}) },
        redirect: init.redirect,
        body: init.body ? JSON.parse(init.body) : undefined,
      });
      const status = statuses.shift() ?? 200;
      const body =
        status === 200
          ? {
              status: "success",
              data: { stored: true, ...(init.body ? JSON.parse(init.body).data : {}) },
            }
          : { status: "error", error: { message: "unauthorized" } };
      return { status, json: async () => body } as unknown as Response;
    }) as any,
  );
  return sent;
}

// The host: answers the View's auth-request from the window that framed it (in jsdom, the
// View's own window is window.parent), at its origin.
let asks: Array<{ message: any; targetOrigin: string }> = [];
const answer = (grant: string | null, { origin = HOST, source = window as any } = {}) =>
  act(async () => {
    window.dispatchEvent(
      new MessageEvent("message", {
        data: {
          type: "auth",
          v: 1,
          grant,
          expiresAt: new Date(Date.now() + 300_000).toISOString(),
        },
        origin,
        source,
      }),
    );
  });

beforeEach(() => {
  setSearch("");
  asks = [];
  vi.spyOn(window, "postMessage").mockImplementation(((message: any, targetOrigin: any) => {
    if (message?.type === "auth-request") asks.push({ message, targetOrigin });
  }) as any);
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const credentialHeaders = (s: Sent) =>
  Object.keys(s.headers)
    .filter((h) => /authorization|grant|token/i.test(h))
    .sort();

describe("?auth=parent", () => {
  test("the data load waits for the host's grant and carries it only in its own header", async () => {
    setSearch(`?id=t1&auth=parent&origin=${encodeURIComponent(HOST)}&access_token=stale-url-token`);
    const sent = stubApi();
    const View = await loadView();
    render(
      <Wrapper>
        <View Form={Form} />
      </Wrapper>,
    );
    await waitFor(() => expect(asks.length).toBe(1));
    expect(asks[0]).toEqual({ message: { type: "auth-request", v: 1 }, targetOrigin: HOST });
    expect(sent).toHaveLength(0);
    await answer(G1);
    await waitFor(() => expect(screen.getByTestId("form")).toBeTruthy());
    expect(sent).toHaveLength(1);
    expect(credentialHeaders(sent[0])).toEqual(["Graffiticode-Preview-Grant"]);
    expect(sent[0].headers["Graffiticode-Preview-Grant"]).toBe(G1);
    // ?access_token= is ignored, and no credential is ever put in a URL.
    expect(sent[0].url).not.toMatch(/token|grant/i);
    expect(new URL(sent[0].url).searchParams.get("id")).toBe("t1");
    expect(sent[0].redirect).toBe("error");
  });

  test("an answer from another window or origin is ignored", async () => {
    setSearch(`?id=t1&auth=parent&origin=${encodeURIComponent(HOST)}`);
    const sent = stubApi();
    const View = await loadView();
    render(
      <Wrapper>
        <View Form={Form} />
      </Wrapper>,
    );
    await waitFor(() => expect(asks.length).toBe(1));
    await answer("evil.origin.grant", { origin: "https://evil.example.test" });
    await answer("evil.window.grant", { source: { postMessage() {} } });
    await tick(20);
    expect(sent).toHaveLength(0);
    await answer(G1);
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0].headers["Graffiticode-Preview-Grant"]).toBe(G1);
  });

  test("a recompile carries the grant too, and a 401 renews it once, every request sharing the ask", async () => {
    setSearch(`?id=t1&auth=parent&origin=${encodeURIComponent(HOST)}`);
    // The load succeeds; the first recompile is refused (the grant expired).
    const sent = stubApi([200, 401]);
    const View = await loadView();
    render(
      <Wrapper>
        <View Form={Form} />
      </Wrapper>,
    );
    await waitFor(() => expect(asks.length).toBe(1));
    await answer(G1);
    await waitFor(() => expect(screen.getByTestId("form")).toBeTruthy());
    await act(async () => {
      apply({ type: "update", args: { answer: 1 } });
    });
    await waitFor(() => expect(asks.length).toBe(2));
    await answer(G2);
    await waitFor(() => expect(sent).toHaveLength(3));
    const compiles = sent.filter((s) => s.method === "POST");
    expect(compiles.map((s) => s.headers["Graffiticode-Preview-Grant"])).toEqual([G1, G2]);
    for (const s of compiles) {
      expect(credentialHeaders(s)).toEqual(["Graffiticode-Preview-Grant"]);
      expect(s.redirect).toBe("error");
    }
    await waitFor(() => expect(lastData).toMatchObject({ answer: 1 }));
  });

  test("an edit to a multi-task chain recompiles exactly the granted chain, untrimmed", async () => {
    // The api's grant-scope check takes the chain the grant was minted for, byte for byte.
    setSearch(
      `?id=${encodeURIComponent("code1+data1")}&auth=parent&origin=${encodeURIComponent(HOST)}`,
    );
    const sent = stubApi();
    const View = await loadView();
    render(
      <Wrapper>
        <View Form={Form} />
      </Wrapper>,
    );
    await waitFor(() => expect(asks.length).toBe(1));
    await answer(G1);
    await waitFor(() => expect(screen.getByTestId("form")).toBeTruthy());
    expect(new URL(sent[0].url).searchParams.get("id")).toBe("code1+data1");
    await act(async () => {
      apply({ type: "update", args: { answer: 1 } });
    });
    await waitFor(() => expect(sent.filter((s) => s.method === "POST")).toHaveLength(1));
    expect(sent.find((s) => s.method === "POST")!.body).toEqual({
      id: "code1+data1",
      data: { stored: true, answer: 1 },
    });
  });

  test("through the host's relay: the grant goes to the relay on the host's origin, never redirected", async () => {
    const relay = `${HOST}/api/view/data?id=t1`;
    setSearch(
      `?id=t1&auth=parent&origin=${encodeURIComponent(HOST)}&url=${encodeURIComponent(relay)}`,
    );
    const sent = stubApi();
    const View = await loadView();
    render(
      <Wrapper>
        <View Form={Form} />
      </Wrapper>,
    );
    await waitFor(() => expect(asks.length).toBe(1));
    await answer(G1);
    await waitFor(() => expect(screen.getByTestId("form")).toBeTruthy());
    await act(async () => {
      apply({ type: "update", args: { answer: 1 } });
    });
    await waitFor(() => expect(sent).toHaveLength(2));
    expect(sent.map((s) => new URL(s.url).origin + new URL(s.url).pathname)).toEqual([
      `${HOST}/api/view/data`,
      `${HOST}/api/view/compile`,
    ]);
    for (const s of sent) {
      expect(s.headers["Graffiticode-Preview-Grant"]).toBe(G1);
      expect(s.redirect).toBe("error");
    }
  });

  test("without a configured host at ?origin= there is no parent to ask: nothing is posted and no credential sent", async () => {
    // ?origin= only selects a configured host (PREVIEW_GRANT_HOSTS); an exact but unlisted
    // origin, and a relay on it, get no ask and no grant.
    const evil = "https://evil.example.test";
    for (const origin of [
      "",
      "&origin=*",
      `&origin=${encodeURIComponent("http://console.graffiticode.org")}`,
      `&origin=${encodeURIComponent(evil)}`,
      `&origin=${encodeURIComponent(evil)}&url=${encodeURIComponent(`${evil}/api/view/data?id=t1`)}`,
    ]) {
      cleanup();
      asks = [];
      setSearch(`?id=t1&auth=parent${origin}&access_token=stale-url-token`);
      const sent = stubApi();
      const View = await loadView();
      render(
        <Wrapper>
          <View Form={Form} />
        </Wrapper>,
      );
      await waitFor(() => expect(sent).toHaveLength(1));
      expect(asks).toHaveLength(0);
      expect(sent[0].headers).toMatchObject({ Authorization: "" });
      expect(credentialHeaders(sent[0])).toEqual(["Authorization"]);
    }
  });

  test("a host's accessToken prop wins over ?auth=parent", async () => {
    setSearch(`?id=t1&auth=parent&origin=${encodeURIComponent(HOST)}`);
    const sent = stubApi();
    const View = await loadView();
    render(
      <Wrapper>
        <View Form={Form} accessToken="prop-token" />
      </Wrapper>,
    );
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(asks).toHaveLength(0);
    expect(sent[0].headers).toEqual({ Authorization: "prop-token" });
  });
});

describe("the paths kept during migration", () => {
  test("a public item: an empty Authorization, as before, and no ask", async () => {
    setSearch(`?id=t1&origin=${encodeURIComponent(HOST)}`);
    const sent = stubApi();
    const View = await loadView();
    render(
      <Wrapper>
        <View Form={Form} />
      </Wrapper>,
    );
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(asks).toHaveLength(0);
    expect(sent[0].headers).toEqual({ Authorization: "" });
  });

  test("?access_token=: sent as Authorization, as before, and no ask", async () => {
    setSearch(`?id=t1&origin=${encodeURIComponent(HOST)}&access_token=legacy-token`);
    const sent = stubApi();
    const View = await loadView();
    render(
      <Wrapper>
        <View Form={Form} />
      </Wrapper>,
    );
    await waitFor(() => expect(screen.getByTestId("form")).toBeTruthy());
    await act(async () => {
      apply({ type: "update", args: { answer: 1 } });
    });
    await waitFor(() => expect(sent).toHaveLength(2));
    expect(asks).toHaveLength(0);
    expect(sent[0].headers).toEqual({ Authorization: "legacy-token" });
    expect(sent[0].redirect).toBeUndefined();
    expect(sent[1].headers).toMatchObject({ Authorization: "legacy-token" });
    expect(credentialHeaders(sent[1])).toEqual(["Authorization"]);
  });

  test("a multi-task chain without a grant: the recompile trims to the code task, as before", async () => {
    setSearch(
      `?id=${encodeURIComponent("code1+data1")}&origin=${encodeURIComponent(HOST)}&access_token=legacy-token`,
    );
    const sent = stubApi();
    const View = await loadView();
    render(
      <Wrapper>
        <View Form={Form} />
      </Wrapper>,
    );
    await waitFor(() => expect(screen.getByTestId("form")).toBeTruthy());
    await act(async () => {
      apply({ type: "update", args: { answer: 1 } });
    });
    await waitFor(() => expect(sent).toHaveLength(2));
    expect(sent[1].body).toEqual({ id: "code1", data: { stored: true, answer: 1 } });
  });
});
