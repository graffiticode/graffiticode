// SPDX-License-Identifier: MIT
//
// Value checks: what each property's value must be (spec "Properties", the Value column, and
// "Tags", "Identity"; design §3–4), and the message an author reads when it is not. Written from
// the spec and the reviewed messages in crates/core/tests/expected.json. A check takes the
// property word and the evaluated value (a string, a number, a boolean, a bare tag as
// `{tag: "ROW"}`, a list), wherever the value came from, and returns the problems with it.
import { isNumber } from "@graffiticode/l0000";
import { PROPERTIES, TAG_SETS, type TagSetName, property } from "./vocab.js";

/** The named colours (spec "Tags"); anything else must be a hex code. */
export const NAMED_COLORS = ["red", "blue", "green", "yellow", "purple", "orange", "pink", "white", "black", "gray"];

const HEX_COLOR = /^#([0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/;

/** A bare tag reaches evaluation as `{tag: "ROW"}`. */
export const isTag = (v: unknown): v is { tag: string } =>
  v !== null &&
  typeof v === "object" &&
  !Array.isArray(v) &&
  typeof (v as any).tag === "string" &&
  (v as any).elts === undefined &&
  Object.keys(v as object).length === 1;

/** A number as the kernel evaluates one: a JS number, or a Decimal for one it cannot hold. */
const asNumber = (v: unknown): number | undefined =>
  typeof v === "number" ? v : isNumber(v) ? Number(String(v)) : undefined;

/** How a value reads in a message: strings quoted, tags bare, numbers as written. */
export function show(v: unknown): string {
  if (v === undefined) return "nothing";
  if (v === null) return "null";
  if (typeof v === "string") return JSON.stringify(v);
  if (typeof v === "boolean") return String(v);
  if (isNumber(v)) return String(v);
  if (isTag(v)) return v.tag;
  if (Array.isArray(v)) return `[${v.map(show).join(" ")}]`;
  const described = (v as any).describe;
  if (typeof described === "function") return described.call(v);
  return "a record";
}

/** The problem with an id or an id reference, if any (spec "Identity"). */
export function idProblem(word: string, v: unknown): string | undefined {
  if (typeof v !== "string") return `${word}: an id is a quoted string, like "idea"; got ${show(v)}.`;
  if (v.trim() === "") return `${word}: an id must have characters other than white space; got ${show(v)}.`;
  if (v.trim() !== v) return `${word}: an id must not start or end with white space; write ${JSON.stringify(v.trim())}.`;
  if (v === "*") return `${word}: "*" is reserved and cannot be an id or a reference.`;
  return undefined;
}

/** The property words whose values are tags of a set, for "ROW is a layout tag". */
const ownersOfSet = (set: TagSetName): string =>
  PROPERTIES.filter((p) => p.value.kind === "tag" && p.value.set === set)
    .map((p) => p.word)
    .join(" or ");

const tagSetOfTag = (tag: string): TagSetName | undefined =>
  (Object.keys(TAG_SETS) as TagSetName[]).find((set) => TAG_SETS[set].includes(tag));

function tagProblem(word: string, set: TagSetName, v: unknown): string | undefined {
  const tags = TAG_SETS[set];
  if (isTag(v) && tags.includes(v.tag)) return undefined;
  let hint = "";
  if (isTag(v)) {
    const other = tagSetOfTag(v.tag);
    if (other) hint = ` ${v.tag} is a ${ownersOfSet(other)} tag.`;
  } else if (typeof v === "string") {
    const bare = v.trim().toUpperCase().replace(/[- ]/g, "_");
    if (tags.includes(bare)) hint = ` Write it bare and uppercase, without quotes: ${word} ${bare}.`;
  }
  return `${word}: expected one of ${tags.join(", ")}, got ${show(v)}.${hint}`;
}

/** The problem with `v` as the value of property `word` (at most one); empty when it is valid. */
export function valueProblems(word: string, v: unknown): string[] {
  const p = property(word);
  if (!p) return [];
  const one = (m: string | undefined): string[] => (m === undefined ? [] : [m]);
  switch (p.value.kind) {
    case "id":
      return one(idProblem(word, v));
    case "text":
      return one(typeof v === "string" ? undefined : `${word}: expected a quoted string, got ${show(v)}.`);
    case "nonempty":
      // `name` or `title`, as the message calls it
      if (typeof v !== "string") return [`${word}: expected a quoted ${word}, got ${show(v)}.`];
      return one(v.trim() === "" ? `${word}: expected a ${word} with characters other than white space.` : undefined);
    case "tag":
      return one(tagProblem(word, p.value.set, v));
    case "positive-integer": {
      const n = asNumber(v);
      const ok = n !== undefined && Number.isInteger(n) && n >= 1;
      return one(ok ? undefined : `${word}: expected a whole number of columns, 1 or more, got ${show(v)}.`);
    }
    case "percent": {
      const n = asNumber(v);
      const ok = n !== undefined && n >= 0 && n <= 100;
      return one(ok ? undefined : `${word}: expected a number from 0 to 100, got ${show(v)}.`);
    }
    case "color": {
      // Surrounding white space and the case of a colour name do not matter.
      const c = typeof v === "string" ? v.trim() : undefined;
      const ok = c !== undefined && (HEX_COLOR.test(c) || NAMED_COLORS.includes(c.toLowerCase()));
      return one(
        ok
          ? undefined
          : `${word}: expected a hex colour like "#ffcc00" or one of ${NAMED_COLORS.join(", ")}, got ${show(v)}.`,
      );
    }
    case "boolean":
      return one(typeof v === "boolean" ? undefined : `${word}: expected true or false, got ${show(v)}.`);
    case "id-list": {
      if (!Array.isArray(v)) return [`${word}: expected a list of ids in [brackets], like ${word} ["b"].`];
      if (v.length === 0) return [`${word}: expected a nonempty list of ids, like ${word} ["b" "c"]; got ${show(v)}.`];
      // The first problem in list order: a non-id item, or an id listed a second time.
      const seen = new Set<string>();
      for (const [i, item] of v.entries()) {
        // "before: item 2 is not an id: " and the id's own problem
        const problem = idProblem("", item);
        if (problem) return [`${word}: item ${i + 1} is not an id:${problem.slice(1)}`];
        if (seen.has(item as string)) return [`${word}: ${JSON.stringify(item)} is listed twice.`];
        seen.add(item as string);
      }
      return [];
    }
  }
}

/** A FigJam file key from a bare key or a figma.com link, as L0186's `save-to-figjam` reads it
 * (design §10 keeps its meaning); undefined when `v` is neither. */
export function fileKey(v: unknown): string | undefined {
  if (typeof v !== "string") return undefined;
  const s = v.trim();
  const link = s.match(/figma\.com\/(?:board|design|file)\/([A-Za-z0-9]+)/);
  if (link) return link[1];
  return /^[A-Za-z0-9]{6,}$/.test(s) ? s : undefined;
}
