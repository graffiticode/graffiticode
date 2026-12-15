// SPDX-License-Identifier: MIT
// @graffiticode/l0000-view — the shared View harness (inherited by child languages) and
// L0000's base JSON Form.
export { View, CheckBar } from "./view";
export type {
  FormComponent,
  FormProps,
  CompileError,
  StateAction,
  LanguageReducer,
  LanguageScore,
  Score,
  FormModel,
} from "./view";
export { Form } from "./components/form";
export { CAPTURE_CONTEXT_GLOBAL, isDisplayOnlyCapture, signalCapture } from "./lib/capture";
export type { CapturePhase } from "./lib/capture";
// The relay rule (installation boundary I4): where a view loads its data and
// sends recompiles, so a language with its own View (L0013) accepts exactly
// what this one does.
export { dataSourceFor } from "./lib/api";
export type { DataLoadSource, DataGenerations } from "./lib/api";
