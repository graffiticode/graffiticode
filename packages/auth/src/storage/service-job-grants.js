// Service-job issuance records (docs/m1-w6-service-worker-design.md §4).
//
//   service-job-grants/<sha256(installation:jobId:stepId)>
//     { key, installation, uid, jobId, stepId, authorization, authz,
//       writeNotAfter, issued: { writeGrant, observeGrant },   immutable
//       period, periodCap, seq, observeGrant, observeNotAfter, current observation
//       executionRef, revokedAt, createdAt, updatedAt }
//
// Every change is one transaction over one record (`transact`): the function
// is given the record as it stands (or null) and returns what to write (or
// nothing) and what to answer. Firestore retries it on contention, so two
// concurrent binds of an execution reference serialize and the second sees
// the first's. The memory store is the same contract, for route tests.

import { createHash } from "node:crypto";
import { getFirestore } from "../firebase.js";

export const SERVICE_JOB_GRANTS = "service-job-grants";

/** @param {string} key the issuance key, `installation:jobId:stepId` */
export const issuanceRecordId = key => createHash("sha256").update(key).digest("hex");

/**
 * @typedef {{ write?: object | null, result: any }} TransactStep
 * @typedef {{ get(id: string): Promise<any>, transact(id: string, fn: (current: any) => TransactStep): Promise<any> }} IssuanceStore
 */

/** @returns {IssuanceStore} */
export const createFirestoreIssuanceStore = ({ db = getFirestore() } = {}) => {
  const ref = id => db.collection(SERVICE_JOB_GRANTS).doc(id);
  return {
    get: async id => {
      const snap = await ref(id).get();
      return snap.exists ? snap.data() : null;
    },
    transact: (id, fn) => db.runTransaction(async tx => {
      const snap = await tx.get(ref(id));
      const { write = null, result } = fn(snap.exists ? snap.data() : null);
      if (write) tx.set(ref(id), write);
      return result;
    }),
  };
};

/** @returns {IssuanceStore & { records: Map<string, any> }} */
export const createMemoryIssuanceStore = () => {
  const records = new Map();
  const copy = v => (v == null ? null : structuredClone(v));
  return {
    records,
    get: async id => copy(records.get(id)),
    transact: async (id, fn) => {
      const { write = null, result } = fn(copy(records.get(id)));
      if (write) records.set(id, copy(write));
      return result;
    },
  };
};
