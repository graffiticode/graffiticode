// The compile-to-command bridge (D2) and what it shares with POST /command
// (C6 plan, decisions 5 and 7; docs/c6-l0176-commands-plan.md §4).
//
//   eligibility(tasks) -> lang | false
//     A chain is command-eligible when some stage is in a language whose
//     COMMANDS_LNNNN is on and performs a write: its preflight manifest's
//     requiredFunctions include a function the registry marks `write`. A chain
//     with no write (a connection preview) is never a command. Answers the
//     first such stage's language.
//
//   BRIDGE_LNNNN (D4): the bridge is on unless set to "off". Off, a compile
//   that reaches a write in that language (any of the chain's writes, not
//   only the first) starts nothing: a key that already holds a command is
//   answered from its record, and anything else is refused `bridge-retired`,
//   naming POST /command (and, to an anonymous caller, sign-in: POST /command
//   has no anonymous form). Every bridged compile logs one `bridge` line
//   (language, outcome, key kind, user agent), the telemetry D4 waited on.
//
//   runCommand({ ... }) -> { protocol: "legacy" | "none" } | { protocol: "command", state, reused }
//     Allocates (or finds) the key's command and runs it when this request
//     owns it, or takes over one whose owner stopped. The same for both routes.
//
//   compileEnvelope({ state, reused }) -> { data?, errors, effects }
//     The command's outcome in today's compile envelope, so a bridged compile
//     answers as a legacy one would.
//
// C5 (docs/c5-l0013-commands-plan.md; COMMAND_SCOPES=on, scopesEnabled):
//   - Eligibility is decided across the whole chain (buildChainEligibility):
//     every stage whose language has a write function is preflighted, and a
//     chain is a command only when every write's language allows commands.
//     A chain with some writes allowed and others not is refused
//     `commands-not-enabled`, never split.
//   - A chain may run with no connection (an L0013 capture, or an L0000 head
//     over one) when no write needs one. One that does (an L0176 save beside
//     a capture) is refused `connection-required` without a connection.
//   - An anonymous compile (no user) runs as an anonymous command through
//     this bridge only, never through POST /command; Policy allows it only as
//     a public capture (decision 4). With BRIDGE_L0013=off (D4) there is no
//     anonymous capture: the public-capture exception for anonymous callers
//     ended (owner decision 2026-12-05). Signed-in non-owners may still
//     capture a public item through POST /command.
//   - A chain in a language whose function writes outside command control
//     (L0013's legacy upload, `writesOutsideCommands`) never falls back to the
//     legacy compile once that language's commands are on: what would have
//     gone there is refused instead.
//   Off, eligibility and every request are exactly what they were.

import { PROTECTED_FUNCTIONS, credentialOf, protectedFunctionsForLang, writesOutsideCommandControl } from "@graffiticode/common/protected-registry";
import { classify } from "@graffiticode/common/failures";
import { INTERPRETER_DECLARATIONS, declaresOperation } from "@graffiticode/common/interpreter-manifest";
import { diagnosticFor } from "@graffiticode/common/public-error";
import { randomUUID } from "node:crypto";
import { normalizeLang, PreflightRefused, PreflightUnavailable } from "../admission.js";
import { inputDigest } from "../invocations.js";
import { PolicyRefused } from "./policy-commands.js";
import { statusUrlFor } from "./dispatch.js";
import { checkEcho, expectedEcho } from "./service-scope.js";
import { wakeTarget } from "./dispatch-deferred.js";

// Whether new commands may be allocated for a language: COMMANDS_LNNNN=on,
// read per request.
export const commandsEnabled = (lang, env = process.env) => env[`COMMANDS_L${normalizeLang(lang)}`] === "on";
export const isWriteFunction = (lang, fn) => PROTECTED_FUNCTIONS[normalizeLang(lang)]?.[fn]?.kind === "write";
// Whether compiles may still run a language's writes as commands (D4).
export const bridgeEnabled = (lang, env = process.env) => env[`BRIDGE_L${normalizeLang(lang)}`] !== "off";
// Whether this api runs contract v3 commands (C5): COMMAND_SCOPES=on.
export const scopesEnabled = (env = process.env) => env.COMMAND_SCOPES === "on";
// Whether a chain has a stage whose language writes outside command control
// (L0013's legacy upload) and whose commands are on: such a chain never
// falls back to the legacy compile.
export const commandOnlyChain = (tasks, env = process.env) =>
  tasks.some(t => commandsEnabled(t.lang, env) && writesOutsideCommandControl(t.lang));
const hasWriteFunction = lang => Object.values(protectedFunctionsForLang(lang) ?? {}).some(spec => spec.kind === "write");
// What kind of key a bridged compile carried, for the telemetry: the
// console's (save, recompile), the canary's, a generated one (none sent), or
// another client's.
export const keyKindOf = key => (!key ? "generated" : (/^(save|recompile|canary|c6-drive):/.exec(key)?.[1] ?? "other"));

// `preflight`: admission.js's (no effects). A stage that can't be preflighted
// throws (PreflightUnavailable): whether to run a command can't be decided,
// and a new allocation is never guessed.
// Answers false, or { lang, writes: null, stages: [{ stage, lang }], rest }.
// The scan stops at the first flagged stage that writes, as it always has:
// `lang` is that stage's language, and it alone decides eligibility. `writes`
// stays null, since the C6 rule names only the first write's language
// (retirement, connections).
// `stages` and `rest` are for W1's capability preflight (undeclaredStart),
// which checks every write stage. `rest`, when flagged stages remain after
// the first write, preflights them and answers every flagged write stage;
// null when there are none. It is called only for new work, after the key
// has been looked up (completeStages), so a compiler past the first write
// that can't be reached never strands a key that already holds a command.
export const buildEligibility = ({ preflight, baseUrlFor, env = process.env }) => async tasks => {
  const writeStageAt = async index => {
    const task = tasks[index];
    const stage = `s${index}`;
    const out = await preflight({ baseUrl: await baseUrlFor(task.lang), lang: task.lang, stage, code: task.code });
    const required = out?.manifest?.requiredFunctions ?? [];
    return required.some(fn => isWriteFunction(task.lang, fn)) ? { stage, lang: normalizeLang(task.lang) } : null;
  };
  for (const [index, task] of tasks.entries()) {
    if (!commandsEnabled(task.lang, env)) continue;
    const first = await writeStageAt(index);
    if (!first) continue;
    const later = tasks.map((t, i) => i).filter(i => i > index && commandsEnabled(tasks[i].lang, env));
    const scanRest = async () => {
      const stages = [first];
      for (const i of later) {
        const found = await writeStageAt(i);
        if (found) stages.push(found);
      }
      return stages;
    };
    return { lang: first.lang, writes: null, stages: [first], rest: later.length === 0 ? null : scanRest };
  }
  return false;
};

// A verdict with every write stage (C6's `rest`, scanned now), for new work
// only. Throws as eligibility does when a stage can't be preflighted.
export const completeStages = async verdict =>
  (verdict?.rest ? { ...verdict, stages: await verdict.rest(), rest: null } : verdict);

// C5: the whole chain decides. Every stage in a language with a write
// function is preflighted (a stage that can't be throws PreflightUnavailable,
// as above). Answers false for a chain with no write, or whose writes are all
// in languages without commands (they compile as today); otherwise
//   { lang, writes: [{ stage, lang, fn, credential }], refusal? }
// with `refusal` "commands-not-enabled" when only some writes' languages
// allow commands. `lang` is the first write's language.
export const buildChainEligibility = ({ preflight, baseUrlFor, env = process.env }) => async tasks => {
  const writes = [];
  for (const [index, task] of tasks.entries()) {
    if (!hasWriteFunction(task.lang)) continue;
    const stage = `s${index}`;
    const out = await preflight({ baseUrl: await baseUrlFor(task.lang), lang: task.lang, stage, code: task.code });
    for (const fn of out?.manifest?.requiredFunctions ?? []) {
      if (isWriteFunction(task.lang, fn)) writes.push({ stage, lang: normalizeLang(task.lang), fn, credential: credentialOf(protectedFunctionsForLang(task.lang)[fn]) });
    }
  }
  const enabled = writes.filter(w => commandsEnabled(w.lang, env));
  if (enabled.length === 0) return false;
  const verdict = { lang: enabled[0].lang, writes };
  return enabled.length === writes.length ? verdict : { ...verdict, refusal: "commands-not-enabled" };
};
// Either eligibility's answer, as one shape: null, or { lang, writes, stages?, refusal? }
// (`writes` null from the C6 rule, which preflights only flagged languages).
export const eligibilityOf = answer => (!answer ? null : typeof answer === "string" ? { lang: answer, writes: null } : answer);

// The capability preflight (execution observation plan W1; design §9,
// "Capability declarations"). A command, from POST /command or the compile
// bridge, is implicitly the interpreter protocol's `start`, so every stage
// that writes must be in a language whose manifest declares `start`. Only
// those stages: an L0000 head over an L0176 save needs no `start` of its own.
// Answers the first write stage that doesn't, as { stage, lang, operation },
// or null. Called only for new work: a key that already holds a command is
// served from its record before this, whatever the manifest says now.
// The stages are the chain rule's writes (C5), else the C6 rule's flagged
// write stages (completeStages first), else (a verdict that names only its
// language) that language.
export const UNDECLARED_OPERATION_REASON = "event-not-understood";
export const undeclaredStart = (verdict, declarations = INTERPRETER_DECLARATIONS) => {
  if (!verdict || typeof verdict !== "object") return null;
  const stages = verdict.writes ?? verdict.stages ?? (verdict.lang ? [{ stage: null, lang: verdict.lang }] : []);
  const missing = stages.find(s => !declaresOperation(s.lang, "start", declarations));
  return missing ? { stage: missing.stage ?? null, lang: normalizeLang(missing.lang), operation: "start" } : null;
};
export const undeclaredMessage = ({ lang, operation }) =>
  `Error: L${lang} doesn't implement the interpreter's ${operation} operation, so this chain can't run as a command`;
// Why a chain can't run with no connection, or null: a write that needs one.
export const connectionRequired = verdict => (verdict?.writes ?? []).some(w => w.credential === "connection");

// Allocate, or find, the key's command, and run it if this request owns it or
// its owner stopped. `create: false` (the chain isn't eligible now) only finds
// what a key already holds. Throws PolicyRefused for a refused allocation.
// D-3: `service` ({ serviceScope, deadline }) allocates on Policy's scoped
// route, and nothing runs until Policy's answer echoes the binding asked for
// (service-scope.js checkEcho, ScopeEchoMismatch). A key a legacy compile
// holds is never served to a scoped request: that work has no scope.
// `deferred` (D-4, contract version 2): allocate with a dispatch intent and
// run nothing here. The answer carries `wake`, what the caller's wake hint
// takes over once it has answered (dispatch-deferred.js wakeTarget).
export const runCommand = async ({ policy, run, worker, authToken, connectionId, taskId, inputDigest, idempotencyKey, lang, request, create, anonymous = false, service = null, deferred = false, now = Date.now }) => {
  const allocated = await policy.allocate({ authToken, connectionId, taskId, inputDigest, idempotencyKey, lang: normalizeLang(lang), request, worker, create, ...(anonymous ? { anonymous: true } : {}), ...(service ? { service } : {}), ...(deferred ? { dispatch: "deferred" } : {}) });
  if (service && allocated.protocol === "legacy") throw new PolicyRefused("idempotency-key-reused", null);
  if (allocated.protocol !== "command") return allocated;
  if (service) checkEcho(allocated, expectedEcho(service));
  return runAllocated({ policy, run, worker, allocated, deferred, now });
};

// A command this request allocated or found (POST /command, a save head's
// attempt): with `deferred`, its wake target; else run now when this worker
// owns it, or taken over when its worker stopped.
export const runAllocated = async ({ policy, run, worker, allocated, deferred = false, now = Date.now }) => {
  if (deferred) return { protocol: "command", state: allocated, reused: Boolean(allocated.reused), wake: wakeTarget(allocated, now()) };
  let state = allocated;
  if (allocated.owned) {
    state = await run({ commandId: allocated.commandId, generation: allocated.generation });
  } else if (allocated.status === "pending" && allocated.leaseExpiresAt <= now()) {
    try {
      const taken = await policy.lease({ commandId: allocated.commandId, worker, generation: allocated.generation, takeOver: true });
      state = await run({ commandId: allocated.commandId, generation: taken.generation });
    } catch (e) {
      // Another worker took it first: it is pending under them.
      if (!(e instanceof PolicyRefused)) throw e;
    }
  }
  return { protocol: "command", state: { ...allocated, ...state, commandId: allocated.commandId }, reused: Boolean(allocated.reused) };
};

const STATUS = { completed: "succeeded", failed: "failed", partial: "partial", uncertain: "uncertain" };
// `category`, when given, was decided where the failure was read and is kept.
// `recordedState`, when the failure is about a command that has a record, is
// its status: what it recorded decides the recovery before the reason does
// (uncertain → reconcile; partial, pending, completed → read-existing).
// The shared builder (common/public-error diagnosticFor, step 4c).
const failure = (message, code, category = undefined, recordedState = null) => diagnosticFor(message, code, { category, recordedState });

// Today's compile envelope from a command's records: the head's committed
// result as `data` (only when there is one), an error for any outcome but
// completed, and one effect per write the command settled or was refused, in
// the shape a compile reports (`{ fn, op, status, steps, reason?, replayed?, stage }`).
// A request that found the command already run (`reused`) reports its writes
// as replayed, as a legacy retry's are.
export const buildCompileEnvelope = ({ policy }) => async ({ state, reused }) => {
  const { commandId } = state;
  const read = what => policy.read({ commandId, what });
  const [record, { occurrences }, { outcomes }, { refusals }] = await Promise.all([read("state"), read("occurrences"), read("outcomes"), read("refusals")]);
  const intentOf = (stage, intentId) => record.admission?.stages?.[stage]?.intents?.find(i => i.id === intentId);
  const outcomeOf = new Map(outcomes.map(o => [`${o.stage}:${o.occurrenceId}`, o]));
  const effects = [
    ...occurrences.map(o => {
      const intent = intentOf(o.stage, o.intentId);
      const settled = outcomeOf.get(`${o.stage}:${o.occurrenceId}`);
      return {
        fn: intent?.fn,
        op: intent?.op,
        status: STATUS[settled?.outcome] ?? "uncertain",
        steps: settled?.steps ?? [],
        ...(settled?.reason ? { reason: settled.reason } : {}),
        ...(reused ? { replayed: true } : {}),
        stage: o.stage,
      };
    }),
    ...refusals.map(r => {
      const intent = intentOf(r.stage, r.intentId);
      return { fn: intent?.fn, op: intent?.op, status: "failed", steps: [], reason: r.reason, category: classify(r.reason).category, stage: r.stage };
    }),
  ];
  const statusUrl = statusUrlFor(commandId);
  // A refused admission answers as a legacy compile's refusal did, with its
  // reason (C6): nothing ran.
  const refused = record.admissionRefusal?.reason;
  const errors = record.status === "completed"
    ? []
    : refused
      ? [failure(`Error: permission denied (${refused})`, refused, undefined, record.status)]
      : [failure(`Error: the command is ${record.status}, read it at ${statusUrl}`, "command-not-completed", undefined, record.status)];
  let data;
  if (record.result?.state === "available") {
    const { result } = await read("result");
    data = JSON.parse(result.text);
  }
  return { ...(data !== undefined ? { data } : {}), errors, effects, command: { commandId, outcome: record.status, statusUrl } };
};

// The compile-to-command bridge (D2), for data.js: a compile through a
// connection whose chain is command-eligible runs as a command, with the
// caller's key or a fresh one (today's new invocation per request), and
// answers in the compile envelope. It answers null for any other chain, and
// for a key the legacy path holds (D2a), which then compile as today.
// Refusals answer as a legacy compile's do: errors in the envelope.
// `getRunner()`: the worker's { policy, run, worker }, once built.
// `client`: the caller's user agent, for the telemetry only.
// `log`: where the telemetry line goes (stdout, so Cloud Logging).
// C5: with `scopes` (COMMAND_SCOPES=on), `eligible` is buildChainEligibility,
// and a compile with no connection, or no user, may run as a command. A
// compile of a command-only chain (commandOnlyChain) never answers null: a
// refusal answers instead, so it can't reach the legacy compile and its
// direct upload.
// `declarations`: the interpreter manifest's, for the capability preflight.
export const buildCommandBridge = ({ eligible, getRunner, compileEnvelope, newKey = () => `bridge:${randomUUID()}`, env = process.env, log = line => console.log(line), scopes = scopesEnabled(env), declarations = INTERPRETER_DECLARATIONS }) =>
  async ({ tasks, id, auth = null, authToken, connectionId = null, options, idempotencyKey, client = null }) => {
    const refusal = (message, code, category = undefined) => ({ errors: [failure(message, code, category)] });
    const commandOnly = commandOnlyChain(tasks, env);
    // What would otherwise fall back to the legacy compile.
    const noFallback = (message, code) => (commandOnly ? refusal(message, code) : null);
    const runner = getRunner();
    if (!runner) return noFallback("Error: commands are unavailable on this server", "policy-unavailable");
    // Anonymous: no user and no connection (a connection always comes with
    // its user).
    const anonymous = connectionId === null && !auth?.uid;
    // An anonymous caller's key is never its own: every anonymous caller is
    // the same subject, so each anonymous compile gets a fresh key.
    const key = anonymous ? newKey() : (idempotencyKey ?? newKey());
    const run = create => runCommand({
      ...runner,
      authToken: anonymous ? null : authToken,
      connectionId,
      taskId: id,
      inputDigest: inputDigest(options ?? {}),
      idempotencyKey: key,
      lang: tasks[0]?.lang,
      request: JSON.stringify({ id, connectionId, options: options ?? {} }),
      create,
      anonymous,
    });
    const note = async (outcome, lang) => {
      try {
        log(`bridge ${JSON.stringify({ lang: normalizeLang(lang), outcome, keyKind: keyKindOf(idempotencyKey), client, ...(connectionId === null ? { connection: "none" } : {}), ...(anonymous ? { anonymous: true } : {}) })}`);
      } catch { /* telemetry never fails the compile */ }
    };
    // C5 (COMMAND_SCOPES): the caller's key is looked up first, before any
    // preflight, so the retry of a command it already holds is answered from
    // its record (D2a) whatever today's flags say and whether or not the
    // chain's compilers can be reached now. Today's eligibility decides only
    // new work. Off, the C6 order is unchanged.
    let held = null;
    if (scopes && idempotencyKey && !anonymous) {
      try {
        held = await run(false);
      } catch (e) {
        if (!(e instanceof PolicyRefused)) throw e;
        held = null;
      }
      if (held?.protocol === "command") {
        await note("held-served", tasks.find(t => commandsEnabled(t.lang, env))?.lang ?? tasks[0]?.lang);
        return compileEnvelope(held);
      }
    }
    let verdict;
    try {
      verdict = eligibilityOf(await eligible(tasks));
    } catch (e) {
      // A compiler's refusal: its reason, with the category read from its answer.
      if (e instanceof PreflightRefused) return refusal(`Error: ${e.message}`, e.reason, e.category);
      if (!(e instanceof PreflightUnavailable)) throw e;
      return refusal(`Error: ${e.message}`, "preflight-unavailable");
    }
    if (!verdict) return null;
    const { lang } = verdict;
    // A key the legacy path holds (looked up above) compiles as today,
    // unless the chain is command-only.
    if (held?.protocol === "legacy") {
      if (commandOnly) await note("refused:legacy-protocol", lang);
      return noFallback("Error: this key belongs to a legacy compile; send a new key", "legacy-protocol");
    }
    // A command with no connection runs only on an api that runs v3
    // commands; a command-only chain is refused rather than compiled.
    if (connectionId === null && !scopes) return noFallback("Error: this server can't run a command with no connection", "worker-unsupported");
    // Today's restrictions refuse new work (a held key was served above): a
    // write whose commands are off now, or a write that needs a connection
    // this compile doesn't have.
    const restricted = verdict.refusal ?? (connectionId === null && connectionRequired(verdict) ? "connection-required" : null);
    if (restricted) {
      await note(`refused:${restricted}`, lang);
      return restricted === "connection-required"
        ? refusal("Error: this chain writes through a connection; select one", "connection-required")
        : refusal(`Error: permission denied (${restricted})`, restricted);
    }
    // Retired if any write's language is (C6's rule names only the first).
    const retired = (verdict.writes?.map(w => w.lang) ?? [lang]).find(l => !bridgeEnabled(l, env));
    if (retired) {
      // Retired (D4): nothing new starts from a compile. A key that already
      // holds a command is answered from its record.
      if (idempotencyKey && !anonymous) {
        let held;
        try {
          held = await run(false);
        } catch (e) {
          if (!(e instanceof PolicyRefused)) throw e;
          held = null;
        }
        if (held?.protocol === "command") {
          await note("retired-served", retired);
          return compileEnvelope(held);
        }
      }
      await note("retired-refused", retired);
      const message = anonymous
        ? `Error: anonymous writes through POST /compile are retired for L${normalizeLang(retired)}; sign in and send them as POST /command`
        : `Error: saves through POST /compile are retired for L${normalizeLang(retired)}, send them as POST /command`;
      return { errors: [failure(message, "bridge-retired")] };
    }
    // The capability preflight (W1), for new work only, after everything
    // above: a key that holds a command was served before this (C5's lookup
    // first), and a retired bridge has answered. The C6 order has looked
    // nothing up yet. Before it scans the write stages past the first
    // (`rest`), or refuses, it looks the key up: a key that holds a command
    // is served from its record and a legacy one follows the legacy path,
    // whatever the manifest says now and whether or not those compilers can
    // be reached; a refused lookup (a key reused for another binding)
    // answers its refusal. Only new work is then scanned and checked, with
    // nothing allocated if it is refused.
    let lookedUp = false;
    const lookUp = async () => {
      lookedUp = true;
      let found;
      try {
        found = await run(false);
      } catch (e) {
        if (!(e instanceof PolicyRefused)) throw e;
        await note(`refused:${e.reason}`, lang);
        return refusal(`Error: permission denied (${e.reason})`, e.reason);
      }
      if (found?.protocol === "command") {
        await note("held-served", lang);
        return compileEnvelope(found);
      }
      if (found?.protocol === "legacy") {
        if (commandOnly) await note("refused:legacy-protocol", lang);
        return noFallback("Error: this key belongs to a legacy compile; send a new key", "legacy-protocol");
      }
      return undefined;
    };
    const canLookUp = !scopes && idempotencyKey && !anonymous;
    let checked = verdict;
    if (verdict.rest) {
      if (canLookUp) {
        const answered = await lookUp();
        if (answered !== undefined) return answered;
      }
      try {
        checked = await completeStages(verdict);
      } catch (e) {
        if (e instanceof PreflightRefused) return refusal(`Error: ${e.message}`, e.reason, e.category);
        if (!(e instanceof PreflightUnavailable)) throw e;
        return refusal(`Error: ${e.message}`, "preflight-unavailable");
      }
    }
    const undeclared = undeclaredStart(checked, declarations);
    if (undeclared) {
      if (canLookUp && !lookedUp) {
        const answered = await lookUp();
        if (answered !== undefined) return answered;
      }
      await note(`refused:${UNDECLARED_OPERATION_REASON}`, undeclared.lang);
      return refusal(undeclaredMessage(undeclared), UNDECLARED_OPERATION_REASON);
    }
    let ran;
    try {
      ran = await run(true);
    } catch (e) {
      if (!(e instanceof PolicyRefused)) throw e;
      await note(`refused:${e.reason}`, lang);
      return refusal(`Error: permission denied (${e.reason})`, e.reason);
    }
    if (ran.protocol !== "command") {
      // A key the legacy path holds (D2a): compiled as today, except a
      // command-only chain, which is refused.
      if (commandOnly) await note("refused:legacy-protocol", lang);
      return noFallback("Error: this key belongs to a legacy compile; send a new key", "legacy-protocol");
    }
    await note(ran.state?.status ?? "pending", lang);
    return compileEnvelope(ran);
  };
