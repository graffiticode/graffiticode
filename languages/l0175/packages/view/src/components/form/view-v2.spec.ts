// @vitest-environment jsdom
// SPDX-License-Identifier: MIT
// L0175's Form through the real shared View (@graffiticode/l0000-view 0.6.0, protocol v2).
// L0175 moved from View 0.5 to 0.6 on its own, because it is the one language whose Form reports
// learner answers (`response`). These tests pin what the host sees: a load is not an edit and
// costs no /compile; one answer is exactly one edit, one /compile carrying the namespaced
// response, and one accepted result; and the item is still rendered after the merge.
import { describe, it, expect, vi, afterEach } from "vitest";
import { createElement, version as reactVersion } from "react";
import { createRoot, type Root } from "react-dom/client";
import { version as reactDomVersion } from "react-dom";
import { act } from "react";
import { readFileSync } from "fs";
import { resolve } from "path";
import { SWRConfig } from "swr";
import { Form } from "./Form";

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

const MC: any = {
  kind: "item", id: "q4", type: "multiple-choice", target: "c1-t9", taskModel: "1",
  passage: { heading: "P", lines: [{ id: 1, text: "One." }] },
  stem: { partA: "Which sentence shows the main idea?" },
  choice: { options: [{ key: "A", text: "right", correct: true }, { key: "B", text: "wrong", correct: false }] },
  distractorAnalysis: [], answerKey: { choice: "A" },
  review: { correctClaim: { id: "c1", text: "the idea" } }, warnings: [],
};

let root: Root | undefined;
afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
});

const tick = (ms: number) => act(async () => { await new Promise((r) => setTimeout(r, ms)); });

async function open(loaded: any) {
  window.history.replaceState({}, "", "/form?id=item-1&origin=" + encodeURIComponent(window.location.origin));
  const compiles: any[] = [];
  const posted: any[] = [];
  vi.spyOn(window.parent, "postMessage").mockImplementation((m: any) => { posted.push(m); });
  const fetchSpy = vi.fn(async (url: string, init?: any) => {
    if (String(url).includes("/compile")) {
      const sent = JSON.parse(init.body).data ?? {};
      compiles.push(sent);
      return { ok: true, status: 200, json: async () => ({ status: "success", data: { ...loaded, ...sent } }) };
    }
    return { ok: true, status: 200, json: async () => ({ status: "success", data: loaded }) };
  });
  vi.stubGlobal("fetch", fetchSpy as any);
  vi.resetModules();
  const { View } = await import("@graffiticode/l0000-view");
  const el = document.createElement("div");
  document.body.appendChild(el);
  root = createRoot(el);
  act(() => {
    root!.render(
      createElement(SWRConfig, { value: { provider: () => new Map(), dedupingInterval: 0 } },
        createElement(View, { Form })),
    );
  });
  await tick(50);
  return { compiles, posted, fetchSpy };
}

const option = (text: string) =>
  [...document.querySelectorAll("label")].find((l) => l.textContent?.includes(text)) as HTMLElement;

// The /form bundle is built from packages/view, so these tests must run on that React too.
const viewReact = (pkg: string) =>
  JSON.parse(readFileSync(resolve(import.meta.dirname, `../../../node_modules/${pkg}/package.json`), "utf8")).version;

describe("L0175 Form through View 0.6.0", () => {
  it("runs on the view package's React and ReactDOM, as the /form bundle does", () => {
    expect(reactVersion).toBe(viewReact("react"));
    expect(reactDomVersion).toBe(viewReact("react-dom"));
    expect(reactVersion.startsWith("18.")).toBe(true);
  });

  it("loading an item is not an edit and sends no /compile", async () => {
    const { compiles, posted, fetchSpy } = await open(MC);
    expect(document.body.textContent).toContain("Which sentence shows the main idea?");
    expect(fetchSpy.mock.calls.some(([u]) => String(u).includes("/data"))).toBe(true);
    expect(compiles).toHaveLength(0);
    expect(posted.some((m) => m?.type === "view-status" && m.v === 2 && m.phase === "loaded" && m.editSeq === 0)).toBe(true);
    expect(posted.some((m) => m?.type === "data-updated" && m.source === "edit")).toBe(false);
    expect(posted.some((m) => m?.type === "update-result")).toBe(false);
  });

  it("one answer sends exactly one /compile with the namespaced response, and the item still renders", async () => {
    const { compiles, posted } = await open(MC);
    act(() => { option("right").click(); });
    await tick(50);
    expect(compiles).toHaveLength(1);
    const results = posted.filter((m) => m?.type === "update-result");
    expect(results).toHaveLength(1);
    expect(results[0]).toMatchObject({ outcome: "accepted", editSeq: 1 });
    expect(compiles[0]).toMatchObject({ response: { itemId: "q4", choice: "A" } });
    // The answer is merged under `response`, so the item's own fields survive and it still renders.
    expect(compiles[0].choice).toEqual(MC.choice);
    expect(document.body.textContent).toContain("Which sentence shows the main idea?");
  });

  it("each further answer is one more /compile", async () => {
    const { compiles } = await open(MC);
    act(() => { option("right").click(); });
    await tick(50);
    act(() => { option("wrong").click(); });
    await tick(50);
    expect(compiles.map((c) => c.response?.choice)).toEqual(["A", "B"]);
  });
  // A dual-text (Target 13) item answers the same way: the response names the item's own id (the
  // pair id + outcome id), and both texts survive the merge.
  it("a dual-text item answers under its own id and keeps both texts", async () => {
    const T1 = { id: "a", alias: "t1", heading: "Alpha", type: "informational", lines: [{ id: 1, text: "One." }] };
    const T2 = { id: "b", alias: "t2", heading: "Beta", type: "literary", lines: [{ id: 1, text: "Two." }] };
    const DUAL = { ...MC, id: "alpha--beta-0a1b2c3d-q1", target: "c1-t13", passage: { ...T1 },
      passages: { id: "alpha--beta-0a1b2c3d", primary: T1, secondary: T2 }, from: ["t1", "t2"] };
    const { compiles } = await open(DUAL);
    expect(document.body.textContent).toContain("Texts 1 + 2");
    act(() => { option("right").click(); });
    await tick(50);
    expect(compiles[0]).toMatchObject({ response: { itemId: "alpha--beta-0a1b2c3d-q1", choice: "A" } });
    expect(compiles[0].passages).toEqual(DUAL.passages);
  });
});
