// Save heads in Firestore (M1/W6, docs/m1-w6-service-worker-design.md §6),
// against the emulator only (FIRESTORE_EMULATOR_HOST set), e.g.
//   firebase emulators:exec --only firestore "npx jest src/save-heads-firestore.spec.ts"
// The races need real transactions: concurrent first submits make one head
// and one command, concurrent retry claims advance the head once, and a
// refused submit writes nothing.
import { randomUUID, createHash } from "node:crypto";
import admin from "firebase-admin";
import { getFirestore } from "firebase-admin/firestore";
import {
  createFirestoreSaveHeadStore,
  createFirestoreCommandStore,
  createFirestoreInvocationStore,
  createFirestoreCommandBackend,
  createCommandRecords,
  attemptKey,
  commandIdFor,
  commandIdIn,
  saveHeadId,
} from "./index.js";

const run = process.env.FIRESTORE_EMULATOR_HOST ? describe : describe.skip;
const digest = s => createHash("sha256").update(s).digest("hex");
const T0 = Date.parse("2026-12-10T12:00:00Z");
const REQUEST = "{\"id\":\"task-1\",\"data\":{}}";
const SERVICE_A = { scope: { serviceJobId: "job-a" }, scopeDigest: digest("scope-a"), deadline: "2026-12-10T13:00:00.000Z", issuer: "jobs-run@graffiticode-app.iam.gserviceaccount.com" };
const SERVICE_B = { ...SERVICE_A, scope: { serviceJobId: "job-b" }, scopeDigest: digest("scope-b") };

run("save heads in Firestore", () => {
  let db;
  let heads;
  let commands;
  let invocations;
  let records;
  let uid;
  let identity;
  beforeAll(() => {
    const app = admin.apps.length ? admin.app() : admin.initializeApp({ projectId: "demo-graffiticode" });
    db = getFirestore(app, "policy");
    heads = createFirestoreSaveHeadStore(db, { now: () => T0 });
    commands = createFirestoreCommandStore(db);
    invocations = createFirestoreInvocationStore(db);
    // Inside the first lease, so a repair's owner may admit it.
    records = createCommandRecords({ backend: createFirestoreCommandBackend(db), now: () => T0 + 1000 });
  });
  // Each test its own user and save, so tests never see each other's records.
  beforeEach(() => {
    uid = `0xu${randomUUID().replace(/-/g, "")}`;
    identity = digest(randomUUID());
  });
  const allocation = (over: Record<string, unknown> = {}) => ({
    connectionId: "conn-1", taskId: "task-1", inputDigest: digest("input"), lang: "0176", request: REQUEST, worker: "jobs-1", now: T0, ...over,
  });
  const submit = (over = {}, who = uid) => heads.submit({ uid: who, identity, allocation: allocation(over) });
  const claim = (fromAttempt, over = {}) => heads.claimRetry({ uid, identity, fromAttempt, allocation: allocation(over) });
  const headDoc = async (who = uid, installation = "graffiticode") => (await db.collection("save-heads").doc(saveHeadId(installation, who, identity)).get()).data() ?? null;
  const fail = async (commandId, { status = "failed", outcomes = [], ledger = [] }: { status?: string, outcomes?: [string, string][], ledger?: Record<string, unknown>[] } = {}) => {
    await db.collection("commands").doc(commandId).update({ status });
    for (const [occurrenceId, outcome] of outcomes) {
      await db.collection("commands").doc(commandId).collection("occurrences").doc(`s1:${occurrenceId}`).set({ stage: "s1", occurrenceId });
      await db.collection("commands").doc(commandId).collection("outcomes").doc(`s1:${occurrenceId}`).set({ stage: "s1", occurrenceId, outcome });
    }
    for (const e of ledger) await db.collection("commands").doc(commandId).collection("ledger").doc(`s1:${e.occurrenceId}`).set({ stage: "s1", ...e });
  };

  it("submits attempt 1 atomically: head, key, invocation and command with its dispatch intent", async () => {
    const out = await submit({ deferred: true, service: SERVICE_A });
    const commandId = commandIdFor(uid, attemptKey(identity, 1));
    expect(out).toMatchObject({ kind: "new", attempt: 1, protocol: "command" });
    expect(out.command).toMatchObject({ commandId, idempotencyKey: attemptKey(identity, 1), dispatch: { state: "intended" }, serviceScopes: 1 });
    expect(await headDoc()).toMatchObject({ attempt: 1, key: attemptKey(identity, 1), ref: { protocol: "command", commandId }, connectionId: "conn-1", taskId: "task-1" });
    expect((await commands.get(commandId)).invocationId).toBe(out.command.invocationId);
    expect(await commands.getRequest(commandId)).toBe(REQUEST);
  });

  it("writes nothing when the new attempt is refused", async () => {
    await expect(submit({ service: SERVICE_A, refuseNew: { reason: "admission-deadline-passed" } })).rejects.toMatchObject({ reason: "admission-deadline-passed" });
    expect(await headDoc()).toBeNull();
    expect(await commands.get(commandIdFor(uid, attemptKey(identity, 1)))).toBeNull();
    expect(await invocations.findByKey(uid, attemptKey(identity, 1))).toBeNull();
  });

  it("makes one head and one command from concurrent first submits; the rest reuse or adopt it", async () => {
    const results = await Promise.all(Array.from({ length: 12 }, (_, i) => submit({ worker: `jobs-${i}`, service: i % 2 ? SERVICE_A : SERVICE_B })));
    expect(results.filter(r => r.kind === "new")).toHaveLength(1);
    expect(results.filter(r => r.kind !== "new").every(r => ["reused", "adoptable"].includes(r.kind))).toBe(true);
    expect(new Set(results.map(r => r.command.commandId))).toEqual(new Set([commandIdFor(uid, attemptKey(identity, 1))]));
    const allHeads = await db.collection("save-heads").where("uid", "==", uid).get();
    expect(allHeads.size).toBe(1);
  }, 30_000);

  it("adopts only the same save: another scope or deadline is adoptable, another input is refused", async () => {
    const first = await submit({ service: SERVICE_A });
    expect(await submit({ service: SERVICE_B })).toMatchObject({ kind: "adoptable", attempt: 1 });
    expect(await submit({})).toMatchObject({ kind: "adoptable", attempt: 1 });
    expect(await submit({ service: SERVICE_A })).toMatchObject({ kind: "reused" });
    await expect(submit({ service: SERVICE_A, inputDigest: digest("other") })).rejects.toMatchObject({ reason: "idempotency-key-reused" });
    await expect(submit({ service: SERVICE_A, taskId: "task-2" })).rejects.toMatchObject({ reason: "idempotency-key-reused" });
    expect((await headDoc()).ref.commandId).toBe(first.command.commandId);
  });

  it("gives concurrent retry claims one winner, advancing the head once", async () => {
    const first = await submit();
    await fail(first.command.commandId, { outcomes: [["o1", "failed"]] });
    const results = await Promise.all(Array.from({ length: 10 }, (_, i) => claim(1, { worker: `jobs-${i}`, service: i % 2 ? SERVICE_A : null })));
    expect(results.filter(r => r.kind === "new")).toHaveLength(1);
    expect(results.every(r => r.attempt === 2)).toBe(true);
    const commandId = commandIdFor(uid, attemptKey(identity, 2));
    expect(new Set(results.map(r => r.command.commandId))).toEqual(new Set([commandId]));
    expect(await headDoc()).toMatchObject({ attempt: 2, ref: { commandId } });
    expect(await commands.get(commandIdFor(uid, attemptKey(identity, 3)))).toBeNull();
  }, 30_000);

  it.each([
    ["partial", { status: "partial", outcomes: [["o1", "completed"], ["o2", "failed"]] }],
    ["uncertain", { status: "uncertain", outcomes: [["o1", "uncertain"]] }],
    ["pending", { status: "pending" }],
    ["repaired", { status: "failed", outcomes: [["o1", "failed"]], ledger: [{ occurrenceId: "o1", status: "completed", prior: "failed" }] }],
    ["repair-pending", { status: "failed", outcomes: [["o1", "failed"]], ledger: [{ occurrenceId: "o1", status: "pending", prior: "failed", repairId: "c:r" }] }],
  ])("refuses to claim past a %s attempt, writing nothing", async (status, evidence: any) => {
    const first = await submit();
    await fail(first.command.commandId, evidence);
    await expect(claim(1)).rejects.toMatchObject({ reason: "attempt-not-retryable", detail: { status } });
    expect((await headDoc()).attempt).toBe(1);
    expect(await commands.get(commandIdFor(uid, attemptKey(identity, 2)))).toBeNull();
  });

  it("resolves a legacy invocation under attempt 1's key without creating anything, and never advances past it", async () => {
    const legacy = await invocations.allocate({ uid, connectionId: "conn-1", taskId: "task-1", inputDigest: digest("input"), idempotencyKey: attemptKey(identity, 1) });
    expect(await heads.resolve({ uid, identity })).toEqual({ attempt: 1, ref: { protocol: "legacy", invocationId: legacy.invocationId }, source: "key" });
    expect(await headDoc()).toBeNull();
    const adopted = await submit({ service: SERVICE_A });
    expect(adopted).toEqual({ kind: "adoptable", attempt: 1, protocol: "legacy", invocationId: legacy.invocationId, seq: legacy.seq });
    expect(await commands.get(commandIdFor(uid, attemptKey(identity, 1)))).toBeNull();
    expect((await headDoc()).ref).toEqual({ protocol: "legacy", invocationId: legacy.invocationId });
    await expect(claim(1)).rejects.toMatchObject({ reason: "attempt-not-retryable", detail: { status: "legacy" } });
    expect((await headDoc()).attempt).toBe(1);
  });

  it("keeps users and installations apart under one identity", async () => {
    const other = `0xu${randomUUID().replace(/-/g, "")}`;
    const mine = await submit();
    expect(await heads.resolve({ uid: other, identity })).toBeNull();
    const theirs = await submit({}, other);
    expect(theirs.kind).toBe("new");
    expect(theirs.command.commandId).not.toBe(mine.command.commandId);
    const elsewhere = await heads.submit({ installation: "acme", uid, identity, allocation: allocation() });
    expect(elsewhere.kind).toBe("new");
    expect(elsewhere.command.commandId).toBe(commandIdIn("acme", uid, attemptKey(identity, 1)));
    expect(await headDoc(uid, "acme")).toMatchObject({ installation: "acme", attempt: 1 });
    expect((await headDoc()).ref.commandId).toBe(mine.command.commandId);
  });

  // The P1 exclusion: a retry claim and a repair's admission both write the
  // predecessor, so a repair of attempt n and attempt n + 1 never both run.
  describe("retry claims exclude repairs of the predecessor", () => {
    const ADMISSION = { stages: { s1: { intents: [{ id: "save", fn: "save-to-itembank", op: "learnosity.write-items", occurrences: ["o1"] }], replay: 1 } }, recording: 1 };
    const failedRepairable = async () => {
      const first = await submit();
      await fail(first.command.commandId, { outcomes: [["o1", "failed"]] });
      await db.collection("commands").doc(first.command.commandId).update({
        phase: "admitted", admission: ADMISSION, stages: { s1: { state: "ran", expansion: "closed", pinnedInput: digest("pinned") } },
      });
      return first.command;
    };
    const allocateRepairOf = async originalId => (await commands.allocate({
      uid,
      connectionId: "conn-1",
      taskId: "task-1",
      inputDigest: digest("input"),
      idempotencyKey: `repair-${randomUUID()}`,
      lang: "0176",
      request: "{}",
      worker: "api-r",
      now: T0,
      repair: { repairOf: originalId, selection: [{ stage: "s1", occurrenceId: "o1" }] },
    })).command;
    const admit = repair => records.claimRepair({ commandId: repair.commandId, generation: 1, admission: ADMISSION });
    const ledgerOf = async id => (await db.collection("commands").doc(id).collection("ledger").get()).docs.map(d => d.data());

    it("claim first: a repair allocated before the claim is refused at admission", async () => {
      const first = await failedRepairable();
      const repair = await allocateRepairOf(first.commandId);
      const second = await claim(1);
      expect(second).toMatchObject({ kind: "new", attempt: 2 });
      expect((await commands.get(first.commandId)).supersededBy).toMatchObject({ commandId: second.command.commandId, attempt: 2 });
      await expect(admit(repair)).rejects.toMatchObject({ reason: "command-superseded" });
      expect((await commands.get(repair.commandId)).phase).not.toBe("admitted");
      expect(await ledgerOf(first.commandId)).toEqual([]);
    });

    it("repair first: an admitted repair blocks the claim until it has finished cleanly failed", async () => {
      const first = await failedRepairable();
      const repair = await allocateRepairOf(first.commandId);
      await admit(repair);
      expect((await commands.get(first.commandId)).admittedRepairs).toEqual([repair.commandId]);
      await expect(claim(1)).rejects.toMatchObject({ reason: "attempt-not-retryable", detail: { status: "repair-pending" } });
      expect((await headDoc()).attempt).toBe(1);
      expect((await commands.get(first.commandId)).supersededBy).toBeUndefined();
      await db.collection("commands").doc(repair.commandId).update({ status: "failed" });
      await db.collection("commands").doc(first.commandId).collection("ledger").doc("s1:o1").update({ status: "failed" });
      expect(await claim(1)).toMatchObject({ kind: "new", attempt: 2 });
    });

    it("concurrently: exactly one of the claim and the admission wins", async () => {
      for (let i = 0; i < 6; i++) {
        uid = `0xu${randomUUID().replace(/-/g, "")}`;
        identity = digest(randomUUID());
        const first = await failedRepairable();
        const repair = await allocateRepairOf(first.commandId);
        const [claimed, admitted] = i % 2
          ? await Promise.allSettled([claim(1), admit(repair)])
          : (await Promise.allSettled([admit(repair), claim(1)])).reverse();
        const wins = [claimed.status === "fulfilled", admitted.status === "fulfilled"];
        expect(wins.filter(Boolean)).toHaveLength(1);
        const original = await commands.get(first.commandId);
        if (wins[0]) {
          expect(original.supersededBy).toBeDefined();
          expect(await ledgerOf(first.commandId)).toEqual([]);
        } else {
          expect(original.admittedRepairs).toEqual([repair.commandId]);
          expect((await headDoc()).attempt).toBe(1);
        }
      }
    }, 60_000);
  });
});
