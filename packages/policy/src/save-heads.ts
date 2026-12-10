// Save heads (M1/W6, docs/m1-w6-service-worker-design.md §6; plan D-5): which
// attempt of one save is current, for one user in one installation, and the
// execution it ran as. Policy keeps it, beside the keys and command records it
// commits with (D2a).
//
//   save-heads/{installation}:{uid}:{identity}
//     { installation, uid, identity, connectionId, taskId, attempt, key, ref, createdAt, updatedAt }
//
// `identity` is the save's identity: the hex digest in the console's
// saveWriteKey ("save:" + sha256(item|task|connection)). Attempt 1's
// idempotency key is that key itself, so the console's first save and a
// job's first save are one invocation; attempt n > 1 is `save:<identity>:<n>`,
// derived from the identity and the number, never from a job.
//
// A store implements, each as one transaction:
//   resolve({ installation, uid, identity })
//     -> { attempt, ref, source: "head" | "key" } | null      read only
//     The head; or, with none, attempt 1's key when something holds it (a
//     command or a legacy invocation allocated before the head existed).
//     Nothing is created.
//   submit({ installation, uid, identity, allocation })
//     -> outcome (below)                     throws SaveHeadRefused, CommandRefused
//     With no head and no attempt-1 key: the head at attempt 1, and attempt
//     1's command (key, sequence, invocation, command with its dispatch
//     intent, request), together or not at all. With an attempt already
//     there: that attempt, as `reused` (the same binding) or `adoptable`
//     (the same save, another scope or deadline); a head is recorded for an
//     attempt-1 key that had none.
//   claimRetry({ installation, uid, identity, fromAttempt, allocation })
//     -> outcome                             throws SaveHeadRefused, CommandRefused
//     Compare-and-set from attempt n (a cleanly failed command) to n + 1,
//     allocating n + 1's command in the same transaction. A head already
//     past n answers its attempt `adoptable`: the claimant lost the race.
//
// An outcome is { kind: "new" | "reused" | "adoptable", attempt } with
// { protocol: "command", command } or { protocol: "legacy", invocationId, seq }.
//
// `allocation` is what commands.allocate takes, but the idempotency key,
// which is the attempt's. Its binding (connection, task, input digest, and
// any scope digest and deadline) is compared with the attempt's:
//   - the same save (installation and uid, by the head's namespace; the same
//     connection, task and input digest) with the same scope and deadline:
//     `reused`;
//   - the same save with another scope or deadline: `adoptable`;
//   - anything else: refused `idempotency-key-reused`, as today, and nothing
//     is written.
//
// A retry is claimed only from a command whose every occurrence is `failed`
// now, with no repair holding any of them, no admitted repair still running,
// and whose own status is `failed`. The claim marks it `supersededBy` the
// next attempt, in the same transaction, and repair admission
// (command-records.ts claimRepair, repairGate) refuses a superseded original
// and records itself on the original (`admittedRepairs`). Both write the
// original, so whichever commits second sees the other: a repair admitted
// first blocks the claim until it finishes; a claim first refuses every
// repair of it, including one allocated before the claim.
// Anything else is `attempt-not-retryable` (its detail names the status): a
// partial or uncertain attempt goes to repair or reconciliation, a pending
// one is still running, and a legacy attempt is never advanced past.

import { GRAFFITICODE, installationKeyDigest } from "@graffiticode/common/installations";
import { allocateCommandIn } from "./firestore.js";
import { currentOccurrenceStates } from "./command-records.js";
import { sameInvocationBinding } from "./invocations.js";
import { serviceBinding } from "./commands.js";

export const SAVE_IDENTITY_RE = /^[a-f0-9]{64}$/;
// Attempts are numbered from 1. The cap only bounds a key's length.
export const MAX_SAVE_ATTEMPT = 9999;

export const attemptKey = (identity: string, attempt: number) => (attempt === 1 ? `save:${identity}` : `save:${identity}:${attempt}`);
// The attempt a key is of this identity, or null.
export const attemptOfKey = (identity: string, key: unknown) => {
  if (typeof key !== "string") return null;
  if (key === `save:${identity}`) return 1;
  const m = /^save:([a-f0-9]{64}):([1-9][0-9]{0,3})$/.exec(key);
  if (!m || m[1] !== identity) return null;
  const n = Number(m[2]);
  return n >= 2 ? n : null;
};
type HeadArgs = { installation?: string, uid: string, identity: string };
export const saveHeadId = (installation: string, uid: string, identity: string) => `${installation}:${uid}:${identity}`;

export class SaveHeadRefused extends Error {
  declare reason: string;
  declare detail: Record<string, unknown> | null;
  constructor(reason: string, detail: Record<string, unknown> | null = null) {
    super(`save head refused: ${reason}`);
    this.reason = reason;
    this.detail = detail;
  }
}

// The same underlying save: connection, task and input digest. The
// installation and uid are the head's namespace and the key's.
export const sameSave = (a, b) => a.connectionId === b.connectionId && a.taskId === b.taskId && a.inputDigest === b.inputDigest;

// Why attempt `command` can't be retried, as its status, or null.
export const retryRefusal = (command, states: Map<string, { current: string | null, heldBy: string | null }>) => {
  if (!command) return "missing";
  if (command.kind === "repair") return "repair";
  if (command.supersededBy) return "superseded";
  if (command.status !== "failed") return command.status;
  for (const st of states.values()) {
    if (st.heldBy) return "repair-pending";
    if (st.current !== "failed") return "repaired";
  }
  return null;
};

// Why a save's command is still unsettled (§4, renewal and
// reauthorization), or null once it is settled. Settled is said only on
// evidence: a finished command (completed, failed, partial or uncertain)
// whose every occurrence has a settled outcome, a reconciliation or ledger
// entry's where one is settled. Anything else is unsettled, absence
// included: no command, a status this doesn't know, an uncertain command
// with no occurrence records.
const FINISHED = new Set(["completed", "failed", "partial", "uncertain"]);
export const unsettledReason = (command, states: Map<string, { current: string | null, heldBy: string | null, bound?: boolean }>) => {
  if (!command) return "no-settlement-record";
  if (command.status === "pending") return "command-pending";
  if (!FINISHED.has(command.status)) return "no-settlement-record";
  let uncertain = false;
  for (const st of states.values()) {
    if (st.heldBy) return "occurrence-pending";
    if (st.current === null || st.current === undefined) return "occurrence-pending";
    if (st.current === "uncertain") uncertain = true;
  }
  if (uncertain) return "occurrence-uncertain";
  if (command.status === "uncertain" && states.size === 0) return "no-settlement-record";
  return null;
};

const refOf = hit => (hit.protocol === "legacy" ? { protocol: "legacy", invocationId: hit.invocationId } : { protocol: "command", commandId: hit.commandId });

// The flows, over a transaction's operations:
//   getHead() -> head | null
//   getKey(key) -> { binding, protocol, invocationId, seq, commandId } | null
//   getCommand(commandId) -> command | null
//   getStates(commandId) -> Map (currentOccurrenceStates)
//   allocate(allocation with idempotencyKey) -> commands.allocate's answer
//   setHead(head)
//   supersede(commandId, supersededBy)   the predecessor, marked
// Every read comes before setHead and supersede, the only writes besides
// allocate's own.
const flows = ({ installation, uid, identity, now }) => {
  const head = (attempt, key, hit, binding, at) => ({
    installation,
    uid,
    identity,
    connectionId: binding.connectionId,
    taskId: binding.taskId,
    attempt,
    key,
    ref: refOf(hit),
    createdAt: at,
    updatedAt: new Date(now).toISOString(),
  });
  // An attempt that already exists, answered for `binding`.
  const existing = async (ops, attempt, hit, binding) => {
    if (!sameSave(hit.binding, binding)) throw new SaveHeadRefused("idempotency-key-reused");
    const kind = sameInvocationBinding(hit.binding, binding) ? "reused" : "adoptable";
    if (hit.protocol === "legacy") return { kind, attempt, protocol: "legacy", invocationId: hit.invocationId, seq: hit.seq };
    return { kind, attempt, protocol: "command", command: await ops.getCommand(hit.commandId) };
  };
  const created = (attempt, allocated) => {
    // The key was checked free in this transaction, so allocate creates.
    if (allocated.protocol !== "command" || allocated.reused) throw new Error("save head: allocation found a key this transaction read as free");
    return { kind: "new", attempt, protocol: "command", command: allocated.command };
  };
  const bindingOf = allocation => ({ connectionId: allocation.connectionId, taskId: allocation.taskId, inputDigest: allocation.inputDigest, ...serviceBinding(allocation.service ?? null) });

  return {
    async resolve(ops) {
      const current = await ops.getHead();
      if (current) return { attempt: current.attempt, ref: current.ref, source: "head" };
      const hit = await ops.getKey(attemptKey(identity, 1));
      return hit ? { attempt: 1, ref: refOf(hit), source: "key" } : null;
    },
    async submit(ops, allocation) {
      const binding = bindingOf(allocation);
      const current = await ops.getHead();
      if (current) {
        const hit = await ops.getKey(current.key);
        if (!hit) throw new Error("save head names a key that doesn't exist");
        return existing(ops, current.attempt, hit, binding);
      }
      const key = attemptKey(identity, 1);
      const hit = await ops.getKey(key);
      if (hit) {
        const answer = await existing(ops, 1, hit, binding);
        ops.setHead(head(1, key, hit, binding, new Date(now).toISOString()));
        return answer;
      }
      const allocated = await ops.allocate({ ...allocation, idempotencyKey: key });
      const answer = created(1, allocated);
      ops.setHead(head(1, key, { protocol: "command", commandId: answer.command.commandId }, binding, new Date(now).toISOString()));
      return answer;
    },
    async claimRetry(ops, allocation, fromAttempt) {
      const binding = bindingOf(allocation);
      let current = await ops.getHead();
      if (!current) {
        // An attempt-1 key allocated before the head existed is attempt 1.
        const key1 = attemptKey(identity, 1);
        const hit1 = await ops.getKey(key1);
        if (!hit1) throw new SaveHeadRefused("bad-request", { field: "fromAttempt" });
        current = { attempt: 1, key: key1, ref: refOf(hit1), createdAt: new Date(now).toISOString(), virtual: true };
      }
      const hit = await ops.getKey(current.key);
      if (!hit) throw new Error("save head names a key that doesn't exist");
      // Lost the compare-and-set: the winner's attempt, if it's this save.
      if (current.attempt > fromAttempt) return existing(ops, current.attempt, hit, binding);
      if (current.attempt < fromAttempt) throw new SaveHeadRefused("bad-request", { field: "fromAttempt" });
      if (!sameSave(hit.binding, binding)) throw new SaveHeadRefused("idempotency-key-reused");
      if (hit.protocol === "legacy") throw new SaveHeadRefused("attempt-not-retryable", { status: "legacy" });
      const command = await ops.getCommand(hit.commandId);
      const refusal = retryRefusal(command, command ? await ops.getStates(hit.commandId) : new Map());
      if (refusal) throw new SaveHeadRefused("attempt-not-retryable", { status: refusal });
      // An admitted repair still running could still write this attempt's
      // occurrences: the claim waits for it.
      for (const repairId of command.admittedRepairs ?? []) {
        if ((await ops.getCommand(repairId))?.status === "pending") throw new SaveHeadRefused("attempt-not-retryable", { status: "repair-pending" });
      }
      const next = fromAttempt + 1;
      if (next > MAX_SAVE_ATTEMPT) throw new SaveHeadRefused("attempt-not-retryable", { status: "attempts-exhausted" });
      const key = attemptKey(identity, next);
      const nextHit = await ops.getKey(key);
      if (nextHit) {
        const answer = await existing(ops, next, nextHit, binding);
        ops.setHead(head(next, key, nextHit, binding, current.createdAt));
        ops.supersede(hit.commandId, { ...refOf(nextHit), attempt: next, at: new Date(now).toISOString() });
        return answer;
      }
      const allocated = await ops.allocate({ ...allocation, idempotencyKey: key });
      const answer = created(next, allocated);
      ops.setHead(head(next, key, { protocol: "command", commandId: answer.command.commandId }, binding, current.createdAt));
      ops.supersede(hit.commandId, { commandId: answer.command.commandId, attempt: next, at: new Date(now).toISOString() });
      return answer;
    },
  };
};

const keyHit = hit => (hit
  ? { binding: hit.binding, protocol: hit.protocol ?? "legacy", invocationId: hit.invocationId ?? hit.invocation?.invocationId, seq: hit.seq ?? hit.invocation?.seq, commandId: hit.commandId }
  : null);

// Memory: over the memory invocation and command stores, and the memory
// command backend's records. One operation runs at a time, as a
// transaction would, on the backend's own queue when there is one, so a
// repair's admission (a backend transaction) never interleaves with it.
export const createMemorySaveHeadStore = ({ invocationStore, commandStore, backend = null, now = () => Date.now() }) => {
  const heads = new Map();
  let queue: Promise<unknown> = Promise.resolve();
  const list = (commandId, collection) => {
    if (!backend) return [];
    const prefix = `commands/${commandId}/${collection}/`;
    return [...backend.docs.entries()].filter(([k]) => k.startsWith(prefix) && !k.slice(prefix.length).includes("/")).map(([, d]) => structuredClone(d));
  };
  const run = ({ installation = GRAFFITICODE, uid, identity }, fn) => {
    const id = saveHeadId(installation, uid, identity);
    const ops = {
      getHead: async () => (heads.has(id) ? structuredClone(heads.get(id)) : null),
      getKey: async key => keyHit(invocationStore.keyRecord(uid, key, installation)),
      getCommand: async commandId => commandStore.get(commandId),
      getStates: async commandId => currentOccurrenceStates({
        occurrences: list(commandId, "occurrences"), outcomes: list(commandId, "outcomes"), refusals: list(commandId, "refusals"), ledger: list(commandId, "ledger"),
      }),
      allocate: allocation => commandStore.allocate({ ...allocation, uid, installation }),
      setHead: head => heads.set(id, structuredClone(head)),
      supersede: (commandId, supersededBy) => {
        const command = commandStore.commands.get(commandId);
        commandStore.commands.set(commandId, { ...command, supersededBy, updatedAt: new Date(now()).toISOString() });
      },
    };
    return serial(() => fn(flows({ installation, uid, identity, now: now() }), ops));
  };
  const serial = op => {
    if (backend) return backend.transaction(op);
    const result = queue.then(op);
    queue = result.catch(() => {});
    return result;
  };
  return {
    heads,
    resolve: (args: HeadArgs) => run(args, (f, ops) => f.resolve(ops)),
    submit: ({ installation, uid, identity, allocation }: HeadArgs & { allocation: any }) => run({ installation, uid, identity }, (f, ops) => f.submit(ops, allocation)),
    claimRetry: ({ installation, uid, identity, allocation, fromAttempt }: HeadArgs & { allocation: any, fromAttempt: number }) =>
      run({ installation, uid, identity }, (f, ops) => f.claimRetry(ops, allocation, fromAttempt)),
    // A command and its occurrence states, read together (the unsettled read).
    commandState: ({ commandId }: { commandId: string }) => serial(async () => ({
      command: await commandStore.get(commandId),
      states: currentOccurrenceStates({ occurrences: list(commandId, "occurrences"), outcomes: list(commandId, "outcomes"), refusals: list(commandId, "refusals"), ledger: list(commandId, "ledger") }),
    })),
  };
};

// Firestore: one transaction per operation in the policy database, over the
// head, the keys, the command and its records, and the allocation
// (allocateCommandIn), so a submit or a claim commits whole or not at all,
// and two claims of one attempt can't both advance the head.
export const createFirestoreSaveHeadStore = (db, { now = () => Date.now() } = {}) => {
  const headRef = id => db.collection("save-heads").doc(id);
  const keyRef = (installation, uid, key) => db.collection("idempotency-keys").doc(installationKeyDigest(installation, [uid, key]));
  const commandRef = commandId => db.collection("commands").doc(commandId);
  const run = ({ installation = GRAFFITICODE, uid, identity }, fn, { readOnly = false } = {}) => {
    const id = saveHeadId(installation, uid, identity);
    return db.runTransaction(async tx => {
      const pending = [];
      const ops = {
        getHead: async () => {
          const snap = await tx.get(headRef(id));
          return snap.exists ? snap.data() : null;
        },
        getKey: async key => {
          const snap = await tx.get(keyRef(installation, uid, key));
          return snap.exists ? keyHit(snap.data()) : null;
        },
        getCommand: async commandId => {
          const snap = await tx.get(commandRef(commandId));
          return snap.exists ? snap.data() : null;
        },
        getStates: async commandId => {
          const read = async collection => (await tx.get(commandRef(commandId).collection(collection))).docs.map(d => d.data());
          return currentOccurrenceStates({ occurrences: await read("occurrences"), outcomes: await read("outcomes"), refusals: await read("refusals"), ledger: await read("ledger") });
        },
        allocate: allocation => allocateCommandIn(db, tx, { ...allocation, uid, installation }),
        // Written last: every read, the allocation's included, comes first.
        setHead: head => pending.push(() => tx.set(headRef(id), head)),
        supersede: (commandId, supersededBy) => pending.push(() => tx.update(commandRef(commandId), { supersededBy, updatedAt: new Date(now()).toISOString() })),
      };
      const out = await fn(flows({ installation, uid, identity, now: now() }), ops);
      for (const write of pending) write();
      return out;
    }, readOnly ? { readOnly: true } : undefined);
  };
  return {
    resolve: (args: HeadArgs) => run(args, (f, ops) => f.resolve(ops), { readOnly: true }),
    // A command and its occurrence states, in one read-only transaction.
    commandState: ({ commandId }: { commandId: string }) => db.runTransaction(async tx => {
      const snap = await tx.get(commandRef(commandId));
      const read = async collection => (await tx.get(commandRef(commandId).collection(collection))).docs.map(d => d.data());
      return {
        command: snap.exists ? snap.data() : null,
        states: currentOccurrenceStates({ occurrences: await read("occurrences"), outcomes: await read("outcomes"), refusals: await read("refusals"), ledger: await read("ledger") }),
      };
    }, { readOnly: true }),
    submit: ({ installation, uid, identity, allocation }: HeadArgs & { allocation: any }) => run({ installation, uid, identity }, (f, ops) => f.submit(ops, allocation)),
    claimRetry: ({ installation, uid, identity, allocation, fromAttempt }: HeadArgs & { allocation: any, fromAttempt: number }) =>
      run({ installation, uid, identity }, (f, ops) => f.claimRetry(ops, allocation, fromAttempt)),
  };
};
