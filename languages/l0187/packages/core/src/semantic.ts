// SPDX-License-Identifier: MIT
//
// Stage S, the semantic board (docs/l0187-typescript-mirror-plan.md, phase 3): an evaluated
// program to the board it declares, with every default filled, resolved. Written from
// spec/spec.md and docs/l0187-language-design.md §3–5 (identity, membership, connectors, layout,
// strict order, defaults), the shape in crates/core/tests/conformance/semantic-board.md, and the
// reviewed messages in crates/core/tests/expected.json.
//
// Resolution checks, in this order: a board has a page; ids are unique across the board; a
// section holds no section at any depth; connector endpoints are marks on the connector's page;
// `before` is on a direct child of a FLOW region and names its siblings; strict order does not
// cycle; a board of several pages keeps a navigation control. Errors are positioned at the
// `id "…"` literal of the object they concern (a source map of the program's id literals).
import { type Diagnostic, type Evaluated, MemberValue, RegionValue, evaluate } from "./evaluate.js";
import { fileKey, isTag } from "./values.js";

// ------------------------------------------------------------------ the board's shape

export type Layout =
  | { mode: "AUTO" | "ROW" | "COLUMN" }
  | { mode: "GRID"; columns: number }
  | { mode: "FLOW"; direction: string };

export interface Region {
  layout: Layout;
  children: Child[];
}

export type Child = Mark | Section | Group;

export interface Mark {
  type: "sticky" | "shape" | "textbox";
  id: string;
  text: string;
  kind?: string;
  fill?: string;
  stroke?: string;
  color?: string;
  strokeWidth?: string;
  opacity: number;
  fontSize: string;
  before?: string[];
}

export interface Section {
  type: "section";
  id: string;
  name: string;
  fill?: string;
  opacity: number;
  region: Region;
  before?: string[];
}

export interface Group {
  type: "group";
  id: string;
  region: Region;
  before?: string[];
}

export interface Connector {
  id: string;
  from: string;
  to: string;
  label?: string;
  stroke?: string;
  strokeWidth: string;
  fontSize: string;
  lineStyle: string;
  fromCap: string;
  toCap: string;
  opacity: number;
}

export interface Page {
  id: string;
  name: string;
  background?: string;
  region: Region;
  connectors: Connector[];
}

export interface Board {
  profile: string;
  title?: string;
  showPageTabs: boolean;
  showPageMenu: boolean;
  fileKey?: string;
  pages: Page[];
}

// ------------------------------------------------------------------ building it

const tagOf = (v: unknown): string | undefined => (isTag(v) ? v.tag : undefined);
const num = (v: unknown, otherwise: number): number => (v === undefined ? otherwise : Number(String(v)));

/** A colour as the compiled board has it: trimmed, a name in lowercase (spec "Tags"). */
const colour = (v: unknown): string | undefined => {
  if (typeof v !== "string") return undefined;
  const c = v.trim();
  return c.startsWith("#") ? c : c.toLowerCase();
};

const optional = <T extends object>(o: T): T =>
  Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as T;

const beforeOf = (f: Map<string, unknown>): string[] | undefined => {
  const b = f.get("before");
  return Array.isArray(b) && b.length > 0 ? (b as string[]) : undefined;
};

function layoutOf(f: Map<string, unknown>): Layout {
  const mode = tagOf(f.get("layout")) ?? "AUTO";
  if (mode === "GRID") return { mode, columns: num(f.get("columns"), 1) };
  if (mode === "FLOW") return { mode, direction: tagOf(f.get("direction")) ?? "RIGHT" };
  return { mode } as Layout;
}

function markOf(m: MemberValue): Mark {
  const f = m.fields;
  return optional({
    type: m.word as Mark["type"],
    id: f.get("id") as string,
    text: f.get("text") as string,
    kind: m.word === "shape" ? (tagOf(f.get("kind")) ?? "SQUARE") : undefined,
    fill: colour(f.get("fill")),
    stroke: colour(f.get("stroke")),
    color: colour(f.get("color")),
    strokeWidth: m.word === "shape" ? (tagOf(f.get("stroke-width")) ?? "THIN") : undefined,
    opacity: num(f.get("opacity"), 100),
    fontSize: tagOf(f.get("font-size")) ?? "MEDIUM",
    before: beforeOf(f),
  });
}

function connectorOf(m: MemberValue): Connector {
  const f = m.fields;
  return optional({
    id: f.get("id") as string,
    from: f.get("from") as string,
    to: f.get("to") as string,
    label: f.get("label") as string | undefined,
    stroke: colour(f.get("stroke")),
    strokeWidth: tagOf(f.get("stroke-width")) ?? "THIN",
    fontSize: tagOf(f.get("font-size")) ?? "SMALL",
    lineStyle: tagOf(f.get("line-style")) ?? "SOLID",
    fromCap: tagOf(f.get("from-cap")) ?? "NONE",
    toCap: tagOf(f.get("to-cap")) ?? "ARROW_LINES",
    opacity: num(f.get("opacity"), 100),
  });
}

function regionOf(items: unknown[]): Region {
  return { layout: { mode: "AUTO" }, children: items.filter((i) => !(i instanceof MemberValue && i.word === "connector")).map(childOf) };
}

function childOf(item: unknown): Child {
  if (item instanceof MemberValue) return markOf(item);
  const r = item as RegionValue;
  const f = r.settings;
  const region = { ...regionOf(r.items), layout: layoutOf(f) };
  if (r.word === "section") {
    return optional({
      type: "section" as const,
      id: f.get("id") as string,
      name: f.get("name") as string,
      fill: colour(f.get("fill")),
      opacity: num(f.get("opacity"), 100),
      region,
      before: beforeOf(f),
    });
  }
  return optional({ type: "group" as const, id: f.get("id") as string, region, before: beforeOf(f) });
}

function pageOf(p: RegionValue): Page {
  const f = p.settings;
  return optional({
    id: f.get("id") as string,
    name: f.get("name") as string,
    background: colour(f.get("background")),
    region: { ...regionOf(p.items), layout: layoutOf(f) },
    connectors: p.items.filter((i): i is MemberValue => i instanceof MemberValue && i.word === "connector").map(connectorOf),
  });
}

function boardOf(board: RegionValue, key: string | undefined): Board {
  const f = board.settings;
  const pages = board.items.map((p) => pageOf(p as RegionValue));
  return optional({
    profile: tagOf(f.get("layout-profile")) ?? "FIGJAM_V1",
    title: f.get("title") as string | undefined,
    showPageTabs: (f.get("show-page-tabs") as boolean | undefined) ?? pages.length > 1,
    showPageMenu: (f.get("show-page-menu") as boolean | undefined) ?? false,
    fileKey: key,
    pages,
  });
}

// ------------------------------------------------------------------ resolution

interface Coord {
  from: number;
  to: number;
}

/** Where each id is written: the `id "…"` literals, in source order, by their string. */
export function idLiterals(ast: any): Map<string, Coord[]> {
  const found: [string, Coord][] = [];
  for (const [nid, node] of Object.entries<any>(ast)) {
    if (nid === "root" || node?.tag !== "ID" || !node.coord) continue;
    const value = ast[node.elts[0]];
    if (value?.tag === "STR") found.push([value.elts[0], node.coord]);
  }
  found.sort(([, a], [, b]) => a.from - b.from);
  const map = new Map<string, Coord[]>();
  for (const [id, at] of found) map.set(id, [...(map.get(id) ?? []), at]);
  return map;
}

const source = (message: string, at: Coord | undefined, code: string): Diagnostic => ({
  message,
  from: at?.from ?? -1,
  to: at?.to ?? -1,
  code,
  category: "source",
});

/** Every object with an id, as the resolver sees it. */
interface Entry {
  kind: string; // page, section, group, sticky, shape, textbox, connector
  id: string;
  page: Page;
}

const q = (s: string): string => JSON.stringify(s);
const label = (kind: string, id: string) => `${kind} ${q(id)}`;

function resolve(board: Board, ast: any): Diagnostic[] {
  const literals = idLiterals(ast);
  const at = (id: string, n = 0): Coord | undefined => {
    const all = literals.get(id);
    return all && (all[n] ?? all[all.length - 1]);
  };
  const errors: Diagnostic[] = [];

  if (board.pages.length === 0) {
    errors.push(
      source('A board needs at least one page, e.g. board [ page [ ] id "p1" name "Page 1" {} ] {}.', undefined, "empty-board"),
    );
  }

  // One board-wide namespace: pages, then each page's regions depth first, then its connectors.
  const entries: Entry[] = [];
  const walk = (children: Child[], page: Page) => {
    for (const c of children) {
      entries.push({ kind: c.type, id: c.id, page });
      if (c.type === "section" || c.type === "group") walk(c.region.children, page);
    }
  };
  for (const page of board.pages) {
    entries.push({ kind: "page", id: page.id, page });
    walk(page.region.children, page);
    for (const c of page.connectors) entries.push({ kind: "connector", id: c.id, page });
  }
  const byId = new Map<string, Entry>();
  const seen = new Map<string, number>();
  for (const e of entries) {
    const n = seen.get(e.id) ?? 0;
    seen.set(e.id, n + 1);
    const first = byId.get(e.id);
    if (!first) {
      byId.set(e.id, e);
      continue;
    }
    errors.push(
      source(
        `id ${q(e.id)} is used by a ${first.kind} on page ${q(first.page.id)} and again by a ${e.kind} on page ${q(e.page.id)}. ` +
          `Ids are unique across the whole board: rename one, e.g. id ${q(`${e.id}-2`)}.`,
        at(e.id, n),
        "duplicate-id",
      ),
    );
  }

  // One tier of sections.
  const sections = (children: Child[], outer: Section | undefined, throughGroup: boolean) => {
    for (const c of children) {
      if (c.type === "section") {
        if (outer) {
          errors.push(
            source(
              `section ${q(c.id)} is inside section ${q(outer.id)}${throughGroup ? " (through a group)" : ""}. ` +
                "A section cannot hold another section, at any depth: make the inner one a group, or move it out " +
                `beside ${q(outer.id)}.`,
              at(c.id),
              "section-in-section",
            ),
          );
        }
        sections(c.region.children, outer ?? c, false);
      } else if (c.type === "group") {
        sections(c.region.children, outer, outer !== undefined);
      }
    }
  };
  for (const page of board.pages) sections(page.region.children, undefined, false);

  // Endpoints: stickies, shapes and textboxes on the connector's page.
  for (const page of board.pages) {
    for (const c of page.connectors) {
      for (const end of ["from", "to"] as const) {
        const id = c[end];
        const target = byId.get(id);
        const where = at(c.id);
        if (!target) {
          errors.push(
            source(
              `connector ${q(c.id)}: ${end} ${q(id)} names nothing on the board. A connector joins two marks by their ids: ` +
                `give the mark \`id ${q(id)}\`, or use the id it has.`,
              where,
              "endpoint",
            ),
          );
        } else if (!["sticky", "shape", "textbox"].includes(target.kind)) {
          errors.push(
            source(
              `connector ${q(c.id)}: ${end} ${q(id)} is a ${target.kind}. A connector joins stickies, shapes and textboxes: ` +
                "name a mark inside it instead.",
              where,
              "endpoint",
            ),
          );
        } else if (target.page !== page) {
          errors.push(
            source(
              `connector ${q(c.id)} is on page ${q(page.id)} but its ${end} ${q(id)} is a ${target.kind} on page ` +
                `${q(target.page.id)}. A connector joins marks on the same page: put the connector and both marks on one ` +
                `page, or connect a mark on page ${q(page.id)}.`,
              where,
              "cross-page-endpoint",
            ),
          );
        }
      }
    }
  }

  // `before`: legal on a direct child of a FLOW region, naming its siblings; then no cycles.
  const regions = (holder: string, region: Region) => {
    const kids = region.children;
    const ids = kids.map((k) => k.id);
    for (const k of kids) {
      if (!k.before) continue;
      const who = label(k.type, k.id);
      if (region.layout.mode !== "FLOW") {
        const mode = region.layout.mode;
        const why =
          mode === "AUTO"
            ? "AUTO (the default): write `layout FLOW` on it to order its children by `before`, or use ROW, COLUMN or GRID, which keep the written order."
            : `${mode}: ${mode} already keeps the children in the order they are written, so reorder them, or choose \`layout FLOW\`.`;
        errors.push(
          source(`${who}: \`before\` is legal only on a direct child of a \`layout FLOW\` region, and ${holder} is ${why}`, at(k.id), "before-placement"),
        );
        continue;
      }
      for (const b of k.before) {
        if (b === k.id) {
          errors.push(source(`${who}: \`before\` names itself. A child comes before its siblings, not itself.`, at(k.id), "before-reference"));
        } else if (!ids.includes(b)) {
          const target = byId.get(b);
          const what = target ? `is a ${target.kind} that is not a direct child of ${holder}` : "names nothing on the board";
          const siblings = ids.filter((i) => i !== k.id).map(q);
          errors.push(
            source(
              `${who}: before ${q(b)} ${what}. \`before\` orders siblings in the same FLOW region: name one of ${siblings.join(", ")}.`,
              at(k.id),
              "before-reference",
            ),
          );
        }
      }
    }
    if (region.layout.mode === "FLOW") cycles(holder, kids);
    for (const k of kids) if (k.type === "section" || k.type === "group") regions(label(k.type, k.id), k.region);
  };

  // Strict order may not cycle: depth first in written order, following each `before` in order.
  const cycles = (holder: string, kids: Child[]) => {
    const next = new Map(kids.map((k) => [k.id, (k.before ?? []).filter((b) => b !== k.id && kids.some((s) => s.id === b))]));
    const state = new Map<string, "open" | "done">();
    const stack: string[] = [];
    let found: string[] | undefined;
    const visit = (id: string) => {
      if (found) return;
      state.set(id, "open");
      stack.push(id);
      for (const n of next.get(id) ?? []) {
        if (found) return;
        if (state.get(n) === "open") found = [...stack.slice(stack.indexOf(n)), n];
        else if (!state.has(n)) visit(n);
      }
      stack.pop();
      state.set(id, "done");
    };
    for (const k of kids) if (!state.has(k.id)) visit(k.id);
    if (!found) return;
    const members = found.slice(0, -1);
    const last = members[members.length - 1];
    const firstId = members[0];
    errors.push(
      source(
        `The \`before\` orders in ${holder} form a cycle: ${found.join(" -> ")}. Strict order cannot loop. ` +
          `Remove \`before\` from one of ${members.map(q).join(", ")}; a connector can still show the return path, ` +
          `e.g. connector id ${q(`${last}-${firstId}`)} from ${q(last)} to ${q(firstId)} {}.`,
        at(firstId),
        "strict-cycle",
      ),
    );
  };
  for (const page of board.pages) regions(label("page", page.id), page.region);

  if (board.pages.length > 1 && !board.showPageTabs && !board.showPageMenu) {
    errors.push(
      source(
        "A board with more than one page cannot hide both its page tabs and its page menu: drop `show-page-tabs false` or write `show-page-menu true`.",
        undefined,
        "page-navigation",
      ),
    );
  }
  return errors;
}

export interface Semantic {
  errors: Diagnostic[];
  board?: Board;
}

/** Stage S: evaluate a parsed program, then build and resolve its semantic board. */
export async function semantic(ast: any): Promise<Semantic> {
  const evaluated: Evaluated = await evaluate(ast);
  if (evaluated.errors.length > 0 || !evaluated.value) return { errors: evaluated.errors };
  const { board, save } = evaluated.value;
  const built = boardOf(board, save?.key);
  const errors = resolve(built, ast);
  return errors.length > 0 ? { errors } : { errors: [], board: built };
}
