// @vitest-environment jsdom
// SPDX-License-Identifier: MIT
// L0013's own View under `?auth=parent` (G phase 3): its one load carries the host's preview
// grant only in Graffiticode-Preview-Grant, asks for it only from the framing window at
// `?origin=`, and leaves the public and `?access_token=` loads as they were. A 401 is asked
// again once: the api refused the grant before anything ran, so no second scrape starts.
import { describe, it, expect, vi, afterEach } from "vitest";
import { createElement, act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { View } from "./View";
import { Form } from "../form";

// Each test is a new page: a fresh handshake each time. (That the page shares one is
// l0000-view's own test; a package in node_modules isn't reloaded between tests here.)
vi.mock("@graffiticode/l0000-view", async (importOriginal) => {
  const m = await importOriginal<any>();
  return {
    ...m,
    pageParentGrant: (origin: string) => {
      const host = m.grantHost(origin);
      return host ? m.createParentGrant({ targetOrigin: host }) : undefined;
    },
  };
});

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

const ORIGIN = "https://console.graffiticode.org";
const SNAP = { url: "https://storage.example/thumb.png", item: "item-7" };
const G1 = "aaa.bbb.ccc";
const G2 = "ddd.eee.fff";

let root: Root | undefined;
afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  document.body.innerHTML = "";
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
const flush = () =>
  act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });

type Sent = { url: string; headers: Record<string, string>; redirect?: string };
async function open(search: string, statuses: number[] = []) {
  window.history.replaceState({}, "", `/form?${search}`);
  const asks: { message: any; origin: string }[] = [];
  vi.spyOn(window.parent, "postMessage").mockImplementation(((message: any, origin: string) => {
    if (message?.type === "auth-request") asks.push({ message, origin });
  }) as any);
  const sent: Sent[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init: any = {}) => {
      sent.push({
        url: String(url),
        headers: { ...(init.headers ?? {}) },
        redirect: init.redirect,
      });
      const status = statuses.shift() ?? 200;
      return {
        ok: status === 200,
        status,
        json: async () =>
          status === 200
            ? { status: "success", data: SNAP }
            : { status: "error", error: { message: "unauthorized" } },
      };
    }) as any,
  );
  const el = document.createElement("div");
  document.body.appendChild(el);
  root = createRoot(el);
  act(() => {
    root!.render(createElement(View, { Form }));
  });
  await flush();
  return { asks, sent };
}
const answer = async (grant: string, { origin = ORIGIN, source = window.parent as any } = {}) => {
  await act(async () => {
    window.dispatchEvent(
      new MessageEvent("message", { data: { type: "auth", v: 1, grant }, origin, source }),
    );
  });
  await flush();
};
const credentialHeaders = (s: Sent) =>
  Object.keys(s.headers).filter((h) => /authorization|grant|token/i.test(h));

describe("L0013 View: ?auth=parent", () => {
  it("waits for the host's grant, and its one load carries it only in its own header", async () => {
    const { asks, sent } = await open(
      `id=task-1&auth=parent&origin=${encodeURIComponent(ORIGIN)}&access_token=stale-url-token`,
    );
    expect(asks).toEqual([{ message: { type: "auth-request", v: 1 }, origin: ORIGIN }]);
    expect(sent).toHaveLength(0);
    await answer(G1);
    expect(sent).toHaveLength(1);
    expect(credentialHeaders(sent[0])).toEqual(["Graffiticode-Preview-Grant"]);
    expect(sent[0].headers["Graffiticode-Preview-Grant"]).toBe(G1);
    expect(sent[0].url).not.toMatch(/token|grant/i);
    expect(sent[0].redirect).toBe("error");
  });

  it("ignores an answer from another window or another origin", async () => {
    const { sent } = await open(`id=task-1&auth=parent&origin=${encodeURIComponent(ORIGIN)}`);
    await answer("evil.origin.grant", { origin: "https://evil.example" });
    await answer("evil.window.grant", { source: { postMessage() {} } });
    expect(sent).toHaveLength(0);
    await answer(G1);
    expect(sent.map((s) => s.headers["Graffiticode-Preview-Grant"])).toEqual([G1]);
  });

  it("a 401 asks the host again once, then loads with the new grant", async () => {
    const { asks, sent } = await open(
      `id=task-1&auth=parent&origin=${encodeURIComponent(ORIGIN)}`,
      [401],
    );
    await answer(G1);
    expect(asks).toHaveLength(2);
    await answer(G2);
    expect(sent.map((s) => s.headers["Graffiticode-Preview-Grant"])).toEqual([G1, G2]);
  });

  it("without a configured host at ?origin= there is no parent to ask: a public load, no credential", async () => {
    for (const origin of ["*", "https://evil.example"]) {
      act(() => root?.unmount());
      const { asks, sent } = await open(
        `id=task-1&auth=parent&origin=${encodeURIComponent(origin)}&access_token=stale-url-token`,
      );
      expect(asks).toHaveLength(0);
      expect(sent).toHaveLength(1);
      expect(sent[0].headers).toEqual({ Authorization: "" });
    }
  });
});

describe("L0013 View: the loads kept during migration", () => {
  it("?access_token= is sent as Authorization, as before, with no ask", async () => {
    const { asks, sent } = await open(
      `id=task-1&origin=${encodeURIComponent(ORIGIN)}&access_token=legacy-token`,
    );
    expect(asks).toHaveLength(0);
    expect(sent.map((s) => s.headers)).toEqual([{ Authorization: "legacy-token" }]);
  });

  it("a public item: an empty Authorization, as before, with no ask", async () => {
    const { asks, sent } = await open(`id=task-1&origin=${encodeURIComponent(ORIGIN)}`);
    expect(asks).toHaveLength(0);
    expect(sent.map((s) => s.headers)).toEqual([{ Authorization: "" }]);
  });
});
