// SPDX-License-Identifier: MIT
//
// The L0189 vocabulary, from docs/l0189-language-design.md §2–3 and spec/spec.md "Words" and
// "Properties". Written from the docs, never from the Rust.

export type Rule = "id" | "text" | "path" | "line" | "time" | "level" | "id-list" | "show" | "bool";

export const PROPERTIES: Record<string, Rule> = {
  id: "id",
  from: "id",
  to: "id",
  name: "text",
  role: "text",
  repo: "text",
  revision: "text",
  scope: "text",
  path: "path",
  line: "line",
  time: "time",
  level: "level",
  expand: "id-list",
  show: "show",
  inferred: "bool",
};

export interface Owner {
  word: string;
  allowed: readonly string[];
  required: readonly string[];
}

export interface ContainerSpec extends Owner {
  children: readonly string[];
}

export const CONTAINERS: Record<string, ContainerSpec> = {
  software: {
    word: "software",
    allowed: ["repo", "revision", "time", "scope", "level", "expand", "show"],
    required: ["repo", "revision", "time"],
    children: ["module", "calls"],
  },
  module: {
    word: "module",
    allowed: ["id", "name", "role", "path"],
    required: ["id", "name"],
    children: ["module", "function"],
  },
};

export const MEMBERS: Record<string, Owner> = {
  function: { word: "function", allowed: ["id", "name", "path", "line"], required: ["id", "name", "path", "line"] },
  calls: { word: "calls", allowed: ["from", "to", "inferred"], required: ["from", "to"] },
};

export const LEVELS = ["MODULE", "FUNCTION"] as const;
export const RELATIONSHIPS = ["CALLS"] as const;

export const MAX_NODES = 150;
export const MAX_CALLS = 300;

/** A word's node tag, as the parser writes it. */
export const nodeTag = (word: string): string => word.toUpperCase().replace(/-/g, "_");
