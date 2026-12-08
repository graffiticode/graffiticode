// Per-operation evidence for GET /command/:id?evidence=operations (execution
// observation plan W1, "Per-operation evidence"; docs/command.md).
//
// One row per (stage, occurrenceId), from the union of the command's bound
// occurrences, recorded outcomes, refused binds and the ledger entries that
// apply to it, sorted by stage number, then occurrence id:
//
//   { stage, occurrenceId, fn, op,
//     outcome,     the occurrence's current outcome, by Policy's precedence
//                  (command-records.ts occurrenceStates): a settled ledger
//                  status, else the ledger entry's `prior`, else the recorded
//                  outcome, else `failed` for a refused bind, else `pending`
//     recorded:  { outcome, source, final, reason, steps, operationId, at } | null
//     refusal:   { reason, at } | null       a bind Policy refused
//     ledger:    { status, prior, repairId, claim, claimedAt, source,
//                  operationId, settledAt, attempts: [{ repairId, status, source }] } | null
//     reconciled }  true when the ledger entry was settled by reconciliation
//
// `outcome` here is the occurrence's. The command's own `outcome` (its
// recorded settlement) is the summary's and is never rewritten from these.
//
// Which ledger entries apply: the ledger lives on the original command. An
// original's read takes every entry, including ones a repair created for an
// occurrence new to a stage (ledger-only rows). A repair's read takes only
// the entries that repair holds (`repairId` is its own): a later repair that
// claims the same occurrence replaces the entry, and its evidence must never
// appear as an earlier repair's.
//
// Every field is allowlisted, nested ones included. Outputs, arguments and
// their digests, observations, expansion keys, generations and the request
// are never returned. A reason is its registered public form, or null.
//
// The records are read separately (state, occurrences, outcomes, refusals,
// ledger), not in one transaction: the evidence is an observation, and two
// reads may straddle a settlement. Whether a retry or a repair is allowed is
// still decided by Policy, transactionally, when one is asked for.
import { toPublicError } from "@graffiticode/common/public-error";

const OUTCOMES = new Set(["completed", "failed", "partial", "uncertain"]);
const LEDGER_STATUSES = new Set(["pending", ...OUTCOMES]);
const RECORD_SOURCES = new Set(["receipt", "lost-response", "policy-refusal"]);
const LEDGER_SOURCES = new Set(["receipt", "lost-response", "policy-refusal", "bind-refusal", "not-reached", "reconciliation"]);
const CLAIMS = new Set(["admission", "bind"]);

const str = v => (typeof v === "string" ? v : null);
const oneOf = (set, v) => (typeof v === "string" && set.has(v) ? v : null);
const publicReason = reason => (typeof reason === "string" && reason ? toPublicError({ reason }).reason ?? null : null);
const keyOf = (stage, occurrenceId) => `${stage}:${occurrenceId}`;
const stageNumber = stage => (/^s(\d+)$/.exec(stage)?.[1] !== undefined ? Number(/^s(\d+)$/.exec(stage)[1]) : Number.MAX_SAFE_INTEGER);

const recordedOf = o => (!o
  ? null
  : {
      outcome: oneOf(OUTCOMES, o.outcome),
      source: oneOf(RECORD_SOURCES, o.source),
      final: o.final === true,
      reason: publicReason(o.reason),
      steps: Array.isArray(o.steps) ? o.steps.filter(s => typeof s === "string") : [],
      operationId: str(o.receipt),
      at: str(o.at),
    });

const refusalOf = r => (!r ? null : { reason: publicReason(r.reason), at: str(r.at) });

const ledgerOf = e => (!e
  ? null
  : {
      status: oneOf(LEDGER_STATUSES, e.status),
      prior: oneOf(OUTCOMES, e.prior),
      repairId: str(e.repairId),
      claim: oneOf(CLAIMS, e.claim),
      claimedAt: str(e.claimedAt),
      source: oneOf(LEDGER_SOURCES, e.source),
      operationId: str(e.receipt),
      settledAt: str(e.settledAt),
      attempts: Array.isArray(e.attempts)
        ? e.attempts.filter(a => a && typeof a === "object").map(a => ({ repairId: str(a.repairId), status: oneOf(LEDGER_STATUSES, a.status), source: oneOf(LEDGER_SOURCES, a.source) }))
        : [],
    });

// Policy's precedence (occurrenceStates): a settled ledger status, else the
// entry's prior, else the recorded outcome, else failed for a refused bind.
// Nothing recorded yet is pending.
const currentOutcome = ({ ledger, recorded, refusal }) => {
  if (ledger && OUTCOMES.has(ledger.status)) return ledger.status;
  if (ledger?.prior) return ledger.prior;
  if (recorded?.outcome) return recorded.outcome;
  if (refusal) return "failed";
  return "pending";
};

// The rows, from the records Policy returned. Throws on records that aren't
// lists: missing evidence is an error, never an empty answer.
export const operationEvidence = ({ state, occurrences, outcomes, refusals, ledger }) => {
  for (const [name, list] of Object.entries({ occurrences, outcomes, refusals, ledger })) {
    if (!Array.isArray(list)) throw new Error(`command evidence: ${name} is not a list`);
  }
  if (!state || typeof state !== "object") throw new Error("command evidence: no command state");
  const repairId = state.kind === "repair" ? str(state.commandId) : null;
  const rows = new Map();
  const row = (stage, occurrenceId) => {
    if (typeof stage !== "string" || typeof occurrenceId !== "string") return null;
    const k = keyOf(stage, occurrenceId);
    if (!rows.has(k)) rows.set(k, { stage, occurrenceId, intentId: null, outcome: null, refusal: null, entry: null });
    return rows.get(k);
  };
  for (const o of occurrences) {
    const r = row(o?.stage, o?.occurrenceId);
    if (r) r.intentId = str(o.intentId);
  }
  for (const o of outcomes) {
    const r = row(o?.stage, o?.occurrenceId);
    if (r) r.outcome = o;
  }
  for (const x of refusals) {
    const r = row(x?.stage, x?.occurrenceId);
    if (r) {
      r.refusal = x;
      r.intentId ??= str(x.intentId);
    }
  }
  for (const e of ledger) {
    // A repair sees only what it holds; an original, every entry.
    if (repairId !== null && e?.repairId !== repairId) continue;
    const r = row(e?.stage, e?.occurrenceId);
    if (r) r.entry = e;
  }
  const intentOf = (stage, intentId) => (intentId === null ? null : state.admission?.stages?.[stage]?.intents?.find(i => i?.id === intentId) ?? null);
  const operations = [...rows.values()]
    .sort((a, b) => stageNumber(a.stage) - stageNumber(b.stage) || (a.stage < b.stage ? -1 : a.stage > b.stage ? 1 : 0) || (a.occurrenceId < b.occurrenceId ? -1 : a.occurrenceId > b.occurrenceId ? 1 : 0))
    .map(r => {
      const intent = intentOf(r.stage, r.intentId);
      const recorded = recordedOf(r.outcome);
      const refusal = refusalOf(r.refusal);
      const ledgerEntry = ledgerOf(r.entry);
      return {
        stage: r.stage,
        occurrenceId: r.occurrenceId,
        fn: str(intent?.fn),
        op: str(intent?.op),
        outcome: currentOutcome({ ledger: ledgerEntry, recorded, refusal }),
        recorded,
        refusal,
        ledger: ledgerEntry,
        reconciled: ledgerEntry?.source === "reconciliation",
      };
    });
  return { ...(repairId !== null ? { repairOf: str(state.repairOf) } : {}), operations };
};

// Reads a command's records through Policy's service reads and builds its
// evidence. Any read that fails fails the whole evidence.
export const buildCommandEvidence = ({ policy }) => async commandId => {
  const read = what => policy.read({ commandId, what });
  const [state, { occurrences }, { outcomes }, { refusals }, { ledger }] = await Promise.all([read("state"), read("occurrences"), read("outcomes"), read("refusals"), read("ledger")]);
  return operationEvidence({ state, occurrences, outcomes, refusals, ledger });
};
