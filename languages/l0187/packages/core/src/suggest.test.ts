// SPDX-License-Identifier: MIT
//
// The suggestion rule for unknown words and tags, rule by rule, with its ties and limits.
import { describe, expect, it } from "vitest";
import { CANDIDATES, osaDistance, suggestions, unknownReference } from "./suggest.js";

describe("optimal string alignment distance", () => {
  it("counts inserts, deletes, substitutions and adjacent transpositions as 1", () => {
    expect(osaDistance("colour", "color")).toBe(1);
    expect(osaDistance("stikcy", "sticky")).toBe(1);
    expect(osaDistance("DASHD", "DASHED")).toBe(1);
    expect(osaDistance("abc", "abc")).toBe(0);
    // OSA, not full Damerau: a transposed pair is not edited again
    expect(osaDistance("ca", "abc")).toBe(3);
  });
});

describe("candidates", () => {
  it("are properties, members, containers, save-to-figjam, then tags by set, each once", () => {
    expect(CANDIDATES.slice(0, 3)).toEqual(["id", "text", "name"]);
    const at = (w: string) => CANDIDATES.indexOf(w);
    expect(at("layout-profile")).toBeLessThan(at("sticky"));
    expect(at("connector")).toBeLessThan(at("board"));
    expect(at("group")).toBeLessThan(at("save-to-figjam"));
    expect(at("save-to-figjam")).toBeLessThan(at("AUTO"));
    expect(CANDIDATES.filter((c) => c === "NONE")).toHaveLength(1);
  });
});

describe("the rules, in order", () => {
  it("1. the same spelling up to case and - vs _", () => {
    expect(suggestions("row")).toEqual(["ROW"]);
    expect(suggestions("FONT_SIZE")).toEqual(["font-size"]);
    expect(suggestions("rounded-rectangle")).toEqual(["ROUNDED_RECTANGLE"]);
  });

  it("2. a tag the spelling begins as a whole part", () => {
    expect(suggestions("ARROW")).toEqual(["ARROW_LINES", "ARROW_EQUILATERAL"]);
    expect(suggestions("ENG")).toEqual(["ENG_DATABASE"]);
    // not part of a part
    expect(suggestions("ARR")).toEqual([]);
  });

  it("an earlier rule decides even when a later one would find more", () => {
    // `TEXT` is `text` by rule 1; it is never compared by distance
    expect(suggestions("TEXT")).toEqual(["text"]);
  });

  it("3. the nearest by distance, every candidate at the minimum, in vocabulary order", () => {
    expect(suggestions("colour")).toEqual(["color"]);
    expect(suggestions("stikcy")).toEqual(["sticky"]);
    expect(suggestions("DASHD")).toEqual(["DASHED"]);
    expect(suggestions("from-ca")).toEqual(["from-cap"]);
    // folded first: a lowercase misspelled tag, and a separator spelled the other way
    expect(suggestions("dashd")).toEqual(["DASHED"]);
    expect(suggestions("from_ca")).toEqual(["from-cap"]);
    // a tie at distance 1: THIN (substitute) and THICK (insert)
    expect(suggestions("THIK")).toEqual(["THIN", "THICK"]);
    // one nearest: DIAMON is 1 from DIAMOND and nothing else is as near
    expect(suggestions("DIAMON")).toEqual(["DIAMOND"]);
  });

  it("the limit is 1 up to 4 characters, otherwise 2", () => {
    expect(suggestions("lbl")).toEqual([]); // 2 from `label`, over the limit of 1
    expect(suggestions("labl")).toEqual(["label"]); // 1, within the limit
    expect(suggestions("lable")).toEqual(["label"]); // a transposition
    expect(suggestions("labbbl")).toEqual(["label"]); // 2 edits, 6 characters
    expect(suggestions("cap")).toEqual([]);
    expect(suggestions("bold")).toEqual([]);
  });

  it("more than three candidates means no suggestion", () => {
    const many = ["a1", "a2", "a3", "a4"];
    expect(suggestions("a0", many)).toEqual([]);
    expect(suggestions("a0", many.slice(0, 3))).toEqual(["a1", "a2", "a3"]);
  });
});

describe("the message", () => {
  it("names a tag or a word by its spelling, and lists the suggestions", () => {
    expect(unknownReference("ARROW")).toEqual({
      hint: " `ARROW` is not an L0187 tag. Did you mean `ARROW_LINES` or `ARROW_EQUILATERAL`?",
      code: "unknown-tag",
    });
    expect(unknownReference("row")).toEqual({
      hint: " `row` is not an L0187 word. Did you mean `ROW`?",
      code: "unknown-word",
    });
    expect(unknownReference("dashd")).toEqual({
      hint: " `dashd` is not an L0187 word. Did you mean `DASHED`?",
      code: "unknown-word",
    });
    expect(unknownReference("bold")).toEqual({ hint: " `bold` is not an L0187 word.", code: "unknown-word" });
  });
});
