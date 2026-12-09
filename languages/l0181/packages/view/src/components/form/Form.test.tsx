// SPDX-License-Identifier: MIT
/**
 * The theme is the learner's to change, and only a change is an edit.
 *
 * The Form used to report its theme on every mount (`update {theme: "light"}` when the program
 * set none), so every load of a deck recompiled once and the host saw an edit no learner made.
 * These tests count what the Form reports, and, through the real shared View, how many
 * /compile requests a load and a toggle cost.
 */
import { describe, test, expect, vi, afterEach } from "vitest";
import { render, screen, fireEvent, act, cleanup } from "@testing-library/react";
import { SWRConfig } from "swr";
import React from "react";
import { Form } from "./Form";

const DECK = {
  title: "Deck",
  cards: [
    { id: 0, front: "hola", back: "hello" },
    { id: 1, front: "agua", back: "water" },
  ],
};

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

function mount(data: Record<string, unknown>) {
  const apply = vi.fn();
  const view = render(<Form state={{ data, errors: [], apply } as any} />);
  const rerender = (next: Record<string, unknown>) => view.rerender(<Form state={{ data: next, errors: [], apply } as any} />);
  return { apply, rerender };
}

const toggle = () => screen.getByRole("button", { name: /Switch to (dark|light) theme/ });

describe("Form theme", () => {
  test("mounting a deck with no theme reports nothing", () => {
    const { apply } = mount(DECK);
    expect(apply).not.toHaveBeenCalled();
    expect(toggle().getAttribute("aria-label")).toBe("Switch to dark theme");
  });

  test("mounting a deck with the program's theme reports nothing and shows it", () => {
    const { apply } = mount({ ...DECK, theme: "dark" });
    expect(apply).not.toHaveBeenCalled();
    expect(toggle().getAttribute("aria-label")).toBe("Switch to light theme");
  });

  test("a toggle reports one `update` with the new theme, and each later toggle reports again", () => {
    const { apply, rerender } = mount(DECK);
    fireEvent.click(toggle());
    expect(apply).toHaveBeenCalledTimes(1);
    expect(apply).toHaveBeenLastCalledWith({ type: "update", args: { theme: "dark" } });
    expect(toggle().getAttribute("aria-label")).toBe("Switch to light theme");
    // The compile answers with the theme merged in; that is not another edit.
    rerender({ ...DECK, theme: "dark" });
    expect(apply).toHaveBeenCalledTimes(1);
    fireEvent.click(toggle());
    expect(apply).toHaveBeenCalledTimes(2);
    expect(apply).toHaveBeenLastCalledWith({ type: "update", args: { theme: "light" } });
  });

  test("a program's theme that arrives after mount is shown, not reported", () => {
    const { apply, rerender } = mount(DECK);
    rerender({ ...DECK, theme: "dark" });
    expect(apply).not.toHaveBeenCalled();
    expect(toggle().getAttribute("aria-label")).toBe("Switch to light theme");
  });
});

describe("Form theme through the shared View", () => {
  const tick = (ms: number) => act(async () => { await new Promise((r) => setTimeout(r, ms)); });

  async function open() {
    window.history.replaceState({}, "", "/form?id=deck-1");
    const compiles: any[] = [];
    const fetchSpy = vi.fn(async (url: string, init?: any) => {
      if (String(url).includes("/compile")) {
        const posted = JSON.parse(init.body).data ?? {};
        compiles.push(posted);
        return { ok: true, status: 200, json: async () => ({ status: "success", data: { ...DECK, ...posted } }) };
      }
      return { ok: true, status: 200, json: async () => ({ status: "success", data: DECK }) };
    });
    vi.stubGlobal("fetch", fetchSpy as any);
    vi.resetModules();
    const { View } = await import("@graffiticode/l0000-view");
    render(
      <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
        <View Form={Form} />
      </SWRConfig>,
    );
    await tick(50);
    return { compiles, fetchSpy };
  }

  test("loading a deck sends no /compile", async () => {
    const { compiles, fetchSpy } = await open();
    expect(screen.getByText("Deck")).toBeTruthy();
    expect(fetchSpy.mock.calls.some(([url]) => String(url).includes("/data"))).toBe(true);
    expect(compiles).toHaveLength(0);
  });

  test("a toggle sends exactly one /compile carrying the new theme", async () => {
    const { compiles } = await open();
    fireEvent.click(toggle());
    await tick(50);
    expect(compiles).toHaveLength(1);
    expect(compiles[0]).toMatchObject({ theme: "dark" });
    expect(toggle().getAttribute("aria-label")).toBe("Switch to light theme");
  });
});
