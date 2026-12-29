// SPDX-License-Identifier: MIT
//
// The value rules of docs/l0189-language-design.md §3, and how the L0000 kernel represents
// evaluated values (strings, numbers or Decimals, booleans, `{tag}` tags, arrays, records).
import { LEVELS, RELATIONSHIPS, type Rule } from "./vocab.js";

export const isTag = (v: unknown): v is { tag: string } =>
  v !== null &&
  typeof v === "object" &&
  !Array.isArray(v) &&
  typeof (v as any).tag === "string" &&
  (v as any).elts === undefined &&
  Object.keys(v as object).length === 1;

/** A number the kernel evaluated: a JS number, or a Decimal-like object. */
export function numberOf(v: unknown): number | undefined {
  if (typeof v === "number") return v;
  if (v !== null && typeof v === "object" && typeof (v as any).isFinite === "function" && typeof (v as any).toString === "function") {
    const n = Number((v as any).toString());
    return Number.isNaN(n) ? undefined : n;
  }
  return undefined;
}

const ID = /^[A-Za-z0-9][A-Za-z0-9_.:-]*$/;
const TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/;

export const isId = (v: unknown): v is string => typeof v === "string" && v.length >= 1 && v.length <= 120 && ID.test(v);

export const isText = (v: unknown): v is string =>
  typeof v === "string" && v.trim() !== "" && [...v].length <= 400;

export function isPath(v: unknown): v is string {
  if (typeof v !== "string") return false;
  const bytes = Buffer.byteLength(v, "utf8");
  if (bytes < 1 || bytes > 400) return false;
  if (v.startsWith("/") || v.includes("\\") || v.includes("://")) return false;
  return v.split("/").every((part) => part !== "" && part !== "..");
}

export function isLine(v: unknown): boolean {
  const n = numberOf(v);
  return n !== undefined && Number.isInteger(n) && n >= 1 && n <= 10_000_000;
}

export const isTime = (v: unknown): v is string => typeof v === "string" && TIME.test(v);

export function satisfies(rule: Rule, v: unknown): boolean {
  switch (rule) {
    case "id":
      return isId(v);
    case "text":
      return isText(v);
    case "path":
      return isPath(v);
    case "line":
      return isLine(v);
    case "time":
      return isTime(v);
    case "level":
      return isTag(v) && (LEVELS as readonly string[]).includes(v.tag);
    case "id-list":
      return Array.isArray(v) && v.every(isId);
    case "show":
      return Array.isArray(v) && v.every((t) => isTag(t) && (RELATIONSHIPS as readonly string[]).includes(t.tag));
    case "bool":
      return typeof v === "boolean";
  }
}

export function show(v: unknown): string {
  if (v === undefined) return "nothing";
  if (v === null) return "null";
  if (typeof v === "string") return JSON.stringify(v);
  if (typeof v === "boolean") return String(v);
  const n = numberOf(v);
  if (n !== undefined) return String(n);
  if (isTag(v)) return v.tag;
  if (Array.isArray(v)) return `[${v.map(show).join(" ")}]`;
  return "a record";
}
