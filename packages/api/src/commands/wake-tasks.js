// D-4's wake delivery (docs/m1-w6-service-worker-design.md §7; owner
// decision, 2026-12-09): an authenticated request through Cloud Tasks, not
// work after the answer. Inert: nothing here runs unless the WAKE_* settings
// are given, and NONBLOCKING_COMMANDS=on refuses to start without them
// (app.js), so a nonblocking submission is never left to an in-process hint
// Cloud Run may starve of CPU once the answer is sent.
//
//   - Enqueue, during the submission: once Policy has allocated the command
//     and its dispatch intent, POST /command (version 2) enqueues a task and
//     answers only after the enqueue call returns. The task's name is derived
//     from the command and generation, so a duplicate enqueue is a no-op. An
//     enqueue that fails is logged, and the answer is still sent: the
//     command is due, and the sweeper continues it (the fallback for a task
//     never delivered).
//   - Delivery: Cloud Tasks sends the task to this API's
//     POST /internal/commands/wake with an OIDC token for a dedicated invoker
//     identity (WAKE_INVOKER), never api-run@. The route verifies it as the
//     sweep route verifies the scheduler: the audience, and the caller.
//   - Execution: the route takes the command over at the generation the task
//     names and runs it, the request staying open for the turn, so Cloud Run
//     allocates its CPU. The turn is bounded (wakeTurn): a soft stop at
//     T - 90 s and a hard stop at T - 30 s, with T the request timeout.
//
// Lease fencing still decides ownership: a duplicate delivery, a retried task
// and a racing sweep name the same generation, and exactly one takeover wins.

import { createHash } from "node:crypto";
import { PolicyRefused } from "./policy-commands.js";
import { CLOUD_RUN_REQUEST_TIMEOUT_MS, runBounded, runWithDeadline, runWithoutDeadline, budgetedFetch, withinBudget } from "../deadline.js";

export const WAKE_SETTINGS = Object.freeze(["WAKE_QUEUE", "WAKE_URL", "WAKE_INVOKER", "WAKE_AUDIENCE"]);
export const WAKE_ROUTE = "/internal/commands/wake";
const QUEUE_RE = /^projects\/[a-z][a-z0-9-]{4,28}[a-z0-9]\/locations\/[a-z]+-[a-z]+[0-9]+\/queues\/[A-Za-z0-9-]{1,100}$/;
const SA_RE = /^[a-z][a-z0-9-]{4,28}[a-z0-9]@[a-z][a-z0-9-]{4,28}[a-z0-9]\.iam\.gserviceaccount\.com$/;
const COMMAND_ID_RE = /^c:[a-f0-9]{64}$/;

// T, the soft stop and the hard stop (owner decision 10, 2026-12-10).
export const WAKE_DISPATCH_DEADLINE_S = CLOUD_RUN_REQUEST_TIMEOUT_MS / 1000;
export const WAKE_SOFT_STOP_MS = CLOUD_RUN_REQUEST_TIMEOUT_MS - 90_000;
export const WAKE_HARD_STOP_MS = CLOUD_RUN_REQUEST_TIMEOUT_MS - 30_000;
// An enqueue never holds the submission longer than this, all of it: the
// access token, the call and its answer's body.
export const WAKE_ENQUEUE_DEADLINE_MS = 10_000;

// All four settings, or none (null). Some but not all, or a malformed one,
// stops startup: a half-configured delivery is never guessed at.
export const parseWakeConfig = (env = process.env) => {
  const given = WAKE_SETTINGS.filter(name => env[name] !== undefined && env[name] !== "");
  if (given.length === 0) return null;
  if (given.length !== WAKE_SETTINGS.length) throw new Error(`the wake queue needs all of ${WAKE_SETTINGS.join(", ")}`);
  const { WAKE_QUEUE: queue, WAKE_URL: url, WAKE_INVOKER: invoker, WAKE_AUDIENCE: audience } = env;
  if (!QUEUE_RE.test(queue)) throw new Error("WAKE_QUEUE must be projects/<project>/locations/<location>/queues/<queue>");
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    parsed = null;
  }
  if (!parsed || parsed.protocol !== "https:" || parsed.pathname !== WAKE_ROUTE || parsed.search || parsed.hash) throw new Error(`WAKE_URL must be an https URL of ${WAKE_ROUTE}`);
  if (!SA_RE.test(invoker)) throw new Error("WAKE_INVOKER must be a service account email");
  if (/^api-run@/.test(invoker)) throw new Error("WAKE_INVOKER must be the dedicated invoker, never api-run@");
  if (typeof audience !== "string" || !/^https:\/\//.test(audience)) throw new Error("WAKE_AUDIENCE must be an https audience");
  return { queue, url, invoker, audience };
};

// The wake delivery an API with commands starts with: the queue's settings,
// or null. NONBLOCKING_COMMANDS=on without them stops startup, so a deferred
// command is never left to an in-process hint after its answer.
export const wakeDeliveryFor = ({ env = process.env, nonblocking }) => {
  const config = parseWakeConfig(env);
  if (nonblocking && !config) throw new Error(`NONBLOCKING_COMMANDS=on needs the wake queue (${WAKE_SETTINGS.join(", ")})`);
  return config;
};

// The task's name: one per (command, generation), so enqueueing the same
// wake twice creates one task. A hash, not the ids themselves, keeps the
// names unsequential, as Cloud Tasks recommends.
export const wakeTaskName = (queue, { commandId, generation }) =>
  `${queue}/tasks/wake-${createHash("sha256").update(`${commandId}\n${generation}`, "utf8").digest("hex")}`;

// The Cloud Tasks request body for a wake.
export const wakeTask = ({ queue, url, invoker, audience }, target) => ({
  task: {
    name: wakeTaskName(queue, target),
    dispatchDeadline: `${WAKE_DISPATCH_DEADLINE_S}s`,
    httpRequest: {
      url,
      httpMethod: "POST",
      headers: { "Content-Type": "application/json" },
      body: Buffer.from(JSON.stringify({ commandId: target.commandId, generation: target.generation }), "utf8").toString("base64"),
      oidcToken: { serviceAccountEmail: invoker, audience },
    },
  },
});

// `enqueue(target)` -> "enqueued" | "exists" | "failed"; it never throws.
// `accessToken()`: the API's own token for Cloud Tasks (api-run@, which
// must be allowed to enqueue as the invoker). One deadline, `deadlineMs`
// (cut to what the submitting request has left), holds the token, the call
// and its body: whatever is still waited for at its end is abandoned, and
// the wake is left to the sweeper.
export const buildWakeEnqueuer = ({ config, accessToken, fetch: doFetch = fetch, log = line => console.log(line), deadlineMs = WAKE_ENQUEUE_DEADLINE_MS }) => {
  const call = budgetedFetch(doFetch, { capMs: deadlineMs });
  return async target => {
    let outcome;
    let status = null;
    try {
      ({ outcome, status } = await runBounded(deadlineMs, async () => {
        const token = await withinBudget(accessToken);
        // Raced against the deadline too, so a transport that ignores the
        // abort still can't hold the submission.
        const res = await withinBudget(() => call(`https://cloudtasks.googleapis.com/v2/${config.queue}/tasks`, {
          method: "POST",
          headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
          body: JSON.stringify(wakeTask(config, target)),
        }));
        // The body, read under the same deadline: a call isn't done until it is.
        await withinBudget(() => res.text());
        // 409: a task of this name exists (or did recently): this wake is
        // already queued, or was delivered.
        return { outcome: res.ok ? "enqueued" : res.status === 409 ? "exists" : "failed", status: res.status };
      }));
    } catch {
      outcome = "failed";
    }
    log(JSON.stringify({ event: "command-wake-enqueue", commandId: target.commandId, generation: target.generation, outcome, ...(status && outcome === "failed" ? { status } : {}) }));
    return outcome;
  };
};

// A bounded turn (§7): `softStopped()` once the soft stop has passed, when the
// worker binds no new effect, starts no new stage, takes over nothing and
// renews no lease; a call in flight may finish until the hard stop, when the
// route answers.
export const wakeTurn = ({ now = Date.now, softStopMs = WAKE_SOFT_STOP_MS } = {}) => {
  const start = now();
  return { softStopped: () => now() - start >= softStopMs };
};

// POST /internal/commands/wake: `authorized(req)` is the sweep's authorizer
// over the wake audience and invoker. Answers 200 when the turn ran, ended at
// the hard stop, or another owner holds the command (nothing for a retry to
// do); 503 when it couldn't (Cloud Tasks retries, and the sweeper continues
// it either way); 400 for a malformed body; 401 for any other caller.
export const buildWakeHandler = ({
  authorized, policy, run, worker, now = Date.now, softStopMs = WAKE_SOFT_STOP_MS, hardStopMs = WAKE_HARD_STOP_MS,
  setTimeout: later = setTimeout, clearTimeout: cancel = clearTimeout, log = line => console.log(line),
}) => async (req, res) => {
  if (!(await authorized(req))) {
    res.status(401).json({ status: "error", error: { code: 401, message: "not the wake invoker" }, data: null });
    return;
  }
  const { commandId, generation } = req.body ?? {};
  if (typeof commandId !== "string" || !COMMAND_ID_RE.test(commandId) || !Number.isInteger(generation) || generation < 1) {
    res.status(400).json({ status: "error", error: { code: 400, message: "a wake names a command id and a generation" }, data: null });
    return;
  }
  const turn = wakeTurn({ now, softStopMs });
  let owned = generation;
  // The turn's own budget, never the request's: each call it makes is cut at
  // the hard stop.
  const work = runWithoutDeadline(() => runWithDeadline(hardStopMs, async () => {
    try {
      owned = (await policy.lease({ commandId, worker, generation, takeOver: true })).generation;
    } catch (e) {
      if (e instanceof PolicyRefused) return { outcome: "skipped", reason: e.reason };
      return { outcome: "failed" };
    }
    try {
      const state = await run({ commandId, generation: owned, turn });
      return { outcome: state?.resume && turn.softStopped() ? "turn-ended" : "ran", status: state?.status ?? null };
    } catch {
      return { outcome: "failed" };
    }
  }));
  let timer;
  const hardStop = new Promise(resolve => { timer = later(() => resolve({ outcome: "hard-stop" }), hardStopMs); });
  const result = await Promise.race([work, hardStop]);
  cancel(timer);
  // A call still in flight at the hard stop: answered without waiting. Its
  // lease lapses at the expiry Policy recorded (no renewal is sent past the
  // soft stop), and the sweeper takes over once that has passed. A late
  // result can't overwrite a new owner's (lease fencing).
  if (result.outcome === "hard-stop") work.then(late => log(JSON.stringify({ event: "command-wake-late", commandId, generation: owned, outcome: late.outcome })));
  log(JSON.stringify({ event: "command-wake", commandId, generation: owned, outcome: result.outcome, ...(result.reason ? { reason: result.reason } : {}) }));
  res.status(result.outcome === "failed" ? 503 : 200).json({ status: "success", data: { commandId, generation: owned, outcome: result.outcome }, error: null });
};
