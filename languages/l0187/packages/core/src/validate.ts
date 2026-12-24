// SPDX-License-Identifier: MIT
//
// The independent validator (mirror plan, phase 5): the declared board's obligations checked on a
// positioned candidate. Obligations come only from the semantic board (`semantic(ast)`); geometry
// comes only from the candidate. Nothing here lays out or routes, and nothing reads the
// candidate's report.
//
// Written from docs/l0187-language-design.md §8 "Validator obligations" (each check below is one
// bullet there), spec/spec.md and the shared profile (conformance/profile.json); the report's
// shape from generated/schema.json and the reports in tests/expected.json. Constants are the
// profile's unless the section gives a value (the 8px clearance, the 16px corner, the 8px
// endpoint gap, the cap length). Frames are compared to 1e-6 px; "overlap" is sharing interior.
import { contentBox } from "./measure.js";
import type { Board, Child, Connector, Layout, Mark, Page, Region } from "./semantic.js";
import { PROFILE, advance } from "./text.js";

export type Status = "pass" | "fail" | "unverified";

export interface Check {
  name: string;
  scope: "modeled" | "native-unverified";
  required: boolean;
  status: Status;
  failures?: string[];
}

export interface Verdict {
  accepted: boolean;
  checks: Check[];
}

interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}
interface Pt {
  x: number;
  y: number;
}

const EPS = 1e-6;
const CLEARANCE = 8; // around every leg band, cap box and label
const CORNER_RADIUS = 16; // the plugin's corner at a waypoint, at most a quarter of each run
const ENDPOINT_GAP = 8; // FigJam's gap between an end leg and its mark
const capLength = (stroke: number) => Math.max(16, 5 * stroke);

const px = (fontSize: string) => PROFILE.fontSizes[fontSize];
const stroke = (w: string | undefined) => PROFILE.strokeWidths[w ?? "THIN"];
const q = (s: string) => JSON.stringify(s);
const bottom = (r: Rect) => r.y + r.h;
const right = (r: Rect) => r.x + r.w;
const gapX = (a: Rect, b: Rect) => Math.max(b.x - right(a), a.x - right(b));
const gapY = (a: Rect, b: Rect) => Math.max(b.y - bottom(a), a.y - bottom(b));
/** Whether two rectangles share interior (touching edges do not). */
const overlaps = (a: Rect, b: Rect) => gapX(a, b) < -EPS && gapY(a, b) < -EPS;
const inside = (a: Rect, b: Rect, inset = 0) =>
  a.x >= b.x + inset - EPS && a.y >= b.y + inset - EPS && right(a) <= right(b) - inset + EPS && bottom(a) <= bottom(b) - inset + EPS;
const grow = (r: Rect, d: number): Rect => ({ x: r.x - d, y: r.y - d, w: r.w + 2 * d, h: r.h + 2 * d });
const box = (n: any): Rect => ({ x: n.x, y: n.y, w: n.width, h: n.height });
const near = (a: number, b: number) => Math.abs(a - b) <= EPS;

// ------------------------------------------------------------------ the declared board

interface Declared {
  mark: Mark;
  section?: string; // the section it is in, through any groups
  groups: string[]; // the groups it is in, innermost last
}

interface DeclaredPage {
  page: Page;
  marks: Map<string, Declared>;
  sections: Map<string, { section: Child & { type: "section" }; groups: string[] }>;
  groups: Map<string, { members: Set<string>; parent?: string; section?: string }>;
  regions: { owner: string; layout: Layout; children: Child[] }[];
}

function declare(page: Page): DeclaredPage {
  const d: DeclaredPage = { page, marks: new Map(), sections: new Map(), groups: new Map(), regions: [] };
  const walk = (region: Region, owner: string, section: string | undefined, groups: string[]) => {
    d.regions.push({ owner, layout: region.layout, children: region.children });
    for (const c of region.children) {
      for (const g of groups) d.groups.get(g)!.members.add(c.id);
      if (c.type === "section") {
        d.sections.set(c.id, { section: c, groups });
        walk(c.region, c.id, c.id, groups);
      } else if (c.type === "group") {
        d.groups.set(c.id, { members: new Set(), parent: groups[groups.length - 1], section });
        walk(c.region, c.id, section, [...groups, c.id]);
      } else d.marks.set(c.id, { mark: c, section, groups });
    }
  };
  walk(page.region, page.id, undefined, []);
  return d;
}

// ------------------------------------------------------------------ the candidate's page

interface CandidatePage {
  page: any;
  marks: Map<string, { node: any; section?: any }>;
  sections: Map<string, any>;
  groups: Map<string, any>;
  connectors: any[];
  extra: string[]; // nodes that are not marks, sections or connectors, or are repeated
}

function collect(page: any): CandidatePage {
  const c: CandidatePage = { page, marks: new Map(), sections: new Map(), groups: new Map(), connectors: [], extra: [] };
  const seen = new Set<string>();
  const once = (n: any) => {
    if (seen.has(n?.id)) c.extra.push(`${q(String(n?.id))} appears more than once`);
    seen.add(n?.id);
  };
  for (const n of page.nodes ?? []) {
    once(n);
    if (n.type === "section") {
      c.sections.set(n.id, n);
      for (const m of n.nodes ?? []) {
        once(m);
        if (["sticky", "shape", "text"].includes(m.type)) c.marks.set(m.id, { node: m, section: n });
        else c.extra.push(`section ${q(n.id)} holds a ${m.type} ${q(String(m.id))}`);
      }
    } else if (n.type === "connector") c.connectors.push(n);
    else if (["sticky", "shape", "text"].includes(n.type)) c.marks.set(n.id, { node: n });
    else c.extra.push(`a ${n.type} node ${q(String(n.id))}`);
  }
  for (const g of page.groups ?? []) c.groups.set(g.id, g);
  return c;
}

/** A section's extent: its box grown upwards by the title band and its gap. */
const sectionBlock = (s: any): Rect => {
  const up = PROFILE.section.titleBand + PROFILE.section.titleGap;
  return { x: s.x, y: s.y - up, w: s.width, h: s.height + up };
};

/** A placeable child's layout extent: a mark's box, a section's block, a group's frame. */
function extent(c: Child, cand: CandidatePage): Rect | undefined {
  if (c.type === "section") {
    const s = cand.sections.get(c.id);
    return s && sectionBlock(s);
  }
  if (c.type === "group") return cand.groups.get(c.id)?.frame;
  const m = cand.marks.get(c.id);
  return m && box(m.node);
}

// ------------------------------------------------------------------ checks

type Fail = (message: string) => void;

const NODE_TYPE: Record<string, string> = { sticky: "sticky", shape: "shape", textbox: "text" };
const lineStyle = (s: string) => (s === "DASHED" ? "dashed" : undefined);

function preservation(declared: Board, candidate: any, fail: Fail) {
  // The board's title and page-navigation settings (follow-up for the Rust).
  for (const [field, want] of [
    ["title", declared.title],
    ["showPageTabs", declared.showPageTabs],
    ["showPageMenu", declared.showPageMenu],
  ] as const)
    if (candidate?.[field] !== want) fail(`board ${field}: declared ${q(String(want))}, candidate ${q(String(candidate?.[field]))}`);
  const pages: any[] = Array.isArray(candidate?.pages) ? candidate.pages : [];
  const want = declared.pages.map((p) => p.id).join(", ");
  const got = pages.map((p) => p?.id).join(", ");
  if (want !== got) fail(`pages: declared [${want}], candidate [${got}]`);
  declared.pages.forEach((dp, i) => {
    const p = pages[i];
    if (!p || p.id !== dp.id) return;
    if (p.name !== dp.name) fail(`page ${q(dp.id)} name: declared ${q(dp.name)}, candidate ${q(p.name)}`);
    const d = declare(dp);
    const c = collect(p);
    for (const e of c.extra) fail(`page ${q(dp.id)}: ${e}`);
    // Marks: each declared mark once, with its content and presentation, in its section.
    for (const [id, { mark, section }] of d.marks) {
      const got = c.marks.get(id);
      if (!got) {
        fail(`${mark.type} ${q(id)} is missing`);
        continue;
      }
      const n = got.node;
      const props: [string, unknown, unknown][] = [
        ["type", NODE_TYPE[mark.type], n.type],
        ["text", mark.text, n.text],
        ["fontSize", px(mark.fontSize), n.fontSize],
        ["opacity", mark.opacity, n.opacity],
        ["fill", mark.fill, n.fill],
      ];
      if (mark.type === "shape") props.push(["shapeType", mark.kind ?? "SQUARE", n.shapeType], ["stroke", mark.stroke, n.stroke]);
      props.push(["color", mark.color, n.color]);
      for (const [f, w, g] of props) if (w !== g) fail(`${mark.type} ${q(id)} ${f}: declared ${q(String(w))}, candidate ${q(String(g))}`);
      if (got.section?.id !== section)
        fail(`${mark.type} ${q(id)} is ${section ? `declared in section ${q(section)}` : "declared outside every section"}, but the candidate has it ${got.section ? `in section ${q(got.section.id)}` : "outside every section"}`);
    }
    for (const id of c.marks.keys()) if (!d.marks.has(id)) fail(`page ${q(dp.id)}: an undeclared mark ${q(id)}`);
    // Sections.
    for (const [id, { section }] of d.sections) {
      const s = c.sections.get(id);
      if (!s) {
        fail(`section ${q(id)} is missing`);
        continue;
      }
      if (section.name !== s.name) fail(`section ${q(id)} name: declared ${q(section.name)}, candidate ${q(s.name)}`);
    }
    for (const id of c.sections.keys()) if (!d.sections.has(id)) fail(`page ${q(dp.id)}: an undeclared section ${q(id)}`);
    // Groups: lowered away, each with its members and a frame that holds them.
    for (const [id, g] of d.groups) {
      const lowered = c.groups.get(id);
      if (!lowered) {
        fail(`group ${q(id)} is missing from page ${q(dp.id)}'s groups`);
        continue;
      }
      // exactly its descendants, depth first
      const want = [...g.members];
      const got: string[] = Array.isArray(lowered.members) ? lowered.members : [];
      if (want.join("\u0000") !== got.join("\u0000"))
        fail(`group ${q(id)} members: declared [${want.map(q).join(", ")}], candidate [${got.map(q).join(", ")}]`);
      const frame: Rect = lowered.frame;
      if (!frame) continue;
      for (const m of g.members) {
        const r = c.marks.has(m)
          ? box(c.marks.get(m)!.node)
          : c.sections.has(m)
            ? sectionBlock(c.sections.get(m))
            : c.groups.get(m)?.frame;
        if (r && !inside(r, frame)) fail(`${q(m)} lies outside its group ${q(id)}'s frame`);
      }
    }
    for (const id of c.groups.keys()) if (!d.groups.has(id)) fail(`page ${q(dp.id)}: an undeclared group ${q(id)}`);
    // Connectors: each declared one once, with its endpoints and presentation.
    const conns = new Map<string, any>();
    for (const k of c.connectors) conns.set(k.id, k);
    for (const k of dp.connectors) {
      const got = conns.get(k.id);
      if (!got) {
        fail(`connector ${q(k.id)} is missing`);
        continue;
      }
      const props: [string, unknown, unknown][] = [
        ["from", k.from, got.from],
        ["to", k.to, got.to],
        ["label", k.label === "" ? undefined : k.label, got.label],
        ["lineStyle", lineStyle(k.lineStyle), got.lineStyle],
        ["fromCap", k.fromCap, got.fromCap],
        ["toCap", k.toCap, got.toCap],
      ];
      for (const [f, w, g] of props) if (w !== g) fail(`connector ${q(k.id)} ${f}: declared ${q(String(w))}, candidate ${q(String(g))}`);
    }
    for (const id of conns.keys()) if (!dp.connectors.some((k) => k.id === id)) fail(`page ${q(dp.id)}: an undeclared connector ${q(id)}`);
  });
}

const finite = (v: unknown) => typeof v === "number" && Number.isFinite(v);
const whole = (v: unknown) => finite(v) && Number.isInteger(v);

function geometry(declared: Board, candidate: any, fail: Fail) {
  for (const p of candidate?.pages ?? []) {
    // finite and not negative: an empty page is 0 × 0
    if (!finite(p.width) || !finite(p.height) || p.width < 0 || p.height < 0)
      fail(`page ${q(p.id)}: its size ${p.width}×${p.height} is not finite and non-negative`);
    const page: Rect = { x: 0, y: 0, w: p.width, h: p.height };
    const held = (what: string, r: Rect) => {
      if (![r.x, r.y, r.w, r.h].every(finite)) fail(`${what}: a coordinate is not finite`);
      else if (!inside(r, page)) fail(`${what} lies outside page ${q(p.id)}, ${p.width}×${p.height}`);
    };
    const node = (what: string, n: any) => {
      if (![n.x, n.y, n.width, n.height].every(whole)) fail(`${what}: its box is not finite whole pixels`);
      else if (!(n.width > 0 && n.height > 0)) fail(`${what}: its box ${n.width}×${n.height} is not positive`);
      else held(what, box(n));
    };
    const c = collect(p);
    for (const { node: n } of c.marks.values()) node(`${n.type} ${q(n.id)}`, n);
    for (const s of c.sections.values()) {
      node(`section ${q(s.id)}`, s);
      if (s.titleFrame) held(`section ${q(s.id)}'s title band`, s.titleFrame);
      else fail(`section ${q(s.id)} has no title band`);
    }
    // A connector's node is its route and its label box.
    for (const k of c.connectors) {
      const what = `connector ${q(k.id)}`;
      const route: Pt[] = Array.isArray(k.route) ? k.route : [];
      if (route.length < 2) fail(`${what}: a route of ${route.length} points`);
      for (const pt of route)
        if (!finite(pt?.x) || !finite(pt?.y)) fail(`${what}: a route point is not finite`);
        else if (pt.x < -EPS || pt.y < -EPS || pt.x > p.width + EPS || pt.y > p.height + EPS) fail(`${what}: its route leaves page ${q(p.id)}`);
      if (k.labelBox) held(`${what}'s label box`, k.labelBox);
    }
  }
  void declared;
}

/** Lines re-join to the text, each break of its kind; a message, or undefined. */
function rejoins(text: string, lines: any[]): string | undefined {
  if (!Array.isArray(lines) || lines.length === 0) return "it has no lines";
  let joined = "";
  for (const [i, l] of lines.entries()) {
    const kind = l?.break?.kind;
    const last = i === lines.length - 1;
    if (typeof l?.text !== "string") return `line ${i + 1} has no text`;
    if (/[\n\r\u2028\u2029\u000b\u000c\u0085]/u.test(l.text)) return `line ${i + 1} holds a line break`;
    if (last !== (kind === "end")) return `line ${i + 1} ends with a ${kind} break`;
    const bt: string = l.break.text ?? "";
    if (kind === "hard" && !/^(\r\n|\n|\r)$/.test(bt)) return `line ${i + 1}'s hard break is not a newline`;
    if ((kind === "soft" || kind === "end") && !/^[\p{White_Space}]*$/u.test(bt)) return `line ${i + 1}'s ${kind} break is not white space`;
    if ((kind === "soft" || kind === "end") && /[\n\r]/.test(bt)) return `line ${i + 1}'s ${kind} break holds a newline`;
    if (kind === "cluster" && bt !== "") return `line ${i + 1}'s cluster break has text`;
    joined += l.text + bt;
  }
  return joined === text ? undefined : `its lines join to ${q(joined)}, not its text ${q(text)}`;
}

function textFit(declared: Board, candidate: any, fail: Fail) {
  const s = PROFILE.sticky;
  for (const p of candidate?.pages ?? []) {
    const c = collect(p);
    for (const { node: n } of c.marks.values()) {
      const what = `${n.type} ${q(n.id)}`;
      const size = n.fontSize;
      if (!Object.values(PROFILE.fontSizes).includes(size)) {
        fail(`${what}: font size ${size} is not a preset`);
        continue;
      }
      const broken = rejoins(String(n.text), n.lines);
      if (broken) {
        fail(`${what}: ${broken}`);
        continue;
      }
      const lines: any[] = n.lines;
      // The content box, from the mark's own box.
      let want: Rect;
      let lineHeight: number;
      if (n.type === "sticky") {
        if (n.width !== s.size && n.width !== s.wide) fail(`${what}: a sticky is ${s.size} or ${s.wide} wide, not ${n.width}`);
        want = { x: s.padX, y: s.padY, w: n.width - 2 * s.padX, h: n.height - 2 * s.padY };
        lineHeight = PROFILE.lineHeight.note;
        const grown = Math.max(s.size, 2 * s.padY + size * (PROFILE.lineHeight.note * lines.length + s.tailEms));
        if (!near(n.height, grown)) fail(`${what}: FigJam grows a sticky with ${lines.length} line(s) to ${grown}, not ${n.height}`);
      } else if (n.type === "shape") {
        want = contentBox(n.shapeType, n.width, n.height);
        lineHeight = PROFILE.lineHeight.note;
      } else {
        want = { x: 0, y: 0, w: n.width, h: n.height };
        const tag = Object.keys(PROFILE.fontSizes).find((k) => PROFILE.fontSizes[k] === size)!;
        lineHeight = PROFILE.textLine[tag] / size;
      }
      const got: Rect = n.content;
      if (!got || !near(got.x, want.x) || !near(got.y, want.y) || !near(got.w, want.w) || !near(got.h, want.h))
        fail(`${what}: its content box ${JSON.stringify(got)} is not its ${n.type === "shape" ? n.shapeType : n.type} text area ${JSON.stringify(want)}`);
      if (!finite(n.lineHeight) || !near(n.lineHeight, lineHeight)) fail(`${what}: line height ${n.lineHeight}, not ${lineHeight}`);
      for (const [i, l] of lines.entries()) {
        const w = advance(l.text, size);
        if (w > want.w + EPS) fail(`${what}: line ${i + 1} ${q(l.text)} is ${w} wide, wider than its text area (${want.w})`);
      }
      const tall = lines.length * lineHeight * size;
      if (tall > want.h + EPS) fail(`${what}: ${lines.length} lines are ${tall} tall, taller than its text area (${want.h})`);
    }
    for (const sec of c.sections.values()) {
      const t = sec.titleFrame;
      const need = Math.ceil(advance(String(sec.name), PROFILE.section.titleSize) + PROFILE.section.titlePad);
      if (t && t.w + EPS < need) fail(`section ${q(sec.id)}: its title band is ${t.w} wide, and its name needs ${need}`);
    }
    for (const k of c.connectors) {
      if (k.label === undefined) continue;
      const what = `connector ${q(k.id)}'s label`;
      const broken = rejoins(String(k.label), k.labelLines);
      if (broken) {
        fail(`${what}: ${broken}`);
        continue;
      }
      // (the box's size from its lines is the labels check's)
    }
  }
}

function regionsOf(declared: Board, candidate: any, each: (d: DeclaredPage, c: CandidatePage) => void) {
  for (const dp of declared.pages) {
    const p = (candidate?.pages ?? []).find((x: any) => x?.id === dp.id);
    if (p) each(declare(dp), collect(p));
  }
}

function peerClearance(declared: Board, candidate: any, fail: Fail) {
  const gutter = PROFILE.spacing.gutter;
  regionsOf(declared, candidate, (d, c) => {
    for (const r of d.regions) {
      const kids = r.children.map((k) => ({ k, e: extent(k, c) })).filter((x): x is { k: Child; e: Rect } => !!x.e);
      for (let i = 0; i < kids.length; i++)
        for (let j = i + 1; j < kids.length; j++) {
          const a = kids[i];
          const b = kids[j];
          if (gapX(a.e, b.e) < gutter - EPS && gapY(a.e, b.e) < gutter - EPS)
            fail(`${a.k.type} ${q(a.k.id)} and ${b.k.type} ${q(b.k.id)} in ${q(r.owner)} are closer than the gutter (${gutter}) on both axes`);
        }
    }
  });
}

function containment(declared: Board, candidate: any, fail: Fail) {
  const sp = PROFILE.section;
  regionsOf(declared, candidate, (d, c) => {
    for (const [id] of d.sections) {
      const s = c.sections.get(id);
      if (!s) continue;
      const border = box(s);
      const t = s.titleFrame;
      if (t && bottom(t) > s.y + EPS) fail(`section ${q(id)}: its title band ${JSON.stringify(t)} is not above its top border (${s.y})`);
      if (t && (t.x < s.x - EPS || right(t) > right(border) + EPS)) fail(`section ${q(id)}: its title band ${JSON.stringify(t)} is not within its left and right edges`);
      // its children's extents, inside its box inset by the padding
      for (const k of d.regions.find((r) => r.owner === id)?.children ?? []) {
        const e = extent(k, c);
        if (e && !inside(e, border, sp.padding)) fail(`${k.type} ${q(k.id)} is not inside section ${q(id)}'s box inset by ${sp.padding}`);
      }
    }
    // A group's children inside its frame.
    for (const r of d.regions) {
      const g = d.groups.get(r.owner);
      const f: Rect | undefined = g && c.groups.get(r.owner)?.frame;
      if (!f) continue;
      for (const k of r.children) {
        const e = extent(k, c);
        if (e && !inside(e, f)) fail(`${k.type} ${q(k.id)} is not inside group ${q(r.owner)}'s frame`);
      }
    }
  });
}

function order(declared: Board, candidate: any, fail: Fail) {
  const g = PROFILE.spacing.gutter;
  regionsOf(declared, candidate, (d, c) => {
    for (const r of d.regions) {
      const kids = r.children.map((k) => ({ k, e: extent(k, c) }));
      if (kids.some((x) => !x.e)) continue; // preservation reports the missing child
      const e = (i: number) => kids[i].e!;
      const name = (i: number) => q(kids[i].k.id);
      const mode = r.layout.mode;
      if (mode === "ROW" || mode === "COLUMN") {
        for (let i = 0; i + 1 < kids.length; i++) {
          const ok = mode === "ROW" ? right(e(i)) <= e(i + 1).x + EPS : bottom(e(i)) <= e(i + 1).y + EPS;
          if (!ok) fail(`${q(r.owner)} is a ${mode}: ${name(i)} must ${mode === "ROW" ? "end left of" : "end above"} ${name(i + 1)}`);
        }
      } else if (r.layout.mode === "GRID") {
        const cols = r.layout.columns;
        let cells = kids.map((_, i) => i);
        if (kids.length > 1 && kids[0].k.type === "textbox") {
          cells = cells.slice(1);
          for (const i of cells)
            if (bottom(e(0)) > e(i).y + EPS) fail(`${q(r.owner)}'s heading ${name(0)} must be a row of its own above ${name(i)}`);
        }
        for (let n = 0; n < cells.length; n++) {
          const row = Math.floor(n / cols);
          if (n % cols !== cols - 1 && n + 1 < cells.length && right(e(cells[n])) > e(cells[n + 1]).x + EPS)
            fail(`${q(r.owner)} is a GRID: ${name(cells[n])} must end left of ${name(cells[n + 1])} in row ${row + 1}`);
          for (let m = (row + 1) * cols; m < Math.min((row + 2) * cols, cells.length); m++)
            if (bottom(e(cells[n])) > e(cells[m]).y + EPS)
              fail(`${q(r.owner)} is a GRID: ${name(cells[n])} in row ${row + 1} must end above ${name(cells[m])} in row ${row + 2}`);
        }
      } else if (r.layout.mode === "FLOW") {
        const dir = r.layout.direction;
        const index = new Map(kids.map((x, i) => [x.k.id, i]));
        for (const [i, x] of kids.entries())
          for (const b of x.k.before ?? []) {
            const j = index.get(b);
            if (j === undefined) continue;
            const A = e(i);
            const B = e(j);
            const ok =
              dir === "RIGHT" ? right(A) + g <= B.x + EPS : dir === "LEFT" ? right(B) + g <= A.x + EPS : dir === "DOWN" ? bottom(A) + g <= B.y + EPS : bottom(B) + g <= A.y + EPS;
            if (!ok) fail(`${name(i)} is before ${q(b)} in ${q(r.owner)}, a FLOW ${dir}, but does not precede it by the gutter`);
          }
      }
    }
  });
}

// ------------------------------------------------------------------ connectors

const SIDES = ["TOP", "RIGHT", "BOTTOM", "LEFT"];
const magnet = (n: any, side: string): Pt =>
  side === "TOP"
    ? { x: n.x + n.width / 2, y: n.y }
    : side === "BOTTOM"
      ? { x: n.x + n.width / 2, y: n.y + n.height }
      : side === "LEFT"
        ? { x: n.x, y: n.y + n.height / 2 }
        : { x: n.x + n.width, y: n.y + n.height / 2 };
const centre = (n: any): Pt => ({ x: n.x + n.width / 2, y: n.y + n.height / 2 });
const samePt = (a: Pt, b: Pt) => near(a.x, b.x) && near(a.y, b.y);
const len = (a: Pt, b: Pt) => Math.hypot(b.x - a.x, b.y - a.y);
const unit = (a: Pt, b: Pt): Pt => {
  const l = len(a, b) || 1;
  return { x: (b.x - a.x) / l, y: (b.y - a.y) / l };
};
/** A leg's band: the segment's bounding box widened by half the stroke and the clearance. */
const band = (a: Pt, b: Pt, sw: number, clear: number): Rect =>
  grow({ x: Math.min(a.x, b.x), y: Math.min(a.y, b.y), w: Math.abs(b.x - a.x), h: Math.abs(b.y - a.y) }, sw / 2 + clear);
/** Whether segment a–b, widened by `d`, meets rectangle r's interior (exact for any direction). */
function segmentMeets(a: Pt, b: Pt, d: number, r: Rect): boolean {
  const R = grow(r, d);
  // Liang–Barsky clip of the segment against R, strictly inside.
  let t0 = 0;
  let t1 = 1;
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  for (const [p, qq] of [
    [-dx, a.x - R.x],
    [dx, right(R) - a.x],
    [-dy, a.y - R.y],
    [dy, bottom(R) - a.y],
  ]) {
    if (Math.abs(p) < EPS) {
      if (qq <= EPS) return false;
      continue;
    }
    const t = qq / p;
    if (p < 0) t0 = Math.max(t0, t);
    else t1 = Math.min(t1, t);
    if (t0 >= t1 - EPS) return false;
  }
  return true;
}

/** Where FigJam draws a leg: the plugin's rounded corners at waypoints, the endpoint gap at nodes. */
function drawnLeg(route: Pt[], i: number, ends: [any, any]): [Pt, Pt] {
  const legs = route.length - 1;
  const anchor = (k: number) => (k === 0 ? centre(ends[0]) : k === legs ? centre(ends[1]) : route[k]);
  const radius = (k: number) => {
    // the corner at waypoint k (0 < k < legs)
    const din = unit(route[k - 1], route[k]);
    const dout = unit(route[k], route[k + 1]);
    if (Math.abs(din.x * dout.y - din.y * dout.x) < 1e-6) return 0;
    const prev = anchor(k - 1);
    const next = anchor(k + 1);
    const runIn = Math.abs((route[k].x - prev.x) * din.x + (route[k].y - prev.y) * din.y);
    const runOut = Math.abs((next.x - route[k].x) * dout.x + (next.y - route[k].y) * dout.y);
    const r = Math.min(CORNER_RADIUS, runIn / 4, runOut / 4);
    return r < 1 ? 0 : r;
  };
  const a = route[i];
  const b = route[i + 1];
  const u = unit(a, b);
  const start = i === 0 ? ENDPOINT_GAP : radius(i);
  const end = i + 1 === legs ? ENDPOINT_GAP : radius(i + 1);
  return [
    { x: a.x + u.x * start, y: a.y + u.y * start },
    { x: b.x - u.x * end, y: b.y - u.y * end },
  ];
}

/** The legs of every connector on a page, for the checks between connectors. */
interface Leg {
  k: any;
  i: number;
  last: boolean;
  a: Pt;
  b: Pt;
}
function legsOf(c: CandidatePage): Leg[] {
  const out: Leg[] = [];
  for (const k of c.connectors) {
    const r: Pt[] = k.route;
    if (!Array.isArray(r) || !r.every((pt) => finite(pt?.x) && finite(pt?.y))) continue;
    for (let i = 0; i + 1 < r.length; i++) out.push({ k, i, last: i + 2 === r.length, a: r[i], b: r[i + 1] });
  }
  return out;
}

/** How far two legs run along one another: collinear, the length they share. */
function sharedRun(p: Leg, o: Leg): number {
  const u = unit(p.a, p.b);
  const cross = (v: Pt) => (v.x - p.a.x) * u.y - (v.y - p.a.y) * u.x;
  if (Math.abs(cross(o.a)) > EPS || Math.abs(cross(o.b)) > EPS) return 0;
  const t = (v: Pt) => (v.x - p.a.x) * u.x + (v.y - p.a.y) * u.y;
  const [p0, p1] = [0, len(p.a, p.b)];
  const [o0, o1] = [Math.min(t(o.a), t(o.b)), Math.max(t(o.a), t(o.b))];
  return Math.min(p1, o1) - Math.max(p0, o0);
}

/**
 * A capped end's cap box, always axis-aligned: the bounding box of the route's end point and the
 * point L = max(16, 5 × stroke) back along its leg, widened by L / 2 on both sides across the
 * leg's dominant axis (the one it moves further along, horizontal on a tie). The caller grows it
 * by the clearance.
 */
export function capBox(end: Pt, toward: Pt, sw: number): Rect {
  const l = capLength(sw);
  const u = unit(end, toward);
  const back = { x: end.x + u.x * l, y: end.y + u.y * l };
  const r: Rect = { x: Math.min(end.x, back.x), y: Math.min(end.y, back.y), w: Math.abs(back.x - end.x), h: Math.abs(back.y - end.y) };
  const horizontal = Math.abs(toward.x - end.x) >= Math.abs(toward.y - end.y);
  return horizontal ? { x: r.x, y: r.y - l / 2, w: r.w, h: r.h + l } : { x: r.x - l / 2, y: r.y, w: r.w + l, h: r.h };
}

function routes(declared: Board, candidate: any, fail: Fail) {
  for (const p of candidate?.pages ?? []) {
    const c = collect(p);
    const leaving = new Map<string, string[]>();
    const arriving = new Map<string, string[]>();
    const titles = [...c.sections.values()].filter((s) => s.titleFrame).map((s) => ({ id: s.id, r: s.titleFrame as Rect }));
    for (const k of c.connectors) {
      const what = `connector ${q(k.id)}`;
      const a = c.marks.get(k.from)?.node;
      const b = c.marks.get(k.to)?.node;
      if (!a || !b) continue; // preservation
      const route: Pt[] = k.route;
      if (!Array.isArray(route) || route.length < 2 || !route.every((pt) => finite(pt?.x) && finite(pt?.y))) {
        fail(`${what}: no usable route`);
        continue;
      }
      if (!SIDES.includes(k.fromSide) || !SIDES.includes(k.toSide)) {
        fail(`${what}: sides ${k.fromSide}/${k.toSide}`);
        continue;
      }
      // From the fromSide magnet to the toSide magnet, the waypoints its interior points.
      const way: Pt[] = Array.isArray(k.waypoints) ? k.waypoints : [];
      const full = [magnet(a, k.fromSide), ...way, magnet(b, k.toSide)];
      if (full.length !== route.length || !full.every((pt, i) => samePt(pt, route[i])))
        fail(`${what}: its route is not its ${k.fromSide} magnet on ${q(k.from)}, its waypoints and its ${k.toSide} magnet on ${q(k.to)}`);
      const legs = route.length - 1;
      const key = (id: string, side: string) => `${id} ${side}`;
      (leaving.get(key(k.from, k.fromSide)) ?? leaving.set(key(k.from, k.fromSide), []).get(key(k.from, k.fromSide))!).push(k.id);
      (arriving.get(key(k.to, k.toSide)) ?? arriving.set(key(k.to, k.toSide), []).get(key(k.to, k.toSide))!).push(k.id);
      const sw = k.strokeWidth;
      for (let i = 0; i < legs; i++) {
        const [p0, p1] = [route[i], route[i + 1]];
        // The first leg may meet its start mark and the last its end mark, but not pass through
        // it; every other band overlaps no mark, the connector's own ends included.
        const meets = new Set<string>();
        if (i === 0) meets.add(k.from);
        if (i === legs - 1) meets.add(k.to);
        for (const { node: m } of c.marks.values())
          if (meets.has(m.id)) {
            if (segmentMeets(p0, p1, 0, box(m))) fail(`${what}: leg ${i} passes through the interior of ${q(m.id)}, the mark it ends at`);
          } else if (segmentMeets(p0, p1, sw / 2 + CLEARANCE, box(m))) fail(`${what}: leg ${i}'s band overlaps ${m.type} ${q(m.id)}`);
        for (const t of titles) if (segmentMeets(p0, p1, sw / 2 + CLEARANCE, t.r)) fail(`${what}: leg ${i}'s band overlaps section ${q(t.id)}'s title band`);
      }
      // Each capped end's cap box, with the clearance, overlaps no other mark.
      const caps: [string, Pt, Pt, any][] = [
        [k.fromCap, route[0], route[1], a],
        [k.toCap, route[legs], route[legs - 1], b],
      ];
      for (const [cap, end, toward, own] of caps) {
        if (cap === "NONE") continue;
        const r = grow(capBox(end, toward, sw), CLEARANCE);
        for (const { node: m } of c.marks.values())
          if (m.id !== own.id && overlaps(r, box(m))) fail(`${what}: its ${cap} cap at ${q(own.id)} comes within ${CLEARANCE}px of ${m.type} ${q(m.id)}`);
      }
    }
    // A magnet is used one way: no connector arrives where another leaves.
    for (const [m, out] of leaving) {
      const inn = arriving.get(m) ?? [];
      if (inn.some((x) => out.some((y) => y !== x))) fail(`${out.map(q).join(", ")} leave(s) ${m.replace(" ", "'s ")} magnet, where ${inn.map(q).join(", ")} arrive(s)`);
    }
    // Two connectors never run along one another for more than a pixel, but on the shared first
    // legs of a fan-out (one magnet left) or the last legs of a fan-in (one magnet reached).
    const all = legsOf(c);
    for (let i = 0; i < all.length; i++)
      for (let j = i + 1; j < all.length; j++) {
        const [x, y] = [all[i], all[j]];
        if (x.k === y.k) continue;
        const axis = (l: Leg) => near(l.a.x, l.b.x) || near(l.a.y, l.b.y);
        if (!axis(x) || !axis(y)) continue;
        const run = sharedRun(x, y);
        if (run <= 1 + EPS) continue;
        const fanOut = x.i === 0 && y.i === 0 && x.k.from === y.k.from && x.k.fromSide === y.k.fromSide;
        const fanIn = x.last && y.last && x.k.to === y.k.to && x.k.toSide === y.k.toSide;
        if (!fanOut && !fanIn) fail(`connectors ${q(x.k.id)} (leg ${x.i}) and ${q(y.k.id)} (leg ${y.i}) run along one another for ${run}px`);
      }
  }
  void declared;
}

function labels(declared: Board, candidate: any, fail: Fail) {
  const l = PROFILE.label;
  for (const p of candidate?.pages ?? []) {
    const c = collect(p);
    const all = legsOf(c);
    const boxes: { id: string; r: Rect }[] = c.connectors.filter((k) => k.label !== undefined && k.labelBox).map((k) => ({ id: k.id, r: k.labelBox }));
    for (const k of c.connectors) {
      const what = `connector ${q(k.id)}`;
      const route: Pt[] = k.route;
      const a = c.marks.get(k.from)?.node;
      const b = c.marks.get(k.to)?.node;
      if (k.label === undefined) {
        if (k.labelBox) fail(`${what} has a label box but no label`);
        continue;
      }
      const r: Rect | undefined = k.labelBox;
      if (!r) {
        fail(`${what}: its label ${q(k.label)} has no box`);
        continue;
      }
      if (!a || !b || !Array.isArray(route) || route.length < 2 || !route.every((pt) => finite(pt?.x) && finite(pt?.y))) continue;
      const legs = route.length - 1;
      const leg = Math.floor((legs - 1) / 2);
      if (k.labelLeg !== leg) fail(`${what}: its label is on leg ${k.labelLeg}, not leg ${leg} of ${legs}`);
      // Centred on that leg's midpoint as the plugin draws it.
      const [s, e] = drawnLeg(route, leg, [a, b]);
      const mid = { x: (s.x + e.x) / 2, y: (s.y + e.y) / 2 };
      if (!near(r.x + r.w / 2, mid.x) || !near(r.y + r.h / 2, mid.y))
        fail(`${what}: its label box is centred at (${r.x + r.w / 2}, ${r.y + r.h / 2}), not its leg's midpoint (${mid.x}, ${mid.y})`);
      // Its size: the widest line rounded up plus the padding and stroke; the lines' height
      // rounded up plus the padding and stroke.
      const lines: any[] = Array.isArray(k.labelLines) ? k.labelLines : [];
      const size = k.fontSize;
      const w = Math.ceil(Math.max(0, ...lines.map((x) => advance(String(x?.text ?? ""), size)))) + l.padXEms * size + k.strokeWidth;
      const h = Math.ceil(lines.length * l.lineHeight * size) + l.padY + k.strokeWidth;
      if (!near(r.w, w) || !near(r.h, h)) fail(`${what}: its label box is ${r.w}×${r.h}, not ${w}×${h}`);
      // Grown by the clearance: no mark, no section title, no other connector's band, no other label.
      const clear = grow(r, CLEARANCE);
      for (const { node: m } of c.marks.values()) if (overlaps(clear, box(m))) fail(`${what}: its label comes within ${CLEARANCE}px of ${m.type} ${q(m.id)}`);
      for (const sec of c.sections.values()) if (sec.titleFrame && overlaps(clear, sec.titleFrame)) fail(`${what}: its label comes within ${CLEARANCE}px of section ${q(sec.id)}'s title band`);
      for (const o of all) if (o.k !== k && segmentMeets(o.a, o.b, o.k.strokeWidth / 2 + CLEARANCE, clear)) fail(`${what}: its label meets connector ${q(o.k.id)}'s band (leg ${o.i})`);
      for (const o of boxes) if (o.id !== k.id && overlaps(clear, o.r)) fail(`${what}: its label comes within ${CLEARANCE}px of connector ${q(o.id)}'s label`);
    }
  }
  void declared;
}

// ------------------------------------------------------------------ the report

const NATIVE: Check[] = [
  {
    name: "native-text-fit",
    scope: "native-unverified",
    required: false,
    status: "unverified",
    failures: ["FigJam lays out the text in shapes itself; the model's text areas are calibrated bounds, not observations"],
  },
  {
    name: "native-labels",
    scope: "native-unverified",
    required: false,
    status: "unverified",
    failures: ["FigJam places a connector's label on its leg itself; the plugin's rule is modeled, not observed"],
  },
];

const CHECKS: [string, (d: Board, c: any, fail: Fail) => void][] = [
  ["preservation", preservation],
  ["geometry", geometry],
  ["text-fit", textFit],
  ["peer-clearance", peerClearance],
  ["containment", containment],
  ["order", order],
  ["routes", routes],
  ["labels", labels],
];

/**
 * The validator's report on `candidate` (a positioned board; its own report, if any, is ignored)
 * against `declared` (the semantic board of the same program). Accepted when every required check
 * passes; the native checks are never observed here, so always unverified.
 */
export function validate(declared: Board, candidate: any): Verdict {
  const checks: Check[] = CHECKS.map(([name, run]) => {
    const failures: string[] = [];
    try {
      run(declared, candidate, (m) => failures.push(m));
    } catch (e) {
      failures.push(`the check could not run: ${(e as Error).message}`);
    }
    return failures.length
      ? { name, scope: "modeled", required: true, status: "fail", failures }
      : { name, scope: "modeled", required: true, status: "pass" };
  });
  checks.push(...NATIVE.map((c) => ({ ...c, failures: [...c.failures!] })));
  return { accepted: checks.every((c) => !c.required || c.status === "pass"), checks };
}
