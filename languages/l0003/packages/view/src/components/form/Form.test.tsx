// SPDX-License-Identifier: MIT
/**
 * The theme is the user's to change, and only a change is an edit.
 *
 * The Form used to report its theme on every mount (`update {theme}`, with `theme` undefined
 * when the program set none), so a load recompiled once and the host saw an edit no one made.
 * These tests count what the Form reports and, through the real shared View, how many
 * /compile requests a load and each toggle cost.
 */
import { describe, test, expect, vi, afterEach } from "vitest";
import { render, screen, fireEvent, act, cleanup } from "@testing-library/react";
import { SWRConfig } from "swr";
import React from "react";
import { Form } from "./Form";

const PLAIN = { hello: "world" };
const DARK = { theme: "dark", hello: "world" };

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

function mount(data: unknown) {
  const apply = vi.fn();
  const view = render(<Form state={{ data, errors: [], apply } as any} />);
  const rerender = (next: unknown) => view.rerender(<Form state={{ data: next, errors: [], apply } as any} />);
  return { apply, rerender };
}

const toggle = () => screen.getByRole("button", { name: /Switch to (dark|light) theme/ });

describe("Form theme", () => {
  test("mounting a program with no theme reports nothing and shows no toggle", () => {
    const { apply } = mount(PLAIN);
    expect(apply).not.toHaveBeenCalled();
    expect(screen.queryByRole("button")).toBeNull();
    expect(screen.getByText("hello, world!")).toBeTruthy();
  });

  test("mounting a program with a theme reports nothing and shows it", () => {
    const { apply } = mount(DARK);
    expect(apply).not.toHaveBeenCalled();
    expect(toggle().getAttribute("aria-label")).toBe("Switch to light theme");
  });

  test("each toggle reports exactly one `update` with the new theme", () => {
    const { apply, rerender } = mount(DARK);
    fireEvent.click(toggle());
    expect(apply).toHaveBeenCalledTimes(1);
    expect(apply).toHaveBeenLastCalledWith({ type: "update", args: { theme: "light" } });
    expect(toggle().getAttribute("aria-label")).toBe("Switch to dark theme");
    // The compile answers with the theme merged in; that is not another edit.
    rerender({ ...DARK, theme: "light" });
    expect(apply).toHaveBeenCalledTimes(1);
    fireEvent.click(toggle());
    expect(apply).toHaveBeenCalledTimes(2);
    expect(apply).toHaveBeenLastCalledWith({ type: "update", args: { theme: "dark" } });
  });

  test("two quick toggles report twice, each with its own theme", () => {
    // Late responses are covered through the real View below.
    const { apply } = mount(DARK);
    fireEvent.click(toggle());
    fireEvent.click(toggle());
    expect(apply).toHaveBeenCalledTimes(2);
    expect(apply).toHaveBeenNthCalledWith(1, { type: "update", args: { theme: "light" } });
    expect(apply).toHaveBeenNthCalledWith(2, { type: "update", args: { theme: "dark" } });
  });

  test("a program theme that arrives after mount is shown, not reported", () => {
    const { apply, rerender } = mount({});
    expect(screen.queryByRole("button")).toBeNull();
    rerender(DARK);
    expect(apply).not.toHaveBeenCalled();
    expect(toggle().getAttribute("aria-label")).toBe("Switch to light theme");
  });
});

describe("Form theme through the shared View", () => {
  const tick = (ms: number) => act(async () => { await new Promise((r) => setTimeout(r, ms)); });

  // `hold(n)` returns a promise that delays the answer to the nth /compile (1-based); none by default.
  async function open(loaded: Record<string, unknown>, hold: (n: number) => Promise<void> | undefined = () => undefined) {
    window.history.replaceState({}, "", "/form?id=item-1");
    const compiles: any[] = [];
    const fetchSpy = vi.fn(async (url: string, init?: any) => {
      if (String(url).includes("/compile")) {
        const posted = JSON.parse(init.body).data ?? {};
        compiles.push(posted);
        await hold(compiles.length);
        return { ok: true, status: 200, json: async () => ({ status: "success", data: { ...loaded, ...posted } }) };
      }
      return { ok: true, status: 200, json: async () => ({ status: "success", data: loaded }) };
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

  test("loading a program with no theme sends no /compile", async () => {
    const { compiles, fetchSpy } = await open(PLAIN);
    expect(screen.getByText("hello, world!")).toBeTruthy();
    expect(fetchSpy.mock.calls.some(([url]) => String(url).includes("/data"))).toBe(true);
    expect(compiles).toHaveLength(0);
  });

  test("loading a themed program sends no /compile", async () => {
    const { compiles } = await open(DARK);
    expect(toggle().getAttribute("aria-label")).toBe("Switch to light theme");
    expect(compiles).toHaveLength(0);
  });

  test("each toggle sends exactly one /compile carrying the new theme", async () => {
    const { compiles } = await open(DARK);
    fireEvent.click(toggle());
    await tick(50);
    expect(compiles).toHaveLength(1);
    expect(compiles[0]).toMatchObject({ theme: "light" });
    fireEvent.click(toggle());
    await tick(50);
    expect(compiles).toHaveLength(2);
    expect(compiles[1]).toMatchObject({ theme: "dark" });
    expect(toggle().getAttribute("aria-label")).toBe("Switch to light theme");
  });

  test("two quick toggles: the first answer arriving last doesn't undo the second", async () => {
    let release!: () => void;
    const late = new Promise<void>((r) => { release = r; });
    const { compiles } = await open(DARK, (n) => (n === 1 ? late : undefined));
    fireEvent.click(toggle()); // light, answer held
    await tick(20);
    fireEvent.click(toggle()); // back to dark, answered at once
    await tick(50);
    expect(compiles.map((c) => c.theme)).toEqual(["light", "dark"]);
    expect(toggle().getAttribute("aria-label")).toBe("Switch to light theme");
    release(); // the stale "light" answer now arrives
    await tick(50);
    expect(compiles).toHaveLength(2);
    expect(toggle().getAttribute("aria-label")).toBe("Switch to light theme");
  });
});
