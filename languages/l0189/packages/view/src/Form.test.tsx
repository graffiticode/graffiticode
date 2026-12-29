// SPDX-License-Identifier: MIT
// Every compiled view in crates/core/tests/expected.json paints one group per laid-out box and one
// polyline per route, dashed exactly when the drawn edge is inferred, with each function's
// path:line; a compile error shows its message.
import { readFileSync } from "fs";
import { dirname, join } from "path";
import { fileURLToPath } from "url";
import { cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { Form } from "./Form";
import { sourceLabel } from "./SoftwareView";

const expected = JSON.parse(
  readFileSync(join(dirname(fileURLToPath(import.meta.url)), "../../../crates/core/tests/expected.json"), "utf8"),
);
const state = (data: any, errors: any[] = []) => ({ data, errors, apply: () => {} });

afterEach(cleanup);

describe("the L0189 form", () => {
  const views = Object.entries(expected).filter(([, r]: any) => r.data);
  it("has compiled views to paint", () => expect(views.length).toBeGreaterThan(5));
  for (const [name, result] of views as [string, any][]) {
    it(`paints ${name}`, () => {
      const data = result.data;
      const { container } = render(<Form state={state(data)} />);
      expect(container.querySelectorAll("[data-node]").length).toBe(data.layout.boxes.length);
      const lines = container.querySelectorAll("polyline[data-edge]");
      expect(lines.length).toBe(data.layout.routes.length);
      for (const line of lines) {
        const edge = data.view.edges.find((e: any) => e.id === line.getAttribute("data-edge"));
        expect(line.hasAttribute("stroke-dasharray")).toBe(edge.inferred);
      }
      expect(container.textContent).toContain(data.snapshot.revision);
      for (const b of data.layout.boxes) {
        const n = data.nodes.find((x: any) => x.id === b.id);
        if (n.kind === "function" && sourceLabel(n).length < 40) expect(container.textContent).toContain(sourceLabel(n));
      }
    });
  }
  it("shows compile errors", () => {
    const { getByRole } = render(<Form state={state(undefined, [{ message: "calls: `to` names \"x\"" }])} />);
    expect(getByRole("alert").textContent).toContain('names "x"');
  });
  it("draws nothing for data of another kind", () => {
    const { container } = render(<Form state={state({ type: "board" })} />);
    expect(container.innerHTML).toBe("");
  });
});
