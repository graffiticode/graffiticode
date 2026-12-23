// SPDX-License-Identifier: MIT
//
// Stage S, evaluation (docs/l0187-typescript-mirror-plan.md, phase 2): a parsed program to its
// evaluated board, or the source errors that stop it before resolution. Written from
// docs/l0187-language-design.md §2–4 and §11, spec/spec.md, and the reviewed messages in
// crates/core/tests/expected.json.
//
// It runs on the L0000 kernel: the Checker turns the parser's ERROR node into a diagnostic (with
// L0187's hints added), and the Transformer evaluates the base language (records, lists,
// `set-var`, `get-var`, …) while L0187's handlers below check every word:
//
// - a property checks its value, then extends the description (chain) that follows it; a
//   property given twice is an error at the earlier one;
// - a member checks its description: every key one of its properties, every value not already
//   checked by a property valid, every required property present;
// - a container checks its items (what it may hold) and its settings the same way, with the
//   layout rules (`columns` only with GRID, which needs it; `direction` only with FLOW);
// - PROG: exactly one board and at most one `save-to-figjam`, before it; other top-level values
//   are ignored.
//   Upstream data is never read.
//
// Values that did not come from a property (records, bindings, evaluated values) are checked
// where they are used, so a forbidden field cannot slip in through a record. Ids, endpoints,
// `before` legality and section depth belong to resolution (phase 3), not here.
import { Checker, Transformer } from "@graffiticode/l0000";
import { unknownReference } from "./suggest.js";
import { fileKey, isTag, show, valueProblems } from "./values.js";
import {
  CONTAINERS,
  MEMBERS,
  PROPERTIES,
  REMOVED_GEOMETRY,
  SAVE_TO_FIGJAM,
  container,
  member,
  nodeTag,
  property,
} from "./vocab.js";

export interface Diagnostic {
  message: string;
  from: number;
  to: number;
  code?: string;
  category?: string;
}

interface Coord {
  from: number;
  to: number;
}

const NOWHERE: Coord = { from: -1, to: -1 };

const source = (message: string, at: Coord, code: string): Diagnostic => ({
  message,
  from: at.from,
  to: at.to,
  code,
  category: "source",
});

/** Words L0186 had that L0187 dropped, other than the geometry words (design §1: no stamps). */
export const REMOVED_WORDS: readonly string[] = ["stamp"];

/** The field a property word emits (`font-size` → `fontSize`). */
export const fieldName = (word: string): string => word.replace(/-([a-z])/g, (_, c) => c.toUpperCase());

/** What an author is told about a geometry word (design §6, §11: never a coordinate). */
export const placementHint = (word: string): string =>
  `L0187 computes placement, so \`${word}\` is not a word: arrange content with \`layout\` (ROW, COLUMN, ` +
  `GRID with \`columns\`, or FLOW with \`direction\` and \`before\`) on the page, section or group that ` +
  `holds it, e.g. \`group [ … ] id "cards" layout GRID columns 3 {}\`.`;

// ------------------------------------------------------------------ evaluated values

interface Field {
  value: unknown;
  /** Checked by its property word when it was evaluated (otherwise checked where it is used). */
  checked: boolean;
}

/** A description built by property words: `text "A" fill "red" {}`. */
export class Chain {
  constructor(
    readonly head: string,
    readonly fields: Map<string, Field>,
  ) {}
  describe(): string {
    return `a \`${this.head}\` description`;
  }
}

/** A typed member: `sticky id "a" text "A" {}`. */
export class MemberValue {
  constructor(
    readonly word: string,
    readonly coord: Coord,
    readonly fields: Map<string, unknown>,
  ) {}
  describe(): string {
    return `a ${this.word}`;
  }
}

/** A container: `page [ … ] id "p1" name "Page" {}`. */
export class RegionValue {
  constructor(
    readonly word: string,
    readonly coord: Coord,
    readonly items: unknown[],
    readonly settings: Map<string, unknown>,
  ) {}
  describe(): string {
    return `a ${this.word}`;
  }
}

/** `save-to-figjam "<file key or link>"`. */
export class SaveValue {
  constructor(
    readonly coord: Coord,
    readonly key: string | undefined,
  ) {}
  describe(): string {
    return SAVE_TO_FIGJAM;
  }
}

const isKernelRecord = (v: unknown): boolean => (v as any)?._type === "record" && (v as any)._entries instanceof Map;

const isPlainRecord = (v: unknown): boolean =>
  v !== null &&
  typeof v === "object" &&
  !Array.isArray(v) &&
  Object.getPrototypeOf(v) === Object.prototype &&
  !isTag(v) &&
  !isKernelRecord(v);

/** A record's entries, keyed as written (the kernel prefixes keys with their kind). */
function recordEntries(v: unknown): [string, unknown][] | undefined {
  if (isKernelRecord(v)) {
    return [...(v as any)._entries].map(([k, val]: [string, unknown]) => [k.replace(/^(tag|str|num):/, ""), val]);
  }
  if (isPlainRecord(v)) return Object.entries(v as object);
  return undefined;
}

/** A description's fields, from a chain or a record; undefined when `v` is neither. */
function descriptionFields(v: unknown): Map<string, Field> | undefined {
  if (v instanceof Chain) return v.fields;
  const entries = recordEntries(v);
  return entries && new Map(entries.map(([k, value]) => [k, { value, checked: false }]));
}

// ------------------------------------------------------------------ messages

const OWNERS: [string, readonly string[]][] = [
  ...MEMBERS.map((m): [string, readonly string[]] => [m.word, m.properties]),
  ...CONTAINERS.map((c): [string, readonly string[]] => [c.word, c.settings]),
];

/** What to add when `key` is not a property of `word`. */
function unknownKeyHint(key: string, here: readonly string[]): string {
  if (REMOVED_GEOMETRY.includes(key)) return ` ${placementHint(key)}`;
  const spelled = PROPERTIES.find((p) => p.word !== key && fieldName(p.word) === key);
  if (spelled) return ` Write it as \`${spelled.word}\`.`;
  if (property(key) && !here.includes(key)) {
    const owners = OWNERS.filter(([, props]) => props.includes(key)).map(([w]) => w);
    return ` \`${key}\` belongs to: ${owners.join(", ")}.`;
  }
  return "";
}

/** An example of each word written correctly, for "needs `…`" (design §11). */
const EXAMPLES: Record<string, string> = {
  sticky: 'sticky id "idea" text "Idea" {}',
  shape: 'shape id "valid" text "Valid?" kind DIAMOND {}',
  textbox: 'textbox id "heading" text "Agenda" {}',
  connector: 'connector id "a-b" from "a" to "b" {}',
  page: 'page [ sticky id "idea" text "Idea" {} ] id "p1" name "Ideas" {}',
  section: 'section [ sticky id "shipped" text "Shipped" {} ] id "went-well" name "Went well" {}',
  group: 'group [ sticky id "a" text "A" {} ] id "cards" layout ROW {}',
};

/** How a member or container is named in its errors: `sticky "a"`, or `sticky` without an id. */
function labelOf(word: string, fields: Map<string, unknown>): string {
  const id = fields.get("id");
  return typeof id === "string" && id.trim() === id && id !== "" && id !== "*"
    ? `${word} ${JSON.stringify(id)}`
    : word;
}

/** What an item of a container is, for "item 2 is …". */
function itemKind(item: unknown): string {
  if (item instanceof MemberValue || item instanceof RegionValue) return `\`${item.word}\``;
  if (item instanceof Chain) return `\`${item.head}\``;
  const entries = recordEntries(item);
  if (entries) return `a description (${entries.map(([k]) => k).join(", ")}) with no member word in front of it`;
  return show(item);
}

// ------------------------------------------------------------------ checks

/** A description's keys and values against the properties allowed here (members and settings). */
function checkFields(
  label: string,
  word: string,
  allowed: readonly string[],
  fields: Map<string, Field>,
  at: Coord,
  setting: boolean,
): Diagnostic[] {
  const errors: Diagnostic[] = [];
  for (const [key, field] of fields) {
    if (!allowed.includes(key)) {
      const legal = setting
        ? `is not a setting of ${word}. The legal settings of a ${word} are: ${allowed.join(", ")}.`
        : `is not a property of ${word}. It takes: ${allowed.join(", ")}.`;
      errors.push(source(`${label}: \`${key}\` ${legal}${unknownKeyHint(key, allowed)}`, at, "unknown-property"));
    } else if (!field.checked) {
      for (const problem of valueProblems(key, field.value)) errors.push(source(problem, at, "invalid-value"));
    }
  }
  return errors;
}

function checkRequired(label: string, word: string, required: readonly string[], fields: Map<string, Field>, at: Coord) {
  return required
    .filter((key) => !fields.has(key))
    .map((key) => source(`${label}: needs \`${key}\`, e.g. ${EXAMPLES[word]}.`, at, "missing-property"));
}

/** `columns` only with GRID, which needs it; `direction` only with FLOW (spec "Layout"). */
function checkLayout(label: string, word: string, fields: Map<string, Field>, at: Coord, settings: readonly string[]) {
  const layout = fields.get("layout");
  if (layout && valueProblems("layout", layout.value).length > 0) return [];
  const mode = layout ? (layout.value as { tag: string }).tag : "AUTO";
  const errors: Diagnostic[] = [];
  const grid = `\`${word} [ … ] id "cards" layout GRID columns 3 {}\``;
  if (mode === "GRID" && !fields.has("columns")) {
    errors.push(source(`${label}: \`layout GRID\` needs \`columns\`, e.g. ${grid}.`, at, "missing-property"));
  }
  if (mode !== "GRID" && fields.has("columns")) {
    errors.push(
      source(
        `${label}: \`columns\` is legal only with \`layout GRID\`, e.g. ${grid}. The legal settings of a ${word} are: ${settings.join(", ")}.`,
        at,
        "misplaced-setting",
      ),
    );
  }
  if (mode !== "FLOW" && fields.has("direction")) {
    errors.push(
      source(
        `${label}: \`direction\` is legal only with \`layout FLOW\`, e.g. \`${word} [ … ] id "steps" layout FLOW direction DOWN {}\`.`,
        at,
        "misplaced-setting",
      ),
    );
  }
  return errors;
}

/** What a container may hold (spec "Words", the container table). */
function checkItems(label: string, word: string, children: readonly string[], items: unknown[], at: Coord) {
  const errors: Diagnostic[] = [];
  items.forEach((item, i) => {
    const prefix = `${label}: item ${i + 1} is`;
    if (item instanceof SaveValue) {
      errors.push(
        source(
          `${prefix} save-to-figjam, which is not a member of ${word}. Write \`save-to-figjam "<file key or link>"\` on its own line before the board.`,
          at,
          "save-to-figjam",
        ),
      );
      return;
    }
    if ((item instanceof MemberValue || item instanceof RegionValue) && children.includes(item.word)) return;
    let hint = "";
    if (item instanceof MemberValue && item.word === "connector") hint = " Connectors are written directly in the page.";
    if (item instanceof RegionValue && item.word === "section" && word === "section") {
      hint = " A section cannot hold another section.";
    }
    const previous = items[i - 1];
    if (item instanceof Chain && (previous instanceof MemberValue || previous instanceof RegionValue)) {
      hint =
        ` If \`${item.head}\` belongs to the description before it, a \`{}\` ended that description early: ` +
        "a description ends in exactly one `{}`, after its last word.";
    }
    errors.push(
      source(
        `${prefix} ${itemKind(item)}, which is not a member of ${word}. It holds: ${children.join(", ")}.${hint}`,
        at,
        "not-a-member",
      ),
    );
  });
  return errors;
}

const plainFields = (fields: Map<string, Field>): Map<string, unknown> =>
  new Map([...fields].map(([k, f]) => [k, f.value]));

// ------------------------------------------------------------------ the kernel stages

type Resume = (err: any[], val?: any) => void;

/** The parser reports through an ERROR node; L0187 adds its hints (design §6, §11). */
export function explainParseError(message: string, at: Coord): Diagnostic {
  const undefinedRef = message.match(/^Undefined reference '(.+)'\.$/);
  if (undefinedRef) {
    const word = undefinedRef[1];
    if (REMOVED_GEOMETRY.includes(word)) return source(`${message} ${placementHint(word)}`, at, "removed-geometry");
    if (REMOVED_WORDS.includes(word)) return source(`${message} \`${word}\` is not part of L0187.`, at, "removed-word");
    const { hint, code } = unknownReference(word);
    return source(`${message}${hint}`, at, code);
  }
  const tooFew = message.match(/^Too few arguments for ([A-Z0-9_]+)\. Expected \d+\.$/);
  const word = tooFew && PROPERTIES.map((p) => p.word).find((w) => nodeTag(w) === tooFew[1]);
  if (word) {
    return source(
      `${message} \`${word}\` takes a value and then the rest of its description: every description ends in \`{}\` after its last word, e.g. \`sticky id "a" text "A" {}\`.`,
      at,
      "unterminated-description",
    );
  }
  // Any other parser error is the parser's, as it reported it.
  return { message, from: at.from, to: at.to };
}

/** The node tags that make a description: every L0187 container, member and property word. */
const DESCRIPTION_TAGS = new Set([...CONTAINERS, ...MEMBERS, ...PROPERTIES].map((w) => nodeTag(w.word)));

const EARLY_CLOSE =
  "the words after the early `{}` started a new one. Every description ends in exactly one `{}`, after its last word: " +
  'write `sticky id "a" text "A" fill "yellow" {}`, not `sticky id "a" text "A" {} fill "yellow" {}`.';

class L0187Checker extends Checker {
  /** A program is one description, the board: a second top-level description (a word's, or a
   * record) means a `{}` ended one early. Reported before anything is evaluated. */
  PROG(node: any, options: any, resume: Resume) {
    const exprs = this.nodePool[node.elts[0]];
    const statements = (exprs?.tag === "EXPRS" ? exprs.elts : []).map((nid: any) => this.nodePool[nid]);
    // save-to-figjam written after the board (spec "Saving to FigJam"): one error, at the statement.
    const boardAt = statements.findIndex((n: any) => n?.tag === "BOARD");
    const lateSave = boardAt < 0 ? undefined : statements.slice(boardAt + 1).find((n: any) => n?.tag === "SAVE_TO_FIGJAM");
    if (lateSave) {
      const message =
        "save-to-figjam is written after the board. It is a statement of its own before the board, and takes only " +
        'the file key: write `save-to-figjam "https://www.figma.com/board/ABC123/Name"` on the line above `board [ … ] {}..`.';
      resume([source(message, coordOf(lateSave), "save-to-figjam-placement")], node);
      return;
    }
    const descriptions = statements.filter((n: any) => n && (n.tag === "RECORD" || DESCRIPTION_TAGS.has(n.tag)));
    if (descriptions.length > 1) {
      const message =
        `A \`{}\` ended a description early: the program has ${descriptions.length} top-level descriptions ` +
        `where one \`board [ … ] {}\` was expected, and ${EARLY_CLOSE}`;
      resume([source(message, coordOf(descriptions[1]), "early-close")], node);
      return;
    }
    super.PROG(node, options, resume);
  }
  ERROR(node: any, options: any, resume: Resume) {
    const [m, from, to] = node.elts.map((nid: any) => this.nodePool[nid]?.elts?.[0]);
    const message = typeof m === "string" ? m : JSON.stringify(m);
    resume([explainParseError(message, { from: Number(from ?? -1), to: Number(to ?? -1) })], node);
  }
}

const coordOf = (node: any): Coord => node.coord ?? NOWHERE;

class L0187Transformer extends Transformer {
  /** A property word: check its value, then extend the description after it. */
  property(word: string, node: any, options: any, resume: Resume) {
    this.visit(node.elts[0], options, (e0: any[], value: unknown) => {
      this.visit(node.elts[1], options, (e1: any[], rest: unknown) => {
        const at = coordOf(node);
        // Inner first: the rest of the description's errors, then this property's own.
        const errors = [...e0, ...e1, ...valueProblems(word, value).map((p) => source(p, at, "invalid-value"))];
        const fields = descriptionFields(rest);
        if (!fields) {
          errors.push(
            source(`${word}: after its value comes the rest of the description, ending in \`{}\`; got ${show(rest)}.`, at, "not-a-description"),
          );
          resume(errors, new Chain(word, new Map([[word, { value, checked: true }]])));
          return;
        }
        // Its value is always checked; that it is given twice, only once the rest of the
        // description is clean (as for members and containers).
        if (fields.has(word) && e1.length === 0) {
          errors.push(source(`${word}: is given twice. Each property appears once in a description.`, at, "repeated-property"));
        }
        resume(errors, new Chain(word, new Map([[word, { value, checked: true }], ...fields])));
      });
    });
  }

  /** A typed member: its description against its properties. */
  memberWord(word: string, node: any, options: any, resume: Resume) {
    const spec = member(word)!;
    this.visit(node.elts[0], options, (e0: any[], description: unknown) => {
      const at = coordOf(node);
      const fields = descriptionFields(description);
      if (!fields) {
        const errors = [
          ...e0,
          source(`${word}: expected a description ending in \`{}\`, e.g. ${EXAMPLES[word]}, got ${show(description)}.`, at, "not-a-description"),
        ];
        resume(errors, new MemberValue(word, at, new Map()));
        return;
      }
      const label = labelOf(word, plainFields(fields));
      // A description already in error is reported as it is: the member's own checks run once
      // its properties are right.
      if (e0.length > 0) {
        resume(e0, new MemberValue(word, at, plainFields(fields)));
        return;
      }
      const errors = [
        ...checkFields(label, word, spec.properties, fields, at, false),
        ...checkRequired(label, word, spec.required, fields, at),
      ];
      resume(errors, new MemberValue(word, at, plainFields(fields)));
    });
  }

  /** A container: its items, then its settings. */
  containerWord(word: string, node: any, options: any, resume: Resume) {
    const spec = container(word)!;
    this.visit(node.elts[0], options, (e0: any[], items: unknown) => {
      this.visit(node.elts[1], options, (e1: any[], settings: unknown) => {
        const at = coordOf(node);
        const errors = [...e0, ...e1];
        const fields = descriptionFields(settings) ?? new Map<string, Field>();
        const label = labelOf(word, plainFields(fields));
        const list = Array.isArray(items) ? items : [];
        if (!Array.isArray(items)) {
          errors.push(source(`${label}: expected a list of its members in [ ], got ${show(items)}.`, at, "not-a-member"));
        }
        errors.push(...checkItems(label, word, spec.children, list, at));
        // A container whose items or settings are in error is not checked further: what it holds
        // is always checked, its own settings rules once everything beneath it is right.
        if (errors.length > 0) {
          resume(errors, new RegionValue(word, at, list, plainFields(fields)));
          return;
        }
        if (!descriptionFields(settings)) {
          errors.push(
            source(`${label}: expected its settings ending in \`{}\` after the \`]\`, got ${show(settings)}.`, at, "not-a-description"),
          );
        }
        errors.push(...checkFields(label, word, spec.settings, fields, at, true));
        errors.push(...checkRequired(label, word, spec.required, fields, at));
        if (spec.settings.includes("layout")) errors.push(...checkLayout(label, word, fields, at, spec.settings));
        resume(errors, new RegionValue(word, at, list, plainFields(fields)));
      });
    });
  }

  SAVE_TO_FIGJAM(node: any, options: any, resume: Resume) {
    this.visit(node.elts[0], options, (e0: any[], value: unknown) => {
      const at = coordOf(node);
      const key = fileKey(value);
      const errors = [...e0];
      if (key === undefined) {
        errors.push(
          source(
            `save-to-figjam: expected a FigJam link like "https://www.figma.com/board/ABC123/Name" or a bare file key like "ABC123", got ${show(value)}.`,
            at,
            "save-to-figjam",
          ),
        );
      }
      resume(errors, new SaveValue(at, key));
    });
  }

  /** The program: one board, at most one save-to-figjam before it; bindings are statements. */
  PROG(node: any, options: any, resume: Resume) {
    const exprs = this.nodePool[node.elts[0]];
    this.visit(node.elts[0], options, (e0: any[], values: unknown[]) => {
      const errors = [...e0];
      const statements = (exprs?.elts ?? []).map((nid: any, i: number) => ({
        tag: this.nodePool[nid]?.tag,
        value: values[i],
      }));
      const shown = statements.filter((s: any) => s.tag !== "SET_VAR").map((s: any) => s.value);
      const boards = shown.filter((v: unknown) => v instanceof RegionValue && v.word === "board");
      const saves = shown.filter((v: unknown) => v instanceof SaveValue) as SaveValue[];
      // Other top-level values (`7`, a string) are not part of the board, and are ignored.
      if (boards.length !== 1) {
        errors.push(
          source(
            'A program is one board, ending in `..`: e.g. board [ page [ sticky id "a" text "Hello" {} ] id "p1" name "Page 1" {} ] {}..',
            NOWHERE,
            "program-shape",
          ),
        );
      }
      if (saves.length > 1) {
        errors.push(
          source(
            "save-to-figjam is given twice. A board is drawn into one FigJam file: keep one save-to-figjam line.",
            NOWHERE,
            "save-to-figjam",
          ),
        );
      }
      resume(errors, { board: boards[0], save: saves[0] });
    });
  }
}

// Every L0187 word's handler, by node tag.
for (const p of PROPERTIES) {
  (L0187Transformer.prototype as any)[nodeTag(p.word)] = function (this: L0187Transformer, node: any, o: any, r: Resume) {
    this.property(p.word, node, o, r);
  };
}
for (const m of MEMBERS) {
  (L0187Transformer.prototype as any)[nodeTag(m.word)] = function (this: L0187Transformer, node: any, o: any, r: Resume) {
    this.memberWord(m.word, node, o, r);
  };
}
for (const c of CONTAINERS) {
  (L0187Transformer.prototype as any)[nodeTag(c.word)] = function (this: L0187Transformer, node: any, o: any, r: Resume) {
    this.containerWord(c.word, node, o, r);
  };
}

/** Errors as the compiler reports them: message, from, to, code, category, in that order. */
function normalize(errors: any[]): Diagnostic[] {
  return errors
    .filter((e) => e !== null && e !== undefined && e !== "")
    .map((e) => {
      if (typeof e === "string") return { message: e, from: -1, to: -1 };
      const d: Diagnostic = { message: String(e.message), from: e.from ?? -1, to: e.to ?? -1 };
      if (typeof e.code === "string") d.code = e.code;
      if (typeof e.category === "string") d.category = e.category;
      return d;
    });
}

export interface Evaluated {
  errors: Diagnostic[];
  /** The evaluated board (and save-to-figjam), when evaluation passes. */
  value?: { board: RegionValue; save?: SaveValue };
}

/** Evaluate a parsed program (a node pool, as the parser returns it). */
export function evaluate(ast: any): Promise<Evaluated> {
  const pool = structuredClone(ast);
  return new Promise((resolve) => {
    let done = false;
    const finish = (result: Evaluated) => {
      if (!done) {
        done = true;
        resolve(result);
      }
    };
    new L0187Checker(pool).check({ SYNC: true, data: {}, config: {}, result: "" }, (err: any[]) => {
      const parsed = normalize(err ?? []);
      if (parsed.length > 0) {
        finish({ errors: parsed });
        return;
      }
      new L0187Transformer(pool).transform({ SYNC: true, data: {}, config: {}, result: "" }, (e: any[], value: any) => {
        const errors = normalize(e ?? []);
        finish(errors.length > 0 ? { errors } : { errors, value });
      });
    });
  });
}
