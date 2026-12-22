// SPDX-License-Identifier: MIT
//
// L0187's lexicon: L0000's, then L0187's words built from vocab.ts (containers, members, property
// words, save-to-figjam, then every tag), each with its published description. L0187 shadows no
// base word.
import { lexicon as base } from "@graffiticode/l0000";
import { DESCRIPTIONS } from "./descriptions.js";
import { CONTAINERS, MEMBERS, PROPERTIES, SAVE_TO_FIGJAM, TAG_SETS, type ValueKind, nodeTag } from "./vocab.js";

export interface LexiconEntry {
  tk: number;
  name: string;
  cls: string;
  arity: number;
  type: string;
  description: string;
  length?: number;
}

// The type of a property's value, as the lexicon writes it.
const valueType = (value: ValueKind): string => {
  switch (value.kind) {
    case "tag":
      return "tag";
    case "positive-integer":
    case "percent":
      return "number";
    case "boolean":
      return "boolean";
    case "id-list":
      return "list";
    default:
      return "string";
  }
};

const describe = (word: string): string => {
  const description = DESCRIPTIONS[word];
  if (description === undefined) throw new Error(`no description for ${word}`);
  return description;
};

const fn = (word: string, arity: number, type: string): LexiconEntry => ({
  tk: 1,
  name: nodeTag(word),
  cls: "function",
  arity,
  type,
  description: describe(word),
});

const words: [string, LexiconEntry][] = [
  ...CONTAINERS.map((c): [string, LexiconEntry] => [c.word, fn(c.word, 2, "<list record: record>")]),
  ...MEMBERS.map((m): [string, LexiconEntry] => [m.word, fn(m.word, 1, "<record: record>")]),
  ...PROPERTIES.map((p): [string, LexiconEntry] => [p.word, fn(p.word, 2, `<${valueType(p.value)} record: record>`)]),
  [SAVE_TO_FIGJAM, fn(SAVE_TO_FIGJAM, 1, "<string: record>")],
  ...Object.values(TAG_SETS)
    .flat()
    .map((t): [string, LexiconEntry] => [
      t,
      { tk: 22, name: "TAG", cls: "val", arity: 0, type: "<: tag>", description: describe(t) },
    ]),
];

for (const [word] of words) {
  if (word in base) throw new Error(`L0187 would shadow the base word ${word}`);
}

export const lexicon: Record<string, LexiconEntry> = {
  ...(base as Record<string, LexiconEntry>),
  ...Object.fromEntries(words),
};
