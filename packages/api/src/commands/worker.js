// The command worker (B5, docs/b5-commands-plan.md §6–§7): runs one command
// that this worker owns, from wherever its record says it is, to its terminal
// outcome and publication. A fresh command and a taken-over one run the same
// code: every step is install-once or recorded in Policy, so a resumed run
// reuses the request, models, revisions, pinned inputs and occurrences the
// first run recorded, and the Broker replays any write that already ran.
//
//   run({ commandId, generation }) -> the command's state when the run stops
//
// The run stops early, leaving the command pending, when this worker loses the
// command: a lease renewal is refused, or any Policy write answers
// stale-generation, lease-expired or command-held. Whoever holds it now
// continues (a held command, no one, until the hold is lifted).
//
// A repair (B6, docs/b6-command-repair-plan.md decisions 3, 7, 8) runs the same
// way, under its own lease and invocation: Policy admits it by claiming what
// it selected, and it runs the original's admitted models at their pinned
// revisions, from the first stage that has an occurrence it holds or that the
// original never reached, on that stage's canonical input. Every occurrence it
// doesn't hold answers from its record (or, if it can't, stops the stage), so
// only what it claimed executes. Its result is the head's answer over the
// original's records; when Policy finds the original complete, it is published
// as the original invocation's artifact.

import { createHash } from "node:crypto";
import { decodeChainId } from "@graffiticode/common/chain";
import { canonicalDigest } from "@graffiticode/common/canonical";
import { commandArtifactRegistryVersion } from "@graffiticode/common/protected-registry";
import { PolicyRefused } from "./policy-commands.js";
import { PreflightRefused, PreflightUnavailable } from "../admission.js";
import { classify, FAILURE_CATEGORIES, isRecordableReason, underlyingReason } from "@graffiticode/common/failures";
import { loggableReason } from "../lang/bounded-body.js";
import { readOriginal, recordedFor, materializeFromRecords } from "./records.js";
import { ARTIFACT_RESULT_FORM } from "../read.js";

export const LEASE_RENEW_MS = 20_000;
// C5d (decision 7): a command an operator holds is lost to its worker too.
const LOST_OWNERSHIP = new Set(["stale-generation", "lease-expired", "command-finished", "command-held"]);
const sha256 = text => createHash("sha256").update(text, "utf8").digest("hex");

// Why a stage failed, as this worker records it (error handling proposal, PR
// 2f): before it leaves a command pending for recovery, and before it fails it.
// The reason is a registered one the answer (or Policy's refusal) carried, or
// the phase's own: an unregistered one is never recorded or passed to finish,
// whoever gave it, so what is recorded is always a reason Policy accepts and
// the annotation can never decide how the command ends. The category is the
// one the answer gave, else the reason's.
const STAGE_FAILED_REASON = "stage-failed";
const PREFLIGHT_MISMATCH_REASON = "preflight-mismatch";
const ADMISSION_REFUSED_REASON = "admission-refused";
const SESSION_REFUSED_REASON = "session-refused";
const LOST_REASON = "compile-response-lost";
// Definite-not-sent (error handling): the call never reached the transport,
// so the stage did nothing (lang/compile.js NOT_SENT).
const NOT_SENT_REASON = "compile-not-sent";
const REFUSED_REASON = "compile-refused";
// A reason that is registered *and* one Policy can store (isRecordableReason:
// its token shape and length). A registered reason too long to store (Broker's
// wrapping nested deep) is recorded as the reason it wraps; one that still
// can't be stored is none, and the phase's own reason is used instead.
const registered = code => {
  if (typeof code !== "string" || !classify(code).classified) return null;
  if (isRecordableReason(code)) return code;
  const inner = underlyingReason(code);
  return isRecordableReason(inner) && classify(inner).classified ? inner : null;
};
const failureOf = (answer, fallback) => {
  const first = Array.isArray(answer?.errors) ? answer.errors.find(e => e && typeof e === "object") : null;
  const reason = registered(first?.code) ?? fallback;
  const category = FAILURE_CATEGORIES.includes(first?.category) ? first.category : classify(reason).category;
  return { reason, category };
};
// A lost, unsent or refused answer's failure.
const unanswered = answer => {
  if (answer?.refused) return failureOf(answer, REFUSED_REASON);
  const reason = answer?.notSent ? NOT_SENT_REASON : LOST_REASON;
  return { reason, category: classify(reason).category };
};

// A stage's answer was lost and the stage can be asked again (it has no
// effects, or its runtime expansion is still open and its bound occurrences
// replay): the command stays pending, and recovery continues it.
export class ResumeLater extends Error {
  constructor(message) {
    super(message);
    this.name = "ResumeLater";
  }
}

export class OwnershipLost extends Error {
  constructor(reason) {
    super(`this worker no longer owns the command (${reason})`);
    this.reason = reason;
  }
}

// What a stage passes on: its data in the envelope a compile receives.
const envelopeOf = answer => ({ data: answer?.data ?? null, errors: [] });
const failed = answer => Boolean(answer?.responseLost) || (Array.isArray(answer?.errors) && answer.errors.length > 0);
// After admission, a stage's refusal (a 4xx) is routed as a lost answer was
// before refusals were told apart (error handling proposal, PR 1c): what ran
// is settled from receipts, never from the refusal.
const lostOrRefused = answer => Boolean(answer?.responseLost || answer?.refused);

// `policy`: buildPolicyCommands (or an in-process equivalent in tests).
// `language`: { model, preflight, interpret, start, materialize, baseUrlFor } for the
// stages' services. `artifactStorer`: storage/artifacts.js.
export const buildCommandWorker = ({
  policy, taskStorer, language, artifactStorer, worker, renewEveryMs = LEASE_RENEW_MS, faults = null,
  setInterval: every = setInterval, clearInterval: stopEvery = clearInterval,
  sleep = ms => new Promise(resolve => setTimeout(resolve, ms)),
  log = line => console.log(line),
}) => async ({ commandId, generation, turn = null }) => {
  let lost = null;
  // D-4's bounded wake turn (commands/wake-tasks.js): past its soft stop, the
  // run starts no new stage, model, preflight or publication, and renews no
  // lease. It is left pending (ResumeLater), and the sweeper continues it
  // once the lease Policy recorded has expired. A call already in flight
  // finishes, and its outcome is recorded under this generation.
  const turnEnded = () => Boolean(turn?.softStopped?.());
  const checkTurn = where => {
    if (turnEnded()) throw new ResumeLater(`the wake turn reached its soft stop before ${where}`);
  };
  const owned = async step => {
    if (lost) throw new OwnershipLost(lost);
    try {
      return await step();
    } catch (e) {
      if (e instanceof PolicyRefused && LOST_OWNERSHIP.has(e.reason)) {
        lost = e.reason;
        throw new OwnershipLost(e.reason);
      }
      throw e;
    }
  };
  // Error handling 2f. `noteFailure` records a stage's failure, fenced by this
  // owner's generation, before the command is left pending or failed. Losing
  // ownership stops the run, as any owner write's refusal does; any other
  // failure to record it is logged and the run goes on exactly as it would
  // have: the record is an annotation, never a step recovery depends on.
  // `ended` is the failure the run ends with, passed to finish.
  let ended = null;
  // The failure last recorded, as Policy recorded it: a pending answer
  // carries it as its pendingReason.
  let noted = null;
  const noteFailure = async ({ stage, reason, category = classify(reason).category, phase }) => {
    try {
      const out = await owned(() => policy.recordStageFailure({ commandId, generation, stage, reason, category, phase }));
      noted = out?.lastFailure ? { stage, ...out.lastFailure } : null;
    } catch (e) {
      if (e instanceof OwnershipLost) throw e;
      log(`WARN command ${commandId}: ${stage}'s failure (${reason}) not recorded (${e?.reason ?? e?.name ?? "error"}); going on`);
    }
  };
  // A definite failure: recorded on its stage (when it has one), and the one
  // the run ends with.
  const failWith = async failure => {
    if (failure.stage) await noteFailure(failure);
    ended = { stage: failure.stage ?? null, reason: failure.reason, category: failure.category ?? classify(failure.reason).category, phase: failure.phase };
  };
  // The lease is renewed on its own timer: a stage may run for minutes.
  // C5d's drive fault `stop-renewal` (faults.js): for a targeted command at
  // generation 1, no renewal at all, so its lease expires while this run's
  // stage request stays open; Policy then refuses this run's next write.
  const stopRenewal = Boolean(faults?.stopRenewal?.(commandId, generation));
  if (stopRenewal) log(`WARN command ${commandId}: fault stop-renewal at generation ${generation}`);
  const renewal = stopRenewal
    ? null
    : every(() => {
      if (turnEnded()) return;
      policy.lease({ commandId, worker, generation }).catch(e => {
        lost = lost ?? (e?.reason ?? "renewal-failed");
        log(`WARN command ${commandId}: lease not renewed (${lost})`);
      });
    }, renewEveryMs);
  renewal?.unref?.();
  const ids = { commandId, generation };
  try {
    checkTurn("the run");
    let state = await owned(() => policy.read({ commandId, what: "state" }));
    if (state.status === "pending") {
      const repair = state.kind === "repair";
      if (state.phase !== "admitted") {
        const admitted = repair ? await admitRepair({ ids, owned }) : await initialize({ state, ids, owned });
        if (!admitted) {
          state = await owned(() => policy.finish({ ...ids, ...(ended ? { failure: ended } : {}) }));
          return state;
        }
        state = await owned(() => policy.read({ commandId, what: "state" }));
      }
      const result = repair ? await runRepair({ state, ids, owned }) : await runStages({ state, ids, owned });
      await owned(() => policy.finish({ ...ids, result, ...(ended ? { failure: ended } : {}) }));
      state = await owned(() => policy.read({ commandId, what: "state" }));
    }
    if (state.publication?.state === "due") {
      checkTurn("publication");
      await publish({ state, ids, owned });
      state = await owned(() => policy.read({ commandId, what: "state" }));
    }
    return state;
  } catch (e) {
    if (e instanceof OwnershipLost) {
      log(`WARN command ${commandId}: stopped, ${e.message}`);
      return { commandId, status: "pending", lost: e.reason };
    }
    if (e instanceof ResumeLater) {
      log(`WARN command ${commandId}: left pending for recovery, ${e.message}`);
      return { commandId, status: "pending", resume: true, ...(noted ? { pendingReason: noted } : {}) };
    }
    throw e;
  } finally {
    stopEvery(renewal);
  }

  // §6 step 2, resumable until admission commits: each stage's model is
  // installed once (a resumed run reuses those already there), every stage is
  // preflighted, and the chain is admitted under the command's principal.
  // Returns false when the command can't be admitted: nothing ran.
  async function initialize({ state, ids: { commandId: id, generation: g }, owned: step }) {
    const tasks = await taskStorer.get({ id: state.taskId, auth: { uid: state.uid } });
    const taskIds = decodeChainId(state.taskId);
    const { models } = await step(() => policy.read({ commandId: id, what: "models" }));
    const installed = new Set(models.map(m => m.stage));
    const manifests = [];
    for (const [index, task] of tasks.entries()) {
      const stage = `s${index}`;
      const baseUrl = await language.baseUrlFor(task.lang);
      if (!installed.has(stage)) {
        // Each new call is checked against the turn just before it is sent,
        // after whatever was awaited before it.
        checkTurn(`${stage}'s model`);
        const out = await language.model({ lang: task.lang, code: task.code, baseUrl });
        // No answer: try again later (the command stays pending, and recovery
        // continues it). A compile error is the program's: nothing runs.
        if (out?.responseLost) {
          await noteFailure({ stage, reason: out.notSent ? NOT_SENT_REASON : LOST_REASON, phase: "model" });
          throw new Error(`command ${id}: ${stage}'s model got no answer`);
        }
        // The compiler refused (a 4xx, before running anything): a definite
        // answer, so nothing runs and it isn't asked again.
        if (out?.refused) {
          log(`WARN command ${id}: ${stage}'s model was refused (${loggableReason(out.errors?.[0]?.code) ?? out.errors?.[0]?.status ?? "refused"}); nothing runs`);
          await failWith({ stage, ...failureOf(out, REFUSED_REASON), phase: "model" });
          return false;
        }
        if (!out?.model || failed(out)) {
          log(`WARN command ${id}: ${stage} has no model; nothing runs`);
          await failWith({ stage, ...failureOf(out, STAGE_FAILED_REASON), phase: "model" });
          return false;
        }
        await step(() => policy.installModel({ commandId: id, generation: g, stage, text: JSON.stringify(out.model), revision: out.revision ?? null }));
      }
      let out;
      checkTurn(`${stage}'s preflight`);
      try {
        out = await language.preflight({ baseUrl, lang: task.lang, stage, code: task.code });
      } catch (e) {
        // A refusal is the compiler's definite answer: nothing runs. One it
        // couldn't give (PreflightUnavailable) leaves the command pending, as
        // before, for recovery to ask again.
        if (!(e instanceof PreflightRefused)) {
          if (e instanceof PreflightUnavailable) await noteFailure({ stage, reason: "preflight-unavailable", phase: "preflight" });
          throw e;
        }
        log(`WARN command ${id}: ${stage}'s preflight was refused (${loggableReason(e.reason)}, ${e.category}); nothing runs`);
        await failWith({ stage, reason: registered(e.reason) ?? "preflight-refused", category: e.category, phase: "preflight" });
        return false;
      }
      const manifest = out?.manifest;
      if (!manifest || manifest.stage !== stage || manifest.sourceDigest !== canonicalDigest(task.code)) {
        log(`WARN command ${id}: ${stage} preflight didn't match the stored task; nothing runs`);
        await failWith({ stage, reason: PREFLIGHT_MISMATCH_REASON, phase: "preflight" });
        return false;
      }
      manifests.push(manifest);
    }
    try {
      // This worker records every stage's output (B6, decision 5), and says so.
      await step(() => policy.admit({ commandId: id, generation: g, taskIds, stages: manifests, recording: 1 }));
    } catch (e) {
      if (e instanceof OwnershipLost) throw e;
      // A definite refusal (no longer permitted, a revision retired): nothing
      // ran, and the command finishes failed.
      if (e instanceof PolicyRefused) {
        log(`WARN command ${id}: not admitted (${e.reason})`);
        await failWith({ stage: null, reason: registered(e.reason) ?? ADMISSION_REFUSED_REASON, phase: "admission" });
        return false;
      }
      throw e;
    }
    return true;
  }

  // B6 (decision 4): a repair's admission is Policy's claim of its selection,
  // with the original's admission. A refusal (claimed by another repair, no
  // longer eligible, a revision retired, no longer permitted) claims nothing:
  // the repair finishes failed, with its reason recorded.
  async function admitRepair({ ids: { commandId: id, generation: g }, owned: step }) {
    try {
      await step(() => policy.admit({ commandId: id, generation: g }));
      return true;
    } catch (e) {
      if (e instanceof OwnershipLost) throw e;
      if (e instanceof PolicyRefused) {
        log(`WARN repair ${id}: not admitted (${e.reason})`);
        await failWith({ stage: null, reason: registered(e.reason) ?? ADMISSION_REFUSED_REASON, phase: "admission" });
        return false;
      }
      throw e;
    }
  }

  // B6 (decisions 7a, 7b): a repair's run. It starts at the first stage, in
  // execution order, that has an occurrence it holds or that the original
  // never reached (the canonical snapshot counts stages earlier repairs
  // resumed), on that stage's canonical pinned input, or else the output of
  // the stage below. A stage below with intents and no usable output (its
  // answer was lost, then its writes reconciled) is materialized from its
  // records (decision 6), and that output recorded. Returns the head's result
  // text, or null when it stops.
  async function runRepair({ state, ids, owned: step }) {
    const { commandId: id, generation: g } = ids;
    const view = await readOriginal({ policy, commandId: state.repairOf, step });
    const stages = Object.keys(state.admission.stages).sort((a, b) => Number(b.slice(1)) - Number(a.slice(1)));
    const selected = new Set((state.selection ?? []).map(o => o.stage));
    const held = new Set(view.occurrences.filter(o => o.heldBy === id).map(o => o.stage));
    const floorAt = stages.findIndex(stage => selected.has(stage) || held.has(stage) || view.stages[stage]?.state === "not-reached");
    if (floorAt < 0) {
      log(`WARN repair ${id}: nothing to run`);
      return null;
    }
    const floor = stages[floorAt];
    const readOriginalRecord = (what, stage) => step(() => policy.read({ commandId: state.repairOf, what, stage }));
    let floorInput = { data: {}, errors: [] };
    const { input: pinned } = await readOriginalRecord("input", floor);
    if (pinned) {
      floorInput = JSON.parse(pinned.text);
    } else if (floorAt > 0) {
      const below = stages[floorAt - 1];
      const { output } = await readOriginalRecord("output", below);
      if (output) {
        floorInput = JSON.parse(output.text);
      } else if ((state.admission.stages[below].intents ?? []).length > 0) {
        const answer = await materializeStage({ view, stage: below });
        if (!answer) return null;
        floorInput = answer;
        await step(() => policy.installOutput({ commandId: id, generation: g, stage: below, text: JSON.stringify(floorInput) }));
      } else {
        log(`WARN repair ${id}: ${below}'s output isn't recorded; ${floor} can't run`);
        return null;
      }
    }
    log(`repair ${id}: running from ${floor}`);
    return runStages({ state, ids, owned: step, models: view.models, floorAt, floorInput, recordedFor: stage => recordedFor(view, stage, id) });
  }

  // A stage rebuilt from its records alone (decision 6): its admitted model, at
  // its pinned revision, on its canonical pinned input, every occurrence from
  // its record. Anything the records can't answer fails it: null.
  async function materializeStage({ view, stage }) {
    const answer = await materializeFromRecords({ policy, language, view, stage, log });
    return answer.ok ? answer.envelope : null;
  }

  // §6 steps 3–4: the stages right to left, each from its admitted model at its
  // pinned revision. A stage with intents is pinned, then started under its
  // session; its occurrences are closed and settled from receipts. The chain
  // stops at a stage that failed or lost its answer; the stages left of it are
  // not reached. Returns the head's result text, or null when there is none.
  //
  // A repair (B6) passes the original's models, the stage it starts at
  // (`floorAt`) with its input, and its stages' recorded occurrences. Its own
  // records then decide recovery above the floor, as for any command.
  async function runStages({ state, ids: { commandId: id, generation: g }, owned: step, models = null, floorAt = 0, floorInput = null, recordedFor: recorded = null }) {
    const modelOf = models ?? new Map((await step(() => policy.read({ commandId: id, what: "models" }))).models.map(m => [m.stage, JSON.parse(m.text)]));
    const stages = Object.keys(state.admission.stages).sort((a, b) => Number(b.slice(1)) - Number(a.slice(1)));
    let input = { data: {}, errors: [] };
    // Recovery starts at the furthest pinned boundary (C3, plan decision 5):
    // the last stage in execution order whose input is pinned, with that
    // input. The stages to its right ran before it was pinned, so their work
    // is in it; running them again could only fail it (a source that is now
    // unavailable) or re-run earlier effects' stages. Only where the run
    // starts changes: the resumed stage still opens its session through
    // Policy, every write is fenced by the generation, and the Broker replays
    // recorded operations from receipts. With nothing pinned (every first
    // run), every stage runs, as before.
    const pinnedAt = stages.findLastIndex(stage => state.stages?.[stage]?.pinnedInput);
    // B6 (docs/b6-command-repair-plan.md decision 5): a command that records
    // outputs starts just above the furthest stage, in execution order, whose
    // output is recorded. Everything below it is in that output, so no stage
    // at or below it runs again, with or without intents: its output is what
    // it produced, whatever its source says now or whether it still answers.
    // An output too large to record is no boundary, but one recorded later is
    // (an earlier gap never sends recovery back). A later pinned input is a
    // boundary too, and the furthest of the two wins. The output below is
    // installed before the next stage pins its input, and Policy refuses a
    // pin that differs from it, so where both exist they agree.
    const recording = state.admission?.recording === 1;
    const outputDigest = stage => {
      const output = state.stages?.[stage]?.output;
      return typeof output === "string" && output !== "too-large" ? output : null;
    };
    const fromOutputs = recording ? stages.findLastIndex(stage => outputDigest(stage)) + 1 : 0;
    let resumeAt = Math.max(pinnedAt, fromOutputs);
    if (resumeAt < floorAt) {
      resumeAt = floorAt;
      input = floorInput;
    } else if (resumeAt > 0 && resumeAt === fromOutputs && outputDigest(stages[resumeAt - 1])) {
      const below = stages[resumeAt - 1];
      const { output } = await step(() => policy.read({ commandId: id, what: "output", stage: below }));
      if (!output || sha256(output.text) !== outputDigest(below)) throw new Error(`command ${id}: ${below}'s recorded output can't be read`);
      const pinned = resumeAt < stages.length ? state.stages?.[stages[resumeAt]]?.pinnedInput : null;
      if (pinned && pinned !== outputDigest(below)) throw new Error(`command ${id}: ${stages[resumeAt]}'s pinned input isn't ${below}'s output`);
      input = JSON.parse(output.text);
      log(`command ${id}: resuming ${resumeAt < stages.length ? `at ${stages[resumeAt]}` : "past the head"}, from ${below}'s recorded output`);
    } else if (pinnedAt >= 0 && resumeAt === pinnedAt) {
      const stage = stages[pinnedAt];
      const { input: pinned } = await step(() => policy.read({ commandId: id, what: "input", stage }));
      if (!pinned || sha256(pinned.text) !== state.stages[stage].pinnedInput) throw new Error(`command ${id}: ${stage}'s pinned input can't be read`);
      input = JSON.parse(pinned.text);
      log(`command ${id}: resuming at ${stage}, its pinned input`);
    }
    // A stage's output, recorded before anything above it runs (decision 5).
    // The drive's exit-after-output fault stops the process right after one
    // below the head is recorded.
    const recordOutput = async (stage, position) => {
      if (!recording) return;
      await step(() => policy.installOutput({ commandId: id, generation: g, stage, text: JSON.stringify(input) }));
      if (faults?.exitAfterOutput && faults.appliesTo(state.uid) && position < stages.length - 1) {
        log(`WARN command ${id}: fault exit-after-output at ${stage}`);
        faults.exit();
        throw new Error(`command ${id}: the worker's process exited (fault)`);
      }
    };
    for (const [position, stage] of stages.entries()) {
      if (position < resumeAt) continue;
      const admitted = state.admission.stages[stage];
      const model = modelOf.get(stage);
      const notReached = stages.slice(position + 1);
      const stop = async () => {
        if (notReached.length) await step(() => policy.notReached({ commandId: id, generation: g, stages: notReached }));
        return null;
      };
      if (!admitted.intents.length) {
        // One line per call to a stage's service, naming the command: the
        // B6 drive's evidence that a recorded stage was never run again.
        checkTurn(stage);
        log(`command ${id}: call interpret ${stage} L${admitted.lang} at ${admitted.tagUrl}`);
        const answer = await language.interpret({ lang: admitted.lang, model, input, mode: "evaluate", baseUrl: admitted.tagUrl });
        // A stage with no effects is safe to ask again: a lost answer leaves
        // the command pending for recovery, never failed.
        if (lostOrRefused(answer)) {
          await noteFailure({ stage, ...unanswered(answer), phase: "interpret" });
          throw new ResumeLater(`${stage} got no answer`);
        }
        if (failed(answer)) {
          await failWith({ stage, ...failureOf(answer, STAGE_FAILED_REASON), phase: "interpret" });
          return stop();
        }
        input = envelopeOf(answer);
        await recordOutput(stage, position);
        continue;
      }
      // The input is pinned before the first effect, once: a resumed run
      // starts from the input the first run pinned, never a new one.
      checkTurn(stage);
      const pinned = await step(() => policy.installInput({ commandId: id, generation: g, stage, text: JSON.stringify(input) }));
      let sessionToken;
      try {
        ({ sessionToken } = await step(() => policy.session({ commandId: id, generation: g, stage })));
      } catch (e) {
        if (e instanceof OwnershipLost || !(e instanceof PolicyRefused)) throw e;
        // The stage can't run any more (the connection was revoked, a pinned
        // revision retired): record what already happened, from receipts, and
        // stop. Revocation never changes what already ran (§7).
        log(`WARN command ${id}: ${stage} can't run (${e.reason})`);
        await step(() => policy.settle({ commandId: id, generation: g }));
        await failWith({ stage, reason: registered(e.reason) ?? SESSION_REFUSED_REASON, phase: "session" });
        return stop();
      }
      // M1's repair-probe fault (faults.js), never set in production: a hold
      // between the session and the start, while the lease is renewed.
      const pauseMs = faults?.pauseAfterSession?.(id, g, state.uid) ?? 0;
      if (pauseMs > 0) {
        log(`WARN command ${id}: fault pause-after-session at ${stage} for ${pauseMs} ms`);
        await sleep(pauseMs);
        log(`WARN command ${id}: fault pause-after-session at ${stage} ended`);
      }
      // Checked again after the session's acquisition: the stop may have
      // passed while it was awaited.
      checkTurn(`${stage}'s start`);
      log(`command ${id}: call start ${stage} L${admitted.lang} at ${admitted.tagUrl}${recorded ? " (repair, with its recorded occurrences)" : ""}`);
      let answer = await language.start({ lang: admitted.lang, model, input: JSON.parse(pinned.text), commandSession: sessionToken, stage, baseUrl: admitted.tagUrl, ...(recorded ? { recorded: recorded(stage) } : {}) });
      // The drive's faults (faults.js), never set in production: the writes
      // have run, and the worker dies, or the head's answer is lost.
      if (faults?.appliesTo(state.uid) && !lostOrRefused(answer)) {
        if (faults.exitAfterWrite) {
          log(`WARN command ${id}: fault exit-after-write`);
          faults.exit();
          throw new Error(`command ${id}: the worker's process exited (fault)`);
        }
        if (faults.loseHeadAnswer && position === stages.length - 1) {
          log(`WARN command ${id}: fault lose-head-answer`);
          answer = { responseLost: true };
        }
      }
      if (answer?.notSent && !answer?.refused) {
        // Never sent (definite-not-sent): this attempt did nothing, so no
        // occurrence is made uncertain for it (no lost). What earlier stages
        // and attempts did is settled from receipts and kept. An open runtime
        // expansion is resumed as for a lost answer; otherwise the stage and
        // those above it are not reached, and the command's status comes from
        // the recorded outcomes alone (failed, partial or uncertain).
        await step(() => policy.settle({ commandId: id, generation: g }));
        // An earlier attempt at this stage (a resumed run) may have bound
        // occurrences: what they did is theirs, not this attempt's, so the
        // stage is resumed, never closed as not reached over them.
        const { occurrences } = await step(() => policy.read({ commandId: id, what: "occurrences" }));
        const boundEarlier = (occurrences ?? []).some(o => o?.stage === stage);
        if (admitted.intents.some(i => i.runtime) || boundEarlier) {
          await noteFailure({ stage, ...unanswered(answer), phase: "start" });
          throw new ResumeLater(`${stage}'s call wasn't sent${boundEarlier ? ", after an earlier attempt bound occurrences" : " with its expansion open"}`);
        }
        await failWith({ stage, ...unanswered(answer), phase: "start" });
        await step(() => policy.notReached({ commandId: id, generation: g, stages: [stage, ...notReached] }));
        return null;
      }
      if (lostOrRefused(answer)) {
        await step(() => policy.settle({ commandId: id, generation: g }));
        // A runtime expansion closes only from the stage's own answer, so an
        // open one can't be settled done (B5 fix G): it is resumed instead.
        // Recovery re-runs start on the pinned input; the occurrences already
        // bound present their recorded ids and the Broker replays them with no
        // provider call, and the expansion continues and closes.
        if (admitted.intents.some(i => i.runtime)) {
          await noteFailure({ stage, ...unanswered(answer), phase: "start" });
          throw new ResumeLater(`${stage}'s answer was lost with its expansion open`);
        }
        await step(() => policy.lost({ commandId: id, generation: g, stage }));
        await failWith({ stage, ...unanswered(answer), phase: "start" });
        return stop();
      }
      // C5: the stage stopped for something temporary (a capture's reservation,
      // staging or publication refused for now). Nothing closes: what ran is
      // settled from receipts, and recovery runs the stage again with its
      // expansions still open.
      if (answer?.resume) {
        await step(() => policy.settle({ commandId: id, generation: g }));
        await noteFailure({ stage, reason: registered(answer.resume.reason) ?? "unavailable", phase: "start" });
        throw new ResumeLater(`${stage} stopped for something temporary (${typeof answer.resume.reason === "string" ? answer.resume.reason : "unavailable"})`);
      }
      if (answer?.occurrences) await step(() => policy.closeStage({ commandId: id, generation: g, stage, occurrences: answer.occurrences }));
      await step(() => policy.settle({ commandId: id, generation: g }));
      if (failed(answer)) {
        await failWith({ stage, ...failureOf(answer, STAGE_FAILED_REASON), phase: "start" });
        return stop();
      }
      input = envelopeOf(answer);
      await recordOutput(stage, position);
    }
    // The head's own answer is the result; receipts are never a substitute.
    return JSON.stringify(input.data);
  }

  // §6 step 6: the artifact, delivered from the result finish committed. Only
  // that content is delivered (a duplicate is acknowledged by the store), so a
  // late or stale delivery can't put anything else there.
  // A repair's (B6, decision 8) is the original invocation's artifact, under
  // the original's sequence: stored once, and never over a newer invocation's.
  async function publish({ state, ids: { commandId: id, generation: g }, owned: step }) {
    const { result } = await step(() => policy.read({ commandId: id, what: "result" }));
    if (!result || sha256(result.text) !== state.publication.resultDigest) throw new Error(`command ${id}: the committed result can't be read`);
    const of = state.publication.artifact ?? { invocationId: state.invocationId, seq: state.seq };
    // The artifact's registry version comes from the command's own admission,
    // not this build, so an API on either side of a registry bump stores and
    // retries the same artifact; and it needs nothing but the command's state,
    // so a recovery whose result and artifact are committed completes with
    // task storage down (common/protected-registry
    // commandArtifactRegistryVersion).
    await artifactStorer.put({
      uid: state.uid,
      ownerUid: state.ownerUid,
      connectionId: state.connectionId,
      taskId: state.taskId,
      invocationId: of.invocationId,
      seq: of.seq,
      registryVersion: commandArtifactRegistryVersion(state.admission),
      // The head's output, not a compile envelope: the read path serves it
      // as one (read.js storedEnvelope). The mark isn't a binding, so a
      // repeated delivery of an artifact stored before it still acknowledges.
      form: ARTIFACT_RESULT_FORM,
      content: JSON.parse(result.text),
    });
    await step(() => policy.published({ commandId: id, generation: g }));
  }
};
