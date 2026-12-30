// SPDX-License-Identifier: MIT
//
// The program's input (docs/l0189-language-design.md §10): its check, the effective view
// settings, the pins, and the `view` output fields. Written from the contract, never from the Rust.
import { type Coord, type Diagnostic, diagnostic } from "./evaluate.js";
import { changes } from "./changes.js";
import { type Edge, type Node, type Overrides, type Resolved, project } from "./model.js";

/** The view a program has (§10). */
export const DEFAULT_VIEW = "default";
/** A pin's coordinates count as at least this (the routes' clearance, §10). */
export const PIN_FLOOR = 10;

const FIELDS = ["view", "overrides", "pins", "baseline"];
const OVERRIDE_KEYS = ["level", "expand", "collapse", "show"];

export interface Baseline {
  taskId: string;
  snapshot: { repo: string; revision: string; time: string };
  nodes: Node[];
  edges: Edge[];
}

export interface Input {
  view?: string;
  overrides?: Overrides;
  pins?: Record<string, [number, number]>;
  baseline?: Baseline;
}

const isObject = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === "object" && !Array.isArray(v);

const isString = (v: unknown): v is string => typeof v === "string";
const isStringList = (v: unknown): v is string[] => Array.isArray(v) && v.every(isString);
const isFiniteNumber = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const has = (o: Record<string, unknown>, k: string) => Object.prototype.hasOwnProperty.call(o, k);

/** No input: absent, null, or an object with no fields (§10). */
export const isNoInput = (input: unknown): boolean =>
  input === undefined || input === null || (isObject(input) && Object.keys(input).length === 0);

const MAX_LINE = 4294967295;

/** The first problem of a node in a baseline's `nodes`, read leniently (§10). */
function nodeProblem(n: unknown, i: number): string | undefined {
  const where = `baseline.nodes[${i}]`;
  if (!isObject(n)) return `${where} is not an object`;
  if (!isString(n.id)) return `${where}.id is not a string`;
  if (n.kind !== "module" && n.kind !== "function") return `${where}.kind is not "module" or "function"`;
  if (!isString(n.name)) return `${where}.name is not a string`;
  if (!has(n, "parent") || (n.parent !== null && !isString(n.parent))) return `${where}.parent is not a string or null`;
  if (has(n, "source")) {
    const s = n.source;
    if (!isObject(s) || !isString(s.path)) return `${where}.source is not {path, line?}`;
    if (has(s, "line") && !(typeof s.line === "number" && Number.isInteger(s.line) && s.line >= 0 && s.line <= MAX_LINE)) {
      return `${where}.source.line is not a whole number from 0 to ${MAX_LINE}`;
    }
  }
  return undefined;
}

/** The first problem of a call in a baseline's `edges`, read leniently (§10). */
function callProblem(e: unknown, i: number): string | undefined {
  const where = `baseline.edges[${i}]`;
  if (!isObject(e)) return `${where} is not an object`;
  for (const k of ["id", "from", "to"]) if (!isString(e[k])) return `${where}.${k} is not a string`;
  if (typeof e.inferred !== "boolean") return `${where}.inferred is not true or false`;
  return undefined;
}

function baselineProblem(b: unknown): string | undefined {
  if (!isObject(b)) return "baseline is not an object {taskId, snapshot, nodes, edges}";
  if (!isString(b.taskId)) return "baseline.taskId is not a string";
  const s = b.snapshot;
  if (!isObject(s)) return "baseline.snapshot is not {repo, revision, time}";
  for (const k of ["repo", "revision", "time"]) if (!isString(s[k])) return `baseline.snapshot.${k} is not a string`;
  if (!Array.isArray(b.nodes)) return "baseline.nodes is not a list";
  for (let i = 0; i < b.nodes.length; i++) {
    const p = nodeProblem(b.nodes[i], i);
    if (p) return p;
  }
  if (!Array.isArray(b.edges)) return "baseline.edges is not a list";
  for (let i = 0; i < b.edges.length; i++) {
    const p = callProblem(b.edges[i], i);
    if (p) return p;
  }
  return undefined;
}

/**
 * A well-formed baseline as the fields the contract names: unknown fields dropped, `role` only
 * when a string, and only the first node or call of each id (§10).
 */
export function readBaseline(b: any): Baseline {
  const nodes: Node[] = [];
  const nodeIds = new Set<string>();
  for (const n of b.nodes) {
    if (nodeIds.has(n.id)) continue;
    nodeIds.add(n.id);
    const node: Node = { id: n.id, kind: n.kind, name: n.name, parent: n.parent };
    if (isString(n.role)) node.role = n.role;
    if (has(n, "source")) node.source = has(n.source, "line") ? { path: n.source.path, line: n.source.line } : { path: n.source.path };
    nodes.push(node);
  }
  const edges: Edge[] = [];
  const callIds = new Set<string>();
  for (const e of b.edges) {
    if (callIds.has(e.id)) continue;
    callIds.add(e.id);
    edges.push({ id: e.id, from: e.from, to: e.to, inferred: e.inferred });
  }
  const { repo, revision, time } = b.snapshot;
  return { taskId: b.taskId, snapshot: { repo, revision, time }, nodes, edges };
}

/** The input's first problem (§10), as a diagnostic at the program; none when it is well formed. */
export function checkInput(input: unknown, at: Coord): Diagnostic | undefined {
  const bad = (message: string) => diagnostic("bad-input", `input: ${message}.`, at);
  if (!isObject(input)) return bad("expected an object with optional view, overrides, pins and baseline");
  const unknown = Object.keys(input).find((k) => !FIELDS.includes(k));
  if (unknown !== undefined) return bad(`\`${unknown}\` is not one of its fields (${FIELDS.join(", ")})`);
  if (has(input, "view")) {
    if (!isString(input.view)) return bad("view is not a string");
    if (input.view !== DEFAULT_VIEW) return bad(`view \`${input.view}\` is not a view of this program (it has "${DEFAULT_VIEW}")`);
  }
  if (has(input, "overrides")) {
    const o = input.overrides;
    if (!isObject(o)) return bad("overrides is not an object");
    const extra = Object.keys(o).find((k) => !OVERRIDE_KEYS.includes(k));
    if (extra !== undefined) return bad(`overrides: \`${extra}\` is not one of ${OVERRIDE_KEYS.join(", ")}`);
    if (has(o, "level") && o.level !== "MODULE" && o.level !== "FUNCTION") return bad('overrides.level is not "MODULE" or "FUNCTION"');
    if (has(o, "expand") && !isStringList(o.expand)) return bad("overrides.expand is not a list of strings");
    if (has(o, "collapse") && !isStringList(o.collapse)) return bad("overrides.collapse is not a list of strings");
    if (has(o, "show") && !(Array.isArray(o.show) && o.show.every((t) => t === "CALLS"))) {
      return bad('overrides.show is not a list of "CALLS"');
    }
  }
  if (has(input, "pins")) {
    const p = input.pins;
    if (!isObject(p)) return bad("pins is not an object from module ids to [x, y]");
    for (const [id, xy] of Object.entries(p)) {
      if (!(Array.isArray(xy) && xy.length === 2 && xy.every(isFiniteNumber))) return bad(`pins.${id} is not [x, y], two finite numbers`);
    }
  }
  if (has(input, "baseline")) {
    const problem = baselineProblem(input.baseline);
    if (problem) return diagnostic("bad-baseline", `input: ${problem}.`, at);
  }
  return undefined;
}

/** First occurrences only. */
const unique = (ids: string[]): string[] => [...new Set(ids)];

/** Round half away from zero, then the floor of PIN_FLOOR (§10). */
export const pinCoordinate = (v: number): number => Math.max(PIN_FLOOR, Math.sign(v) * Math.round(Math.abs(v)));

/** The R0 view with a well-formed, non-empty input applied (§10–11). */
export function applyInput(r0: Resolved, input: Input): Resolved {
  const { nodes, edges } = r0;
  const modules = new Set(nodes.filter((n) => n.kind === "module").map((n) => n.id));
  const topLevel = new Set(nodes.filter((n) => n.kind === "module" && n.parent === null).map((n) => n.id));
  const given = input.overrides ?? {};
  const known = (ids: string[] | undefined) => unique((ids ?? []).filter((id) => modules.has(id)));
  const givenShow = given.show === undefined ? undefined : unique(given.show);

  const overrideExpand = known(given.expand);
  const collapse = known(given.collapse);
  const level = given.level ?? r0.view.level;
  const show = givenShow ?? r0.view.show;
  // The program's list as given, then the override's ids not already in it, without `collapse`.
  const expand = [...r0.view.expand, ...overrideExpand.filter((id) => !r0.view.expand.includes(id))].filter(
    (id) => !collapse.includes(id),
  );
  const projected = project(nodes, edges, { level, expand, show, collapse });

  const overrides: Overrides = {};
  if (given.level !== undefined) overrides.level = given.level;
  if (given.expand !== undefined) overrides.expand = overrideExpand;
  if (given.collapse !== undefined) overrides.collapse = collapse;
  if (givenShow !== undefined) overrides.show = givenShow;

  const pins: Record<string, [number, number]> = {};
  for (const [id, [x, y]] of Object.entries(input.pins ?? {})) {
    if (topLevel.has(id)) pins[id] = [pinCoordinate(x), pinCoordinate(y)];
  }

  const out: Resolved = {
    ...r0,
    view: {
      level,
      expand,
      show,
      visible: projected.visible,
      open: projected.open,
      edges: projected.edges,
      id: input.view ?? DEFAULT_VIEW,
      overrides,
      pins,
    },
  };
  if (input.baseline) {
    const baseline = readBaseline(input.baseline);
    out.baseline = { taskId: baseline.taskId, revision: baseline.snapshot.revision };
    out.changes = changes(r0, baseline, projected);
  }
  return out;
}
