// SPDX-License-Identifier: MIT
/* Copyright (c) 2026, ARTCOMPILER INC */
//
// L0175's per-target structure, read from `spec/targets.json`, its source of record.
//
// Everything the compiler enforces about a learning target is in that file, and only there.
// `compiler.ts` builds its runtime `TARGETS` profiles from it; the language's
// `tools/build-static.mjs` serves it as `targets.json` and GENERATES the per-target tables in the
// spec `.md` files (instructions.md, stems.md, usage-guide.md) from it. The `.md` files are the
// generator-facing flip side of this data: they carry MORE (narrative, stems, examples) but must
// EMPHASIZE everything here — nothing structural the compiler checks may be absent from what the
// generator reads. To add or change a target fact, edit `spec/targets.json` (the reasons behind
// its values are in `spec/targets-notes.md`); the compiler, the Rust crate and the docs follow.
//
// It is read at run time rather than imported because core compiles to ESM under NodeNext,
// where JSON imports need version-fragile import attributes, and because `spec/` is outside the
// package (`../../../spec/` resolves the same from `src/` and `dist/`).
import { readFileSync } from "fs";

// CCSS Grade-5 reading-standard families (`standardFamilies` in the JSON).
export type StandardFamily = "RL_G5" | "RI_G5" | "L_G5" | "RI_STRUCTURE";

// One target's structural facts. Arrays/objects only (JSON-serializable); the compiler
// reconstructs Sets and expands `standards` families.
export type TargetData = {
  id: string; // the `target` tag, e.g. "c1-t4"
  label: string;
  grade: number; // the guideline's grade band — the default reading-level target
  // The reading SKILL this target assesses. Targets pair up as skill × textType (Reasoning &
  // Evidence is c1-t4 literary / c1-t11 informational, and so on), which is exactly how a request
  // is routed to a target — so the pairing is data here rather than a map duplicated in the RAG
  // layer and the docs. Word Meanings and Text Structures currently exist only in their
  // informational forms.
  skill: "reasoning-evidence" | "central-ideas" | "key-details" | "word-meanings" | "text-structures";
  textType: "literary" | "informational";
  baseStandard: string; // always added by standardsFor (the cite-evidence standard)
  defaultDok: string; // DOK for this target's selected-response items (short-text bumps to r-dok3)
  // What the answer options are made of: "statement" → options are claims (T4/T11/T9);
  // "evidence" → the inference is GIVEN and options are passage sources (T8 Key Details);
  // "meaning" → options are candidate meanings of a targeted word (T10 Word Meanings).
  answerKind: "statement" | "evidence" | "meaning";
  // Hot Text shape: true → single-part (click the supporting / main-idea sentences). Only
  // Reasoning & Evidence pairs Hot Text with a statement Part A (two-part), so T4/T11 are false.
  singlePartHotText: boolean;
  // Per-target TASK-MODEL numbering → item type. Task-model numbers are PER-TARGET and collide
  // across targets (e.g. tm3 = short-text in T4/T11, ebsr in T9, hot-text in T8/T10), so a bare
  // number is meaningless without its target. The compiler resolves an authored `task-model`
  // against this map; the allowed item-type set is derived from its values.
  taskModels: Record<string, string>;
  standards: StandardFamily[]; // families; the compiler expands to the union of their codes
  dimensions: string[];
  errorTypes: string[]; // distractor taxonomy (ordered for coverage selection)
  dimStandard: Record<string, string>; // dimension → companion standard
  // --- Optional switches. Absent means off, so the targets that predate them compile exactly as
  // they did. Only c1-t13 sets them today. ---
  // Dual-text stimuli: a program may author two texts (`stimuli`) instead of one passage, and its
  // outcomes say which text(s) they draw on (`from`). See the guideline's "Dual-Text Stimuli".
  dualText?: boolean;
  // Section headings: a program may mark passage lines as headings (`headings [n …]`), which render
  // as headings rather than numbered paragraphs, so a text-feature item can ask about them.
  headings?: boolean;
  // The guideline's multi-select shape, enforced: exactly `correct` right answers and between
  // `minOptions` and `maxOptions` choices, counted by displayed text.
  multiSelect?: { correct: number; minOptions: number; maxOptions: number };
  // The guideline's multiple-choice shape, enforced the same way: exactly `options` choices.
  multipleChoice?: { options: number };
  // Check a claim's own `standard` against the target's standards, as an outcome's is. The
  // composed standards read a focus claim's standard when the outcome gives none.
  validateClaimStandards?: boolean;
};

// Route a (skill, textType) pair to its target — the skill × text-type grid the docs present to
// the generator. `textType` may be omitted when a request names a skill but no genre; the literary
// target wins then, per the spec's "when the text type is ambiguous, prefer the literary target",
// falling back to the skill's only form (Word Meanings has no literary target).
export function targetForSkill(skill: string, textType?: string): TargetData | undefined {
  const all = Object.values(TARGETS_DATA).filter((d) => d.skill === skill);
  if (!all.length) return undefined;
  if (textType) return all.find((d) => d.textType === textType) ?? all[0];
  return all.find((d) => d.textType === "literary") ?? all[0];
}

// Reverse lookup: the task-model NUMBER for a (target, item type) — e.g. ("c1-t9", "ebsr") → "3",
// ("c1-t4", "short-text") → "3". Item-type → task-model is per-target (the numbers collide), so the
// target is required. Returns undefined if the target doesn't offer that item type. Used by the RAG
// signature so a number-phrased query ("task model 3") can match a target's correct exemplar.
export function taskModelNumber(target: string, itemType: string): string | undefined {
  const tms = TARGETS_DATA[target]?.taskModels;
  if (!tms) return undefined;
  const key = Object.keys(tms).find((k) => tms[k] === itemType);
  return key ? key.replace(/^tm/, "") : undefined;
}

type TargetsFile = {
  revised: string;
  standardFamilies: Record<StandardFamily, readonly string[]>;
  targets: Record<string, TargetData>;
};

const FILE: TargetsFile = JSON.parse(
  readFileSync(new URL("../../../spec/targets.json", import.meta.url), "utf-8"),
);

export const TARGETS_REVISED: string = FILE.revised;
export const STANDARD_FAMILIES: Readonly<Record<StandardFamily, readonly string[]>> = FILE.standardFamilies;
export const TARGETS_DATA: Record<string, TargetData> = FILE.targets;

// A family the JSON names but the type above does not (or the reverse) would compile and then
// expand to nothing: refuse it on load.
const KNOWN: readonly StandardFamily[] = ["RL_G5", "RI_G5", "L_G5", "RI_STRUCTURE"];
for (const f of Object.keys(STANDARD_FAMILIES)) {
  if (!KNOWN.includes(f as StandardFamily)) throw new Error(`spec/targets.json: unknown standard family ${f}`);
}
for (const f of KNOWN) {
  if (!STANDARD_FAMILIES[f]) throw new Error(`spec/targets.json: missing standard family ${f}`);
}
for (const t of Object.values(TARGETS_DATA)) {
  for (const f of t.standards) {
    if (!STANDARD_FAMILIES[f]) throw new Error(`spec/targets.json: ${t.id} names unknown standard family ${f}`);
  }
}
