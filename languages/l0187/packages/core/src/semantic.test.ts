// SPDX-License-Identifier: MIT
//
// Stage S, the semantic board: every reviewed source error is reproduced at its stage, every
// program that passes builds a board of the contract's shape, and the resolution rules and
// defaults of the spec and design, one by one, on programs written here.
import { readFileSync } from "fs";
import { dirname, join } from "path";
import { fileURLToPath } from "url";
import { parser } from "@graffiticode/parser";
import { describe, expect, it } from "vitest";
import { lexicon } from "./lexicon.js";
import { semantic } from "./semantic.js";

const root = join(dirname(fileURLToPath(import.meta.url)), "../../..");
const tests = join(root, "crates/core/tests");
const read = (f: string) => JSON.parse(readFileSync(join(tests, f), "utf8"));
const expected: Record<string, { data?: any; errors?: any[] }> = read("expected.json");
const cases: { name: string; ast: unknown; expect?: string }[] = [...read("cases.json"), ...read("doc-cases.json")];

// Errors from the stages after S (resource limits, measurement): such a program passes stage S.
const LATER = new Set(["resource", "content-limit", "layout"]);

describe("every program through stage S", () => {
  for (const c of cases) {
    it(c.name, async () => {
      const { errors, board } = await semantic(c.ast);
      const e = expected[c.name];
      if (!e) {
        // a documented program: valid, or failing with its stated code
        if (c.expect === "valid") expect(errors).toEqual([]);
        else expect(errors.map((x) => x.code)).toEqual([c.expect]);
        return;
      }
      const own = (e.errors ?? []).filter((x) => !LATER.has(x.category));
      expect(errors).toEqual(own);
      if (own.length === 0) {
        expect(board).toBeDefined();
        // the board-level settings the positioned board reports
        if (e.data) {
          expect(board!.profile).toBe(e.data.profile);
          expect(board!.showPageTabs).toBe(e.data.showPageTabs);
          expect(board!.showPageMenu).toBe(e.data.showPageMenu);
          expect(board!.title).toBe(e.data.title);
          expect(board!.fileKey).toBe(e.data.fileKey);
          expect(board!.pages.map((p) => p.id)).toEqual(e.data.pages.map((p: any) => p.id));
        }
      } else {
        expect(board).toBeUndefined();
      }
    });
  }
});

async function stageS(src: string) {
  const log = console.log;
  console.log = () => {};
  let ast;
  try {
    ast = await parser.parse(187, src, structuredClone(lexicon));
  } finally {
    console.log = log;
  }
  return semantic(ast);
}

const codes = async (src: string) => (await stageS(src)).errors.map((e) => e.code);
const page = (items: string, settings = "") => `board [ page [ ${items} ] id "p1" name "P" ${settings} {} ] {}..`;

describe("defaults (spec Tags; design §3)", () => {
  it("marks, shapes and connectors", async () => {
    const { board } = await stageS(page('shape id "a" text "A" {} sticky id "b" text "B" {} connector id "c" from "a" to "b" {}'));
    const [shape, sticky] = board!.pages[0].region.children;
    expect(shape).toEqual({ type: "shape", id: "a", text: "A", kind: "SQUARE", strokeWidth: "THIN", opacity: 100, fontSize: "MEDIUM" });
    expect(sticky).toEqual({ type: "sticky", id: "b", text: "B", opacity: 100, fontSize: "MEDIUM" });
    expect(board!.pages[0].connectors).toEqual([
      { id: "c", from: "a", to: "b", strokeWidth: "THIN", fontSize: "SMALL", lineStyle: "SOLID", fromCap: "NONE", toCap: "ARROW_LINES", opacity: 100 },
    ]);
  });

  it("regions: AUTO, FLOW to the RIGHT, not inherited", async () => {
    const { board } = await stageS(page('group [ group [ ] id "g2" {} ] id "g1" layout FLOW {}', "layout ROW"));
    const p = board!.pages[0];
    expect(p.region.layout).toEqual({ mode: "ROW" });
    const g1 = p.region.children[0] as any;
    expect(g1.region.layout).toEqual({ mode: "FLOW", direction: "RIGHT" });
    expect(g1.region.children[0].region.layout).toEqual({ mode: "AUTO" });
  });

  it("the board: FIGJAM_V1, tabs with several pages, no menu, the file key from a link", async () => {
    const one = (await stageS(page(""))).board!;
    expect([one.profile, one.showPageTabs, one.showPageMenu]).toEqual(["FIGJAM_V1", false, false]);
    const two = (await stageS('board [ page [ ] id "a" name "A" {} page [ ] id "b" name "B" {} ] {}..')).board!;
    expect(two.showPageTabs).toBe(true);
    const saved = (await stageS('save-to-figjam "https://www.figma.com/board/Key123/Name"\n' + page(""))).board!;
    expect(saved.fileKey).toBe("Key123");
  });

  it("colours as compiled: trimmed, names in lowercase", async () => {
    const { board } = await stageS(page('sticky id "a" text "A" fill " Red " {} shape id "b" text "B" stroke "#ABC" {}'));
    const [a, b] = board!.pages[0].region.children as any[];
    expect(a.fill).toBe("red");
    expect(b.stroke).toBe("#ABC");
  });

  it("connectors are page-level, in written order, and not children", async () => {
    const { board } = await stageS(
      page('sticky id "a" text "A" {} connector id "c2" from "a" to "a" {} sticky id "b" text "B" {} connector id "c1" from "b" to "a" {}'),
    );
    expect(board!.pages[0].region.children.map((c) => c.id)).toEqual(["a", "b"]);
    expect(board!.pages[0].connectors.map((c) => c.id)).toEqual(["c2", "c1"]);
  });
});

describe("resolution (spec Identity, Layout; design §4–5)", () => {
  it("ids are unique across pages and kinds", async () => {
    expect(await codes('board [ page [ ] id "x" name "A" {} page [ sticky id "x" text "X" {} ] id "p2" name "B" {} ] {}..')).toEqual([
      "duplicate-id",
    ]);
    expect(await codes(page('group [ ] id "p1" {}'))).toEqual(["duplicate-id"]);
  });

  it("endpoints are marks on the connector's page; self-loops and parallels are fine", async () => {
    expect(await codes(page('sticky id "a" text "A" {} connector id "c" from "a" to "a" {} connector id "d" from "a" to "a" {}'))).toEqual([]);
    expect(await codes(page('group [ sticky id "a" text "A" {} ] id "g" {} connector id "c" from "g" to "a" {}'))).toEqual(["endpoint"]);
    expect(await codes(page('sticky id "a" text "A" {} connector id "c" from "a" to "c" {}'))).toEqual(["endpoint"]);
  });

  it("a section never holds a section, through any number of groups", async () => {
    expect(await codes(page('section [ group [ group [ section [ ] id "in" name "I" {} ] id "g2" {} ] id "g1" {} ] id "out" name "O" {}'))).toEqual([
      "section-in-section",
    ]);
    expect(await codes(page('group [ section [ ] id "s" name "S" {} ] id "g" {}'))).toEqual([]);
  });

  it("before: on a direct child of a FLOW region, naming its siblings", async () => {
    const flow = (items: string) => page(items, "layout FLOW");
    expect(await codes(flow('sticky id "a" text "A" before ["b"] {} sticky id "b" text "B" {}'))).toEqual([]);
    expect(await codes(page('sticky id "a" text "A" before ["b"] {} sticky id "b" text "B" {}', "layout GRID columns 2"))).toEqual([
      "before-placement",
    ]);
    expect(await codes(flow('sticky id "a" text "A" before ["zz"] {}'))).toEqual(["before-reference"]);
    // a group can be a flow stage
    expect(await codes(flow('group [ ] id "g" before ["b"] {} sticky id "b" text "B" {}'))).toEqual([]);
  });

  it("strict order may not cycle; transitive redundancy is fine", async () => {
    const flow = (items: string) => page(items, "layout FLOW");
    expect(await codes(flow('sticky id "a" text "A" before ["b" "c"] {} sticky id "b" text "B" before ["c"] {} sticky id "c" text "C" {}'))).toEqual(
      [],
    );
    const { errors } = await stageS(flow('sticky id "a" text "A" {} sticky id "b" text "B" before ["c"] {} sticky id "c" text "C" before ["b"] {}'));
    expect(errors.map((e) => e.message.match(/cycle: ([^.]*)\./)?.[1])).toEqual(["b -> c -> b"]);
  });

  it("several pages keep a navigation control", async () => {
    const two = (s: string) => `board [ page [ ] id "a" name "A" {} page [ ] id "b" name "B" {} ] ${s} {}..`;
    expect(await codes(two("show-page-tabs false show-page-menu true"))).toEqual([]);
    expect(await codes(two("show-page-tabs false"))).toEqual(["page-navigation"]);
    expect(await codes(`board [ page [ ] id "a" name "A" {} ] show-page-tabs false {}..`)).toEqual([]);
  });
});
