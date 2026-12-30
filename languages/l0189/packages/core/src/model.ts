// SPDX-License-Identifier: MIT
//
// The whole-program checks and the resolved view (docs/l0189-language-design.md §6–7), on the
// evaluated `software`. Written from the contract, never from the Rust.
import { type Coord, type Diagnostic, NOWHERE, Rec, diagnostic, toRec } from "./evaluate.js";
import { isTag } from "./values.js";
import { MAX_CALLS, MAX_NODES } from "./vocab.js";

export interface Node {
  id: string;
  kind: "module" | "function";
  name: string;
  parent: string | null;
  role?: string;
  source?: { path: string; line?: number };
}

export interface Edge {
  id: string;
  from: string;
  to: string;
  inferred: boolean;
}

export interface VisibleEdge {
  id: string;
  from: string;
  to: string;
  calls: string[];
  inferred: boolean;
}

export interface Resolved {
  type: "software-view";
  version: 1;
  snapshot: { repo: string; revision: string; time: string };
  scope?: string;
  nodes: Node[];
  edges: Edge[];
  view: {
    level: string;
    expand: string[];
    show: string[];
    visible: string[];
    open: string[];
    edges: VisibleEdge[];
    /** With an input (§10): the view shown, the effective overrides given, the kept pins. */
    id?: string;
    overrides?: Overrides;
    pins?: Record<string, [number, number]>;
  };
  /** With a baseline (§10–11). */
  baseline?: { taskId: string; revision: string };
  changes?: Change[];
}

export interface Overrides {
  level?: string;
  expand?: string[];
  collapse?: string[];
  show?: string[];
}

export interface Change {
  kind: "added" | "in-scope" | "moved" | "renamed" | "relocated" | "removed" | "out-of-scope" | "reclassified";
  entity: "module" | "function" | "call";
  id: string;
  from?: unknown;
  to?: unknown;
  at: string | null;
}

/** The single entry of `{word: inner}`, when `v` is one. */
function single(v: unknown): [string, Rec] | undefined {
  const rec = toRec(v);
  if (!rec || rec.entries.size !== 1) return undefined;
  const [key, inner] = [...rec.entries][0];
  const innerRec = toRec(inner);
  return innerRec ? [key, innerRec] : undefined;
}

const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);
const num = (v: unknown): number => Number(typeof v === "number" ? v : String(v));

/** Check and resolve `{software: …}`; `software` is the evaluated program value. */
export function resolve(program: Rec): { errors: Diagnostic[]; view?: Resolved } {
  const [, software] = single(program)!;
  const at: Coord = software.at ?? NOWHERE;
  const settings = toRec(software.get("settings")) ?? new Rec(new Map());
  const children = (software.get("children") as unknown[]) ?? [];
  const errors: Diagnostic[] = [];

  // Declarations, depth first in written order.
  const nodes: Node[] = [];
  const kinds = new Map<string, "module" | "function">();
  const declare = (id: string, where: Coord): boolean => {
    if (kinds.has(id)) {
      errors.push(diagnostic("duplicate-id", `\`${id}\` is declared twice. Every module and function has its own id.`, where));
      return false;
    }
    return true;
  };
  const walkModule = (module: Rec, parent: string | null) => {
    const s = toRec(module.get("settings")) ?? new Rec(new Map());
    const id = str(s.get("id"))!;
    if (!declare(id, module.at ?? at)) return;
    kinds.set(id, "module");
    const node: Node = { id, kind: "module", name: str(s.get("name"))!, parent };
    if (s.entries.has("role")) node.role = str(s.get("role"));
    if (s.entries.has("path")) node.source = { path: str(s.get("path"))! };
    nodes.push(node);
    for (const child of (module.get("children") as unknown[]) ?? []) {
      const entry = single(child);
      if (!entry) continue;
      const [word, inner] = entry;
      if (word === "module") walkModule(inner, id);
      else if (word === "function") {
        const fid = str(inner.get("id"))!;
        if (!declare(fid, inner.at ?? module.at ?? at)) continue;
        kinds.set(fid, "function");
        nodes.push({
          id: fid,
          kind: "function",
          name: str(inner.get("name"))!,
          parent: id,
          source: { path: str(inner.get("path"))!, line: num(inner.get("line")) },
        });
      }
    }
  };
  const calls: { from: string; to: string; inferred: boolean; at: Coord }[] = [];
  for (const child of children) {
    const entry = single(child);
    if (!entry) continue;
    const [word, inner] = entry;
    if (word === "module") walkModule(inner, null);
    else if (word === "calls") {
      calls.push({
        from: str(inner.get("from"))!,
        to: str(inner.get("to"))!,
        inferred: inner.get("inferred") === true,
        at: inner.at ?? at,
      });
    }
  }
  if (![...kinds.values()].includes("module")) {
    errors.push(diagnostic("empty-software", "The snapshot declares no module: add at least one `module [ … ] id … name … {}`.", at));
  }

  const edges: Edge[] = [];
  const seen = new Set<string>();
  for (const call of calls) {
    let valid = true;
    for (const end of [call.from, call.to]) {
      const kind = kinds.get(end);
      if (kind === undefined) {
        errors.push(diagnostic("unknown-target", `calls: \`${end}\` is not a declared function.`, call.at));
        valid = false;
      } else if (kind === "module") {
        errors.push(diagnostic("call-to-module", `calls: \`${end}\` is a module; a call connects two functions.`, call.at));
        valid = false;
      }
    }
    if (!valid) continue;
    if (call.from === call.to) {
      errors.push(diagnostic("self-call", `calls: \`${call.from}\` calls itself; recursion is not drawn in this release.`, call.at));
      continue;
    }
    const id = `${call.from}->${call.to}`;
    if (seen.has(id)) {
      errors.push(diagnostic("duplicate-call", `calls: \`${call.from}\` → \`${call.to}\` is declared twice.`, call.at));
      continue;
    }
    seen.add(id);
    edges.push({ id, from: call.from, to: call.to, inferred: call.inferred });
  }

  const expand = ((settings.get("expand") as unknown[]) ?? []) as string[];
  for (const id of expand) {
    if (kinds.get(id) !== "module") {
      errors.push(diagnostic("unknown-expand", `expand: \`${id}\` is not a declared module.`, at));
    }
  }
  if (kinds.size > MAX_NODES || edges.length > MAX_CALLS) {
    errors.push(
      diagnostic(
        "too-large",
        `The snapshot has ${kinds.size} modules and functions and ${edges.length} calls; at most ${MAX_NODES} and ${MAX_CALLS}. Narrow its scope.`,
        at,
      ),
    );
  }
  if (errors.length > 0) return { errors };

  // The view.
  const levelValue = settings.get("level");
  const level = isTag(levelValue) ? levelValue.tag : "MODULE";
  const showValue = settings.get("show");
  const shown = Array.isArray(showValue) ? showValue.map((t: any) => t.tag as string) : ["CALLS"];
  const projected = project(nodes, edges, { level, expand, show: shown, collapse: [] });

  const view: Resolved = {
    type: "software-view",
    version: 1,
    snapshot: {
      repo: str(settings.get("repo"))!,
      revision: str(settings.get("revision"))!,
      time: str(settings.get("time"))!,
    },
    nodes,
    edges,
    view: {
      level,
      expand,
      show: shown,
      visible: projected.visible,
      open: projected.open,
      edges: projected.edges,
    },
  };
  if (settings.entries.has("scope")) {
    // Keep the contract's field order: scope after snapshot.
    const { type, version, snapshot, ...rest } = view;
    return { errors: [], view: { type, version, snapshot, scope: str(settings.get("scope")), ...rest } };
  }
  return { errors: [], view };
}

export interface Settings {
  level: string;
  expand: string[];
  show: string[];
  /** Modules that are never open, even at level `FUNCTION` (contract §10). */
  collapse: string[];
}

export interface Projection {
  visible: string[];
  open: string[];
  edges: VisibleEdge[];
  /** A declared node's visible owner (§7). */
  owner: (id: string) => string;
}

/** Open, visible, owners and drawn edges (contract §7), for checked nodes and calls. */
export function project(nodes: Node[], edges: Edge[], settings: Settings): Projection {
  const { level, expand, show: shown, collapse } = settings;
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const isOpen = (n: Node) =>
    n.kind === "module" && !collapse.includes(n.id) && (level === "FUNCTION" || expand.includes(n.id));
  const visible = new Set<string>();
  for (const n of nodes) {
    // Parents are declared before their children, so a parent's visibility is known here.
    if (n.parent === null || (visible.has(n.parent) && isOpen(byId.get(n.parent)!))) visible.add(n.id);
  }
  const owner = (id: string): string => {
    let n = byId.get(id)!;
    while (!visible.has(n.id)) n = byId.get(n.parent!)!;
    return n.id;
  };
  const drawn: VisibleEdge[] = [];
  if (shown.includes("CALLS")) {
    const byPair = new Map<string, VisibleEdge>();
    for (const e of edges) {
      const from = owner(e.from);
      const to = owner(e.to);
      if (from === to) continue;
      const id = `${from}->${to}`;
      const existing = byPair.get(id);
      if (existing) {
        existing.calls.push(e.id);
        existing.inferred = existing.inferred && e.inferred;
      } else {
        const edge = { id, from, to, calls: [e.id], inferred: e.inferred };
        byPair.set(id, edge);
        drawn.push(edge);
      }
    }
  }
  return {
    visible: nodes.filter((n) => visible.has(n.id)).map((n) => n.id),
    open: nodes.filter(isOpen).map((n) => n.id),
    edges: drawn,
    owner,
  };
}
