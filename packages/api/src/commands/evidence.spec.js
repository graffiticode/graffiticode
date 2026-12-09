// Per-operation evidence (execution observation plan W1): rows match Policy's
// records, its precedence and its ledger, and carry nothing beyond the
// allowlist.
import { buildCommandEvidence, operationEvidence } from "./evidence.js";

const SAVE = { id: "save:1", fn: "save-to-itembank", op: "learnosity.write-items" };
const ORIGINAL = { commandId: "c:orig", kind: "command", admission: { stages: { s0: { intents: [SAVE] }, s1: { intents: [SAVE] }, s2: { intents: [SAVE] }, s10: { intents: [SAVE] } } } };
const repairState = (commandId, over = {}) => ({ commandId, kind: "repair", repairOf: "c:orig", admission: ORIGINAL.admission, ...over });
const records = over => ({ state: ORIGINAL, occurrences: [], outcomes: [], refusals: [], ledger: [], ...over });
const AT = "2026-12-08T10:00:00.000Z";
const bound = (stage, occurrenceId) => ({ stage, occurrenceId, intentId: "save:1", args: { secret: "payload" }, argd: "d".repeat(64), observations: ["x"], expansionKey: "k" });
const outcome = (stage, occurrenceId, over = {}) => ({ stage, occurrenceId, outcome: "completed", source: "receipt", receipt: `inv/${stage}/${occurrenceId}`, final: true, reason: null, steps: ["questions", "items"], output: { items: ["secret"] }, at: AT, generation: 3, ...over });
const rowOf = (evidence, stage, occurrenceId) => evidence.operations.find(r => r.stage === stage && r.occurrenceId === occurrenceId);

describe("per-operation evidence", () => {
  it("answers a settled receipt with its allowlisted record and nothing else", () => {
    const e = operationEvidence(records({ occurrences: [bound("s0", "a")], outcomes: [outcome("s0", "a")] }));
    expect(e).toEqual({
      operations: [{
        stage: "s0",
        occurrenceId: "a",
        fn: "save-to-itembank",
        op: "learnosity.write-items",
        outcome: "completed",
        recorded: { outcome: "completed", source: "receipt", final: true, reason: null, steps: ["questions", "items"], operationId: "inv/s0/a", at: AT },
        refusal: null,
        ledger: null,
        reconciled: false,
      }],
    });
    // No output, arguments, digests, observations, expansion keys or generations.
    expect(JSON.stringify(e)).not.toMatch(/secret|argd|observations|expansionKey|generation/);
  });

  it("answers a lost response as uncertain with its registered reason", () => {
    const e = operationEvidence(records({ occurrences: [bound("s0", "a")], outcomes: [outcome("s0", "a", { outcome: "uncertain", source: "lost-response", receipt: null, reason: "compile-response-lost", steps: undefined })] }));
    expect(rowOf(e, "s0", "a")).toMatchObject({ outcome: "uncertain", recorded: { source: "lost-response", reason: "compile-response-lost", operationId: null, steps: [] } });
  });

  it("answers a Policy refusal at mint, and a refused bind with no outcome, as failed with their reasons", () => {
    const e = operationEvidence(records({
      occurrences: [bound("s0", "a")],
      outcomes: [outcome("s0", "a", { outcome: "failed", source: "policy-refusal", receipt: null, reason: "not-granted", steps: [] })],
      refusals: [{ stage: "s1", occurrenceId: "b", intentId: "save:1", expansionKey: "k", reason: "bounds-exceeded", at: AT, generation: 2 }],
    }));
    expect(rowOf(e, "s0", "a")).toMatchObject({ outcome: "failed", recorded: { source: "policy-refusal", reason: "not-granted" }, refusal: null });
    expect(rowOf(e, "s1", "b")).toEqual({ stage: "s1", occurrenceId: "b", fn: "save-to-itembank", op: "learnosity.write-items", outcome: "failed", recorded: null, refusal: { reason: "bounds-exceeded", at: AT }, ledger: null, reconciled: false });
  });

  it("reports an unregistered reason as null", () => {
    const e = operationEvidence(records({ occurrences: [bound("s0", "a")], outcomes: [outcome("s0", "a", { outcome: "failed", reason: "made-up-reason" })], refusals: [{ stage: "s1", occurrenceId: "b", reason: "another-made-up", at: AT }] }));
    expect(rowOf(e, "s0", "a").recorded.reason).toBeNull();
    expect(rowOf(e, "s1", "b").refusal.reason).toBeNull();
  });

  it("answers a repaired occurrence by its settled ledger status, keeping the original's record and the commands' summary apart", () => {
    const e = operationEvidence(records({
      occurrences: [bound("s0", "a")],
      outcomes: [outcome("s0", "a", { outcome: "failed", reason: "provider-rejected" })],
      ledger: [{ stage: "s0", occurrenceId: "a", commandId: "c:orig", status: "completed", prior: "failed", repairId: "c:r1", claim: "admission", claimedAt: AT, source: "receipt", receipt: "inv2/s0/a", output: { items: ["secret"] }, settledAt: AT, argsDigest: "x", argd: "y", counted: true, generation: 1, attempts: [] }],
    }));
    expect(rowOf(e, "s0", "a")).toMatchObject({
      outcome: "completed",
      recorded: { outcome: "failed" },
      ledger: { status: "completed", prior: "failed", repairId: "c:r1", claim: "admission", claimedAt: AT, source: "receipt", operationId: "inv2/s0/a", settledAt: AT, attempts: [] },
      reconciled: false,
    });
    expect(Object.keys(rowOf(e, "s0", "a").ledger).sort()).toEqual(["attempts", "claim", "claimedAt", "operationId", "prior", "repairId", "settledAt", "source", "status"]);
    expect(JSON.stringify(e)).not.toMatch(/secret|argsDigest|argd|counted|generation/);
  });

  it("answers a reconciled occurrence as completed and reconciled", () => {
    const e = operationEvidence(records({
      occurrences: [bound("s0", "a")],
      outcomes: [outcome("s0", "a", { outcome: "uncertain" })],
      ledger: [{ stage: "s0", occurrenceId: "a", commandId: "c:orig", repairId: null, attempts: [], status: "completed", source: "reconciliation", receipt: "inv/s0/a", output: { unavailable: "evidence" }, settledAt: AT }],
    }));
    expect(rowOf(e, "s0", "a")).toMatchObject({ outcome: "completed", recorded: { outcome: "uncertain" }, ledger: { status: "completed", source: "reconciliation", repairId: null, prior: null }, reconciled: true });
  });

  it("keeps a pending repair claim visible, its outcome its prior (failed)", () => {
    const e = operationEvidence(records({
      occurrences: [bound("s0", "a")],
      outcomes: [outcome("s0", "a", { outcome: "failed" })],
      ledger: [{ stage: "s0", occurrenceId: "a", commandId: "c:orig", status: "pending", prior: "failed", repairId: "c:r1", claim: "admission", claimedAt: AT, attempts: [] }],
    }));
    expect(rowOf(e, "s0", "a")).toMatchObject({ outcome: "failed", ledger: { status: "pending", prior: "failed", repairId: "c:r1", settledAt: null } });
  });

  it("includes a ledger-only occurrence a repair resumed (new to its stage), in an original's read", () => {
    const e = operationEvidence(records({
      ledger: [{ stage: "s2", occurrenceId: "n", commandId: "c:orig", status: "completed", repairId: "c:r1", claim: "bind", claimedAt: AT, source: "receipt", receipt: "inv2/s2/n", settledAt: AT, attempts: [] }],
    }));
    expect(e.operations).toEqual([{ stage: "s2", occurrenceId: "n", fn: null, op: null, outcome: "completed", recorded: null, refusal: null, ledger: expect.objectContaining({ claim: "bind", status: "completed" }), reconciled: false }]);
  });

  describe("an earlier repair, then another of the same occurrence", () => {
    // R2 claimed the occurrence after R1 settled it failed: the one ledger
    // entry is R2's now, with R1's attempt in its history.
    const ledger = [{ stage: "s0", occurrenceId: "a", commandId: "c:orig", status: "completed", prior: "failed", repairId: "c:r2", claim: "admission", claimedAt: AT, source: "receipt", receipt: "inv3/s0/a", settledAt: AT, attempts: [{ repairId: "c:r1", status: "failed", source: "receipt", output: "secret" }] }];

    it("shows the earlier repair only its own records, never the later repair's entry", () => {
      const e = operationEvidence(records({ state: repairState("c:r1"), occurrences: [bound("s0", "a")], outcomes: [outcome("s0", "a", { outcome: "failed", receipt: "inv2/s0/a" })], ledger }));
      expect(e.repairOf).toBe("c:orig");
      expect(rowOf(e, "s0", "a")).toMatchObject({ outcome: "failed", recorded: { outcome: "failed", operationId: "inv2/s0/a" }, ledger: null });
    });

    it("shows the later repair its entry, with the earlier attempt allowlisted", () => {
      const e = operationEvidence(records({ state: repairState("c:r2"), occurrences: [bound("s0", "a")], outcomes: [outcome("s0", "a", { receipt: "inv3/s0/a" })], ledger }));
      expect(rowOf(e, "s0", "a")).toMatchObject({ outcome: "completed", ledger: { repairId: "c:r2", attempts: [{ repairId: "c:r1", status: "failed", source: "receipt" }] } });
      expect(JSON.stringify(e)).not.toMatch(/secret/);
    });

    it("shows the original the current entry and its history", () => {
      const e = operationEvidence(records({ occurrences: [bound("s0", "a")], outcomes: [outcome("s0", "a", { outcome: "failed" })], ledger }));
      expect(e).not.toHaveProperty("repairOf");
      expect(rowOf(e, "s0", "a")).toMatchObject({ outcome: "completed", ledger: { repairId: "c:r2", attempts: [{ repairId: "c:r1" }] } });
    });
  });

  it("answers a bound occurrence with nothing recorded as pending, and sorts rows by stage number, then occurrence", () => {
    const e = operationEvidence(records({ occurrences: [bound("s10", "a"), bound("s2", "b"), bound("s2", "a"), bound("s0", "z")] }));
    expect(e.operations.map(r => [r.stage, r.occurrenceId, r.outcome])).toEqual([["s0", "z", "pending"], ["s2", "a", "pending"], ["s2", "b", "pending"], ["s10", "a", "pending"]]);
  });

  it("refuses records that aren't there rather than answering empty evidence", () => {
    expect(() => operationEvidence(records({ ledger: undefined }))).toThrow(/ledger/);
    expect(() => operationEvidence(records({ state: null }))).toThrow(/state/);
  });

  it("reads state, occurrences, outcomes, refusals and the ledger, and fails when any read does", async () => {
    const asked = [];
    const data = { state: ORIGINAL, occurrences: { occurrences: [bound("s0", "a")] }, outcomes: { outcomes: [] }, refusals: { refusals: [] }, ledger: { ledger: [] } };
    const policy = { read: async ({ commandId, what }) => { asked.push([commandId, what]); return data[what]; } };
    expect((await buildCommandEvidence({ policy })("c:orig")).operations).toHaveLength(1);
    expect(asked.map(([, what]) => what).sort()).toEqual(["ledger", "occurrences", "outcomes", "refusals", "state"]);
    const failing = { read: async ({ what }) => { if (what === "ledger") throw new Error("down"); return data[what]; } };
    await expect(buildCommandEvidence({ policy: failing })("c:orig")).rejects.toThrow("down");
  });
});
