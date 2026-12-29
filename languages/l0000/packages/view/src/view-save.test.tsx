// SPDX-License-Identifier: MIT
/**
 * Host protocol v3 through the shared View: its host's messages count only from the framing
 * window at `?origin=`; Cmd-S asks the host to save only once the host says it saves this
 * frame; a save request is answered from the Form's changes; and `?handle=` reaches the data
 * load.
 */
import { describe, test, expect, beforeEach, afterEach, vi } from "vitest";
import { render, waitFor, act, cleanup, fireEvent } from "@testing-library/react";
import { SWRConfig } from "swr";
import React from "react";
import type { FormProps } from "./view";

const HOST = "https://console.graffiticode.org";

let formState!: FormProps["state"];
let flushText: string | null = null;
const Form = ({ state }: FormProps) => {
  formState = state;
  React.useEffect(
    () =>
      state.registerSnapshot?.(() => {
        // A focused editor's text, reported when the save flushes the Form.
        if (flushText !== null) state.change?.({ type: "set-cell", sheet: "s1", cell: "A1", text: flushText }, { key: "s1!A1" });
        flushText = null;
        return { derived: { sheets: { s1: { A1: { formattedValue: "shown" } } } } };
      }),
    [state.registerSnapshot],
  );
  return <div data-testid="form">{JSON.stringify(state.data)}</div>;
};
const Wrapper = ({ children }: { children: React.ReactNode }) => (
  <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>{children}</SWRConfig>
);
const setSearch = (qs: string) => window.history.replaceState({}, "", `/form${qs}`);

let posted: Array<{ message: any; targetOrigin: string }> = [];
let urls: string[] = [];
const fromHost = (data: any, { origin = HOST, source = window as any } = {}) =>
  act(async () => {
    window.dispatchEvent(new MessageEvent("message", { data, origin, source }));
  });
const replies = () => posted.filter((p) => p.message?.type === "state-snapshot").map((p) => p.message);
const intents = () => posted.filter((p) => p.message?.type === "save-intent");

async function mount(qs: string) {
  setSearch(qs);
  vi.resetModules();
  const { View } = await import("./view");
  render(
    <Wrapper>
      <View Form={Form} />
    </Wrapper>,
  );
  await waitFor(() => expect(formState).toBeDefined());
}

beforeEach(() => {
  posted = [];
  urls = [];
  flushText = null;
  formState = undefined as any;
  vi.spyOn(window, "postMessage").mockImplementation(((message: any, targetOrigin: any) => {
    posted.push({ message, targetOrigin });
  }) as any);
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      urls.push(String(url));
      return { status: 200, json: async () => ({ status: "success", data: { data: { cells: {} }, errors: [] } }) } as unknown as Response;
    }) as any,
  );
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const ORIGIN = `&origin=${encodeURIComponent(HOST)}`;

describe("host protocol v3", () => {
  test("?handle= is read by the data load", async () => {
    await mount(`?id=prog&handle=h1.abc${ORIGIN}`);
    await waitFor(() => expect(urls.length).toBeGreaterThan(0));
    expect(new URL(urls[0]).searchParams.get("handle")).toBe("h1.abc");
  });

  test("a save request is answered with a snapshot of the Form's changes, flushed first, and a commit advances the base", async () => {
    await mount(`?id=prog&handle=h1.abc${ORIGIN}`);
    act(() => formState.change!({ type: "set-cell", sheet: "s1", cell: "B1", text: "2" }, { key: "s1!B1" }));
    flushText = "still in the editor";
    await fromHost({ type: "host-capabilities", v: 3, save: true });
    await fromHost({ type: "save-request", v: 3, requestId: "r1" });
    expect(replies()).toEqual([
      {
        type: "state-snapshot",
        v: 3,
        requestId: "r1",
        snapshot: {
          v: 1,
          id: "prog",
          base: "h1.abc",
          changes: [
            { type: "set-cell", sheet: "s1", cell: "B1", text: "2" },
            { type: "set-cell", sheet: "s1", cell: "A1", text: "still in the editor" },
          ],
          derived: { sheets: { s1: { A1: { formattedValue: "shown" } } } },
          editSeq: 2,
        },
      },
    ]);
    expect(posted.every((p) => p.targetOrigin === HOST)).toBe(true);
    await fromHost({ type: "save-committed", v: 3, requestId: "r1", handle: "h1.next" });
    await fromHost({ type: "save-request", v: 3, requestId: "r2" });
    expect(replies()[1]).toEqual({ type: "state-snapshot", v: 3, requestId: "r2", clean: true, handle: "h1.next" });
  });

  test("messages from another window or another origin are ignored", async () => {
    await mount(`?id=prog${ORIGIN}`);
    act(() => formState.change!({ type: "set-cell", sheet: "s1", cell: "A1", text: "1" }));
    await fromHost({ type: "host-capabilities", v: 3, save: true });
    posted = [];
    const other = { postMessage: () => {} } as any;
    await fromHost({ type: "save-request", v: 3, requestId: "r1" }, { source: other });
    await fromHost({ type: "save-request", v: 3, requestId: "r1" }, { origin: "https://evil.example" });
    await fromHost({ type: "host-capabilities", v: 3, save: false }, { origin: "https://evil.example" });
    expect(replies()).toEqual([]);
    // The foreign opt-out changed nothing: the real host's request is still answered.
    await fromHost({ type: "save-request", v: 3, requestId: "r1" });
    expect(replies()).toHaveLength(1);
  });

  test("Cmd-S and Ctrl-S ask the host to save only after it says it saves this frame", async () => {
    await mount(`?id=prog${ORIGIN}`);
    const press = (init: object) => fireEvent.keyDown(window, { key: "s", ...init });
    expect(press({ metaKey: true })).toBe(true);
    expect(intents()).toEqual([]);
    await fromHost({ type: "host-capabilities", v: 3, save: true });
    // Handled: the browser's own save is prevented.
    expect(press({ metaKey: true })).toBe(false);
    expect(press({ ctrlKey: true })).toBe(false);
    press({ key: "a", metaKey: true });
    expect(intents()).toEqual([
      { message: { type: "save-intent", v: 3 }, targetOrigin: HOST },
      { message: { type: "save-intent", v: 3 }, targetOrigin: HOST },
    ]);
    // A host that says it doesn't save this frame: nothing is intercepted.
    await fromHost({ type: "host-capabilities", v: 3, save: false });
    expect(press({ metaKey: true })).toBe(true);
    expect(intents()).toHaveLength(2);
  });

  test("leaving with unsaved changes asks first, only in a frame its host saves", async () => {
    await mount(`?id=prog${ORIGIN}`);
    const leave = () => {
      const event = new Event("beforeunload", { cancelable: true });
      window.dispatchEvent(event);
      return event.defaultPrevented;
    };
    act(() => formState.change!({ type: "set-cell", sheet: "s1", cell: "A1", text: "1" }));
    expect(leave()).toBe(false);
    await fromHost({ type: "host-capabilities", v: 3, save: true });
    expect(leave()).toBe(true);
    await fromHost({ type: "save-request", v: 3, requestId: "r1" });
    await fromHost({ type: "save-committed", v: 3, requestId: "r1", handle: "h1.one" });
    expect(leave()).toBe(false);
  });

  test("a save request is answered only once the host says it saves this frame, and not after it says it doesn't", async () => {
    await mount(`?id=prog${ORIGIN}`);
    act(() => formState.change!({ type: "set-cell", sheet: "s1", cell: "A1", text: "1" }));
    // Before opting in: no snapshot leaves the frame.
    await fromHost({ type: "save-request", v: 3, requestId: "r1" });
    expect(replies()).toEqual([]);
    await fromHost({ type: "host-capabilities", v: 3, save: true });
    await fromHost({ type: "save-request", v: 3, requestId: "r2" });
    expect(replies().map((r) => r.requestId)).toEqual(["r2"]);
    // After opting out: a retry of the request in flight is still answered; a new one isn't.
    await fromHost({ type: "host-capabilities", v: 3, save: false });
    await fromHost({ type: "save-request", v: 3, requestId: "r2" });
    await fromHost({ type: "save-committed", v: 3, requestId: "r2", handle: "h1.one" });
    act(() => formState.change!({ type: "set-cell", sheet: "s1", cell: "B1", text: "2" }));
    await fromHost({ type: "save-request", v: 3, requestId: "r3" });
    expect(replies().map((r) => r.requestId)).toEqual(["r2", "r2"]);
  });

  test("without an exact ?origin= there is no host: nothing is answered", async () => {
    await mount(`?id=prog`);
    act(() => formState.change!({ type: "set-cell", sheet: "s1", cell: "A1", text: "1" }));
    await fromHost({ type: "save-request", v: 3, requestId: "r1" });
    expect(replies()).toEqual([]);
  });
});
