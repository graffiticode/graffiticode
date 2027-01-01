// SPDX-License-Identifier: MIT
// The form side of the frame protocol (frames.ts) and the panels it feeds (Panels.tsx), against a
// fake host window. Covers rule 1 (stale contexts and older displays dropped), rule 2 (hello
// repeated until answered, stopped on unmount), the panels' controls and their read-only states,
// and brief checks 6 (form preview), 8, 9 and 10.
import { readFileSync } from "fs";
import { dirname, join } from "path";
import { fileURLToPath } from "url";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Form } from "./Form";
import { FRAMES_PROTOCOL, createFramesClient, hostLinkFromLocation, initialFrames, reduceFrames } from "./frames";
import { figmaUrl } from "./Panels";

const here = dirname(fileURLToPath(import.meta.url));
const inputs = JSON.parse(readFileSync(join(here, "../../../crates/core/tests/expected-inputs.json"), "utf8"));
const expected = JSON.parse(readFileSync(join(here, "../../../crates/core/tests/expected.json"), "utf8"));
// A moved function with its old and new owner and a caller, a pin and a baseline.
const moved = inputs["pins-with-baseline"].data;
const plain = Object.values(expected).find((r: any) => r.data)!["data"];

const ORIGIN = "https://console.graffiticode.org";
function fakeHost() {
  const listeners = new Set<(e: any) => void>();
  const posted: any[] = [];
  const parent = { postMessage: (m: any, origin: string) => posted.push({ ...m, _to: origin }) };
  const self = { addEventListener: (_: string, f: any) => listeners.add(f), removeEventListener: (_: string, f: any) => listeners.delete(f) };
  const link = { self, parent, origin: ORIGIN, taskId: "task-B" };
  const emit = (data: any, { source = parent as unknown, origin = ORIGIN } = {}) =>
    act(() => { for (const f of [...listeners]) f({ data: { v: FRAMES_PROTOCOL, ...data }, source, origin }); });
  const of = (type: string) => posted.filter((m) => m.type === type);
  return { link, emit, posted, of, listeners };
}
const row = (over: any = {}) => ({
  frameId: "frame-0001-aaaa", viewId: "default", displayVersion: 3, state: "pending", displayedTaskId: "task-B",
  ack: null, location: null, overrides: {}, pins: { data: [40, 420] }, baseline: null, ...over,
});
const framesMsg = (over: any = {}) => ({
  type: "frames", context: 1, itemId: "item-1", writable: true, frames: [row()], selected: "frame-0001-aaaa",
  acceptance: [{ seq: 1, taskId: "task-A", at: 1000 }, { seq: 2, taskId: "task-B", at: 2000 }], ...over,
});
const displayMsg = (over: any = {}) => ({
  type: "frame-display", context: 1, frameId: "frame-0001-aaaa", viewId: "default", taskId: "task-B", displayVersion: 3,
  state: "pending", data: moved, error: null, ...over,
});
const formState = (data: any) => ({ data, errors: [], apply: () => {} });

beforeEach(() => vi.useFakeTimers());
afterEach(() => { cleanup(); vi.useRealTimers(); });

describe("the frame client", () => {
  it("rule 2: repeats hello, backing off, until frames answers it, then stops", () => {
    const h = fakeHost();
    const c = createFramesClient(h.link, () => {});
    expect(h.of("frames-hello")).toHaveLength(1);
    expect(h.posted[0]).toMatchObject({ v: FRAMES_PROTOCOL, taskId: "task-B", _to: ORIGIN });
    vi.advanceTimersByTime(500);
    expect(h.of("frames-hello")).toHaveLength(2);
    vi.advanceTimersByTime(1000 + 2000 + 3000 + 3000);
    expect(h.of("frames-hello")).toHaveLength(6);
    h.emit(framesMsg());
    vi.advanceTimersByTime(30_000);
    expect(h.of("frames-hello")).toHaveLength(6);
    expect(c.state.answered).toBe(true);
    c.dispose();
  });

  it("rule 2: stops repeating hello when disposed (unmount) before an answer", () => {
    const h = fakeHost();
    const c = createFramesClient(h.link, () => {});
    c.dispose();
    vi.advanceTimersByTime(30_000);
    expect(h.of("frames-hello")).toHaveLength(1);
    expect(h.listeners.size).toBe(0);
  });

  it("accepts messages only from the host window at its origin, in this protocol", () => {
    const h = fakeHost();
    const seen: any[] = [];
    const c = createFramesClient(h.link, (s) => seen.push(s));
    h.emit(framesMsg(), { source: {} });
    h.emit(framesMsg(), { origin: "https://evil.example" });
    act(() => { for (const f of h.listeners) f({ data: { ...framesMsg() }, source: h.link.parent, origin: ORIGIN }); });
    expect(seen).toHaveLength(0);
    c.dispose();
  });

  it("rule 1: drops a display of an ended context, of another frame, or older than the one shown", () => {
    let s = reduceFrames(initialFrames, framesMsg({ context: 2 }));
    s = reduceFrames(s, displayMsg({ context: 2, displayVersion: 5 }));
    expect(s.display?.displayVersion).toBe(5);
    expect(reduceFrames(s, displayMsg({ context: 2, displayVersion: 4 }))).toBe(s);
    expect(reduceFrames(s, displayMsg({ context: 1, displayVersion: 9 }))).toBe(s);
    expect(reduceFrames(s, displayMsg({ context: 2, frameId: "other-frame-1" }))).toBe(s);
    expect(reduceFrames(s, framesMsg({ context: 1 }))).toBe(s);
    // A new selection (a new context): the old display goes, and the old context's answers with it.
    const t = reduceFrames(s, framesMsg({ context: 3, selected: "frame-0002-bbbb", frames: [row(), row({ frameId: "frame-0002-bbbb" })] }));
    expect(t.display).toBeNull();
    expect(reduceFrames(t, displayMsg({ context: 2, frameId: "frame-0002-bbbb" }))).toBe(t);
    // Equal versions replace, so a retried fetch lands.
    const u = reduceFrames(s, displayMsg({ context: 2, displayVersion: 5, state: "current" }));
    expect(u.display?.state).toBe("current");
  });

  it("sends settings only when writable", () => {
    const h = fakeHost();
    const c = createFramesClient(h.link, () => {});
    h.emit(framesMsg({ writable: false }));
    c.settings("frame-0001-aaaa", { reset: true });
    expect(h.of("frame-settings")).toHaveLength(0);
    c.dispose();
  });

  it("has no host on the standalone page", () => {
    const win: any = { location: { search: "?id=t&origin=https%3A%2F%2Fconsole.graffiticode.org" } };
    win.parent = win;
    expect(hostLinkFromLocation(win, (o) => o ?? undefined)).toBeNull();
    const framed: any = { location: { search: "?id=t" }, parent: {} };
    expect(hostLinkFromLocation(framed, (o) => o ?? undefined)).toBeNull();
  });
});

describe("the panels", () => {
  const mount = (h = fakeHost(), data = plain) => ({ h, ...render(<Form state={formState(data)} host={h.link} />) });
  const bound = (msg: any = {}) => {
    const r = mount();
    r.h.emit(framesMsg(msg));
    r.h.emit(displayMsg());
    return r;
  };

  it("without a host, paint the View's data read-only", () => {
    const r = render(<Form state={formState(plain)} host={null} />);
    expect(r.getByTestId("read-only")).toBeTruthy();
    expect(r.queryByText("Synchronization")).toBeNull();
    expect((r.getByLabelText("Level") as HTMLSelectElement).disabled).toBe(true);
    expect((r.getByText("Reset to program defaults") as HTMLButtonElement).disabled).toBe(true);
  });

  it("with a frame, paint its display (never the View's data) with static highlights (check 6)", () => {
    const r = bound();
    const svg = r.container.querySelector("svg")!;
    expect(svg.querySelectorAll("[data-node]").length).toBe(moved.layout.boxes.length);
    const hl = r.container.querySelector('[data-highlight="compile-create"]')!;
    expect(hl.textContent).toContain("moved from Compile storage");
    const line = [...r.container.querySelectorAll("[data-change=moved]")].map((e) => e.textContent).join();
    // The moved function, its previous owner, its new owner and its caller.
    expect(line).toContain("buildCompileCreate moved from Compile storage to Compile write; called by buildGetData");
  });

  it("maps each frame state to its line, Pending refresh until the ack matches (check 8)", () => {
    const r = bound();
    expect(r.container.querySelector(".l0189-sync")!.textContent).toBe("Pending refresh");
    const ack = { viewId: "default", taskId: "task-B", displayVersion: 3, at: 5000 };
    r.h.emit(framesMsg({ frames: [row({ state: "current", ack })] }));
    expect(r.container.querySelector(".l0189-sync")!.textContent).toBe("Current");
    expect(r.container.textContent).toContain("version 3");
    r.h.emit(framesMsg({ frames: [row({ state: "pending-acceptance", ack })] }));
    expect(r.container.querySelector(".l0189-sync")!.textContent).toBe("Waiting for the latest revision to compile");
    r.h.emit(framesMsg({ frames: [row({ state: "render-error", ack: { ...ack, error: "font failed" } })] }));
    expect(r.container.querySelector(".l0189-sync")!.textContent).toBe("Render error: font failed");
  });

  it("each control sends frame-settings for the selected frame", () => {
    const r = bound();
    fireEvent.change(r.getByLabelText("Level"), { target: { value: "FUNCTION" } });
    fireEvent.click(r.getByLabelText("Show calls"));
    fireEvent.click(r.getByLabelText(`Collapse ${moved.nodes.find((n: any) => n.id === "data").name}`));
    fireEvent.click(r.getByLabelText("Unpin data"));
    fireEvent.click(r.getByText("Reflow"));
    fireEvent.change(r.getByLabelText("Baseline"), { target: { value: "task-A" } });
    fireEvent.change(r.getByLabelText("Baseline"), { target: { value: "" } });
    fireEvent.click(r.getByText("Reset to program defaults"));
    const sent = r.h.of("frame-settings").map((m) => m.settings);
    expect(r.h.of("frame-settings").every((m) => m.frameId === "frame-0001-aaaa")).toBe(true);
    expect(sent).toEqual([
      { overrides: { expand: ["data"], level: "FUNCTION" } },
      { overrides: { expand: ["data"], show: [] } },
      { overrides: { expand: [], collapse: ["data"] } },
      { unpin: "data" },
      { reflow: true },
      { baseline: "task-A" },
      { baseline: null },
      { reset: true },
    ]);
  });

  it("is read-only when the host says so", () => {
    const r = bound({ writable: false });
    expect(r.getByTestId("read-only")).toBeTruthy();
    fireEvent.click(r.getByText("Reset to program defaults"));
    fireEvent.change(r.getByLabelText("Level"), { target: { value: "FUNCTION" } });
    expect(r.h.of("frame-settings")).toHaveLength(0);
    expect((r.getByLabelText("Unpin data") as HTMLButtonElement).disabled).toBe(true);
  });

  it("reset keeps pins: the display after a reset still shows them (check 9)", () => {
    const r = bound();
    fireEvent.click(r.getByText("Reset to program defaults"));
    const reset = { ...moved, view: { ...moved.view, overrides: {} } };
    r.h.emit(displayMsg({ displayVersion: 4, data: reset }));
    expect(r.container.textContent).toContain("pinned at 40, 420");
    expect(r.container.textContent).toContain("Pins and notes in Figma are kept");
  });

  it("a named baseline's change list stays the same on a refresh of the same display (check 10)", () => {
    const r = bound({ frames: [row({ baseline: { taskId: "task-A" } })] });
    expect((r.getByLabelText("Baseline") as HTMLSelectElement).value).toBe("task-A");
    const before = r.container.querySelector('[data-entity="function"]')!.textContent;
    r.h.emit(framesMsg({ frames: [row({ baseline: { taskId: "task-A" } })] }));
    r.h.emit(displayMsg());
    expect(r.container.querySelector('[data-entity="function"]')!.textContent).toBe(before);
    expect(before).toContain("moved from Compile storage to Compile write");
  });

  it("an unavailable baseline offers the default; a frame picker selects by id", () => {
    const r = mount();
    r.h.emit(framesMsg({ frames: [row(), row({ frameId: "frame-0002-bbbb", location: { nodeId: "12:34" } })] }));
    r.h.emit(displayMsg({ error: "baseline-unavailable" }));
    fireEvent.click(r.getByText("Use the default"));
    expect(r.h.of("frame-settings").at(-1).settings).toEqual({ baseline: null });
    fireEvent.change(r.getByLabelText("Frame"), { target: { value: "frame-0002-bbbb" } });
    expect(r.h.of("frame-select").at(-1).frameId).toBe("frame-0002-bbbb");
  });

  it("opens the frame in Figma once the plugin reported where it is", () => {
    expect(figmaUrl({ fileKey: "AbC123", nodeId: "12:34" })).toBe("https://www.figma.com/design/AbC123?node-id=12-34");
    expect(figmaUrl({ nodeId: "12:34" })).toBeNull();
    const r = bound({ frames: [row({ location: { fileKey: "AbC123", nodeId: "12:34" } })] });
    expect((r.getByText("Open the frame in Figma") as HTMLAnchorElement).href).toBe("https://www.figma.com/design/AbC123?node-id=12-34");
  });

  it("says how to bind when the item has no frame", () => {
    const r = mount();
    r.h.emit(framesMsg({ frames: [], selected: null }));
    expect(r.container.textContent).toContain("No Figma frame yet");
  });

  it("unmounting stops the hello", () => {
    const r = mount();
    r.unmount();
    vi.advanceTimersByTime(30_000);
    expect(r.h.of("frames-hello")).toHaveLength(1);
  });
});
