// SPDX-License-Identifier: MIT
//
// L0187's vocabulary as data, written from spec/spec.md ("Words", "Properties", "Tags") and
// docs/l0187-language-design.md §3. This is the TypeScript mirror's own table: it is never
// generated from, or copied from, the Rust vocabulary. vocab.test.ts compares it with the spec's
// tables, and lexicon.test.ts compares the lexicon built from it with generated/lexicon.json.

/** What a property's value must be (spec "Properties", the Value column). */
export type ValueKind =
  | { kind: "id" } // a nonempty id string
  | { kind: "text" } // a string, including empty
  | { kind: "nonempty" } // a nonempty string
  | { kind: "tag"; set: TagSetName }
  | { kind: "positive-integer" }
  | { kind: "id-list" } // a nonempty list of id strings
  | { kind: "color" }
  | { kind: "percent" } // a number from 0 to 100
  | { kind: "boolean" };

export type TagSetName =
  | "layout"
  | "direction"
  | "shape-kind"
  | "font-size"
  | "stroke-width"
  | "line-style"
  | "cap"
  | "profile";

/** The closed tag sets, in the spec's order ("Tags"). */
export const TAG_SETS: Record<TagSetName, readonly string[]> = {
  layout: ["AUTO", "ROW", "COLUMN", "GRID", "FLOW"],
  direction: ["RIGHT", "LEFT", "DOWN", "UP"],
  "shape-kind": [
    "SQUARE",
    "ROUNDED_RECTANGLE",
    "ELLIPSE",
    "DIAMOND",
    "PARALLELOGRAM_RIGHT",
    "PREDEFINED_PROCESS",
    "DOCUMENT_SINGLE",
    "ENG_DATABASE",
  ],
  "font-size": ["SMALL", "MEDIUM", "LARGE", "EXTRA_LARGE", "HUGE"],
  "stroke-width": ["THIN", "THICK"],
  "line-style": ["SOLID", "DASHED"],
  cap: ["NONE", "ARROW_LINES", "ARROW_EQUILATERAL", "TRIANGLE_FILLED", "CIRCLE_FILLED", "DIAMOND_FILLED"],
  profile: ["FIGJAM_V1", "FIGJAM_V2"],
};

export interface Property {
  word: string;
  value: ValueKind;
}

const tag = (set: TagSetName): ValueKind => ({ kind: "tag", set });

/** Every property word, arity 2, in the spec's order. */
export const PROPERTIES: readonly Property[] = [
  { word: "id", value: { kind: "id" } },
  { word: "text", value: { kind: "text" } },
  { word: "name", value: { kind: "nonempty" } },
  { word: "title", value: { kind: "nonempty" } },
  { word: "kind", value: tag("shape-kind") },
  { word: "layout", value: tag("layout") },
  { word: "direction", value: tag("direction") },
  { word: "columns", value: { kind: "positive-integer" } },
  { word: "before", value: { kind: "id-list" } },
  { word: "from", value: { kind: "id" } },
  { word: "to", value: { kind: "id" } },
  { word: "label", value: { kind: "text" } },
  { word: "fill", value: { kind: "color" } },
  { word: "stroke", value: { kind: "color" } },
  { word: "color", value: { kind: "color" } },
  { word: "background", value: { kind: "color" } },
  { word: "opacity", value: { kind: "percent" } },
  { word: "font-size", value: tag("font-size") },
  { word: "stroke-width", value: tag("stroke-width") },
  { word: "line-style", value: tag("line-style") },
  { word: "from-cap", value: tag("cap") },
  { word: "to-cap", value: tag("cap") },
  { word: "show-page-tabs", value: { kind: "boolean" } },
  { word: "show-page-menu", value: { kind: "boolean" } },
  { word: "layout-profile", value: tag("profile") },
];

/** A typed member (arity 1): its allowed and required properties. */
export interface Member {
  word: string;
  properties: readonly string[];
  required: readonly string[];
}

export const MEMBERS: readonly Member[] = [
  { word: "sticky", properties: ["id", "text", "fill", "opacity", "font-size", "before"], required: ["id", "text"] },
  {
    word: "shape",
    properties: ["id", "text", "kind", "fill", "stroke", "stroke-width", "opacity", "font-size", "before"],
    required: ["id", "text"],
  },
  { word: "textbox", properties: ["id", "text", "color", "opacity", "font-size", "before"], required: ["id", "text"] },
  {
    word: "connector",
    properties: [
      "id",
      "from",
      "to",
      "label",
      "stroke",
      "stroke-width",
      "opacity",
      "font-size",
      "line-style",
      "from-cap",
      "to-cap",
    ],
    required: ["id", "from", "to"],
  },
];

/** A container (arity 2): its allowed children, settings, and required settings. */
export interface Container {
  word: string;
  children: readonly string[];
  settings: readonly string[];
  required: readonly string[];
}

export const CONTAINERS: readonly Container[] = [
  {
    word: "board",
    children: ["page"],
    settings: ["title", "show-page-tabs", "show-page-menu", "layout-profile"],
    required: [],
  },
  {
    word: "page",
    children: ["sticky", "shape", "textbox", "section", "group", "connector"],
    settings: ["id", "name", "background", "layout", "direction", "columns"],
    required: ["id", "name"],
  },
  {
    word: "section",
    children: ["sticky", "shape", "textbox", "group"],
    settings: ["id", "name", "fill", "opacity", "layout", "direction", "columns", "before"],
    required: ["id", "name"],
  },
  {
    word: "group",
    children: ["sticky", "shape", "textbox", "section", "group"],
    settings: ["id", "layout", "direction", "columns", "before"],
    required: ["id"],
  },
];

/** The top-level statement naming the FigJam file to draw into (arity 1). */
export const SAVE_TO_FIGJAM = "save-to-figjam";

/** The geometry words the authoring vocabulary excludes (spec "Geometry is compiled"). */
export const REMOVED_GEOMETRY: readonly string[] = [
  "x",
  "y",
  "width",
  "height",
  "from-side",
  "to-side",
  "line-type",
  "waypoints",
  "waypoint",
];

/** A word's AST node tag: uppercase, hyphens as underscores (`font-size` → `FONT_SIZE`). */
export const nodeTag = (word: string): string => word.toUpperCase().replace(/-/g, "_");

export const property = (word: string): Property | undefined => PROPERTIES.find((p) => p.word === word);
export const member = (word: string): Member | undefined => MEMBERS.find((m) => m.word === word);
export const container = (word: string): Container | undefined => CONTAINERS.find((c) => c.word === word);

/** The tag set a property word takes, if it takes a tag. */
export const tagSetOf = (word: string): readonly string[] | undefined => {
  const value = property(word)?.value;
  return value?.kind === "tag" ? TAG_SETS[value.set] : undefined;
};
