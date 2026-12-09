// D-4 (docs/execution-observation-plan.md): nonblocking submission, inert
// until NONBLOCKING_COMMANDS=on. A caller opts in per request with command
// contract version 2 (routes/command.js). Policy then allocates the command
// with a recoverable dispatch intent in the same record, already due and
// owned by nobody (`dispatch: "deferred"`), and POST /command answers 202 with
// the handle and status URL before anything runs.
//
// Execution proceeds independently of the request:
//   - the wake hint below, after the answer is sent: it takes the command over
//     at the next generation and runs it;
//   - the sweeper (sweep.js), every minute, which takes over any due command
//     whose hint never ran (a crash between allocation and dispatch) or
//     stopped.
// Policy's lease fencing decides who owns it: every takeover names the
// generation it saw, so of any number of wake hints and sweeps exactly one
// owner wins, and the others are refused and skip it.

import { PolicyRefused } from "./policy-commands.js";
import { runWithoutDeadline } from "../deadline.js";

export const NONBLOCKING_COMMANDS_ENV = "NONBLOCKING_COMMANDS";
export const NONBLOCKING_VERSION = 2;

// Strict, as SERVICE_SCOPES is: absent, empty or "off" is off, "on" is on,
// and anything else stops startup.
export const parseNonblocking = (env = process.env) => {
  const value = env[NONBLOCKING_COMMANDS_ENV];
  if (value === undefined || value === "" || value === "off") return false;
  if (value === "on") return true;
  throw new Error(`${NONBLOCKING_COMMANDS_ENV} must be on or off`);
};

// What a deferred allocation leaves to a wake hint, or null when there is
// nothing to wake:
//   - a new command Policy deferred (it echoes `dispatch`): take it over;
//   - a new command an older Policy allocated inline, owned by this worker
//     with a live lease (no `dispatch` echoed): run it at its generation;
//   - a key that already held a pending command whose lease has expired:
//     take it over, as the synchronous path would have;
//   - anything else (finished, or pending under a live owner): nothing.
export const wakeTarget = (allocated, now = Date.now()) => {
  if (allocated?.protocol !== "command" || allocated.status !== "pending") return null;
  const { commandId, generation } = allocated;
  if (allocated.owned) return { commandId, generation, owned: true };
  if (allocated.leaseExpiresAt <= now) return { commandId, generation, owned: false };
  return null;
};

// The wake hint: `wake(target)` schedules one attempt after the current turn
// (so after the answer is sent) and resolves to "ran", "skipped" (another
// owner won) or "failed" (left for the sweeper). It never throws.
// The whole turn, takeover included, runs outside the submitting request's
// budget (deadline.js runWithoutDeadline): that request has been answered,
// and its deadline must not stop the work it handed off. Each outbound call
// keeps its own limit (POLICY_CALL_DEADLINE_MS), and the command keeps the
// admission deadline Policy stored for it. The installation and request-id
// contexts are kept, so its Policy calls carry the request's attestation and
// id.
/** @param {{ policy: any, run: (args: { commandId: string, generation: number }) => Promise<unknown>, worker: string, log?: (line: string) => void, defer?: (fn: () => void) => unknown }} deps */
export const buildWake = ({ policy, run, worker, log = line => console.log(line), defer = fn => setImmediate(fn) }) => target => new Promise(resolve => {
  defer(() => runWithoutDeadline(async () => {
    const { commandId } = target;
    let outcome;
    let reason = null;
    let generation = target.generation;
    try {
      if (!target.owned) generation = (await policy.lease({ commandId, worker, generation, takeOver: true })).generation;
      await run({ commandId, generation });
      outcome = "ran";
    } catch (e) {
      // Refused: another wake hint or a sweep owns it. Anything else: it
      // stays pending, and the sweeper continues it once its lease expires.
      outcome = e instanceof PolicyRefused ? "skipped" : "failed";
      reason = e instanceof PolicyRefused ? e.reason : null;
    }
    log(JSON.stringify({ event: "command-wake", commandId, generation, outcome, ...(reason ? { reason } : {}) }));
    resolve(outcome);
  }));
});
