// @vitest-environment jsdom
// SPDX-License-Identifier: MIT
// L0013's own View (not the shared one: it keeps the Form's "Scraping… Ns" counter on screen while
// the snap loads) reporting its load in host protocol v2, as @graffiticode/l0000-view 0.6.0 does.
// These pin what the host sees for each way a load ends, and that nothing here fetches /data again:
// for L0013 a second load can mean a second scrape.
import { describe, it, expect, vi, afterEach } from "vitest";
import { createElement, act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { View } from "./View";
import { Form } from "../form";

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

const ORIGIN = "https://console.example";
const SNAP = { url: "https://storage.example/thumb.png", item: "item-7" };

let root: Root | undefined;
afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  document.body.innerHTML = "";
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const flush = () => act(async () => { await new Promise((r) => setTimeout(r, 0)); });

type Reply = { json: unknown } | { throws: Error };

// Mounts the View with `?id=…&origin=…` (each optional) and a /data that answers `reply` when
// `release()` is called (immediately unless `hold`).
async function open(reply: Reply, opts: { id?: string | null; origin?: string | null; hold?: boolean; url?: string } = {}) {
  const q = new URLSearchParams();
  if (opts.id !== null) q.set("id", opts.id ?? "task-1");
  if (opts.origin !== null) q.set("origin", opts.origin ?? ORIGIN);
  if (opts.url !== undefined) q.set("url", opts.url);
  window.history.replaceState({}, "", `/form?${q}`);
  const posted: { message: any; origin: string }[] = [];
  vi.spyOn(window.parent, "postMessage").mockImplementation(((message: any, origin: string) => {
    posted.push({ message, origin });
  }) as any);
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  const fetchSpy = vi.fn(async () => {
    if (opts.hold) await gate;
    if ("throws" in reply) throw reply.throws;
    return { ok: true, status: 200, json: async () => reply.json };
  });
  vi.stubGlobal("fetch", fetchSpy as any);
  const el = document.createElement("div");
  document.body.appendChild(el);
  root = createRoot(el);
  act(() => { root!.render(createElement(View, { Form })); });
  await flush();
  return { posted, messages: () => posted.map((p) => p.message), fetchSpy, el, release: async () => { release(); await flush(); } };
}

const ok = (data: unknown) => ({ json: { status: "success", data } });

describe("L0013 View: host protocol v2 for its load", () => {
  it("announces the load, then reports the loaded snap once, labelled as a load (edit 0)", async () => {
    const { posted, messages, fetchSpy } = await open(ok(SNAP));
    expect(posted.every((p) => p.origin === ORIGIN)).toBe(true);
    expect(messages()).toEqual([
      { type: "onload" },
      { type: "view-status", v: 2, phase: "loading" },
      { type: "data-updated", data: SNAP, v: 2, phase: "loaded", version: 1, editSeq: 0, source: "load" },
      { type: "view-status", v: 2, phase: "loaded", editSeq: 0, data: SNAP, errors: [] },
    ]);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(messages().some((m) => m.type === "update-result")).toBe(false);
  });

  it.each([
    ["empty data", {}],
    ["null data", null],
  ])("a successful load with %s is still reported as loaded, with that value", async (_label, data) => {
    const { messages } = await open(ok(data));
    const loaded = messages().filter((m) => m.type === "view-status" && m.phase === "loaded");
    expect(loaded).toEqual([{ type: "view-status", v: 2, phase: "loaded", editSeq: 0, data, errors: [] }]);
    expect(messages().find((m) => m.type === "data-updated")).toMatchObject({ data, source: "load", phase: "loaded" });
  });

  it("a warning-only load is accepted, with the warnings carried", async () => {
    const warnings = [{ message: "slow host", severity: "warning" }];
    const { messages } = await open(ok({ data: SNAP, errors: warnings }));
    expect(messages().at(-1)).toEqual({ type: "view-status", v: 2, phase: "loaded", editSeq: 0, data: SNAP, errors: warnings });
  });

  it.each([
    ["an error", { message: "capture refused", severity: "error" }],
    ["no severity", { message: "capture refused" }],
  ])("a load with a blocking diagnostic (%s) reports load-diagnostics and no accepted data", async (_label, diagnostic) => {
    const { messages, el } = await open(ok({ data: null, errors: [diagnostic] }));
    expect(messages().slice(2)).toEqual([
      { type: "data-updated", data: null, v: 2, phase: "load-diagnostics", version: 1, editSeq: 0, source: "load" },
      { type: "view-status", v: 2, phase: "load-diagnostics", errors: [diagnostic] },
    ]);
    expect(messages().some((m) => m.phase === "loaded")).toBe(false);
    // The Form still shows what came back, as before.
    expect(el.textContent).toContain("capture refused");
  });

  it("an error envelope is a failed load, with the reason, and reports no data", async () => {
    const { messages, el } = await open({ json: { status: "error", error: { message: "Forbidden" } } });
    expect(messages().slice(2)).toEqual([{ type: "view-status", v: 2, phase: "load-failed", reason: "Forbidden" }]);
    expect(el.textContent).toContain("Forbidden");
  });

  it("a request that throws is a failed load, with the reason, and reports no data", async () => {
    const { messages } = await open({ throws: new TypeError("Failed to fetch") });
    expect(messages().slice(2)).toEqual([{ type: "view-status", v: 2, phase: "load-failed", reason: "Failed to fetch" }]);
  });

  it("with no item, only onload is posted and nothing is fetched", async () => {
    const { messages, fetchSpy } = await open(ok(SNAP), { id: null });
    expect(messages()).toEqual([{ type: "onload" }]);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("with no origin, nothing is posted", async () => {
    const { posted } = await open(ok(SNAP), { origin: null });
    expect(posted).toEqual([]);
  });
});

describe("L0013 View: the running scrape", () => {
  it("keeps counting while hidden and shown again, and never fetches /data a second time", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const { el, fetchSpy, release, messages } = await open(ok(SNAP), { hold: true });
    expect(el.textContent).toContain("Scraping… 0s");
    act(() => { vi.advanceTimersByTime(2000); });
    expect(el.textContent).toContain("Scraping… 2s");
    // What the console's State tab does to the form: hide it (CSS), then show it again. Focus and
    // visibility events come with that in a browser.
    act(() => {
      el.style.display = "none";
      window.dispatchEvent(new Event("blur"));
      document.dispatchEvent(new Event("visibilitychange"));
    });
    act(() => { vi.advanceTimersByTime(3000); });
    act(() => {
      el.style.display = "";
      window.dispatchEvent(new Event("focus"));
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(el.textContent).toContain("Scraping… 5s");
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    await release();
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(messages().filter((m) => m.type === "view-status" && m.phase === "loaded")).toHaveLength(1);
    // The counter keeps running until the image itself loads (the Form's own behaviour).
    expect(el.querySelector("img")?.getAttribute("src")).toBe(SNAP.url);
  });
});

// Installation boundary I4: L0013 applies the shared View's relay rule (l0000-view's
// dataSourceFor), and still loads exactly once, with GET, and never recompiles.
describe("L0013 View: where it loads (the attesting relay)", () => {
  // jsdom runs on localhost, so apiUrl() is the local api, as in development.
  const API = "http://localhost:3100";
  const RELAY = `${ORIGIN}/api/view/data`;
  const only = (fetchSpy: ReturnType<typeof vi.fn>) => {
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const [url, init] = fetchSpy.mock.calls[0] as unknown as [string, RequestInit | undefined];
    expect(init?.method ?? "GET").toBe("GET");
    expect(init?.body).toBeUndefined();
    const u = new URL(url);
    return { base: `${u.origin}${u.pathname}`, query: Object.fromEntries(u.searchParams) };
  };

  it("a relay ?url= on the origin is fetched once, at the relay, with the generations kept", async () => {
    const { fetchSpy, messages } = await open(ok(SNAP), { url: `${RELAY}?id=task-1&generation=g1&generations=g1,g2` });
    expect(only(fetchSpy)).toEqual({ base: RELAY, query: { id: "task-1", generation: "g1", generations: "g1,g2" } });
    expect(messages().filter((m) => m.type === "data-updated")).toHaveLength(1);
  });

  it("the api's own /data ?url= keeps its generations, at the api (a change from before, with attestation off too)", async () => {
    const { fetchSpy } = await open(ok(SNAP), { url: `${API}/data?id=task-1&generations=g3` });
    expect(only(fetchSpy)).toEqual({ base: `${API}/data`, query: { id: "task-1", generations: "g3" } });
  });

  it.each([
    ["the wrong id", `${RELAY}?id=task-2&generation=g1`],
    ["a foreign origin", `https://evil.example/api/view/data?id=task-1&generation=g1`],
    ["plain HTTP", `http://console.example/api/view/data?id=task-1&generation=g1`],
    ["a connection", `${RELAY}?id=task-1&connection=conn-1&generation=g1`],
    ["the wrong path", `${ORIGIN}/api/view/other?id=task-1&generation=g1`],
    ["an unparseable url", "not a url"],
  ])("a relay ?url= with %s is fetched once at the api's /data, with nothing from it", async (_label, url) => {
    const { fetchSpy } = await open(ok(SNAP), { url });
    expect(only(fetchSpy)).toEqual({ base: `${API}/data`, query: { id: "task-1" } });
  });

  it("with no ?url=, it is fetched once at the api's /data, as before", async () => {
    const { fetchSpy } = await open(ok(SNAP));
    expect(only(fetchSpy)).toEqual({ base: `${API}/data`, query: { id: "task-1" } });
  });

  it("a relay load carries the user's token, as the api load does, and nothing else", async () => {
    const q = new URLSearchParams({ id: "task-1", origin: ORIGIN, access_token: "user-token", url: `${RELAY}?id=task-1` });
    window.history.replaceState({}, "", `/form?${q}`);
    vi.spyOn(window.parent, "postMessage").mockImplementation((() => {}) as any);
    const fetchSpy = vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ status: "success", data: SNAP }) }));
    vi.stubGlobal("fetch", fetchSpy as any);
    const el = document.createElement("div");
    document.body.appendChild(el);
    root = createRoot(el);
    act(() => { root!.render(createElement(View, { Form })); });
    await flush();
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const [url, init] = fetchSpy.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe(`${RELAY}?id=task-1`);
    expect(init.headers).toEqual({ Authorization: "user-token" });
  });
});

