// SPDX-License-Identifier: MIT
//
// Stages R and M (docs/l0187-typescript-mirror-plan.md, phase 4): a program that passes stage S,
// checked against the profile's resource limits, then measured and sized, in the shape of
// crates/core/tests/conformance/measurement.md. Written from docs/l0187-language-design.md §6
// and §9, spec/spec.md ("Geometry is compiled", "Profiles"), the calibration evidence
// (docs/evidence/l0187-calibration/README.md), the shared profile
// (crates/core/tests/conformance/profile.json) and the positioned boards in tests/expected.json.
//
// - Resource limits (`resource`): a board lays out at most `limits.objects` pages, marks,
//   regions and connectors, and a mark's text or a connector's label at most `limits.textChars`
//   characters (Unicode scalar values).
// - Coverage (`content-limit`, text.ts): every mark's text, section's name and connector's label.
// - Sizing:
//   - a sticky keeps FigJam's width: square, or wide when that makes it shorter or saves it
//     breaking a word; in a region, all its stickies are wide when one is. It grows taller as
//     FigJam's do: max(size, 2 padY + fontSize × (1.5 lines + tailEms)).
//   - a shape is sized on the grid (min to max by step, aspect at most maxAspect) to hold its
//     text in its kind's calibrated text area; when none holds it, a content limit.
//   - a textbox is its text's width rounded up (at least 1 em), wrapping at maxEms em, and its
//     lines' height (`textLine`).
//   - a label is its lines, padded by an em and the stroke across, and by padY and the stroke
//     down.
//   - a section's title needs its name's width at the title size plus titlePad, rounded up.
import type { Diagnostic } from "./evaluate.js";
import { type Board, type Child, type Mark, type Page, idLiterals, semantic } from "./semantic.js";
import { type Line, PROFILE, advance, coverage, wrap, widest } from "./text.js";

export interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface Measured {
  width: number;
  height: number;
  content: Box;
  fontSize: number;
  lineHeight: number;
  lines: Line[];
}

export interface Measurement {
  marks: Record<string, Measured>;
  labels: Record<string, Measured>;
  titles: Record<string, number>;
}

export interface Measure {
  errors: Diagnostic[];
  measurement?: Measurement;
}

// ------------------------------------------------------------------ shapes' text areas

/** The area a shape kind lays its text out in, relative to its box (calibration README,
 * "Shapes": the widths are the profile rules in its table, the heights FigJam's growth). */
export function contentBox(kind: string, w: number, h: number): Box {
  const centred = (cw: number, ch: number): Box => ({ x: (w - cw) / 2, y: (h - ch) / 2, w: cw, h: ch });
  switch (kind) {
    case "SQUARE":
    case "ROUNDED_RECTANGLE":
      return centred(w - 0.205 * Math.min(w, h), h - 32);
    case "ELLIPSE":
      return centred(0.715 * w, 0.7 * h);
    case "DIAMOND":
      return centred(0.475 * w, (h - 88) / 2);
    case "PARALLELOGRAM_RIGHT":
      return centred(0.515 * w, h - 32);
    case "PREDEFINED_PROCESS":
      return centred(0.88 * w - 61, h - 32);
    case "DOCUMENT_SINGLE":
      return centred(w - 37, 0.74 * h);
    case "ENG_DATABASE": {
      const ry = Math.min(0.13 * h, 0.25 * w);
      return centred(w - 37, h - 3.4 * ry);
    }
    default:
      throw new Error(`no text area for shape kind ${kind}`);
  }
}

// ------------------------------------------------------------------ marks

const px = (fontSize: string) => PROFILE.fontSizes[fontSize];
const breaksWord = (lines: Line[]) => lines.some((l) => l.break.kind === "cluster");

function stickyLines(text: string, size: number, wide: boolean): Line[] {
  const s = PROFILE.sticky;
  return wrap(text, size, (wide ? s.wide : s.size) - 2 * s.padX);
}

function stickyHeight(lines: Line[], size: number): number {
  const s = PROFILE.sticky;
  return Math.max(s.size, 2 * s.padY + size * (PROFILE.lineHeight.note * lines.length + s.tailEms));
}

/** Whether a sticky on its own would be wide. */
function wantsWide(mark: Mark): boolean {
  const size = px(mark.fontSize);
  const square = stickyLines(mark.text, size, false);
  const wide = stickyLines(mark.text, size, true);
  return stickyHeight(wide, size) < stickyHeight(square, size) || (breaksWord(square) && !breaksWord(wide));
}

function sticky(mark: Mark, wide: boolean): Measured {
  const s = PROFILE.sticky;
  const size = px(mark.fontSize);
  const lines = stickyLines(mark.text, size, wide);
  const width = wide ? s.wide : s.size;
  const height = stickyHeight(lines, size);
  return {
    width,
    height,
    content: { x: s.padX, y: s.padY, w: width - 2 * s.padX, h: height - 2 * s.padY },
    fontSize: size,
    lineHeight: PROFILE.lineHeight.note,
    lines,
  };
}

/**
 * The shape's box (design §6, spec "Geometry is compiled"). For each grid width, in increasing
 * order, the candidate is the smallest grid height, at most maxAspect times the width and at
 * least the width over maxAspect rounded up to a multiple of the step, whose content area holds
 * the text wrapped to that area's width: no line wider, and the lines no taller. The box kept is
 * the candidate that breaks no word between grapheme clusters, then has the lowest
 * w × h × (1 + 0.25 × |ln(w / h)|); an equal score keeps the narrower.
 */
function shape(mark: Mark): Measured | undefined {
  const g = PROFILE.shape;
  const size = px(mark.fontSize);
  const kind = mark.kind ?? "SQUARE";
  const step = PROFILE.lineHeight.note * size;
  const score = (w: number, h: number) => w * h * (1 + 0.25 * Math.abs(Math.log(w / h)));
  let best: { w: number; h: number; lines: Line[]; content: Box; broken: boolean; score: number } | undefined;
  for (let w = g.min; w <= g.max; w += g.step) {
    const low = Math.ceil(w / g.maxAspect / g.step) * g.step;
    const wrapped = new Map<number, Line[]>();
    for (let h = g.min; h <= g.max; h += g.step) {
      if (h < low || h > g.maxAspect * w) continue;
      const content = contentBox(kind, w, h);
      let lines = wrapped.get(content.w);
      if (!lines) {
        lines = wrap(mark.text, size, content.w);
        wrapped.set(content.w, lines);
      }
      if (widest(lines) > content.w || lines.length * step > content.h) continue;
      const c = { w, h, lines, content, broken: breaksWord(lines), score: score(w, h) };
      if (!best || (c.broken !== best.broken ? !c.broken : c.score < best.score)) best = c;
      break; // the smallest height of this width is its candidate
    }
  }
  if (!best) return undefined;
  return { width: best.w, height: best.h, content: best.content, fontSize: size, lineHeight: PROFILE.lineHeight.note, lines: best.lines };
}

/** A textbox wraps at maxEms em, or at `limit` when it heads a GRID (see `gridHead`). */
function textbox(mark: Mark, limit?: number): Measured {
  const size = px(mark.fontSize);
  const max = limit ?? PROFILE.textbox.maxEms * size;
  const lines = wrap(mark.text, size, max);
  const wrapped = lines.some((l) => l.break.kind === "soft" || l.break.kind === "cluster");
  const width = wrapped ? max : Math.max(size, Math.ceil(widest(lines)));
  const line = PROFILE.textLine[mark.fontSize];
  const height = line * lines.length;
  return { width, height, content: { x: 0, y: 0, w: width, h: height }, fontSize: size, lineHeight: line / size, lines };
}

function label(text: string, fontSize: string, strokeWidth: string): Measured {
  const l = PROFILE.label;
  const size = px(fontSize);
  const stroke = PROFILE.strokeWidths[strokeWidth];
  const lines = wrap(text, size, Infinity);
  const textWidth = widest(lines);
  const textHeight = lines.length * l.lineHeight * size;
  const width = Math.ceil(textWidth + l.padXEms * size + stroke);
  const height = textHeight + l.padY + stroke;
  return {
    width,
    height,
    content: { x: (l.padXEms * size + stroke) / 2, y: (l.padY + stroke) / 2, w: width - l.padXEms * size - stroke, h: height - l.padY - stroke },
    fontSize: size,
    lineHeight: l.lineHeight,
    lines,
  };
}

/** A section title is one line, its name as written (white space and all). */
const titleWidth = (name: string) => Math.ceil(advance(name, PROFILE.section.titleSize) + PROFILE.section.titlePad);

// ------------------------------------------------------------------ a GRID's heading

/** A GRID's region, by its children, for the textbox written first ("heads the grid"). */
interface GridOf {
  columns: number;
}

/**
 * The width a textbox written first in a GRID wraps at (spec "Layout": it takes a row of its own
 * above the cells, wrapped to the width of the rows below): the widest row of the cells, each
 * row its cells' measured widths and the profile gutter between them, held between 10 and
 * maxEms em. Undefined, so the usual 20 em, when there are no cells or a cell is a section or a
 * group, whose width only layout knows. The 10 em floor and the section/group case are not in
 * the spec or the design doc; they match the Rust compiler's output.
 */
function gridHead(head: Mark, cells: Child[], grid: GridOf, widthOf: (c: Mark) => number | undefined): number | undefined {
  if (cells.length === 0 || cells.some((c) => c.type === "section" || c.type === "group")) return undefined;
  let widest = 0;
  for (let i = 0; i < cells.length; i += grid.columns) {
    const row = cells.slice(i, i + grid.columns) as Mark[];
    let w = PROFILE.spacing.gutter * (row.length - 1);
    for (const c of row) w += widthOf(c) ?? 0;
    widest = Math.max(widest, w);
  }
  const size = px(head.fontSize);
  return Math.min(PROFILE.textbox.maxEms * size, Math.max(10 * size, widest));
}

// ------------------------------------------------------------------ the board, in order

/** Every object, in the board's order: each page, its regions depth first, then its connectors. */
type Item =
  | { kind: "page"; page: Page }
  | { kind: "child"; child: Child; siblings: Child[] }
  | { kind: "connector"; connector: Page["connectors"][number] };

function items(board: Board): Item[] {
  const out: Item[] = [];
  const walk = (children: Child[]) => {
    for (const child of children) {
      out.push({ kind: "child", child, siblings: children });
      if (child.type === "section" || child.type === "group") walk(child.region.children);
    }
  };
  for (const page of board.pages) {
    out.push({ kind: "page", page });
    walk(page.region.children);
    for (const connector of page.connectors) out.push({ kind: "connector", connector });
  }
  return out;
}

const q = (s: string) => JSON.stringify(s);
const LABEL: Record<string, string> = { sticky: "sticky", shape: "shape", textbox: "textbox", section: "section" };

/** Stages R and M of a board that passed stage S. */
export function measureBoard(board: Board, ast: any): Measure {
  const literals = idLiterals(ast);
  const at = (id: string) => literals.get(id)?.[0] ?? { from: -1, to: -1 };
  const limit = (message: string, id: string | undefined, code: string, category: string): Diagnostic => {
    const where = id === undefined ? { from: -1, to: -1 } : at(id);
    return { message, from: where.from, to: where.to, code, category };
  };
  const profile = board.profile;
  const all = items(board);

  // Stage R.
  const errors: Diagnostic[] = [];
  const objects = all.length;
  if (objects > PROFILE.limits.objects) {
    errors.push(
      limit(
        `The board has ${objects} pages, marks, regions and connectors, and ${profile} lays out at most ${PROFILE.limits.objects}. Split it into several boards.`,
        undefined,
        "resource-limit",
        "resource",
      ),
    );
  }
  const tooLong = (what: string, id: string, text: string) => {
    const n = [...text].length;
    if (n > PROFILE.limits.textChars) {
      errors.push(
        limit(
          `${what} ${q(id)}: its text is ${n} characters, and ${profile} lays out at most ${PROFILE.limits.textChars} per text. Split it across several marks.`,
          id,
          "resource-limit",
          "resource",
        ),
      );
    }
  };
  for (const item of all) {
    if (item.kind === "child" && item.child.type !== "section" && item.child.type !== "group") {
      tooLong(item.child.type, item.child.id, item.child.text);
    }
    if (item.kind === "connector" && item.connector.label !== undefined) {
      tooLong("connector", item.connector.id, item.connector.label);
    }
  }
  if (errors.length > 0) return { errors };

  // Stage M.
  const measurement: Measurement = { marks: {}, labels: {}, titles: {} };
  const wideRegions = new Map<Child[], boolean>();
  const regionWide = (siblings: Child[]) => {
    let wide = wideRegions.get(siblings);
    if (wide === undefined) {
      wide = siblings.some((c) => c.type === "sticky" && coverage(c.text, profile) === undefined && wantsWide(c));
      wideRegions.set(siblings, wide);
    }
    return wide;
  };
  // Each region's children, to its region (for a GRID's heading).
  const owner = new Map<Child[], { layout: Board["pages"][number]["region"]["layout"] }>();
  const regions = (r: Board["pages"][number]["region"]) => {
    owner.set(r.children, r);
    for (const c of r.children) if (c.type === "section" || c.type === "group") regions(c.region);
  };
  for (const p of board.pages) regions(p.region);
  const cellWidth = (c: Mark, siblings: Child[]): number | undefined => {
    if (coverage(c.text, profile) !== undefined) return undefined;
    if (c.type === "sticky") return regionWide(siblings) ? PROFILE.sticky.wide : PROFILE.sticky.size;
    if (c.type === "textbox") return textbox(c).width;
    return shape(c)?.width;
  };
  const uncovered = (what: string, id: string, text: string) => {
    const problem = coverage(text, profile);
    if (problem) errors.push(limit(`${what} ${q(id)}: ${problem}`, id, "unsupported-text", "content-limit"));
    return problem !== undefined;
  };
  for (const item of all) {
    if (item.kind === "child") {
      const c = item.child;
      if (c.type === "group") continue;
      if (c.type === "section") {
        if (!uncovered(LABEL.section, c.id, c.name)) measurement.titles[c.id] = titleWidth(c.name);
        continue;
      }
      if (uncovered(LABEL[c.type], c.id, c.text)) continue;
      if (c.type === "sticky") measurement.marks[c.id] = sticky(c, regionWide(item.siblings));
      else if (c.type === "textbox") {
        const layout = owner.get(item.siblings)?.layout;
        const heads = layout?.mode === "GRID" && item.siblings[0] === c;
        const wrapAt = heads
          ? gridHead(c, item.siblings.slice(1), { columns: (layout as { columns: number }).columns }, (k) => cellWidth(k, item.siblings))
          : undefined;
        measurement.marks[c.id] = textbox(c, wrapAt);
      }
      else {
        const m = shape(c);
        if (m) measurement.marks[c.id] = m;
        else {
          const kind = c.kind ?? "SQUARE";
          const g = PROFILE.shape;
          errors.push(
            limit(
              `shape ${q(c.id)}: its text does not fit a ${kind} up to ${g.max}×${g.max} at ${c.fontSize} (${px(c.fontSize)}px). L0187 does not shrink text or change the shape: shorten the text, choose a smaller font-size, or use a textbox.`,
              c.id,
              "shape-overflow",
              "content-limit",
            ),
          );
        }
      }
    }
    if (item.kind === "connector") {
      const c = item.connector;
      if (c.label === undefined || c.label === "" || uncovered("connector", c.id, c.label)) continue;
      measurement.labels[c.id] = label(c.label, c.fontSize, c.strokeWidth);
    }
  }
  return errors.length > 0 ? { errors } : { errors: [], measurement };
}

/** Stages S, R and M: a parsed program to its measurement. */
export async function measured(ast: any): Promise<Measure> {
  const { errors, board } = await semantic(ast);
  if (errors.length > 0 || !board) return { errors };
  return measureBoard(board, ast);
}
