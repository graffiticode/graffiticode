// C4's continuation operations, the api half of protocol (c) (docs/c4-continuation-race-review.md
// §5; the policies selected in docs/c4-runtime-lifecycle.md §10), as the merged emulator
// harness models them (docs/evidence/interpreter-c4-l0182/continuation-harness/src/protocol.mjs
// and lifecycle.mjs). The console half (C1 allocate, C3 finalize, C5 unlock, the tombstone and
// its cleanup) and the recovery runner live in graffiticode-app.
//
// Every step is ONE api Firestore transaction. Each reads the operation index first, so it acts
// in the namespace C0 recorded, and refuses a caller that names another (`namespace-mismatch`):
//
//   register (C0)   barrier open; no operation, or one with the same request digest (a replay
//                   returns it, whatever the barrier or the canary list now say); the source
//                   proves the api-side half of authority over S: with an active binding, the
//                   source principal is its principal and the source item its destination at
//                   the expected revision; unbound, the source item IS S at revision 0. Creates
//                   the operation (`registered`, with the destination id allocated here), its
//                   index entry and settlement record, and the session pin if S has none.
//   prepare (C2)    `registered`; the binding still at the expected revision, nothing prepared:
//                   installs `prepared = { opId, revision n+1 }`. Submissions for S are then
//                   refused temporarily (`respondent-continuing`, assignments.js).
//   ackFinalized    (C3a) `prepared`; the console's acknowledgement names exactly the operation's
//                   revision, destination and source: recorded once, an identical repeat a no-op.
//   activate (C4)   the point of no return: `prepared` with the finalized acknowledgement, the
//                   binding prepared by this opId at revision n. One transaction writes the
//                   active pointer, the immutable revision descriptor and the completed result.
//   cancel          the api half of C-cancel: `registered` or `prepared` becomes `cancelled`
//                   (terminal, first reason wins), releasing this opId's prepared binding;
//                   refused after C4. `ifPhase` is the recovery runner's observed phase, checked
//                   in the transaction (`phase-advanced` if it moved).
//   ackSettled      the console's settled acknowledgement: only for a terminal operation, with
//                   the console's matching outcome; writes ONLY the settlement record (§7).
//   status / unsettled   reads: an operation and its settlement; and a bounded, paginated list of
//                   unsettled operations created before a time (the runner's discovery).
//                   `status` is the one namespace-DISCOVERY exception: it takes only the opId and
//                   answers in the namespace the index records, so a console or runner that lost
//                   C0's answer learns it there. It writes nothing. Every other step after C0
//                   must name that namespace.
//
// A terminal operation record is never written again (I6): every later step answers from it.
// Nothing here is ever deleted (§5 retention). Errors are ContinuationError(code, { temporary }).
//
// Records (server-only, read by id; the discovery query is an equality filter ordered by
// document id, which single-field indexes serve), where <ns> is "" or "canary-":
//   <ns>l0182-continuation-barrier/state              { state: open | closed, epoch }; missing = closed
//   <ns>respondent-operations/<sha256(opId)>           the operation
//   <ns>respondent-operation-settlement/<sha256(opId)> { opId, settled, createdAt, outcome?, at? }
//   <ns>respondent-bindings/<sha256(S)>                { session, active, prepared }
//   <ns>respondent-binding-history/<sha256(S)>:<n>     the immutable descriptor of revision n
//   respondent-operation-index/<sha256(opId)>          { opId, namespace, digest, session }
//   l0182-session-namespace/<sha256(S)>                the session pin (shared with assignments.js)

import { createHash, randomInt } from "node:crypto";
import { admin } from "./storage/firebase.js";
import { NAMESPACES, buildAssignmentStore, canonical, samePrincipal, validPrincipal } from "./assignments.js";

export class ContinuationError extends Error {
  /**
   * @param {string} code
   * @param {{ temporary?: boolean, detail?: string }} [options]
   */
  constructor(code, { temporary = false, detail = undefined } = {}) {
    super(detail ? `${code}: ${detail}` : code);
    this.code = code;
    this.temporary = temporary;
  }
}

/** @type {(code: string, opts?: { temporary?: boolean, detail?: string }) => never} */
const refuse = (code, opts) => {
  throw new ContinuationError(code, opts);
};

export const DISCOVERY_LIMIT = 100;
export const PROOF_KINDS = ["claim", "transfer"];
const TERMINAL = new Set(["completed", "cancelled"]);

const sha256 = text => createHash("sha256").update(text, "utf8").digest("hex");
const nonEmpty = (value, max = 512) => typeof value === "string" && value.length > 0 && value.length <= max;
const count = value => Number.isSafeInteger(value) && value >= 0;
const token = value => typeof value === "string" && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(value) && value.length <= 64;

// The request digest: every field a replay must repeat, the action proof and both principals
// included. A replay that differs in any of them is `operation-mismatch`.
export const requestDigest = request => sha256(canonical(request));

// A console item id for the destination: 20 characters, as Firestore's own automatic ids.
const ID_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
const autoId = () => Array.from({ length: 20 }, () => ID_ALPHABET[randomInt(ID_ALPHABET.length)]).join("");

// What a caller sees of an operation.
const view = (op, namespace) => ({
  opId: op.opId,
  namespace,
  state: op.state,
  session: op.request.session,
  source: op.request.source,
  destination: op.destination,
  expectedRevision: op.request.expectedRevision,
  revision: op.request.expectedRevision + 1,
  ack: op.ack ?? {},
  result: op.result ?? null,
  cancelReason: op.cancelReason ?? null,
});

const checkRegister = r => {
  if (!nonEmpty(r?.opId)) refuse("continuation-request-invalid", { detail: "opId" });
  // Any session the assignment store accepts (a non-empty string, of any length).
  if (typeof r.session !== "string" || r.session.length === 0) refuse("continuation-request-invalid", { detail: "session" });
  // The source item: unbound, it IS the session, so the same rule.
  if (typeof r.source !== "string" || r.source.length === 0) refuse("continuation-request-invalid", { detail: "source" });
  if (!count(r.sourceVersion)) refuse("continuation-request-invalid", { detail: "sourceVersion" });
  if (!count(r.expectedRevision)) refuse("continuation-request-invalid", { detail: "expectedRevision" });
  if (!validPrincipal(r.sourcePrincipal) || !validPrincipal(r.destPrincipal)) refuse("principal-invalid");
  if (samePrincipal(r.sourcePrincipal, r.destPrincipal)) refuse("continuation-request-invalid", { detail: "same principal" });
  if (!PROOF_KINDS.includes(r.proof?.kind)) refuse("continuation-request-invalid", { detail: "proof" });
};

export const buildContinuationStore = ({
  db = admin.firestore(),
  prefix = "",
  canarySessions = [],
  canaryPrincipals = [],
  now = Date.now,
  newDestinationId = autoId,
} = {}) => {
  // The assignment store's references, so both modules share one encoding of sessions,
  // namespaces and pins.
  const { refs, pinRef, indexRef } = buildAssignmentStore({ db, prefix, canarySessions, canaryPrincipals, now });
  const listed = new Set(canarySessions);
  const canaryOwned = principal => canaryPrincipals.some(p => samePrincipal(p, principal));
  const checkNamespace = namespace => {
    if (!NAMESPACES.includes(namespace)) refuse("namespace-invalid", { detail: String(namespace) });
    return namespace;
  };

  // An existing operation, in the namespace its index records. Every step after C0 names the
  // namespace C0 returned, and it must be that one: the console never decides it itself.
  const locate = async (tx, opId, namespace) => {
    if (!nonEmpty(opId)) refuse("continuation-request-invalid", { detail: "opId" });
    if (typeof namespace !== "string") refuse("continuation-request-invalid", { detail: "namespace" });
    const idx = await tx.get(indexRef(opId));
    if (!idx.exists) refuse("unknown-operation");
    const recorded = checkNamespace(idx.data().namespace);
    if (namespace !== recorded) refuse("namespace-mismatch", { detail: recorded });
    const r = refs(recorded);
    const snap = await tx.get(r.operation(opId));
    if (!snap.exists) refuse("unknown-operation"); // an index without its operation: never written so
    return { r, namespace: recorded, op: snap.data(), ref: r.operation(opId) };
  };

  const register = async request => {
    checkRegister(request);
    const fields = {
      opId: request.opId,
      session: request.session,
      source: request.source,
      sourceVersion: request.sourceVersion,
      expectedRevision: request.expectedRevision,
      sourcePrincipal: request.sourcePrincipal,
      destPrincipal: request.destPrincipal,
      proof: request.proof,
    };
    const digest = requestDigest(fields);
    const S = fields.session;
    return db.runTransaction(async tx => {
      const [idxSnap, pinSnap] = await Promise.all([tx.get(indexRef(fields.opId)), tx.get(pinRef(S))]);
      // The namespace: the index (a replay), then the session pin, and only for a session never
      // seen, the current canary list (§9).
      let namespace;
      if (idxSnap.exists) {
        const idx = idxSnap.data();
        if (idx.digest !== digest) refuse("operation-mismatch");
        namespace = checkNamespace(idx.namespace);
        const op = (await tx.get(refs(namespace).operation(fields.opId))).data();
        if (!op) refuse("unknown-operation");
        return { ...view(op, namespace), replay: true };
      }
      namespace = checkNamespace(pinSnap.exists ? pinSnap.data().namespace : listed.has(S) ? "canary" : "production");
      if (namespace === "canary" && !(canaryOwned(fields.sourcePrincipal) && canaryOwned(fields.destPrincipal))) {
        refuse("canary-fixture-only");
      }
      const r = refs(namespace);
      const [barrierSnap, opSnap, bindingSnap] = await Promise.all([
        tx.get(r.barrier()),
        tx.get(r.operation(fields.opId)),
        tx.get(r.binding(S)),
      ]);
      if (opSnap.exists) refuse("operation-mismatch"); // an operation without its index: never written so
      // A missing barrier is closed: an uninitialised store creates nothing.
      if (barrierSnap.data()?.state !== "open") refuse("barrier-closed", { temporary: true });
      const active = bindingSnap.data()?.active ?? null;
      if (active) {
        if (fields.expectedRevision !== active.revision) refuse("revision-changed");
        if (fields.source !== active.destination) refuse("not-current-holder");
        if (!samePrincipal(fields.sourcePrincipal, active.principal)) refuse("not-respondent");
      } else if (fields.expectedRevision !== 0 || fields.source !== S) {
        refuse("not-session-source");
      }
      const at = now();
      const op = {
        opId: fields.opId,
        state: "registered",
        digest,
        request: fields,
        destination: newDestinationId(),
        ack: {},
        result: null,
        cancelReason: null,
        createdAt: at,
      };
      tx.create(r.operation(fields.opId), op);
      tx.create(indexRef(fields.opId), { opId: fields.opId, namespace, digest, session: S });
      tx.create(r.settlement(fields.opId), { opId: fields.opId, settled: false, createdAt: at });
      if (!pinSnap.exists) tx.create(pinRef(S), { session: S, namespace, at });
      return { ...view(op, namespace), replay: false };
    });
  };

  const prepare = ({ opId, namespace }) => db.runTransaction(async tx => {
    const { r, namespace: ns, op, ref } = await locate(tx, opId, namespace);
    const S = op.request.session;
    const bSnap = await tx.get(r.binding(S));
    const binding = bSnap.data() ?? { active: null, prepared: null };
    if (op.state === "cancelled") refuse("operation-terminal", { detail: "cancelled" });
    if (op.state === "completed") return view(op, ns);
    if (op.state === "prepared" && binding.prepared?.opId === opId) return view(op, ns);
    if (op.state !== "registered") refuse("unexpected-phase", { detail: op.state });
    if ((binding.active?.revision ?? 0) !== op.request.expectedRevision) refuse("revision-changed");
    if (binding.prepared) refuse("respondent-continuing", { temporary: true });
    tx.set(r.binding(S), { session: S, active: binding.active ?? null, prepared: { opId, revision: op.request.expectedRevision + 1 } });
    tx.update(ref, { state: "prepared" });
    return view({ ...op, state: "prepared" }, ns);
  });

  const ackFinalized = ({ opId, namespace, revision, destination, source }) => db.runTransaction(async tx => {
    const { namespace: ns, op, ref } = await locate(tx, opId, namespace);
    if (op.state === "cancelled") refuse("operation-terminal", { detail: "cancelled" });
    const expected = { revision: op.request.expectedRevision + 1, destination: op.destination, source: op.request.source };
    if (canonical(expected) !== canonical({ revision, destination, source })) refuse("ack-mismatch");
    // A completed operation: the identical acknowledgement answers from the record, unwritten.
    if (op.state === "completed") return view(op, ns);
    if (op.state !== "prepared") refuse("not-prepared", { detail: op.state });
    if (op.ack?.finalized) return view(op, ns);
    const finalized = { ...expected, at: now() };
    tx.update(ref, { "ack.finalized": finalized });
    return view({ ...op, ack: { ...op.ack, finalized } }, ns);
  });

  const activate = ({ opId, namespace }) => db.runTransaction(async tx => {
    const { r, namespace: ns, op, ref } = await locate(tx, opId, namespace);
    const S = op.request.session;
    const revision = op.request.expectedRevision + 1;
    const [bSnap, hSnap] = await Promise.all([tx.get(r.binding(S)), tx.get(r.history(S, revision))]);
    if (op.state === "completed") return view(op, ns);
    if (op.state === "cancelled") refuse("operation-terminal", { detail: "cancelled" });
    if (op.state !== "prepared") refuse("not-prepared", { detail: op.state });
    if (!op.ack?.finalized) refuse("not-ready");
    const binding = bSnap.data() ?? { active: null, prepared: null };
    if (binding.prepared?.opId !== opId) refuse("not-prepared", { detail: "binding" });
    if ((binding.active?.revision ?? 0) !== op.request.expectedRevision) refuse("revision-changed");
    if (hSnap.exists) refuse("history-conflict");
    const principal = op.request.destPrincipal;
    const active = { principal, revision, opId, destination: op.destination };
    const result = { revision, destination: op.destination };
    tx.set(r.binding(S), { session: S, active, prepared: null });
    // The immutable per-revision descriptor (lifecycle §6): written once, never rewritten;
    // readyAt is this transaction's commit time.
    tx.create(r.history(S, revision), { session: S, revision, principal, destination: op.destination, opId, readyAt: admin.firestore.FieldValue.serverTimestamp() });
    tx.update(ref, { state: "completed", result, completedAt: now() });
    return view({ ...op, state: "completed", result }, ns);
  });

  const cancel = ({ opId, namespace, reason = null, ifPhase = null }) => {
    if (reason !== null && !token(reason)) refuse("continuation-request-invalid", { detail: "reason" });
    if (ifPhase !== null && (typeof ifPhase?.state !== "string" || typeof ifPhase.ackFinalized !== "boolean")) {
      refuse("continuation-request-invalid", { detail: "ifPhase" });
    }
    return db.runTransaction(async tx => {
      const { r, namespace: ns, op, ref } = await locate(tx, opId, namespace);
      const S = op.request.session;
      const binding = (await tx.get(r.binding(S))).data();
      if (ifPhase && (op.state !== ifPhase.state || Boolean(op.ack?.finalized) !== ifPhase.ackFinalized)) {
        refuse("phase-advanced", { temporary: true, detail: op.state });
      }
      if (op.state === "cancelled") return view(op, ns);
      if (op.state === "completed") refuse("past-point-of-no-return");
      tx.update(ref, { state: "cancelled", cancelReason: reason, cancelledAt: now() });
      if (binding?.prepared?.opId === opId) tx.update(r.binding(S), { prepared: null });
      return view({ ...op, state: "cancelled", cancelReason: reason }, ns);
    });
  };

  const ackSettled = ({ opId, namespace, outcome }) => db.runTransaction(async tx => {
    const { r, op } = await locate(tx, opId, namespace);
    const sSnap = await tx.get(r.settlement(opId));
    if (!TERMINAL.has(op.state)) refuse("not-terminal", { detail: op.state });
    if (outcome !== op.state) refuse("console-not-settled", { detail: op.state });
    if (!sSnap.exists) refuse("unknown-operation", { detail: "settlement" });
    const settlement = sSnap.data();
    if (settlement.settled) return settlement;
    const next = { ...settlement, settled: true, outcome: op.state, at: now() };
    tx.set(r.settlement(opId), next);
    return next;
  });

  const status = async ({ opId }) => {
    if (!nonEmpty(opId)) refuse("continuation-request-invalid", { detail: "opId" });
    const idx = await indexRef(opId).get();
    if (!idx.exists) refuse("unknown-operation");
    const namespace = checkNamespace(idx.data().namespace);
    const r = refs(namespace);
    const [op, settlement] = await Promise.all([r.operation(opId).get(), r.settlement(opId).get()]);
    if (!op.exists) refuse("unknown-operation");
    return { operation: view(op.data(), namespace), settlement: settlement.data() ?? null };
  };

  // Unsettled operations in one namespace, created at or before `before`, a page at a time in
  // document-id order. `after` is the previous page's `next`; `next` is null at the end. A page
  // may hold fewer than `limit` entries (the time filter applies after the read), never more.
  const unsettled = async ({ namespace, before, limit = DISCOVERY_LIMIT, after = null }) => {
    checkNamespace(namespace);
    if (!count(before)) refuse("continuation-request-invalid", { detail: "before" });
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > DISCOVERY_LIMIT) refuse("continuation-request-invalid", { detail: "limit" });
    if (after !== null && !/^[0-9a-f]{64}$/.test(String(after))) refuse("continuation-request-invalid", { detail: "after" });
    let query = refs(namespace).settlements().where("settled", "==", false).orderBy(admin.firestore.FieldPath.documentId()).limit(limit);
    if (after !== null) query = query.startAfter(after);
    const page = await query.get();
    const operations = page.docs.map(d => d.data()).filter(s => s.createdAt <= before).map(s => ({ opId: s.opId, createdAt: s.createdAt }));
    return { operations, next: page.size === limit ? page.docs[page.size - 1].id : null };
  };

  return { register, prepare, ackFinalized, activate, cancel, ackSettled, status, unsettled, refs, indexRef, pinRef };
};
