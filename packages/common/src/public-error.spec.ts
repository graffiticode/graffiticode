import { readFileSync } from "node:fs";
import { toPublicError, withPublicFields, diagnosticFields, diagnosticFor, PUBLIC_ERROR_VERSION, CATEGORY_MESSAGES } from "./public-error.js";
import { FailureError } from "./failure-error.js";
import { requestContextMiddleware } from "./request-context.js";

const FIXTURES = JSON.parse(readFileSync(new URL("../fixtures/public-errors.json", import.meta.url), "utf8"));

describe("toPublicError", () => {
  it("reproduces every shared vector", () => {
    expect(FIXTURES.version).toBe(PUBLIC_ERROR_VERSION);
    expect(FIXTURES.cases.length).toBeGreaterThanOrEqual(10);
    for (const { name, error, options, expected } of FIXTURES.cases) {
      expect([name, toPublicError(error, options)]).toEqual([name, expected]);
    }
  });

  it("never carries a stack, a cause, an internal message or a disallowed detail", () => {
    const SECRET = "SENTINEL-public-error-91c4";
    const cause = new Error(`upstream body ${SECRET}`);
    const err = new FailureError("rate-limited", {
      message: `internal ${SECRET}`,
      details: { retryAfter: 5, credential: SECRET },
      cause,
    });
    const out = toPublicError(err, { requestRef: "req-9" });
    expect(JSON.stringify(out)).not.toContain(SECRET);
    expect(out).toEqual({
      version: 1,
      reason: "rate-limited",
      category: "unavailable",
      message: CATEGORY_MESSAGES.unavailable,
      details: { retryAfter: 5 },
      recovery: { action: "retry-same-key", operation: null },
      requestRef: "req-9",
      retryable: true,
    });
  });

  it("treats anything thrown as an unavailable failure with no reason", () => {
    for (const thrown of [new Error("boom"), "a string", null, undefined, 42]) {
      expect(toPublicError(thrown, { requestRef: "r" })).toEqual({
        version: 1,
        reason: null,
        category: "unavailable",
        message: CATEGORY_MESSAGES.unavailable,
        recovery: { action: "none", operation: null },
        requestRef: "r",
        retryable: false,
      });
    }
  });

  it("keeps an explicit category only when it is one of the five", () => {
    expect(toPublicError({ reason: "not-granted", category: "nonsense" }).category).toBe("permission");
    expect(toPublicError({ reason: "not-granted", category: "malformed" }).category).toBe("malformed");
  });

  it("takes the current request's id when none is given", async () => {
    const seen: (string | undefined)[] = [];
    await new Promise<void>(resolve => requestContextMiddleware({}, {}, () => {
      seen.push(toPublicError({ reason: "no-user" }).requestRef);
      resolve();
    }));
    expect(seen[0]).toMatch(/^[0-9a-f-]{36}$/);
    expect(toPublicError({ reason: "no-user" }).requestRef).toBeUndefined();
  });

  it("caps a public message", () => {
    const out = toPublicError(new FailureError("not-granted", { publicMessage: "x".repeat(2000) }));
    expect(out.message).toHaveLength(500);
    // Never inside a character: a pair the limit would split is dropped whole.
    const split = toPublicError(new FailureError("not-granted", { publicMessage: `${"x".repeat(499)}\u{1F600}after` }));
    expect(split.message).toBe("x".repeat(499));
    const fits = toPublicError(new FailureError("not-granted", { publicMessage: `${"x".repeat(498)}\u{1F600}after` }));
    expect(fits.message).toBe(`${"x".repeat(498)}\u{1F600}`);
  });
});

describe("withPublicFields", () => {
  it("keeps every existing field's value and type, adding only what is missing", () => {
    const body = { code: 403, message: "policy denied", reason: "not-granted", category: "malformed", details: ["kept"] };
    const out = withPublicFields(body, body, { requestRef: "req-1" });
    expect(out).toEqual({
      ...body,
      version: 1,
      recovery: { action: "change-connection", operation: null },
      requestRef: "req-1",
    });
    // The body passed in is not changed.
    expect(body).not.toHaveProperty("version");
  });

  it("keeps an unregistered reason a body already reports", () => {
    const body = { code: 403, message: "x", reason: "a-language-reason" };
    expect(withPublicFields(body, body, { requestRef: "r" })).toMatchObject({ reason: "a-language-reason", category: "unavailable", recovery: { action: "none" } });
  });

  it("adds a reason, category, allowlisted details and context only when absent", () => {
    const out = withPublicFields({ code: 429, message: "busy" }, { reason: "rate-limited", details: { retryAfter: 7, secret: "x" }, stage: "s0" }, { requestRef: "r" });
    expect(out).toEqual({
      code: 429,
      message: "busy",
      version: 1,
      reason: "rate-limited",
      category: "unavailable",
      details: { retryAfter: 7 },
      context: { stage: "s0" },
      recovery: { action: "retry-same-key", operation: null },
      requestRef: "r",
    });
  });

  it("adds no reason when none is registered", () => {
    expect(withPublicFields({ code: 400, message: "m" })).not.toHaveProperty("reason");
    expect(withPublicFields({ code: 400, message: "m" }, { reason: "a-language-reason" })).not.toHaveProperty("reason");
  });

  it("never adds retryable, and keeps one that is there", () => {
    expect(withPublicFields({ code: 429, message: "busy", reason: "rate-limited" })).not.toHaveProperty("retryable");
    expect(withPublicFields({ code: 503, message: "m", reason: "item-authority-unavailable", retryable: true }, undefined, { temporary: true }))
      .toMatchObject({ retryable: true, recovery: { action: "retry-same-key" } });
  });
});

describe("diagnosticFields", () => {
  it("gives a registered code as the reason, with its recovery", () => {
    expect(diagnosticFields("not-granted")).toEqual({ reason: "not-granted", recovery: { action: "change-connection", operation: null } });
    expect(diagnosticFields("compile-response-lost", { operation: "read" })).toEqual({ reason: "compile-response-lost", recovery: { action: "retry-same-key", operation: "read" } });
    expect(diagnosticFields("compile-not-sent", { operation: "write" })).toEqual({ reason: "compile-not-sent", recovery: { action: "retry-same-key", operation: "write" } });
  });

  it("gives null and no action for an unregistered or missing code", () => {
    for (const code of ["bad_request", undefined, 7, "constructor"]) {
      expect(diagnosticFields(code)).toEqual({ reason: null, recovery: { action: "none", operation: null } });
    }
  });
});

// Step 4c: the one builder the gateway's compile diagnostics use.
describe("diagnosticFor", () => {
  it("names the failure in a diagnostic: its code, category, reason and recovery", () => {
    expect(diagnosticFor("Error: no", "not-granted")).toEqual({
      message: "Error: no",
      from: -1,
      to: -1,
      code: "not-granted",
      category: "permission",
      reason: "not-granted",
      recovery: { action: "change-connection", operation: null },
    });
  });

  it("keeps a category decided where the failure was read", () => {
    expect(diagnosticFor("m", "not-granted", { category: "unavailable" })).toMatchObject({ code: "not-granted", category: "unavailable" });
  });

  it("takes the call's own situation for its recovery", () => {
    expect(diagnosticFor("m", "compile-response-lost").recovery).toEqual({ action: "read-existing", operation: null });
    expect(diagnosticFor("m", "compile-response-lost", { operation: "read" }).recovery).toEqual({ action: "retry-same-key", operation: "read" });
    expect(diagnosticFor("m", "compile-response-lost", { recordedState: "uncertain" }).recovery).toEqual({ action: "reconcile", operation: null });
    expect(diagnosticFor("m", "policy-unavailable", { recordedState: "failed" }).recovery).toEqual({ action: "none", operation: null });
  });

  it("gives an unregistered code no reason and no recovery, as unavailable", () => {
    expect(diagnosticFor("m", "nobody-registered-this")).toEqual({
      message: "m", from: -1, to: -1, code: "nobody-registered-this", category: "unavailable", reason: null, recovery: { action: "none", operation: null },
    });
  });

  it("is what diagnosticFields adds, beside the diagnostic's own fields", () => {
    const d = diagnosticFor("m", "plan-binding-mismatch");
    const { reason, recovery } = diagnosticFields("plan-binding-mismatch", { category: d.category });
    expect({ reason: d.reason, recovery: d.recovery }).toEqual({ reason, recovery });
  });
});
