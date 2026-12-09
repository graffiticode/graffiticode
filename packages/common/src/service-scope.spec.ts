// D-3: the service-scope claim and admission deadline
// (docs/service-scope-contract.md).
import { canonicalDigest } from "./canonical.js";
import { SERVICE_SCOPE_HORIZON_MS, deadlinePassed, deadlineProblem, isScopeProblem, narrowsScope, normalizeDeadline, parseServiceScope } from "./service-scope.js";

const WRITE = "learnosity.write-items";
const THUMB = "gcs.put-thumbnail";
const SCOPE = { serviceId: "item-bank-save", definitionVersion: "7".repeat(64), serviceJobId: "job-42", actions: [WRITE, THUMB], limits: { maxOperations: 3 } };
const T0 = Date.parse("2026-12-08T12:00:00.000Z");

describe("parseServiceScope", () => {
  it("canonicalizes the claim, sorting actions, and digests it", () => {
    const parsed = parseServiceScope(SCOPE, "2026-12-08T13:00:00Z");
    if (isScopeProblem(parsed)) throw new Error("expected a scope");
    expect(parsed.scope.actions).toEqual([THUMB, WRITE]);
    expect(parsed.scopeDigest).toBe(canonicalDigest({ ...SCOPE, actions: [THUMB, WRITE] }));
    expect(parsed.deadline).toBe("2026-12-08T13:00:00.000Z");
    // Order doesn't change the digest.
    const reordered = parseServiceScope({ ...SCOPE, actions: [THUMB, WRITE] }, "2026-12-08T14:00:00+01:00");
    expect(reordered).toEqual(parsed);
  });

  it("names the field that's wrong, refusing unknown fields rather than dropping them", () => {
    const field = (scope, ...deadline: unknown[]) => (parseServiceScope(scope, deadline.length ? deadline[0] : "2026-12-08T13:00:00Z") as { field?: string }).field;
    expect(field(undefined)).toBe("service-scope");
    expect(field([SCOPE])).toBe("service-scope");
    expect(field({ ...SCOPE, extra: true })).toBe("service-scope");
    const { serviceJobId: _job, ...missing } = SCOPE;
    expect(field(missing)).toBe("service-scope");
    expect(field({ ...SCOPE, serviceId: "Bad Id" })).toBe("service-id");
    expect(field({ ...SCOPE, definitionVersion: "A".repeat(64) })).toBe("definition-version");
    expect(field({ ...SCOPE, serviceJobId: "x".repeat(65) })).toBe("service-job-id");
    expect(field({ ...SCOPE, actions: [] })).toBe("actions");
    expect(field({ ...SCOPE, actions: ["learnosity.sign-items-preview"] })).toBe("actions");
    expect(field({ ...SCOPE, actions: ["unknown.op"] })).toBe("actions");
    expect(field({ ...SCOPE, actions: [WRITE, WRITE] })).toBe("actions");
    expect(field({ ...SCOPE, limits: { maxOperations: 1.5 } })).toBe("limits");
    expect(field({ ...SCOPE, limits: { maxOperations: 1, other: 2 } })).toBe("limits");
    expect(field(SCOPE, undefined)).toBe("deadline");
    expect(field(SCOPE, "2026-12-08")).toBe("deadline");
    expect(field(SCOPE, "2026-12-08T13:00:00")).toBe("deadline");
  });
});

describe("deadlines", () => {
  it("normalizes an instant to UTC with milliseconds", () => {
    expect(normalizeDeadline("2026-12-08T14:00:00.5+01:00")).toBe("2026-12-08T13:00:00.500Z");
    expect(normalizeDeadline(1765195200000)).toBeNull();
    expect(normalizeDeadline("2026-13-40T00:00:00Z")).toBeNull();
  });

  it("binds a new admission only after the clock and within 24 hours of it", () => {
    expect(deadlineProblem(new Date(T0).toISOString(), T0)).toBe("passed");
    expect(deadlineProblem(new Date(T0 + 1).toISOString(), T0)).toBeNull();
    expect(deadlineProblem(new Date(T0 + SERVICE_SCOPE_HORIZON_MS).toISOString(), T0)).toBeNull();
    expect(deadlineProblem(new Date(T0 + SERVICE_SCOPE_HORIZON_MS + 1).toISOString(), T0)).toBe("horizon");
    expect(deadlinePassed(new Date(T0).toISOString(), T0)).toBe(true);
    expect(deadlinePassed(null, T0)).toBe(false);
  });
});

describe("narrowsScope", () => {
  const parsed = s => { const p = parseServiceScope(s, "2026-12-08T13:00:00Z"); if (isScopeProblem(p)) throw new Error("bad"); return p.scope; };
  it("allows a subset of actions and no larger budget, for the same service and definition", () => {
    const wide = parsed(SCOPE);
    expect(narrowsScope(wide, parsed({ ...SCOPE, actions: [WRITE], limits: { maxOperations: 1 } }))).toBe(true);
    expect(narrowsScope(wide, wide)).toBe(true);
    expect(narrowsScope(parsed({ ...SCOPE, actions: [WRITE] }), wide)).toBe(false);
    expect(narrowsScope(wide, parsed({ ...SCOPE, limits: { maxOperations: 4 } }))).toBe(false);
    expect(narrowsScope(wide, parsed({ ...SCOPE, serviceId: "other" }))).toBe(false);
    expect(narrowsScope(wide, parsed({ ...SCOPE, definitionVersion: "8".repeat(64) }))).toBe(false);
  });
});
