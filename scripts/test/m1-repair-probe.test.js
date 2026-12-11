import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import {
  NARROWED, DRIVE_DROPPED, freshSaveKey, isSaveKey, commandIdFor, driveEnv, driveProblems,
  pauseProblems, narrowedFor, restoreExactly, Interrupted, originalProblems, repairProblems, recoveryPlan, PAUSE_MS,
  readerMutations, readerProblems, probeEnvOptions, originalTask, originalSource, SAVE_STEPS,
} from "../lib/m1-repair-probe.js";
import { createCanaryEnv } from "../lib/canary-env.js";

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

// Policy's owner-permissions, as a server: a PUT commits `delay` ms after it
// is sent, and its answer comes then; `lose` makes the answer fail at once
// while the commit still lands later (a lost response).
const policyServer = initial => {
  let value = initial;
  const events = [];
  return {
    events,
    read: async () => structuredClone(value),
    put: ({ delay = 0, lose = false } = {}) => async v => {
      const label = v === null ? "restore" : JSON.stringify(v) === JSON.stringify(NARROWED) ? "narrow" : "restore";
      events.push(`${label}:sent`);
      const commit = new Promise(resolve => setTimeout(() => {
        value = structuredClone(v);
        events.push(`${label}:committed`);
        resolve();
      }, delay));
      if (lose) throw new Error("socket hang up");
      await commit;
    },
  };
};
const tick = ms => new Promise(resolve => setTimeout(resolve, ms));

test("interrupted while the narrowing is in flight: it settles first, then the one restore, and nothing narrows after it", async () => {
  const saved = [{ lang: "0176", fn: "init" }, { lang: "0176", fn: "save-to-itembank" }];
  const server = policyServer(saved);
  const ac = new AbortController();
  const persisted = [];
  let ran = false;
  const slowNarrow = server.put({ delay: 50 });
  const fastRestore = server.put();
  const write = v => (JSON.stringify(v) === JSON.stringify(NARROWED) ? slowNarrow(v) : fastRestore(v));
  const run = narrowedFor({ read: server.read, write, persist: async p => persisted.push(p.phase), signal: ac.signal, during: async () => { ran = true; } });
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
  assert.deepEqual(persisted, ["narrowing", "restored"]);
});

test("a narrowing whose answer is lost but commits late is caught by the settle read, and restored again", async () => {
  const saved = null;
  const server = policyServer(saved);
  const lostNarrow = server.put({ delay: 30, lose: true });
  const restore = server.put();
  const write = v => (v === null ? restore(v) : lostNarrow(v));
  const logs = [];
  await assert.rejects(narrowedFor({ read: server.read, write, persist: async () => {}, settleMs: 60, during: async () => "never", log: l => logs.push(l) }), /socket hang up/);
  // The first restore read back, then the late narrowing landed within the
  // settle wait; the second restore holds.
  assert.deepEqual(server.events, ["narrow:sent", "restore:sent", "restore:committed", "narrow:committed", "restore:sent", "restore:committed"]);
  assert.equal(await server.read(), null);
  assert.ok(logs.some(l => l.includes("restoring again")), JSON.stringify(logs));
});

test("interrupted while waiting on the drive: stops waiting, restores, and reports the interruption", async () => {
  const server = policyServer(null);
  const ac = new AbortController();
  const persisted = [];
  const run = narrowedFor({ read: server.read, write: server.put(), persist: async p => persisted.push(p.phase), signal: ac.signal, during: () => new Promise(() => {}) });
  await tick(10);
  assert.deepEqual(await server.read(), NARROWED);
  ac.abort("SIGTERM");
  await assert.rejects(run, Interrupted);
  assert.equal(await server.read(), null);
  assert.deepEqual(persisted, ["narrowing", "restored"]);
});

test("interrupted before narrowing: nothing is read or written", async () => {
  const server = policyServer(null);
  const ac = new AbortController();
  ac.abort("SIGINT");
  await assert.rejects(narrowedFor({ read: server.read, write: server.put(), persist: async () => { throw new Error("no persist expected"); }, signal: ac.signal, during: async () => {} }), Interrupted);
  assert.deepEqual(server.events, []);
});

test("restoreExactly: true once a read-back holds through the settle wait, false when it never does", async () => {
  const server = policyServer(NARROWED);
  assert.equal(await restoreExactly({ read: server.read, write: server.put(), saved: null, settleMs: 5 }), true);
  const stuck = { read: async () => NARROWED, write: async () => {} };
  assert.equal(await restoreExactly({ ...stuck, saved: null, attempts: 2 }), false);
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

test("the reader's checks: each mutation is refused by permission, and none of them could write", () => {
  const database = "projects/graffiticode/databases/policy";
  const ms = readerMutations({ database, existing: "commands/c:present", absent: "commands/c:m1-probe-absent" });
  assert.deepEqual(ms.map(m => m.permission), ["datastore.entities.create", "datastore.entities.update", "datastore.entities.delete"]);
  // create: an update requiring absence, aimed at a document that exists;
  // update and delete: requiring existence, aimed at one that doesn't.
  const [create, update, del] = ms.map(m => m.body.writes);
  assert.equal(create.length, 1);
  assert.equal(create[0].update.name, `${database}/documents/commands/c:present`);
  assert.deepEqual(create[0].currentDocument, { exists: false });
  assert.equal(update[0].update.name, `${database}/documents/commands/c:m1-probe-absent`);
  assert.deepEqual(update[0].currentDocument, { exists: true });
  assert.equal(del[0].delete, `${database}/documents/commands/c:m1-probe-absent`);
  assert.deepEqual(del[0].currentDocument, { exists: true });
  for (const m of ms) assert.ok(m.body.writes.every(w => w.currentDocument), "every write carries a precondition");

  const refused = ms.map(m => ({ permission: m.permission, status: 403 }));
  const ok = { policyGet: 404, brokerGet: 403, existing: "commands/c:present", mutations: refused };
  assert.deepEqual(readerProblems(ok), []);
  // An empty commit proved nothing; a mutation that isn't refused 403 fails.
  for (const [i, status] of [[0, 409], [0, 200], [1, 404], [2, 400]]) {
    const mutations = refused.map((m, j) => (j === i ? { ...m, status } : m));
    assert.ok(readerProblems({ ...ok, mutations }).some(p => p.startsWith(`${ms[i].permission}: answered ${status}`)), `${i} ${status}`);
  }
  assert.ok(readerProblems({ ...ok, mutations: refused.slice(0, 2) }).some(p => p.includes("2 of 3")));
  assert.ok(readerProblems({ ...ok, existing: null, mutations: [] }).some(p => p.includes("no existing Policy command")));
  assert.ok(readerProblems({ ...ok, brokerGet: 404 }).some(p => p.includes("broker GET")));
  assert.ok(readerProblems({ ...ok, policyGet: 403 }).some(p => p.includes("policy GET")));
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
