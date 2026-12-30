import {
  CACHE_CLASSES,
  COMPILE_ONLY,
  INTERPRETER_DECLARATIONS,
  INTERPRETER_MANIFEST_VERSION,
  capCacheClass,
  declaredChanges,
  declaresOperation,
  interpreterDeclarationFor,
  interpreterLangFor,
  manifestProblems,
  saveTargetsFor,
  stricterCacheClass,
} from "./interpreter-manifest.js";

// What a language implements of the interpreter protocol (W1).
const GET = { operations: ["get"], dispatchEvents: [] } as const;
const GET_START = { operations: ["get", "start"], dispatchEvents: [] } as const;

// Synthetic declarations for the helpers' tests.
const DECLARED = {
  "0176": { interpreter: "interpreter", cacheCaps: { evaluate: "shared", present: "no-store" }, interprets: ["0158"], ...GET_START },
  "0182": { interpreter: "interpreter", cacheCaps: { evaluate: "private", present: "private" }, ...GET },
} as const;

describe("interpreter-manifest", () => {
  it("has its own version", () => {
    expect(Number.isInteger(INTERPRETER_MANIFEST_VERSION)).toBe(true);
    expect(INTERPRETER_MANIFEST_VERSION).toBeGreaterThan(0);
  });

  it("is itself valid", () => {
    expect(manifestProblems(INTERPRETER_DECLARATIONS)).toEqual([]);
  });

  it("treats an undeclared language as compile-only, with no cap beyond its own", () => {
    for (const lang of ["0158", "L0158", "158", "0999"]) {
      expect(interpreterDeclarationFor(lang)).toBe(COMPILE_ONLY);
    }
    expect(capCacheClass("immutable", "0999", "present")).toBe("immutable");
    expect(capCacheClass("no-store", "0999", "evaluate")).toBe("no-store");
  });

  it("declares the C1 and C2 interpreters (L0003, L0010, L0014, L0174, L0175, L0177, L0178, L0179, L0180, L0181, L0183, L0184, L0186, L0187, L0189), uncapped in both modes", () => {
    for (const lang of ["0003", "0010", "0014", "0174", "0175", "0177", "0178", "0179", "0180", "0181", "0183", "0184", "0186", "0187", "0189"]) {
      // L0179 also folds instance state (its changes and save target are pinned below).
      const state = lang === "0179" ? { changes: ["set-cell"], saveTargets: ["instance"] } : {};
      expect(interpreterDeclarationFor(lang)).toEqual({ interpreter: "interpreter", cacheCaps: { evaluate: "immutable", present: "immutable" }, ...GET, ...state });
    }
    expect(capCacheClass("immutable", "0184", "present")).toBe("immutable");
    expect(capCacheClass("shared", "0184", "evaluate")).toBe("shared");
    expect(Object.keys(INTERPRETER_DECLARATIONS)).toEqual(["0000", "0003", "0010", "0013", "0014", "0174", "0175", "0176", "0177", "0178", "0179", "0180", "0181", "0182", "0183", "0184", "0185", "0186", "0187", "0189"]);
  });

  it("declares L0000 (C7) an interpreter, immutable in both modes; inert until its flag", () => {
    expect(INTERPRETER_MANIFEST_VERSION).toBe(16);
    for (const lang of ["0000", "L0000", "0"]) {
      expect(interpreterDeclarationFor(lang)).toEqual({ interpreter: "interpreter", cacheCaps: { evaluate: "immutable", present: "immutable" }, ...GET });
    }
  });

  it("declares L0189 (R1 slice 2) an interpreter, immutable in both modes, interpreting nothing else; inert until its flag", () => {
    expect(INTERPRETER_MANIFEST_VERSION).toBe(16);
    for (const lang of ["0189", "L0189", "189"]) {
      expect(interpreterDeclarationFor(lang)).toEqual({ interpreter: "interpreter", cacheCaps: { evaluate: "immutable", present: "immutable" }, ...GET });
    }
    expect(interpreterLangFor("0189")).toBe("0189");
    expect(declaresOperation("0189", "start")).toBe(false);
    expect(capCacheClass("immutable", "0189", "present")).toBe("immutable");
    expect(capCacheClass("private", "0189", "evaluate")).toBe("private");
  });

  it("declares L0182 as an ordinary identity interpreter, with no get-or-create state", () => {
    expect(INTERPRETER_MANIFEST_VERSION).toBe(16);
    for (const lang of ["0182", "L0182", "182"]) {
      expect(interpreterDeclarationFor(lang)).toEqual({
        interpreter: "interpreter", cacheCaps: { evaluate: "immutable", present: "immutable" }, ...GET,
      });
      expect("getOrCreate" in interpreterDeclarationFor(lang)).toBe(false);
    }
  });

  it("declares L0185 (C3) with immutable caps, so its own claim decides: shared with an expiry when it fetched, immutable otherwise", () => {
    expect(interpreterDeclarationFor("0185")).toEqual({ interpreter: "interpreter", cacheCaps: { evaluate: "immutable", present: "immutable" }, ...GET });
    expect(capCacheClass("shared", "0185", "present")).toBe("shared");
    expect(capCacheClass("immutable", "0185", "evaluate")).toBe("immutable");
  });

  it("declares L0176 (C6 part 2): evaluate immutable, present no-store, whatever the result claims, and interprets nothing else", () => {
    expect(interpreterDeclarationFor("0176")).toEqual({ interpreter: "interpreter", cacheCaps: { evaluate: "immutable", present: "no-store" }, ...GET_START, saveTargets: ["itembank"] });
    for (const claim of ["immutable", "shared", "private", undefined]) {
      expect(capCacheClass(claim, "0176", "present")).toBe("no-store");
    }
    expect(capCacheClass("immutable", "0176", "evaluate")).toBe("immutable");
    expect(capCacheClass("shared", "0176", "evaluate")).toBe("shared");
    expect(interpreterLangFor("0158")).toBe("0158");
    expect(INTERPRETER_MANIFEST_VERSION).toBe(16);
  });

  it("declares L0013 (C5d): no-store in both modes, whatever a result claims, and interprets nothing else", () => {
    expect(interpreterDeclarationFor("0013")).toEqual({ interpreter: "interpreter", cacheCaps: { evaluate: "no-store", present: "no-store" }, ...GET_START });
    for (const mode of ["evaluate", "present"] as const) {
      for (const claim of ["immutable", "shared", "private", "no-store", undefined]) {
        expect(capCacheClass(claim, "0013", mode)).toBe("no-store");
      }
    }
    expect(interpreterLangFor("0013")).toBe("0013");
    expect(INTERPRETER_MANIFEST_VERSION).toBe(16);
  });

  it("finds a declaration by any spelling of the language", () => {
    expect(interpreterDeclarationFor("L0176", DECLARED)).toBe(DECLARED["0176"]);
    expect(interpreterDeclarationFor(176, DECLARED)).toBe(DECLARED["0176"]);
  });

  it("routes a producer to the language that declares it interprets it, else to itself", () => {
    expect(interpreterLangFor("L0158", DECLARED)).toBe("0176");
    expect(interpreterLangFor("0176", DECLARED)).toBe("0176");
    expect(interpreterLangFor("0184", DECLARED)).toBe("0184");
    expect(interpreterLangFor("0158")).toBe("0158");
  });

  it("orders cache classes from loosest to strictest", () => {
    expect(CACHE_CLASSES).toEqual(["immutable", "shared", "private", "no-store"]);
    expect(stricterCacheClass("shared", "private")).toBe("private");
    expect(stricterCacheClass("no-store", "immutable")).toBe("no-store");
    expect(stricterCacheClass("shared", "shared")).toBe("shared");
  });

  it("caps a result's class at its language's cap for the mode, and never loosens it", () => {
    expect(capCacheClass("immutable", "0176", "evaluate", DECLARED)).toBe("shared");
    expect(capCacheClass("immutable", "0176", "present", DECLARED)).toBe("no-store");
    expect(capCacheClass("private", "0176", "evaluate", DECLARED)).toBe("private");
    // A class the manifest doesn't know is the strictest.
    expect(capCacheClass("forever", "0184", "present", DECLARED)).toBe("no-store");
    expect(capCacheClass(undefined, "0184", "present", DECLARED)).toBe("no-store");
  });

  it("finds problems in a declaration set", () => {
    expect(manifestProblems(DECLARED)).toEqual([]);
    expect(manifestProblems({
      176: { interpreter: "interpreter", cacheCaps: { evaluate: "shared", present: "no-store" }, ...GET },
      "0001": { interpreter: "maybe", cacheCaps: { evaluate: "forever" }, ...GET },
      "0002": { interpreter: "interpreter", cacheCaps: { evaluate: "shared", present: "shared" }, interprets: ["0002", "abc", "0158"], ...GET },
      "0003": { interpreter: "interpreter", cacheCaps: { evaluate: "shared", present: "shared" }, interprets: ["0158"], ...GET },
      "0004": { interpreter: "interpreter", cacheCaps: { evaluate: "shared", present: "shared" }, getOrCreate: false, ...GET },
      "0005": null,
    })).toEqual([
      "176: not a four-digit language id",
      "0001: interpreter must be \"compile-only\" or \"interpreter\"",
      "0001: cacheCaps.evaluate must be one of immutable, shared, private, no-store",
      "0001: cacheCaps.present must be one of immutable, shared, private, no-store",
      "0002: interprets itself",
      "0002: interprets abc, not a four-digit language id",
      "0158: interpreted by both 0002 and 0003",
      "0004: getOrCreate is retired",
      "0005: not a declaration",
    ]);
  });

  it("declares interpreter protocol operations, independent of activation: every interpreter gets, L0176 and L0013 also start, none dispatches", () => {
    expect(INTERPRETER_MANIFEST_VERSION).toBe(16);
    for (const [lang, d] of Object.entries(INTERPRETER_DECLARATIONS)) {
      expect(d.operations).toEqual(["0013", "0176"].includes(lang) ? ["get", "start"] : ["get"]);
      expect(d.dispatchEvents).toEqual([]);
    }
    expect(COMPILE_ONLY.operations).toEqual([]);
    expect(declaresOperation("L0176", "start")).toBe(true);
    expect(declaresOperation("13", "start")).toBe(true);
    expect(declaresOperation("0000", "start")).toBe(false);
    expect(declaresOperation("0000", "get")).toBe(true);
    expect(declaresOperation("0158", "get")).toBe(false);
    expect(declaresOperation("0176", "dispatch")).toBe(false);
    expect(declaresOperation("0182", "start", DECLARED)).toBe(false);
  });

  it("finds problems in operations and dispatch events", () => {
    const caps = { evaluate: "immutable", present: "immutable" };
    expect(manifestProblems({
      "0001": { interpreter: "interpreter", cacheCaps: caps, operations: ["start"], dispatchEvents: [] },
      "0002": { interpreter: "interpreter", cacheCaps: caps, operations: ["get", "stop", "get"], dispatchEvents: [] },
      "0003": { interpreter: "compile-only", cacheCaps: caps, operations: ["get"], dispatchEvents: [] },
      "0004": { interpreter: "interpreter", cacheCaps: caps, operations: ["get", "start"], dispatchEvents: ["answer"] },
      "0005": { interpreter: "interpreter", cacheCaps: caps, operations: ["get", "dispatch"], dispatchEvents: ["answer", "Bad_Event", "answer"] },
      "0006": { interpreter: "interpreter", cacheCaps: caps },
      "0007": { interpreter: "interpreter", cacheCaps: caps, operations: ["get", "dispatch"], dispatchEvents: ["answer", "stop"] },
    })).toEqual([
      "0001: an interpreter declares get",
      "0002: operation stop is not one of get, start, dispatch",
      "0002: operations repeat",
      "0003: compile-only declares no operations",
      "0004: dispatchEvents without dispatch",
      "0005: dispatch event Bad_Event is not a lowercase hyphenated name",
      "0005: dispatchEvents repeat",
      "0006: operations must be a list",
      "0006: dispatchEvents must be a list",
    ]);
  });

  it("declares instance-state changes and save targets: L0179 folds set-cell into an instance, L0176 saves to an item bank", () => {
    for (const [lang, d] of Object.entries(INTERPRETER_DECLARATIONS)) {
      expect(d.changes ?? []).toEqual(lang === "0179" ? ["set-cell"] : []);
      expect(d.saveTargets ?? []).toEqual(lang === "0179" ? ["instance"] : lang === "0176" ? ["itembank"] : []);
    }
    expect(declaredChanges("L0179")).toEqual(["set-cell"]);
    expect(declaredChanges("0158")).toEqual([]);
    expect(saveTargetsFor("179")).toEqual(["instance"]);
    expect(saveTargetsFor("0176")).toEqual(["itembank"]);
    expect(saveTargetsFor("0000")).toEqual([]);
  });

  it("finds problems in changes and save targets", () => {
    const caps = { evaluate: "immutable", present: "immutable" };
    expect(manifestProblems({
      "0001": { interpreter: "compile-only", cacheCaps: caps, operations: [], dispatchEvents: [], changes: ["set-cell"] },
      "0002": { interpreter: "interpreter", cacheCaps: caps, ...GET, changes: ["set-cell", "Set_Cell", "set-cell"] },
      "0003": { interpreter: "interpreter", cacheCaps: caps, ...GET, saveTargets: ["instance"] },
      "0004": { interpreter: "interpreter", cacheCaps: caps, ...GET, saveTargets: ["drive", "itembank", "itembank"] },
      "0005": { interpreter: "interpreter", cacheCaps: caps, ...GET, changes: "set-cell", saveTargets: "instance" },
      "0006": { interpreter: "interpreter", cacheCaps: caps, ...GET, changes: ["set-cell"], saveTargets: ["instance", "itembank"] },
    })).toEqual([
      "0001: only an interpreter declares changes",
      "0002: change Set_Cell is not a lowercase hyphenated name",
      "0002: changes repeat",
      "0003: an instance save target needs changes",
      "0004: save target drive is not one of instance, itembank",
      "0004: saveTargets repeat",
      "0005: changes must be a list",
      "0005: saveTargets must be a list",
    ]);
  });
});
