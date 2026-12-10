// Command records (B5, docs/b5-commands-plan.md §3): an immediate command's
// identity, protocol and ownership, in Policy's own database beside the
// invocations it runs under.
//
//   - A command is allocated atomically with its idempotency key and its
//     invocation, and the key records the execution protocol (D2a): the
//     first allocation wins, and the protocol never changes. A key already
//     allocated by the legacy compile path stays `legacy`; a key allocated
//     here is `command`, and the legacy path refuses it.
//   - The command id is `c:` and the hex SHA-256 of `[uid, idempotencyKey]`,
//     so a key names exactly one command.
//   - The caller's request is kept at allocation as its exact JSON text (key
//     order preserved), so recovery can finish initialization without the
//     caller (§6 step 2).
//   - Ownership is a lease with a fencing generation. The first lease is
//     generation 1; a takeover is allowed only once the lease has expired and
//     increments the generation. An owner request needs a live lease and
//     exactly the current generation (`ownerRefusal`), and a refused request
//     changes nothing.
//
// A store implements:
//   allocate({ uid, connectionId, taskId, inputDigest, idempotencyKey, lang, request, worker, now, leaseMs, create? })
//     `connectionId` is null for a command with no connection (C5): its
//     record is marked `scopes: 1`
//     -> { protocol: "legacy", invocationId, seq }
//      | { protocol: "command", reused, command }          throws InvocationConflict
//      | { protocol: "none" }   only with create: false, for a key nothing holds
//   get(commandId) -> command | null
//   getRequest(commandId) -> string | null
//   renewLease({ commandId, worker, generation, now, leaseMs, recording?, repairs?, scopes? }) -> command   throws CommandRefused
//   takeOver({ commandId, worker, expectedGeneration, now, leaseMs, recording?, repairs?, scopes? }) -> command   throws CommandRefused
//
// `recording` is the leasing worker's statement that it records stage outputs
// (B6, decision 5). A command admitted as recording is owned only by such a
// worker: one from before B6 would fetch again what was recorded, and could
// fail a command whose output survives (`worker-unsupported`). Checked in the
// same update as the lease, so a command admitted meanwhile can't slip by.
//
// `repairs` is the worker's statement that it runs repairs (B6 slice 3,
// docs/b6-command-repair-plan.md decision 3). A repair command is owned only
// by such a worker: one that doesn't would run it as an ordinary command,
// outside the ledger (`worker-unsupported`).
//
// `scopes` is the worker's statement that it runs contract v3 commands (C5,
// docs/c5-l0013-commands-plan.md §3): commands with item scopes, or with no
// connection at all. Such a command (`scopes: 1` on its record, set at
// allocation when it has no connection, or at admission when its plan is v3)
// is owned only by such a worker: one from before C5 would run it as a
// connection command (`worker-unsupported`). A lease records whether its owner
// declared `scopes` (`owner.scopes: 1`): when a command becomes v3 under an
// owner that didn't, its lease ends at once (command-records.js), so that
// owner's next request is refused `lease-expired`, which every worker,
// however old, takes as lost ownership, and it never finishes the command.
//   listDue({ now, limit, recording, repairs, scopes, installations, serviceScopes, eligible }) -> [command]
//     (`eligible`, a predicate applied before the limit: I2.1's registry check)   the commands recovery takes over (§7):
//     pending with an expired lease, or with a publication due and an expired lease,
//     that a worker with these capabilities may own (ownableBy), chosen before the limit
//
// allocate's optional `repair: { repairOf, selection }` makes the command a
// repair of `repairOf` (`kind: "repair"`), of the occurrences in `selection`
// ([{ stage, occurrenceId }]), fixed at allocation.

import { createHash } from "node:crypto";
import { InvocationConflict, sameInvocationBinding } from "./invocations.js";
import { GRAFFITICODE, installationCommandId, installationTag } from "@graffiticode/common/installations";

export const COMMAND_SCHEMA = 1;
export const COMMAND_LEASE_MS = 60_000;
// A payload is capped at 512 KiB of serialized UTF-8 (decision 2).
export const MAX_PAYLOAD_BYTES = 512 * 1024;

export class CommandRefused extends Error {
  declare reason: string;
  declare detail: Record<string, unknown> | null;
  // `detail` names what the refusal is about, for its caller (B6: the repair
  // holding a claimed occurrence).
  constructor(reason: string, detail: Record<string, unknown> | null = null) {
    super(`command refused: ${reason}`);
    this.reason = reason;
    this.detail = detail;
  }
}

export const keyDigest = (uid, idempotencyKey) => createHash("sha256").update(JSON.stringify([uid, idempotencyKey])).digest("hex");
export const commandIdFor = (uid, idempotencyKey) => `c:${keyDigest(uid, idempotencyKey)}`;
// The command id under an installation (I2.1, I-3): Graffiticode's is exactly
// commandIdFor's; every other installation's is derived from
// [installation, uid, key], so the two can't name the same command.
export const commandIdIn = (installation: string, uid: string, idempotencyKey: string) => installationCommandId(installation, uid, idempotencyKey);
export const COMMAND_ID_RE = /^c:[a-f0-9]{64}$/;
// A save attempt's idempotency key (M1/W6, save-heads.ts): attempt 1's is the
// console's saveWriteKey, `save:<identity>`; attempt n > 1's adds `:<n>`.
// Only such a command can be superseded by a retry claim.
export const SAVE_ATTEMPT_KEY_RE = /^save:[a-f0-9]{64}(?::[1-9][0-9]{0,3})?$/;
export const WORKER_RE = /^[A-Za-z0-9_.:-]{1,128}$/;

// The request's exact text, if it is a JSON object within the cap; else null.
export const requestProblem = text => {
  if (typeof text !== "string") return "bad-request";
  if (Buffer.byteLength(text, "utf8") > MAX_PAYLOAD_BYTES) return "input-too-large";
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return "bad-request";
  }
  return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? null : "bad-request";
};

// Why an owner request is refused, or null: it needs exactly the current
// generation and a live lease, and a command no operator holds (C5d,
// docs/c5d-refusal-and-hold-plan.md decision 7). The hold is checked last, so
// a stale worker still sees the reason every worker knows; a hold is applied
// only past a lease (holds.js), so a live owner never meets it.
export const ownerRefusal = (command, { generation, now }) => {
  if (!command) return "command-not-found";
  if (command.owner.generation !== generation) return "stale-generation";
  if (command.owner.leaseExpiresAt <= now) return "lease-expired";
  if (command.hold) return "command-held";
  return null;
};

// The lease's owner, and whether it runs v3 commands (only when it does).
const ownerOf = ({ worker, generation, leaseExpiresAt, scopes = 0 }) => ({ worker, generation, leaseExpiresAt, ...(scopes === 1 ? { scopes: 1 } : {}) });

// D-3 (docs/service-scope-contract.md): a command's service scope, its
// digest, its admission deadline and its issuer, bound at allocation and
// never changed: `service` is { scope, scopeDigest, deadline, issuer }. The
// binding carries the digest and the deadline, so a key reused with another
// is refused. Such a record carries `serviceScopes: 1`; an unscoped record is
// unchanged.
export const serviceBinding = service => (service ? { scopeDigest: service.scopeDigest, deadline: service.deadline } : {});
// D-4 (docs/execution-observation-plan.md): a deferred allocation (`deferred`)
// commits its dispatch intent in the command's own record, so the two are
// never apart: `dispatch: { state: "intended", at }`, with a lease already
// expired, so the command is due at once. Nobody owns it until a wake hint or
// the sweeper takes it over (takenOverLease), which marks the intent
// `claimed`. An inline allocation's record carries no `dispatch`.
export const DISPATCH_MODES = Object.freeze(["inline", "deferred"]);
export const newCommandRecord = ({ commandId, uid, idempotencyKey, invocationId, seq, lang, connectionId, taskId, inputDigest, worker, now, leaseMs, repair = null, scopes = 0, installation = GRAFFITICODE, service = null, deferred = false }) => ({
  schema: COMMAND_SCHEMA,
  commandId,
  // I2.1: the installation it belongs to, Graffiticode's included (I-6's
  // prerequisite). Another installation's command runs only on a worker
  // that knows installations (`installations: 1`, I-7); Graffiticode's
  // carries no marker, so every worker runs it as before.
  ...installationTag(installation),
  ...(installation !== GRAFFITICODE ? { installations: 1 } : {}),
  // B6 (decision 3): an original command, or a repair of one.
  kind: repair ? "repair" : "command",
  ...(repair ? { repairOf: repair.repairOf, selection: repair.selection } : {}),
  uid,
  idempotencyKey,
  invocationId,
  seq,
  protocol: "command",
  lang,
  taskId,
  connectionId,
  binding: { connectionId, taskId, inputDigest, ...serviceBinding(service) },
  ...(service ? { serviceScopes: 1, serviceScope: { ...service.scope, digest: service.scopeDigest }, deadline: service.deadline, issuer: service.issuer } : {}),
  // C5: a command with no connection runs only on a worker that runs v3
  // commands. A connection command's record is unchanged.
  ...(connectionId === null ? { scopes: 1 } : {}),
  phase: "allocated",
  admission: null,
  ...(deferred ? { dispatch: { state: "intended", at: new Date(now).toISOString() } } : {}),
  owner: ownerOf({ worker, generation: 1, leaseExpiresAt: deferred ? now : now + leaseMs, scopes }),
  status: "pending",
  result: { state: "none", digest: null },
  publication: { state: "none", resultDigest: null },
  stages: {},
  counts: { bound: 0, completed: 0, failed: 0, partial: 0, uncertain: 0 },
  revisions: null,
  // Extension point (Track E1): B5 never sets it.
  runRef: null,
  createdAt: new Date(now).toISOString(),
  updatedAt: new Date(now).toISOString(),
});

// Whether a worker may own this command (B6 slice 2): one admitted as
// recording only by a worker that records outputs (`recording: 1`), since an
// older one would fetch again what was recorded. Any other, by any worker.
// A repair, only by a worker that runs repairs (B6 slice 3). A v3 command, only
// by a worker that runs them (C5). A held command, by no worker (C5d
// decision 7): it never fills a sweep.
// Another installation's, only by a worker that knows installations (I2.1).
// One with a service scope (and so a deadline), only by a worker that
// enforces them (D-3, `serviceScopes: 1`).
export const ownableBy = (command, { recording = 0, repairs = 0, scopes = 0, installations = 0, serviceScopes = 0 } = {}) =>
  (command?.admission?.recording !== 1 || recording === 1) && (command?.kind !== "repair" || repairs === 1) && (command?.scopes !== 1 || scopes === 1) &&
  (command?.installations !== 1 || installations === 1) && (command?.serviceScopes !== 1 || serviceScopes === 1) && !command?.hold;
// A held command is refused by its own reason, before any capability's.
const requireNotHeld = command => {
  if (command.hold) throw new CommandRefused("command-held");
};
const requireCapableWorker = (command, caps: { recording?: number, repairs?: number, scopes?: number, installations?: number, serviceScopes?: number }) => {
  if (!ownableBy(command, caps)) throw new CommandRefused("worker-unsupported");
};

// The lease renewed by its owner: same generation, a new expiry. A held
// command is refused `command-held` by ownerRefusal, before the capability
// check.

export const renewedLease = (command, { worker, generation, now, leaseMs, recording = 0, repairs = 0, scopes = 0, installations = 0, serviceScopes = 0 }) => {
  const refusal = ownerRefusal(command, { generation, now });
  if (refusal) throw new CommandRefused(refusal);
  if (command.owner.worker !== worker) throw new CommandRefused("stale-generation");
  if (command.status !== "pending") throw new CommandRefused("command-finished");
  requireCapableWorker(command, { recording, repairs, scopes, installations, serviceScopes });
  return { ...command, owner: ownerOf({ worker, generation, leaseExpiresAt: now + leaseMs, scopes }), updatedAt: new Date(now).toISOString() };
};

// Ownership taken over once the lease has expired: the next generation.
export const takenOverLease = (command, { worker, expectedGeneration, now, leaseMs, recording = 0, repairs = 0, scopes = 0, installations = 0, serviceScopes = 0 }) => {
  if (!command) throw new CommandRefused("command-not-found");
  if (command.owner.generation !== expectedGeneration) throw new CommandRefused("stale-generation");
  if (command.owner.leaseExpiresAt > now) throw new CommandRefused("lease-live");
  // A due publication is recovered too (§7); a finished command with nothing
  // due has nothing to own.
  if (command.status !== "pending" && command.publication?.state !== "due") throw new CommandRefused("command-finished");
  requireNotHeld(command);
  requireCapableWorker(command, { recording, repairs, scopes, installations, serviceScopes });
  // D-4: the first owner of a deferred command claims its dispatch intent.
  const dispatch = command.dispatch?.state === "intended" ? { dispatch: { ...command.dispatch, state: "claimed", claimedAt: new Date(now).toISOString() } } : {};
  return { ...command, ...dispatch, owner: ownerOf({ worker, generation: expectedGeneration + 1, leaseExpiresAt: now + leaseMs, scopes }), updatedAt: new Date(now).toISOString() };
};

// What a caller sees: never the request payload.
// Error handling 2f: while a command is pending, why it is waiting: the most
// recent failure recorded on a stage that hasn't resolved it. A failure is
// resolved only when that stage later answers without errors and records its
// output (command-records.ts resolveFailure); a stage that closed and still
// reported errors hasn't. A resolved failure stays as history and is no
// longer reported.
export const pendingReasonOf = command => {
  if (command?.status !== "pending") return null;
  let latest = null;
  for (const [stage, value] of Object.entries(command.stages ?? {}) as [string, any][]) {
    const failure = value?.lastFailure;
    if (!failure || failure.resolvedAt) continue;
    if (!latest || failure.at > latest.at) latest = { stage, ...failure };
  }
  return latest;
};

export const commandSummary = command => command && ({
  commandId: command.commandId,
  invocationId: command.invocationId,
  seq: command.seq,
  protocol: command.protocol,
  kind: command.kind ?? "command",
  ...(command.repairOf ? { repairOf: command.repairOf, selection: command.selection } : {}),
  // D-3: a scoped command's scope digest and deadline, echoed so the API
  // can check what was bound. An unscoped command's summary is unchanged.
  ...(command.serviceScope ? { scopeDigest: command.serviceScope.digest, deadline: command.deadline } : {}),
  lang: command.lang,
  taskId: command.taskId,
  connectionId: command.connectionId,
  phase: command.phase,
  // D-4: a deferred command's dispatch intent, intended or claimed.
  ...(command.dispatch ? { dispatch: command.dispatch.state } : {}),
  status: command.status,
  result: command.result,
  publication: command.publication,
  // Why admission was refused, when it was (C6): { reason, at }.
  ...(command.admissionRefusal ? { admissionRefusal: command.admissionRefusal } : {}),
  // Error handling 2f: why a finished command didn't complete, and why a
  // pending one is waiting. Older records have neither.
  ...(command.failure ? { failure: command.failure } : {}),
  ...(pendingReasonOf(command) ? { pendingReason: pendingReasonOf(command) } : {}),
  // C5d (decision 7): held by an operator. Older readers ignore it.
  ...(command.hold ? { held: true } : {}),
  generation: command.owner.generation,
  leaseExpiresAt: command.owner.leaseExpiresAt,
  runRef: command.runRef,
});

// `invocationStore` is the memory invocation store the command shares keys,
// sequences and invocations with, as Policy's database does.
export const createMemoryCommandStore = ({ invocationStore }) => {
  const commands = new Map();
  const requests = new Map();
  const update = (commandId, fn) => {
    const next = fn(commands.get(commandId) ?? null);
    commands.set(commandId, next);
    return structuredClone(next);
  };
  return {
    commands,
    async allocate({ uid, connectionId, taskId, inputDigest, idempotencyKey, lang, request, worker, now, leaseMs = COMMAND_LEASE_MS, create = true, repair = null, scopes = 0, installation = GRAFFITICODE, service = null, refuseNew = null, deferred = false }) {
      const binding = { connectionId, taskId, inputDigest, ...serviceBinding(service) };
      const hit = invocationStore.keyRecord(uid, idempotencyKey, installation);
      if (!hit && !create) return { protocol: "none" };
      if (hit) {
        if (!sameInvocationBinding(hit.binding, binding)) throw new InvocationConflict("idempotency key reused");
        if ((hit.protocol ?? "legacy") === "legacy") return { protocol: "legacy", invocationId: hit.invocation.invocationId, seq: hit.invocation.seq };
        return { protocol: "command", reused: true, command: structuredClone(commands.get(hit.commandId)) };
      }
      // D-3: what refuses a new command, but not a key it already holds (a
      // replay after the deadline resolves its record, renewing nothing).
      if (refuseNew) throw new CommandRefused(refuseNew.reason, refuseNew.detail ?? null);
      const commandId = commandIdIn(installation, uid, idempotencyKey);
      const { invocationId, seq } = invocationStore.createInvocation({ uid, binding, protocol: "command", commandId, idempotencyKey, installation });
      const command = newCommandRecord({ commandId, uid, idempotencyKey, invocationId, seq, lang, connectionId, taskId, inputDigest, worker, now, leaseMs, repair, scopes, installation, service, deferred });
      commands.set(commandId, command);
      requests.set(commandId, request);
      return { protocol: "command", reused: false, command: structuredClone(command) };
    },
    async get(commandId) {
      return commands.has(commandId) ? structuredClone(commands.get(commandId)) : null;
    },
    async getRequest(commandId) {
      return requests.get(commandId) ?? null;
    },
    async renewLease({ commandId, worker, generation, now, leaseMs = COMMAND_LEASE_MS, recording = 0, repairs = 0, scopes = 0, installations = 0, serviceScopes = 0 }) {
      return update(commandId, c => renewedLease(c, { worker, generation, now, leaseMs, recording, repairs, scopes, installations, serviceScopes }));
    },
    async takeOver({ commandId, worker, expectedGeneration, now, leaseMs = COMMAND_LEASE_MS, recording = 0, repairs = 0, scopes = 0, installations = 0, serviceScopes = 0 }) {
      return update(commandId, c => takenOverLease(c, { worker, expectedGeneration, now, leaseMs, recording, repairs, scopes, installations, serviceScopes }));
    },
    async listDue({ now, limit, recording = 0, repairs = 0, scopes = 0, installations = 0, serviceScopes = 0, eligible = (_c: unknown) => true }) {
      return [...commands.values()]
        .filter(c => (c.status === "pending" || c.publication?.state === "due") && c.owner.leaseExpiresAt < now && ownableBy(c, { recording, repairs, scopes, installations, serviceScopes }) && eligible(c))
        .sort((a, b) => a.owner.leaseExpiresAt - b.owner.leaseExpiresAt)
        .slice(0, limit)
        .map(c => structuredClone(c));
    },
  };
};
