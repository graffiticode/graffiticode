// The shared release/canary lock (docs/i4-language-release-plan.md, "Canary as part of release completion").
//
// One Firestore document, `locks/release-canary` in the `revisions` database, held by at most one release or one
// canary execution at a time, across machines. A release holds it from promotion until its release-triggered canary
// has passed and restoration has been verified (gc-deploy complete). A scheduled or manual canary takes it for its
// own run; a canary started by a release runs as that release's child and takes nothing.
//
// Every change is a conditional write, so two holders can never both believe they hold it:
// - acquire creates the document only if it does not exist (currentDocument.exists=false), or replaces an expired
//   `held` lock only if it is unchanged since it was read (currentDocument.updateTime);
// - release, block and clear delete or update only the version that was read, and only for the named holder.
// A lock whose release completion failed is `blocked`: it never expires, and nothing can take it until an operator
// clears it with a reason (gc-deploy lock clear). That is how "the next release only after those checks pass" holds.
import { decodeFields, encodeFields, REVISIONS_DATABASE } from "./revisions.js";

export const LOCK_DOCUMENT = "locks/release-canary";
export const KINDS = ["release", "canary"];
export const TTL_MS = { release: 3 * 60 * 60 * 1000, canary: 30 * 60 * 1000 };

export class LockHeldError extends Error {
  constructor(record) {
    super(record.state === "blocked"
      ? `The release/canary lock is blocked by ${record.holder} (${record.reason ?? "no reason recorded"}); an operator must clear it with a reason.`
      : `The release/canary lock is held by ${record.holder} until ${new Date(record.expiresAt).toISOString()}.`);
    this.record = record;
  }
}

export const releaseHolder = (service, releaseId) => `release:${service}:${releaseId}`;
export const canaryHolder = execution => `canary:${execution}`;
const lockPath = project => `projects/${project}/databases/${REVISIONS_DATABASE}/documents/${LOCK_DOCUMENT}`;
const ok = status => status >= 200 && status < 300;
// A lost race: the document was created or changed (or deleted) after it was read.
const RACE = ["ALREADY_EXISTS", "FAILED_PRECONDITION", "ABORTED", "NOT_FOUND"];
const raced = res => res.status === 409 || res.status === 412 || RACE.includes(res.json?.error?.status);

// `firestore(method, resource, body)` -> { status, json }, as createFirestoreRest returns.
export function createReleaseLock({ project, firestore, now = () => Date.now() }) {
  const path = lockPath(project);
  const read = async () => {
    const res = await firestore("GET", path);
    if (res.status === 404) return null;
    if (!ok(res.status)) throw new Error(`Reading the release/canary lock failed: ${res.status}`);
    return { record: decodeFields(res.json.fields), updateTime: res.json.updateTime };
  };
  const write = (query, record) => firestore("PATCH", `${path}?${query}`, { fields: encodeFields(record) });
  const expired = record => record.state === "held" && Number(record.expiresAt) <= now();

  return {
    read,
    // -> { record, updateTime }. Throws LockHeldError when someone else holds it (or it is blocked).
    async acquire({ holder, kind, ttlMs = TTL_MS[kind], note }) {
      if (!KINDS.includes(kind)) throw new Error(`Unknown lock kind ${kind}`);
      if (!holder || !holder.startsWith(`${kind}:`)) throw new Error(`Lock holder ${holder} does not name a ${kind}`);
      const record = { holder, kind, state: "held", acquiredAt: now(), expiresAt: now() + ttlMs, ...(note ? { note } : {}) };
      const current = await read();
      if (!current) {
        const res = await write("currentDocument.exists=false", record);
        if (ok(res.status)) return { record, updateTime: res.json.updateTime };
        if (raced(res)) throw new LockHeldError((await read())?.record ?? { holder: "(unknown)", state: "held", expiresAt: now() });
        throw new Error(`Taking the release/canary lock failed: ${res.status}`);
      }
      if (!expired(current.record)) throw new LockHeldError(current.record);
      // An expired lease is replaced only if nobody changed it since it was read; the takeover is recorded.
      const takeover = { ...record, tookOverFrom: current.record.holder, tookOverExpiredAt: current.record.expiresAt };
      const res = await write(`currentDocument.updateTime=${encodeURIComponent(current.updateTime)}`, takeover);
      if (ok(res.status)) return { record: takeover, updateTime: res.json.updateTime };
      if (raced(res)) throw new LockHeldError((await read())?.record ?? current.record);
      throw new Error(`Taking the expired release/canary lock failed: ${res.status}`);
    },
    // True only if `holder` holds it now (held, unexpired) — the check a child canary makes.
    async heldBy(holder) {
      const current = await read();
      return Boolean(current && current.record.holder === holder && current.record.state === "held" && !expired(current.record));
    },
    // Releases the holder's lock. Refuses if someone else holds it or it is blocked.
    async release({ holder }) {
      const current = await read();
      if (!current) throw new Error(`The release/canary lock is not held (expected ${holder}).`);
      if (current.record.holder !== holder) throw new LockHeldError(current.record);
      if (current.record.state !== "held") throw new LockHeldError(current.record);
      const res = await firestore("DELETE", `${path}?currentDocument.updateTime=${encodeURIComponent(current.updateTime)}`);
      if (!ok(res.status)) throw new Error(`Releasing the release/canary lock failed: ${res.status}`);
      return current.record;
    },
    // Release completion failed: keep the lock, blocked, so no release or canary can start until it is cleared.
    async block({ holder, reason }) {
      const current = await read();
      if (!current || current.record.holder !== holder) throw new Error(`Cannot block the release/canary lock: not held by ${holder}.`);
      const record = { ...current.record, state: "blocked", reason, blockedAt: now() };
      const res = await write(`currentDocument.updateTime=${encodeURIComponent(current.updateTime)}`, record);
      if (!ok(res.status)) throw new Error(`Blocking the release/canary lock failed: ${res.status}`);
      return record;
    },
    // Operator action after a failed completion has been resolved: removes the named holder's lock, with a reason.
    // Returns the cleared record so the caller can record it.
    async clear({ holder, reason }) {
      if (!reason) throw new Error("Clearing the release/canary lock needs a reason.");
      const current = await read();
      if (!current) throw new Error("The release/canary lock is not held.");
      if (current.record.holder !== holder) throw new Error(`The lock is held by ${current.record.holder}, not ${holder}.`);
      const res = await firestore("DELETE", `${path}?currentDocument.updateTime=${encodeURIComponent(current.updateTime)}`);
      if (!ok(res.status)) throw new Error(`Clearing the release/canary lock failed: ${res.status}`);
      return { ...current.record, clearedAt: now(), clearReason: reason };
    },
  };
}
