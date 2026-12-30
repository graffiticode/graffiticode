// SPDX-License-Identifier: MIT
//
// The input and the change list (docs/l0189-language-design.md §10–11). Programs are parsed with
// @graffiticode/parser (installed in languages/l0189) and L0189's generated lexicon.
import { readFileSync } from "fs";
import { dirname, join } from "path";
import { fileURLToPath } from "url";
// @ts-ignore: the parser is the language directory's dev dependency, and has no types.
import { parser } from "@graffiticode/parser";
import { describe, expect, it } from "vitest";
import { pinCoordinate, resolved } from "./index.js";

const lexicon = JSON.parse(
  readFileSync(join(dirname(fileURLToPath(import.meta.url)), "../../../generated/lexicon.json"), "utf8"),
);

async function parse(src: string): Promise<unknown> {
  const log = console.log;
  console.log = () => {};
  try {
    return await parser.parse(189, src, structuredClone(lexicon));
  } finally {
    console.log = log;
  }
}

const SNAPSHOT = 'repo "acme/app" revision "r1" time "2026-12-29T10:00:00Z"';

/** a (a1, a2, nested a.n (n1)), b (b1), c (c1); calls a1→b1, a2→b1 (inferred), n1→c1. */
const BASE = `software [
  module [
    function id "a1" name "first" path "src/a.ts" line 1 {}
    function id "a2" name "second" path "src/a.ts" line 9 {}
    module [
      function id "n1" name "nested" path "src/n.ts" line 2 {}
    ] id "a.n" name "Nested" {}
  ] id "a" name "A" path "src/a" {}
  module [
    function id "b1" name "third" path "src/b.ts" line 3 {}
  ] id "b" name "B" {}
  module [
    function id "c1" name "fourth" path "src/c.ts" line 4 {}
  ] id "c" name "C" {}
  calls from "a1" to "b1" {}
  calls from "a2" to "b1" inferred true {}
  calls from "n1" to "c1" {}
] ${SNAPSHOT} expand ["a"] {}..`;

const run = async (src: string, input?: unknown) => resolved(await parse(src), input);
const view = async (src: string, input?: unknown) => {
  const r = await run(src, input);
  expect(r.errors).toEqual([]);
  return r.view!;
};
const codes = async (src: string, input: unknown) =>
  (await run(src, input)).errors.map((e) => ({ code: e.code, from: e.from, to: e.to }));

/** The program's own compiled source graph, as a baseline. */
async function baselineOf(src: string, taskId = "task-0") {
  const v = await view(src);
  return { taskId, snapshot: v.snapshot, nodes: v.nodes, edges: v.edges };
}

describe("no input", () => {
  it("is the R0 output, for absent, null and {}", async () => {
    const r0 = await run(BASE);
    expect(r0.view!.view).not.toHaveProperty("pins");
    for (const input of [undefined, null, {}]) expect(await run(BASE, input)).toEqual(r0);
  });
  it("an empty but given field is an input", async () => {
    const v = await view(BASE, { overrides: {} });
    expect(v.view.id).toBe("default");
    expect(v.view.overrides).toEqual({});
    expect(v.view.pins).toEqual({});
    expect(v).not.toHaveProperty("changes");
  });
});

describe("input checks", () => {
  const at = { from: -1, to: -1 };
  it("a non-object input is bad-input, at the program", async () => {
    for (const input of [[], "x", 3, true]) expect(await codes(BASE, input)).toEqual([{ code: "bad-input", ...at }]);
  });
  it("reports only the first problem, in the contract's order", async () => {
    expect(await codes(BASE, { view: 3, extra: 1 })).toEqual([{ code: "bad-input", ...at }]);
    expect(await codes(BASE, { overrides: { level: "X" }, baseline: 1 })).toEqual([{ code: "bad-input", ...at }]);
    expect(await codes(BASE, { pins: { a: [1] }, baseline: {} })).toEqual([{ code: "bad-input", ...at }]);
    expect(await codes(BASE, { baseline: { taskId: 1 } })).toEqual([{ code: "bad-baseline", ...at }]);
  });
  it("checks each field's shape", async () => {
    const bad = [
      { view: "other" },
      { view: null },
      { overrides: [] },
      { overrides: { open: [] } },
      { overrides: { level: "MODULES" } },
      { overrides: { expand: ["a", 1] } },
      { overrides: { collapse: "a" } },
      { overrides: { show: ["CALL"] } },
      { pins: [] },
      { pins: { a: [1, 2, 3] } },
      { pins: { a: [1, "2"] } },
      { pins: { a: [1, Infinity] } },
      { pins: { a: { x: 1, y: 2 } } },
    ];
    for (const input of bad) expect(await codes(BASE, input), JSON.stringify(input)).toEqual([{ code: "bad-input", ...at }]);
    const good = [{ view: "default" }, { overrides: { level: "FUNCTION", expand: [], collapse: [], show: [] } }, { pins: { a: [1.5, -3] } }];
    for (const input of good) expect(await codes(BASE, input), JSON.stringify(input)).toEqual([]);
  });
  it("checks the baseline's shape", async () => {
    const b = await baselineOf(BASE);
    const bad: unknown[] = [
      null,
      { ...b, taskId: undefined },
      { ...b, snapshot: { repo: "r", revision: "v" } },
      { ...b, nodes: {} },
      { ...b, nodes: [{ ...b.nodes[0], kind: "class" }] },
      { ...b, nodes: [{ ...b.nodes[1], source: { path: "x", line: 1.5 } }] },
      { ...b, nodes: [{ ...b.nodes[1], source: { path: "x", line: -1 } }] },
      { ...b, nodes: [{ ...b.nodes[1], source: { path: "x", line: 4294967296 } }] },
      { ...b, nodes: [{ ...b.nodes[0], parent: undefined }] },
      { ...b, nodes: [{ ...b.nodes[0], name: undefined }] },
      { ...b, edges: [{ ...b.edges[0], inferred: "no" }] },
      { ...b, edges: [{ ...b.edges[0], from: undefined }] },
    ];
    for (const baseline of bad) {
      expect(await codes(BASE, { baseline: JSON.parse(JSON.stringify(baseline ?? null)) }), JSON.stringify(baseline)).toEqual([
        { code: "bad-baseline", ...at },
      ]);
    }
    const noLine = { ...b, nodes: b.nodes.map((n) => (n.kind === "function" ? { ...n, source: { path: n.source!.path } } : n)) };
    expect(await codes(BASE, { baseline: noLine })).toEqual([]);
  });
  it("reads the baseline leniently", async () => {
    const b = await baselineOf(BASE);
    const lenient = {
      ...b,
      extra: 1,
      snapshot: { ...b.snapshot, branch: "main" },
      nodes: b.nodes.map((n, i) =>
        i === 0 ? { ...n, role: 7, extra: true, source: { ...n.source, sha: "x" } } : n.kind === "function" ? { ...n, source: undefined } : n,
      ),
      edges: b.edges.map((e) => ({ ...e, weight: 2 })),
    };
    const input = { baseline: JSON.parse(JSON.stringify(lenient)) };
    expect(await codes(BASE, input)).toEqual([]);
    // Unknown fields are not compared; a function with no source is relocated from null.
    const v = await view(BASE, input);
    expect(v.changes!.map((c) => [c.kind, c.id, c.from])).toEqual(
      b.nodes.filter((n) => n.kind === "function").map((n) => ["relocated", n.id, null]),
    );
    for (const line of [0, 4294967295]) {
      const edge = { ...b, nodes: [{ ...b.nodes[1], source: { path: "src/a.ts", line } }] };
      expect(await codes(BASE, { baseline: edge })).toEqual([]);
    }
  });
  it("a program with its own errors ignores a bad input", async () => {
    const src = BASE.replace('calls from "n1" to "c1" {}', 'calls from "n1" to "zz" {}');
    expect((await codes(src, { nonsense: true })).map((e) => e.code)).toEqual(["unknown-target"]);
  });
});

describe("effective settings", () => {
  it("drops stale and duplicate ids and reports the effective settings", async () => {
    const v = await view(BASE, { overrides: { expand: ["b", "zz", "b", "a1", "a"], collapse: ["zz", "c", "c"] } });
    expect(v.view.expand).toEqual(["a", "b"]);
    expect(v.view.overrides).toEqual({ expand: ["b", "a"], collapse: ["c"] });
    expect(v.view.open).toEqual(["a", "b"]);
    expect(v.view.visible).toEqual(["a", "a1", "a2", "a.n", "b", "b1", "c"]);
  });
  it("keeps the program's expand list as given, and the first of any override duplicate", async () => {
    const src = BASE.replace('expand ["a"]', 'expand ["a" "a"]');
    const v = await view(src, { overrides: { expand: ["b", "a", "b"], show: ["CALLS", "CALLS"] } });
    expect(v.view.expand).toEqual(["a", "a", "b"]);
    expect(v.view.show).toEqual(["CALLS"]);
    expect(v.view.overrides).toEqual({ expand: ["b", "a"], show: ["CALLS"] });
  });
  it("collapse removes a program expand id", async () => {
    const v = await view(BASE, { overrides: { collapse: ["a"] } });
    expect(v.view.expand).toEqual([]);
    expect(v.view.visible).toEqual(["a", "b", "c"]);
    expect(v.view.edges.map((e) => e.id)).toEqual(["a->b", "a->c"]);
  });
  it("a collapsed module is never open, even at FUNCTION", async () => {
    const v = await view(BASE, { overrides: { level: "FUNCTION", collapse: ["a.n", "b"] } });
    expect(v.view.level).toBe("FUNCTION");
    expect(v.view.open).toEqual(["a", "c"]);
    expect(v.view.visible).toEqual(["a", "a1", "a2", "a.n", "b", "c", "c1"]);
    expect(v.view.edges.map((e) => [e.id, e.calls])).toEqual([
      ["a1->b", ["a1->b1"]],
      ["a2->b", ["a2->b1"]],
      ["a.n->c1", ["n1->c1"]],
    ]);
  });
  it("show overrides the program's", async () => {
    const v = await view(BASE, { overrides: { show: [] } });
    expect(v.view.show).toEqual([]);
    expect(v.view.edges).toEqual([]);
    expect(v.view.overrides).toEqual({ show: [] });
  });
});

describe("pins", () => {
  it("rounds halves away from zero and floors at 10", () => {
    expect([10.5, 11.5, 11.4, -2.5, 9.6, 9.4, 0, 250.5].map(pinCoordinate)).toEqual([11, 12, 11, 10, 10, 10, 10, 251]);
  });
  it("keeps only top-level module ids", async () => {
    const v = await view(BASE, { pins: { a: [100.5, 4], b: [-20, 300.49], "a.n": [50, 50], a1: [50, 50], zz: [1, 1] } });
    expect(v.view.pins).toEqual({ a: [101, 10], b: [10, 300] });
  });
});

describe("changes", () => {
  const OTHER = 'repo "acme/app" revision "r2" time "2026-12-30T10:00:00Z"';
  it("a program compared with its own source graph has no changes, however it is viewed", async () => {
    const baseline = await baselineOf(BASE);
    for (const overrides of [{}, { collapse: ["a"] }, { show: [] }, { level: "FUNCTION" }]) {
      const v = await view(BASE, { overrides, baseline });
      expect(v.changes).toEqual([]);
      expect(v.baseline).toEqual({ taskId: "task-0", revision: "r1" });
    }
  });
  it("lists every kind, in the contract's order", async () => {
    const baseline = await baselineOf(BASE);
    // n1 moves to b and is relocated; b1 renamed; a2 gone; new function a3; module c becomes a
    // function c inside a; a2->b1 gone; a1->b1 reclassified; new call a3->n1.
    const now = `software [
      module [
        function id "a1" name "first" path "src/a.ts" line 1 {}
        function id "a3" name "new" path "src/a.ts" line 20 {}
        module [] id "a.n" name "Nested" {}
        function id "c" name "was a module" path "src/c.ts" line 1 {}
      ] id "a" name "A" path "src/a" {}
      module [
        function id "b1" name "THIRD" path "src/b.ts" line 3 {}
        function id "n1" name "nested" path "src/b.ts" line 2 {}
      ] id "b" name "B" path "src/b" {}
      calls from "a1" to "b1" inferred true {}
      calls from "a3" to "n1" {}
    ] ${OTHER} expand ["a"] {}..`;
    const v = await view(now, { baseline });
    expect(v.changes).toEqual([
      { kind: "added", entity: "function", id: "a3", at: "a3" },
      { kind: "added", entity: "function", id: "c", at: "c" },
      { kind: "relocated", entity: "module", id: "b", from: null, to: { path: "src/b" }, at: "b" },
      { kind: "renamed", entity: "function", id: "b1", from: "third", to: "THIRD", at: "b" },
      { kind: "moved", entity: "function", id: "n1", from: "a.n", to: "b", at: "b" },
      { kind: "relocated", entity: "function", id: "n1", from: { path: "src/n.ts", line: 2 }, to: { path: "src/b.ts", line: 2 }, at: "b" },
      { kind: "removed", entity: "function", id: "a2", at: "a" },
      { kind: "removed", entity: "module", id: "c", at: null },
      { kind: "removed", entity: "function", id: "c1", at: "c" },
      { kind: "reclassified", entity: "call", id: "a1->b1", from: false, to: true, at: "a1->b" },
      { kind: "added", entity: "call", id: "a3->n1", at: "a3->b" },
      { kind: "removed", entity: "call", id: "a2->b1", at: null },
      { kind: "removed", entity: "call", id: "n1->c1", at: null },
    ]);
  });
  it("the first baseline node or call of a repeated id counts", async () => {
    const b = await baselineOf(BASE);
    const a1 = b.nodes.find((n) => n.id === "a1")!;
    const call = b.edges[0];
    const baseline = {
      ...b,
      nodes: [...b.nodes, { ...a1, name: "later" }, { ...a1, kind: "module" }],
      edges: [...b.edges, { ...call, inferred: true }],
    };
    expect((await view(BASE, { baseline })).changes).toEqual([]);
    // A first occurrence that differs is the one compared, and a repeat is not removed twice.
    const first = { ...b, nodes: [{ ...a1, name: "earlier" }, ...b.nodes], edges: [{ ...call, inferred: true }, ...b.edges] };
    expect((await view(BASE, { baseline: first })).changes).toEqual([
      { kind: "renamed", entity: "function", id: "a1", from: "earlier", to: "first", at: "a1" },
      { kind: "reclassified", entity: "call", id: "a1->b1", from: true, to: false, at: "a1->b" },
    ]);
    const gone = { ...b, nodes: [...b.nodes, { ...a1, id: "zz" }, { ...a1, id: "zz" }] };
    expect((await view(BASE, { baseline: gone })).changes).toEqual([{ kind: "out-of-scope", entity: "function", id: "zz", at: "a" }]);
  });
  it("a call that is not drawn has `at` null", async () => {
    const baseline = await baselineOf(BASE.replace('inferred true', ''));
    const v = await view(BASE, { baseline, overrides: { show: [] } });
    expect(v.changes).toEqual([{ kind: "reclassified", entity: "call", id: "a2->b1", from: false, to: true, at: null }]);
  });
  it("the same revision widens and narrows the scope", async () => {
    const narrow = `software [
      module [ function id "a1" name "first" path "src/a.ts" line 1 {} ] id "a" name "A" path "src/a" {}
      module [ function id "z1" name "z" path "src/z.ts" line 1 {} ] id "z" name "Z" {}
      calls from "a1" to "z1" {}
    ] ${SNAPSHOT} {}..`;
    const v = await view(BASE, { baseline: await baselineOf(narrow) });
    const kinds = v.changes!.map((c) => `${c.kind} ${c.entity} ${c.id}`);
    expect(kinds).toEqual([
      "in-scope function a2",
      "in-scope module a.n",
      "in-scope function n1",
      "in-scope module b",
      "in-scope function b1",
      "in-scope module c",
      "in-scope function c1",
      "out-of-scope module z",
      "out-of-scope function z1",
      "in-scope call a1->b1",
      "in-scope call a2->b1",
      "in-scope call n1->c1",
      "out-of-scope call a1->z1",
    ]);
    // Another revision of the same repo: added and removed.
    const other = await view(BASE, { baseline: { ...(await baselineOf(narrow)), snapshot: { repo: "acme/app", revision: "r0", time: "x" } } });
    expect(other.changes!.map((c) => c.kind)).toEqual([...Array(7).fill("added"), "removed", "removed", "added", "added", "added", "removed"]);
  });
});
