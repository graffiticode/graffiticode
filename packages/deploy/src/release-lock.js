// The shared release/canary lock and canary run records (docs/i4-language-release-plan.md, "Canary as part of release
// completion"). They live in their own Firestore database, `coordination`, so the canary's write access can be granted
// for that database alone (not for the revisions database, which holds compiler-admission records).
//
//   locks/release-canary      at most one holder: a release (from promotion until `gc-deploy complete`) or a canary run
//   canary-runs/<execution>   a canary run's owner-permission baseline, written BEFORE it narrows anything
//
// Rules (owner review 2026-12-17):
// - Every change is a conditional write (create only if absent; update only the version that was read). Nothing is ever
//   deleted: the project's IAM deny policy firestore-no-deletes (configs/iam/firestore-no-deletes.json) refuses document
//   deletes to every principal but the runtime services. An unlocked lock is a free record ({ state: "free" }); release
//   and clear replace the lease with one, and acquisition replaces a free record only at the version it read.
// - The lock document's raw version (readLockDocument) is kept apart from its logical state (readLock): a missing
//   document or a free record is free (null); a held or blocked lease is a lease; anything else fails closed.
// - Ownership is a fresh random token returned by acquire; every ownership-sensitive operation must present it, so an old
//   process can never act on a newer lease that happens to have the same holder name.
// - Expiry is not completion. A lease past its expiry is still held; it reports itself stale and needs recovery. Nothing
//   takes it over automatically.
// - A release reserves exactly one child canary execution atomically (reserveChild); only the execution that adopts that
//   reservation (adoptChild) runs as the child. A second reservation, or a second adoption, is refused.
// - While a canary run has narrowed permissions that are not yet verified restored (lock.openRun is set), the lock cannot
//   be released or cleared; only a recovery run that restores and verifies the persisted baseline closes it.
// - A failed completion blocks the lock; it refuses everything until an operator clears it with a reason.
// - Contention (LockHeldError) is reported only when a re-read shows a different owner. Any other Firestore failure is an
//   Error, never mistaken for contention.
import { createHash, randomBytes } from "node:crypto";

// Firestore's REST value encoding for coordination records (maps included; the revisions encoder has none).
const encode = value => {
  if (value === null) return { nullValue: null };
  if (Array.isArray(value)) return { arrayValue: { values: value.map(encode) } };
  if (Number.isInteger(value)) return { integerValue: String(value) };
  if (typeof value === "string") return { stringValue: value };
  if (typeof value === "boolean") return { booleanValue: value };
  if (typeof value === "object") return { mapValue: { fields: encodeFields(value) } };
  throw new Error(`cannot store ${typeof value} in a coordination record`);
};
const decode = value => {
  if ("stringValue" in value) return value.stringValue;
  if ("integerValue" in value) return Number(value.integerValue);
  if ("timestampValue" in value) return value.timestampValue;
  if ("booleanValue" in value) return value.booleanValue;
  if ("nullValue" in value) return null;
  if ("arrayValue" in value) return (value.arrayValue.values ?? []).map(decode);
  if ("mapValue" in value) return decodeFields(value.mapValue.fields);
  throw new Error("unexpected value in a coordination record");
};
export const encodeFields = record => Object.fromEntries(Object.entries(record).filter(([, v]) => v !== undefined).map(([k, v]) => [k, encode(v)]));
export const decodeFields = fields => Object.fromEntries(Object.entries(fields ?? {}).map(([k, v]) => [k, decode(v)]));

export const COORDINATION_DATABASE = "coordination";
export const LOCK_DOCUMENT = "locks/release-canary";
export const RUNS_COLLECTION = "canary-runs";
export const CLEARS_COLLECTION = "lock-clears";
export const KINDS = ["release", "canary"];
export const TTL_MS = { release: 3 * 60 * 60 * 1000, canary: 30 * 60 * 1000 };
export const FREE = "free";
export const LEASE_STATES = ["held", "blocked"];
export const CHILD_STATES = ["reserved", "running", "passed", "failed", "revoked"];

// Validating the stored lock record (#640 review). Any shape not written by this module fails closed, before any write:
// a record is never read as free, as contention, or overwritten unless it is exactly a free record or a well-formed lease.
const isInt = v => Number.isInteger(v) && v >= 0;
const isTime = v => Number.isFinite(v) && v > 0;
const isText = v => typeof v === "string" && v.length > 0;
const isObject = v => v !== null && typeof v === "object" && !Array.isArray(v);
const onlyKeys = (record, allowed) => Object.keys(record).every(k => allowed.includes(k));
const validChild = c => isObject(c) && isText(c.reservation) && CHILD_STATES.includes(c.state) && isInt(c.epoch) && (c.execution === undefined || isText(c.execution));
const FREE_KEYS = ["state", "freedAt", "previous"];
const PREVIOUS_KEYS = ["holder", "kind", "acquisition", "epoch", "how", "audit"];
const LEASE_KEYS = ["holder", "kind", "token", "state", "epoch", "acquiredAt", "expiresAt", "note", "reason", "blockedAt", "openRun", "child", "rollback", "rolledBack", "retiredChildren"];
const validFree = r => onlyKeys(r, FREE_KEYS) && r.state === FREE && isTime(r.freedAt) && isObject(r.previous) && onlyKeys(r.previous, PREVIOUS_KEYS) &&
  isText(r.previous.holder) && KINDS.includes(r.previous.kind) && /^[0-9a-f]{32}$/.test(r.previous.acquisition ?? "") && isInt(r.previous.epoch) &&
  ["released", "cleared"].includes(r.previous.how) && (r.previous.how === "cleared" ? isText(r.previous.audit) : r.previous.audit === undefined);
const validLease = r => onlyKeys(r, LEASE_KEYS) && LEASE_STATES.includes(r.state) && KINDS.includes(r.kind) && isText(r.holder) && r.holder.startsWith(`${r.kind}:`) &&
  isText(r.token) && isInt(r.epoch) && isTime(r.acquiredAt) && isTime(r.expiresAt) &&
  (r.state === "blocked" ? isText(r.reason) : r.reason === undefined) &&
  (r.openRun === undefined || isText(r.openRun)) &&
  (r.child === undefined || (r.kind === "release" && validChild(r.child))) &&
  (r.rollback === undefined || (r.kind === "release" && isObject(r.rollback) && isInt(r.rollback.epoch) && r.rollback.epoch === r.epoch)) &&
  (r.rolledBack === undefined || (isObject(r.rolledBack) && isInt(r.rolledBack.epoch))) &&
  (r.retiredChildren === undefined || (Array.isArray(r.retiredChildren) && r.retiredChildren.every(validChild)));
// The logical state of one lock document snapshot ({ record, updateTime } or null): null when free (never written, or a
// valid free record); the snapshot itself when it is a valid lease. Anything else throws, so nothing writes over it.
export const lockState = doc => {
  if (!doc) return null;
  const r = doc.record;
  if (isObject(r) && r.state === FREE && validFree(r)) return null;
  if (isObject(r) && validLease(r)) return doc;
  throw new Error(`Unrecognized release/canary lock record (state ${JSON.stringify(r?.state ?? null)}); refusing to act on it.`);
};

export class LockHeldError extends Error {
  constructor(record, now = Date.now()) {
    super(record.state === "blocked"
      ? `The release/canary lock is blocked by ${record.holder} (${record.reason ?? "no reason recorded"}); an operator must clear it with a reason.`
      : Number(record.expiresAt) <= now
        ? `The release/canary lock held by ${record.holder} is stale (lease expired ${new Date(Number(record.expiresAt)).toISOString()} without completion); it needs recovery.`
        : `The release/canary lock is held by ${record.holder} until ${new Date(Number(record.expiresAt)).toISOString()}.`);
    this.record = record;
  }
}
// A write from an older lease epoch (superseded by a rollback), or under a frozen lease.
export class EpochError extends Error {}
const fenced = (current, epoch) => {
  if (current.record.rollback) throw new EpochError("The release is rolling back; writes from its earlier completion are refused.");
  if ((current.record.epoch ?? 0) !== epoch) throw new EpochError(`Lease epoch ${epoch} was superseded by epoch ${current.record.epoch ?? 0} (a rollback came between); its writes are refused.`);
};

export class NotOwnerError extends Error {}

// A short digest of owner permissions, as the canary reports them (canary-result) and completion compares them.
export const permissionsHash = permissions => createHash("sha256").update(JSON.stringify(permissions ?? null)).digest("hex").slice(0, 16);
export const releaseHolder = (service, releaseId) => `release:${service}:${releaseId}`;
export const canaryHolder = execution => `canary:${execution}`;
const newToken = () => randomBytes(16).toString("hex");
// What a run record keeps of the acquisition it ran under: a digest, never the token itself.
export const acquisitionDigest = lockToken => createHash("sha256").update(`acquisition:${lockToken}`).digest("hex").slice(0, 32);
// Executions that may still be running under a lock: a canary's own, and a release's adopted child that has not finished.
export const activeExecutions = record => [
  ...(record.kind === "canary" ? [record.holder.slice("canary:".length)] : []),
  ...(record.child?.state === "running" && record.child.execution ? [record.child.execution] : []),
];
const ok = status => status >= 200 && status < 300;
const describe = res => `${res.status}${res.json?.error?.status ? ` ${res.json.error.status}` : ""}`;

// `firestore(method, resource, body)` -> { status, json }, as createFirestoreRest returns.
// `lock status` output from ONE validated snapshot of the lock document (#640 review: never a second read). The
// acquisition token is ownership: never printed; its digest identifies the lease (lock clear --acquisition).
export function lockStatusText(doc, now = Date.now()) {
  const lease = lockState(doc);
  if (!lease) {
    const previous = doc?.record.previous;
    return `The release/canary lock is free.${previous ? ` Last: ${previous.holder} (acquisition ${previous.acquisition}), ${previous.how}.` : ""}`;
  }
  const { token, ...shown } = lease.record;
  return JSON.stringify({ ...shown, acquisition: acquisitionDigest(token), stale: shown.state === "held" && shown.expiresAt <= now }, null, 2);
}

export function createCoordination({ project, firestore, now = () => Date.now(), token = newToken }) {
  const root = `projects/${project}/databases/${COORDINATION_DATABASE}/documents`;
  const lockPath = `${root}/${LOCK_DOCUMENT}`;
  const runPath = execution => `${root}/${RUNS_COLLECTION}/${encodeURIComponent(execution)}`;
  const clearPath = id => `${root}/${CLEARS_COLLECTION}/${id}`;
  const get = async path => {
    const res = await firestore("GET", path);
    if (res.status === 404) return null;
    if (!ok(res.status)) throw new Error(`Reading ${path.slice(root.length + 1)} failed: ${describe(res)}`);
    return { record: decodeFields(res.json.fields), updateTime: res.json.updateTime };
  };
  // Raw: the lock document as stored, with its version (null if it was never written).
  const readLockDocument = () => get(lockPath);
  // Logical: null when free (no document, or a free record); the lease otherwise. An unrecognized record fails closed.
  const leaseOf = lockState;
  const readLock = async () => leaseOf(await readLockDocument());
  // What a free record keeps of the lease it replaced: who held it and how it ended, never the token or its child.
  const freeRecord = (current, how, extra = {}) => ({
    state: FREE,
    freedAt: now(),
    previous: { holder: current.record.holder, kind: current.record.kind, acquisition: acquisitionDigest(current.record.token), epoch: current.record.epoch ?? 0, how, ...extra },
  });
  const at = current => `currentDocument.updateTime=${encodeURIComponent(current.updateTime)}`;
  // A conditional write that did not apply: contention only if the document now has another owner (or another version
  // that is not ours); otherwise a plain failure.
  const failed = async (res, what, ours) => {
    if (res.status === 409 || res.status === 412 || ["ALREADY_EXISTS", "FAILED_PRECONDITION", "ABORTED"].includes(res.json?.error?.status)) {
      const now_ = await readLock();
      if (now_ && now_.record.token !== ours) throw new LockHeldError(now_.record, now());
    }
    throw new Error(`${what} failed: ${describe(res)}`);
  };
  const owned = async lockToken => {
    const current = await readLock();
    if (!current) throw new NotOwnerError("The release/canary lock is not held.");
    if (current.record.token !== lockToken) throw new NotOwnerError(`The release/canary lock is held by ${current.record.holder} under another acquisition.`);
    return current;
  };
  const update = async (current, record, what) => {
    const res = await firestore("PATCH", `${lockPath}?${at(current)}`, { fields: encodeFields(record) });
    if (!ok(res.status)) await failed(res, what, current.record.token);
    return { record, updateTime: res.json.updateTime };
  };

  return {
    readLock,
    readLockDocument,
    readRun: execution => get(runPath(execution)),
    // -> { token, record }. Refuses (LockHeldError) whenever a lease exists: held, stale or blocked. A free lock is taken
    // by creating the document if there is none, or by replacing the free record at exactly the version read: of two
    // contenders, one write applies and the other fails its precondition. The new lease is a fresh record (fresh token,
    // epoch 0, no child, open run or freeze): nothing of an earlier lease carries over.
    // A rollback's fresh acquisition is created frozen (`frozen`), in the same conditional create: nothing can complete
    // under it before the traffic change. Every lease starts at epoch 0; each freeze advances it (see freezeForRollback).
    /** @param {{ holder: string, kind: string, ttlMs?: number, note?: string, frozen?: false | { release: string, restoreTraffic: object } }} args */
    async acquire({ holder, kind, ttlMs = TTL_MS[kind], note, frozen = false }) {
      if (!KINDS.includes(kind)) throw new Error(`Unknown lock kind ${kind}`);
      if (!holder || !holder.startsWith(`${kind}:`)) throw new Error(`Lock holder ${holder} does not name a ${kind}`);
      const doc = await readLockDocument();
      const lease = leaseOf(doc);
      if (lease) throw new LockHeldError(lease.record, now());
      if (frozen && kind !== "release") throw new Error("Only a release lock is taken frozen for rollback.");
      const record = { holder, kind, token: token(), state: "held", epoch: 0, acquiredAt: now(), expiresAt: now() + ttlMs, ...(note ? { note } : {}), ...(frozen ? { rollback: { ...(typeof frozen === "object" ? frozen : {}), frozenAt: now(), fresh: true, epoch: 0 } } : {}) };
      const res = await firestore("PATCH", `${lockPath}?${doc ? at(doc) : "currentDocument.exists=false"}`, { fields: encodeFields(record) });
      if (!ok(res.status)) await failed(res, "Taking the release/canary lock", record.token);
      return { token: record.token, record };
    },
    // True only for the current acquisition, held and not blocked (stale counts: the holder may still finish).
    async holds(lockToken) {
      const current = await readLock();
      return Boolean(current && current.record.token === lockToken && current.record.state === "held");
    },
    // `epoch`, when given, is the lease epoch the caller's completion evidence was made under: evidence from before a
    // rollback (an older epoch) never unlocks. A frozen lease is never released here (only cleared, with a reason).
    /** @param {{ token: string, epoch?: number }} args */
    async release({ token: lockToken, epoch }) {
      const current = await owned(lockToken);
      if (current.record.state !== "held") throw new LockHeldError(current.record, now());
      if (current.record.rollback) throw new Error("The release is rolling back; its lock is not released until the rollback has finished.");
      if (epoch !== undefined && (current.record.epoch ?? 0) !== epoch) throw new Error(`Completion evidence from lease epoch ${epoch} does not unlock epoch ${current.record.epoch ?? 0} (a rollback came between).`);
      if (current.record.openRun) throw new Error(`Canary run ${current.record.openRun} has not verified its permissions restored; recover it first.`);
      await update(current, freeRecord(current, "released"), "Releasing the release/canary lock");
      return current.record;
    },
    // The caller's lease epoch is still current and not frozen: an older completion's writes stop here.
    /** @param {{ token: string, epoch: number }} args */
    async assertEpoch({ token: lockToken, epoch }) {
      const current = await owned(lockToken);
      fenced(current, epoch);
      return current.record;
    },
    // `epoch`, when given, fences the block to that lease epoch: a completion from before a rollback never blocks a
    // later epoch's lease, nor a frozen one.
    /** @param {{ token: string, reason: string, epoch?: number }} args */
    async block({ token: lockToken, reason, epoch }) {
      const current = await owned(lockToken);
      if (epoch !== undefined) fenced(current, epoch);
      return (await update(current, { ...current.record, state: "blocked", reason, blockedAt: now() }, "Blocking the release/canary lock")).record;
    },
    // Operator: clear a blocked or stale lock, naming its holder, with a reason. Refused while a run is unrestored, and
    // unless every execution that may still run under it (activeExecutions) is in `stopped` (confirmed finished by the
    // caller). `acquisition`, when given, pins the clear to that exact lease (acquisitionDigest, as `lock status` shows
    // it): a newer lease under the same holder name is refused. The audit record (lock-clears/<id>) is written before the
    // lease is replaced by a free record (at the version read), and updated with the outcome.
    /** @param {{ holder: string, reason?: string, by?: string | null, stopped?: string[], acquisition?: string }} args (reason is required: checked at run time) */
    async clear({ holder, reason, by = null, stopped = [], acquisition }) {
      if (!reason) throw new Error("Clearing the release/canary lock needs a reason.");
      const current = await readLock();
      if (!current) throw new Error("The release/canary lock is not held.");
      if (current.record.holder !== holder) throw new Error(`The lock is held by ${current.record.holder}, not ${holder}.`);
      if (acquisition !== undefined && acquisitionDigest(current.record.token) !== acquisition) throw new Error(`The lock held by ${holder} is acquisition ${acquisitionDigest(current.record.token)}, not ${acquisition}; not cleared.`);
      if (current.record.state === "held" && Number(current.record.expiresAt) > now()) throw new Error(`The lock held by ${holder} is live until ${new Date(Number(current.record.expiresAt)).toISOString()}; it can be cleared only once blocked or stale.`);
      if (current.record.openRun) throw new Error(`Canary run ${current.record.openRun} has not verified its permissions restored; recover it first.`);
      const running = activeExecutions(current.record).filter(e => !stopped.includes(e));
      if (running.length) throw new Error(`Execution(s) ${running.join(", ")} may still be running under this lock; confirm they have stopped first.`);
      const { token: _token, ...shown } = current.record;
      const id = `${now()}-${token().slice(0, 8)}`;
      const audit = { lock: shown, acquisition: acquisitionDigest(current.record.token), reason, by, stopped, outcome: "pending", at: now() };
      const created = await firestore("PATCH", `${clearPath(id)}?currentDocument.exists=false`, { fields: encodeFields(audit) });
      if (!ok(created.status)) throw new Error(`Recording the lock clear failed: ${describe(created)}; the lock was not cleared.`);
      const res = await firestore("PATCH", `${lockPath}?${at(current)}`, { fields: encodeFields(freeRecord(current, "cleared", { audit: id })) });
      const outcome = ok(res.status) ? "cleared" : `failed: ${describe(res)}`;
      const recorded = await firestore("PATCH", clearPath(id), { fields: encodeFields({ ...audit, outcome, finishedAt: now() }) });
      if (!ok(res.status)) throw new Error(`Clearing the release/canary lock failed: ${describe(res)} (audit ${id})`);
      return { ...shown, clearedAt: now(), clearReason: reason, audit: id, auditOutcomeRecorded: ok(recorded.status) };
    },
    readClear: id => get(clearPath(id)),
    // Release: reserve the one child canary execution of this lease. -> reservation id.
    /** @param {{ token: string, epoch?: number }} args */
    async reserveChild({ token: lockToken, epoch }) {
      const current = await owned(lockToken);
      if (epoch !== undefined) fenced(current, epoch);
      if (current.record.state !== "held") throw new LockHeldError(current.record, now());
      if (current.record.kind !== "release") throw new Error("Only a release reserves a child canary.");
      if (current.record.rollback) throw new Error("This release is rolling back; no child canary is reserved under its lease.");
      if (current.record.child) throw new Error(`This release already reserved child canary ${current.record.child.reservation} (${current.record.child.state}).`);
      const reservation = token();
      await update(current, { ...current.record, child: { reservation, state: "reserved", epoch: current.record.epoch ?? 0, reservedAt: now() } }, "Reserving the child canary");
      return reservation;
    },
    // Canary started by a release: adopt the reservation, exactly once. -> the parent's lock token (for run records).
    async adoptChild({ holder, reservation, execution }) {
      const current = await readLock();
      if (!current || current.record.holder !== holder || current.record.state !== "held") throw new Error(`The lock is not held by ${holder}; nothing to adopt.`);
      const child = current.record.child;
      if (!child || child.reservation !== reservation) throw new Error("No matching child canary reservation.");
      if (child.execution) throw new Error(`The child canary reservation was already adopted by ${child.execution}.`);
      if (child.state !== "reserved") throw new Error(`The child canary reservation is ${child.state}.`);
      if (current.record.rollback) throw new Error("The release is rolling back; the child canary reservation cannot be adopted.");
      await update(current, { ...current.record, child: { ...child, execution, state: "running", adoptedAt: now() } }, "Adopting the child canary");
      return current.record.token;
    },
    // Release (rollback): one conditional write that freezes the lease, so no child canary can be reserved, adopted,
    // opened or narrowed under it any more, and revokes a reservation no execution has adopted. If any other write lands
    // between the read and this write (an adoption, say), the write fails its precondition and the freeze is retried
    // from a fresh read. -> the record as frozen: its child is exactly what may still run (see activeExecutions).
    /** @param {{ token: string, intent?: object, attempts?: number }} args */
    async freezeForRollback({ token: lockToken, intent = {}, attempts = 5 }) {
      for (let i = 0; i < attempts; i += 1) {
        const current = await owned(lockToken);
        if (current.record.rollback) return current.record;
        const child = current.record.child;
        const frozen = {
          ...current.record,
          epoch: (current.record.epoch ?? 0) + 1,
          rollback: { ...intent, frozenAt: now(), epoch: (current.record.epoch ?? 0) + 1 },
          ...(child?.state === "reserved" ? { child: { ...child, state: "revoked", revokedAt: now() } } : {}),
        };
        const res = await firestore("PATCH", `${lockPath}?${at(current)}`, { fields: encodeFields(frozen) });
        if (ok(res.status)) return frozen;
        if (!(res.status === 409 || res.status === 412 || ["FAILED_PRECONDITION", "ABORTED"].includes(res.json?.error?.status))) throw new Error(`Freezing the lock for rollback failed: ${describe(res)}`);
      }
      throw new Error(`Freezing the lock for rollback lost ${attempts} races; try again.`);
    },
    // Release (after a successful rollback): lift the freeze, so the rolled-back release can be completed. Only the owner.
    // Only the finalizer of this exact freeze (its epoch) lifts it: an older rollback's receipt never lifts a newer
    // freeze, nor retires the child that freeze is waiting on.
    /** @param {{ token: string, epoch?: number }} args */
    async endRollback({ token: lockToken, epoch }) {
      if (!Number.isInteger(epoch)) throw new Error("Ending a rollback freeze names its epoch.");
      const current = await owned(lockToken);
      if (!current.record.rollback) {
        if (current.record.rolledBack?.epoch === epoch && (current.record.epoch ?? 0) === epoch) return current.record;
        throw new Error(`The lease is not frozen at epoch ${epoch}; nothing to lift.`);
      }
      if ((current.record.epoch ?? 0) !== epoch || current.record.rollback.epoch !== epoch) throw new EpochError(`The rollback freeze is at epoch ${current.record.epoch ?? 0}, not ${epoch}; an older rollback does not lift it.`);
      const { rollback, child, ...rest } = current.record;
      const record = { ...rest, rolledBack: { ...rollback, endedAt: now() }, ...(child ? { retiredChildren: [...(rest.retiredChildren ?? []), { ...child, retiredBy: "rollback" }] } : {}) };
      await update(current, record, "Ending the rollback freeze");
      return record;
    },
    /** @param {{ reservation: string, execution: string, outcome: string, summary?: string }} args */
    async finishChild({ reservation, execution, outcome, summary }) {
      const current = await readLock();
      const child = current?.record.child;
      if (!child || child.reservation !== reservation || child.execution !== execution) throw new Error("This execution does not own the child canary reservation.");
      await update(current, { ...current.record, child: { ...child, state: outcome, summary, finishedAt: now() } }, "Recording the child canary");
    },
    // Canary: persist the baseline BEFORE narrowing, and mark the lock's open run. Both must succeed, or nothing narrows.
    /** @param {{ token: string, execution: string, connectionId?: string, baseline: unknown[], parent?: string }} args (connectionId is required: checked at run time) */
    async openRun({ token: lockToken, execution, connectionId, baseline, parent }) {
      if (!connectionId) throw new Error("A canary run record names its connection.");
      const current = await owned(lockToken);
      if (current.record.rollback) throw new Error("The release is rolling back; nothing narrows under its lease.");
      if (current.record.openRun && current.record.openRun !== execution) throw new Error(`Canary run ${current.record.openRun} is still open.`);
      const runRes = await firestore("PATCH", `${runPath(execution)}?currentDocument.exists=false`, { fields: encodeFields({ execution, connectionId, acquisition: acquisitionDigest(lockToken), parent: parent ?? null, baseline: JSON.stringify(baseline), state: "narrowing", openedAt: now() }) });
      if (!ok(runRes.status) && !(runRes.json?.error?.status === "ALREADY_EXISTS" && current.record.openRun === execution)) throw new Error(`Recording the canary baseline failed: ${describe(runRes)}`);
      if (current.record.openRun !== execution) await update(current, { ...current.record, openRun: execution }, "Marking the open canary run");
    },
    // Canary, before each narrowing: the lease is still this run's acquisition, not blocked, its run is the lock's open
    // run and still narrowing, and (as a child) it is still the running child. Otherwise nothing narrows.
    async assertNarrowAllowed({ token: lockToken, execution }) {
      const current = await owned(lockToken);
      if (current.record.state !== "held") throw new Error(`The release/canary lock is ${current.record.state}; not narrowing.`);
      if (current.record.rollback) throw new Error("The release is rolling back; not narrowing.");
      if (current.record.openRun !== execution) throw new Error(`Run ${execution} is not the lock's open run; not narrowing.`);
      const child = current.record.child;
      if (current.record.kind === "release" && (child?.execution !== execution || child.state !== "running")) throw new Error(`Run ${execution} is not this release's running child; not narrowing.`);
      const run = await get(runPath(execution));
      if (run?.record.state !== "narrowing") throw new Error(`Run ${execution} is ${run?.record.state ?? "missing"}; not narrowing.`);
    },
    // Canary or recovery: the baseline is back on the run's own connection and was read back equal. Idempotent: an
    // interrupted close (run recorded, open run not yet cleared) is finished by calling it again.
    async closeRun({ execution, connectionId, restoredBy, verified, restoreChecks = {} }) {
      if (verified !== true) throw new Error("A run closes only with verified restoration.");
      const run = await get(runPath(execution));
      if (!run) throw new Error(`No canary run record ${execution}.`);
      if (run.record.connectionId !== connectionId) throw new Error(`Run ${execution} narrowed connection ${run.record.connectionId}, not ${connectionId}; not closed.`);
      if (run.record.state !== "restored-verified") {
        const runRes = await firestore("PATCH", `${runPath(execution)}?${at(run)}`, { fields: encodeFields({ ...run.record, state: "restored-verified", restoredBy, restoreChecks, restoredAt: now() }) });
        if (!ok(runRes.status)) throw new Error(`Recording the restoration failed: ${describe(runRes)}`);
      }
      const current = await readLock();
      if (current?.record.openRun === execution) {
        const { openRun: _openRun, ...rest } = current.record;
        await update(current, rest, "Closing the open canary run");
      }
    },
  };
}
