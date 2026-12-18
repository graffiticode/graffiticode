// The lock never depends on deleting a document (IAM deny policy firestore-no-deletes; 6a failure, 2026-12-18): an
// unlocked lock is a free record, and every write is conditional. The fake refuses every DELETE, as production does.
import test from "node:test";
import assert from "node:assert/strict";
import { fakeFirestore, failFreeWrite } from "./fake-firestore.js";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import { createCoordination, LockHeldError, NotOwnerError, releaseHolder, canaryHolder, acquisitionDigest, encodeFields, TTL_MS, FREE, lockStatusText } from "../src/release-lock.js";

const LOCK = "projects/graffiticode/databases/coordination/documents/locks/release-canary";
const R1 = releaseHolder("l0187", "rmx1");
const C1 = canaryHolder("canary-e1");

function setup(wrap = f => f) {
  const fs = fakeFirestore();
  let t = 1_000_000;
  const clock = { now: () => t, advance: ms => { t += ms; } };
  const make = (firestore = wrap(fs.firestore)) => createCoordination({ project: "graffiticode", firestore, now: clock.now });
  return { ...fs, clock, c: make(), make };
}
const deletes = calls => calls.filter(([m]) => m === "DELETE").length;

test("the fake refuses every DELETE, as the deny policy does", async () => {
  const { firestore } = fakeFirestore();
  assert.equal((await firestore("DELETE", LOCK)).status, 403);
});

test("first acquisition creates; release leaves a free record; reacquisition replaces it with a clean lease; nothing is deleted", async () => {
  const { c, make, calls, docs } = setup();
  assert.equal(await c.readLock(), null);
  assert.equal(await c.readLockDocument(), null);
  const first = await c.acquire({ holder: C1, kind: "canary" });
  assert.ok(calls.some(([m, r]) => m === "PATCH" && r.endsWith("?currentDocument.exists=false")), "first acquisition is a create");
  await c.openRun({ token: first.token, execution: "canary-e1", connectionId: "conn-A", baseline: [] });
  await c.closeRun({ execution: "canary-e1", connectionId: "conn-A", restoredBy: "canary-e1", verified: true });
  await c.release({ token: first.token });
  const free = await c.readLockDocument();
  assert.equal(free.record.state, FREE);
  assert.deepEqual(free.record.previous, { holder: C1, kind: "canary", acquisition: acquisitionDigest(first.token), epoch: 0, how: "released" });
  assert.equal(free.record.token, undefined, "a free record never keeps a token");
  assert.equal(await c.readLock(), null, "a free record is a free lock");
  assert.equal(await c.holds(first.token), false);
  await assert.rejects(c.release({ token: first.token }), NotOwnerError);

  const before = calls.length;
  const second = await make().acquire({ holder: R1, kind: "release" });
  const write = calls.slice(before).find(([m]) => m === "PATCH");
  assert.match(write[1], new RegExp(`\\?currentDocument\\.updateTime=${encodeURIComponent(free.updateTime)}$`), "reacquisition is conditioned on the free record's version");
  assert.notEqual(second.token, first.token);
  const lease = (await c.readLock()).record;
  assert.deepEqual(Object.keys(lease).sort(), ["acquiredAt", "epoch", "expiresAt", "holder", "kind", "state", "token"], "nothing of the earlier lease carries over");
  assert.equal(lease.epoch, 0);
  assert.equal(deletes(calls), 0);
  assert.equal(docs.size, 2, "the lock and the run record; nothing removed");
});

test("nothing from a rolled-back, blocked or cleared lease leaks into the next acquisition", async () => {
  const { c, make, clock } = setup();
  const old = await c.acquire({ holder: R1, kind: "release", note: "n" });
  const reservation = await c.reserveChild({ token: old.token });
  await c.adoptChild({ holder: R1, reservation, execution: "canary-c1" });
  const frozen = await c.freezeForRollback({ token: old.token, intent: { release: "rmx1", restoreTraffic: { a: 100 } } });
  await c.endRollback({ token: old.token, epoch: frozen.epoch });
  await c.block({ token: old.token, reason: "canary FAILED" });
  clock.advance(1);
  await c.clear({ holder: R1, reason: "owner approved", stopped: ["canary-c1"] });
  const fresh = await make().acquire({ holder: R1, kind: "release" });
  const lease = (await c.readLock()).record;
  for (const k of ["child", "openRun", "rollback", "rolledBack", "retiredChildren", "reason", "blockedAt", "note"]) assert.equal(lease[k], undefined, k);
  assert.equal(lease.epoch, 0);
  assert.equal(lease.state, "held");
  assert.notEqual(fresh.token, old.token);
});

test("two contenders for a free record: exactly one owner, the other sees contention naming it", async () => {
  // Both read the free record before either writes.
  /** @type {Array<() => void>} */
  let waiting = [];
  let armed = false;
  const barrier = f => async (method, resource, body) => {
    if (method === "GET" && resource === LOCK && armed) {
      const res = await f(method, resource, body);
      await new Promise(resolve => { waiting.push(() => resolve(undefined)); if (waiting.length === 2) { armed = false; waiting.forEach(r => r()); waiting = []; } });
      return res;
    }
    return f(method, resource, body);
  };
  const { c, make } = setup(barrier);
  const first = await c.acquire({ holder: C1, kind: "canary" });
  await c.release({ token: first.token });
  armed = true;
  const [a, b] = await Promise.allSettled([make().acquire({ holder: R1, kind: "release" }), make().acquire({ holder: canaryHolder("canary-e2"), kind: "canary" })]);
  const won = [a, b].filter(x => x.status === "fulfilled");
  const lost = [a, b].filter(x => x.status === "rejected");
  assert.equal(won.length, 1, "exactly one acquisition applies");
  const winner = (await c.readLock()).record;
  assert.equal(winner.token, /** @type {PromiseFulfilledResult<any>} */ (won[0]).value.token);
  const reason = /** @type {PromiseRejectedResult} */ (lost[0]).reason;
  assert.ok(reason instanceof LockHeldError && reason.record.holder === winner.holder, String(reason));
});

test("a stale release cannot free a newer acquisition, even under the same holder name", async () => {
  const fs = setup();
  const { c, make, clock } = fs;
  const old = await c.acquire({ holder: C1, kind: "canary" });
  // The old owner reads its lease; before its free-record write lands, the lease is cleared and retaken by the same name.
  let interleaved = false;
  const racing = make(async (method, resource, body) => {
    if (!interleaved && method === "PATCH" && resource.startsWith(LOCK) && body?.fields?.state?.stringValue === FREE) {
      interleaved = true;
      clock.advance(TTL_MS.canary + 1);
      await make(fs.firestore).clear({ holder: C1, reason: "stale", stopped: ["canary-e1"] });
      await make(fs.firestore).acquire({ holder: C1, kind: "canary" });
    }
    return fs.firestore(method, resource, body);
  });
  await assert.rejects(racing.release({ token: old.token }), e => e instanceof LockHeldError && e.record.holder === C1);
  const lease = (await c.readLock()).record;
  assert.notEqual(lease.token, old.token);
  assert.equal(lease.state, "held", "the newer lease is untouched");
  // And afterwards the old token is simply not the owner.
  await assert.rejects(c.release({ token: old.token }), NotOwnerError);
});

test("a stale clear cannot free a newer acquisition: its write is conditioned, and --acquisition pins it", async () => {
  const s = setup();
  const { c, make, clock } = s;
  const old = await c.acquire({ holder: R1, kind: "release" });
  await c.block({ token: old.token, reason: "x" });
  const oldDigest = acquisitionDigest(old.token);
  // A clear reads the blocked lease; meanwhile another operator clears it and the same holder name is retaken.
  let interleaved = false;
  const racing = make(async (method, resource, body) => {
    if (!interleaved && method === "PATCH" && resource.startsWith(LOCK) && body?.fields?.state?.stringValue === FREE) {
      interleaved = true;
      await make(s.firestore).clear({ holder: R1, reason: "first operator" });
      const fresh = await make(s.firestore).acquire({ holder: R1, kind: "release" });
      await make(s.firestore).block({ token: fresh.token, reason: "y" });
    }
    return s.firestore(method, resource, body);
  });
  const error = await racing.clear({ holder: R1, reason: "second operator" }).then(() => null, e => e);
  assert.match(error?.message ?? "", /Clearing the release\/canary lock failed: 400 FAILED_PRECONDITION \(audit /);
  const audit = (await c.readClear(error.message.match(/\(audit ([^)]+)\)/)[1])).record;
  assert.match(audit.outcome, /^failed: 400/);
  const newer = (await c.readLock()).record;
  assert.equal(newer.state, "blocked", "the newer lease is untouched");
  assert.notEqual(acquisitionDigest(newer.token), oldDigest);
  // Pinned to the old acquisition, a clear of the same holder name refuses the newer lease outright.
  clock.advance(1);
  await assert.rejects(c.clear({ holder: R1, reason: "meant the old one", acquisition: oldDigest }), /is acquisition [0-9a-f]{32}, not [0-9a-f]{32}; not cleared/);
  assert.equal((await c.readLock()).record.state, "blocked");
  await c.clear({ holder: R1, reason: "the newer one", acquisition: acquisitionDigest(newer.token) });
  assert.equal(await c.readLock(), null);
});

test("recovery of the 6a legacy shape: a held canary lease whose release was denied is cleared to a free record", async () => {
  const { c, make, clock, docs } = setup();
  // Exactly the stored shape: held, canary, epoch 0, no open run, no child (its release DELETE was refused).
  const token = "f".repeat(32);
  const legacy = { holder: canaryHolder("canary-qkb5v"), kind: "canary", token, state: "held", epoch: 0, acquiredAt: 1_000_000, expiresAt: 1_000_000 + TTL_MS.canary };
  docs.set(LOCK, { fields: encodeFields(legacy), updateTime: "v-legacy" });
  await assert.rejects(make().acquire({ holder: R1, kind: "release" }), LockHeldError);
  await assert.rejects(c.clear({ holder: legacy.holder, reason: "6a", acquisition: acquisitionDigest(token) }), /live until/);
  clock.advance(TTL_MS.canary + 1);
  await assert.rejects(make().acquire({ holder: R1, kind: "release" }), /stale/);
  await assert.rejects(c.clear({ holder: legacy.holder, reason: "6a", acquisition: acquisitionDigest(token) }), /canary-qkb5v may still be running/);
  const cleared = await c.clear({ holder: legacy.holder, reason: "6a: restored-verified, release denied by deny policy", acquisition: acquisitionDigest(token), stopped: ["canary-qkb5v"] });
  assert.equal((await c.readClear(cleared.audit)).record.outcome, "cleared");
  const free = (await c.readLockDocument()).record;
  assert.deepEqual([free.state, free.previous.holder, free.previous.how, free.previous.audit, free.previous.acquisition], [FREE, legacy.holder, "cleared", cleared.audit, acquisitionDigest(token)]);
  await make().acquire({ holder: R1, kind: "release" });
});

test("unrecognized lock records fail closed: never free, never contention, never overwritten", async () => {
  for (const shape of [{ state: "weird", holder: C1, kind: "canary", token: "t" }, { state: FREE, token: "t" }, { state: "held", holder: C1, kind: "canary" }, { state: "held", holder: R1, kind: "canary", token: "t" }, {}]) {
    const { c, make, docs, calls } = setup();
    docs.set(LOCK, { fields: encodeFields(shape), updateTime: "v1" });
    const writes = () => calls.filter(([m]) => m !== "GET").length;
    await assert.rejects(c.readLock(), /Unrecognized release\/canary lock record/, JSON.stringify(shape));
    await assert.rejects(make().acquire({ holder: R1, kind: "release" }), e => !(e instanceof LockHeldError) && /Unrecognized/.test(/** @type {Error} */ (e).message));
    await assert.rejects(c.clear({ holder: C1, reason: "x" }), /Unrecognized/);
    assert.equal(writes(), 0, JSON.stringify(shape));
  }
});

test("a failed free-record write on release leaves the lease held, and is an error, not contention", async () => {
  const { c, inject } = setup();
  const { token } = await c.acquire({ holder: C1, kind: "canary" });
  inject(failFreeWrite({ status: 403, json: { error: { status: "PERMISSION_DENIED" } } }));
  await assert.rejects(c.release({ token }), e => !(e instanceof LockHeldError) && /Releasing the release\/canary lock failed: 403 PERMISSION_DENIED/.test(/** @type {Error} */ (e).message));
  inject(null);
  assert.equal(await c.holds(token), true);
  await c.release({ token });
  assert.equal(await c.readLock(), null);
});

test("lock clear takes --acquisition; nothing else does", async () => {
  const { parseArgs } = await import("../src/config.js");
  const parsed = parseArgs(["lock", "clear", "--holder", C1, "--acquisition", "a".repeat(32), "--reason", "r"]);
  assert.equal(parsed.acquisition, "a".repeat(32));
  assert.throws(() => parseArgs(["lock", "status", "--acquisition", "a".repeat(32)]), /--acquisition applies only to lock clear/);
  assert.throws(() => parseArgs(["l0187", "--acquisition", "a".repeat(32)]), /--acquisition applies only to lock clear/);
});

// #640 review, P2 1: contradictory or incomplete records fail closed before any write. Never free, never contention.
const LEASE = { holder: R1, kind: "release", token: "t".repeat(32), state: "held", epoch: 0, acquiredAt: 1_000_000, expiresAt: 1_000_000 + TTL_MS.release };
const FREED = { state: FREE, freedAt: 1_000_000, previous: { holder: C1, kind: "canary", acquisition: "a".repeat(32), epoch: 0, how: "released" } };
const malformed = {
  "free with an unrestored run": { ...FREED, openRun: "canary-unrestored" },
  "free with a running child": { ...FREED, child: { reservation: "r", state: "running", execution: "canary-child", epoch: 0 } },
  "free with a rollback freeze": { ...FREED, rollback: { epoch: 2 } },
  "free with a token": { ...FREED, token: "t" },
  "free without previous": { state: FREE, freedAt: 1_000_000 },
  "free without freedAt": { state: FREE, previous: FREED.previous },
  "free with a bad acquisition": { ...FREED, previous: { ...FREED.previous, acquisition: "not-a-digest" } },
  "free cleared without its audit": { ...FREED, previous: { ...FREED.previous, how: "cleared" } },
  "lease without expiresAt": (({ expiresAt: _e, ...r }) => r)(LEASE),
  "lease with a text expiresAt": { ...LEASE, expiresAt: "later" },
  "lease without epoch": (({ epoch: _e, ...r }) => r)(LEASE),
  "lease without acquiredAt": (({ acquiredAt: _a, ...r }) => r)(LEASE),
  "blocked without a reason": { ...LEASE, state: "blocked" },
  "held with a block reason": { ...LEASE, reason: "x" },
  "lease with an unknown field": { ...LEASE, takeover: true },
  "canary lease with a child": { ...LEASE, holder: C1, kind: "canary", child: { reservation: "r", state: "running", execution: "e", epoch: 0 } },
  "lease with an unknown child state": { ...LEASE, child: { reservation: "r", state: "adopting", epoch: 0 } },
  "freeze at another epoch": { ...LEASE, epoch: 1, rollback: { epoch: 2 } },
  "lease with a blank open run": { ...LEASE, openRun: "" },
};
for (const [name, stored] of Object.entries(malformed)) {
  /** @type {Record<string, any>} */
  const shape = stored;
  test(`fails closed before any write: ${name}`, async () => {
    const { c, make, docs, calls, clock } = setup();
    docs.set(LOCK, { fields: encodeFields(shape), updateTime: "v1" });
    clock.advance(TTL_MS.release * 2);
    const writes = () => calls.filter(([m]) => m !== "GET").length;
    const closed = e => !(e instanceof LockHeldError) && /Unrecognized release\/canary lock record/.test(/** @type {Error} */ (e).message);
    await assert.rejects(c.readLock(), closed);
    await assert.rejects(make().acquire({ holder: releaseHolder("l0187", "rmx9"), kind: "release" }), closed);
    await assert.rejects(c.clear({ holder: shape.holder ?? R1, reason: "offline", stopped: ["canary-unrestored", "canary-child", "e"] }), closed);
    await assert.rejects(c.release({ token: shape.token ?? "t".repeat(32) }), closed);
    assert.throws(() => lockStatusText({ record: decode(shape), updateTime: "v1" }), /Unrecognized/);
    assert.equal(writes(), 0);
    assert.deepEqual(docs.get(LOCK).fields, encodeFields(shape), "the record is untouched");
  });
}
const decode = shape => JSON.parse(JSON.stringify(shape));

test("valid records still pass: the 6a legacy lease, a blocked lease, a frozen release with a child, and both free forms", () => {
  const ok = [
    { holder: canaryHolder("canary-qkb5v"), kind: "canary", token: "f".repeat(32), state: "held", epoch: 0, acquiredAt: 1, expiresAt: 2 },
    { ...LEASE, state: "blocked", reason: "canary FAILED", blockedAt: 3 },
    { ...LEASE, epoch: 1, child: { reservation: "r", state: "revoked", epoch: 0, revokedAt: 2 }, rollback: { epoch: 1, frozenAt: 2, release: "rmx1" } },
    FREED,
    { ...FREED, previous: { ...FREED.previous, how: "cleared", audit: "123-abcd" } },
  ];
  for (const record of ok) assert.doesNotThrow(() => lockStatusText({ record, updateTime: "v" }), JSON.stringify(record));
});

// #640 review, P2 2: status comes from one snapshot. An acquisition between two reads must never print "free".
test("lock status reads the lock once and reports what that one read saw", async () => {
  const source = readFileSync(new URL("../src/cli.js", import.meta.url), "utf8");
  const start = source.indexOf("    if (options.action === \"status\") {");
  const end = source.indexOf("\n      return;", start);
  assert.ok(start > 0 && end > start);
  const held = { record: { ...LEASE }, updateTime: "v2" };
  let reads = 0;
  const lines = [];
  // First read free, every later read held: the race the review reproduced.
  const coordination = {
    readLock: async () => (reads++ === 0 ? null : held),
    readLockDocument: async () => (reads++ === 0 ? null : held),
  };
  const context = vm.createContext({ console: { log: x => lines.push(x) }, coordination, options: { action: "status" }, lockStatusText, Date, JSON });
  await vm.runInContext(`(async () => {${source.slice(start, end).replace("    if (options.action === \"status\") {", "")}\n})()`, context);
  assert.equal(reads, 1, "one read");
  assert.equal(lines.length, 1);
  assert.equal(lines[0], "The release/canary lock is free.", "what the one read saw");
  // And when that one read sees the lease, it reports the lease (never the token).
  reads = 1;
  lines.length = 0;
  await vm.runInContext(`(async () => {${source.slice(start, end).replace("    if (options.action === \"status\") {", "")}\n})()`, context);
  const shown = JSON.parse(lines[0]);
  assert.deepEqual([shown.holder, shown.acquisition, shown.token], [R1, acquisitionDigest(LEASE.token), undefined]);
});
