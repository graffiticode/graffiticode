// The interpreter manifest: how each language's results are produced and how
// they may be stored, once the interpreter pass exists
// (docs/graffiticode-interpreter-design.md §11; docs/graffiticode-interpreter-plan.md,
// P1c and B2). The API reads it; a language server can't change it.
//
// It is kept apart from the protected registry on purpose. REGISTRY_VERSION is
// bound into tokens, broker receipts, admitted plans and stored artifacts, and
// a change to it is rolled out across services (P1b). Declaring or changing how
// a language is interpreted touches none of those, so it has its own version.
// Changes here are still security-relevant: a declaration caps how a
// language's results may be cached, so a looser cap can put a result where it
// must not go. Review them as such and bump INTERPRETER_MANIFEST_VERSION.
//
// Declarations only describe what a language may do. Activation is separate:
// a language is interpreted only while its INTERPRETER_LNNNN (reads) or
// COMMANDS_LNNNN (effects) flag is on in the API's environment, and each flag
// change moves its compile generation (plan, "Rollback procedures").
//
// Shape: lang -> declaration. A language without one is compile-only.
//   interpreter  "compile-only": today's POST /compile, run at the stage's
//                turn by the API's legacy adapter. "interpreter": the
//                language's Rust service compiles to a model and
//                POST /interpret evaluates it.
//   cacheCaps    per mode, the least restrictive cache class the language's
//                results may have. The API applies the stricter of this cap
//                and what the result says, so a language can tighten its
//                class but never loosen it past the cap.
//                  evaluate  a result that feeds the next stage
//                  present   the result the final consumer receives
//   interprets   other languages whose models this language interprets: the
//                approved producer -> interpreter pairs. One mapping drives
//                both routing and provenance checks.
//   operations   the interpreter protocol operations the language's service
//                implements (design §9, "Capability declarations"): `get`
//                (evaluate a model), `start` (run a command's effects) and
//                `dispatch` (deliver an event to a run). These are not Broker
//                operations (`learnosity.write-items`, ...), which stay in
//                the protected registry. A declaration says what is
//                implemented, whatever the activation flags say now: L0176
//                declares `start` while COMMANDS_L0176 is off as much as on.
//                Every interpreter declares `get`; compile-only declares
//                nothing (it has no /interpret).
//   dispatchEvents  the events `dispatch` accepts. Only a language that
//                declares `dispatch` may declare any.
//   changes      the instance-state changes the language's `apply` folds
//                (docs/form-state-and-instances.md §3.4), e.g. L0179's
//                `set-cell`. Absent means none: POST /state refuses a
//                language that declares none, and a handle is never read for
//                it. Only an interpreter may declare any.
//   saveTargets  where a host's save of the language's form goes (§4.1):
//                `instance` (an instance state, needing declared changes) and
//                `itembank` (the connection's external write, L0176). Absent
//                means none: the host offers no Save.
//
// Preflight for new work (execution observation plan W1): the API refuses
// new work in an operation a stage's language doesn't declare with
// `event-not-understood`, before anything is allocated. POST /command and the
// compile bridge are implicitly `start`, so every write stage of the chain
// must declare it. A key that already holds a command is served from its
// record whatever this says now (B5 §6).

export const INTERPRETER_MANIFEST_VERSION = 16;

// From loosest to strictest.
export const CACHE_CLASSES = Object.freeze(["immutable", "shared", "private", "no-store"] as const);
export type CacheClass = typeof CACHE_CLASSES[number];

export const INTERPRET_MODES = Object.freeze(["evaluate", "present"] as const);
export type InterpretMode = typeof INTERPRET_MODES[number];

// The interpreter protocol's operations (design §9, §11).
export const INTERPRET_OPERATIONS = Object.freeze(["get", "start", "dispatch"] as const);
export type InterpretOperation = typeof INTERPRET_OPERATIONS[number];

// Where a host's save goes (docs/form-state-and-instances.md §4.1).
export const SAVE_TARGETS = Object.freeze(["instance", "itembank"] as const);
export type SaveTarget = typeof SAVE_TARGETS[number];

export type InterpreterDeclaration = Readonly<{
  interpreter: "compile-only" | "interpreter";
  cacheCaps: Readonly<Record<InterpretMode, CacheClass>>;
  interprets?: readonly string[];
  operations: readonly InterpretOperation[];
  dispatchEvents: readonly string[];
  changes?: readonly string[];
  saveTargets?: readonly SaveTarget[];
}>;

// Languages are added as each is upgraded (plan Track C). A declaration turns
// nothing on by itself: the API interprets a language only while its
// INTERPRETER_LNNNN is "on".
//   0000  C7: the kernel (docs/c7-l0000-interpreter-plan.md). Every model is a
//         plan (it declares no input independence, D1b), and its results
//         depend only on the program and its input: immutable in either mode.
//         Two shapes are never interpreted, whatever this says: the JSON
//         data-task shape (D1) and any program with a `use` node, whose schema
//         fetch doesn't reach the stage cache's key or expiry (D4); the API
//         keeps both on the legacy path (interpret.js, legacyOnlyTask). Inert
//         until INTERPRETER_L0000=on.
//   0184  C1: charts. A program that doesn't read its input is a value model;
//         one that does (`rows data use "0185"`) is a plan the kernel
//         evaluates. Its results carry nothing that expires or is private, so
//         they may be cached as immutable in either mode.
//   0186  C1: FigJam boards. Upstream data never reaches a board, so every
//         program that doesn't read its input (all of the corpus) is a value
//         model; immutable in either mode, as L0184.
//   0175  C1: Grade 5 ELA items. An item is composed from its program alone, so
//         every program that doesn't read its input (all of the corpus) is a
//         value model; immutable in either mode.
//   0187  C1 from its first release: declarative FigJam boards (Rust only).
//         Upstream data never reaches a board and layout is deterministic per
//         profile, so a program that doesn't read its input is a value model;
//         immutable in either mode, as L0186.
//   0189  R1 slice 2: software visualization (Rust only; docs/l0189-language-design.md
//         §10). Every program reads its input, the view settings (view id,
//         overrides, pins, a baseline), so every model is a plan the kernel
//         evaluates against the stage's input. The result is a function of the
//         program and that input, the baseline's source graph included, with
//         nothing that expires or is private: immutable in either mode, keyed
//         by the input's digest. Inert until INTERPRETER_L0189=on.
//   0182  C4, ordinary C1-style interpretation: the pure survey draw and immutable
//         published survey sets make an input-independent program a complete
//         value model, interpreted by identity. Input-reading programs remain
//         ordinary kernel plans. No assignment table or getOrCreate; immutable
//         in both modes. Activation remains a separately approved API flag.
//   0174, 0179, 0181, 0183  C2: languages that read their input (forms,
//         spreadsheets, flashcard decks, concept webs). They don't declare input
//         independence, so every model is a plan the kernel evaluates against
//         the stage's input; L0174's PROG merges upstream data at run time. Their
//         results depend only on the program and its input, with nothing that
//         expires or is private, so immutable in either mode (the stage cache is
//         keyed by the input's digest).
//   0003, 0010, 0014, 0177, 0178, 0180  C2 batch 2: the rest of the languages
//         that read their input. Plans, immutable in either mode, as batch 1.
//         L0014 translates through its TransLaTeX worker when interpreted, as it
//         does when compiled; the translation is deterministic for the rule set
//         and source.
//   0185  C3: fetch & shape data (docs/c3-l0185-interpreter-plan.md). Every
//         model is a plan, and fetching runs only at interpret. The cap is
//         immutable on purpose: the language claims `shared` itself, expiring
//         5 minutes after its earliest fetch, for every result that fetched
//         (checked over its whole corpus), and a fetch-free result stays
//         immutable. A `shared` cap would downgrade fetch-free results to
//         shared with no expiry.
//   0176  C6 part 2: Learnosity (docs/c6-l0176-reads-plan.md). Every model is a
//         plan (`init` is implicit). Only `present` signs (the system preview
//         session, gateway-only): its result carries an expiring signature and
//         is never stored, so present is no-store, and the server answers it
//         `cache: false` too, errors included, for the legacy path. An
//         `evaluate` result is the activity unsigned, a function of the program
//         and its input (deterministic ids, no session id), and acts on nothing
//         (the kernel refuses every protected call in it): immutable, within its
//         input's own expiry. No `interprets` (L0158 stays on its /form
//         redirect; a follow-up).
//   0013  C5d: snapshots (docs/c5d-snapshot-commands-plan.md, decision 1). A
//         capture is an effect, and its result is a URL into a bucket a later
//         capture overwrites, so no L0013 result is ever stored, in either
//         mode: no-store caps both. Under commands a snap is never answered
//         from a cache (today's compile-only L0013 is cacheable, and an
//         identical compile is served from the cache without snapping unless
//         `refresh` is passed). Inert until INTERPRETER_L0013=on (C5d
//         activation step 1).
const GET: readonly InterpretOperation[] = Object.freeze(["get"]);
const GET_START: readonly InterpretOperation[] = Object.freeze(["get", "start"]);
const NO_EVENTS: readonly string[] = Object.freeze([]);

export const INTERPRETER_DECLARATIONS: Readonly<Record<string, InterpreterDeclaration>> = Object.freeze({
  "0000": Object.freeze({
    interpreter: "interpreter",
    cacheCaps: Object.freeze({ evaluate: "immutable", present: "immutable" }),
    operations: GET,
    dispatchEvents: NO_EVENTS,
  }),
  "0003": Object.freeze({
    interpreter: "interpreter",
    cacheCaps: Object.freeze({ evaluate: "immutable", present: "immutable" }),
    operations: GET,
    dispatchEvents: NO_EVENTS,
  }),
  "0010": Object.freeze({
    interpreter: "interpreter",
    cacheCaps: Object.freeze({ evaluate: "immutable", present: "immutable" }),
    operations: GET,
    dispatchEvents: NO_EVENTS,
  }),
  "0013": Object.freeze({
    interpreter: "interpreter",
    cacheCaps: Object.freeze({ evaluate: "no-store", present: "no-store" }),
    operations: GET_START,
    dispatchEvents: NO_EVENTS,
  }),
  "0014": Object.freeze({
    interpreter: "interpreter",
    cacheCaps: Object.freeze({ evaluate: "immutable", present: "immutable" }),
    operations: GET,
    dispatchEvents: NO_EVENTS,
  }),
  "0174": Object.freeze({
    interpreter: "interpreter",
    cacheCaps: Object.freeze({ evaluate: "immutable", present: "immutable" }),
    operations: GET,
    dispatchEvents: NO_EVENTS,
  }),
  "0175": Object.freeze({
    interpreter: "interpreter",
    cacheCaps: Object.freeze({ evaluate: "immutable", present: "immutable" }),
    operations: GET,
    dispatchEvents: NO_EVENTS,
  }),
  "0176": Object.freeze({
    interpreter: "interpreter",
    cacheCaps: Object.freeze({ evaluate: "immutable", present: "no-store" }),
    operations: GET_START,
    dispatchEvents: NO_EVENTS,
    saveTargets: Object.freeze(["itembank"] as const),
  }),
  "0177": Object.freeze({
    interpreter: "interpreter",
    cacheCaps: Object.freeze({ evaluate: "immutable", present: "immutable" }),
    operations: GET,
    dispatchEvents: NO_EVENTS,
  }),
  "0178": Object.freeze({
    interpreter: "interpreter",
    cacheCaps: Object.freeze({ evaluate: "immutable", present: "immutable" }),
    operations: GET,
    dispatchEvents: NO_EVENTS,
  }),
  // The instance-state pilot (docs/form-state-and-instances.md): a save folds
  // the form's `set-cell` changes into an instance state.
  "0179": Object.freeze({
    interpreter: "interpreter",
    cacheCaps: Object.freeze({ evaluate: "immutable", present: "immutable" }),
    operations: GET,
    dispatchEvents: NO_EVENTS,
    changes: Object.freeze(["set-cell"]),
    saveTargets: Object.freeze(["instance"] as const),
  }),
  "0180": Object.freeze({
    interpreter: "interpreter",
    cacheCaps: Object.freeze({ evaluate: "immutable", present: "immutable" }),
    operations: GET,
    dispatchEvents: NO_EVENTS,
  }),
  "0181": Object.freeze({
    interpreter: "interpreter",
    cacheCaps: Object.freeze({ evaluate: "immutable", present: "immutable" }),
    operations: GET,
    dispatchEvents: NO_EVENTS,
  }),
  "0182": Object.freeze({
    interpreter: "interpreter",
    cacheCaps: Object.freeze({ evaluate: "immutable", present: "immutable" }),
    operations: GET,
    dispatchEvents: NO_EVENTS,
  }),
  "0183": Object.freeze({
    interpreter: "interpreter",
    cacheCaps: Object.freeze({ evaluate: "immutable", present: "immutable" }),
    operations: GET,
    dispatchEvents: NO_EVENTS,
  }),
  "0184": Object.freeze({
    interpreter: "interpreter",
    cacheCaps: Object.freeze({ evaluate: "immutable", present: "immutable" }),
    operations: GET,
    dispatchEvents: NO_EVENTS,
  }),
  "0185": Object.freeze({
    interpreter: "interpreter",
    cacheCaps: Object.freeze({ evaluate: "immutable", present: "immutable" }),
    operations: GET,
    dispatchEvents: NO_EVENTS,
  }),
  "0186": Object.freeze({
    interpreter: "interpreter",
    cacheCaps: Object.freeze({ evaluate: "immutable", present: "immutable" }),
    operations: GET,
    dispatchEvents: NO_EVENTS,
  }),
  "0187": Object.freeze({
    interpreter: "interpreter",
    cacheCaps: Object.freeze({ evaluate: "immutable", present: "immutable" }),
    operations: GET,
    dispatchEvents: NO_EVENTS,
  }),
  "0189": Object.freeze({
    interpreter: "interpreter",
    cacheCaps: Object.freeze({ evaluate: "immutable", present: "immutable" }),
    operations: GET,
    dispatchEvents: NO_EVENTS,
  }),
});

// What an undeclared language is: today's protocol, with no cap beyond what
// its compile envelope already says.
export const COMPILE_ONLY: InterpreterDeclaration = Object.freeze({
  interpreter: "compile-only",
  cacheCaps: Object.freeze({ evaluate: "immutable", present: "immutable" }),
  operations: Object.freeze([]),
  dispatchEvents: NO_EVENTS,
});

const normalizeLang = (lang: unknown): string => String(lang ?? "").replace(/^L/i, "").padStart(4, "0");
const LANG_RE = /^\d{4}$/;
const EVENT_RE = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;

// A language's declaration, or COMPILE_ONLY when it has none.
export const interpreterDeclarationFor = (
  lang: unknown,
  declarations: Readonly<Record<string, InterpreterDeclaration>> = INTERPRETER_DECLARATIONS,
): InterpreterDeclaration => declarations[normalizeLang(lang)] ?? COMPILE_ONLY;

// Whether a language's declaration (COMPILE_ONLY when it has none) names an
// interpreter protocol operation.
export const declaresOperation = (
  lang: unknown,
  operation: InterpretOperation,
  declarations: Readonly<Record<string, InterpreterDeclaration>> = INTERPRETER_DECLARATIONS,
): boolean => interpreterDeclarationFor(lang, declarations).operations.includes(operation);

// The instance-state changes a language declares (none when it has no
// declaration or declares none).
export const declaredChanges = (
  lang: unknown,
  declarations: Readonly<Record<string, InterpreterDeclaration>> = INTERPRETER_DECLARATIONS,
): readonly string[] => interpreterDeclarationFor(lang, declarations).changes ?? NO_EVENTS;

// Where a host's save of a language's form may go.
export const saveTargetsFor = (
  lang: unknown,
  declarations: Readonly<Record<string, InterpreterDeclaration>> = INTERPRETER_DECLARATIONS,
): readonly SaveTarget[] => interpreterDeclarationFor(lang, declarations).saveTargets ?? [];

// The language that interprets models `producer` produced: the one whose
// declaration names it in `interprets`, else the producer itself.
export const interpreterLangFor = (
  producer: unknown,
  declarations: Readonly<Record<string, InterpreterDeclaration>> = INTERPRETER_DECLARATIONS,
): string => {
  const lang = normalizeLang(producer);
  const claimant = Object.entries(declarations).find(([, d]) => (d.interprets ?? []).includes(lang));
  return claimant ? claimant[0] : lang;
};

// The stricter of two cache classes.
export const stricterCacheClass = (a: CacheClass, b: CacheClass): CacheClass =>
  CACHE_CLASSES.indexOf(a) >= CACHE_CLASSES.indexOf(b) ? a : b;

// A result's class after its language's cap for the mode: never looser than
// the cap. A class the manifest doesn't know is treated as the strictest.
export const capCacheClass = (
  claimed: unknown,
  lang: unknown,
  mode: InterpretMode,
  declarations: Readonly<Record<string, InterpreterDeclaration>> = INTERPRETER_DECLARATIONS,
): CacheClass => {
  const known = CACHE_CLASSES.includes(claimed as CacheClass) ? claimed as CacheClass : "no-store";
  return stricterCacheClass(known, interpreterDeclarationFor(lang, declarations).cacheCaps[mode]);
};

// Problems with a set of declarations, for the manifest's own test and for
// any declaration set a caller assembles.
export const manifestProblems = (declarations: Readonly<Record<string, unknown>>): string[] => {
  const problems: string[] = [];
  const claimedBy = new Map<string, string>();
  for (const [lang, raw] of Object.entries(declarations)) {
    const d = raw as Partial<InterpreterDeclaration> | null;
    if (!LANG_RE.test(lang)) problems.push(`${lang}: not a four-digit language id`);
    if (!d || typeof d !== "object") {
      problems.push(`${lang}: not a declaration`);
      continue;
    }
    if (d.interpreter !== "compile-only" && d.interpreter !== "interpreter") problems.push(`${lang}: interpreter must be "compile-only" or "interpreter"`);
    for (const mode of INTERPRET_MODES) {
      if (!CACHE_CLASSES.includes(d.cacheCaps?.[mode] as CacheClass)) problems.push(`${lang}: cacheCaps.${mode} must be one of ${CACHE_CLASSES.join(", ")}`);
    }
    for (const producer of d.interprets ?? []) {
      if (!LANG_RE.test(producer)) problems.push(`${lang}: interprets ${producer}, not a four-digit language id`);
      else if (producer === lang) problems.push(`${lang}: interprets itself`);
      else if (claimedBy.has(producer)) problems.push(`${producer}: interpreted by both ${claimedBy.get(producer)} and ${lang}`);
      else claimedBy.set(producer, lang);
    }
    // W1: interpreter protocol operations and dispatch events.
    const operations: unknown = d.operations;
    const events: unknown = d.dispatchEvents;
    if (!Array.isArray(operations)) problems.push(`${lang}: operations must be a list`);
    else {
      for (const op of operations) if (!INTERPRET_OPERATIONS.includes(op as InterpretOperation)) problems.push(`${lang}: operation ${op} is not one of ${INTERPRET_OPERATIONS.join(", ")}`);
      if (new Set(operations).size !== operations.length) problems.push(`${lang}: operations repeat`);
      if (d.interpreter === "interpreter" && !operations.includes("get")) problems.push(`${lang}: an interpreter declares get`);
      if (d.interpreter === "compile-only" && operations.length > 0) problems.push(`${lang}: compile-only declares no operations`);
    }
    if (!Array.isArray(events)) problems.push(`${lang}: dispatchEvents must be a list`);
    else {
      for (const ev of events) if (typeof ev !== "string" || !EVENT_RE.test(ev)) problems.push(`${lang}: dispatch event ${ev} is not a lowercase hyphenated name`);
      if (new Set(events).size !== events.length) problems.push(`${lang}: dispatchEvents repeat`);
      if (events.length > 0 && !(Array.isArray(operations) && operations.includes("dispatch"))) problems.push(`${lang}: dispatchEvents without dispatch`);
    }
    // Instance state: changes are an interpreter's, and an `instance` save
    // needs some to fold.
    const changes: unknown = d.changes ?? [];
    const targets: unknown = d.saveTargets ?? [];
    if (!Array.isArray(changes)) problems.push(`${lang}: changes must be a list`);
    else {
      for (const ch of changes) if (typeof ch !== "string" || !EVENT_RE.test(ch)) problems.push(`${lang}: change ${ch} is not a lowercase hyphenated name`);
      if (new Set(changes).size !== changes.length) problems.push(`${lang}: changes repeat`);
      if (changes.length > 0 && d.interpreter !== "interpreter") problems.push(`${lang}: only an interpreter declares changes`);
    }
    if (!Array.isArray(targets)) problems.push(`${lang}: saveTargets must be a list`);
    else {
      for (const t of targets) if (!SAVE_TARGETS.includes(t as SaveTarget)) problems.push(`${lang}: save target ${t} is not one of ${SAVE_TARGETS.join(", ")}`);
      if (new Set(targets).size !== targets.length) problems.push(`${lang}: saveTargets repeat`);
      if (targets.includes("instance") && !(Array.isArray(changes) && changes.length > 0)) problems.push(`${lang}: an instance save target needs changes`);
    }
    // C4's per-viewer get-or-create was retired with its assignment design (2026-12-03).
    if ("getOrCreate" in d) problems.push(`${lang}: getOrCreate is retired`);
  }
  return problems;
};
