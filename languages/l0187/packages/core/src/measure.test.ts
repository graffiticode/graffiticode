// SPDX-License-Identifier: MIT
//
// Stages R and M: the calibration evidence's widths and growth rules
// (docs/evidence/l0187-calibration/README.md), the coverage policy per profile (spec "Profiles",
// design §9), the resource limits, and the reviewed stage R and M errors in tests/expected.json.
import { readFileSync } from "fs";
import { dirname, join } from "path";
import { fileURLToPath } from "url";
import { parser } from "@graffiticode/parser";
import { describe, expect, it } from "vitest";
import { lexicon } from "./lexicon.js";
import { type Measured, contentBox, measured } from "./measure.js";
import { advance, coverage, wrap } from "./text.js";

const root = join(dirname(fileURLToPath(import.meta.url)), "../../..");
const tests = join(root, "crates/core/tests");
const read = (f: string) => JSON.parse(readFileSync(join(tests, f), "utf8"));
const expected: Record<string, { data?: any; errors?: any[] }> = read("expected.json");
const cases: { name: string; ast: unknown }[] = read("cases.json");

async function parse(src: string) {
  const log = console.log;
  console.log = () => {};
  try {
    return await parser.parse(187, src, structuredClone(lexicon));
  } finally {
    console.log = log;
  }
}

/** Measures a program whose quoted strings `@@0`, `@@1`, … are replaced by `texts` in the AST
 * (so any character reaches the mirror, whatever the parser's escapes). */
async function measure(src: string, texts: string[] = []) {
  const ast: any = await parse(src);
  for (const node of Object.values<any>(ast)) {
    const s = node?.tag === "STR" ? node.elts[0] : undefined;
    if (typeof s === "string" && s.startsWith("@@")) node.elts[0] = texts[Number(s.slice(2))];
  }
  return measured(ast);
}

const board = (items: string, settings = "") => `board [ page [ ${items} ] id "p1" name "P" {} ] ${settings} {}..`;
async function mark(item: string, text: string, settings = ""): Promise<Measured> {
  const m = await measure(board(item, settings), [text]);
  expect(m.errors).toEqual([]);
  return Object.values(m.measurement!.marks)[0];
}
const textbox = (text: string, size = "MEDIUM", settings = "") =>
  mark(`textbox id "t" text "@@0" font-size ${size} {}`, text, settings);
const sticky = (text: string, size = "MEDIUM") => mark(`sticky id "s" text "@@0" font-size ${size} {}`, text);
const shape = (text: string, kind = "SQUARE", size = "MEDIUM") =>
  mark(`shape id "s" text "@@0" kind ${kind} font-size ${size} {}`, text);
const rejoin = (m: Measured) => m.lines.map((l) => l.text + ("text" in l.break ? l.break.text : "")).join("");

describe("FigJam's widths are Inter 3.19 Medium's advances, rounded up (calibration, Font)", () => {
  const probes: [number, string, number][] = [
    [16, "Hello world", 86],
    [40, "Workshop agenda", 347],
    [24, "Pairing helped us resolve the integration issues", 542],
    [16, "AVATAR Wavy", 107],
    [96, "Huge", 244],
    [24, "Launch 🚀 day", 169],
  ];
  const sizes: Record<number, string> = { 16: "SMALL", 24: "MEDIUM", 40: "LARGE", 96: "HUGE" };
  for (const [size, text, width] of probes) {
    it(`${size} “${text}” is ${width}`, async () => {
      expect(Math.ceil(advance(text, size))).toBe(width);
      // a textbox shows it unless it wraps at 20 em
      if (width <= 20 * size) expect((await textbox(text, sizes[size])).width).toBe(width);
    });
  }
  it("a section title is its name at 14px plus the title padding", async () => {
    expect(Math.ceil(advance("Sprint retrospective", 14))).toBe(133);
    const m = await measure(board(`section [ ] id "s" name "Went well" {}`));
    expect(m.measurement!.titles).toEqual({ s: 81 });
  });
  it("an emoji Inter does not draw is 1.25 em, once per grapheme cluster", () => {
    expect(advance("🚀", 96)).toBe(120);
    expect(advance("👨‍👩‍👧", 96)).toBe(120);
    expect(advance("👍🏽", 96)).toBe(120);
    expect(advance("🇵🇹🇵🇹", 96)).toBe(240);
  });
  it("a control character has no advance", () => {
    expect(advance("a\u0001b", 24)).toBe(advance("ab", 24));
  });
});

describe("FIGJAM_V2 measures Chinese and Japanese at 1 em (calibration, FIGJAM_V2)", () => {
  const probes: [string, number, number][] = [
    ["业务读写", 16, 64],
    ["一二三四五六七八九十", 24, 240],
    ["，。：？", 16, 64],
    ["、「」【】《》", 16, 112],
    ["ひらがなカタカナ", 16, 128],
    ["ＡＰＩ１２３", 16, 96],
    ["業務資料庫", 16, 80],
    ["镜像迁移头与对应业务库版本一致？", 16, 256],
    ["旧业务 API", 16, 78],
    ["前端请求 → 本机 API :7291", 16, 196],
  ];
  for (const [text, size, width] of probes) {
    it(`${size} “${text}” is ${width}`, async () => {
      expect(coverage(text, "FIGJAM_V2")).toBeUndefined();
      expect(Math.ceil(advance(text, size))).toBe(width);
    });
  }
  it("breaks between ideographs, never before closing punctuation", () => {
    const lines = wrap("业务数据各自存放，资源", 16, 130);
    expect(lines.map((l) => l.text)).toEqual(["业务数据各自存", "放，资源"]);
  });
  it("Korean and half-width katakana stay unsupported", () => {
    expect(coverage("한국어", "FIGJAM_V2")).toMatch(/has no glyph in FIGJAM_V2's font/);
    expect(coverage("ｱｲｳ", "FIGJAM_V2")).toMatch(/has no glyph in FIGJAM_V2's font/);
  });
});

describe("coverage per profile (spec Profiles)", () => {
  it("V1 rejects Chinese and Japanese, naming V2", () => {
    expect(coverage("a漢", "FIGJAM_V1")).toMatch(/^the character '漢' \(U\+6F22\) is Chinese or Japanese text, which FIGJAM_V1 does not measure; FIGJAM_V2 does/);
  });
  it("right-to-left text is reported first, under every profile", () => {
    expect(coverage("ℹ ש", "FIGJAM_V2")).toMatch(/^the character 'ש' \(U\+05E9\) is right-to-left text, which FIGJAM_V2 does not lay out/);
  });
  it("other missing glyphs are reported in order", () => {
    expect(coverage("aℹ한", "FIGJAM_V1")).toMatch(/^the character 'ℹ' \(U\+2139\) has no glyph in FIGJAM_V1's font/);
  });
  it("a character that does not print is quoted escaped", () => {
    expect(coverage("\u{0590}", "FIGJAM_V1")).toMatch(/^the character '\\u\{590\}' \(U\+0590\)/);
  });
  it("Latin, Greek, Cyrillic, symbols and emoji are measured", () => {
    expect(coverage("café Ελληνικά Русский © → ★ 🚀 ❤️ 1️⃣", "FIGJAM_V1")).toBeUndefined();
  });
});

describe("wrapping (design §6): greedy at UAX #14 opportunities, clusters inside a long word", () => {
  it("lines re-join to the exact text", async () => {
    for (const text of ["a b", "a  b \n c\r\nd\re", "  lead and trail  ", "", "\n", "x\u2028y", "co-design"]) {
      expect(rejoin(await textbox(text))).toBe(text);
    }
  });
  it("explicit newlines always end a line; trailing white space is the break's", async () => {
    const m = await textbox("a \nb\r\n");
    expect(m.lines.map((l) => [l.text, l.break])).toEqual([
      ["a", { kind: "hard", text: " \n" }],
      ["b", { kind: "hard", text: "\r\n" }],
      ["", { kind: "end", text: "" }],
    ]);
  });
  it("a soft wrap consumes the white space at the break; a hyphen keeps none", () => {
    const lines = wrap("Resistência da equipa — co-desenho, participação", 24, 382);
    expect(lines[0]).toMatchObject({ text: "Resistência da equipa — co-", break: { kind: "soft", text: "" } });
    expect(wrap("one two", 24, advance("one", 24))[0].break).toEqual({ kind: "soft", text: " " });
  });
  it("a word too long for the line breaks between grapheme clusters", () => {
    const lines = wrap("x".repeat(80), 16, 320);
    expect(lines.map((l) => [l.text.length, l.break.kind])).toEqual([
      [36, "cluster"],
      [36, "cluster"],
      [8, "end"],
    ]);
  });
  it("line widths are the shaped advances, not rounded", async () => {
    const m = await textbox("Line one\nLine two", "HUGE");
    expect(m.lines[0].width).toBe(advance("Line one", 96));
    expect(m.width).toBe(Math.ceil(m.lines[0].width));
  });
});

describe("sizing", () => {
  it("a sticky keeps its width and grows as max(240, 48 + size × (1.5 lines + 0.5))", async () => {
    const short = await sticky("Short");
    expect([short.width, short.height, short.content]).toEqual([240, 240, { x: 17, y: 24, w: 206, h: 192 }]);
    const long = await sticky("word ".repeat(60).trim());
    expect(long.width).toBe(416);
    expect(long.height).toBe(Math.max(240, 48 + 24 * (1.5 * long.lines.length + 0.5)));
    expect(long.content).toEqual({ x: 17, y: 24, w: 382, h: long.height - 48 });
  });
  it("a sticky goes wide rather than break a word the wide width holds", async () => {
    expect((await sticky("Telecomunicações")).width).toBe(416);
  });
  it("stickies in one region are all wide when one is", async () => {
    const m = await measure(
      board(`sticky id "a" text "@@0" {} sticky id "b" text "b" {} group [ sticky id "c" text "c" {} ] id "g" {}`),
      ["Telecomunicações"],
    );
    const w = Object.fromEntries(Object.entries(m.measurement!.marks).map(([k, v]) => [k, v.width]));
    expect(w).toEqual({ a: 416, b: 416, c: 240 });
  });
  it("a textbox is its text's width, at least 1 em, wrapping at 20 em", async () => {
    expect((await textbox("Workshop agenda", "LARGE")).width).toBe(347);
    expect((await textbox("", "HUGE")).width).toBe(96);
    const wrapped = await textbox("A textbox wide enough to wrap onto a second line in FigJam");
    expect([wrapped.width, wrapped.height]).toEqual([480, 58]);
    expect((await textbox("Line one\nLine two", "HUGE")).height).toBe(232);
  });
  it("a shape is sized on the 24 grid, from 176", async () => {
    const a = await shape("a");
    expect([a.width, a.height]).toEqual([176, 176]);
    const tall = await shape("a\nb\nc\nd\ne\nf\ng", "SQUARE", "SMALL");
    expect([tall.width, tall.height]).toEqual([176, 200]);
    const m = await shape("the quick brown fox jumps over the lazy dog", "ROUNDED_RECTANGLE");
    expect(m.width % 24).toBe(176 % 24);
    expect(m.height % 24).toBe(176 % 24);
    expect(m.lines.length * 36).toBeLessThanOrEqual(m.content.h);
  });
  it("content boxes per kind (calibration, Shapes)", () => {
    expect(contentBox("SQUARE", 176, 176)).toEqual({ x: (176 - 139.92000000000002) / 2, y: 16, w: 139.92000000000002, h: 144 });
    expect(contentBox("DIAMOND", 176, 176)).toEqual({ x: 46.2, y: 66, w: 83.6, h: 44 });
    expect(contentBox("PREDEFINED_PROCESS", 200, 176).w).toBe(115);
    expect(contentBox("ELLIPSE", 176, 176).w).toBeCloseTo(125.84, 9);
    expect(contentBox("PARALLELOGRAM_RIGHT", 320, 176).w).toBeCloseTo(164.8, 9);
    expect(contentBox("DOCUMENT_SINGLE", 200, 200)).toEqual({ x: 18.5, y: 26, w: 163, h: 148 });
    const db = contentBox("ENG_DATABASE", 176, 176);
    expect([db.x, db.w]).toEqual([18.5, 139]);
    expect(db.y).toBeCloseTo(38.896, 9);
    expect(db.h).toBeCloseTo(98.208, 9);
  });
  it("a shape that no grid size holds is a content limit", async () => {
    const m = await measure(board(`shape id "s" text "@@0" kind DIAMOND {}`), ["word ".repeat(300).trim()]);
    expect(m.errors).toEqual([
      {
        message:
          'shape "s": its text does not fit a DIAMOND up to 608×608 at MEDIUM (24px). L0187 does not shrink text or change the shape: shorten the text, choose a smaller font-size, or use a textbox.',
        from: 21,
        to: 23,
        code: "shape-overflow",
        category: "content-limit",
      },
    ]);
  });
  it("a label is its lines padded by an em and the stroke across, 13 and the stroke down", async () => {
    const src = board(`sticky id "a" text "A" {} sticky id "b" text "B" {} connector id "c" from "a" to "b" label "@@0" {}`);
    const m = await measure(src, ["verify caller"]);
    const l = m.measurement!.labels.c;
    expect([l.width, l.height, l.fontSize, l.lineHeight]).toEqual([110, 41, 16, 1.5]);
    expect(l.content).toEqual({ x: 10, y: 8.5, w: 90, h: 24 });
    expect((await measure(src, [""])).measurement!.labels).toEqual({});
  });
});

describe("a textbox heading a GRID wraps to the rows below (spec Layout, GRID)", () => {
  const long = "Medir antes e depois; definir métodos e fontes, sem preencher metas ou resultados antecipadamente e muito mais palavras aqui para ser longo.";
  const head = async (size: string, cells: string, columns = 2) => {
    const src = `board [ page [ textbox id "t" text "@@0" font-size ${size} {} ${cells} ] id "p1" name "P" layout GRID columns ${columns} {} ] {}..`;
    const m = await measure(src, [long]);
    expect(m.errors).toEqual([]);
    return m.measurement!.marks.t.width;
  };
  const s = (id: string, text = id) => `sticky id "${id}" text "${text}" {}`;
  it("the widest row: its cells and the gutter between them", async () => {
    expect(await head("LARGE", s("a") + s("b"))).toBe(240 + 48 + 240);
    expect(await head("EXTRA_LARGE", s("a") + s("b") + s("c"), 3)).toBe(3 * 240 + 2 * 48);
    expect(await head("LARGE", `shape id "a" text "A" {} textbox id "b" text "B" {} shape id "c" text "C" {}`, 3)).toBe(176 + 48 + 24 + 48 + 176);
    const wide = s("d", "D but much longer so that it has to become a wide sticky, growing taller than a square");
    expect(await head("EXTRA_LARGE", s("a") + s("b") + s("c") + wide)).toBe(416 + 48 + 416);
  });
  it("measured widths, not laid-out ones: a connector label that spreads the row is not counted", async () => {
    expect(await head("LARGE", s("a") + s("b") + `connector id "c" from "a" to "b" label "a long label between them" {}`)).toBe(528);
  });
  it("held between 10 em and 20 em", async () => {
    expect(await head("LARGE", s("a") + s("b") + s("c"), 3)).toBe(800);
    expect(await head("LARGE", s("a"))).toBe(400);
    expect(await head("HUGE", s("a") + s("b"))).toBe(960);
    expect(await head("SMALL", s("a"))).toBe(240);
  });
  it("a grid holding a section or a group keeps the usual 20 em", async () => {
    expect(await head("HUGE", s("a") + `section [ ${s("x")} ] id "sx" name "S" {}`)).toBe(1920);
    expect(await head("HUGE", s("a") + `group [ ${s("x")} ${s("y")} ] id "g" {}`)).toBe(1920);
  });
  it("only the textbox written first, and only in a GRID", async () => {
    const src = `board [ page [ textbox id "t" text "@@0" font-size LARGE {} ${s("a")} ${s("b")} ] id "p1" name "P" layout ROW {} ] {}..`;
    expect((await measure(src, [long])).measurement!.marks.t.width).toBe(800);
  });
});

describe("resource limits (stage R)", () => {
  it("2000 pages, marks, regions and connectors", async () => {
    const items = Array.from({ length: 2000 }, (_, i) => `sticky id "s${i}" text "" {}`).join(" ");
    const m = await measure(board(items));
    expect(m.errors).toEqual([
      {
        message:
          "The board has 2001 pages, marks, regions and connectors, and FIGJAM_V1 lays out at most 2000. Split it into several boards.",
        from: -1,
        to: -1,
        code: "resource-limit",
        category: "resource",
      },
    ]);
  });
  it("4000 characters a text, counted as Unicode scalar values", async () => {
    expect((await measure(board(`textbox id "t" text "@@0" {}`), ["x".repeat(3998) + "🚀"])).errors).toEqual([]);
    const m = await measure(board(`textbox id "t" text "@@0" {}`), ["x".repeat(3999) + "e\u0301"]);
    expect(m.errors.map((e) => e.message)).toEqual([
      'textbox "t": its text is 4001 characters, and FIGJAM_V1 lays out at most 4000 per text. Split it across several marks.',
    ]);
  });
});

describe("the reviewed stage R and M errors (tests/expected.json)", () => {
  const LATER = new Set(["resource", "content-limit"]);
  for (const c of cases) {
    const own = (expected[c.name]?.errors ?? []).filter((e) => LATER.has(e.category));
    if (own.length === 0) continue;
    it(c.name, async () => {
      expect((await measured(c.ast)).errors).toEqual(own);
    });
  }
});
