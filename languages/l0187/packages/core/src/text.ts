// SPDX-License-Identifier: MIT
//
// Text measurement for stages R and M (docs/l0187-typescript-mirror-plan.md, phase 4): advances,
// coverage and wrapping. Written from docs/l0187-language-design.md §6 and §9, spec/spec.md
// ("Profiles"), the calibration evidence (docs/evidence/l0187-calibration/README.md) and the
// shared profile (crates/core/tests/conformance/profile.json).
//
// Its libraries are deliberately not the Rust's (the plan's "Different libraries for text"):
// shaping is HarfBuzz itself (harfbuzzjs, WASM), line-break opportunities are UAX #14 from the
// `linebreak` package, and grapheme clusters come from `Intl.Segmenter`.
//
// - Advances are Inter 3.19 Medium's, shaped (kerning included) and scaled from font units.
// - A character Inter has no glyph for (`.notdef`) is measured by the profile's policy: an emoji
//   is modeled at 1.25 em, once per grapheme cluster; Chinese and Japanese text is 1 em a
//   character under FIGJAM_V2 and a content limit under FIGJAM_V1; a control character has no
//   advance; any other is a content limit. Right-to-left text is a content limit under every
//   profile, glyph or not.
// - Lines wrap greedily at UAX #14 opportunities, and between grapheme clusters inside a word too
//   long for the line. Explicit newlines (\n, \r\n, \r) always end a line; the other mandatory
//   breaks (VT, FF, NEL, LS, PS) end one only when text follows. White space at the end of a line
//   is the break's, not the line's, and is not measured.
import * as hb from "harfbuzzjs";
import { LineBreaker } from "linebreak";
import { readFileSync } from "fs";
import { dirname, join } from "path";
import { fileURLToPath } from "url";

// ------------------------------------------------------------------ the shared profile

const root = join(dirname(fileURLToPath(import.meta.url)), "../../..");

export interface Profile {
  profiles: Record<string, { measuresCjk: boolean }>;
  default: string;
  font: { file: string; revision: string };
  fontSizes: Record<string, number>;
  strokeWidths: Record<string, number>;
  lineHeight: { note: number };
  textLine: Record<string, number>;
  sticky: { size: number; wide: number; padX: number; padY: number; tailEms: number };
  shape: { min: number; max: number; step: number; maxAspect: number };
  textbox: { maxEms: number };
  spacing: { gutter: number; regionGutter: number };
  label: { lineHeight: number; padXEms: number; padY: number };
  section: { padding: number; titleSize: number; titleBand: number; titleGap: number; titlePad: number; empty: number };
  emojiAdvanceEms: number;
  cjkAdvanceEms: number;
  limits: { objects: number; textChars: number };
}

export const PROFILE: Profile = JSON.parse(
  readFileSync(join(root, "crates/core/tests/conformance/profile.json"), "utf8"),
);

const fontData = readFileSync(join(root, PROFILE.font.file));
const face = new hb.Face(new hb.Blob(fontData.buffer.slice(fontData.byteOffset, fontData.byteOffset + fontData.byteLength)));
const font = new hb.Font(face);
const upem = face.upem;

/** The library versions this measurement runs on, for reports. */
export const LIBRARIES = {
  harfbuzz: hb.versionString(),
  linebreakUnicode: (await import("linebreak")).UNICODE_VERSION,
  icu: process.versions.icu,
  unicode: process.versions.unicode,
};

// ------------------------------------------------------------------ character classes

const inRanges = (cp: number, ranges: readonly (readonly [number, number])[]) =>
  ranges.some(([a, b]) => cp >= a && cp <= b);

/** Right-to-left scripts' blocks: Hebrew through Arabic Extended-A, their presentation forms, and
 * the supplementary planes' right-to-left blocks. */
const RTL: readonly (readonly [number, number])[] = [
  [0x0590, 0x08ff],
  [0xfb1d, 0xfdff],
  [0xfe70, 0xfeff],
  [0x10800, 0x10fff],
  [0x1e800, 0x1efff],
];

/** Chinese and Japanese, as FIGJAM_V2 measures them at 1 em: CJK punctuation, kana, the unified
 * and compatibility ideographs, full-width forms. */
const CJK: readonly (readonly [number, number])[] = [
  [0x3000, 0x303f],
  [0x3040, 0x30ff],
  [0x31f0, 0x31ff],
  [0x3400, 0x4dbf],
  [0x4e00, 0x9fff],
  [0xf900, 0xfaff],
  [0xff01, 0xff60],
  [0xffe0, 0xffe6],
  [0x20000, 0x3ffff],
];

/** Emoji Inter does not draw, modeled at 1.25 em: the technical, symbol and dingbat blocks, the
 * pictographic planes, and the keycap mark. */
const EMOJI: readonly (readonly [number, number])[] = [
  [0x20e3, 0x20e3],
  [0x2300, 0x23ff],
  [0x2600, 0x27bf],
  [0x2b00, 0x2bff],
  [0x1f000, 0x1faff],
];

export const isRtl = (cp: number) => inRanges(cp, RTL);
const isCjk = (cp: number) => inRanges(cp, CJK);
const isEmoji = (cp: number) => inRanges(cp, EMOJI);
const isControl = (ch: string) => /^[\p{Cc}\p{White_Space}]$/u.test(ch);
const WHITE = /\p{White_Space}/u;

/** A character as a diagnostic quotes it: itself, or `\u{…}` when it does not print. */
export function shown(ch: string): string {
  const printable =
    !/^[\p{Cc}\p{Cf}\p{Cs}\p{Co}\p{Cn}\p{Zl}\p{Zp}\p{Grapheme_Extend}\p{Default_Ignorable_Code_Point}]$/u.test(ch) &&
    !(/^\p{Zs}$/u.test(ch) && ch !== " ");
  return printable ? ch : `\\u{${ch.codePointAt(0)!.toString(16)}}`;
}

const hex = (cp: number) => cp.toString(16).toUpperCase().padStart(4, "0");

// ------------------------------------------------------------------ shaping

interface Glyph {
  notdef: boolean;
  at: number; // the UTF-16 index of the character it is for
  advance: number; // font units
}

function shape(text: string): Glyph[] {
  const buffer = new hb.Buffer();
  buffer.addText(text);
  buffer.guessSegmentProperties();
  buffer.setClusterLevel(hb.ClusterLevel.CHARACTERS);
  hb.shape(font, buffer);
  const infos = buffer.getGlyphInfos();
  const positions = buffer.getGlyphPositions();
  return infos.map((g, i) => ({ notdef: g.codepoint === 0, at: g.cluster, advance: positions[i].xAdvance }));
}

const segmenter = new Intl.Segmenter("und", { granularity: "grapheme" });

/** The grapheme clusters of a text, as [start, end) UTF-16 ranges. */
function clusters(text: string): [number, number][] {
  return [...segmenter.segment(text)].map((s) => [s.index, s.index + s.segment.length]);
}

/**
 * A coverage problem: the first character of a text the profile cannot measure, or undefined.
 * Right-to-left text anywhere comes first; then, in order, the characters Inter has no glyph for.
 */
export function coverage(text: string, profile: string): string | undefined {
  const measuresCjk = PROFILE.profiles[profile]?.measuresCjk ?? false;
  const missing = new Set(shape(text).filter((g) => g.notdef).map((g) => g.at));
  const supports = measuresCjk
    ? "Latin, Greek and Cyrillic scripts, Chinese and Japanese, common symbols and emoji"
    : "Latin, Greek and Cyrillic scripts, common symbols and emoji";
  const quoted = (ch: string) => `the character '${shown(ch)}' (U+${hex(ch.codePointAt(0)!)})`;
  const chars = [...text];
  const rtl = chars.find((ch) => isRtl(ch.codePointAt(0)!));
  if (rtl !== undefined) {
    return `${quoted(rtl)} is right-to-left text, which ${profile} does not lay out. Write the text with characters ${profile} supports (${supports}).`;
  }
  let i = 0;
  for (const ch of chars) {
    const cp = ch.codePointAt(0)!;
    if (missing.has(i) && !isEmoji(cp) && !isControl(ch)) {
      if (isCjk(cp) && !measuresCjk) {
        return `${quoted(ch)} is Chinese or Japanese text, which ${profile} does not measure; FIGJAM_V2 does. Add layout-profile FIGJAM_V2 to the board's settings (after its last \`]\`) to measure Chinese and Japanese text; keep the text in its language.`;
      }
      if (!isCjk(cp)) {
        return `${quoted(ch)} has no glyph in ${profile}'s font, so it cannot be measured. Write the text with characters ${profile} supports (${supports}).`;
      }
    }
    i += ch.length;
  }
  return undefined;
}

/**
 * The advance of a text at a font size, in pixels: Inter's shaped advances, with each grapheme
 * cluster's missing glyphs replaced by the profile's model (coverage has accepted the text).
 */
export function advance(text: string, size: number): number {
  if (text === "") return 0;
  const glyphs = shape(text);
  let units = 0;
  let ems = 0;
  let g = 0;
  for (const [, end] of clusters(text)) {
    let emoji = false;
    for (; g < glyphs.length && glyphs[g].at < end; g++) {
      const glyph = glyphs[g];
      if (!glyph.notdef) {
        units += glyph.advance;
        continue;
      }
      const cp = text.codePointAt(glyph.at)!;
      if (isEmoji(cp)) emoji = true;
      else if (isCjk(cp)) ems += PROFILE.cjkAdvanceEms;
      // a control character, or white space Inter does not draw: no advance
    }
    if (emoji) ems += PROFILE.emojiAdvanceEms;
  }
  return (units * size) / upem + ems * size;
}

// ------------------------------------------------------------------ wrapping

export type Break =
  | { kind: "hard"; text: string }
  | { kind: "soft"; text: string }
  | { kind: "cluster" }
  | { kind: "end"; text: string };

export interface Line {
  text: string;
  break: Break;
  width: number;
}

/** Where the white space a piece of text ends with begins (White_Space is all in the BMP). */
function trailing(text: string): number {
  let i = text.length;
  while (i > 0 && WHITE.test(text[i - 1])) i--;
  return i;
}

/** The text's paragraphs: split at explicit newlines, each with the newline that ends it. */
function paragraphs(text: string): { text: string; newline?: string }[] {
  const out: { text: string; newline?: string }[] = [];
  const re = /\r\n|\n|\r/g;
  let start = 0;
  for (let m = re.exec(text); m; m = re.exec(text)) {
    out.push({ text: text.slice(start, m.index), newline: m[0] });
    start = m.index + m[0].length;
  }
  out.push({ text: text.slice(start) });
  return out;
}

/** UAX #14 break opportunities inside a paragraph, after its first character. */
function opportunities(text: string): { at: number; required: boolean }[] {
  const out: { at: number; required: boolean }[] = [];
  const breaker = new LineBreaker(text);
  for (let b = breaker.nextBreak(); b; b = breaker.nextBreak()) {
    out.push({ at: b.position, required: b.required && b.position < text.length });
  }
  if (out.length === 0 || out[out.length - 1].at !== text.length) out.push({ at: text.length, required: false });
  return out;
}

/** Wraps a text at a width (Infinity: only its explicit breaks) at a font size. */
export function wrap(text: string, size: number, max: number): Line[] {
  const lines: Line[] = [];
  const emit = (body: string, brk: Break) => lines.push({ text: body, break: brk, width: advance(body, size) });
  const fits = (s: string) => advance(s, size) <= max;
  for (const para of paragraphs(text)) {
    const p = para.text;
    let start = 0; // the current line's start
    let fit = -1; // the last opportunity the line fits to, or -1
    const close = (end: number, brk: (ws: string) => Break) => {
      const piece = p.slice(start, end);
      const cut = trailing(piece);
      emit(piece.slice(0, cut), brk(piece.slice(cut)));
      start = end;
      fit = -1;
    };
    for (const { at, required } of opportunities(p)) {
      for (;;) {
        const piece = p.slice(start, at);
        if (fits(piece.slice(0, trailing(piece)))) {
          fit = at;
          break;
        }
        if (fit > start) {
          close(fit, (ws) => ({ kind: "soft", text: ws }));
          continue;
        }
        // One word too long for the line: break it between grapheme clusters.
        const word = piece.slice(0, trailing(piece));
        let taken = 0;
        for (const [, end] of clusters(word)) {
          if (taken > 0 && !fits(word.slice(0, end))) break;
          taken = end;
        }
        if (taken >= word.length) {
          fit = at; // a single cluster wider than the line: it stands alone
          break;
        }
        emit(word.slice(0, taken), { kind: "cluster" });
        start += taken;
        fit = -1;
      }
      if (required) close(at, (ws) => ({ kind: "hard", text: ws }));
    }
    const piece = p.slice(start);
    const cut = trailing(piece);
    if (para.newline !== undefined) emit(piece.slice(0, cut), { kind: "hard", text: piece.slice(cut) + para.newline });
    else emit(piece.slice(0, cut), { kind: "end", text: piece.slice(cut) });
  }
  return lines;
}

/** The widest line. */
export const widest = (lines: Line[]) => lines.reduce((w, l) => Math.max(w, l.width), 0);
