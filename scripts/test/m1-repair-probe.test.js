import { test } from "node:test";
import assert from "node:assert/strict";
import * as fsp from "node:fs/promises";
import { readFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  NARROWED, DRIVE_DROPPED, freshSaveKey, isSaveKey, commandIdFor, driveEnv, driveProblems,
  pauseProblems, narrowedFor, restoreAndConfirm, requestEnded, Interrupted, originalProblems, repairProblems, recoveryPlan, PAUSE_MS,
  readerIamProblems, readerReads, runSteps, roleDescribeArgs, policyVersionProblems, POLICY_COMMIT, writeStateAtomically, readState, probeEnvOptions, originalTask, originalSource, SAVE_STEPS,
} from "../lib/m1-repair-probe.js";
import { createCanaryEnv } from "../lib/canary-env.js";
import { auditByOperation } from "../lib/b6-drive-checks.js";

const PROD = {
  POLICY_URL: "https://policy-x.a.run.app",
  BASE_URL_L0176: "https://l0176r-x.a.run.app",
  COMMANDS_L0176: "on",
  REPAIR_L0176: "on",
  SWEEP_AUDIENCE: "https://api-x.a.run.app/internal/commands/sweep",
  SWEEP_CALLERS: "command-sweeper@graffiticode.iam.gserviceaccount.com",
};
const KEY = `save:${"a".repeat(64)}`;
const ID = commandIdFor("u1", KEY);
const OPERATOR = "op@example.com";
const RUNTIME = "api-run@graffiticode.iam.gserviceaccount.com";
const IMAGE_REPO = "us-central1-docker.pkg.dev/graffiticode/services/api-m1-probe";
const DIGEST = `sha256:${"d".repeat(64)}`;
const RELEASE = "api-m1-probe-rmxj00000-abc123";
const SECRETS = { INSTALLATION_REGISTRY: "installation-registry:2", EDGE_AUTH_SECRET: "edge-auth-secret:1" };
// What the deploy CLI writes on every release (release.js deployArgs).
const MANAGED = { GC_RELEASE: RELEASE, GC_IMAGE_DIGEST: DIGEST, PINNED_SECRETS: JSON.stringify({ EDGE_AUTH_SECRET: "edge-auth-secret:1", INSTALLATION_REGISTRY: "installation-registry:2" }) };
const planned = () => ({
  described: {
    env: { ...driveEnv({ productionEnv: PROD, commandId: ID }), ...MANAGED },
    secretMounts: { ...SECRETS },
    image: `${IMAGE_REPO}@${DIGEST}`,
    release: RELEASE,
    serviceAccount: RUNTIME,
    sourceCommit: "abc",
    allowUnauthenticated: false,
    timeoutSeconds: 300,
    maxInstances: 1,
  },
  invokers: [`user:${OPERATOR}`],
  productionEnv: PROD,
  config: { image: IMAGE_REPO, secrets: SECRETS },
  commandId: ID,
  sourceCommit: "abc",
  runtimeAccount: RUNTIME,
  operator: OPERATOR,
});

test("a fresh key is a console-form save key, attempt 1, and its command id is Policy's", () => {
  const key = freshSaveKey();
  assert.ok(isSaveKey(key));
  assert.notEqual(freshSaveKey(), key);
  assert.equal(isSaveKey(`${KEY}:2`), false);
  assert.match(commandIdFor("u1", KEY), /^c:[0-9a-f]{64}$/);
});

test("the drive's settings: production's targets, no sweeper, flags off, only its own target fault", () => {
  const env = driveEnv({ productionEnv: { ...PROD, NONBLOCKING_COMMANDS: "on", SAVE_HEADS: "on", API_COMMAND_FAULTS: "exit-after-write" }, commandId: ID });
  assert.equal(env.POLICY_URL, PROD.POLICY_URL);
  assert.equal(env.BASE_URL_L0176, PROD.BASE_URL_L0176);
  for (const k of DRIVE_DROPPED) assert.equal(k in env, false, k);
  assert.deepEqual(JSON.parse(env.API_COMMAND_FAULT_TARGETS), { [ID]: "pause-after-session" });
  assert.equal(env.API_COMMAND_FAULT_PAUSE_MS, String(PAUSE_MS));
  assert.equal(env.API_COMMAND_FAULT_PRINCIPALS, "995cc0bc98105563168b7fbee7b1e59a4256331c");
  assert.equal(driveEnv({ productionEnv: { ...PROD, API_COMMAND_FAULT_PRINCIPALS: "someone" }, commandId: ID }).API_COMMAND_FAULT_PRINCIPALS, "995cc0bc98105563168b7fbee7b1e59a4256331c");
});

test("the drive is refused unless it is exactly the plan", () => {
  assert.deepEqual(driveProblems(planned()), []);
  assert.deepEqual(driveProblems({ ...planned(), invokers: [`user:${OPERATOR}`, "serviceAccount:deploy-smoke@graffiticode.iam.gserviceaccount.com"] }), []);
  const p = planned();
  assert.deepEqual(driveProblems({ ...p, described: null }), ["api-m1-probe doesn't exist"]);
  const bad = (change, match) => {
    const q = planned();
    change(q);
    assert.ok(driveProblems(q).some(x => x.includes(match)), `${match}: ${JSON.stringify(driveProblems(q))}`);
  };
  bad(q => { q.described.env.SWEEP_CALLERS = "x"; }, "SWEEP_CALLERS is set");
  bad(q => { q.described.env.NONBLOCKING_COMMANDS = "on"; }, "NONBLOCKING_COMMANDS is set");
  bad(q => { q.described.env.POLICY_URL = "https://policy-staging"; }, "POLICY_URL");
  bad(q => { q.described.env.API_COMMAND_FAULT_TARGETS = JSON.stringify({ [commandIdFor("u1", `save:${"b".repeat(64)}`)]: "pause-after-session" }); }, "API_COMMAND_FAULT_TARGETS");
  bad(q => { q.described.env.EXTRA = "1"; }, "EXTRA is set but isn't in the plan");
  bad(q => { q.described.env.API_COMMAND_FAULT_PRINCIPALS = "995cc0bc98105563168b7fbee7b1e59a4256331c,other"; }, "API_COMMAND_FAULT_PRINCIPALS");
  bad(q => { q.described.env.API_COMMAND_FAULT_PAUSE_MS = "30000"; }, "isn't in");
  bad(q => { q.described.serviceAccount = "other@x"; }, "runs as");
  bad(q => { q.described.sourceCommit = "def"; }, "built from");
  bad(q => { q.described.allowUnauthenticated = true; }, "unauthenticated");
  bad(q => { q.invokers = [`user:${OPERATOR}`, "user:someone@example.com"]; }, "invokers beyond");
  bad(q => { q.described.timeoutSeconds = 60; }, "request timeout");
  bad(q => { q.invokers = []; }, "isn't a named invoker");
  bad(q => { q.described.maxInstances = 3; }, "max instances");
});

test("a drive the deploy CLI released passes: its managed values are checked against the release and its mounts", () => {
  assert.deepEqual(driveProblems(planned()), []);
  const bad = (change, match) => {
    const q = planned();
    change(q);
    assert.ok(driveProblems(q).some(x => x.includes(match)), `${match}: ${JSON.stringify(driveProblems(q))}`);
  };
  bad(q => { q.described.env.GC_RELEASE = "api-m1-probe-other"; }, "GC_RELEASE is");
  bad(q => { delete q.described.env.GC_RELEASE; }, "GC_RELEASE is null");
  bad(q => { q.described.release = null; }, "no gc-release label");
  bad(q => { q.described.env.GC_IMAGE_DIGEST = `sha256:${"e".repeat(64)}`; }, "GC_IMAGE_DIGEST is");
  bad(q => { q.described.image = `${IMAGE_REPO}:latest`; }, "not by digest");
  bad(q => { q.described.image = `us-central1-docker.pkg.dev/graffiticode/services/api@${DIGEST}`; }, "not from");
  bad(q => { q.described.env.PINNED_SECRETS = "{}"; }, "PINNED_SECRETS is");
  bad(q => { delete q.described.env.PINNED_SECRETS; }, "PINNED_SECRETS is null");
  bad(q => { q.described.secretMounts.EDGE_AUTH_SECRET = "edge-auth-secret:2"; }, "mounts EDGE_AUTH_SECRET from edge-auth-secret:2");
  bad(q => { delete q.described.secretMounts.INSTALLATION_REGISTRY; }, "mounts INSTALLATION_REGISTRY from no secret");
  bad(q => { q.described.secretMounts.CANARY_KEY = "canary-api-key:1"; }, "mounts CANARY_KEY, which deploy.json doesn't pin");
});

test("the narrowing counts only when verified with the margin left in the pause", () => {
  const pausedAt = "2026-12-11T10:00:00.000Z";
  assert.deepEqual(pauseProblems({ pausedAt, narrowVerifiedAt: "2026-12-11T10:00:20.000Z", pauseMs: 90_000 }), []);
  assert.match(pauseProblems({ pausedAt, narrowVerifiedAt: "2026-12-11T10:01:15.000Z", pauseMs: 90_000 })[0], /15000 ms of the pause left/);
  assert.deepEqual(pauseProblems({ pausedAt: null, narrowVerifiedAt: "x", pauseMs: 90_000 }), ["the drive never logged its pause"]);
});

// Policy's owner-permissions, as a server. A PUT commits `delay` ms after it
// is sent and its request ends then (`ended`, what Policy's request log
// shows); the answer is `status`, sent then. `lose` makes the client see no
// answer at once while the commit still lands later; `answer` overrides the
// status the client sees (a front-end 504 while the handler runs on).
const policyServer = initial => {
  let value = initial;
  const events = [];
  const ended = new Set();
  const label = v => (JSON.stringify(v) === JSON.stringify(NARROWED) ? "narrow" : "restore");
  const put = ({ delay = 0, lose = false, answer = null, status = 200 } = {}) => async (v, { trace } = {}) => {
    events.push(`${label(v)}:sent`);
    const commit = new Promise(resolve => setTimeout(() => {
      if (status === 200) {
        value = structuredClone(v);
        events.push(`${label(v)}:committed`);
      }
      ended.add(trace);
      resolve();
    }, delay));
    if (lose) throw new Error("socket hang up");
    if (answer !== null) return { status: answer };
    await commit;
    return { status };
  };
  return {
    events,
    ended,
    read: async () => structuredClone(value),
    put,
    // What restoreAndConfirm's `settle` reads: the writes whose request hasn't ended.
    settle: async open => open.filter(w => !ended.has(w.trace)),
  };
};
const tick = ms => new Promise(resolve => setTimeout(resolve, ms));
const FAST = { pollMs: 5, watchMs: 2000 };
const route = (server, narrow, restore = server.put()) => (v, o) => (JSON.stringify(v) === JSON.stringify(NARROWED) ? narrow(v, o) : restore(v, o));
const persisted = () => {
  const phases = [];
  return { phases, persist: async p => phases.push(structuredClone(p)) };
};

test("narrows, runs, and restores exactly; the saved permissions are persisted before anything changes", async () => {
  const server = policyServer(null);
  const p = persisted();
  const seen = [];
  const { saved, outcome } = await narrowedFor({ read: server.read, write: server.put(), persist: p.persist, settle: server.settle, ...FAST, during: async () => { seen.push(await server.read()); return "ran"; } });
  assert.equal(saved, null);
  assert.equal(outcome, "ran");
  assert.deepEqual(seen, [NARROWED]);
  assert.deepEqual(server.events, ["narrow:sent", "narrow:committed", "restore:sent", "restore:committed"]);
  // Before the send (the write entered), after its answer (cleared), then the restore.
  assert.deepEqual(p.phases.map(x => x.phase), ["narrowing", "narrowing", "narrowing", "restored"]);
  assert.equal(p.phases[0].saved, null);
  assert.equal(await server.read(), null);
});

test("restores when the probe fails, and rethrows the probe's failure", async () => {
  const saved = [{ lang: "0176", fn: "init" }, { lang: "0176", fn: "save-to-itembank" }];
  const server = policyServer(saved);
  const p = persisted();
  await assert.rejects(narrowedFor({ read: server.read, write: server.put(), persist: p.persist, settle: server.settle, ...FAST, during: async () => { throw new Error("the drive answered 500"); } }), /the drive answered 500/);
  assert.deepEqual(await server.read(), saved);
  // Before the send (the write entered), after its answer (cleared), then the restore.
  assert.deepEqual(p.phases.map(x => x.phase), ["narrowing", "narrowing", "narrowing", "restored"]);
});

test("a narrowing Policy refuses (4xx) is definite: nothing open, restored at once, and the probe never runs", async () => {
  const server = policyServer(null);
  const p = persisted();
  let ran = false;
  await assert.rejects(narrowedFor({ read: server.read, write: route(server, server.put({ status: 403 })), persist: p.persist, settle: server.settle, ...FAST, during: async () => { ran = true; } }), /refused: 403/);
  assert.equal(ran, false);
  assert.deepEqual(p.phases.map(x => [x.phase, x.ambiguous.length]), [["narrowing", 0], ["narrowing", 1], ["narrowing", 0], ["restored", 0]]);
});

test("restores when the narrowing doesn't read back, and never runs the probe", async () => {
  let value = null;
  let ran = false;
  const write = async v => {
    value = v === null ? null : [{ lang: "0176", fn: "save-to-itembank" }];
    return { status: 200 };
  };
  await assert.rejects(narrowedFor({ read: async () => value, write, persist: async () => {}, ...FAST, during: async () => { ran = true; } }), /reads back/);
  assert.equal(ran, false);
  assert.equal(value, null);
});

test("retries the restore, and says so loudly when it can't, leaving recover's step in the state", async () => {
  const server = policyServer(null);
  let failures = 2;
  const flaky = server.put();
  const write = async (v, o) => {
    if (v === null && failures-- > 0) throw new Error("503");
    return flaky(v, o);
  };
  await narrowedFor({ read: server.read, write, persist: async () => {}, settle: server.settle, ...FAST, during: async () => "ok" });
  assert.equal(await server.read(), null);

  const t = policyServer(null);
  const p = persisted();
  const broken = async (v, o) => (v === null ? { status: 500 } : t.put()(v, o));
  await assert.rejects(narrowedFor({ read: t.read, write: broken, persist: p.persist, settle: t.settle, ...FAST, during: async () => "ok" }), /NOT restored.*recover/);
  assert.deepEqual(p.phases.map(x => x.phase), ["narrowing", "narrowing", "narrowing", "restore-failed"]);
  assert.deepEqual(recoveryPlan({ permissions: p.phases.at(-1) }), [{ act: "restore-permissions", to: null, open: [] }]);
});

test("interrupted while the narrowing is in flight: it settles first, then the one restore, and nothing narrows after it", async () => {
  const saved = [{ lang: "0176", fn: "init" }, { lang: "0176", fn: "save-to-itembank" }];
  const server = policyServer(saved);
  const ac = new AbortController();
  const p = persisted();
  let ran = false;
  const run = narrowedFor({ read: server.read, write: route(server, server.put({ delay: 50 })), persist: p.persist, signal: ac.signal, settle: server.settle, ...FAST, during: async () => { ran = true; } });
  await tick(10);
  // The signal arrives while the narrowing's request is in flight.
  assert.deepEqual(server.events, ["narrow:sent"]);
  ac.abort("SIGINT");
  await assert.rejects(run, e => e instanceof Interrupted && /SIGINT/.test(e.message));
  assert.equal(ran, false);
  // The narrowing committed before the restore was sent: the restore is last.
  assert.deepEqual(server.events, ["narrow:sent", "narrow:committed", "restore:sent", "restore:committed"]);
  assert.deepEqual(await server.read(), saved);
  await tick(80);
  assert.deepEqual(await server.read(), saved, "nothing narrows after the restore");
  // Before the send (the write entered), after its answer (cleared), then the restore.
  assert.deepEqual(p.phases.map(x => x.phase), ["narrowing", "narrowing", "narrowing", "restored"]);
});

// The review's reproduction: a narrowing whose answer is lost commits well
// after any fixed recheck. Restoration must stay unconfirmed until its
// request ended, and "restored" must never be recorded before that.
test("a lost narrowing that lands long after the restore: never 'restored' before it can no longer land, and restored after it", async () => {
  const server = policyServer(null);
  const recorded = [];
  const persist = async p => recorded.push({ phase: p.phase, value: await server.read(), events: [...server.events], open: p.ambiguous.map(w => w.trace) });
  const logs = [];
  await assert.rejects(
    narrowedFor({ read: server.read, write: route(server, server.put({ delay: 300, lose: true })), persist, settle: server.settle, pollMs: 10, watchMs: 2000, during: async () => "never", log: l => logs.push(l) }),
    /socket hang up/,
  );
  // The first restore was read back long before the narrowing landed (30
  // polls of 10 ms, far past any one recheck), then it landed, then the
  // watch restored again; only after the request ended is it confirmed.
  const landed = server.events.indexOf("narrow:committed");
  assert.ok(landed > server.events.indexOf("restore:committed"), JSON.stringify(server.events));
  assert.equal(server.events.at(-1), "restore:committed");
  assert.ok(server.events.lastIndexOf("restore:sent") > landed);
  assert.equal(await server.read(), null);
  const restoredAt = recorded.findIndex(r => r.phase === "restored");
  assert.ok(restoredAt > 0);
  assert.ok(recorded[restoredAt].events.includes("narrow:committed"), "'restored' is recorded only after the narrowing landed");
  assert.deepEqual(recorded[restoredAt].open, []);
  assert.ok(recorded.slice(0, restoredAt).every(r => r.phase === "narrowing"));
  assert.equal(recorded[1].open.length, 1, "the ambiguous write is in the state as soon as it happens");
  assert.ok(logs.some(l => l.includes("a late write landed; restoring again")), JSON.stringify(logs));
  await tick(50);
  assert.equal(await server.read(), null);
});

test("a narrowing answered by the front end (504) while its handler runs on is ambiguous too", async () => {
  const server = policyServer(null);
  const p = persisted();
  await assert.rejects(narrowedFor({ read: server.read, write: route(server, server.put({ delay: 100, answer: 504 })), persist: p.persist, settle: server.settle, pollMs: 10, watchMs: 2000, during: async () => "x" }), /unknown: 504/);
  assert.ok(server.events.indexOf("narrow:committed") > server.events.indexOf("restore:committed"));
  assert.equal(await server.read(), null);
  assert.equal(p.phases.at(-1).phase, "restored");
});

test("still open when the watch ends: 'restore-unconfirmed', and recover confirms only once the request ended", async () => {
  const server = policyServer(null);
  const p = persisted();
  await assert.rejects(
    narrowedFor({ read: server.read, write: route(server, server.put({ delay: 200, lose: true })), persist: p.persist, settle: server.settle, pollMs: 10, watchMs: 60, during: async () => "x" }),
    e => /NOT confirmed/.test(e.message) && /socket hang up/.test(e.cause?.message),
  );
  const last = p.phases.at(-1);
  assert.equal(last.phase, "restore-unconfirmed");
  assert.equal(last.ambiguous.length, 1);
  const [step] = recoveryPlan({ permissions: last });
  assert.equal(step.act, "restore-permissions");
  assert.deepEqual(step.open.map(w => w.trace), last.ambiguous.map(w => w.trace));
  // The narrowing lands after the run gave up; recover, later, restores and
  // confirms because the request has now ended.
  await tick(250);
  assert.deepEqual(await server.read(), NARROWED);
  const result = await restoreAndConfirm({ read: server.read, write: server.put(), saved: step.to, pending: step.open, settle: server.settle, pollMs: 5, watchMs: 1000 });
  assert.deepEqual(result, { restored: true, confirmed: true, open: [] });
  assert.equal(await server.read(), null);
});

// The second review's reproduction: the helper dies after sending the
// narrowing and before any answer. Whatever it persisted last is all recover
// has; the narrowing commits later.
test("a crash before the narrowing's answer: the write is in the state before it is sent, and recover confirms only after it ended", async () => {
  const server = policyServer(null);
  const snapshots = [];
  let sentWith = null;
  // The narrowing's request reaches Policy, which commits 150 ms later; the
  // helper never sees an answer (it has crashed: this promise never settles).
  const crashing = async (v, o) => {
    sentWith = structuredClone(snapshots.at(-1));
    server.put({ delay: 150, lose: true })(v, o).catch(() => {});
    return new Promise(() => {});
  };
  narrowedFor({ read: server.read, write: route(server, crashing), persist: async p => snapshots.push(structuredClone(p)), settle: server.settle, ...FAST, during: async () => "never" });
  await tick(20);
  // What the state file held when the write was sent: its trace and intent.
  assert.equal(sentWith.phase, "narrowing");
  assert.equal(sentWith.ambiguous.length, 1);
  assert.deepEqual(sentWith.ambiguous[0].permissions, NARROWED);
  assert.match(sentWith.ambiguous[0].trace, /^[0-9a-f]{32}$/);
  const crashed = snapshots.at(-1);
  assert.deepEqual(crashed, sentWith, "nothing was persisted after the send: the crash state");
  // Recover from the crash state, before the narrowing has landed.
  const [step] = recoveryPlan({ permissions: crashed });
  assert.deepEqual(step.open.map(w => w.trace), [crashed.ambiguous[0].trace]);
  const logs = [];
  const result = await restoreAndConfirm({ read: server.read, write: server.put(), saved: step.to, pending: step.open, settle: server.settle, pollMs: 10, watchMs: 2000, log: l => logs.push(l) });
  // It didn't confirm on the first read-back: it waited for the request to
  // end, saw the narrowing land, and restored again.
  assert.deepEqual(result, { restored: true, confirmed: true, open: [] });
  assert.ok(server.events.indexOf("narrow:committed") > server.events.indexOf("restore:committed"), JSON.stringify(server.events));
  assert.equal(server.events.at(-1), "restore:committed");
  assert.ok(logs.some(l => l.includes("a late write landed")), JSON.stringify(logs));
  assert.equal(await server.read(), null);
  await tick(50);
  assert.equal(await server.read(), null);
});

test("a crash state whose write never ends stays unconfirmed, and an answered write leaves nothing open", async () => {
  const server = policyServer(null);
  // Recorded, never sent (or never ended): nothing can prove it won't land.
  const neverSent = { trace: "f".repeat(32), sentAt: "2026-12-11T00:00:00Z", permissions: NARROWED, why: "sent; no answer yet" };
  const result = await restoreAndConfirm({ read: server.read, write: server.put(), saved: null, pending: [neverSent], settle: server.settle, pollMs: 5, watchMs: 40 });
  assert.equal(result.confirmed, false);
  assert.equal(result.restored, true);
  assert.deepEqual(result.open, [neverSent]);
  // A definite answer clears the entry it was persisted under.
  const p = persisted();
  await narrowedFor({ read: server.read, write: server.put(), persist: p.persist, settle: server.settle, ...FAST, during: async () => "ok" });
  assert.deepEqual(p.phases.map(x => [x.phase, x.ambiguous.length]), [["narrowing", 0], ["narrowing", 1], ["narrowing", 0], ["restored", 0]]);
});

test("Policy's version: every serving revision must contain #599's merge, whatever release-check requires", () => {
  assert.equal(POLICY_COMMIT, "3679c47f");
  const contains = c => ({ e15f7880: true, "55e1e219": true, "4be1e8e1": false }[c] ?? null);
  assert.deepEqual(policyVersionProblems({ serving: [{ revision: "policy-rmxj59qp5-bae77c", percent: 100, commit: "e15f7880" }], contains }), []);
  assert.deepEqual(policyVersionProblems({ serving: [{ revision: "a", percent: 90, commit: "e15f7880" }, { revision: "b", percent: 0, commit: "4be1e8e1" }], contains }), [], "a revision with no traffic isn't serving");
  assert.match(policyVersionProblems({ serving: [{ revision: "a", percent: 90, commit: "e15f7880" }, { revision: "b", percent: 10, commit: "4be1e8e1" }], contains })[0], /b \(10%\) at 4be1e8e1 doesn't contain 3679c47f/);
  assert.match(policyVersionProblems({ serving: [{ revision: "a", percent: 100, commit: null }], contains })[0], /no commit-sha label/);
  assert.match(policyVersionProblems({ serving: [{ revision: "a", percent: 100, commit: "0000000" }], contains })[0], /can't tell/);
  assert.deepEqual(policyVersionProblems({ serving: [], contains }), ["Policy serves no revision"]);
});

test("a request's end is proven only by a status the handler answered", () => {
  for (const status of [200, 400, 403, 404, 409, 500]) assert.equal(requestEnded([{ httpRequest: { status } }]), true, String(status));
  for (const entries of [[], null, [{ httpRequest: { status: 504 } }], [{ httpRequest: { status: 503 } }], [{ httpRequest: { status: 502 } }], [{ httpRequest: {} }], [{}]]) {
    assert.equal(requestEnded(entries), false, JSON.stringify(entries));
  }
});

test("interrupted while waiting on the drive: stops waiting, restores, and reports the interruption", async () => {
  const server = policyServer(null);
  const ac = new AbortController();
  const p = persisted();
  const run = narrowedFor({ read: server.read, write: server.put(), persist: p.persist, signal: ac.signal, settle: server.settle, ...FAST, during: () => new Promise(() => {}) });
  await tick(10);
  assert.deepEqual(await server.read(), NARROWED);
  ac.abort("SIGTERM");
  await assert.rejects(run, Interrupted);
  assert.equal(await server.read(), null);
  // Before the send (the write entered), after its answer (cleared), then the restore.
  assert.deepEqual(p.phases.map(x => x.phase), ["narrowing", "narrowing", "narrowing", "restored"]);
});

test("interrupted before narrowing: nothing is read or written", async () => {
  const server = policyServer(null);
  const ac = new AbortController();
  ac.abort("SIGINT");
  await assert.rejects(narrowedFor({ read: server.read, write: server.put(), persist: async () => { throw new Error("no persist expected"); }, signal: ac.signal, during: async () => {} }), Interrupted);
  assert.deepEqual(server.events, []);
});

test("the state file is replaced atomically: a crash mid-write leaves the last complete record", async () => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "m1-probe-state-"));
  const file = path.join(dir, "sub", "state.json");
  assert.deepEqual(await readState(file, fsp), {});
  const narrowing = { key: KEY, permissions: { saved: null, phase: "narrowing", ambiguous: [] } };
  await writeStateAtomically(file, narrowing, fsp, path.dirname);
  assert.deepEqual(await readState(file, fsp), narrowing);
  // A crash during the next write: half the text reaches the temporary file.
  const torn = {
    ...fsp,
    open: async (f, flags, mode) => {
      const h = await fsp.open(f, flags, mode);
      if (flags !== "w") return h;
      return { writeFile: async text => { await h.writeFile(text.slice(0, 20)); throw new Error("killed"); }, sync: () => h.sync(), close: () => h.close() };
    },
  };
  await assert.rejects(writeStateAtomically(file, { ...narrowing, permissions: { ...narrowing.permissions, phase: "restored" } }, torn, path.dirname), /killed/);
  assert.deepEqual(await readState(file, fsp), narrowing, "the last complete record survives");
  // Or the rename never happens.
  const noRename = { ...fsp, rename: async () => { throw new Error("killed before rename"); } };
  await assert.rejects(writeStateAtomically(file, { other: 1 }, noRename, path.dirname), /before rename/);
  assert.deepEqual(await readState(file, fsp), narrowing);
  assert.deepEqual((await fsp.readdir(path.dirname(file))).sort(), ["state.json"], "no temporary file is left");
  // A torn file is never taken for a fresh state.
  await fsp.writeFile(file, "{\"key\": \"save:");
  await assert.rejects(readState(file, fsp), /doesn't parse.*recovery record/);
  await fsp.rm(dir, { recursive: true });
});

test("recovery lists what an interrupted run left, and nothing once it is clean", () => {
  assert.deepEqual(recoveryPlan({ permissions: { saved: null, phase: "narrowing" }, drive: { created: true }, grants: [{ role: "r", member: "m", removed: false }] }), [
    { act: "restore-permissions", to: null, open: [] },
    { act: "delete-service", service: "api-m1-probe" },
    { act: "remove-grant", grant: { role: "r", member: "m", removed: false } },
  ]);
  assert.deepEqual(recoveryPlan({ permissions: { saved: null, phase: "restored" }, drive: { created: true, deleted: true }, grants: [{ removed: true }] }), []);
});

const OPID = "inv-1/s0/n1.0";
const REPAIR_OPID = "inv-2/s0/n1.0";
const audit = entries => new Map(Object.entries(entries));
const NONE = { claims: 0, replays: 0, dispatches: {} };

// The production run of 2026-12-11, as recorded (fixtures/): the evidence
// the check must accept. The helper's earlier check read `refusals`, where
// Policy never records a mint refusal (settleRefusal writes the outcome), and
// rejected this run: a false negative.
const RUN = JSON.parse(readFileSync(new URL("./fixtures/m1-probe-run-2026-12-11.json", import.meta.url), "utf8"));
const runOriginal = () => ({
  state: RUN.original.state,
  outcomes: structuredClone(RUN.original.outcomes),
  refusals: structuredClone(RUN.original.refusals),
  ledger: RUN.original.ledgerBeforeRepair,
  audit: auditByOperation(RUN.brokerSecurityAudit, [RUN.original.opid, RUN.repair.opid]),
  opid: RUN.original.opid,
});

test("the recorded production run: the original's refusal is its final policy-refusal outcome, and the check accepts it", () => {
  // What the run recorded: refused at its mint, final, generation 1, with no bind refusal and nothing at Broker.
  assert.deepEqual(RUN.original.refusals, []);
  assert.deepEqual(RUN.original.outcomes.map(o => [o.outcome, o.source, o.reason, o.final, o.receipt, o.generation]), [["failed", "policy-refusal", "not-granted", true, null, 1]]);
  assert.equal(RUN.brokerSecurityAuditUnderOriginalInvocation, 0);
  assert.deepEqual(RUN.helperVerdictAtRun.problems, ["no not-granted refusal ([])"], "the false negative, as the run reported it");
  assert.deepEqual(originalProblems(runOriginal()), []);
});

test("the recorded production run: the repair is admitted on the original, writes once, and its key again adds nothing", () => {
  const audit = auditByOperation(RUN.brokerSecurityAudit, [RUN.original.opid, RUN.repair.opid]);
  assert.deepEqual(audit.get(RUN.repair.opid), { claims: 1, replays: 0, dispatches: { questions: 1, items: 1 } });
  assert.deepEqual(audit.get(RUN.original.opid), NONE);
  assert.deepEqual(repairProblems({
    original: { admittedRepairs: RUN.original.admittedRepairs },
    repairId: RUN.repair.commandId,
    repairState: RUN.repair.state,
    ledger: RUN.original.ledgerAfterRepair,
    audit,
    originalOpid: RUN.original.opid,
    repairOpid: RUN.repair.opid,
    retry: { commandId: RUN.repair.retryCommandId, audit },
  }), []);
});

test("the original's check refuses every other way the recorded failure could have gone", () => {
  const bad = (change, match) => {
    const q = runOriginal();
    change(q);
    assert.ok(originalProblems(q).some(p => p.includes(match)), `${match}: ${JSON.stringify(originalProblems(q))}`);
  };
  bad(q => { q.state = { status: "completed" }; }, "status completed");
  bad(q => { q.outcomes[0].source = "receipt"; q.outcomes[0].receipt = "inv/s0/x"; }, "source is receipt");
  bad(q => { q.outcomes[0].receipt = "inv/s0/x"; }, "has a receipt");
  // The narrowing before the session: the mint refuses fn-not-in-session.
  bad(q => { q.outcomes[0].reason = "fn-not-in-session"; }, "reason is fn-not-in-session");
  bad(q => { q.outcomes[0].final = false; }, "isn't final");
  bad(q => { q.outcomes[0].outcome = "completed"; }, "is completed, not failed");
  // A takeover's settlement isn't the probe's.
  bad(q => { q.outcomes[0].generation = 2; }, "generation 2");
  // Refused at bind: never reached its mint.
  bad(q => { q.refusals = [{ reason: "intent-not-admitted" }]; }, "refused at bind");
  bad(q => { q.outcomes = []; }, "0 outcomes");
  bad(q => { q.outcomes.push({ ...q.outcomes[0], occurrenceId: "x:other" }); }, "2 outcomes");
  bad(q => { q.ledger = [{ status: "failed" }]; }, "ledger entries");
  bad(q => { q.audit = auditByOperation([{ jsonPayload: { opid: RUN.original.opid, event: "execute-step", purpose: "dispatch", step: "questions" } }], [RUN.original.opid]); }, "Broker shows");
  bad(q => { q.audit = auditByOperation([{ jsonPayload: { opid: RUN.original.opid, event: "execute", outcome: "replayed" } }], [RUN.original.opid]); }, "1 replays");
  bad(q => { q.audit = new Map(); }, "no audit read");
});

test("the repair must be admitted on the original, complete, write once, and its key again write nothing", () => {
  const ONE = { claims: 1, replays: 0, dispatches: { questions: 1, items: 1 } };
  const before = audit({ [OPID]: NONE, [REPAIR_OPID]: ONE });
  const good = {
    original: { admittedRepairs: ["c:r"] },
    repairId: "c:r",
    repairState: { status: "completed" },
    ledger: [{ occurrenceId: "n1.0", status: "completed", repairId: "c:r" }],
    audit: before,
    originalOpid: OPID,
    repairOpid: REPAIR_OPID,
    retry: { commandId: "c:r", audit: audit({ [OPID]: NONE, [REPAIR_OPID]: { ...ONE, replays: 1 } }) },
  };
  assert.deepEqual(SAVE_STEPS, ["questions", "items"]);
  assert.deepEqual(repairProblems(good), []);
  assert.ok(repairProblems({ ...good, original: { admittedRepairs: null } }).some(p => p.includes("admittedRepairs")));
  assert.ok(repairProblems({ ...good, audit: audit({ [OPID]: NONE, [REPAIR_OPID]: { ...ONE, claims: 2 } }) }).some(p => p.includes("2 claims")));
  assert.ok(repairProblems({ ...good, audit: audit({ [OPID]: ONE, [REPAIR_OPID]: ONE }) }).some(p => p.includes("under the original's")));
  assert.ok(repairProblems({ ...good, retry: { ...good.retry, commandId: "c:other" } }).some(p => p.includes("again answered")));
  assert.ok(repairProblems({ ...good, ledger: [] }).some(p => p.includes("ledger")));
  assert.ok(repairProblems({ ...good, retry: null }).some(p => p.includes("wasn't sent again")));
});

test("one claim with a step dispatched twice, a step missing or another step is not one write", () => {
  const judge = dispatches => {
    const a = audit({ [OPID]: NONE, [REPAIR_OPID]: { claims: 1, replays: 0, dispatches } });
    return repairProblems({
      original: { admittedRepairs: ["c:r"] },
      repairId: "c:r",
      repairState: { status: "completed" },
      ledger: [{ status: "completed", repairId: "c:r" }],
      audit: a,
      originalOpid: OPID,
      repairOpid: REPAIR_OPID,
      retry: { commandId: "c:r", audit: a },
    });
  };
  assert.deepEqual(judge({ questions: 1, items: 1 }), []);
  for (const d of [{ questions: 2, items: 1 }, { questions: 1, items: 2 }, { questions: 2 }, { questions: 1 }, { items: 1 }, {}, { questions: 1, items: 1, other: 1 }]) {
    assert.ok(judge(d).some(p => p.includes("dispatches") && p.includes("for the repair's write")), JSON.stringify(d));
  }
});

test("the repair's key sent again must add nothing at Broker: no claim, no dispatch, under either operation", () => {
  const ONE = { claims: 1, replays: 0, dispatches: { questions: 1, items: 1 } };
  const before = audit({ [OPID]: NONE, [REPAIR_OPID]: ONE });
  const judge = after => repairProblems({
    original: { admittedRepairs: ["c:r"] },
    repairId: "c:r",
    repairState: { status: "completed" },
    ledger: [{ status: "completed", repairId: "c:r" }],
    audit: before,
    originalOpid: OPID,
    repairOpid: REPAIR_OPID,
    retry: { commandId: "c:r", audit: after },
  });
  assert.deepEqual(judge(audit({ [OPID]: NONE, [REPAIR_OPID]: ONE })), []);
  assert.ok(judge(audit({ [OPID]: NONE, [REPAIR_OPID]: { ...ONE, dispatches: { questions: 2, items: 1 } } })).some(p => p.includes("the retry added to the repair's")));
  assert.ok(judge(audit({ [OPID]: NONE, [REPAIR_OPID]: { ...ONE, claims: 2 } })).some(p => p.includes("the retry added to the repair's")));
  assert.ok(judge(audit({ [OPID]: { claims: 1, replays: 0, dispatches: {} }, [REPAIR_OPID]: ONE })).some(p => p.includes("the retry added to the original's")));
  assert.ok(judge(audit({ [OPID]: NONE })).some(p => p.includes("no audit read after the retry")));
});

const READER = "m1-probe-reader@graffiticode.iam.gserviceaccount.com";
const VIEWER = ["datastore.entities.get", "datastore.entities.list", "datastore.databases.getMetadata", "datastore.databases.listTagBindings", "databasesconsole.studioQueries.search", "resourcemanager.projects.get"];
const SCOPED = "resource.name == \"projects/graffiticode/databases/policy\" && request.time < timestamp(\"2026-12-13T00:00:00Z\")";
const iam = (extraProject = [], extraOrg = []) => ({
  reader: READER,
  project: "graffiticode",
  policies: [
    {
      id: "graffiticode",
      type: "project",
      policy: {
        bindings: [
          { role: "roles/owner", members: ["user:owner@example.com"] },
          { role: "roles/datastore.viewer", members: [`serviceAccount:${READER}`], condition: { expression: SCOPED } },
          ...extraProject,
        ]
      }
    },
    { id: "496958484376", type: "organization", policy: { bindings: [{ role: "roles/resourcemanager.projectCreator", members: ["domain:example.com"] }, ...extraOrg] } },
  ],
  rolePermissions: {
    "roles/datastore.viewer": VIEWER,
    "roles/owner": ["datastore.entities.create", "datastore.entities.update", "datastore.entities.delete"],
    "roles/datastore.user": ["datastore.entities.get", "datastore.entities.create", "datastore.entities.update", "datastore.entities.delete"],
    "roles/editor": ["datastore.entities.update", "run.services.update"],
  },
});

test("the reader's permissions are evaluated from IAM alone: one read-only binding on Policy's database, nothing that writes", () => {
  assert.deepEqual(readerIamProblems(iam()), []);
  const bad = (q, match) => assert.ok(readerIamProblems(q).some(p => p.includes(match)), `${match}: ${JSON.stringify(readerIamProblems(q))}`);
  bad(iam([{ role: "roles/datastore.user", members: [`serviceAccount:${READER}`] }]), "named in 2 bindings");
  bad(iam([{ role: "roles/datastore.user", members: [`serviceAccount:${READER}`] }]), "grants datastore.entities.create");
  bad(iam([{ role: "roles/owner", members: ["allAuthenticatedUsers"] }]), "grants datastore.entities.delete");
  bad(iam([{ role: "roles/datastore.user", members: ["group:ops@example.com"] }]), "members group:ops@example.com");
  bad(iam([], [{ role: "roles/editor", members: [`serviceAccount:${READER}`] }]), "grants datastore.entities.update");
  bad(iam([{ role: "roles/custom", members: [`serviceAccount:${READER}`] }]), "roles/custom's permissions weren't read");
  const replace = (expression, role = "roles/datastore.viewer") => {
    const q = iam();
    q.policies[0].policy.bindings[1] = { role, members: [`serviceAccount:${READER}`], ...(expression ? { condition: { expression } } : {}) };
    return q;
  };
  bad(replace(null), "isn't conditioned on");
  bad(replace("resource.name == \"projects/graffiticode/databases/policy\""), "no expiry");
  bad(replace(`${SCOPED} || true`), "alternative (||)");
  bad(replace("resource.name == \"projects/graffiticode/databases/broker\" && request.time < timestamp(\"2026-12-13T00:00:00Z\")"), "isn't conditioned on");
  bad(replace(SCOPED, "roles/datastore.user"), "not only roles/datastore.viewer");
  // A domain member is never a service account; a user's owner role isn't the reader's.
  assert.deepEqual(readerIamProblems(iam([{ role: "roles/owner", members: ["domain:example.com", "user:someone@example.com"] }])), []);
});

test("a role's permissions are read in its own scope: a predefined role with no --project (gcloud refuses one)", () => {
  assert.deepEqual(roleDescribeArgs("roles/datastore.viewer"), ["gcloud", "iam", "roles", "describe", "roles/datastore.viewer", "--format=json"]);
  assert.deepEqual(roleDescribeArgs("projects/graffiticode/roles/probeReader"), ["gcloud", "iam", "roles", "describe", "probeReader", "--project=graffiticode", "--format=json"]);
  assert.deepEqual(roleDescribeArgs("organizations/496958484376/roles/custom.x"), ["gcloud", "iam", "roles", "describe", "custom.x", "--organization=496958484376", "--format=json"]);
  for (const args of [roleDescribeArgs("roles/owner"), roleDescribeArgs("projects/p/roles/r")]) assert.equal(args.filter(a => a.startsWith("--project=") || a.startsWith("--organization=")).length <= 1, true);
  assert.ok(!roleDescribeArgs("roles/datastore.viewer").some(a => a.startsWith("--project")));
  assert.throws(() => roleDescribeArgs("roles/x --project=y"), /not a role name/);
  assert.throws(() => roleDescribeArgs("projects/p/roles"), /not a role name/);
});

test("the reader's reads stop at the first unexpected answer: an absent command that reads 200 sends nothing more", async () => {
  const sent = [];
  const answers = { policy: 200, broker: 403 };
  const problems = await readerReads(async db => { sent.push(db); return answers[db]; });
  assert.deepEqual(sent, ["policy"]);
  assert.match(problems[0], /answered 200, not 404: stopping/);
  sent.length = 0;
  answers.policy = 404;
  assert.deepEqual(await readerReads(async db => { sent.push(db); return answers[db]; }), []);
  assert.deepEqual(sent, ["policy", "broker"]);
  answers.broker = 404;
  assert.ok((await readerReads(async db => answers[db])).some(p => p.includes("broker GET answered 404")));
});

test("preflight stops at the first failed prerequisite: no later step runs", async () => {
  const ran = [];
  const reported = [];
  const step = (name, problems) => ({ name, check: async () => { ran.push(name); if (problems instanceof Error) throw problems; return problems; } });
  const report = (name, problems) => reported.push([name, problems.length]);
  assert.deepEqual(await runSteps([step("a", []), step("b", ["bad"]), step("c", [])], report), { ok: false, failed: "b" });
  assert.deepEqual(ran, ["a", "b"]);
  ran.length = 0;
  assert.deepEqual(await runSteps([step("a", new Error("403")), step("b", [])], report), { ok: false, failed: "a" });
  assert.deepEqual(ran, ["a"]);
  assert.deepEqual(await runSteps([step("a", []), step("b", [])], report), { ok: true, failed: null });
});

test("the original's task is parsed with the drive's lexicon, fetched from the drive's URL as its invoker", async t => {
  const base = JSON.parse(await readFile(new URL("../../languages/l0000/crates/core/src/lexicon.json", import.meta.url), "utf8"));
  const additions = JSON.parse(await readFile(new URL("../../languages/l0176/crates/core/src/lexicon-additions.json", import.meta.url), "utf8"));
  const fetched = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    fetched.push({ url: String(url), headers: init?.headers ?? {} });
    return new Response(JSON.stringify({ ...base, ...additions }));
  });
  const driveUrl = "https://api-m1-probe-x.a.run.app";
  const env = createCanaryEnv(probeEnvOptions({
    authUrl: "https://auth.example",
    project: "graffiticode",
    region: "us-central1",
    driveUrl: async () => driveUrl,
    invokerHeaders: async () => ({ "X-Serverless-Authorization": "Bearer operator-id-token" }),
  }));
  const task = await originalTask({ parse: env.parse, key: KEY });
  assert.deepEqual(fetched, [{ url: `${driveUrl}/L0176/lexicon.json`, headers: { "X-Serverless-Authorization": "Bearer operator-id-token" } }]);
  assert.equal(task.lang, "0176");
  const tags = Object.values(task.code).filter(n => n && typeof n === "object").map(n => n.tag);
  assert.ok(tags.includes("SAVE_TO_ITEMBANK") || JSON.stringify(task.code).includes("SAVE_TO_ITEMBANK"), JSON.stringify(task.code).slice(0, 300));
  assert.ok(!tags.includes("ERROR"));
  assert.ok(JSON.stringify(task.code).includes(`m1probe-${"a".repeat(12)}`));
  assert.match(originalSource(KEY), /^set-var "lrn-id" "m1probe-a{12}" save-to-itembank items \[item \[questions \[mcq \[\]\] \{\}\]\] \{\}\.\.$/);
});

test("the task isn't built without the drive's URL, and an unparsed program is refused", async t => {
  t.mock.method(globalThis, "fetch", async () => { throw new Error("no fetch expected"); });
  const env = createCanaryEnv(probeEnvOptions({ authUrl: "https://auth.example", driveUrl: async () => null, invokerHeaders: async () => ({}) }));
  await assert.rejects(originalTask({ parse: env.parse, key: KEY }), /api-m1-probe has no URL/);
  await assert.rejects(originalTask({ parse: async () => ({ 1: { tag: "ERROR", elts: [] }, root: 1 }), key: KEY }), /didn't parse/);
});

test("the probe keeps clear of the scheduled canary's runs", async () => {
  const { canaryWindowProblems } = await import("../lib/m1-repair-probe.js");
  assert.deepEqual(canaryWindowProblems(new Date("2026-12-11T09:00:00Z")), []);
  assert.match(canaryWindowProblems(new Date("2026-12-11T06:00:00Z"))[0], /06:23/);
  assert.match(canaryWindowProblems(new Date("2026-12-11T06:35:00Z"))[0], /06:23/);
  assert.deepEqual(canaryWindowProblems(new Date("2026-12-11T06:39:00Z")), []);
  assert.match(canaryWindowProblems(new Date("2026-12-11T23:55:00Z"))[0], /T00:23/);
});
