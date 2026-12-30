// SPDX-License-Identifier: MIT
//
// Evaluation (docs/l0189-language-design.md §4–5): a parsed program to its evaluated `software`,
// or the diagnostics that stop it. Runs on the L0000 kernel: the Checker reports parser errors,
// the Transformer evaluates the base language while L0189's handlers below check every word.
// Written from the contract and spec/spec.md, never from the Rust.
import { Checker, Transformer } from "@graffiticode/l0000";
import { satisfies, show } from "./values.js";
import { CONTAINERS, MEMBERS, PROPERTIES, nodeTag, type Owner } from "./vocab.js";

export interface Coord {
  from: number;
  to: number;
}

export interface Diagnostic {
  message: string;
  from: number;
  to: number;
  code?: string;
}

export const NOWHERE: Coord = { from: -1, to: -1 };

export const diagnostic = (code: string, message: string, at: Coord): Diagnostic => ({
  message,
  from: at.from,
  to: at.to,
  code,
});

/**
 * A record. `at` is where the member or container that made it was written (the contract's
 * "reported at"); a record literal has none.
 */
export class Rec {
  constructor(
    readonly entries: Map<string, unknown>,
    readonly at?: Coord,
  ) {}
  get(key: string): unknown {
    return this.entries.get(key);
  }
}

const EMPTY = (): Rec => new Rec(new Map());

const isKernelRecord = (v: unknown): boolean => (v as any)?._type === "record" && (v as any)._entries instanceof Map;

/** Any record value as a Rec: ours, the kernel's (keys prefixed with their kind), or a plain object. */
export function toRec(v: unknown): Rec | undefined {
  if (v instanceof Rec) return v;
  if (isKernelRecord(v)) {
    return new Rec(
      new Map([...(v as any)._entries].map(([k, val]: [string, unknown]) => [k.replace(/^(tag|str|num):/, ""), val])),
    );
  }
  if (
    v !== null &&
    typeof v === "object" &&
    !Array.isArray(v) &&
    Object.getPrototypeOf(v) === Object.prototype &&
    typeof (v as any).tag !== "string"
  ) {
    return new Rec(new Map(Object.entries(v as object)));
  }
  return undefined;
}

/** The description check of contract §5, for `owner`, reported at `at`. */
export function checkDescription(owner: Owner, value: unknown, at: Coord, allowedLabel = owner.word): Diagnostic[] {
  const rec = toRec(value);
  if (!rec) return [diagnostic("invalid-description", `${allowedLabel}: expected a description ending in \`{}\`, got ${show(value)}.`, at)];
  const problems: Diagnostic[] = [];
  for (const [key, v] of rec.entries) {
    if (!owner.allowed.includes(key)) {
      problems.push(diagnostic("unknown-property", `${allowedLabel}: \`${key}\` is not one of its properties (${owner.allowed.join(", ")}).`, at));
    } else if (!satisfies(PROPERTIES[key], v)) {
      problems.push(diagnostic("invalid-value", `${allowedLabel}: ${key} ${show(v)} is not a valid ${PROPERTIES[key]}.`, at));
    }
  }
  if (problems.length > 0) return problems;
  for (const key of owner.required) {
    if (!rec.entries.has(key)) problems.push(diagnostic("missing-property", `${allowedLabel}: needs \`${key}\`.`, at));
  }
  return problems;
}

type Resume = (err: any[], val?: any) => void;

const coordOf = (node: any): Coord => node?.coord ?? NOWHERE;

class L0189Checker extends Checker {}

class L0189Transformer extends Transformer {
  /** Where the program is (the `PROG` node), for diagnostics reported at the program. */
  programAt: Coord = NOWHERE;

  property(word: string, node: any, options: any, resume: Resume) {
    this.visit(node.elts[0], options, (e0: any[], value: unknown) => {
      this.visit(node.elts[1], options, (e1: any[], rest: unknown) => {
        const at = coordOf(node);
        const errors = [...(e0 ?? []), ...(e1 ?? [])];
        if (!satisfies(PROPERTIES[word], value)) {
          errors.push(diagnostic("invalid-value", `${word}: ${show(value)} is not a valid ${PROPERTIES[word]}.`, at));
        }
        const rec = toRec(rest);
        if (!rec) {
          errors.push(diagnostic("unterminated-description", `${word}: after its value comes the rest of the description, ending in \`{}\`; got ${show(rest)}.`, at));
          resume(errors, EMPTY());
          return;
        }
        if (rec.entries.has(word)) {
          errors.push(diagnostic("repeated-property", `${word}: is given twice. Each property appears once in a description.`, at));
          resume(errors, rec);
          return;
        }
        resume(errors, new Rec(new Map([[word, value], ...rec.entries])));
      });
    });
  }

  memberWord(word: string, node: any, options: any, resume: Resume) {
    this.visit(node.elts[0], options, (e0: any[], description: unknown) => {
      const at = coordOf(node);
      if ((e0 ?? []).length > 0) {
        resume(e0, EMPTY());
        return;
      }
      const problems = checkDescription(MEMBERS[word], description, at);
      if (problems.length > 0) {
        resume(problems, EMPTY());
        return;
      }
      resume([], new Rec(new Map([[word, new Rec(toRec(description)!.entries, at)]])));
    });
  }

  containerWord(word: string, node: any, options: any, resume: Resume) {
    const spec = CONTAINERS[word];
    this.visit(node.elts[0], options, (e0: any[], items: unknown) => {
      this.visit(node.elts[1], options, (e1: any[], settings: unknown) => {
        const at = coordOf(node);
        const errors = [...(e0 ?? []), ...(e1 ?? [])];
        if (errors.length > 0) {
          resume(errors, EMPTY());
          return;
        }
        const settingsRec = toRec(settings);
        errors.push(...checkDescription(spec, settings, at));
        let list: unknown[] = [];
        if (Array.isArray(items)) list = items;
        else errors.push(diagnostic("invalid-children", `${word}: expected a list of what it holds in [ ], got ${show(items)}.`, at));
        const children: unknown[] = [];
        list.forEach((item, i) => {
          const rec = toRec(item);
          const [key, inner] = rec && rec.entries.size === 1 ? [...rec.entries][0] : [undefined, undefined];
          if (key !== undefined && spec.children.includes(key)) {
            if (CONTAINERS[key]) {
              children.push(rec);
              return;
            }
            const problems = checkDescription(MEMBERS[key], inner, at);
            errors.push(...problems);
            if (problems.length === 0) {
              const desc = toRec(inner)!;
              children.push(new Rec(new Map([[key, new Rec(desc.entries, desc.at ?? at)]])));
            }
            return;
          }
          errors.push(
            diagnostic(
              "misplaced-item",
              `${word}: item ${i + 1} is ${key ? `a \`${key}\`` : show(item)}, which it cannot hold. It holds: ${spec.children.join(", ")}.`,
              at,
            ),
          );
        });
        resume(
          errors,
          new Rec(new Map([[word, new Rec(new Map<string, unknown>([["settings", settingsRec ?? EMPTY()], ["children", children]]), at)]])),
        );
      });
    });
  }

  PROG(node: any, options: any, resume: Resume) {
    this.programAt = coordOf(node);
    this.visit(node.elts[0], options, (e0: any[], values: unknown) => {
      const errors = [...(e0 ?? [])];
      if (errors.length > 0) {
        resume(errors);
        return;
      }
      const list = Array.isArray(values) ? values : [values];
      const rec = list.length === 1 ? toRec(list[0]) : undefined;
      if (!rec || rec.entries.size !== 1 || !rec.entries.has("software")) {
        resume([
          diagnostic(
            "program-shape",
            'A program is one software snapshot, ending in `..`: software [ module [ … ] id "m" name "M" {} ] repo "…" revision "…" time "…" {}..',
            this.programAt,
          ),
        ]);
        return;
      }
      resume([], rec);
    });
  }
}

for (const p of Object.keys(PROPERTIES)) {
  (L0189Transformer.prototype as any)[nodeTag(p)] = function (this: L0189Transformer, node: any, o: any, r: Resume) {
    this.property(p, node, o, r);
  };
}
for (const m of Object.keys(MEMBERS)) {
  (L0189Transformer.prototype as any)[nodeTag(m)] = function (this: L0189Transformer, node: any, o: any, r: Resume) {
    this.memberWord(m, node, o, r);
  };
}
for (const c of Object.keys(CONTAINERS)) {
  (L0189Transformer.prototype as any)[nodeTag(c)] = function (this: L0189Transformer, node: any, o: any, r: Resume) {
    this.containerWord(c, node, o, r);
  };
}

function normalize(errors: any[]): Diagnostic[] {
  return errors
    .filter((e) => e !== null && e !== undefined && e !== "")
    .map((e) => {
      if (typeof e === "string") return { message: e, from: -1, to: -1 };
      const d: Diagnostic = { message: String(e.message), from: e.from ?? -1, to: e.to ?? -1 };
      if (typeof e.code === "string") d.code = e.code;
      return d;
    });
}

export interface Evaluated {
  errors: Diagnostic[];
  /** `{software: …}`, when evaluation passes. */
  value?: Rec;
  /** The program's position, where `program-shape` and input problems are reported (§5, §10). */
  at: Coord;
}

/** Evaluate a parsed program (a node pool, as the parser returns it). */
export function evaluate(ast: any): Promise<Evaluated> {
  const pool = structuredClone(ast);
  const options = { SYNC: true, data: {}, config: {}, result: "" };
  return new Promise((resolve) => {
    let done = false;
    const finish = (result: Evaluated) => {
      if (!done) {
        done = true;
        resolve(result);
      }
    };
    new L0189Checker(pool).check(options, (err: any[]) => {
      const parsed = normalize(err ?? []);
      if (parsed.length > 0) {
        finish({ errors: parsed, at: NOWHERE });
        return;
      }
      const transformer = new L0189Transformer(pool);
      transformer.transform(options, (e: any[], value: any) => {
        const errors = normalize(e ?? []);
        const at = transformer.programAt;
        finish(errors.length > 0 ? { errors, at } : { errors, value, at });
      });
    });
  });
}
