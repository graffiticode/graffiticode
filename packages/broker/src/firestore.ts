// Firestore-backed broker stores, in the broker's own named database (only the
// broker service account can reach it). Every write that must happen once uses
// create() — a create-if-absent precondition enforced by Firestore — never
// read-then-write, so two concurrent claims cannot both succeed.

import { createHash } from "node:crypto";
import { ConflictError } from "@graffiticode/common/errors";
import { checkRotation, StepConflict, stepDetail, attemptRecord, checkAttempt, checkRun, RunFenced, currentRun } from "./stores.js";

const ALREADY_EXISTS = 6;
const isAlreadyExists = err => err?.code === ALREADY_EXISTS || /ALREADY_EXISTS/.test(String(err?.message));
// Operation ids contain "/", which Firestore document ids cannot.
const docId = id => createHash("sha256").update(id).digest("hex");

// A transaction the server closed under the client (#503). The SDK's
// runTransaction retries production's "transaction has expired" but not the
// emulator's "Transaction is invalid or closed", which it gives when a
// transactional read the transport resent after a transient error (load,
// lock timeouts) arrives after the transaction was closed. Nothing was
// committed: the commit is a transaction's last call, and is refused the same
// way. So the whole transaction runs again, as the SDK does for the expired
// case; every transaction here re-reads and decides again when it reruns.
const INVALID_ARGUMENT = 3;
const CLOSED_TRANSACTION = /transaction is invalid or closed|transaction has expired/i;
export const isClosedTransaction = err => err?.code === INVALID_ARGUMENT && CLOSED_TRANSACTION.test(String(err?.message));
export const CLOSED_TRANSACTION_ATTEMPTS = 5;
export const runTransaction = async (db, update) => {
  for (let attempt = 1; ; attempt++) {
    try {
      return await db.runTransaction(update);
    } catch (err) {
      if (attempt >= CLOSED_TRANSACTION_ATTEMPTS || !isClosedTransaction(err)) throw err;
      await new Promise(resolve => setTimeout(resolve, 25 * attempt + Math.floor(Math.random() * 25)));
    }
  }
};

const createOnce = async (ref, data) => {
  try {
    await ref.create(data);
    return true;
  } catch (err) {
    if (isAlreadyExists(err)) return false;
    throw err;
  }
};

export const createFirestoreOnceStore = db => ({
  async claim(jti, expiresAt) {
    // expiresAt feeds a TTL policy on `jtis` (cleanup only; expiry itself is
    // checked on the token).
    return createOnce(db.collection("jtis").doc(docId(jti)), { expiresAt: new Date(expiresAt * 1000) });
  },
});

// See stores.js for the contract. `system-session-slots/{sid}:{k}`, each
// created once; expiresAt (a Date) feeds a cleanup-only TTL policy. Slots are
// tried in order, so a session's claims fill 0, 1, …; a racer that loses slot
// k moves on to k+1, and with every slot taken the claim is refused.
export const SYSTEM_SESSION_SLOTS = "system-session-slots";
export const createFirestoreSessionSlotStore = db => ({
  async claim(sid, max, { expiresAt, jti, opid }) {
    for (let k = 0; k < max; k++) {
      const ref = db.collection(SYSTEM_SESSION_SLOTS).doc(`${sid}:${k}`);
      if (await createOnce(ref, { sid, k, jti, opid, claimedAt: new Date().toISOString(), expiresAt: new Date(expiresAt) })) return k;
    }
    return null;
  },
});

export const createFirestoreReceiptStore = db => {
  const claimRef = operationId => db.collection("receipts").doc(docId(operationId));
  const outcomeRef = operationId => claimRef(operationId).collection("outcome").doc("final");
  const runRef = operationId => claimRef(operationId).collection("run").doc("state");
  const stepsRef = operationId => claimRef(operationId).collection("steps");
  return {
    async claim(operationId, binding, { pld = undefined, evidence = undefined } = {}) {
      const claim = { operationId, binding, ...(pld ? { pld } : {}), ...(evidence ? { evidence } : {}), claimedAt: new Date().toISOString() };
      if (await createOnce(claimRef(operationId), claim)) return { created: true };
      const snap = await claimRef(operationId).get();
      return { created: false, claim: snap.data() };
    },
    // C5d (stores.js): a definite staging refusal, its claim and its outcome
    // created in one transaction. A claim created concurrently outside it
    // either is read here (and returned, writing nothing) or makes the
    // commit's create precondition fail, nothing written; it is then read.
    async claimRefused(operationId, binding, { pld = undefined, evidence = undefined } = {}, outcome) {
      try {
        return await runTransaction(db, async tx => {
          const [claimed, existing] = await tx.getAll(claimRef(operationId), outcomeRef(operationId));
          if (claimed.exists) return { created: false, claim: claimed.data() };
          if (existing.exists) throw new Error("outcome already recorded");
          const at = new Date().toISOString();
          tx.create(claimRef(operationId), { operationId, binding, ...(pld ? { pld } : {}), ...(evidence ? { evidence } : {}), claimedAt: at });
          tx.create(outcomeRef(operationId), { ...outcome, at });
          return { created: true };
        });
      } catch (err) {
        if (!isAlreadyExists(err)) throw err;
        const snap = await claimRef(operationId).get();
        if (!snap.exists) throw err;
        return { created: false, claim: snap.data() };
      }
    },
    // The claim alone, never creating one: a replay-only token (P1b) reads it.
    async getClaim(operationId) {
      const snap = await claimRef(operationId).get();
      return snap.exists ? snap.data() : null;
    },
    async putStep(operationId, n, step, detail = undefined) {
      if (!Number.isInteger(n) || n < 0) throw new Error(`step index must be a non-negative integer, not ${n}`);
      const ref = stepsRef(operationId).doc(String(n));
      if (await createOnce(ref, { n, step, ...stepDetail(detail), at: new Date().toISOString() })) return;
      const snap = await ref.get();
      if (snap.data()?.step !== step) throw new StepConflict(`step ${n} already recorded`);
    },
    async getSteps(operationId) {
      const snap = await stepsRef(operationId).orderBy("n").get();
      return snap.docs.map(d => d.data().step);
    },
    async getStepRecords(operationId) {
      const snap = await stepsRef(operationId).orderBy("n").get();
      return snap.docs.map(d => d.data());
    },
    // A conditional step's attempts (C5 plan decision 5): `attempts/{k}`,
    // each created once.
    async putStepAttempt(operationId, k, attempt) {
      checkAttempt(k, attempt);
      const ref = claimRef(operationId).collection("attempts").doc(String(k));
      if (!(await createOnce(ref, { k, ...attemptRecord(attempt), at: new Date().toISOString() }))) throw new Error(`attempt ${k} already recorded`);
    },
    // C5: the run's record and the outcome, read and written together in
    // one transaction per transition (stores.js), so an abort and an outcome
    // exclude each other and an outcome is fenced to its run.
    async startRun(operationId, run) {
      checkRun(run);
      return runTransaction(db, async tx => {
        const [state, outcome] = await tx.getAll(runRef(operationId), outcomeRef(operationId));
        const current = currentRun(state.exists ? state.data() : null);
        if (outcome.exists || current.state !== "aborted" || current.run !== run - 1) return false;
        tx.set(runRef(operationId), { run, state: "open", at: new Date().toISOString() });
        return true;
      });
    },
    // C5d: startRun's condition, and the run and its outcome together.
    async refuseRun(operationId, run, outcome) {
      checkRun(run);
      return runTransaction(db, async tx => {
        const [state, existing] = await tx.getAll(runRef(operationId), outcomeRef(operationId));
        const current = currentRun(state.exists ? state.data() : null);
        if (existing.exists || current.state !== "aborted" || current.run !== run - 1) return false;
        const at = new Date().toISOString();
        tx.set(runRef(operationId), { run, state: "open", at });
        tx.create(outcomeRef(operationId), { ...outcome, at });
        return true;
      });
    },
    async abortRun(operationId, run, { reason }) {
      checkRun(run);
      await runTransaction(db, async tx => {
        const [state, outcome] = await tx.getAll(runRef(operationId), outcomeRef(operationId));
        const current = currentRun(state.exists ? state.data() : null);
        if (outcome.exists || current.state !== "open" || current.run !== run) throw new RunFenced(`run ${run} can't be aborted`);
        tx.set(runRef(operationId), { run, state: "aborted", reason, at: new Date().toISOString() });
      });
    },
    async getRunState(operationId) {
      const snap = await runRef(operationId).get();
      const current = currentRun(snap.exists ? snap.data() : null);
      return { run: current.run, aborted: current.state === "aborted" };
    },
    async getStepAttempts(operationId) {
      const snap = await claimRef(operationId).collection("attempts").orderBy("k").get();
      return snap.docs.map(d => d.data());
    },
    async getOutcome(operationId) {
      const snap = await outcomeRef(operationId).get();
      return snap.exists ? snap.data() : null;
    },
    async putOutcome(operationId, outcome, { run = undefined }: { run?: number } = {}) {
      if (run === undefined) {
        const created = await createOnce(outcomeRef(operationId), { ...outcome, at: new Date().toISOString() });
        if (!created) throw new Error("outcome already recorded");
        return;
      }
      // Fenced to its run (C5): only while that run is the open one.
      await runTransaction(db, async tx => {
        const [state, existing] = await tx.getAll(runRef(operationId), outcomeRef(operationId));
        // The fence first: a run that was aborted or superseded is told so,
        // even when its successor has already recorded the outcome.
        const current = currentRun(state.exists ? state.data() : null);
        if (current.state !== "open" || current.run !== run) throw new RunFenced(`run ${run} may not record the outcome`);
        if (existing.exists) throw new Error("outcome already recorded");
        tx.create(outcomeRef(operationId), { ...outcome, at: new Date().toISOString() });
      });
    },
    // Reconciliation (WRITE-02, W5). An invocation's claims, by the operation
    // ids it issued (`<invocationId>/<stage>/<occurrence>`).
    async listClaims(invocationId) {
      const prefix = `${invocationId}/`;
      const snap = await db.collection("receipts").where("operationId", ">=", prefix).where("operationId", "<", `${prefix}\uf8ff`).get();
      return snap.docs.map(d => d.data());
    },
    // Every attempt is its own document, beside the receipt's resolution.
    async putAttempt(operationId, attemptId, attempt) {
      const ref = claimRef(operationId).collection("reconciliation-attempts").doc(attemptId);
      if (!(await createOnce(ref, { ...attempt, at: new Date().toISOString() }))) throw new Error(`attempt ${attemptId} already recorded`);
    },
    async getAttempts(operationId) {
      const snap = await claimRef(operationId).collection("reconciliation-attempts").orderBy("at").get();
      return snap.docs.map(d => d.data());
    },
    async getResolution(operationId) {
      const snap = await claimRef(operationId).collection("resolution").doc("final").get();
      return snap.exists ? snap.data() : null;
    },
    // Created only if absent: the first definitive resolution stands.
    async createResolution(operationId, resolution) {
      return createOnce(claimRef(operationId).collection("resolution").doc("final"), { ...resolution, at: new Date().toISOString() });
    },
  };
};

// See stores.js for the contract. Entries carry expiresAt (a Date), which a
// TTL policy on `active-executions` may also use for cleanup.
export const createFirestoreActivityStore = db => {
  const ref = operationId => db.collection("active-executions").doc(docId(operationId));
  return {
    async begin(operationId, expiresAt) {
      await ref(operationId).set({ operationId, startedAt: new Date().toISOString(), expiresAt: new Date(expiresAt) });
    },
    async end(operationId) {
      await ref(operationId).delete();
    },
    async count(now = Date.now()) {
      const snap = await db.collection("active-executions").where("expiresAt", ">", new Date(now)).count().get();
      return snap.data().count;
    },
  };
};

// See stores.js for the contract. The owner and backend are sealed into the
// ciphertext's associated data with the connection id, so editing them on the
// stored document makes the secret undecryptable rather than rebinding it.
export const createFirestoreSecretStore = (db, { box }) => {
  const ref = connectionId => db.collection("connection-secrets").doc(connectionId);
  const aad = (connectionId, { ownerUid, backend }) => JSON.stringify([connectionId, ownerUid, backend]);
  const seal = (connectionId, { ownerUid, backend, key, secret }) => ({
    ownerUid,
    backend,
    key,
    sealedSecret: box.seal(secret, aad(connectionId, { ownerUid, backend })),
    updatedAt: new Date().toISOString(),
  });
  return {
    async get(connectionId) {
      const snap = await ref(connectionId).get();
      if (!snap.exists || snap.data().deleted) return null;
      const { ownerUid, backend, key, sealedSecret } = snap.data();
      return { ownerUid, backend, key, secret: box.open(sealedSecret, aad(connectionId, { ownerUid, backend })) };
    },
    async create(connectionId, credential) {
      if (!(await createOnce(ref(connectionId), seal(connectionId, credential)))) {
        throw new ConflictError("connection id already used");
      }
    },
    // Grants attach to the connection, not to the secret, so they survive.
    async rotate(connectionId, credential) {
      await runTransaction(db, async tx => {
        const snap = await tx.get(ref(connectionId));
        checkRotation(snap.exists ? snap.data() : null, credential);
        tx.set(ref(connectionId), seal(connectionId, credential));
      });
    },
    async delete(connectionId) {
      await ref(connectionId).set({ deleted: true, deletedAt: new Date().toISOString() });
    },
  };
};
