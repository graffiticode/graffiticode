// Exact spans (error handling proposal, step 2d follow-up): a node's `coord` is
// { from, to } in UTF-16 code units of the source (JavaScript string indices),
// `to` exclusive. A node with no position has no `coord`; the kernels report
// that as -1, and nothing here changes it.
//
// Before this fix a list element that was neither first nor last was placed
// after its start by the whitespace that followed it ([1 foo bar] put foo at 4,
// not 3), because it was eaten a step after it was scanned and the stream had
// moved on; and a token after a CRLF line break started at the \r. Each row
// pins the span of one marked token: an undefined name (its ERROR), a string
// (its STR, quotes included) or a function name (its node).
import { parser } from "./index.js";

const lexicon = { fn: { tk: 1, name: "FN", cls: "function", length: 1, arity: 1 } };

const spanOf = async (src, kind) => {
  const ast = await parser.parse(0, src, lexicon);
  const nodes = Object.values(ast).filter(n => n && n.coord);
  const is = {
    undefined: n => n.tag === "ERROR",
    string: n => n.tag === "STR" && n.elts[0] === "ab",
    function: n => n.tag === "FN",
  }[kind];
  const node = nodes.find(is);
  return node && node.coord;
};

// [where, source, kind, from, to]
const ROWS = [
  ["first", "[zork 1 2]..", "undefined", 1, 5],
  ["middle", "[1 zork 2]..", "undefined", 3, 7],
  ["last", "[1 2 zork]..", "undefined", 5, 9],
  ["middle, of two after it", "[1 zork 2 3]..", "undefined", 3, 7],
  ["middle, two spaces each side", "[1  zork  2]..", "undefined", 4, 8],
  ["middle, commas", "[1, zork, 2]..", "undefined", 4, 8],
  ["nested, middle", "[1 [2 zork 3] 4]..", "undefined", 6, 10],
  ["nested, last of the last", "[[1 2] [3 zork]]..", "undefined", 10, 14],
  ["after an astral string", "[\"é😀\" zork 2]..", "undefined", 7, 11],
  ["before an astral string", "[1 zork \"ü😀\"]..", "undefined", 3, 7],
  ["multiline, LF", "[\n  1\n  zork\n  2\n]..", "undefined", 8, 12],
  ["multiline, CRLF", "[\r\n  1\r\n  zork\r\n  2\r\n]..", "undefined", 10, 14],

  ["first", "[\"ab\" 1 2]..", "string", 1, 5],
  ["middle", "[1 \"ab\" 2]..", "string", 3, 7],
  ["last", "[1 2 \"ab\"]..", "string", 5, 9],
  ["nested, middle", "[1 [2 \"ab\" 3] 4]..", "string", 6, 10],
  ["after an astral string", "[\"é😀\" \"ab\" 2]..", "string", 7, 11],
  ["multiline, LF", "[\n  1\n  \"ab\"\n  2\n]..", "string", 8, 12],
  ["multiline, CRLF", "[\r\n  1\r\n  \"ab\"\r\n  2\r\n]..", "string", 10, 14],

  ["first", "[(fn 1) 1 2]..", "function", 2, 4],
  ["middle", "[1 (fn 1) 2]..", "function", 4, 6],
  ["last", "[1 2 (fn 1)]..", "function", 6, 8],
  ["nested, middle", "[1 [2 (fn 1) 3] 4]..", "function", 7, 9],
  ["after an astral string", "[\"é😀\" (fn 1) 2]..", "function", 8, 10],
  ["multiline, CRLF", "[\r\n  1\r\n  (fn 1)\r\n  2\r\n]..", "function", 11, 13],
];

describe("spans of list elements", () => {
  it.each(ROWS)("%s: %j, the %s at [%i, %i)", async (_where, src, kind, from, to) => {
    expect(await spanOf(src, kind)).toEqual({ from, to });
  });

  it("each pinned span covers the token itself", () => {
    for (const [, src, kind, from, to] of ROWS) {
      const text = { undefined: "zork", string: "\"ab\"", function: "fn" }[kind];
      expect(src.slice(from, to)).toBe(text);
    }
  });

  it("a node with no position has no coord", async () => {
    const ast = await parser.parse(0, "[1 2]..", lexicon);
    const list = Object.values(ast).find(n => n && n.tag === "LIST");
    expect(list).toEqual({ tag: "LIST", elts: expect.any(Array) });
  });
});
