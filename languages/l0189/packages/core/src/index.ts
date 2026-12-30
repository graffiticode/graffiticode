// SPDX-License-Identifier: MIT
//
// @graffiticode/l0189: the TypeScript mirror of L0189, a test-only reference for the Rust compiler
// in crates/ (docs/typescript-reference-compilers.md). Never released or installed by the release
// image. It covers evaluation, the whole-program checks, the resolved view, the input and the
// change list (docs/l0189-language-design.md §1–7, §10–11); layout (§9) is Rust-only.
import { type Diagnostic, evaluate } from "./evaluate.js";
import { type Input, applyInput, checkInput, isNoInput } from "./input.js";
import { type Resolved, resolve } from "./model.js";

export { evaluate, type Diagnostic } from "./evaluate.js";
export { type Baseline, type Input, checkInput, pinCoordinate } from "./input.js";
export { type Change, type Overrides, type Resolved } from "./model.js";
export * as vocab from "./vocab.js";

/**
 * A parsed program and its input (any JSON value, as given; absent, `null` or `{}` is no input) to
 * its resolved view (the compile without `layout`), or its diagnostics. The input is checked only
 * when the program has no errors of its own, and only its first problem is reported (§10).
 */
export async function resolved(ast: unknown, input?: unknown): Promise<{ errors: Diagnostic[]; view?: Resolved }> {
  const evaluated = await evaluate(ast);
  if (evaluated.errors.length > 0 || !evaluated.value) return { errors: evaluated.errors };
  const r0 = resolve(evaluated.value);
  if (r0.errors.length > 0 || !r0.view || isNoInput(input)) return r0;
  const problem = checkInput(input, evaluated.at);
  if (problem) return { errors: [problem] };
  return { errors: [], view: applyInput(r0.view, input as Input) };
}
