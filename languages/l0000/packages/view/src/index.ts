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
// The parent-grant handshake (G phase 3): a framed View's preview grant, from its host, so a
// language with its own View or signer (L0013, L0176) asks for it exactly as this one does.
export { createParentGrant, pageParentGrant, exactOrigin, grantHost, fetchWithParentGrant, PREVIEW_GRANT_HEADER, PREVIEW_GRANT_HOSTS, AUTH_REQUEST, AUTH_ANSWER, PreviewGrantUnavailable } from "./lib/parent-grant";
export type { ParentGrant } from "./lib/parent-grant";
// Host protocol v3 (instance saves): the session the View runs, for a language with its own View.
export { SaveSession, SAVE_PROTOCOL, SNAPSHOT_FORMAT, SNAPSHOT_LIMITS, withinLimits } from "./lib/save-session";
export type { Snapshot, SaveReply, SnapshotFn, SnapshotDerived, StateChange } from "./lib/save-session";
