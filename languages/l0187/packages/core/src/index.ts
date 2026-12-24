// SPDX-License-Identifier: MIT
//
// @graffiticode/l0187: the TypeScript mirror of L0187 (docs/l0187-typescript-mirror-plan.md), a
// test-only reference for the Rust compiler in crates/. Never released or installed by the release
// image. Phase 1: the vocabulary and the lexicon; phase 2: evaluation (stage S before resolution); phase 3: the semantic board and
// resolution; phase 4: resource limits, measurement and sizing (stages R and M); phase 5: the
// independent validator.
export { lexicon, type LexiconEntry } from "./lexicon.js";
export * as vocab from "./vocab.js";
export { evaluate, explainParseError, type Diagnostic, type Evaluated } from "./evaluate.js";
export { semantic, type Semantic, type Board } from "./semantic.js";
export { measured, measureBoard, contentBox, type Measure, type Measurement, type Measured } from "./measure.js";
export { LIBRARIES } from "./text.js";
export { validate, type Verdict, type Check } from "./validate.js";
