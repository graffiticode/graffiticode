// SPDX-License-Identifier: MIT
/**
 * The View is the SHARED harness every child language inherits, so a state bug here corrupts
 * all of them. These tests assert on the DATA MODEL and on REQUEST COUNTS, not on markup: the
 * reported failures ("the sheet reloads and erases my edits", "it flickers") both settle to
 * plausible-looking markup, so any "is the text on screen" assertion passes right through them.
 */
import { describe, test, expect, beforeEach, afterEach, vi } from "vitest";
import { render, screen, waitFor, act, cleanup } from "@testing-library/react";
import { SWRConfig } from "swr";
import React from "react";
import type { FormProps } from "./view";

let renders = 0;
let lastData: any;
let lastExpired: boolean | undefined;
let lastErrors: any[] | undefined;
let apply!: (a: { type: string; args?: any }) => void;

const CountingForm = ({ state }: FormProps) => {
  renders++;
  lastData = state.data;
  lastExpired = state.expired;
  lastErrors = state.errors;
  apply = state.apply;
  return <div data-testid="form">{JSON.stringify(state.data)}</div>;
};

/** SWR's cache is module-global; give each test its own so keys can't leak between them. */
const Wrapper = ({ children }: { children: React.ReactNode }) => (
  <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>{children}</SWRConfig>
);

async function loadView() {
  vi.resetModules();
  return (await import("./view")).View;
}

const setSearch = (qs: string) => window.history.replaceState({}, "", `/form${qs}`);
const tick = (ms: number) => act(async () => { await new Promise((r) => setTimeout(r, ms)); });

beforeEach(() => { renders = 0; lastData = undefined; lastExpired = undefined; lastErrors = undefined; setSearch(""); });
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

/**
 * A compile server that behaves like the real one: it returns the FULL form state, derived
 * from the posted data, after a settable delay. `latency` is what exposes the interleaving.
 */
function stubApi({ stored, latency = 0 }: { stored: any; latency?: number }) {
  const compilePosts: any[] = [];
  const fetchSpy = vi.fn(async (url: string, init?: any) => {
    if (String(url).includes("/compile")) {
      const body = JSON.parse(init.body);
      compilePosts.push(body.data);
      const posted = body.data ?? {};
      if (latency) await new Promise((r) => setTimeout(r, latency));
      // The compiled form: stored cells overlaid with whatever the learner has entered.
      return { json: async () => ({ status: "success", data: { ...stored, ...posted } }) };
    }
    return { json: async () => ({ status: "success", data: stored }) };
  });
  vi.stubGlobal("fetch", fetchSpy as any);
  return { fetchSpy, compilePosts };
}

describe("View", () => {
  test("renders data supplied in the `data` search param", async () => {
    // The embed is loaded with ?data=... when there is no stored id (the MCP/preview path).
    // `apply` mutates an external store, so nothing re-renders unless the View makes it.
    setSearch(`?data=${encodeURIComponent(JSON.stringify({ title: "Preview", cells: { A1: "x" } }))}`);
    stubApi({ stored: {} });
    const View = await loadView();

    render(<Wrapper><View Form={CountingForm} /></Wrapper>);

    await waitFor(() => expect(screen.queryByTestId("form")).toBeTruthy());
    expect(lastData).toEqual({ title: "Preview", cells: { A1: "x" } });
  });

  test("an edit made while a compile is in flight is not erased by that compile", async () => {
    // THE REPORTED BUG. Edit A starts a compile. Edit B lands before it returns. The response
    // to A carries the pre-B data model, and applying it wholesale reverts B.
    setSearch("?id=abc123");
    stubApi({ stored: { cells: { A1: "1" } }, latency: 60 });
    const View = await loadView();

    render(<Wrapper><View Form={CountingForm} /></Wrapper>);
    await waitFor(() => expect(screen.getByTestId("form")).toBeTruthy());
    await tick(50);

    await act(async () => { apply({ type: "update", args: { cells: { A1: "2" } } }); });
    await tick(10);
    await act(async () => { apply({ type: "update", args: { cells: { A1: "22" } } }); });
    await tick(300);

    expect(lastData.cells, "the learner's most recent edit was overwritten").toEqual({ A1: "22" });
  });

  test("re-entering a previous value does not replay a cached compile", async () => {
    // SWR keys the compile on the data itself, so returning a cell to a value it already held
    // hits a warm cache entry and applies a STALE compiled model during render.
    setSearch("?id=abc123");
    const { compilePosts } = stubApi({ stored: { cells: { A1: "1" }, n: 0 } });
    const View = await loadView();

    render(<Wrapper><View Form={CountingForm} /></Wrapper>);
    await waitFor(() => expect(screen.getByTestId("form")).toBeTruthy());
    await tick(50);

    for (const v of ["2", "3", "2"]) {
      await act(async () => { apply({ type: "update", args: { cells: { A1: v } } }); });
      await tick(60);
    }

    expect(lastData.cells).toEqual({ A1: "2" });
    expect(compilePosts.length, "an edit was served from cache instead of recompiled").toBe(3);
  });

  test("an action that changes nothing does not re-render or recompile", async () => {
    // The reducer returns `prev` untouched when an action leaves the model equal. That check used
    // to be two full serializations of the whole model, per action; it is structural now, and this
    // pins the behaviour it protects rather than the mechanism.
    setSearch("?id=abc123");
    const { compilePosts } = stubApi({ stored: { cells: { A1: "1" } } });
    const View = await loadView();

    render(<Wrapper><View Form={CountingForm} /></Wrapper>);
    await waitFor(() => expect(screen.getByTestId("form")).toBeTruthy());
    await tick(60);

    const before = renders;
    const compilesBefore = compilePosts.length;
    // A fresh object each time, so identity cannot be what makes this pass.
    for (let i = 0; i < 3; i++) {
      await act(async () => { apply({ type: "update", args: { cells: { A1: "1" } } }); });
      await tick(20);
    }

    expect(renders, "an unchanged model re-rendered the Form").toBe(before);
    expect(compilePosts.length, "an unchanged model triggered a recompile").toBe(compilesBefore);
  });

  test("key order alone is not a change", async () => {
    // The stringify comparison this replaces was key-ORDER sensitive, so a model whose keys were
    // rebuilt in a different order counted as changed and forced a recompile. Content is what
    // matters.
    setSearch("?id=abc123");
    const { compilePosts } = stubApi({ stored: { title: "Sheet" } });
    const View = await loadView();

    render(<Wrapper><View Form={CountingForm} /></Wrapper>);
    await waitFor(() => expect(screen.getByTestId("form")).toBeTruthy());
    await tick(60);

    await act(async () => { apply({ type: "update", args: { cells: { A1: "1", B1: "2" } } }); });
    await tick(60);
    const compilesAfterFirst = compilePosts.length;

    await act(async () => { apply({ type: "update", args: { cells: { B1: "2", A1: "1" } } }); });
    await tick(60);

    expect(compilePosts.length, "reordered keys counted as a change").toBe(compilesAfterFirst);
  });

  test("settles after loading — it does not re-render forever", async () => {
    setSearch("?id=abc123");
    stubApi({ stored: { title: "Sheet" } });
    const View = await loadView();

    render(<Wrapper><View Form={CountingForm} /></Wrapper>);
    await waitFor(() => expect(screen.getByTestId("form")).toBeTruthy());
    const settled = renders;
    await tick(150);

    expect(renders - settled, `re-rendered ${renders - settled} times after settling`).toBe(0);
  });

  test("a learner response is kept, not silently discarded", async () => {
    // `response` used to fall to the reducer's `default:` branch, which returns the model
    // unchanged — every answer typed into an L0166/L0179 sheet or an L0175 item was dropped.
    setSearch("?id=abc123");
    stubApi({ stored: { interaction: { cells: { A1: { text: "1" } } } } });
    const View = await loadView();

    render(<Wrapper><View Form={CountingForm} /></Wrapper>);
    await waitFor(() => expect(screen.getByTestId("form")).toBeTruthy());
    await tick(50);

    await act(async () => { apply({ type: "response", args: { cells: { B3: { text: "60" } } } }); });
    await tick(80);

    expect(lastData.cells, "the learner's response was discarded").toEqual({ B3: { text: "60" } });
  });

  test("focus is tracked and does not trigger a recompile", async () => {
    setSearch("?id=abc123");
    const { compilePosts } = stubApi({ stored: { interaction: { cells: {} } } });
    const View = await loadView();

    render(<Wrapper><View Form={CountingForm} /></Wrapper>);
    await waitFor(() => expect(screen.getByTestId("form")).toBeTruthy());
    await tick(50);

    await act(async () => { apply({ type: "focus", args: { type: "cell", name: "B3" } }); });
    await tick(80);

    expect(lastData.focus).toEqual({ type: "cell", name: "B3" });
    expect(compilePosts.length, "selecting a cell should not recompile").toBe(0);
  });

  test("a compile result MERGES over the model rather than replacing it", async () => {
    // Replacing discards client-side state, which is what made the whole sheet re-initialize
    // on every edit.
    setSearch("?id=abc123");
    stubApi({ stored: { interaction: { cells: {} }, title: "Sheet" } });
    const View = await loadView();

    render(<Wrapper><View Form={CountingForm} /></Wrapper>);
    await waitFor(() => expect(screen.getByTestId("form")).toBeTruthy());
    await tick(50);

    await act(async () => { apply({ type: "focus", args: { type: "cell", name: "B3" } }); });
    await act(async () => { apply({ type: "update", args: { cells: { A1: "9" } } }); });
    await tick(120);

    expect(lastData.title).toBe("Sheet");
    expect(lastData.focus, "client-side focus was wiped by the compile response").toEqual({
      type: "cell",
      name: "B3",
    });
  });

  test('formModel "loaded": an uncontrolled Form is not re-seeded by its own edits', async () => {
    // THE FLASH. L0166's TableEditor rebuilds its whole ProseMirror document — and puts the
    // caret back in A1 — whenever the IDENTITY of interaction.cells changes. Handing it back
    // the edit it just reported re-seeds it on every commit: the grid redraws and the
    // selection jumps. The live model must still carry the edit for postMessage and compiles.
    setSearch("?id=abc123");
    stubApi({ stored: { interaction: { cells: { A1: { text: "1" } } } } });
    const View = await loadView();

    render(<Wrapper><View Form={CountingForm} formModel="loaded" /></Wrapper>);
    await waitFor(() => expect(screen.getByTestId("form")).toBeTruthy());
    await tick(50);

    const seeded = lastData;
    expect(seeded.interaction.cells.A1.text, "the stored model never reached the Form").toBe("1");

    await act(async () => { apply({ type: "update", args: { interaction: { cells: { A1: { text: "7" } } } } }); });
    await tick(120);

    expect(lastData, "the Form was re-seeded from its own edit").toBe(seeded);
  });

  test('formModel "loaded" still posts and compiles the live model', async () => {
    // Freezing what the Form RENDERS must not freeze what the harness REPORTS: the learner's
    // edit still has to reach the host and the compiler, or the answer is lost.
    setSearch("?id=abc123&origin=https://host.example");
    const { compilePosts } = stubApi({ stored: { interaction: { cells: { A1: { text: "1" } } } } });
    const posted: any[] = [];
    const parent = { postMessage: (m: any) => posted.push(m) };
    vi.stubGlobal("parent", parent as any);
    Object.defineProperty(window, "parent", { value: parent, configurable: true });
    const View = await loadView();

    render(<Wrapper><View Form={CountingForm} formModel="loaded" /></Wrapper>);
    await waitFor(() => expect(screen.getByTestId("form")).toBeTruthy());
    await tick(50);

    await act(async () => { apply({ type: "update", args: { cells: { A1: { text: "7" } } } }); });
    await tick(120);

    expect(compilePosts.at(-1)?.cells, "the edit never reached the compiler").toEqual({
      A1: { text: "7" },
    });
    const updates = posted.filter((m) => m.type === "data-updated");
    expect(updates.at(-1)?.data.cells, "the edit never reached the host").toEqual({
      A1: { text: "7" },
    });
  });

  test('formModel defaults to "live": a controlled Form still sees every change', async () => {
    setSearch("?id=abc123");
    stubApi({ stored: { cells: { A1: "1" } } });
    const View = await loadView();

    render(<Wrapper><View Form={CountingForm} /></Wrapper>);
    await waitFor(() => expect(screen.getByTestId("form")).toBeTruthy());
    await tick(50);

    await act(async () => { apply({ type: "update", args: { cells: { A1: "7" } } }); });
    await tick(120);

    expect(lastData.cells, "the default stopped reflecting edits to the Form").toEqual({ A1: "7" });
  });

  test("a language `reduce` claims actions and falls through for the rest", async () => {
    // L0179 needs `update` to merge cell text into interaction.cells rather than onto the top
    // level. Anything it does not claim must still get the generic behaviour.
    setSearch("?id=abc123");
    stubApi({ stored: { interaction: { cells: { A1: { text: "1", assess: { points: 2 } } } } } });
    const View = await loadView();

    const spreadsheetReduce = (data: any, { type, args }: { type: string; args?: any }) => {
      if (type !== "update" || !args?.cells || !data?.interaction) return undefined;
      const cells = Object.keys(args.cells).reduce(
        (acc: any, k: string) => ({ ...acc, [k]: { ...acc[k], ...args.cells[k] } }),
        data.interaction.cells || {},
      );
      return { ...data, interaction: { ...data.interaction, cells } };
    };

    render(<Wrapper><View Form={CountingForm} reduce={spreadsheetReduce} /></Wrapper>);
    await waitFor(() => expect(screen.getByTestId("form")).toBeTruthy());
    await tick(50);

    await act(async () => { apply({ type: "update", args: { cells: { A1: { text: "7" } } } }); });
    await tick(120);

    // The claimed action merged INTO interaction.cells, preserving the cell's other props.
    expect(lastData.interaction.cells.A1).toEqual({ text: "7", assess: { points: 2 } });
    expect(lastData.cells, "the edit leaked to the top level").toBeUndefined();

    // An unclaimed action still gets generic handling.
    await act(async () => { apply({ type: "focus", args: { type: "cell", name: "A1" } }); });
    await tick(30);
    expect(lastData.focus).toEqual({ type: "cell", name: "A1" });
  });
  describe("atomic (non-record) results", () => {
    // A program can compile to a bare value. Spreading one into the model yielded `{}`, which
    // the reducer read as "no change" — the model stayed empty and the View rendered nothing.
    test("a stored scalar renders", async () => {
      setSearch("?id=abc123");
      stubApi({ stored: { data: 10, errors: [] } });
      const View = await loadView();

      render(<Wrapper><View Form={CountingForm} /></Wrapper>);
      await waitFor(() => expect(screen.getByTestId("form")).toBeTruthy());
      expect(lastData).toBe(10);
    });

    test("a falsy scalar still renders", async () => {
      setSearch("?id=abc123");
      stubApi({ stored: { data: 0, errors: [] } });
      const View = await loadView();

      render(<Wrapper><View Form={CountingForm} /></Wrapper>);
      await waitFor(() => expect(screen.getByTestId("form")).toBeTruthy());
      expect(lastData).toBe(0);
    });

    test("a scalar `data` seed renders", async () => {
      setSearch(`?data=${encodeURIComponent("10")}`);
      stubApi({ stored: {} });
      const View = await loadView();

      render(<Wrapper><View Form={CountingForm} /></Wrapper>);
      await waitFor(() => expect(screen.getByTestId("form")).toBeTruthy());
      expect(lastData).toBe(10);
    });

    test("an array stays an array, not an index-keyed object", async () => {
      setSearch("?id=abc123");
      stubApi({ stored: { data: [1, 2], errors: [] } });
      const View = await loadView();

      render(<Wrapper><View Form={CountingForm} /></Wrapper>);
      await waitFor(() => expect(screen.getByTestId("form")).toBeTruthy());
      expect(lastData).toEqual([1, 2]);
    });
  });

  describe("score: the host's Check button", () => {
    // A scorer that counts filled cells, as an assessment language's would count right answers.
    const score = (data: any) =>
      data?.validation ? { score: Object.keys(data.cells || {}).length, max: 3 } : undefined;
    const stored = { validation: { points: 3 }, interaction: {} };

    test("no score, no Check button — every other language renders exactly as before", async () => {
      setSearch("?id=abc123");
      stubApi({ stored });
      const View = await loadView();
      render(<Wrapper><View Form={CountingForm} /></Wrapper>);
      await waitFor(() => expect(screen.getByTestId("form")).toBeTruthy());
      expect(screen.queryByRole("button", { name: "Check" })).toBeNull();
    });

    test("nothing to check, no Check button", async () => {
      setSearch("?id=abc123");
      stubApi({ stored: { interaction: {} } });
      const View = await loadView();
      render(<Wrapper><View Form={CountingForm} score={score} /></Wrapper>);
      await waitFor(() => expect(screen.getByTestId("form")).toBeTruthy());
      expect(screen.queryByRole("button", { name: "Check" })).toBeNull();
    });

    test("Check shows the score and hands the Form showValidationUI until the next change", async () => {
      setSearch("?id=abc123");
      const { compilePosts } = stubApi({ stored });
      const View = await loadView();
      render(<Wrapper><View Form={CountingForm} score={score} /></Wrapper>);
      const check = await screen.findByRole("button", { name: "Check" });
      expect(lastData.showValidationUI, "feedback before any check").toBeUndefined();

      await act(async () => { check.click(); });
      expect(lastData.showValidationUI).toBe(true);
      expect(screen.getByText("0 of 3 points")).toBeTruthy();

      await act(async () => { apply({ type: "response", args: { cells: { B3: { text: "60" } } } }); });
      await tick(80);
      expect(lastData.showValidationUI, "a change must hide the last check").toBeUndefined();
      expect(screen.queryByText(/of 3 points/)).toBeNull();
      expect(
        compilePosts.every((d) => d.showValidationUI === undefined),
        "the check is host state, never posted to the compiler",
      ).toBe(true);

      await act(async () => { screen.getByRole("button", { name: "Check" }).click(); });
      expect(screen.getByText("1 of 3 points")).toBeTruthy();
    });

    test("Check is a toggle: pressing it again hides the score and the feedback", async () => {
      setSearch("?id=abc123");
      stubApi({ stored });
      const View = await loadView();
      render(<Wrapper><View Form={CountingForm} score={score} /></Wrapper>);
      const check = await screen.findByRole("button", { name: "Check" });
      await act(async () => { check.click(); });
      expect(check.getAttribute("aria-pressed")).toBe("true");
      expect(lastData.showValidationUI).toBe(true);

      await act(async () => { check.click(); });
      expect(check.getAttribute("aria-pressed")).toBe("false");
      expect(lastData.showValidationUI).toBeUndefined();
      expect(screen.queryByText(/of 3 points/)).toBeNull();
    });

    test("Check waits until the language says the response is complete", async () => {
      // Complete once two cells are filled.
      const partial = (data: any) =>
        data?.validation
          ? { score: 0, max: 3, complete: Object.keys(data.cells || {}).length >= 2 }
          : undefined;
      setSearch("?id=abc123");
      stubApi({ stored });
      const View = await loadView();
      render(<Wrapper><View Form={CountingForm} score={partial} /></Wrapper>);
      const check = (await screen.findByRole("button", { name: "Check" })) as HTMLButtonElement;
      expect(check.disabled, "Check before anything is answered").toBe(true);
      expect(screen.getByText("Answer everything to check.")).toBeTruthy();

      await act(async () => { apply({ type: "response", args: { cells: { A1: { text: "1" } } } }); });
      await tick(80);
      expect(check.disabled, "Check with one of two answered").toBe(true);

      await act(async () => { apply({ type: "response", args: { cells: { A1: { text: "1" }, A2: { text: "2" } } } }); });
      await tick(80);
      expect(check.disabled).toBe(false);
    });

    test("an update that changes nothing keeps the check — L0179 reports one on every caret move", async () => {
      setSearch("?id=abc123");
      stubApi({ stored: { ...stored, cells: { A1: { text: "4" } } } });
      const View = await loadView();
      render(<Wrapper><View Form={CountingForm} score={score} /></Wrapper>);
      const check = await screen.findByRole("button", { name: "Check" });
      await act(async () => { check.click(); });
      expect(lastData.showValidationUI).toBe(true);

      await act(async () => { apply({ type: "update", args: { cells: { A1: { text: "4" } } } }); });
      await tick(80);
      expect(lastData.showValidationUI, "a no-op update hid the check").toBe(true);
      expect(screen.getByText("1 of 3 points")).toBeTruthy();
    });
  });

  test("an id prop loads the item when the page URL has none", async () => {
    // A host mounting the View as a React component has no `?id=` in its own URL.
    const { fetchSpy } = stubApi({ stored: { cells: { A1: "7" } } });
    const View = await loadView();

    render(<Wrapper><View Form={CountingForm} id="prop123" /></Wrapper>);
    await waitFor(() => expect(lastData?.cells).toEqual({ A1: "7" }));

    const dataCalls = fetchSpy.mock.calls.map(([url]) => String(url)).filter((u) => u.includes("/data"));
    expect(dataCalls).toEqual([expect.stringContaining("id=prop123")]);
  });

  test("an id prop takes precedence over ?id= in the URL", async () => {
    setSearch("?id=fromurl");
    const { fetchSpy } = stubApi({ stored: { cells: { A1: "1" } } });
    const View = await loadView();

    render(<Wrapper><View Form={CountingForm} id="fromprop" /></Wrapper>);
    await waitFor(() => expect(lastData?.cells).toEqual({ A1: "1" }));

    const dataUrls = fetchSpy.mock.calls.map(([url]) => String(url)).filter((u) => u.includes("/data"));
    expect(dataUrls.every((u) => u.includes("id=fromprop"))).toBe(true);
  });

  test("a connection or publication reaches the initial load, and never a recompile", async () => {
    setSearch("?id=item1&publication=pub-1");
    const { fetchSpy } = stubApi({ stored: { cells: { A1: "3" } } });
    const View = await loadView();

    render(<Wrapper><View Form={CountingForm} /></Wrapper>);
    await waitFor(() => expect(lastData?.cells).toEqual({ A1: "3" }));
    act(() => apply({ type: "update", args: { cells: { A1: "4" } } }));
    await tick(20);

    const calls = fetchSpy.mock.calls.map(([url, init]) => ({ url: String(url), body: init?.body }));
    const load = calls.find((c) => c.url.includes("/data"));
    expect(load?.url).toContain("publication=pub-1");
    for (const c of calls.filter((c) => c.url.includes("/compile"))) {
      expect(JSON.parse(c.body)).not.toHaveProperty("connectionId");
      expect(c.url).not.toContain("publication");
    }
  });

  test("a connection prop reaches the initial load", async () => {
    const { fetchSpy } = stubApi({ stored: { cells: { A1: "5" } } });
    const View = await loadView();

    render(<Wrapper><View Form={CountingForm} id="item2" connection="conn-1" /></Wrapper>);
    await waitFor(() => expect(lastData?.cells).toEqual({ A1: "5" }));

    const dataUrls = fetchSpy.mock.calls.map(([url]) => String(url)).filter((u) => u.includes("/data"));
    expect(dataUrls).toEqual([expect.stringContaining("connection=conn-1")]);
  });

  test("the data load carries the generations the /form redirect's data url names", async () => {
    // The api's /form passes the item's data url as ?url= (interpreter plan B4).
    const dataUrl = "https://api.graffiticode.org/data?id=item3&generation=g158&generations=%40L0184%3Drust-1";
    setSearch(`?id=item3&url=${encodeURIComponent(dataUrl)}`);
    const { fetchSpy } = stubApi({ stored: { cells: { A1: "6" } } });
    const View = await loadView();

    render(<Wrapper><View Form={CountingForm} /></Wrapper>);
    await waitFor(() => expect(lastData?.cells).toEqual({ A1: "6" }));

    const [load] = fetchSpy.mock.calls.map(([url]) => new URL(String(url))).filter((u) => u.pathname === "/data");
    expect(load.searchParams.get("id")).toBe("item3");
    expect(load.searchParams.get("generation")).toBe("g158");
    expect(load.searchParams.get("generations")).toBe("@L0184=rust-1");
  });

  test("a ?url= for another id, or that isn't a /data url, adds nothing", async () => {
    for (const other of ["https://api.graffiticode.org/data?id=else&generations=x", "https://evil.example/steal?id=item4&generations=x", "not a url"]) {
      cleanup();
      setSearch(`?id=item4&url=${encodeURIComponent(other)}`);
      const { fetchSpy } = stubApi({ stored: { cells: { A1: "8" } } });
      const View = await loadView();
      render(<Wrapper><View Form={CountingForm} /></Wrapper>);
      await waitFor(() => expect(lastData?.cells).toEqual({ A1: "8" }));
      const urls = fetchSpy.mock.calls.map(([url]) => String(url));
      expect(urls.every((u) => u.startsWith("http://localhost:3100/") || u.startsWith("https://api.graffiticode.org/"))).toBe(true);
      expect(urls.filter((u) => u.includes("/data")).every((u) => !u.includes("generation"))).toBe(true);
    }
  });

  // Installation boundary I4: a host (the console) opens a view through a connection
  // through its own attesting relay, because a strict api refuses that read from a
  // browser. A fake world: the strict api refuses a connection read without a
  // frontend identity (caller-rejected, as packages/api/src/installation.js does), and
  // the host's relay (graffiticode-app core lib/attested-view.ts) forwards what the
  // View sends, adding its identity.
  describe("a view through a connection, opened through the host's attesting relay (I4)", () => {
    const CONSOLE = "https://console.example.test";
    const relayUrl = (q: Record<string, string>) => `${CONSOLE}/api/view/data?${new URLSearchParams(q)}`;
    function strictWorld() {
      const api: { url: URL; authorization?: string; identity?: string }[] = [];
      const strictApi = async (url: URL, headers: Record<string, string>) => {
        api.push({ url, authorization: headers.Authorization, identity: headers["X-Caller-Identity"] });
        if (url.searchParams.get("connection") && !headers["X-Caller-Identity"]) {
          return { json: async () => ({ status: "error", error: { code: 403, reason: "caller-rejected", message: "a service identity is required" }, data: null }) };
        }
        return { json: async () => ({ status: "success", data: { cells: { A1: `${url.searchParams.get("generations") ?? "none"}` } } }) };
      };
      const fetchSpy = vi.fn(async (input: string, init?: any) => {
        const url = new URL(String(input));
        const headers = { ...(init?.headers ?? {}) };
        delete headers["X-Caller-Identity"]; // a browser has no service identity
        if (url.origin === CONSOLE && url.pathname === "/api/view/data") {
          const forwarded = new URL("https://api.graffiticode.org/data");
          for (const k of ["id", "connection", "generation", "generations"]) {
            const v = url.searchParams.get(k);
            if (v) forwarded.searchParams.set(k, v);
          }
          return strictApi(forwarded, { Authorization: headers.Authorization, "X-Caller-Identity": "console-id-token" });
        }
        return strictApi(url, headers);
      });
      vi.stubGlobal("fetch", fetchSpy as any);
      return { fetchSpy, api };
    }

    test("strict: the same view read from the api directly is refused", async () => {
      setSearch("?id=item6&connection=conn-1&access_token=user-token");
      const { api } = strictWorld();
      const View = await loadView();
      render(<Wrapper><View Form={CountingForm} /></Wrapper>);
      await waitFor(() => expect(api.length).toBeGreaterThan(0));
      await tick(20);
      expect(api[0].identity).toBeUndefined();
      expect(lastData?.cells).toBeUndefined();
    });

    test("strict: through the relay it renders, with the user's token and the item's generations", async () => {
      const url = relayUrl({ id: "item6", connection: "conn-1", generation: "g158", generations: "@L0184=rust-1" });
      setSearch(`?id=item6&connection=conn-1&access_token=user-token&origin=${encodeURIComponent(CONSOLE)}&url=${encodeURIComponent(url)}`);
      const { fetchSpy, api } = strictWorld();
      const View = await loadView();
      render(<Wrapper><View Form={CountingForm} /></Wrapper>);
      await waitFor(() => expect(lastData?.cells).toEqual({ A1: "@L0184=rust-1" }));
      const [browser] = fetchSpy.mock.calls.map(([u, init]) => ({ url: new URL(String(u)), init }));
      expect(`${browser.url.origin}${browser.url.pathname}`).toBe(`${CONSOLE}/api/view/data`);
      expect(Object.fromEntries(browser.url.searchParams)).toEqual({ id: "item6", connection: "conn-1", generation: "g158", generations: "@L0184=rust-1" });
      expect(browser.init.headers.Authorization).toBe("user-token");
      expect(api).toHaveLength(1);
      expect(api[0]).toMatchObject({ authorization: "user-token", identity: "console-id-token" });
      expect(api[0].url.searchParams.get("generations")).toBe("@L0184=rust-1");
      // The token is never put in the relay's URL.
      expect(browser.url.searchParams.has("access_token")).toBe(false);
    });

    test("a relay url is fetched only on the trusted origin, for this id and connection, over https", async () => {
      const cases: [string, string][] = [
        ["another origin", `?id=item7&connection=conn-1&origin=${encodeURIComponent(CONSOLE)}&url=${encodeURIComponent("https://evil.example/api/view/data?id=item7&connection=conn-1")}`],
        ["no origin", `?id=item7&connection=conn-1&url=${encodeURIComponent(relayUrl({ id: "item7", connection: "conn-1" }))}`],
        ["no connection", `?id=item7&origin=${encodeURIComponent(CONSOLE)}&url=${encodeURIComponent(relayUrl({ id: "item7", connection: "conn-1" }))}`],
        ["another connection", `?id=item7&connection=conn-2&origin=${encodeURIComponent(CONSOLE)}&url=${encodeURIComponent(relayUrl({ id: "item7", connection: "conn-1" }))}`],
        ["a relay url without the view's connection", `?id=item7&connection=conn-1&origin=${encodeURIComponent(CONSOLE)}&url=${encodeURIComponent(relayUrl({ id: "item7" }))}`],
        ["another id", `?id=item7&connection=conn-1&origin=${encodeURIComponent(CONSOLE)}&url=${encodeURIComponent(relayUrl({ id: "else", connection: "conn-1" }))}`],
        ["plain http", `?id=item7&connection=conn-1&origin=${encodeURIComponent("http://console.example.test")}&url=${encodeURIComponent("http://console.example.test/api/view/data?id=item7&connection=conn-1")}`],
        ["another path", `?id=item7&connection=conn-1&origin=${encodeURIComponent(CONSOLE)}&url=${encodeURIComponent(`${CONSOLE}/api/other?id=item7&connection=conn-1`)}`],
      ];
      for (const [label, search] of cases) {
        cleanup();
        setSearch(search);
        const { fetchSpy } = stubApi({ stored: { cells: { A1: "9" } } });
        const View = await loadView();
        render(<Wrapper><View Form={CountingForm} /></Wrapper>);
        await waitFor(() => expect(lastData?.cells).toEqual({ A1: "9" }));
        const urls = fetchSpy.mock.calls.map(([u]) => String(u));
        expect(urls.every((u) => u.startsWith("http://localhost:3100/") || u.startsWith("https://api.graffiticode.org/")), label).toBe(true);
      }
    });

    test("a local console's relay over http on localhost is fetched", async () => {
      const origin = "http://localhost:3000";
      setSearch(`?id=item8&connection=conn-1&origin=${encodeURIComponent(origin)}&url=${encodeURIComponent(`${origin}/api/view/data?id=item8&connection=conn-1`)}`);
      const { fetchSpy } = stubApi({ stored: { cells: { A1: "2" } } });
      const View = await loadView();
      render(<Wrapper><View Form={CountingForm} /></Wrapper>);
      await waitFor(() => expect(lastData?.cells).toEqual({ A1: "2" }));
      expect(String(fetchSpy.mock.calls[0][0])).toBe(`${origin}/api/view/data?id=item8&connection=conn-1`);
    });
  });

  // Installation boundary I4/I6: every recompile after an edit goes through the host's
  // attesting relay when the view was opened through one. Under a strict api, a
  // recompile from the browser has no frontend identity, so the api sends L0176 no
  // gateway identity and no I3p preview context and the result is never
  // system-signed; through the relay it carries the host's identity and is.
  describe("recompiles through the host's attesting relay (I4)", () => {
    const HOST = "https://console.example.test";
    const relay = (q: Record<string, string>) => `${HOST}/api/view/data?${new URLSearchParams(q)}`;
    function strictCompileWorld() {
      const api: { path: string; body?: any; authorization?: string; storageType?: string; identity?: string }[] = [];
      const strictApi = async (url: URL, init: any, identity?: string) => {
        const headers = init?.headers ?? {};
        const body = init?.body ? JSON.parse(init.body) : undefined;
        api.push({ path: url.pathname, body, authorization: headers.authorization ?? headers.Authorization, storageType: headers["x-graffiticode-storage-type"], identity });
        if (url.pathname === "/compile") {
          // System-signed only with a verified frontend's identity.
          return { json: async () => ({ status: "success", data: { ...(body?.data ?? {}), signed: identity === "host-id-token" } }) };
        }
        return { json: async () => ({ status: "success", data: { cells: { A1: "0" }, signed: identity === "host-id-token" } }) };
      };
      const fetchSpy = vi.fn(async (input: string, init?: any) => {
        const url = new URL(String(input));
        if (init?.headers) delete init.headers["X-Caller-Identity"]; // a browser has no service identity
        if (url.origin === HOST && url.pathname === "/api/view/compile") {
          return strictApi(new URL("https://api.graffiticode.org/compile"), init, "host-id-token");
        }
        if (url.origin === HOST && url.pathname === "/api/view/data") {
          return strictApi(new URL(`https://api.graffiticode.org/data${url.search}`), init, "host-id-token");
        }
        return strictApi(url, init);
      });
      vi.stubGlobal("fetch", fetchSpy as any);
      return { fetchSpy, api };
    }
    const edit = async () => {
      act(() => apply({ type: "update", args: { cells: { A1: "1" } } }));
      await tick(30);
    };

    test("strict: a recompile from the browser to the api goes without identity and isn't system-signed", async () => {
      setSearch("?id=item9&access_token=user-token");
      const { api } = strictCompileWorld();
      const View = await loadView();
      render(<Wrapper><View Form={CountingForm} /></Wrapper>);
      await waitFor(() => expect(lastData?.cells).toEqual({ A1: "0" }));
      await edit();
      const compiles = api.filter((c) => c.path === "/compile");
      expect(compiles.length).toBeGreaterThan(0);
      expect(compiles.every((c) => c.identity === undefined)).toBe(true);
      await waitFor(() => expect(lastData?.signed).toBe(false));
    });

    test("strict: through the relay, a preview without a connection loads and recompiles signed, with the user's token", async () => {
      const url = relay({ id: "item9", generation: "g158" });
      setSearch(`?id=item9&access_token=user-token&origin=${encodeURIComponent(HOST)}&url=${encodeURIComponent(url)}`);
      const { fetchSpy, api } = strictCompileWorld();
      const View = await loadView();
      render(<Wrapper><View Form={CountingForm} /></Wrapper>);
      await waitFor(() => expect(lastData?.signed).toBe(true));
      await edit();
      await waitFor(() => expect(lastData?.cells).toEqual({ A1: "1" }));
      expect(lastData?.signed).toBe(true);
      const browser = fetchSpy.mock.calls.map(([u, init]) => ({ url: new URL(String(u)), init }));
      const posts = browser.filter((c) => c.init?.method === "POST");
      expect(posts.length).toBeGreaterThan(0);
      expect(posts.every((c) => `${c.url.origin}${c.url.pathname}` === `${HOST}/api/view/compile`)).toBe(true);
      // Nothing went to the api from the browser.
      expect(browser.every((c) => c.url.origin === HOST)).toBe(true);
      const compiles = api.filter((c) => c.path === "/compile");
      expect(compiles.every((c) => c.identity === "host-id-token" && c.authorization === "user-token" && c.storageType === "persistent")).toBe(true);
      expect(compiles.every((c) => c.body.generation === "g158" && c.body.id === "item9")).toBe(true);
    });

    test("through a connection's relay, recompiles go through it too, and never name the connection", async () => {
      const url = relay({ id: "item10", connection: "conn-1" });
      setSearch(`?id=item10&connection=conn-1&access_token=user-token&origin=${encodeURIComponent(HOST)}&url=${encodeURIComponent(url)}`);
      const { fetchSpy, api } = strictCompileWorld();
      const View = await loadView();
      render(<Wrapper><View Form={CountingForm} /></Wrapper>);
      await waitFor(() => expect(lastData?.cells).toEqual({ A1: "0" }));
      await edit();
      const posts = fetchSpy.mock.calls.filter(([, init]) => init?.method === "POST").map(([u, init]) => ({ url: String(u), body: JSON.parse(init.body) }));
      expect(posts.length).toBeGreaterThan(0);
      expect(posts.every((p) => p.url === `${HOST}/api/view/compile` && !("connectionId" in p.body) && !p.url.includes("connection"))).toBe(true);
      expect(api.filter((c) => c.path === "/compile").every((c) => c.identity === "host-id-token")).toBe(true);
    });

    test("an untrusted relay url sends recompiles to the api, as before", async () => {
      for (const [label, origin, url] of [
        ["another origin", HOST, "https://evil.example/api/view/data?id=item11"],
        ["no origin", "", relay({ id: "item11" })],
        ["plain http", "http://console.example.test", "http://console.example.test/api/view/data?id=item11"],
      ] as const) {
        cleanup();
        setSearch(`?id=item11${origin ? `&origin=${encodeURIComponent(origin)}` : ""}&url=${encodeURIComponent(url)}`);
        const { fetchSpy } = stubApi({ stored: { cells: { A1: "3" } } });
        const View = await loadView();
        render(<Wrapper><View Form={CountingForm} /></Wrapper>);
        await waitFor(() => expect(lastData?.cells).toEqual({ A1: "3" }));
        act(() => apply({ type: "update", args: { cells: { A1: "4" } } }));
        await tick(20);
        const posts = fetchSpy.mock.calls.filter(([u]) => String(u).includes("/compile")).map(([u]) => String(u));
        expect(posts.length, label).toBeGreaterThan(0);
        expect(posts.every((u) => u === "http://localhost:3100/compile" || u === "https://api.graffiticode.org/compile"), label).toBe(true);
      }
    });
  });

  test("recompiles carry L0158's requested generation from the data url", async () => {
    const dataUrl = "https://api.graffiticode.org/data?id=item5&generation=g158";
    setSearch(`?id=item5&url=${encodeURIComponent(dataUrl)}`);
    const { fetchSpy } = stubApi({ stored: { cells: { A1: "1" } } });
    const View = await loadView();
    render(<Wrapper><View Form={CountingForm} /></Wrapper>);
    await waitFor(() => expect(lastData?.cells).toEqual({ A1: "1" }));
    act(() => apply({ type: "update", args: { cells: { A1: "2" } } }));
    await tick(20);
    const posts = fetchSpy.mock.calls.filter(([url]) => String(url).includes("/compile")).map(([, init]) => JSON.parse(init.body));
    expect(posts.length).toBeGreaterThan(0);
    expect(posts.every((b) => b.generation === "g158")).toBe(true);
  });

  /** A /data that names a staleness deadline; `fail` makes every load after the first fail. */
  function stubExpiring({ stored, refreshAt, fail = false }: { stored: any; refreshAt: () => string; fail?: boolean }) {
    let loads = 0;
    const fetchSpy = vi.fn(async (url: string, init?: any) => {
      if (String(url).includes("/compile")) {
        return { json: async () => ({ status: "success", data: { ...stored, ...(JSON.parse(init.body).data ?? {}) } }) };
      }
      loads++;
      if (fail && loads > 1) return { json: async () => ({ status: "error", error: { message: "token expired" } }) };
      return { json: async () => ({ status: "success", data: stored, refreshAt: refreshAt() }) };
    });
    vi.stubGlobal("fetch", fetchSpy as any);
    return { fetchSpy, loads: () => loads };
  }

  test("a deadline passing never replaces mounted content: the Form and the host are told", async () => {
    setSearch("?id=item6&origin=" + encodeURIComponent(window.location.origin));
    const posted: any[] = [];
    const postSpy = vi.spyOn(window.parent, "postMessage").mockImplementation((m: any) => { posted.push(m); });
    const { loads } = stubExpiring({ stored: { cells: { A1: "1" } }, refreshAt: () => new Date(Date.now() + 60).toISOString() });
    const View = await loadView();
    render(<Wrapper><View Form={CountingForm} /></Wrapper>);
    await waitFor(() => expect(lastData?.cells).toEqual({ A1: "1" }));
    expect(lastExpired).toBeUndefined();
    // The learner works; the deadline passes.
    act(() => apply({ type: "update", args: { cells: { A1: "9" } } }));
    await tick(120);
    expect(lastExpired).toBe(true);
    expect(lastData.cells).toEqual({ A1: "9" });
    expect(loads()).toBe(1);
    expect(posted.filter((m) => m?.type === "data-expired")).toHaveLength(1);
    postSpy.mockRestore();
  });

  test("a load already expired before anything was initialized is loaded again, once", async () => {
    setSearch("?id=item7");
    const { loads } = stubExpiring({ stored: { cells: { A1: "4" } }, refreshAt: () => new Date(Date.now() - 1000).toISOString() });
    const View = await loadView();
    render(<Wrapper><View Form={CountingForm} /></Wrapper>);
    await waitFor(() => expect(lastData?.cells).toEqual({ A1: "4" }));
    await tick(20);
    // The reload is still expired on arrival: it is used, not reloaded forever.
    expect(loads()).toBe(2);
    expect(lastExpired).toBe(true);
  });

  test("an expired load the same credentials can't load again isn't shown, and the host is told", async () => {
    setSearch("?id=item8&origin=" + encodeURIComponent(window.location.origin));
    const posted: any[] = [];
    const postSpy = vi.spyOn(window.parent, "postMessage").mockImplementation((m: any) => { posted.push(m); });
    stubExpiring({ stored: { cells: { A1: "5" } }, refreshAt: () => new Date(Date.now() - 1000).toISOString(), fail: true });
    const View = await loadView();
    render(<Wrapper><View Form={CountingForm} /></Wrapper>);
    await waitFor(() => expect(screen.queryByRole("alert")).toBeTruthy());
    expect(lastData).toBeUndefined();
    expect(posted.filter((m) => m?.type === "data-expired")).toHaveLength(1);
    postSpy.mockRestore();
  });

  test("an identical expired reload still initializes the View", async () => {
    setSearch("?id=item9");
    const past = new Date(Date.now() - 1000).toISOString();
    const { loads } = stubExpiring({ stored: { cells: { A1: "4" } }, refreshAt: () => past });
    const View = await loadView();
    render(<Wrapper><View Form={CountingForm} /></Wrapper>);
    await waitFor(() => expect(lastData?.cells).toEqual({ A1: "4" }));
    expect(loads()).toBe(2);
  });

  test("another View's reload of the shared entry never overwrites mounted content", async () => {
    setSearch("?id=item10");
    const { loads } = stubExpiring({ stored: { cells: { A1: "1" } }, refreshAt: () => new Date(Date.now() + 50).toISOString() });
    const View = await loadView();
    let applyA!: (a: { type: string; args?: any }) => void;
    let dataA: any;
    const FormA = ({ state }: FormProps) => { applyA = state.apply; dataA = state.data; return <div />; };
    let showB!: () => void;
    const Host = () => {
      const [b, setB] = React.useState(false);
      showB = () => setB(true);
      return <>{<View Form={FormA} />}{b && <View Form={CountingForm} />}</>;
    };
    render(<Wrapper><Host /></Wrapper>);
    await waitFor(() => expect(dataA?.cells).toEqual({ A1: "1" }));
    act(() => applyA({ type: "update", args: { cells: { A1: "9" } } }));
    await tick(80);
    // The shared entry has expired; a second View mounts and loads it again.
    act(() => showB());
    await waitFor(() => expect(lastData?.cells).toEqual({ A1: "1" }));
    await tick(20);
    expect(loads()).toBe(2);
    expect(dataA.cells).toEqual({ A1: "9" });
  });

  // C5: a camera opens the form in the display-only capture context (lib/capture.ts). Under a
  // render grant only GET /form and /data are allowed, and a refused recompile was what the
  // camera photographed ("failed to post compile ...").
  describe("the display-only capture context", () => {
    /** Reports an update as soon as it has data, as L0179's spreadsheet does on init. */
    const InitReportingForm = ({ state }: FormProps) => {
      lastData = state.data;
      apply = state.apply;
      React.useEffect(() => {
        if (state.data?.cells) state.apply({ type: "update", args: { cells: { ...state.data.cells, B1: "derived" } } });
      }, [Boolean(state.data?.cells)]);
      return <div data-testid="form">{JSON.stringify(state.data)}</div>;
    };
    const capture = (value: unknown) => vi.stubGlobal("__graffiticodeCapture", value);

    test("loads once and renders, and the Form's initial update posts no compile", async () => {
      setSearch("?id=item11");
      capture({ displayOnly: true });
      const { fetchSpy, compilePosts } = stubApi({ stored: { cells: { A1: "1" } } });
      const View = await loadView();

      render(<Wrapper><View Form={InitReportingForm} /></Wrapper>);
      await waitFor(() => expect(lastData?.cells?.B1).toBe("derived"));
      await tick(50);

      expect(compilePosts.length, "a capture posted a compile").toBe(0);
      const urls = fetchSpy.mock.calls.map(([url]) => String(url));
      expect(urls.filter((u) => u.includes("/data"))).toHaveLength(1);
      expect(urls.every((u) => u.includes("/data"))).toBe(true);
      // The model the Form reported is what renders.
      expect(lastData.cells).toEqual({ A1: "1", B1: "derived" });
    });

    test("later edits and answers post nothing either", async () => {
      setSearch("?id=item12");
      capture({ displayOnly: true });
      const { compilePosts } = stubApi({ stored: { cells: { A1: "1" } } });
      const View = await loadView();

      render(<Wrapper><View Form={CountingForm} /></Wrapper>);
      await waitFor(() => expect(lastData?.cells).toEqual({ A1: "1" }));
      act(() => apply({ type: "update", args: { cells: { A1: "2" } } }));
      act(() => apply({ type: "response", args: { cells: { A1: "3" } } }));
      await tick(50);

      expect(compilePosts.length).toBe(0);
      expect(lastData.cells).toEqual({ A1: "3" });
    });

    test("without the context, the same initial update recompiles as before", async () => {
      setSearch("?id=item13");
      const { compilePosts } = stubApi({ stored: { cells: { A1: "1" } } });
      const View = await loadView();

      render(<Wrapper><View Form={InitReportingForm} /></Wrapper>);
      await waitFor(() => expect(compilePosts.length).toBe(1));
      expect(compilePosts[0].cells).toEqual({ A1: "1", B1: "derived" });
    });

    /** A camera offering the readiness protocol: records each signal, in order. */
    const camera = () => {
      const signals: string[] = [];
      capture({ displayOnly: true, readiness: 1, signal: (phase: string, reason?: string) => signals.push(reason ? `${phase}: ${reason}` : phase), status: () => "" });
      return signals;
    };

    test("says loading before the placeholder is shown, and ready only once the Form has committed", async () => {
      setSearch("?id=item17");
      // What was on the page AT EACH SIGNAL, observed inside the camera's callback: not the
      // eventual state, which would pass even if `ready` came a render too early.
      const seen: { phase: string; formPresent: boolean; formCommitted: boolean; placeholder: boolean }[] = [];
      let formCommitted = false;
      capture({
        displayOnly: true,
        readiness: 1,
        signal: (phase: string) =>
          seen.push({
            phase,
            formPresent: document.querySelector("[data-testid=form]") !== null,
            formCommitted,
            placeholder: document.querySelector("[role=status]") !== null,
          }),
        status: () => "",
      });
      let gate!: () => void;
      const held = new Promise<void>((r) => (gate = r));
      const stored = { cells: { A1: "1" } };
      vi.stubGlobal("fetch", vi.fn(async () => { await held; return { json: async () => ({ status: "success", data: stored }) }; }));
      const View = await loadView();
      const SignalCheckingForm = ({ state }: FormProps) => {
        React.useEffect(() => { formCommitted = true; }, []);
        return <div data-testid="form">{JSON.stringify(state.data)}</div>;
      };

      render(<Wrapper><View Form={SignalCheckingForm} /></Wrapper>);
      // The placeholder is on screen, and the camera already knew it was one before it was.
      expect(screen.getByRole("status").textContent).toBe("Loading…");
      expect(seen[0]).toEqual({ phase: "loading", formPresent: false, formCommitted: false, placeholder: false });
      await tick(30);
      expect(seen.map((s) => s.phase).filter((p) => p !== "loading")).toEqual([]);

      await act(async () => gate());
      await waitFor(() => expect(seen.some((s) => s.phase === "ready")).toBe(true));
      await tick(20);
      const ready = seen.filter((s) => s.phase === "ready");
      expect(ready).toEqual([{ phase: "ready", formPresent: true, formCommitted: true, placeholder: false }]);
      // Nothing after it: the View never sends the camera back to `loading`.
      expect(seen.at(-1)?.phase).toBe("ready");
      expect(seen.filter((s) => s.phase === "failed")).toEqual([]);
    });

    test("says failed, not ready, when the load leaves nothing to render", async () => {
      setSearch("?id=item21");
      const signals = camera();
      stubApi({ stored: {} });
      const View = await loadView();
      render(<Wrapper><View Form={CountingForm} /></Wrapper>);
      await waitFor(() => expect(signals.some((s) => s.startsWith("failed"))).toBe(true));
      // The camera ignores a repeat of the current phase, so only the changes matter.
      const changes = signals.filter((s, i) => s !== signals[i - 1]);
      expect(changes).toEqual(["loading", "failed: the form has nothing to render"]);
    });

    test("says failed, with the reason, when the load fails", async () => {
      setSearch("?id=item18");
      const signals = camera();
      vi.stubGlobal("fetch", vi.fn(async () => ({ json: async () => ({ status: "error", error: { message: "no such task" } }) })));
      const View = await loadView();
      render(<Wrapper><View Form={CountingForm} /></Wrapper>);
      await waitFor(() => expect(signals.some((s) => s.startsWith("failed"))).toBe(true));
      expect(signals[0]).toBe("loading");
      expect(signals).not.toContain("ready");
    });

    test("a camera without the protocol gets no calls, and nothing changes for it", async () => {
      setSearch("?id=item19");
      const calls: unknown[] = [];
      capture({ displayOnly: true, signal: (...args: unknown[]) => calls.push(args) });
      const { compilePosts } = stubApi({ stored: { cells: { A1: "1" } } });
      const View = await loadView();
      render(<Wrapper><View Form={CountingForm} /></Wrapper>);
      await waitFor(() => expect(lastData?.cells).toEqual({ A1: "1" }));
      await tick(20);
      expect(calls).toEqual([]);
      expect(compilePosts.length).toBe(0);
    });

    test("outside a capture, a readiness-offering global is never signalled", async () => {
      setSearch("?id=item20");
      const calls: unknown[] = [];
      capture({ displayOnly: false, readiness: 1, signal: (...args: unknown[]) => calls.push(args), status: () => "" });
      stubApi({ stored: { cells: { A1: "1" } } });
      const View = await loadView();
      render(<Wrapper><View Form={CountingForm} /></Wrapper>);
      await waitFor(() => expect(lastData?.cells).toEqual({ A1: "1" }));
      await tick(20);
      expect(calls).toEqual([]);
    });

    test("only displayOnly: true counts", async () => {
      for (const [n, value] of [[14, { displayOnly: "true" }], [15, true], [16, { displayOnly: 1 }]] as const) {
        cleanup();
        setSearch(`?id=item${n}`);
        capture(value);
        const { compilePosts } = stubApi({ stored: { cells: { A1: "1" } } });
        const View = await loadView();
        render(<Wrapper><View Form={InitReportingForm} /></Wrapper>);
        await waitFor(() => expect(compilePosts.length, `context ${JSON.stringify(value)}`).toBe(1));
      }
    });
  });
});

/**
 * Host protocol v2: what a host can tell from the messages alone. Each test asserts on the
 * posted messages, since those are the whole contract with the host.
 */
describe("host protocol v2", () => {
  let posted: any[];
  let postSpy: { mockRestore: () => void };

  beforeEach(() => {
    posted = [];
    postSpy = vi.spyOn(window.parent, "postMessage").mockImplementation((m: any) => { posted.push(m); });
    setSearch("?id=abc123&origin=" + encodeURIComponent(window.location.origin));
  });
  afterEach(() => postSpy.mockRestore());

  const of = (type: string, extra: (m: any) => boolean = () => true) =>
    posted.filter((m) => m?.type === type && extra(m));
  const statuses = () => of("view-status").map((m) => m.phase);
  const results = () => of("update-result");

  /**
   * `load` is the /data body. `respond` builds each /compile body from the posted data and
   * the request number, or throws to fail the request. With `gated`, each compile waits for
   * `release()`, so a test decides when (and in which batch) it lands.
   */
  function stubProtocol({
    load,
    respond = (posted: any) => ({ status: "success", data: posted }),
    gated = false,
  }: {
    load: any;
    respond?: (posted: any, n: number) => any;
    gated?: boolean;
  }) {
    const compilePosts: any[] = [];
    const gates: Array<() => void> = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: any) => {
      if (String(url).includes("/compile")) {
        const body = JSON.parse(init.body);
        const n = compilePosts.push(body.data);
        if (gated) await new Promise<void>((r) => gates.push(r));
        const out = respond(body.data, n);
        return { json: async () => out };
      }
      return { json: async () => load };
    }) as any);
    return { compilePosts, release: () => gates.shift()?.() };
  }

  const mount = async () => {
    const View = await loadView();
    render(<Wrapper><View Form={CountingForm} /></Wrapper>);
  };

  test("a load posts loading, then loaded once with the committed data and editSeq 0", async () => {
    stubProtocol({ load: { status: "success", data: { a: 1 } } });
    await mount();
    await waitFor(() => expect(statuses()).toContain("loaded"));
    await tick(20);
    expect(statuses()).toEqual(["loading", "loaded"]);
    expect(of("view-status", (m) => m.phase === "loaded")[0]).toMatchObject({ v: 2, editSeq: 0, data: { a: 1 }, errors: [] });
  });

  test("successful {} and null loads each post loaded once", async () => {
    for (const value of [{}, null]) {
      posted.length = 0;
      cleanup();
      stubProtocol({ load: { status: "success", data: value } });
      await mount();
      await waitFor(() => expect(statuses()).toContain("loaded"));
      await tick(20);
      const loaded = of("view-status", (m) => m.phase === "loaded");
      expect(loaded, `load ${JSON.stringify(value)}`).toHaveLength(1);
      // The committed model: a null load leaves the empty model in place.
      expect(loaded[0].data).toEqual({});
      expect(loaded[0].editSeq).toBe(0);
    }
  });

  test("a load with a blocking diagnostic posts load-diagnostics and accepts nothing", async () => {
    const errors = [{ message: "Error in HD operation", from: 3, to: 5 }];
    stubProtocol({ load: { status: "success", data: { data: null, errors } } });
    await mount();
    await waitFor(() => expect(statuses()).toContain("load-diagnostics"));
    await tick(20);
    expect(statuses()).toEqual(["loading", "load-diagnostics"]);
    expect(of("view-status", (m) => m.phase === "load-diagnostics")[0]).toEqual({ type: "view-status", v: 2, phase: "load-diagnostics", errors });
    expect(results()).toHaveLength(0);
  });

  test("a warning-only load is loaded, with the warnings", async () => {
    const errors = [{ message: "unused column", severity: "warning", from: -1, to: -1 }];
    stubProtocol({ load: { status: "success", data: { data: { a: 1 }, errors } } });
    await mount();
    await waitFor(() => expect(statuses()).toContain("loaded"));
    expect(of("view-status", (m) => m.phase === "loaded")[0]).toMatchObject({ data: { a: 1 }, errors });
  });

  test("a failed load posts load-failed with the reason", async () => {
    stubProtocol({ load: { status: "error", error: { message: "token expired" } } });
    await mount();
    await waitFor(() => expect(statuses()).toContain("load-failed"));
    expect(statuses()).toEqual(["loading", "load-failed"]);
    expect(of("view-status", (m) => m.phase === "load-failed")[0].reason).toMatch(/token expired/);
  });

  test("data-updated tells the initial empty model, the load and an edit apart", async () => {
    stubProtocol({ load: { status: "success", data: { a: 1 } }, gated: true });
    await mount();
    await waitFor(() => expect(statuses()).toContain("loaded"));
    await act(async () => { apply({ type: "update", args: { b: 2 } }); });
    const updates = of("data-updated");
    expect(updates[0]).toMatchObject({ v: 2, data: {}, version: 0, editSeq: 0, source: "initial", phase: "loading" });
    expect(updates[1]).toMatchObject({ data: { a: 1 }, version: 1, editSeq: 0, source: "load", phase: "loaded" });
    expect(updates[2]).toMatchObject({ data: { a: 1, b: 2 }, version: 2, editSeq: 1, source: "edit" });
  });

  test("an accepted compile posts the MERGED data, keeping fields the response left out", async () => {
    // The compiler answers with only what it produced.
    stubProtocol({ load: { status: "success", data: { a: 1, b: 2 } }, respond: () => ({ status: "success", data: { c: 9 } }) });
    await mount();
    await waitFor(() => expect(statuses()).toContain("loaded"));
    await act(async () => { apply({ type: "update", args: { b: 3 } }); });
    await waitFor(() => expect(results()).toHaveLength(1));
    expect(results()[0]).toEqual({ type: "update-result", v: 2, outcome: "accepted", editSeq: 1, data: { a: 1, b: 3, c: 9 }, errors: [] });
  });

  test("a compile that changes nothing is still reported accepted", async () => {
    // The default compiler echoes the edited model exactly.
    const { release } = stubProtocol({ load: { status: "success", data: { a: 1 } }, gated: true });
    await mount();
    await waitFor(() => expect(statuses()).toContain("loaded"));
    await act(async () => { apply({ type: "update", args: { a: 2 } }); });
    await tick(10);
    const updatesBefore = of("data-updated").length;
    await act(async () => { release(); });
    await waitFor(() => expect(results()).toHaveLength(1));
    expect(results()[0]).toMatchObject({ outcome: "accepted", editSeq: 1, data: { a: 2 } });
    expect(of("data-updated"), "no data change, so no data-updated").toHaveLength(updatesBefore);
  });

  test("an acceptance batched with the next edit reports only the accepted edit's data", async () => {
    // [U2] Edit 1's compile lands, and edit 2 is applied in the same batch, after it.
    const { release } = stubProtocol({ load: { status: "success", data: { a: 1 } }, gated: true });
    await mount();
    await waitFor(() => expect(statuses()).toContain("loaded"));
    await act(async () => { apply({ type: "update", args: { a: 2 } }); });
    await tick(10);
    await act(async () => {
      release();
      // Let the compile's continuation dispatch `compiled`, still inside this batch.
      await new Promise((r) => setTimeout(r, 0));
      apply({ type: "update", args: { b: 5 } });
    });
    await tick(10);
    expect(results()[0]).toEqual({ type: "update-result", v: 2, outcome: "accepted", editSeq: 1, data: { a: 2 }, errors: [] });
    expect(of("data-updated").at(-1)).toMatchObject({ data: { a: 2, b: 5 }, editSeq: 2, source: "edit" });
  });

  test("an acknowledgement dispatched after a later edit is rejected by the reducer", async () => {
    // [U2] Edit 2 lands first in the batch; edit 1's compile arrives behind it.
    const { release } = stubProtocol({ load: { status: "success", data: { a: 1 } }, gated: true });
    await mount();
    await waitFor(() => expect(statuses()).toContain("loaded"));
    await act(async () => { apply({ type: "update", args: { a: 2 } }); });
    await tick(10);
    // The request counter still names edit 1's request (edit 2's effect hasn't run), so only
    // the reducer's edit-count check can refuse it.
    await act(async () => {
      apply({ type: "update", args: { b: 5 } });
      release();
      await new Promise((r) => setTimeout(r, 0));
    });
    await tick(10);
    expect(results().filter((m) => m.editSeq === 1), "edit 1 reported after edit 2").toHaveLength(0);
    expect(lastData).toEqual({ a: 2, b: 5 });
  });

  test("two edits batched together make one request, answered as edit 2", async () => {
    // [V1] The captured editSeq is the edit count (2), not the request counter (1).
    const responders = {
      accepted: (p: any) => ({ status: "success", data: p }),
      diagnostics: () => ({ status: "success", data: { data: null, errors: [{ message: "bad" }] } }),
      failed: () => { throw new Error("network down"); },
    };
    for (const [outcome, respond] of Object.entries(responders)) {
      posted.length = 0;
      cleanup();
      const { compilePosts } = stubProtocol({ load: { status: "success", data: { a: 1 } }, respond });
      await mount();
      await waitFor(() => expect(statuses()).toContain("loaded"));
      await act(async () => {
        apply({ type: "update", args: { a: 2 } });
        apply({ type: "update", args: { b: 3 } });
      });
      await waitFor(() => expect(results()).toHaveLength(1));
      expect(compilePosts, outcome).toHaveLength(1);
      expect(results()[0], outcome).toMatchObject({ outcome, editSeq: 2 });
      if (outcome === "accepted") expect(results()[0].data).toEqual({ a: 2, b: 3 });
    }
  });

  test("an edit's blocking diagnostics and a failed request are each posted with its editSeq", async () => {
    stubProtocol({
      load: { status: "success", data: { a: 1 } },
      respond: (_p, n) => {
        if (n === 1) return { status: "success", data: { data: null, errors: [{ message: "bad" }] } };
        throw new Error("network down");
      },
    });
    await mount();
    await waitFor(() => expect(statuses()).toContain("loaded"));
    await act(async () => { apply({ type: "update", args: { a: 2 } }); });
    await waitFor(() => expect(results()).toHaveLength(1));
    expect(results()[0]).toEqual({ type: "update-result", v: 2, outcome: "diagnostics", editSeq: 1, errors: [{ message: "bad" }] });
    await act(async () => { apply({ type: "update", args: { a: 3 } }); });
    await waitFor(() => expect(results()).toHaveLength(2));
    expect(results()[1]).toMatchObject({ type: "update-result", v: 2, outcome: "failed", editSeq: 2 });
    expect(results()[1].reason).toMatch(/network down/);
    expect(results().some((m) => m.outcome === "accepted")).toBe(false);
  });

  test("a superseded compile posts nothing; only the latest edit's outcome is reported", async () => {
    const { release } = stubProtocol({ load: { status: "success", data: { a: 1 } }, gated: true });
    await mount();
    await waitFor(() => expect(statuses()).toContain("loaded"));
    await act(async () => { apply({ type: "update", args: { a: 2 } }); });
    await act(async () => { apply({ type: "update", args: { a: 3 } }); });
    await act(async () => { release(); release(); });
    await tick(20);
    expect(results().map((m) => [m.outcome, m.editSeq])).toEqual([["accepted", 2]]);
    expect(results()[0].data).toEqual({ a: 3 });
  });

  test("each failed Retry posts its own load-failed, with its reason", async () => {
    // The first failure is SWR's error; a Retry that fails again must not be masked by it.
    let loads = 0;
    stubProtocol({ load: null });
    vi.stubGlobal("fetch", vi.fn(async () => {
      loads++;
      if (loads <= 2) return { json: async () => ({ status: "error", error: { message: `outage ${loads}` } }) };
      return { json: async () => ({ status: "success", data: { a: 1 } }) };
    }) as any);
    await mount();
    await waitFor(() => expect(statuses()).toContain("load-failed"));
    await act(async () => { screen.getByRole("button", { name: "Retry" }).click(); });
    await waitFor(() => expect(statuses().filter((p) => p === "load-failed")).toHaveLength(2));
    expect(statuses()).toEqual(["loading", "load-failed", "loading", "load-failed"]);
    const failures = of("view-status", (m) => m.phase === "load-failed").map((m) => m.reason);
    expect(failures[0]).toMatch(/outage 1/);
    expect(failures[1]).toMatch(/outage 2/);
    expect(screen.getByRole("alert").textContent, "the screen shows the latest failure").toMatch(/outage 2/);
    // A third try succeeds.
    await act(async () => { screen.getByRole("button", { name: "Retry" }).click(); });
    await waitFor(() => expect(statuses().at(-1)).toBe("loaded"));
    expect(statuses().slice(4)).toEqual(["loading", "loaded"]);
  });

  test("a superseded edit's diagnostics or failure is neither posted nor shown", async () => {
    // Edit 2 is queued before edit 1's compile finishes, in the same batch. Edit 1's outcome
    // (and its errors) must be dropped; only edit 2's is reported.
    const outcomes = {
      diagnostics: () => ({ status: "success", data: { data: null, errors: [{ message: "edit 1 is bad" }] } }),
      failed: () => { throw new Error("edit 1 network down"); },
    };
    for (const [name, first] of Object.entries(outcomes)) {
      posted.length = 0;
      cleanup();
      const { release } = stubProtocol({
        load: { status: "success", data: { a: 1 } },
        gated: true,
        respond: (p, n) => (n === 1 ? first() : { status: "success", data: p }),
      });
      await mount();
      await waitFor(() => expect(statuses()).toContain("loaded"));
      await act(async () => { apply({ type: "update", args: { a: 2 } }); });
      await tick(10);
      await act(async () => {
        apply({ type: "update", args: { b: 5 } });
        release();
        await new Promise((r) => setTimeout(r, 0));
      });
      await tick(10);
      expect(results(), `${name}: edit 1's outcome was posted`).toHaveLength(0);
      expect(lastErrors, `${name}: edit 1's errors reached the Form`).toEqual([]);
      // Edit 2's own compile answers.
      await act(async () => { release(); });
      await waitFor(() => expect(results()).toHaveLength(1));
      expect(results()[0], name).toMatchObject({ outcome: "accepted", editSeq: 2, data: { a: 2, b: 5 } });
      expect(lastErrors).toEqual([]);
    }
  });
});
