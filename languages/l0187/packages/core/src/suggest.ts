// SPDX-License-Identifier: MIT
//
// Suggestions for an undefined reference (an unknown word or tag): the L0187 words and tags a
// misspelling most likely means. The rule is the owner's (L0187 diagnostics change); the rules are
// tried in order and the first that finds anything decides; more than three candidates, or none,
// means no suggestion.
//   1. the same spelling up to ASCII case and `-` vs `_`;
//   2. a tag containing `_` whose first part(s) the spelling is (`ARROW` → `ARROW_LINES`);
//   3. the nearest by optimal-string-alignment distance between folded spellings (insert,
//      delete, substitute and adjacent transpose cost 1), within 1 for spellings of at most 4 characters, else 2; every candidate
//      at the minimum distance.
import { CONTAINERS, MEMBERS, PROPERTIES, SAVE_TO_FIGJAM, TAG_SETS } from "./vocab.js";

/** Every candidate, in vocabulary order: properties, members, containers, save-to-figjam, tags. */
export const CANDIDATES: readonly string[] = [
  ...new Set([
    ...PROPERTIES.map((p) => p.word),
    ...MEMBERS.map((m) => m.word),
    ...CONTAINERS.map((c) => c.word),
    SAVE_TO_FIGJAM,
    ...Object.values(TAG_SETS).flat(),
  ]),
];

const fold = (s: string): string => s.replace(/[A-Z]/g, (c) => c.toLowerCase()).replace(/_/g, "-");

const isTagWord = (s: string): boolean => /^[A-Z0-9_]+$/.test(s) && /[A-Z]/.test(s);

/** Optimal string alignment distance (restricted Damerau–Levenshtein), by code point. */
export function osaDistance(a: string, b: string): number {
  const s = [...a];
  const t = [...b];
  const d: number[][] = Array.from({ length: s.length + 1 }, (_, i) =>
    Array.from({ length: t.length + 1 }, (_, j) => (i === 0 ? j : j === 0 ? i : 0)),
  );
  for (let i = 1; i <= s.length; i++) {
    for (let j = 1; j <= t.length; j++) {
      const cost = s[i - 1] === t[j - 1] ? 0 : 1;
      d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + cost);
      if (i > 1 && j > 1 && s[i - 1] === t[j - 2] && s[i - 2] === t[j - 1]) {
        d[i][j] = Math.min(d[i][j], d[i - 2][j - 2] + 1);
      }
    }
  }
  return d[s.length][t.length];
}

/** The candidates `spelling` most likely means, in vocabulary order (at most three). */
export function suggestions(spelling: string, candidates: readonly string[] = CANDIDATES): string[] {
  const decide = (found: string[]): string[] => (found.length > 3 ? [] : found);
  const folded = fold(spelling);
  const same = candidates.filter((c) => fold(c) === folded);
  if (same.length > 0) return decide(same);
  const prefixed = candidates.filter((c) => isTagWord(c) && c.includes("_") && fold(c).startsWith(`${folded}-`));
  if (prefixed.length > 0) return decide(prefixed);
  const limit = [...spelling].length <= 4 ? 1 : 2;
  // Measured between folded spellings, as rule 1 folds them.
  const near = candidates.map((c) => [c, osaDistance(folded, fold(c))] as const).filter(([, d]) => d <= limit);
  if (near.length === 0) return [];
  const min = Math.min(...near.map(([, d]) => d));
  return decide(near.filter(([, d]) => d === min).map(([c]) => c));
}

/** What an author is told about an unknown word or tag, after the parser's message. */
export function unknownReference(spelling: string): { hint: string; code: string } {
  const tag = isTagWord(spelling);
  const found = suggestions(spelling).map((c) => `\`${c}\``);
  const list = found.length <= 1 ? found.join("") : `${found.slice(0, -1).join(", ")} or ${found[found.length - 1]}`;
  return {
    hint: ` \`${spelling}\` is not an L0187 ${tag ? "tag" : "word"}.${found.length > 0 ? ` Did you mean ${list}?` : ""}`,
    code: tag ? "unknown-tag" : "unknown-word",
  };
}
