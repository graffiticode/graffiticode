// SPDX-License-Identifier: MIT
//
// The change list against a baseline (docs/l0189-language-design.md §11). It compares the two
// source graphs, never what is visible. Written from the contract, never from the Rust.
import type { Baseline } from "./input.js";
import type { Change, Node, Projection, Resolved } from "./model.js";

/** Structural equality of JSON values (object key order ignored). */
function same(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (Array.isArray(a) || Array.isArray(b)) {
    return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((v, i) => same(v, b[i]));
  }
  if (a && b && typeof a === "object" && typeof b === "object") {
    const ka = Object.keys(a);
    const kb = Object.keys(b);
    return ka.length === kb.length && ka.every((k) => Object.prototype.hasOwnProperty.call(b, k) && same((a as any)[k], (b as any)[k]));
  }
  return false;
}

/** The changes from `baseline` to the program's view `current`, whose effective view is `projected`. */
export function changes(current: Resolved, baseline: Baseline, projected: Projection): Change[] {
  const sameSource =
    current.snapshot.repo === baseline.snapshot.repo && current.snapshot.revision === baseline.snapshot.revision;
  const added = sameSource ? "in-scope" : "added";
  const removed = sameSource ? "out-of-scope" : "removed";
  const out: Change[] = [];

  // `baseline` has one node and one call per id (readBaseline keeps the first).
  const baseById = new Map<string, Node>(baseline.nodes.map((n) => [n.id, n]));
  const declared = new Map(current.nodes.map((n) => [n.id, n]));
  const matches = (a: Node | undefined, b: Node | undefined) => a !== undefined && b !== undefined && a.kind === b.kind;

  // 1. The program's nodes.
  for (const n of current.nodes) {
    const at = projected.owner(n.id);
    const old = baseById.get(n.id);
    if (!matches(old, n)) {
      out.push({ kind: added, entity: n.kind, id: n.id, at });
      continue;
    }
    if (old!.parent !== n.parent) out.push({ kind: "moved", entity: n.kind, id: n.id, from: old!.parent, to: n.parent, at });
    if (old!.name !== n.name) out.push({ kind: "renamed", entity: n.kind, id: n.id, from: old!.name, to: n.name, at });
    if (!same(old!.source ?? null, n.source ?? null)) {
      out.push({ kind: "relocated", entity: n.kind, id: n.id, from: old!.source ?? null, to: n.source ?? null, at });
    }
  }

  // 2. The baseline's nodes the program has not.
  for (const b of baseline.nodes) {
    if (matches(declared.get(b.id), b)) continue;
    // The nearest baseline ancestor the program still declares, if any.
    let at: string | null = null;
    const seen = new Set<string>([b.id]);
    let parent = b.parent;
    while (parent !== null && !seen.has(parent)) {
      if (declared.has(parent)) {
        at = projected.owner(parent);
        break;
      }
      seen.add(parent);
      parent = baseById.get(parent)?.parent ?? null;
    }
    out.push({ kind: removed, entity: b.kind, id: b.id, at });
  }

  // 3. The program's calls.
  const drawnOf = new Map<string, string>();
  for (const e of projected.edges) for (const c of e.calls) drawnOf.set(c, e.id);
  const baseCalls = new Map(baseline.edges.map((c) => [c.id, c]));
  for (const c of current.edges) {
    const at = drawnOf.get(c.id) ?? null;
    const old = baseCalls.get(c.id);
    if (!old) out.push({ kind: added, entity: "call", id: c.id, at });
    else if (old.inferred !== c.inferred) out.push({ kind: "reclassified", entity: "call", id: c.id, from: old.inferred, to: c.inferred, at });
  }

  // 4. The baseline's calls the program has not.
  const callIds = new Set(current.edges.map((c) => c.id));
  for (const c of baseline.edges) {
    if (!callIds.has(c.id)) out.push({ kind: removed, entity: "call", id: c.id, at: null });
  }
  return out;
}
