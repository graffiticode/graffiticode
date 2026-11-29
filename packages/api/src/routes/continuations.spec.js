// C4's continuation routes against the Firestore emulator: the real handlers
// (routes/continuations.js) over the real store (continuations.js), with fake identity
// verifiers only. Every test writes under its own random collection prefix and nothing is ever
// cleared or deleted, so the store's no-delete retention holds in the tests too.

import { createHash, randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { admin } from "../storage/firebase.js";
import { buildContinuationStore, DISCOVERY_LIMIT, requestDigest } from "../continuations.js";
import { buildAssignmentStore, identityKey, operationDocId, sessionDocId } from "../assignments.js";
import { buildContinuationRouter, parseContinuationConfig } from "./continuations.js";
import { UnavailableError } from "../errors/http.js";

if (!process.env.FIRESTORE_EMULATOR_HOST) {
  // Fail, never skip: this suite writes, and must only ever write to the emulator.
  throw new Error("routes/continuations.spec.js: FIRESTORE_EMULATOR_HOST is not set; run it under the Firestore emulator");
}

const db = admin.firestore();
const sha256 = text => createHash("sha256").update(text, "utf8").digest("hex");
const AUDIENCE = "urn:graffiticode:api:continuations";
const CONSOLE = "console@graffiticode-app.iam.gserviceaccount.com";
const RECOVERY = "recovery@graffiticode-app.iam.gserviceaccount.com";
const FRONTEND = "frontend@graffiticode-app.iam.gserviceaccount.com";
const TRIAL = "trial";

/** @type {(uid: string) => any} */
const user = uid => ({ kind: "user", uid, installation: "graffiticode" });
/** @type {(workspace: string) => any} */
const freePlan = workspace => ({ kind: "freePlan", uid: TRIAL, workspace, installation: "graffiticode" });

// Fake verifiers: "svc:<email>" is that service's token for AUDIENCE; "user:<uid>" a user's.
const verifyIdToken = async (token, audience) => {
  if (token === "verifier-down") throw Object.assign(new Error("fetch failed"), { cause: { code: "ECONNRESET" } });
  if (!token.startsWith("svc:") || audience !== AUDIENCE) throw new Error("Wrong recipient");
  return Object.fromEntries([["email", token.slice(4)], ["email_verified", true]]);
};
const validateToken = async token => {
  if (token === "user:auth-down") throw new UnavailableError("auth unavailable");
  if (!token.startsWith("user:")) throw new Error("invalid token");
  return { uid: token.slice(5) };
};

let clock = 1_900_000_000_000;
/** @param {any} [options] */
const setup = ({ canarySessions = ["canary-s"], canaryPrincipals = [user("canary"), freePlan("canary-ws")], prefix = `t-${randomUUID().slice(0, 8)}-` } = {}) => {
  let ids = 0;
  const store = buildContinuationStore({ db, prefix, canarySessions, canaryPrincipals, now: () => ++clock, newDestinationId: () => `dest-${++ids}-${prefix}` });
  const app = express();
  app.use(express.json());
  app.use("/internal/continuations", buildContinuationRouter({
    store,
    verifyIdToken,
    audience: AUDIENCE,
    callers: new Map([[CONSOLE, "console"], [RECOVERY, "recovery"]]),
    validateToken,
    freePlanUid: TRIAL,
    log: () => {},
  }));
  const assignments = buildAssignmentStore({ db, prefix, canarySessions, canaryPrincipals, now: () => ++clock, pick: () => 0 });
  return { prefix, store, app, assignments };
};
const ns = namespace => (namespace === "canary" ? "canary-" : "");
const setBarrier = (prefix, state, namespace = "production") =>
  db.collection(`${prefix}${ns(namespace)}l0182-continuation-barrier`).doc("state").set({ state, epoch: ++clock });

/**
 * @param {any} app
 * @param {string} route
 * @param {any} body
 * @param {{ as?: string, user?: string | null, workspace?: string | null, identity?: string }} [opts]
 */
const call = (app, route, body, { as = CONSOLE, user: uid = null, workspace = null, identity = undefined } = {}) => {
  let r = request(app).post(`/internal/continuations/${route}`).send(body);
  const id = identity ?? (as ? `svc:${as}` : null);
  if (id) r = r.set("X-Caller-Identity", id);
  if (uid) r = r.set("Authorization", `Bearer user:${uid}`);
  if (workspace) r = r.set("X-Attested-Workspace", workspace);
  return r;
};
const ok = res => {
  if (res.status !== 200) throw new Error(`expected 200, got ${res.status}: ${JSON.stringify(res.body)}`);
  return res.body.data;
};
const refusedWith = (res, status, reason) => {
  expect({ status: res.status, reason: res.body?.error?.reason }).toEqual({ status, reason });
};

// A claim of free-plan session S (unbound: its own item) by signed-in user `uid`.
const claimBody = (opId, S, { sourceVersion = 1, claimId = "claim-1" } = {}) =>
  ({ opId, session: S, source: S, sourceVersion, expectedRevision: 0, proof: { kind: "claim", claimId } });
const claimAs = (uid, workspace) => ({ user: uid, workspace });
// A transfer by the holder of `source` at revision n to `recipient`.
const transferBody = (opId, S, source, expectedRevision, recipient) =>
  ({ opId, session: S, source, sourceVersion: 1, expectedRevision, proof: { kind: "transfer" }, recipient });

// C2 → C3a → C4 for a registered operation, as the console drives them after C1 and C3.
const finish = async (app, reg) => {
  ok(await call(app, "prepare", { opId: reg.opId, namespace: reg.namespace }));
  ok(await call(app, "ack-finalized", { opId: reg.opId, namespace: reg.namespace, revision: reg.revision, destination: reg.destination, source: reg.source }));
  return ok(await call(app, "activate", { opId: reg.opId, namespace: reg.namespace }));
};
const binding = async (prefix, S, namespace = "production") =>
  (await db.collection(`${prefix}${ns(namespace)}respondent-bindings`).doc(sessionDocId(S)).get()).data() ?? null;
const history = async (prefix, S, namespace = "production") =>
  (await db.collection(`${prefix}${ns(namespace)}respondent-binding-history`).get()).docs.map(d => d.data()).filter(h => h.session === S).sort((a, b) => a.revision - b.revision);
const opSnap = (prefix, opId, namespace = "production") =>
  db.collection(`${prefix}${ns(namespace)}respondent-operations`).doc(operationDocId(opId)).get();

describe("configuration: unavailable by default", () => {
  it("is not configured without both an audience and callers, and refuses bad lists", () => {
    expect(parseContinuationConfig({})).toBeNull();
    expect(parseContinuationConfig({ CONTINUATION_AUDIENCE: AUDIENCE }).error).toMatch(/both required/);
    expect(parseContinuationConfig({ CONTINUATION_CALLERS: `${CONSOLE}=console` }).error).toMatch(/both required/);
    expect(parseContinuationConfig({ CONTINUATION_AUDIENCE: AUDIENCE, CONTINUATION_CALLERS: `${CONSOLE}=admin` }).error).toMatch(/entry/);
    expect(parseContinuationConfig({ CONTINUATION_AUDIENCE: AUDIENCE, CONTINUATION_CALLERS: `${CONSOLE}=console,${CONSOLE}=recovery` }).error).toMatch(/entry/);
    expect(parseContinuationConfig({ CONTINUATION_AUDIENCE: AUDIENCE, CONTINUATION_CALLERS: CONSOLE }).error).toMatch(/entry/);
    // Never the caller-context audience, defaulted or set.
    expect(parseContinuationConfig({ CONTINUATION_AUDIENCE: "urn:graffiticode:api", CONTINUATION_CALLERS: `${CONSOLE}=console` }).error).toMatch(/differ/);
    expect(parseContinuationConfig({ CONTINUATION_AUDIENCE: "aud-x", CALLER_CONTEXT_AUDIENCE: "aud-x", CONTINUATION_CALLERS: `${CONSOLE}=console` }).error).toMatch(/differ/);
    const config = parseContinuationConfig({ CONTINUATION_AUDIENCE: AUDIENCE, CONTINUATION_CALLERS: `${CONSOLE}=console, ${RECOVERY}=recovery` });
    expect(config).toEqual({ audience: AUDIENCE, callers: new Map([[CONSOLE, "console"], [RECOVERY, "recovery"]]) });
  });

  it("a missing creation barrier is closed: nothing is created", async () => {
    const { app, prefix } = setup();
    refusedWith(await call(app, "register", claimBody("op-1", "s-1"), claimAs("p", "ws-a")), 503, "barrier-closed");
    await setBarrier(prefix, "closed");
    refusedWith(await call(app, "register", claimBody("op-1", "s-1"), claimAs("p", "ws-a")), 503, "barrier-closed");
    expect((await db.collection(`${prefix}respondent-operations`).get()).size).toBe(0);
    expect((await db.collection(`${prefix}respondent-operation-index`).get()).size).toBe(0);
    expect((await db.collection(`${prefix}l0182-session-namespace`).get()).size).toBe(0);
  });
});

describe("the calling service and its role", () => {
  it("refuses a missing, invalid, unlisted or unverifiable service identity", async () => {
    const { app } = setup();
    refusedWith(await call(app, "status", { opId: "x" }, { as: null }), 401, "continuation-caller-invalid");
    refusedWith(await call(app, "status", { opId: "x" }, { identity: "forged" }), 401, "continuation-caller-invalid");
    refusedWith(await call(app, "status", { opId: "x" }, { as: FRONTEND }), 403, "continuation-caller-not-allowed");
    refusedWith(await call(app, "status", { opId: "x" }, { identity: "verifier-down" }), 503, "continuation-caller-unavailable");
  });

  it("a token for another audience is refused", async () => {
    const { store } = setup();
    const app = express();
    app.use(express.json());
    app.use("/internal/continuations", buildContinuationRouter({
      store, verifyIdToken, audience: "urn:other", callers: new Map([[CONSOLE, "console"]]), validateToken, freePlanUid: TRIAL, log: () => {},
    }));
    refusedWith(await call(app, "status", { opId: "x" }), 401, "continuation-caller-invalid");
  });

  it("a recovery runner can't create, prepare or acknowledge for the console", async () => {
    const { app, prefix } = setup();
    await setBarrier(prefix, "open");
    refusedWith(await call(app, "register", claimBody("op-r", "s-r"), { as: RECOVERY, ...claimAs("p", "ws-a") }), 403, "continuation-role-not-allowed");
    const reg = ok(await call(app, "register", claimBody("op-r", "s-r"), claimAs("p", "ws-a")));
    refusedWith(await call(app, "prepare", { opId: "op-r", namespace: "production" }, { as: RECOVERY }), 403, "continuation-role-not-allowed");
    ok(await call(app, "prepare", { opId: "op-r", namespace: "production" }));
    const ack = { opId: "op-r", namespace: "production", revision: 1, destination: reg.destination, source: "s-r" };
    refusedWith(await call(app, "ack-finalized", ack, { as: RECOVERY }), 403, "continuation-role-not-allowed");
    expect((await opSnap(prefix, "op-r")).data().ack).toEqual({});
    // Its unguarded cancel is refused; a guarded one isn't.
    refusedWith(await call(app, "cancel", { opId: "op-r", namespace: "production", reason: "abandoned" }, { as: RECOVERY }), 403, "recovery-cancel-unguarded");
    refusedWith(await call(app, "cancel", { opId: "op-r", namespace: "production", reason: "mine", ifPhase: { state: "prepared", ackFinalized: false } }, { as: RECOVERY }), 403, "recovery-cancel-unguarded");
    const cancelled = ok(await call(app, "cancel", { opId: "op-r", namespace: "production", reason: "abandoned", ifPhase: { state: "prepared", ackFinalized: false } }, { as: RECOVERY }));
    expect(cancelled).toMatchObject({ state: "cancelled", cancelReason: "abandoned" });
    refusedWith(await call(app, "ack-settled", { opId: "op-r", namespace: "production", outcome: "cancelled" }, { as: RECOVERY }), 403, "continuation-role-not-allowed");
    ok(await call(app, "status", { opId: "op-r" }, { as: RECOVERY }));
  });
});

describe("C0's respondent credential and action proof", () => {
  it("a service identity alone never registers: the respondent's credential is required and verified", async () => {
    const { app, prefix } = setup();
    await setBarrier(prefix, "open");
    refusedWith(await call(app, "register", claimBody("op-c", "s-c"), { workspace: "ws-a" }), 401, "respondent-credential-missing");
    refusedWith(await call(app, "register", claimBody("op-c", "s-c"), { workspace: "ws-a" }).set("Authorization", "Bearer forged"), 401, "respondent-credential-invalid");
    refusedWith(await call(app, "register", claimBody("op-c", "s-c"), claimAs("auth-down", "ws-a")), 503, "respondent-credential-unavailable");
    expect((await db.collection(`${prefix}respondent-operations`).get()).size).toBe(0);
  });

  it("a claim: the destination is the signed-in user, the source the attested workspace", async () => {
    const { app, prefix } = setup();
    await setBarrier(prefix, "open");
    refusedWith(await call(app, "register", claimBody("op-c", "s-c"), { user: "p" }), 403, "claim-workspace-unattested");
    refusedWith(await call(app, "register", claimBody("op-c", "s-c"), claimAs(TRIAL, "ws-a")), 403, "claim-needs-user");
    refusedWith(await call(app, "register", { ...claimBody("op-c", "s-c"), proof: { kind: "claim" } }, claimAs("p", "ws-a")), 400, "continuation-request-invalid");
    refusedWith(await call(app, "register", { ...claimBody("op-c", "s-c"), proof: { kind: "gift" } }, claimAs("p", "ws-a")), 400, "continuation-request-invalid");
    const reg = ok(await call(app, "register", claimBody("op-c", "s-c"), claimAs("p", "ws-a")));
    expect(reg).toMatchObject({ opId: "op-c", namespace: "production", state: "registered", session: "s-c", source: "s-c", revision: 1, replay: false });
    expect((await opSnap(prefix, "op-c")).data().request).toMatchObject({
      sourcePrincipal: freePlan("ws-a"), destPrincipal: user("p"), proof: { kind: "claim", claimId: "claim-1" },
    });
  });

  it("a transfer: the source is the verified holder, the recipient a full principal", async () => {
    const { app, prefix } = setup();
    await setBarrier(prefix, "open");
    await finish(app, ok(await call(app, "register", claimBody("op-1", "s-t"), claimAs("p", "ws-a"))));
    const dest1 = (await binding(prefix, "s-t")).active.destination;
    refusedWith(await call(app, "register", transferBody("op-2", "s-t", dest1, 1, { kind: "user", uid: "q" }), { user: "p" }), 400, "principal-invalid");
    refusedWith(await call(app, "register", transferBody("op-2", "s-t", dest1, 1, user("q")), { user: TRIAL }), 503, "respondent-unattested");
    // Someone who isn't the holder.
    refusedWith(await call(app, "register", transferBody("op-2", "s-t", dest1, 1, user("q")), { user: "r" }), 403, "not-respondent");
    refusedWith(await call(app, "register", transferBody("op-2", "s-t", dest1, 1, user("p")), { user: "p" }), 400, "continuation-request-invalid");
    const reg = ok(await call(app, "register", transferBody("op-2", "s-t", dest1, 1, user("q")), { user: "p" }));
    expect((await opSnap(prefix, "op-2")).data().request).toMatchObject({ sourcePrincipal: user("p"), destPrincipal: user("q"), proof: { kind: "transfer" } });
    expect(reg.revision).toBe(2);
  });

  it("the source must be the session's current holder at the expected revision", async () => {
    const { app, prefix } = setup();
    await setBarrier(prefix, "open");
    // Unbound: the source item is the session, at revision 0.
    refusedWith(await call(app, "register", { ...claimBody("op-u", "s-u"), source: "other" }, claimAs("p", "ws-a")), 403, "not-session-source");
    refusedWith(await call(app, "register", { ...claimBody("op-u", "s-u"), expectedRevision: 1 }, claimAs("p", "ws-a")), 403, "not-session-source");
    await finish(app, ok(await call(app, "register", claimBody("op-u", "s-u"), claimAs("p", "ws-a"))));
    const dest = (await binding(prefix, "s-u")).active.destination;
    refusedWith(await call(app, "register", transferBody("op-v", "s-u", dest, 0, user("q")), { user: "p" }), 409, "revision-changed");
    refusedWith(await call(app, "register", transferBody("op-v", "s-u", "s-u", 1, user("q")), { user: "p" }), 403, "not-current-holder");
  });
});

describe("the protocol, end to end", () => {
  it("C0 → C2 → C3a → C4 publishes the pointer, the descriptor and the result atomically, then settles", async () => {
    const { app, prefix } = setup();
    await setBarrier(prefix, "open");
    const reg = ok(await call(app, "register", claimBody("op-1", "s-1"), claimAs("p", "ws-a")));
    const prepared = ok(await call(app, "prepare", { opId: "op-1", namespace: "production" }));
    expect(prepared.state).toBe("prepared");
    expect(await binding(prefix, "s-1")).toEqual({ session: "s-1", active: null, prepared: { opId: "op-1", revision: 1 } });
    // Activation needs the console's finalized acknowledgement.
    refusedWith(await call(app, "activate", { opId: "op-1", namespace: "production" }), 409, "not-ready");
    expect(await history(prefix, "s-1")).toEqual([]);
    ok(await call(app, "ack-finalized", { opId: "op-1", namespace: "production", revision: 1, destination: reg.destination, source: "s-1" }));
    // Settlement only after the end.
    refusedWith(await call(app, "ack-settled", { opId: "op-1", namespace: "production", outcome: "completed" }), 409, "not-terminal");
    const done = ok(await call(app, "activate", { opId: "op-1", namespace: "production" }));
    expect(done).toMatchObject({ state: "completed", result: { revision: 1, destination: reg.destination } });
    expect(await binding(prefix, "s-1")).toEqual({ session: "s-1", active: { principal: user("p"), revision: 1, opId: "op-1", destination: reg.destination }, prepared: null });
    const [descriptor] = await history(prefix, "s-1");
    expect(descriptor).toMatchObject({ session: "s-1", revision: 1, principal: user("p"), destination: reg.destination, opId: "op-1" });
    expect(descriptor.readyAt).toBeTruthy();
    refusedWith(await call(app, "cancel", { opId: "op-1", namespace: "production", reason: "late" }), 409, "past-point-of-no-return");
    refusedWith(await call(app, "ack-settled", { opId: "op-1", namespace: "production", outcome: "cancelled" }), 409, "console-not-settled");
    const settled = ok(await call(app, "ack-settled", { opId: "op-1", namespace: "production", outcome: "completed" }));
    expect(settled).toMatchObject({ opId: "op-1", settled: true, outcome: "completed" });
    const status = ok(await call(app, "status", { opId: "op-1" }));
    expect(status.operation).toMatchObject({ state: "completed", namespace: "production" });
    expect(status.settlement).toMatchObject({ settled: true });
  });

  it("acknowledgements must match the operation's revision, destination and source", async () => {
    const { app, prefix } = setup();
    await setBarrier(prefix, "open");
    const reg = ok(await call(app, "register", claimBody("op-a", "s-a"), claimAs("p", "ws-a")));
    const ack = { opId: "op-a", namespace: "production", revision: 1, destination: reg.destination, source: "s-a" };
    // Before C2: not prepared.
    refusedWith(await call(app, "ack-finalized", ack), 409, "not-prepared");
    ok(await call(app, "prepare", { opId: "op-a", namespace: "production" }));
    refusedWith(await call(app, "ack-finalized", { ...ack, revision: 2 }), 409, "ack-mismatch");
    refusedWith(await call(app, "ack-finalized", { ...ack, destination: "dest-other" }), 409, "ack-mismatch");
    refusedWith(await call(app, "ack-finalized", { ...ack, source: "other" }), 409, "ack-mismatch");
    refusedWith(await call(app, "ack-finalized", { ...ack, opId: "op-nope" }), 400, "unknown-operation");
    expect((await opSnap(prefix, "op-a")).data().ack).toEqual({});
    ok(await call(app, "ack-finalized", ack));
    const first = (await opSnap(prefix, "op-a")).data().ack.finalized;
    ok(await call(app, "ack-finalized", ack)); // an identical repeat: no-op
    expect((await opSnap(prefix, "op-a")).data().ack.finalized).toEqual(first);
  });

  it("replay of C0: the same request returns the registration; any difference is a mismatch", async () => {
    const { app, prefix } = setup();
    await setBarrier(prefix, "open");
    const reg = ok(await call(app, "register", claimBody("op-1", "s-1"), claimAs("p", "ws-a")));
    // Replays answer whatever the barrier now says.
    await setBarrier(prefix, "closed");
    const again = ok(await call(app, "register", claimBody("op-1", "s-1"), claimAs("p", "ws-a")));
    expect(again).toMatchObject({ opId: "op-1", destination: reg.destination, replay: true });
    refusedWith(await call(app, "register", claimBody("op-1", "s-1", { sourceVersion: 2 }), claimAs("p", "ws-a")), 400, "operation-mismatch");
    refusedWith(await call(app, "register", claimBody("op-1", "s-1", { claimId: "claim-2" }), claimAs("p", "ws-a")), 400, "operation-mismatch");
    refusedWith(await call(app, "register", claimBody("op-1", "s-1"), claimAs("q", "ws-a")), 400, "operation-mismatch");
    refusedWith(await call(app, "register", claimBody("op-1", "s-1"), claimAs("p", "ws-b")), 400, "operation-mismatch");
    expect((await db.collection(`${prefix}respondent-operations`).get()).size).toBe(1);
  });

  it("claim A → transfer B → replay A: A's recorded result, and B's authority unchanged (I6)", async () => {
    const { app, prefix } = setup();
    await setBarrier(prefix, "open");
    const a = ok(await call(app, "register", claimBody("op-A", "s-x"), claimAs("p", "ws-a")));
    await finish(app, a);
    ok(await call(app, "ack-settled", { opId: "op-A", namespace: "production", outcome: "completed" }));
    const b = ok(await call(app, "register", transferBody("op-B", "s-x", a.destination, 1, user("q")), { user: "p" }));
    await finish(app, b);
    const before = await binding(prefix, "s-x");
    const opBefore = (await opSnap(prefix, "op-A")).updateTime;
    // Every step of A, replayed after B.
    const replay = ok(await call(app, "register", claimBody("op-A", "s-x"), claimAs("p", "ws-a")));
    expect(replay).toMatchObject({ state: "completed", result: { revision: 1, destination: a.destination }, replay: true });
    expect(ok(await call(app, "prepare", { opId: "op-A", namespace: "production" })).result).toEqual({ revision: 1, destination: a.destination });
    ok(await call(app, "ack-finalized", { opId: "op-A", namespace: "production", revision: 1, destination: a.destination, source: "s-x" }));
    expect(ok(await call(app, "activate", { opId: "op-A", namespace: "production" })).result).toEqual({ revision: 1, destination: a.destination });
    ok(await call(app, "ack-settled", { opId: "op-A", namespace: "production", outcome: "completed" }));
    expect(await binding(prefix, "s-x")).toEqual(before);
    expect(before.active).toMatchObject({ principal: user("q"), revision: 2, opId: "op-B" });
    expect((await opSnap(prefix, "op-A")).updateTime.isEqual(opBefore)).toBe(true);
    expect((await history(prefix, "s-x")).map(h => [h.revision, h.opId])).toEqual([[1, "op-A"], [2, "op-B"]]);
  });
});

describe("cancellation", () => {
  it("cancel before C4 is terminal: later steps fail on the record, which never changes", async () => {
    const { app, prefix } = setup();
    await setBarrier(prefix, "open");
    const reg = ok(await call(app, "register", claimBody("op-c", "s-c"), claimAs("p", "ws-a")));
    ok(await call(app, "prepare", { opId: "op-c", namespace: "production" }));
    ok(await call(app, "ack-finalized", { opId: "op-c", namespace: "production", revision: 1, destination: reg.destination, source: "s-c" }));
    const cancelled = ok(await call(app, "cancel", { opId: "op-c", namespace: "production", reason: "user-declined" }));
    expect(cancelled).toMatchObject({ state: "cancelled", cancelReason: "user-declined" });
    // The prepared binding is released; nothing is published.
    expect(await binding(prefix, "s-c")).toEqual({ session: "s-c", active: null, prepared: null });
    const at = (await opSnap(prefix, "op-c")).updateTime;
    refusedWith(await call(app, "activate", { opId: "op-c", namespace: "production" }), 409, "operation-terminal");
    refusedWith(await call(app, "prepare", { opId: "op-c", namespace: "production" }), 409, "operation-terminal");
    refusedWith(await call(app, "ack-finalized", { opId: "op-c", namespace: "production", revision: 1, destination: reg.destination, source: "s-c" }), 409, "operation-terminal");
    // The first reason wins.
    expect(ok(await call(app, "cancel", { opId: "op-c", namespace: "production", reason: "other" })).cancelReason).toBe("user-declined");
    expect((await opSnap(prefix, "op-c")).updateTime.isEqual(at)).toBe(true);
    expect(await history(prefix, "s-c")).toEqual([]);
    ok(await call(app, "ack-settled", { opId: "op-c", namespace: "production", outcome: "cancelled" }));
    expect((await opSnap(prefix, "op-c")).updateTime.isEqual(at)).toBe(true);
    // The session can be continued again by a new operation.
    const next = ok(await call(app, "register", claimBody("op-d", "s-c"), claimAs("p", "ws-a")));
    expect(next.revision).toBe(1);
  });

  it("cancel racing activate: exactly one wins, and the state agrees with it", async () => {
    const { app, prefix } = setup();
    await setBarrier(prefix, "open");
    for (let i = 0; i < 4; i++) {
      const opId = `op-race-${i}`;
      const S = `s-race-${i}`;
      const reg = ok(await call(app, "register", claimBody(opId, S), claimAs("p", "ws-a")));
      ok(await call(app, "prepare", { opId, namespace: "production" }));
      ok(await call(app, "ack-finalized", { opId, namespace: "production", revision: 1, destination: reg.destination, source: S }));
      let [act, can] = await Promise.all([
        call(app, "activate", { opId, namespace: "production" }),
        call(app, "cancel", { opId, namespace: "production", reason: "user-declined" }),
      ]);
      // Under contention a side may exhaust its transaction retries: that refusal is temporary,
      // and its retry then meets the decided state.
      if (act.status === 503 && can.status === 503) expect((await opSnap(prefix, opId)).data().state).toBe("prepared");
      if (act.status === 503) {
        expect(act.body.error.temporary).toBe(true);
        act = await call(app, "activate", { opId, namespace: "production" });
      }
      if (can.status === 503) {
        expect(can.body.error.temporary).toBe(true);
        can = await call(app, "cancel", { opId, namespace: "production", reason: "user-declined" });
      }
      const state = (await opSnap(prefix, opId)).data().state;
      const b = await binding(prefix, S);
      if (state === "completed") {
        expect(act.status).toBe(200);
        refusedWith(can, 409, "past-point-of-no-return");
        expect(b.active.opId).toBe(opId);
        expect(await history(prefix, S)).toHaveLength(1);
      } else {
        expect(state).toBe("cancelled");
        expect(can.status).toBe(200);
        refusedWith(act, 409, "operation-terminal");
        expect(b).toEqual({ session: S, active: null, prepared: null });
        expect(await history(prefix, S)).toEqual([]);
      }
    }
  }, 60_000);

  it("a stale recovery decision is refused: the phase moved after the runner looked", async () => {
    const { app, prefix } = setup();
    await setBarrier(prefix, "open");
    const reg = ok(await call(app, "register", claimBody("op-s", "s-s"), claimAs("p", "ws-a")));
    const observed = { state: "registered", ackFinalized: false };
    // C2 commits after the runner's snapshot.
    ok(await call(app, "prepare", { opId: "op-s", namespace: "production" }));
    refusedWith(await call(app, "cancel", { opId: "op-s", namespace: "production", reason: "abandoned", ifPhase: observed }, { as: RECOVERY }), 503, "phase-advanced");
    // C3a commits after the next snapshot.
    const observed2 = { state: "prepared", ackFinalized: false };
    ok(await call(app, "ack-finalized", { opId: "op-s", namespace: "production", revision: 1, destination: reg.destination, source: "s-s" }));
    refusedWith(await call(app, "cancel", { opId: "op-s", namespace: "production", reason: "abandoned", ifPhase: observed2 }, { as: RECOVERY }), 503, "phase-advanced");
    expect((await opSnap(prefix, "op-s")).data().state).toBe("prepared");
    // Row 5: prepared with the acknowledgement rolls forward.
    expect(ok(await call(app, "activate", { opId: "op-s", namespace: "production" }, { as: RECOVERY })).state).toBe("completed");
    refusedWith(await call(app, "cancel", { opId: "op-s", namespace: "production", reason: "abandoned", ifPhase: { state: "completed", ackFinalized: true } }, { as: RECOVERY }), 403, "recovery-roll-forward-only");
  });
});

describe("canary namespaces", () => {
  const CANARY_USER = "canary";
  it("routes at C0, records the namespace on every step, and refuses a mismatch", async () => {
    const { app, prefix } = setup();
    await setBarrier(prefix, "open", "canary");
    const reg = ok(await call(app, "register", claimBody("op-k", "canary-s"), claimAs(CANARY_USER, "canary-ws")));
    expect(reg.namespace).toBe("canary");
    refusedWith(await call(app, "prepare", { opId: "op-k", namespace: "production" }), 409, "namespace-mismatch");
    refusedWith(await call(app, "prepare", { opId: "op-k", namespace: "nowhere" }), 409, "namespace-mismatch");
    refusedWith(await call(app, "prepare", { opId: "op-k" }), 400, "continuation-request-invalid");
    await finish(app, reg);
    expect((await binding(prefix, "canary-s", "canary")).active.principal).toEqual(user(CANARY_USER));
    expect(await binding(prefix, "canary-s")).toBeNull();
    expect((await db.collection(`${prefix}respondent-operations`).get()).size).toBe(0);
    refusedWith(await call(app, "ack-settled", { opId: "op-k", namespace: "production", outcome: "completed" }), 409, "namespace-mismatch");
    ok(await call(app, "ack-settled", { opId: "op-k", namespace: "canary", outcome: "completed" }));
  });

  it("only canary-owned principals, and the barriers are independent", async () => {
    const { app, prefix } = setup();
    // Production closed, canary open.
    await setBarrier(prefix, "open", "canary");
    refusedWith(await call(app, "register", claimBody("op-k", "canary-s"), claimAs("p", "canary-ws")), 403, "canary-fixture-only");
    refusedWith(await call(app, "register", claimBody("op-k", "canary-s"), claimAs(CANARY_USER, "ws-a")), 403, "canary-fixture-only");
    refusedWith(await call(app, "register", claimBody("op-p", "s-p"), claimAs("p", "ws-a")), 503, "barrier-closed");
    ok(await call(app, "register", claimBody("op-k", "canary-s"), claimAs(CANARY_USER, "canary-ws")));
  });

  it("a C0 retry after a lost response, with the list changed, replays in the original namespace; a pinned session keeps its namespace", async () => {
    const prefix = `t-${randomUUID().slice(0, 8)}-`;
    const before = setup({ prefix });
    await setBarrier(prefix, "open", "canary");
    await setBarrier(prefix, "open");
    const reg = ok(await call(before.app, "register", claimBody("op-k", "canary-s"), claimAs(CANARY_USER, "canary-ws")));
    // The list no longer names the session.
    const after = setup({ prefix, canarySessions: [] });
    const replay = ok(await call(after.app, "register", claimBody("op-k", "canary-s"), claimAs(CANARY_USER, "canary-ws")));
    expect(replay).toMatchObject({ namespace: "canary", destination: reg.destination, replay: true });
    ok(await call(after.app, "prepare", { opId: "op-k", namespace: "canary" }));
    // A new operation for the pinned session stays canary too (its pin, not the list).
    ok(await call(after.app, "cancel", { opId: "op-k", namespace: "canary", reason: "test" }));
    expect(ok(await call(after.app, "register", claimBody("op-k2", "canary-s"), claimAs(CANARY_USER, "canary-ws"))).namespace).toBe("canary");
    // And a production-pinned session stays production once listed.
    ok(await call(before.app, "register", claimBody("op-p", "s-p"), claimAs("p", "ws-a")));
    const listed = setup({ prefix, canarySessions: ["s-p"] });
    expect(ok(await call(listed.app, "register", claimBody("op-p2", "s-p"), claimAs("p", "ws-a"))).namespace).toBe("production");
  });

  it("a session pinned by an earlier freeze decides C0's namespace", async () => {
    const { app, prefix } = setup({ canarySessions: [] });
    await setBarrier(prefix, "open");
    await db.collection(`${prefix}l0182-session-namespace`).doc(sessionDocId("s-pinned")).create({ session: "s-pinned", namespace: "canary", at: 1 });
    refusedWith(await call(app, "register", claimBody("op-1", "s-pinned"), claimAs("p", "ws-a")), 403, "canary-fixture-only");
  });
});

describe("submissions racing preparation and activation", () => {
  const survey = "civic-priorities";
  const content = JSON.stringify({ style: "ranked-choice", options: ["a"] });
  const candidate = { instance: `${survey}-1`, digest: sha256(content), content };
  const used = S => [{ key: identityKey(survey, S), survey, session: S, instance: candidate.instance, digest: candidate.digest, content }];
  const ready = async ({ assignments }, S) => {
    await assignments.setCutover({ from: "backfill", to: "reconciling" }).catch(() => {});
    await assignments.setCutover({ from: "reconciling", to: "done" }).catch(() => {});
    await assignments.resolve({ requests: [{ identity: { survey, session: S }, key: identityKey(survey, S), ordinal: 0, candidates: [candidate] }], taskId: `task-${S}` });
  };
  const submit = (assignments, S, caller, derived = { [S]: { principal: freePlan("ws-a") } }) =>
    assignments.submit({ taskId: `task-${S}`, caller, used: used(S), derived });
  const codeOf = p => p.then(() => null, e => e.code);

  it("prepared refuses either principal temporarily; after activation only the new holder submits", async () => {
    const t = setup();
    await setBarrier(t.prefix, "open");
    await ready(t, "s-1");
    const reg = ok(await call(t.app, "register", claimBody("op-1", "s-1"), claimAs("p", "ws-a")));
    ok(await call(t.app, "prepare", { opId: "op-1", namespace: "production" }));
    expect(await codeOf(submit(t.assignments, "s-1", freePlan("ws-a")))).toBe("respondent-continuing");
    expect(await codeOf(submit(t.assignments, "s-1", user("p")))).toBe("respondent-continuing");
    ok(await call(t.app, "ack-finalized", { opId: "op-1", namespace: "production", revision: 1, destination: reg.destination, source: "s-1" }));
    expect(await codeOf(submit(t.assignments, "s-1", user("p")))).toBe("respondent-continuing");
    ok(await call(t.app, "activate", { opId: "op-1", namespace: "production" }));
    // The derived answer (stale now) is never used for a bound session.
    expect((await submit(t.assignments, "s-1", freePlan("ws-a"))).read).toEqual([{ key: identityKey(survey, "s-1"), reason: "not-respondent" }]);
    const frozen = await submit(t.assignments, "s-1", user("p"), {});
    expect(frozen.status).toBe("frozen");
    const record = (await t.assignments.refs("production").record(identityKey(survey, "s-1")).get()).data();
    expect(record.frozen).toMatchObject({ principal: user("p"), revision: 1, basis: "binding" });
  });

  it("a freeze before preparation keeps its attribution; cancellation leaves it alone", async () => {
    const t = setup();
    await setBarrier(t.prefix, "open");
    await ready(t, "s-2");
    expect((await submit(t.assignments, "s-2", freePlan("ws-a"))).status).toBe("frozen");
    const reg = ok(await call(t.app, "register", claimBody("op-2", "s-2"), claimAs("p", "ws-a")));
    await finish(t.app, reg);
    const record = (await t.assignments.refs("production").record(identityKey(survey, "s-2")).get()).data();
    expect(record.frozen).toMatchObject({ principal: freePlan("ws-a"), revision: 0, basis: "derived" });
    // The current respondent may submit again; nothing is rewritten.
    expect(await submit(t.assignments, "s-2", user("p"), {})).toMatchObject({ status: "frozen", frozen: [], already: [identityKey(survey, "s-2")] });
  });

  it("concurrent submissions and preparation serialize: never a freeze under a prepared binding", async () => {
    const t = setup();
    await setBarrier(t.prefix, "open");
    for (let i = 0; i < 6; i++) {
      const S = `s-con-${i}`;
      await ready(t, S);
      ok(await call(t.app, "register", claimBody(`op-con-${i}`, S), claimAs("p", "ws-a")));
      const [sub, prep] = await Promise.all([
        submit(t.assignments, S, freePlan("ws-a")).then(r => r, e => e),
        call(t.app, "prepare", { opId: `op-con-${i}`, namespace: "production" }),
      ]);
      expect(prep.status).toBe(200);
      const record = (await t.assignments.refs("production").record(identityKey(survey, S)).get()).data();
      if (sub.status === "frozen") {
        // It committed first, under revision 0.
        expect(record.frozen).toMatchObject({ principal: freePlan("ws-a"), revision: 0 });
      } else {
        expect(sub.code).toBe("respondent-continuing");
        expect(record.frozen).toBeUndefined();
      }
    }
  }, 60_000);

  it("concurrent submissions and activation: the freeze sees the old or the new binding, never neither", async () => {
    const t = setup();
    await setBarrier(t.prefix, "open");
    for (let i = 0; i < 6; i++) {
      const S = `s-act-${i}`;
      await ready(t, S);
      const reg = ok(await call(t.app, "register", claimBody(`op-act-${i}`, S), claimAs("p", "ws-a")));
      ok(await call(t.app, "prepare", { opId: reg.opId, namespace: "production" }));
      ok(await call(t.app, "ack-finalized", { opId: reg.opId, namespace: "production", revision: 1, destination: reg.destination, source: S }));
      const [sub, act] = await Promise.all([
        submit(t.assignments, S, user("p"), {}).then(r => r, e => e),
        call(t.app, "activate", { opId: reg.opId, namespace: "production" }),
      ]);
      expect(act.status).toBe(200);
      if (sub.status === "frozen") {
        const record = (await t.assignments.refs("production").record(identityKey(survey, S)).get()).data();
        expect(record.frozen).toMatchObject({ principal: user("p"), revision: 1, basis: "binding" });
      } else {
        expect(sub.code).toBe("respondent-continuing");
      }
    }
  }, 60_000);
});

describe("discovery of unsettled operations", () => {
  it("is bounded and paginated, oldest-created filter applied, settled ones left out", async () => {
    const { app, prefix } = setup();
    await setBarrier(prefix, "open");
    const ids = [];
    for (let i = 0; i < 5; i++) {
      const reg = ok(await call(app, "register", claimBody(`op-d-${i}`, `s-d-${i}`), claimAs("p", "ws-a")));
      ids.push(reg.opId);
    }
    // One settled (cancelled, then acknowledged).
    ok(await call(app, "cancel", { opId: "op-d-0", namespace: "production", reason: "test" }));
    ok(await call(app, "ack-settled", { opId: "op-d-0", namespace: "production", outcome: "cancelled" }));
    const cutoff = (await db.collection(`${prefix}respondent-operation-settlement`).doc(operationDocId("op-d-3")).get()).data().createdAt;
    const seen = [];
    let after = null;
    for (let pages = 0; pages < 10; pages++) {
      const page = ok(await call(app, "unsettled", { namespace: "production", before: cutoff, limit: 2, after }, { as: RECOVERY }));
      expect(page.operations.length).toBeLessThanOrEqual(2);
      seen.push(...page.operations.map(o => o.opId));
      if (!page.next) break;
      after = page.next;
    }
    expect(seen.sort()).toEqual(["op-d-1", "op-d-2", "op-d-3"]);
    refusedWith(await call(app, "unsettled", { namespace: "production", before: cutoff, limit: DISCOVERY_LIMIT + 1 }), 400, "continuation-request-invalid");
    refusedWith(await call(app, "unsettled", { namespace: "production", before: cutoff, after: "../x" }), 400, "continuation-request-invalid");
    refusedWith(await call(app, "unsettled", { namespace: "staging", before: cutoff }), 409, "namespace-invalid");
    expect(ok(await call(app, "unsettled", { namespace: "canary", before: cutoff })).operations).toEqual([]);
  });

  it("status is unknown for an operation never registered", async () => {
    const { app } = setup();
    refusedWith(await call(app, "status", { opId: "never" }), 400, "unknown-operation");
    refusedWith(await call(app, "status", {}), 400, "continuation-request-invalid");
  });
});

describe("the request digest", () => {
  it("covers both principals and the proof", () => {
    const base = { opId: "o", session: "s", source: "s", sourceVersion: 1, expectedRevision: 0, sourcePrincipal: freePlan("a"), destPrincipal: user("p"), proof: { kind: "claim", claimId: "c" } };
    const d = requestDigest(base);
    expect(requestDigest({ ...base, destPrincipal: user("q") })).not.toBe(d);
    expect(requestDigest({ ...base, sourcePrincipal: freePlan("b") })).not.toBe(d);
    expect(requestDigest({ ...base, proof: { kind: "claim", claimId: "d" } })).not.toBe(d);
    expect(requestDigest({ ...base })).toBe(d);
  });
});

describe("review regressions (#499 at 8a2037d8)", () => {
  it("recovery never cancels an acknowledged continuation: it only rolls forward", async () => {
    const { app, prefix } = setup();
    await setBarrier(prefix, "open");
    const reg = ok(await call(app, "register", claimBody("op-f", "s-f"), claimAs("p", "ws-a")));
    ok(await call(app, "prepare", { opId: "op-f", namespace: "production" }));
    ok(await call(app, "ack-finalized", { opId: "op-f", namespace: "production", revision: 1, destination: reg.destination, source: "s-f" }));
    // The runner's observation is accurate, and still refused.
    refusedWith(await call(app, "cancel", { opId: "op-f", namespace: "production", reason: "abandoned", ifPhase: { state: "prepared", ackFinalized: true } }, { as: RECOVERY }), 403, "recovery-roll-forward-only");
    for (const state of ["cancelled", "completed", "anything"]) {
      refusedWith(await call(app, "cancel", { opId: "op-f", namespace: "production", reason: "abandoned", ifPhase: { state, ackFinalized: false } }, { as: RECOVERY }), 403, "recovery-roll-forward-only");
    }
    const op = (await opSnap(prefix, "op-f")).data();
    expect(op.state).toBe("prepared");
    expect((await binding(prefix, "s-f")).prepared).toEqual({ opId: "op-f", revision: 1 });
    expect(ok(await call(app, "activate", { opId: "op-f", namespace: "production" }, { as: RECOVERY })).state).toBe("completed");
  });

  it("the console may still cancel an acknowledged continuation before activation", async () => {
    const { app, prefix } = setup();
    await setBarrier(prefix, "open");
    const reg = ok(await call(app, "register", claimBody("op-g", "s-g"), claimAs("p", "ws-a")));
    ok(await call(app, "prepare", { opId: "op-g", namespace: "production" }));
    ok(await call(app, "ack-finalized", { opId: "op-g", namespace: "production", revision: 1, destination: reg.destination, source: "s-g" }));
    expect(ok(await call(app, "cancel", { opId: "op-g", namespace: "production", reason: "user-declined" })).state).toBe("cancelled");
  });

  it("a recipient must be a principal ingress can build", async () => {
    const { app, prefix } = setup();
    await setBarrier(prefix, "open");
    await finish(app, ok(await call(app, "register", claimBody("op-1", "s-r"), claimAs("p", "ws-a"))));
    const dest = (await binding(prefix, "s-r")).active.destination;
    const transfer = recipient => call(app, "register", transferBody("op-2", "s-r", dest, 1, recipient), { user: "p" });
    // The shared trial uid as a user, and a free-plan principal with another uid.
    refusedWith(await transfer(user(TRIAL)), 400, "principal-invalid");
    refusedWith(await transfer({ kind: "freePlan", uid: "q", workspace: "ws-q", installation: "graffiticode" }), 400, "principal-invalid");
    refusedWith(await transfer({ ...user("q"), installation: "elsewhere" }), 400, "principal-invalid");
    // Inherited kind names are no kind.
    for (const kind of ["constructor", "__proto__", "toString", "hasOwnProperty"]) {
      refusedWith(await transfer({ kind, uid: "q", installation: "graffiticode" }), 400, "principal-invalid");
    }
    refusedWith(await transfer("q"), 400, "principal-invalid");
    // Non-string kinds: never thrown on, never retryable.
    for (const kind of [{ toString: null }, { toString: "x" }, ["user"], 1, true, null]) {
      refusedWith(await transfer({ kind, uid: "q", installation: "graffiticode" }), 400, "principal-invalid");
    }
    expect((await db.collection(`${prefix}respondent-operations`).get()).size).toBe(1);
    // What ingress builds is accepted: a user, or the trial uid's free-plan principal.
    ok(await transfer(freePlan("ws-z")));
  });

  it("a long session (600 characters) registers and continues", async () => {
    const { app, prefix } = setup();
    await setBarrier(prefix, "open");
    const S = `s-${"x".repeat(598)}`;
    expect(S.length).toBe(600);
    const reg = ok(await call(app, "register", claimBody("op-long", S), claimAs("p", "ws-a")));
    await finish(app, reg);
    // An existing binding for it continues by transfer.
    const next = ok(await call(app, "register", transferBody("op-long-2", S, reg.destination, 1, user("q")), { user: "p" }));
    await finish(app, next);
    expect((await binding(prefix, S)).active).toMatchObject({ principal: user("q"), revision: 2 });
    refusedWith(await call(app, "register", claimBody("op-empty", ""), claimAs("p", "ws-a")), 400, "continuation-request-invalid");
  });

  it("status needs no namespace: it discovers the recorded one", async () => {
    const { app, prefix } = setup();
    await setBarrier(prefix, "open", "canary");
    ok(await call(app, "register", claimBody("op-n", "canary-s"), claimAs("canary", "canary-ws")));
    expect(ok(await call(app, "status", { opId: "op-n" }, { as: RECOVERY })).operation.namespace).toBe("canary");
  });
});
