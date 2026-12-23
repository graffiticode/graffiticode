// SPDX-License-Identifier: MIT
//
// Stage S, evaluation: every test program and documented program evaluates as the reviewed
// expectations say (crates/core/tests/expected.json for the programs that stop in evaluation;
// no errors for every program that passes it), and the evaluation rules of the spec and design,
// one by one, on programs written here.
import { readFileSync } from "fs";
import { dirname, join } from "path";
import { fileURLToPath } from "url";
import { parser } from "@graffiticode/parser";
import { describe, expect, it } from "vitest";
import { evaluate } from "./evaluate.js";
import { lexicon } from "./lexicon.js";

const root = join(dirname(fileURLToPath(import.meta.url)), "../../..");
const tests = join(root, "crates/core/tests");
const read = (f: string) => JSON.parse(readFileSync(join(tests, f), "utf8"));
const expected: Record<string, { errors?: unknown[] }> = read("expected.json");
const cases: { name: string; ast: unknown; expect?: string }[] = [...read("cases.json"), ...read("doc-cases.json")];

// The codes of the stages after evaluation (resolution, resource limits, measurement): a program
// whose reviewed errors carry one of these passes evaluation. Every other reviewed error is
// evaluation's (or the parser's, with L0187's hints).
const LATER_STAGES = new Set([
  "before-placement",
  "before-reference",
  "cross-page-endpoint",
  "duplicate-id",
  "empty-board",
  "endpoint",
  "page-navigation",
  "section-in-section",
  "strict-cycle",
  "resource-limit",
  "unsupported-text",
]);
const stopsInEvaluation = (name: string): boolean => {
  const errors = (expected[name]?.errors ?? []) as { code?: string }[];
  return errors.length > 0 && !errors.some((e) => e.code !== undefined && LATER_STAGES.has(e.code));
};

describe("every program evaluates as reviewed", () => {
  it("finds the corpus", () => expect(cases.length).toBeGreaterThan(130));
  it("most invalid programs stop in evaluation", () =>
    expect(cases.filter((c) => stopsInEvaluation(c.name)).length).toBeGreaterThan(60));
  for (const c of cases) {
    it(c.name, async () => {
      const { errors } = await evaluate(c.ast);
      if (stopsInEvaluation(c.name)) {
        const want = expected[c.name].errors as object[];
        expect(errors).toEqual(want);
        // and the keys in the compiler's order (a bare parser error has no code or category)
        errors.forEach((e, i) => expect(Object.keys(e)).toEqual(Object.keys(want[i])));
      } else if (c.expect && c.expect !== "valid" && c.name === "spec.md#5") {
        // the spec's removed-geometry example (not in expected.json)
        expect(errors.map((e) => e.code)).toEqual([c.expect]);
      } else {
        // valid, or fails later, in resolution or measurement
        expect(errors).toEqual([]);
      }
    });
  }
});

async function errorsOf(src: string) {
  const log = console.log;
  console.log = () => {};
  let ast;
  try {
    ast = await parser.parse(187, src, structuredClone(lexicon));
  } finally {
    console.log = log;
  }
  return (await evaluate(ast)).errors;
}

const board = (items: string, settings = 'id "p1" name "Page"') => `board [ page [ ${items} ] ${settings} {} ] {}..`;
const codes = async (src: string) => (await errorsOf(src)).map((e) => e.code);
const messages = async (src: string) => (await errorsOf(src)).map((e) => e.message);

describe("values (spec Properties, Tags, Identity)", () => {
  it("accepts three- and six-digit hex colours and the named ones", async () => {
    for (const c of ['"#fff"', '"#FFCC00"', '"gray"', '"White"', '" white "']) {
      expect(await codes(board(`sticky id "a" text "A" fill ${c} {}`)), c).toEqual([]);
    }
    for (const c of ['"#ffff"', '"fff"', '"grey"', '"re d"']) {
      expect(await codes(board(`sticky id "a" text "A" fill ${c} {}`)), c).toEqual(["invalid-value"]);
    }
  });

  it("text may be empty; a name may not", async () => {
    expect(await codes(board('sticky id "a" text "" {}'))).toEqual([]);
    expect(await codes(board('sticky id "a" text "A" {}', 'id "p1" name " "'))).toEqual(["invalid-value"]);
  });

  it("opacity is a number from 0 to 100, inclusive", async () => {
    for (const o of ["0", "100", "37.5"]) expect(await codes(board(`sticky id "a" text "A" opacity ${o} {}`)), o).toEqual([]);
    for (const o of ["101", '"50"']) {
      expect(await codes(board(`sticky id "a" text "A" opacity ${o} {}`)), o).toEqual(["invalid-value"]);
    }
  });

  it("columns is a positive whole number", async () => {
    const grid = (n: string) => board('sticky id "a" text "A" {}', `id "p1" name "Page" layout GRID columns ${n}`);
    expect(await codes(grid("3"))).toEqual([]);
    expect(await messages(grid("0"))).toEqual(["columns: expected a whole number of columns, 1 or more, got 0."]);
  });

  it("ids are exact, nonblank strings, and * is reserved for references too", async () => {
    expect(await codes(board('sticky id "  " text "A" {}'))).toEqual(["invalid-value"]);
    expect(await messages(board('connector id "c" from "*" to "a" {}'))).toEqual([
      'from: "*" is reserved and cannot be an id or a reference.',
    ]);
  });

  it("before is a nonempty list of ids, each listed once", async () => {
    const flow = (b: string) => board(`sticky id "a" text "A" before ${b} {}`, 'id "p1" name "Page" layout FLOW');
    expect(await codes(flow('["b" "c"]'))).toEqual([]);
    expect(await codes(flow("[]"))).toEqual(["invalid-value"]);
    expect(await codes(flow('"b"'))).toEqual(["invalid-value"]);
    expect(await messages(flow('["b" "c" "b" "b"]'))).toEqual(['before: "b" is listed twice.']);
    expect(await messages(flow('["b" "*"]'))).toEqual(['before: item 2 is not an id: "*" is reserved and cannot be an id or a reference.']);
  });

  it("a list reports its first problem only, in list order", async () => {
    const flow = (b: string) => board(`sticky id "a" text "A" before ${b} {}`, 'id "p1" name "Page" layout FLOW');
    expect(await messages(flow('["c" "c" " d"]'))).toEqual(['before: "c" is listed twice.']);
    expect(await messages(flow('["c" " d" "c"]'))).toEqual(['before: item 2 is not an id: an id must not start or end with white space; write "d".']);
  });

  it("booleans are bare", async () => {
    const tabs = (v: string) => `board [ page [ ] id "p1" name "Page" {} ] show-page-tabs ${v} {}..`;
    expect(await codes(tabs("true"))).toEqual([]);
    expect(await codes(tabs('"true"'))).toEqual(["invalid-value"]);
  });

  it("a tag from another set is named by its set", async () => {
    expect(await messages(board('connector id "c" from "a" to "b" line-style DASHED to-cap SOLID {}'))).toEqual([
      "to-cap: expected one of NONE, ARROW_LINES, ARROW_EQUILATERAL, TRIANGLE_FILLED, CIRCLE_FILLED, DIAMOND_FILLED, got SOLID. SOLID is a line-style tag.",
    ]);
  });

  it("every layout-profile tag is accepted", async () => {
    for (const p of ["FIGJAM_V1", "FIGJAM_V2"]) {
      expect(await codes(`board [ page [ ] id "p1" name "Page" {} ] layout-profile ${p} {}..`)).toEqual([]);
    }
  });
});

describe("descriptions (design §2–3)", () => {
  it("each member takes exactly its allowed properties", async () => {
    expect(await codes(board('shape id "a" text "A" kind DIAMOND stroke "red" stroke-width THICK {}'))).toEqual([]);
    expect(await codes(board('sticky id "a" text "A" stroke "red" {}'))).toEqual(["unknown-property"]);
    expect(await codes(board('connector id "c" from "a" to "b" text "x" {}'))).toEqual(["unknown-property"]);
  });

  it("required properties: id and text on marks, from and to on connectors, id and name on pages and sections", async () => {
    expect(await codes(board('textbox id "t" {}'))).toEqual(["missing-property"]);
    expect(await codes(board('connector id "c" from "a" {}'))).toEqual(["missing-property"]);
    expect(await codes(board('section [ ] id "s" {}'))).toEqual(["missing-property"]);
    expect(await codes(board('group [ ] name "G" {}'))).toEqual(["unknown-property", "missing-property"]);
  });

  it("errors come inner first: the rest of a chain before the property in front of it", async () => {
    expect((await errorsOf(board('shape id "a" text "A" kind ROW stroke "nope" {}'))).map((e) => e.message.split(":")[0])).toEqual([
      "stroke",
      "kind",
    ]);
  });

  it("a repeated property is reported only when the rest of the description is clean", async () => {
    expect(await codes(board('sticky id "a" text 1 text "B" {}'))).toEqual(["invalid-value", "repeated-property"]);
    expect(await codes(board('sticky id "a" text "A" text 1 {}'))).toEqual(["invalid-value"]);
  });

  it("a member with a bad property is not checked further", async () => {
    expect(await codes(board('textbox opacity 101 {}'))).toEqual(["invalid-value"]);
    expect(await codes(board('textbox opacity 50 {}'))).toEqual(["missing-property", "missing-property"]);
  });

  it("a container with a bad setting is not checked further", async () => {
    expect(await codes(board("", 'id "p1" name "P" background "nope" columns 2'))).toEqual(["invalid-value"]);
  });

  it("a container is checked once what it holds is right", async () => {
    expect(await codes(board('sticky id "a" {}', 'id "p1" columns 2'))).toEqual(["missing-property"]);
    expect(await codes(board('sticky id "a" text "A" {}', 'id "p1" columns 2'))).toEqual([
      "missing-property",
      "misplaced-setting",
    ]);
  });

  it("a property is given once, whichever way it arrives", async () => {
    expect(await codes(board('sticky id "a" text "A" {text: "B"}'))).toEqual(["repeated-property"]);
  });

  it("evaluated descriptions are checked as literal ones", async () => {
    expect(await codes('set-var "d" text "A" {}\n' + board('sticky id "a" get-var "d"'))).toEqual([]);
    expect(await codes(board('sticky {id: "a", text: "A", opacity: 500}'))).toEqual(["invalid-value"]);
    expect(await codes(board('sticky {id: "a", text: "A", "from-side": "TOP"}'))).toEqual(["unknown-property"]);
    expect(await codes(board('sticky {id: "a", text: "A", "font-size": LARGE}'))).toEqual([]);
  });

  it("a value from an expression is checked when it is used", async () => {
    expect(await codes(board('sticky id (concat "a" "b") text "A" {}'))).toEqual([]);
  });
});

describe("containers (spec Words, Layout)", () => {
  it("what each container holds", async () => {
    expect(await codes(board('group [ section [ sticky id "a" text "A" {} ] id "s" name "S" {} ] id "g" {}'))).toEqual([]);
    expect(await codes(board('group [ connector id "c" from "a" to "a" {} ] id "g" {}'))).toEqual(["not-a-member"]);
    expect(await codes('board [ sticky id "a" text "A" {} ] {}..')).toEqual(["not-a-member"]);
    expect(await codes(board('page [ ] id "p2" name "Two" {}'))).toEqual(["not-a-member"]);
  });

  it("columns only with GRID, which needs it; direction only with FLOW", async () => {
    const page = (s: string) => board("", `id "p1" name "Page" ${s}`);
    expect(await codes(page("layout GRID columns 2"))).toEqual([]);
    expect(await codes(page("layout FLOW direction UP"))).toEqual([]);
    expect(await codes(page("layout FLOW"))).toEqual([]);
    expect(await codes(page("columns 2"))).toEqual(["misplaced-setting"]);
    expect(await codes(page("layout GRID direction DOWN columns 2"))).toEqual(["misplaced-setting"]);
    expect(await codes(board('section [ ] id "s" name "S" layout GRID {}'))).toEqual(["missing-property"]);
  });

  it("board settings are board settings", async () => {
    expect(await codes('board [ page [ ] id "p1" name "Page" {} ] title "T" show-page-menu true {}..')).toEqual([]);
    expect(await codes('board [ page [ ] id "p1" name "Page" {} ] name "T" {}..')).toEqual(["unknown-property"]);
  });

  it("empty pages and regions evaluate (an empty board fails later, in resolution)", async () => {
    expect(await codes(board('group [ ] id "g" {}'))).toEqual([]);
    expect(await codes("board [ ] {}..")).toEqual([]);
  });
});

describe("the program (spec Program, Saving to FigJam)", () => {
  it("one board, after at most one save-to-figjam", async () => {
    expect(await codes('save-to-figjam "https://www.figma.com/board/ABC123xyz/Planning"\n' + board(""))).toEqual([]);
    expect(await codes('board [ ] {} sticky id "a" text "A" {}..')).toEqual(["early-close"]);
    expect(await codes('board [ ] title "T" {} {}..')).toEqual(["early-close"]);
  });

  it("save-to-figjam after the board is one placement error, at the statement", async () => {
    expect(await codes('board [ ] {} save-to-figjam "ABC123xyz" {}..')).toEqual(["save-to-figjam-placement"]);
    expect(await codes('board [ ] {} save-to-figjam "nope"..')).toEqual(["save-to-figjam-placement"]);
  });

  it("other top-level values are ignored; a program still needs its one board", async () => {
    expect(await codes('"note" 7\n' + board(""))).toEqual([]);
    expect(await codes('7..')).toEqual(["program-shape"]);
  });

  it("bindings are statements, not part of the board", async () => {
    expect(await codes('set-var "x" "y"\n' + board(""))).toEqual([]);
  });
});

describe("parser errors get L0187's hints (design §6, §11)", () => {
  it("every removed geometry word", async () => {
    for (const w of ["x", "y", "width", "height", "from-side", "to-side", "line-type", "waypoints", "waypoint"]) {
      expect(await codes(board(`sticky id "a" text "A" ${w} 1 {}`)), w).toEqual(["removed-geometry"]);
    }
  });

  it("a missing terminator after a property; other parser errors are the parser's", async () => {
    expect(await errorsOf('board [ page [ ] id "p1" name "P" layout ROW ] {}..')).toMatchObject([
      { code: "unterminated-description", message: expect.stringContaining("`layout` takes a value") },
    ]);
    const [other] = await errorsOf(board('sticky id "a" text "A" ] {}'));
    expect(Object.keys(other)).toEqual(["message", "from", "to"]);
  });

  it("an unknown word or tag gets a code, and a suggestion when one is close", async () => {
    expect(await errorsOf(board('sticky id "a" text "A" colour "red" {}'))).toMatchObject([
      { code: "unknown-word", category: "source", message: expect.stringContaining("Did you mean `color`?") },
    ]);
    expect(await errorsOf(board('shape id "a" text "A" stroke-width THIK {}'))).toMatchObject([
      { code: "unknown-tag", message: expect.stringContaining("Did you mean `THIN` or `THICK`?") },
    ]);
  });
});
