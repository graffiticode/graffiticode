// SPDX-License-Identifier: MIT
//
// @graffiticode/l0189: the TypeScript mirror of L0189, a test-only reference for the Rust compiler
// in crates/ (docs/typescript-reference-compilers.md). Never released or installed by the release
// image. It covers evaluation, the whole-program checks and the resolved view
// (docs/l0189-language-design.md §1–7); layout (§9) is Rust-only.
import { type Diagnostic, evaluate } from "./evaluate.js";
import { type Resolved, resolve } from "./model.js";

export { evaluate, type Diagnostic } from "./evaluate.js";
export { type Resolved } from "./model.js";
export * as vocab from "./vocab.js";

/** A parsed program to its resolved view (the compile without `layout`), or its diagnostics. */
export async function resolved(ast: unknown): Promise<{ errors: Diagnostic[]; view?: Resolved }> {
  const evaluated = await evaluate(ast);
  if (evaluated.errors.length > 0 || !evaluated.value) return { errors: evaluated.errors };
  return resolve(evaluated.value);
}
