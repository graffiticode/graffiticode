// SPDX-License-Identifier: MIT
//
// View is the SHARED, inherited front-end harness. It manages form state, drives
// compile/getData, reads its inputs from the URL search params, and posts state to the host
// via window.parent.postMessage — so it works both embedded in an iframe and standalone. It
// is parameterized by the language-specific `Form`: child languages import this `View` and
// inject their own `Form` (the only language-specific UX). L0000 ships the base `Form` (JSON),
// so its own embed mounts `<View Form={Form} />`.
//
// Compile/getData responses use the envelope `{ data, errors }`: successful output in `data`,
// compile errors in `errors`. The View stores `data` as the form's data model (so recompiles
// operate on real data, not the envelope) and threads `errors` to the Form alongside it.
//
// ── State ──────────────────────────────────────────────────────────────────────────────────
//
// The data model lives in React state and every `apply` re-renders. It used to live in an
// EXTERNAL mutable store (`createState`) that React did not track, which meant a form seeded
// from the `?data=` search param never appeared at all: the seed mutated the store from an
// effect, nothing re-rendered, and the harness kept showing the empty `<div/>` it had already
// committed. Keep state here, and keep the reducer PURE — it is re-run under StrictMode.
//
// ── The action protocol ────────────────────────────────────────────────────────────────────
//
// `init`      replace the model (a fresh load)
// `compiled`  MERGE the compile result over the model. It must not replace: a compile response
//             carries only what the compiler produced, so replacing discards client-side state
//             (focus, in-progress entries) and re-initializes the whole form on every edit.
// `update`    a user edit; merges, and requests a recompile
// `response`  a learner's answer; merges, and requests a recompile
// `focus`     selection tracking; merges under `focus` and does NOT recompile
//
// `loaded`   the stored model arriving from getData. Merges exactly like `compiled`; it is a
//            separate type only so the harness can tell an EXTERNAL load from the echo of an
//            edit the Form itself just reported (see `formModel` below).
//
// `response` and `focus` were previously unhandled, so they fell to the `default:` branch and
// returned the model UNCHANGED — silently discarding every answer a learner typed into an
// L0166/L0179 spreadsheet and every response an L0175 item collected.
//
// ── formModel: which model the Form is rendered from ───────────────────────────────────────
//
// A CONTROLLED Form (the default, `formModel: "live"`) renders whatever the model currently
// says, so it must see every change — including its own edits coming back.
//
// An UNCONTROLLED Form owns its own editing state and only SEEDS from the model. L0166's
// spreadsheet Form — which L0179 injects — is one: its TableEditor builds a ProseMirror
// document from `interaction.cells` and, whenever that object's IDENTITY changes, rebuilds the
// whole document and puts the caret back in A1. Feeding such a Form its own reported edits
// re-seeds it on every keystroke commit: the grid visibly redraws and the selection jumps.
//
// L0166 never hits this because its state lives in an untracked closure that re-renders
// nothing — the editor is seeded once and left alone. `formModel: "loaded"` makes that
// deliberate rather than accidental: the Form renders from the model as last loaded from
// OUTSIDE it (`init`, `loaded`), while `update`/`response` and the compile results they
// trigger keep updating the live model for postMessage, recompiles, and reporting.
//
// A language whose Form needs different semantics for one of these passes `reduce`. It is
// consulted FIRST and returns `undefined` for anything it does not claim, so a language adds
// cases without restating the generic ones. This exists because L0179 injects L0166's
// spreadsheet Form, whose `update` must merge cell text into `data.interaction.cells` rather
// than onto the top level — a shape that has no business being hardcoded here.
//
// ── score: checking is the host's, not the Form's ──────────────────────────────────────────
//
// An assessment language passes `score`, and the View shows a Check button under the Form.
// Check is a toggle: pressing it shows the score and hands the Form `showValidationUI: true`,
// pressing it again hides both, and so does the learner's next change to the model (an
// `update` or `response` that changes nothing does not count) — feedback returns to whatever
// the program's instant-feedback says. Check stays disabled until `score` reports the
// response `complete`. That flag is the one Learnosity sets through cqt, so a Form draws
// feedback from it and nothing else, and never needs to know which host it is in. It is laid
// over what the Form sees only: it is not in the model, so it is never posted or compiled.
// Whether feedback also shows WITHOUT a check (instant feedback) is the program's to say, and
// the Form reads that from the model itself.
//
// ── Host protocol v2 ───────────────────────────────────────────────────────────────────────
//
// Everything is posted to `?origin=` only. v1 hosts read `onload`, `data-updated` and
// `data-expired` and ignore the rest; v2 adds what a host needs to say what the data IS:
//
// `view-status` `loading`           on mount (and on Retry) when there is an item to load.
// `view-status` `loaded`            the initial load was accepted: carries `editSeq: 0`, the
//                                   committed `data` and any non-blocking `errors`. Posted once
//                                   per load even when the load is `{}` or `null`.
// `view-status` `load-diagnostics`  the initial load carried a blocking diagnostic: `errors`,
//                                   no data, and nothing is accepted.
// `view-status` `load-failed`       the load request failed: `reason`.
// `update-result`                   the outcome of the compile for edit `editSeq`: `accepted`
//                                   (with the merged `data` and any warnings), `diagnostics`
//                                   (blocking `errors`, no data) or `failed` (`reason`). Only
//                                   the latest edit's outcome is posted.
// `data-updated`                    unchanged for v1, plus `v`, `phase`, `version`, `editSeq`
//                                   (the edit count) and `source`: `initial` for the empty
//                                   model posted before anything loads, then `load`, `edit` or
//                                   `compiled` for what last changed it.
//
// Every load and compile outcome goes through the reducer, which records it (`outcome`,
// `outcomeCount`) and the Form's `errors` in the same transition as the merge. The posted
// payload is that record, never `state.data`: a local edit that lands in the same batch as the
// acknowledgement must not leak into what is reported as accepted. A compile carries the edit
// count it started from (`editSeq`); the reducer ignores ANY outcome for an edit a later one
// has superseded (accepted, diagnostics or failed, and its errors with it). The request
// counter (`latestCompile`) is separate and only decides which response the async path keeps.
//
// ── Host protocol v3: saving an instance ───────────────────────────────────────────────────
//
// v3 adds saving (lib/save-session.ts has the messages and their rules). A Form reports its
// changes through `state.change` and registers a snapshot function through
// `state.registerSnapshot`. The host says whether it saves this frame (`host-capabilities`);
// only once it says `save: true` does Cmd-S / Ctrl-S in the frame post `save-intent`, does
// leaving the page with unsaved changes ask first, and is a new `save-request` answered (a
// retry of one already in flight is answered either way). A host that never says so (a v1 or v2 host)
// sees nothing new. On `save-request` the View flushes the Form and answers
// `state-snapshot`: a frozen snapshot, `clean` (with the current handle), `rejected`
// (`snapshot-too-large`) or `busy` while another save is in flight. `save-committed` advances
// the frame's base handle in place; `save-failed` keeps the request for a retry (`uncertain`)
// or releases it (`rejected`). The View never saves: the host does, as its user. Messages
// count only from `window.parent` at the exact `?origin=`. `?handle=` (or the `handle` prop)
// names the instance the frame loads and saves onto, and its data load reads it.
import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from "react";
import type { ComponentType, CSSProperties } from "react";
import useSWR from "swr";
import { compile, getData } from "./swr/fetchers";
import { DataLoad, dataSourceFor, type DataLoadSource } from "./lib/api";
import { exactOrigin, pageParentGrant, type ParentGrant } from "./lib/parent-grant";
import { SAVE_PROTOCOL, SaveSession, type SnapshotFn, type StateChange } from "./lib/save-session";
import { isDisplayOnlyCapture, signalCapture, type CapturePhase } from "./lib/capture";
import "./index.css";

export interface CompileError {
  message: string;
  from?: number;
  to?: number;
  severity?: string;
}

export interface StateAction {
  type: string;
  args?: any;
}

/**
 * The harness's own fields on `loaded`, `compiled` and `compile-failed`. A Form never sets
 * them; an action without `editSeq` merges as it always did and is never reported.
 */
interface HarnessAction extends StateAction {
  /** The edit count a compile started from, or 0 for the initial load. */
  editSeq?: number;
  /** The result carried a blocking diagnostic: merge as before, never accept. */
  blocked?: boolean;
  /** The diagnostics that came back with the result. */
  errors?: CompileError[];
  /** Why a compile request failed (`compile-failed`). */
  reason?: string;
}

/** The View's load phase, as `view-status` and `data-updated` report it. */
export type ViewPhase = "none" | "loading" | "loaded" | "load-diagnostics" | "load-failed";

/** What last changed the model. `initial` is the empty model before anything loaded. */
export type DataSource = "initial" | "load" | "edit" | "compiled";

/**
 * What the harness last reported about a load or a compile, exactly as the reducer recorded it
 * in the transition that applied it. `load` and `accepted` carry the committed data.
 */
export type Outcome =
  | { kind: "load"; editSeq: 0; data: any; errors: CompileError[] }
  | { kind: "load-diagnostics"; editSeq: 0; errors: CompileError[] }
  | { kind: "accepted"; editSeq: number; data: any; errors: CompileError[] }
  | { kind: "diagnostics"; editSeq: number; errors: CompileError[] }
  | { kind: "failed"; editSeq: number; reason: string };

// Only a warning or a note doesn't block; anything else does, including a diagnostic with no
// severity. The same rule as `isBlocking` in graffiticode-app's
// packages/core/src/lib/compile-problems.ts, which is the source of truth.
const NON_BLOCKING_SEVERITIES = ["warning", "info"];
export const hasBlocking = (errors: readonly unknown[]): boolean =>
  errors.some((e: any) => !(e && typeof e === "object" && NON_BLOCKING_SEVERITIES.includes(e.severity)));

/**
 * A language's extra reducer cases. Return the next data model to claim an action, or
 * `undefined` to fall through to the generic handling below.
 */
export type LanguageReducer = (data: any, action: StateAction) => any | undefined;

export interface FormProps {
  state: {
    data: any;
    errors: CompileError[];
    apply: (action: StateAction) => void;
    /**
     * Set once the loaded data's staleness deadline (`refreshAt`) has passed while the
     * content was mounted. The View never replaces mounted content on its own; a Form may
     * tell the learner. Absent while nothing has expired.
     */
    expired?: boolean;
    /**
     * Report a change to the instance's state (host protocol v3): the language's own change,
     * L0179's `set-cell`. With `key`, a later change with the same key replaces the earlier
     * pending one. A Form that reports none is never saved. The View always passes it; a host
     * that mounts a Form without the View (the MCP widget) may not, so call it as `change?.()`.
     */
    change?: (change: StateChange, options?: { key?: string }) => void;
    /**
     * Register the function a save calls first: it flushes the Form's active editor (reporting
     * what it holds through `change`) and answers `{ derived }`, the Form's computed values for
     * display, or null. Returns its unregistration. Optional, as `change` is.
     */
    registerSnapshot?: (fn: SnapshotFn) => () => void;
  };
}

export type FormComponent = ComponentType<FormProps>;

/**
 * Which model the Form renders from.
 *
 * `live`   — everything, including the Form's own edits coming back (a controlled Form).
 * `loaded` — only the model as last loaded from outside the Form (an uncontrolled Form that
 *            seeds itself from the model and owns its editing state thereafter).
 */
export type FormModel = "live" | "loaded";

/** A learner's score, as the Check button reports it. */
export interface Score {
  score: number;
  max: number;
  /**
   * Whether the learner has answered everything. `false` keeps Check disabled until they have;
   * absent counts as complete, so a language that does not say never blocks the button.
   */
  complete?: boolean;
}

/**
 * Score the live model, or return `undefined` when it has nothing to check (no answer key, no
 * blanks). Called on every change, so keep it cheap and never throw.
 */
export type LanguageScore = (data: any) => Score | undefined;

/** Actions that represent a user changing the form, and so warrant a recompile. */
const RECOMPILE_ON = new Set(["update", "response"]);

/**
 * Actions that carry a model from OUTSIDE the Form, and so may re-seed an uncontrolled one.
 * `compiled` is absent deliberately: after the initial load every compile is a response to an
 * edit the Form itself reported, and re-seeding from it is the flash this exists to stop.
 */
const EXTERNAL_LOAD = new Set(["init", "loaded"]);

// Normalize a response into the { data, errors } envelope. Accepts a bare value (treated
// as data with no errors) for backward/forward compatibility.
function asEnvelope(payload: any): { data: any; errors: CompileError[] } {
  if (payload && typeof payload === "object" && Array.isArray(payload.errors)) {
    return { data: payload.data ?? null, errors: payload.errors };
  }
  return { data: payload, errors: [] };
}

function hasRenderable(data: any, errors: CompileError[]): boolean {
  if (errors.length > 0) return true;
  if (data === undefined || data === null) return false;
  if (typeof data === "object" && !Array.isArray(data) && Object.keys(data).length === 0) {
    return false;
  }
  return true;
}

const isPlainObject = (v: any): boolean =>
  v !== null && typeof v === "object" && !Array.isArray(v);

// Merge only when both sides are records. A program can compile to an ATOMIC value (`10`, a
// string, an array); spreading one into an object yields `{}` (or index keys), which the
// reducer then saw as "no change" — leaving the model empty and the View blank. A scalar or
// array result REPLACES the model instead. A null result (e.g. a compile that produced only
// errors) leaves the model alone, as the spread always did.
const merge = (data: any, args: any): any => {
  if (args === null || args === undefined) return data;
  return isPlainObject(data) && isPlainObject(args) ? { ...data, ...args } : args;
};

function baseReduce(data: any, { type, args }: StateAction): any {
  switch (type) {
    case "init":
      return isPlainObject(args) ? { ...args } : args;
    case "compiled":
    case "loaded":
    case "update":
    case "response":
      return merge(data, args);
    case "focus":
      return { ...data, focus: args };
    default:
      console.error(`Unimplemented action type: ${type}`);
      return data;
  }
}

/**
 * Structural equality, used to decide whether an action actually changed the model.
 *
 * This replaces `JSON.stringify(a) === JSON.stringify(b)`, which serialized the ENTIRE model
 * twice on every dispatched action. For a spreadsheet of a few hundred cells that is real work
 * on a path that runs on every keystroke, focus change and response — and it is work done to
 * answer a question that usually resolves on the first differing key.
 *
 * Unlike the stringify comparison this is insensitive to key ORDER, which is the intended
 * meaning: a model whose keys were rebuilt in a different order has not changed.
 */
const deepEqual = (a: any, b: any): boolean => {
  if (a === b) return true;
  if (typeof a !== typeof b || a === null || b === null || typeof a !== "object") return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a)) {
    if (a.length !== b.length) return false;
    return a.every((item, i) => deepEqual(item, b[i]));
  }
  const aKeys = Object.keys(a);
  if (aKeys.length !== Object.keys(b).length) return false;
  return aKeys.every((k) => Object.prototype.hasOwnProperty.call(b, k) && deepEqual(a[k], b[k]));
};

interface ViewState {
  data: any;
  /**
   * What the Form is rendered from. Under `formModel: "live"` it is always `data`; under
   * `"loaded"` its IDENTITY only changes on an external load, which is what keeps an
   * uncontrolled Form from re-seeding itself on its own edits.
   */
  renderData: any;
  /** Bumped by each user edit. The compile effect keys off it, never off `data` itself. */
  compileSeq: number;
  /**
   * Bumped whenever `data` changes. Effects that need to run on a real change key off this
   * instead of off a serialization of the whole model.
   */
  version: number;
  /** What last changed `data`. */
  source: DataSource;
  /** The diagnostics the Form shows: from the last load or compile outcome. */
  errors: CompileError[];
  /** The last load or compile outcome. Edits never touch it. */
  outcome?: Outcome;
  /** Bumped by every outcome, including one that left `data` unchanged. */
  outcomeCount: number;
}

const sourceOf = (type: string): DataSource =>
  type === "compiled" ? "compiled" : EXTERNAL_LOAD.has(type) ? "load" : "edit";

const makeReducer =
  (reduce: LanguageReducer | undefined, formModel: FormModel) =>
  (prev: ViewState, action: HarnessAction): ViewState => {
    const harness = typeof action.editSeq === "number";
    const fromCompile = action.type === "compiled" || action.type === "compile-failed";
    // An outcome for an edit a later one has superseded: the later edit's own compile answers
    // for it. Compared with the edit count, never with the request counter.
    if (harness && fromCompile && action.editSeq! < prev.compileSeq) {
      return prev;
    }
    if (action.type === "compile-failed") {
      // The harness's own action: never seen by a language reducer, and changes no data.
      if (!harness) return prev;
      const reason = action.reason ?? "compile failed";
      return {
        ...prev,
        errors: [{ message: reason }],
        outcome: { kind: "failed", editSeq: action.editSeq!, reason },
        outcomeCount: prev.outcomeCount + 1,
      };
    }
    const claimed = reduce ? reduce(prev.data, action) : undefined;
    const data = claimed !== undefined ? claimed : baseReduce(prev.data, action);
    const changed = !(data === prev.data || deepEqual(data, prev.data));
    const reports = harness && (action.type === "compiled" || action.type === "loaded");
    if (!changed && !reports) {
      return prev;
    }
    const next: ViewState = changed
      ? {
          ...prev,
          data,
          renderData:
            formModel === "live" || EXTERNAL_LOAD.has(action.type) ? data : prev.renderData,
          compileSeq: prev.compileSeq + (RECOMPILE_ON.has(action.type) ? 1 : 0),
          version: prev.version + 1,
          source: sourceOf(action.type),
        }
      : prev;
    if (!reports) return next;
    const errors = action.errors ?? [];
    const editSeq = action.editSeq!;
    const load = action.type === "loaded";
    const outcome: Outcome = action.blocked
      ? load
        ? { kind: "load-diagnostics", editSeq: 0, errors }
        : { kind: "diagnostics", editSeq, errors }
      : load
        ? { kind: "load", editSeq: 0, data: next.data, errors }
        : { kind: "accepted", editSeq, data: next.data, errors };
    return { ...next, errors, outcome, outcomeCount: prev.outcomeCount + 1 };
  };

export const View = ({
  Form,
  reduce,
  formModel = "live",
  score,
  id: idProp,
  accessToken: accessTokenProp,
  connection: connectionProp,
  publication: publicationProp,
  handle: handleProp,
}: {
  Form: FormComponent;
  reduce?: LanguageReducer;
  formModel?: FormModel;
  score?: LanguageScore;
  /**
   * The item to load. A host that mounts the View as a React component passes it here; the
   * embeddable /form bundle leaves it out and the View reads `?id=` from the page URL instead.
   */
  id?: string;
  /**
   * Credential for a private item. Without it, `?auth=parent` asks the framing page for a
   * preview grant (lib/parent-grant.ts); otherwise it falls back to `?access_token=`, like `id`.
   */
  accessToken?: string;
  /**
   * Load the caller's stored result for the item through this connection, or a published
   * item's stored result. Fall back to `?connection=` / `?publication=`. Only the initial load
   * uses them; recompiles after an edit or answer never run through a connection.
   */
  connection?: string;
  publication?: string;
  /** The instance to load and save onto (host protocol v3). Falls back to `?handle=`. */
  handle?: string;
}) => {
  const [params] = useState(() => new URLSearchParams(window.location.search));
  const id = idProp ?? params.get("id") ?? undefined;
  const connection = connectionProp ?? params.get("connection") ?? undefined;
  const publication = publicationProp ?? params.get("publication") ?? undefined;
  const [targetOrigin] = useState<string | undefined>(params.get("origin") ?? undefined);
  // The instance this frame loaded, read once: a commit advances the session's base in place,
  // and never reloads.
  const [handle] = useState<string | undefined>(() => handleProp ?? params.get("handle") ?? undefined);
  // `?auth=parent` (G phase 3): the page that framed this View holds its credential, a
  // preview grant, and hands it over by postMessage at `?origin=` (lib/parent-grant.ts). The
  // URL then never carries one, and `?access_token=` is ignored. A host passing `accessToken`
  // as a prop keeps it. Without an exact `?origin=` there is no parent to ask: the View loads
  // as a public item.
  const parentAuth = !accessTokenProp && params.get("auth") === "parent";
  // The page's one handshake (lib/parent-grant.ts pageParentGrant), shared with anything else
  // on the page that asks (L0176's signer). It lives as long as the page: never disposed on
  // unmount, which StrictMode's mount, unmount, mount would do while it is still in use.
  const [previewGrant] = useState<ParentGrant | undefined>(() => (parentAuth ? pageParentGrant(targetOrigin) : undefined));
  const accessToken = accessTokenProp ?? (parentAuth ? undefined : params.get("access_token") ?? undefined);
  // Opened by a camera (C5): load and render, never recompile (lib/capture.ts). Read once:
  // the camera sets it before any page script runs. In the same first render, before anything
  // (the "Loading…" placeholder included) is committed, tell a camera offering the readiness
  // protocol that this View takes part and is loading, so it never photographs the placeholder.
  const [displayOnly] = useState(() => {
    const capture = isDisplayOnlyCapture();
    if (capture) signalCapture("loading");
    return capture;
  });

  const reducer = useMemo(() => makeReducer(reduce, formModel), [reduce, formModel]);
  const [state, apply] = useReducer(reducer, undefined, (): ViewState => ({
    data: {},
    renderData: {},
    compileSeq: 0,
    version: 0,
    source: "initial",
    errors: [],
    outcomeCount: 0,
  }));
  const { data, renderData, compileSeq, version, source, errors, outcome, outcomeCount } = state;

  // The save session (host protocol v3, lib/save-session.ts): one per mounted frame, for the
  // program it loaded. None in the display-only capture context, or without an item.
  const [session] = useState<SaveSession | null>(() => (id && !displayOnly ? new SaveSession(id, handle ?? null) : null));
  const change = useCallback((c: StateChange, options?: { key?: string }) => session?.change(c, options), [session]);
  const registerSnapshot = useCallback((fn: SnapshotFn) => session?.registerSnapshot(fn) ?? (() => {}), [session]);
  const [saving, setSaving] = useState(false);
  // Read by the message handler: a new save request is answered only while the host saves this frame.
  const savingRef = useRef(false);
  const [dirty, setDirty] = useState(false);
  useEffect(() => session?.subscribe(() => setDirty(session.dirty)), [session]);
  // The host's messages, from the window that framed this View at its exact origin only.
  const hostOrigin = exactOrigin(targetOrigin);
  useEffect(() => {
    if (!session || !hostOrigin) return;
    const onMessage = (event: MessageEvent) => {
      if (event.source !== window.parent || event.origin !== hostOrigin) return;
      const message = event.data;
      if (!message || typeof message !== "object" || message.v !== SAVE_PROTOCOL) return;
      switch (message.type) {
        case "host-capabilities":
          savingRef.current = message.save === true;
          setSaving(savingRef.current);
          break;
        case "save-request": {
          const reply = session.request(message.requestId, { allowNew: savingRef.current });
          if (reply) window.parent.postMessage(reply, hostOrigin);
          break;
        }
        case "save-committed":
          session.committed(message.requestId, message.handle);
          break;
        case "save-failed":
          session.failed(message.requestId, message.outcome);
          break;
      }
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [session, hostOrigin]);
  // Cmd-S / Ctrl-S inside the frame never reaches the host's page: the View asks the host to
  // save, once the host has said it saves this frame.
  useEffect(() => {
    if (!saving || !hostOrigin) return;
    const onKey = (event: KeyboardEvent) => {
      if (!(event.metaKey || event.ctrlKey) || event.altKey || event.key.toLowerCase() !== "s") return;
      event.preventDefault();
      window.parent.postMessage({ type: "save-intent", v: SAVE_PROTOCOL }, hostOrigin);
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [saving, hostOrigin]);
  // Unsaved changes in a frame its host saves: leaving asks first.
  useEffect(() => {
    if (!saving || !dirty) return;
    const onUnload = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", onUnload);
    return () => window.removeEventListener("beforeunload", onUnload);
  }, [saving, dirty]);

  const post = (message: any) => {
    if (targetOrigin) window.parent.postMessage(message, targetOrigin);
  };
  // The load phase. A ref, set before the action it describes is dispatched, so the
  // `data-updated` that action causes reports the phase it reached.
  const phase = useRef<ViewPhase>(id ? "loading" : "none");

  // Initialize from a `data` search param on first load.
  useEffect(() => {
    const seed = params.get("data");
    if (seed) apply({ type: "init", args: JSON.parse(seed) });
  }, []);

  // Announce load to the host.
  useEffect(() => {
    post({ type: "onload", data });
    if (id) post({ type: "view-status", v: 2, phase: "loading" });
  }, []);

  // Post state to the host whenever it changes.
  //
  // Keyed on the reducer's own version counter. It used to be keyed on `JSON.stringify(data)`,
  // which serialized the whole model on EVERY render rather than only when something changed —
  // and the reducer already knows the answer, because it returns `prev` untouched when an action
  // changes nothing.
  useEffect(() => {
    post({ type: "data-updated", data, v: 2, phase: phase.current, version, editSeq: compileSeq, source });
  }, [version]);

  // Post each load and compile outcome, from the record the reducer committed with it.
  useEffect(() => {
    if (outcomeCount === 0 || !outcome) return;
    switch (outcome.kind) {
      case "load":
        post({ type: "view-status", v: 2, phase: "loaded", editSeq: 0, data: outcome.data, errors: outcome.errors });
        break;
      case "load-diagnostics":
        post({ type: "view-status", v: 2, phase: "load-diagnostics", errors: outcome.errors });
        break;
      case "accepted":
        post({ type: "update-result", v: 2, outcome: "accepted", editSeq: outcome.editSeq, data: outcome.data, errors: outcome.errors });
        break;
      case "diagnostics":
        post({ type: "update-result", v: 2, outcome: "diagnostics", editSeq: outcome.editSeq, errors: outcome.errors });
        break;
      case "failed":
        post({ type: "update-result", v: 2, outcome: "failed", editSeq: outcome.editSeq, reason: outcome.reason });
        break;
    }
  }, [outcomeCount]);

  // Fetch stored data when an id is present.
  //
  // Revalidation is off: this is a one-shot load, and a background refetch on window focus
  // would re-apply the STORED model over whatever the learner has since entered — the form
  // silently reverting when you tab away and back.
  // The generations the api's /form named for this item's data (B4), in the key and the URL.
  // The host's attesting relay, for loads and recompiles, when the host opened the
  // view through one (lib/api.ts dataSourceFor; installation boundary I4).
  const [dataGenerations] = useState<DataLoadSource>(() => (id ? dataSourceFor(window.location.search, id, { connection, origin: targetOrigin }) : {}));
  // The grant is never in the key: renewing it must not reload the item.
  const dataKey = id ? { accessToken, ...(previewGrant ? { auth: "parent" } : {}), id, connection, publication, ...(handle ? { handle } : {}), ...dataGenerations } : null;
  const loadData = (key: NonNullable<typeof dataKey>) => getData({ ...key, previewGrant });
  const getDataResp = useSWR(dataKey, loadData, {
    revalidateOnFocus: false,
    revalidateOnReconnect: false,
    revalidateIfStale: false,
  });

  // Apply the loaded data in an EFFECT. Applying it during render (as this used to) both
  // mutated state mid-render and re-ran on every subsequent render, because the SWR result
  // stays populated — the old code only escaped that loop by flipping its own fetch key to
  // null, which is what let a warm cache entry re-apply a stale model later.
  //
  // `refreshAt` (B4) is a staleness deadline, not permission to reload: once content is
  // mounted, its deadline passing never replaces it (an assessment may already be under way,
  // edits or not); the View reports the expiry instead (`expired` to the Form,
  // `data-expired` to the host). Only a load that has expired BEFORE any content was
  // initialized from it (a warm SWR entry on remount) is loaded again, through the same
  // GET /data and credentials, and only once. Without a deadline, nothing changes.
  //
  // Content is initialized from ONE load. The SWR entry is shared by every View mounted for
  // the same item, so a later update (another View's reload) must never reach a View that
  // already has content: it would overwrite the learner's work.
  const initialized = useRef(false);
  const refreshedBeforeInit = useRef(false);
  const [expiresAt, setExpiresAt] = useState<number | undefined>(undefined);
  const [expired, setExpired] = useState(false);
  // Why a reload before initialization failed, if it did.
  const [reloadError, setReloadError] = useState<unknown>(undefined);
  const reasonOf = (err: unknown) => String((err as { message?: string })?.message ?? err);
  // A reload (the expired-before-init reload, or Retry) failed. Posted here, once per failure:
  // an effect keyed on the error would miss a failure the earlier SWR error masks.
  const failReload = (err: unknown) => {
    const error = err ?? new Error("reload failed");
    setReloadError(error);
    if (initialized.current) return;
    phase.current = "load-failed";
    post({ type: "view-status", v: 2, phase: "load-failed", reason: reasonOf(error) });
  };
  const initializeFrom = (raw: any) => {
    if (initialized.current || raw === undefined) return;
    initialized.current = true;
    const load = raw instanceof DataLoad ? raw : new DataLoad(raw);
    const env = asEnvelope(load.payload);
    // A blocking diagnostic is reported even when the load has no data, and nothing is
    // accepted; the Form still gets what came back, as before.
    const blocked = hasBlocking(env.errors);
    phase.current = blocked ? "load-diagnostics" : "loaded";
    apply({ type: "loaded", args: env.data, editSeq: 0, blocked, errors: env.errors } as HarnessAction);
    setExpiresAt(load.refreshAt);
  };
  useEffect(() => {
    if (getDataResp.data === undefined || initialized.current) return;
    const load = getDataResp.data instanceof DataLoad ? getDataResp.data : new DataLoad(getDataResp.data);
    if (load.refreshAt !== undefined && load.refreshAt <= Date.now() && !refreshedBeforeInit.current) {
      refreshedBeforeInit.current = true;
      // Fetched here with the same key and credentials, and initialized from directly: SWR
      // reports no change when the reload is identical, so this effect may never run again.
      // The shared entry takes the fresh load (other Views already initialized ignore it).
      if (dataKey) {
        loadData(dataKey).then(
          (fresh) => {
            getDataResp.mutate(fresh, { revalidate: false });
            initializeFrom(fresh);
          },
          failReload,
        );
      }
      return;
    }
    initializeFrom(load);
  }, [getDataResp.data]);

  // The deadline of the mounted content: reported when it passes, never acted on. A delay
  // past what setTimeout can hold (about 24 days) is not scheduled.
  useEffect(() => {
    if (expiresAt === undefined) return;
    const report = () => {
      setExpired(true);
      if (targetOrigin) {
        window.parent.postMessage({ type: "data-expired", refreshAt: new Date(expiresAt).toISOString() }, targetOrigin);
      }
    };
    const delay = expiresAt - Date.now();
    if (delay <= 0) {
      report();
      return;
    }
    if (delay > 2 ** 31 - 1) return;
    const timer = setTimeout(report, delay);
    return () => clearTimeout(timer);
  }, [expiresAt]);

  // An expired load the same credentials couldn't load again: nothing was initialized from
  // it, the error screen says why, and the host is told it expired.
  useEffect(() => {
    if (reloadError === undefined || initialized.current) return;
    const stale = getDataResp.data instanceof DataLoad ? getDataResp.data.refreshAt : undefined;
    if (targetOrigin && stale !== undefined) {
      window.parent.postMessage({ type: "data-expired", refreshAt: new Date(stale).toISOString() }, targetOrigin);
    }
  }, [reloadError]);

  // Recompile after a user edit.
  //
  // Deliberately NOT SWR: a compile is a mutation, not a cacheable query. Keying it on the
  // data (as this used to) meant returning a cell to a value it already held replayed an
  // OLDER compiled snapshot straight out of the cache, reverting the sheet. A bare request
  // with last-write-wins ordering has no cache to go stale.
  //
  // Never in the display-only capture context: there the model the Form reports is rendered
  // as it stands, and nothing is posted.
  //
  // `seq` is the REQUEST counter and only decides which response is kept. `editSeq` is the
  // edit count this request answers; every outcome reported to the host carries it.
  const latestCompile = useRef(0);
  useEffect(() => {
    if (compileSeq === 0 || !id || displayOnly) return;
    const seq = ++latestCompile.current;
    const editSeq = compileSeq;
    if (targetOrigin) {
      window.parent.postMessage({ focus: { type: "update", value: data } }, targetOrigin);
    }
    let cancelled = false;
    (async () => {
      try {
        // Through the host's attesting relay, when the view was opened through one (I4).
        const out = await compile({ accessToken, previewGrant, id, data, generation: dataGenerations.generation, compileEndpoint: dataGenerations.compileEndpoint });
        // Drop a response that a newer edit has already superseded, so a slow compile can
        // never overwrite a faster one that started later.
        if (cancelled || seq !== latestCompile.current) return;
        // Every outcome, and the errors it shows, goes through the reducer, which drops it if a
        // later edit has already been applied (it may be queued in this same batch, before
        // this request's successor has even started).
        const env = asEnvelope(out);
        const blocked = hasBlocking(env.errors);
        apply({ type: "compiled", args: env.data, editSeq, blocked, errors: env.errors } as HarnessAction);
      } catch (err: any) {
        if (!cancelled && seq === latestCompile.current) {
          apply({ type: "compile-failed", editSeq, reason: reasonOf(err) } as HarnessAction);
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [compileSeq]);

  // The Form sees `renderData`; everything else here (postMessage, recompiles) uses the live
  // `data`. They are the same object unless the language asked for `formModel: "loaded"`, and
  // the fallback covers the one case where they can disagree about EXISTENCE rather than
  // content: a model that arrived without ever passing through an external load.
  const formData = hasRenderable(renderData, []) ? renderData : data;

  // Checking. A change the learner makes hides the result again; a compile does not, since it
  // only echoes a change that already did. Keyed on `compileSeq`, which moves only when an
  // `update`/`response` actually changed the model: L0179 reports both on every caret move, and
  // clearing on the action alone wiped the check the moment the learner clicked a cell.
  const [checked, setChecked] = useState(false);
  useEffect(() => setChecked(false), [compileSeq]);
  // Scored from the live model, which under `formModel: "loaded"` is not what the Form renders.
  const result = useMemo(
    () => (score && errors.length === 0 ? score(data) : undefined),
    [score, data, errors],
  );
  const shown =
    checked && result && isPlainObject(formData) ? { ...formData, showValidationUI: true } : formData;
  const formState = useMemo(
    () => ({ data: shown, errors, apply, change, registerSnapshot, ...(expired ? { expired: true } : {}) }),
    [shown, errors, expired, change, registerSnapshot],
  );

  // Render priority: real content first; otherwise surface why there's none.
  // A getData failure (e.g. a stale/expired token 401ing a public read) used to
  // fall through to a blank `<div/>` with no console output — indistinguishable
  // from "still loading" and impossible to diagnose. Show the error (and a
  // retry) instead. Once data has loaded, a later revalidation error is ignored
  // so the form isn't replaced by an error screen.
  const retry = useCallback(() => {
    setReloadError(undefined);
    if (!dataKey) return;
    phase.current = "loading";
    post({ type: "view-status", v: 2, phase: "loading" });
    loadData(dataKey).then(
      (fresh) => {
        getDataResp.mutate(fresh, { revalidate: false });
        initializeFrom(fresh);
      },
      failReload,
    );
  }, [getDataResp, dataKey]);
  // The latest failure first: after a failed Retry, its reason, not the original one.
  const loadError = reloadError ?? getDataResp.error;

  // The initial load failed. Reload failures post their own (`failReload`). A failure after
  // content was initialized is ignored here as it is on screen.
  useEffect(() => {
    if (!getDataResp.error || initialized.current) return;
    phase.current = "load-failed";
    post({ type: "view-status", v: 2, phase: "load-failed", reason: reasonOf(getDataResp.error) });
  }, [getDataResp.error]);

  // What the camera is told (lib/capture.ts). `ready` is never decided here: it is signalled by
  // <CaptureReady/>, a sibling rendered after the Form, from its own effect, so it runs only once
  // the Form has committed (React commits the whole tree before any effect, and runs a later
  // sibling's effects after the Form's). Deciding it from the load state alone was wrong: the
  // load resolves a render before the reducer has the data and the Form mounts.
  //
  // Here: `loading` until then, `failed` when the load failed, and `failed` too when a load was
  // applied and left nothing to render (a blank page is not something to photograph). Once the
  // Form is mounted, nothing (null): the View never moves the camera back from `ready`.
  const renderable = hasRenderable(data, errors);
  const capturePhase: CapturePhase | null = renderable
    ? null
    : loadError
      ? "failed"
      : initialized.current && !getDataResp.isLoading
        ? "failed"
        : "loading";
  const captureReason =
    capturePhase !== "failed" ? undefined : loadError ? reasonOf(loadError) : "the form has nothing to render";
  useEffect(() => {
    if (displayOnly && capturePhase) signalCapture(capturePhase, captureReason);
  }, [displayOnly, capturePhase, captureReason]);
  const ready = displayOnly ? <CaptureReady /> : null;

  if (renderable) {
    if (!result) {
      return (
        <>
          <Form state={formState} />
          {ready}
        </>
      );
    }
    return (
      <>
        <Form state={formState} />
        <CheckBar result={result} checked={checked} onToggle={() => setChecked((c) => !c)} />
        {ready}
      </>
    );
  }
  if (loadError) {
    return (
      <div role="alert" style={MESSAGE_STYLE}>
        <p style={{ margin: 0, fontWeight: 600 }}>Couldn’t load this form.</p>
        <p style={{ margin: "4px 0 12px", color: "#555" }}>
          {reasonOf(loadError)}
        </p>
        <button type="button" style={RETRY_STYLE} onClick={retry}>
          Retry
        </button>
      </div>
    );
  }
  if (getDataResp.isLoading) {
    return (
      <div role="status" aria-live="polite" style={MESSAGE_STYLE}>
        Loading…
      </div>
    );
  }
  return <div />;
};

/**
 * Rendered after the Form, in the capture context only: its effect runs after the Form (and
 * everything before it) has committed, and tells the camera the View is `ready`. It renders
 * nothing, so it changes nothing the camera photographs.
 */
const CaptureReady = () => {
  useEffect(() => {
    signalCapture("ready");
  }, []);
  return null;
};

/**
 * The host's Check button and the score it reveals. Exported for hosts that mount a Form without
 * the View (the MCP widget), so every one of our hosts checks the same way.
 *
 * Drawn as player chrome — its own bordered strip, set apart from the question — because it is
 * the host's control, not part of the interaction. It is a toggle (`aria-pressed`), disabled
 * until the response is complete; a check already showing can always be hidden.
 */
export const CheckBar = ({
  result,
  checked,
  onToggle,
}: {
  result: Score;
  checked: boolean;
  onToggle: () => void;
}) => {
  const waiting = !checked && result.complete === false;
  return (
    <div role="group" aria-label="Check your answers" style={CHECK_BAR_STYLE}>
      <button
        type="button"
        aria-pressed={checked}
        style={{ ...CHECK_BUTTON_STYLE, ...(checked ? CHECK_BUTTON_ON : {}), ...(waiting ? CHECK_BUTTON_OFF : {}) }}
        onClick={onToggle}
        disabled={waiting}
      >
        Check
      </button>
      <span aria-live="polite" style={{ color: "#52525b", minWidth: "10em" }}>
        {checked
          ? `${result.score} of ${result.max} points`
          : waiting
            ? "Answer everything to check."
            : ""}
      </span>
    </div>
  );
};

const CHECK_BAR_STYLE: CSSProperties = {
  display: "flex",
  alignItems: "center",
  justifyContent: "center",
  gap: "12px",
  margin: "12px auto 0",
  maxWidth: "64rem",
  padding: "10px 16px",
  border: "1px solid #d4d4d8",
  borderRadius: "8px",
  background: "#f4f4f5",
  font: "14px/1.4 system-ui, sans-serif",
  boxSizing: "border-box",
};

const CHECK_BUTTON_STYLE: CSSProperties = {
  padding: "8px 16px",
  border: "1px solid #18181b",
  borderRadius: "6px",
  background: "#18181b",
  color: "#fff",
  fontWeight: 500,
  cursor: "pointer",
};

/** Pressed: the check is showing, and pressing again hides it. */
const CHECK_BUTTON_ON: CSSProperties = {
  background: "#fff",
  color: "#18181b",
};

const CHECK_BUTTON_OFF: CSSProperties = {
  opacity: 0.45,
  cursor: "default",
};

const MESSAGE_STYLE: CSSProperties = {
  display: "flex",
  flexDirection: "column",
  alignItems: "center",
  justifyContent: "center",
  height: "100%",
  padding: "24px",
  textAlign: "center",
  font: "14px/1.4 system-ui, sans-serif",
};

const RETRY_STYLE: CSSProperties = {
  padding: "6px 14px",
  border: "1px solid #888",
  borderRadius: "4px",
  background: "#fff",
  cursor: "pointer",
};
