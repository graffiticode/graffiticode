import { test } from "node:test";
import assert from "node:assert/strict";
import {
  NARROWED, DRIVE_DROPPED, freshSaveKey, isSaveKey, commandIdFor, driveEnv, driveProblems,
  pauseProblems, narrowedFor, originalProblems, repairProblems, recoveryPlan, PAUSE_MS,
} from "../lib/m1-repair-probe.js";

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
const planned = () => ({
  described: { env: driveEnv({ productionEnv: PROD, commandId: ID }), serviceAccount: RUNTIME, sourceCommit: "abc", allowUnauthenticated: false, timeoutSeconds: 300, maxInstances: 1 },
  invokers: [`user:${OPERATOR}`],
  productionEnv: PROD,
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

test("the narrowing counts only when verified with the margin left in the pause", () => {
  const pausedAt = "2026-12-11T10:00:00.000Z";
  assert.deepEqual(pauseProblems({ pausedAt, narrowVerifiedAt: "2026-12-11T10:00:20.000Z", pauseMs: 90_000 }), []);
  assert.match(pauseProblems({ pausedAt, narrowVerifiedAt: "2026-12-11T10:01:15.000Z", pauseMs: 90_000 })[0], /15000 ms of the pause left/);
  assert.deepEqual(pauseProblems({ pausedAt: null, narrowVerifiedAt: "x", pauseMs: 90_000 }), ["the drive never logged its pause"]);
});

const store = initial => {
  let value = initial;
  const writes = [];
  const persisted = [];
  return {
    writes,
    persisted,
    read: async () => structuredClone(value),
    write: async v => {
      writes.push(v);
      value = structuredClone(v);
    },
    persist: async p => {
      persisted.push(p.phase);
    },
    set: v => {
      value = v;
    },
  };
};

test("narrows, runs, and restores exactly; the saved permissions are persisted before anything changes", async () => {
  const s = store(null);
  const seen = [];
  const { saved, outcome } = await narrowedFor({ ...s, during: async () => { seen.push(await s.read()); return "ran"; } });
  assert.equal(saved, null);
  assert.equal(outcome, "ran");
  assert.deepEqual(seen, [NARROWED]);
  assert.deepEqual(s.writes, [NARROWED, null]);
  assert.deepEqual(s.persisted, ["narrowing", "restored"]);
  assert.equal(await s.read(), null);
});

test("restores when the probe fails, and rethrows the probe's failure", async () => {
  const saved = [{ lang: "0176", fn: "init" }, { lang: "0176", fn: "save-to-itembank" }];
  const s = store(saved);
  await assert.rejects(narrowedFor({ ...s, during: async () => { throw new Error("the drive answered 500"); } }), /the drive answered 500/);
  assert.deepEqual(await s.read(), saved);
  assert.deepEqual(s.persisted, ["narrowing", "restored"]);
});

test("restores when the narrowing doesn't read back, and never runs the probe", async () => {
  const s = store(null);
  let ran = false;
  const write = async v => {
    s.writes.push(v);
    if (v !== null) s.set([{ lang: "0176", fn: "save-to-itembank" }]);
    else s.set(null);
  };
  await assert.rejects(narrowedFor({ ...s, write, during: async () => { ran = true; } }), /reads back/);
  assert.equal(ran, false);
  assert.equal(await s.read(), null);
});

test("retries the restore, and says so loudly when it can't, leaving recover's step in the state", async () => {
  const s = store(null);
  let failures = 2;
  const flaky = async v => {
    if (v === null && failures-- > 0) throw new Error("503");
    await s.write(v);
  };
  await narrowedFor({ ...s, write: flaky, during: async () => "ok" });
  assert.equal(await s.read(), null);

  const t = store(null);
  const broken = async v => {
    if (v === null) throw new Error("503");
    await t.write(v);
  };
  await assert.rejects(narrowedFor({ ...t, write: broken, during: async () => "ok" }), /NOT restored.*recover/);
  assert.deepEqual(t.persisted, ["narrowing", "restore-failed"]);
  assert.deepEqual(recoveryPlan({ permissions: { saved: null, phase: "restore-failed" } }), [{ act: "restore-permissions", to: null }]);
});

test("recovery lists what an interrupted run left, and nothing once it is clean", () => {
  assert.deepEqual(recoveryPlan({ permissions: { saved: null, phase: "narrowing" }, drive: { created: true }, grants: [{ role: "r", member: "m", removed: false }] }), [
    { act: "restore-permissions", to: null },
    { act: "delete-service", service: "api-m1-probe" },
    { act: "remove-grant", grant: { role: "r", member: "m", removed: false } },
  ]);
  assert.deepEqual(recoveryPlan({ permissions: { saved: null, phase: "restored" }, drive: { created: true, deleted: true }, grants: [{ removed: true }] }), []);
});

const OPID = "inv-1/s0/n1.0";
const REPAIR_OPID = "inv-2/s0/n1.0";
const audit = entries => new Map(Object.entries(entries));
const NONE = { claims: 0, replays: 0, dispatches: {} };

test("the original must be one final failed occurrence, refused at its mint, with nothing at Broker", () => {
  const good = { state: { status: "failed" }, outcomes: [{ occurrenceId: "n1.0", outcome: "failed" }], refusals: [{ reason: "not-granted" }], ledger: [], audit: audit({ [OPID]: NONE }), opid: OPID };
  assert.deepEqual(originalProblems(good), []);
  assert.ok(originalProblems({ ...good, state: { status: "completed" } }).some(p => p.includes("status completed")));
  assert.ok(originalProblems({ ...good, refusals: [{ reason: "fn-not-in-session" }] }).some(p => p.includes("no not-granted")));
  assert.ok(originalProblems({ ...good, audit: audit({ [OPID]: { claims: 1, replays: 0, dispatches: { questions: 1 } } }) }).some(p => p.includes("Broker shows 1 claims")));
  assert.ok(originalProblems({ ...good, outcomes: [] }).some(p => p.includes("not one failed")));
});

test("the repair must be admitted on the original, complete, write once, and its key again write nothing", () => {
  const ONE = { claims: 1, replays: 0, dispatches: { questions: 1 } };
  const good = {
    original: { admittedRepairs: ["c:r"] },
    repairId: "c:r",
    repairState: { status: "completed" },
    ledger: [{ occurrenceId: "n1.0", status: "completed", repairId: "c:r" }],
    audit: audit({ [OPID]: NONE, [REPAIR_OPID]: ONE }),
    originalOpid: OPID,
    repairOpid: REPAIR_OPID,
    retry: { commandId: "c:r", audit: ONE },
  };
  assert.deepEqual(repairProblems(good), []);
  assert.ok(repairProblems({ ...good, original: { admittedRepairs: null } }).some(p => p.includes("admittedRepairs")));
  assert.ok(repairProblems({ ...good, audit: audit({ [OPID]: NONE, [REPAIR_OPID]: { ...ONE, claims: 2 } }) }).some(p => p.includes("2 claims")));
  assert.ok(repairProblems({ ...good, audit: audit({ [OPID]: ONE, [REPAIR_OPID]: ONE }) }).some(p => p.includes("under the original's")));
  assert.ok(repairProblems({ ...good, retry: { commandId: "c:other", audit: ONE } }).some(p => p.includes("again answered")));
  assert.ok(repairProblems({ ...good, ledger: [] }).some(p => p.includes("ledger")));
});

test("the probe keeps clear of the scheduled canary's runs", async () => {
  const { canaryWindowProblems } = await import("../lib/m1-repair-probe.js");
  assert.deepEqual(canaryWindowProblems(new Date("2026-12-11T09:00:00Z")), []);
  assert.match(canaryWindowProblems(new Date("2026-12-11T06:00:00Z"))[0], /06:23/);
  assert.match(canaryWindowProblems(new Date("2026-12-11T06:35:00Z"))[0], /06:23/);
  assert.deepEqual(canaryWindowProblems(new Date("2026-12-11T06:39:00Z")), []);
  assert.match(canaryWindowProblems(new Date("2026-12-11T23:55:00Z"))[0], /T00:23/);
});
