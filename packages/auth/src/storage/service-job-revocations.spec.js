// The operator's installation-wide revocation act, against the Firestore
// emulator (auth's suite runs only under emulators:exec; cleanUpFirebase
// refuses anywhere else).
import { randomUUID } from "node:crypto";
import { getFirestore } from "../firebase.js";
import { cleanUpFirebase } from "../testing/firebase.js";
import { SERVICE_JOB_GRANTS, SERVICE_JOB_REVOCATIONS, createFirestoreInstallationRevocations } from "./service-job-grants.js";
import {
  REVOCATION_AUDIT_SCHEMA, REVOCATION_EVENT, SERVICE_JOB_REVOCATION_AUDIT, createOperatorRevocations,
} from "./service-job-revocations.js";

const OPERATOR = Object.freeze({ email: "owner@example.com", verifiedVia: "tokeninfo", azp: "client-1" });
const T0 = Date.parse("2026-12-11T12:00:00Z");
const HOUR = 3_600_000;

const record = (installation, createdAt, revokedAt = null) =>
  getFirestore().collection(SERVICE_JOB_GRANTS).doc(randomUUID().replace(/-/g, "")).set({
    installation, uid: "0xalice", jobId: "job", stepId: "step", createdAt, revokedAt, writeGrant: "never-read",
  });

describe("operator revocations (service-job-revocations)", () => {
  let acts;
  let reader;
  const act = (overrides = {}) => ({
    actId: randomUUID(), installation: "graffiticode", cutoff: T0, expectPrevious: null, reason: "key compromise drill", operator: OPERATOR, at: T0 + 1000, ...overrides,
  });
  const auditDocs = async () => (await getFirestore().collection(SERVICE_JOB_REVOCATION_AUDIT).get()).docs.map(d => d.data());

  beforeEach(() => {
    acts = createOperatorRevocations({ db: getFirestore() });
    reader = createFirestoreInstallationRevocations();
  });
  afterEach(cleanUpFirebase);

  it("previews the watermark and counts only, and writes nothing", async () => {
    await record("graffiticode", T0 - 2 * HOUR);
    await record("graffiticode", T0 - HOUR, T0 - HOUR / 2);
    await record("graffiticode", T0 + HOUR);
    await record("artcompiler", T0 - HOUR);
    const p = await acts.preview({ installation: "graffiticode", cutoff: T0 });
    expect(p).toEqual({
      installation: "graffiticode",
      previousCutoff: null,
      newCutoff: T0,
      advances: true,
      counts: { records: 3, alreadyRevoked: 1, coveredByCurrent: 0, newlyCovered: 1, after: 1 },
    });
    expect(JSON.stringify(p)).not.toMatch(/never-read|0xalice|job/);
    expect((await getFirestore().collection(SERVICE_JOB_REVOCATIONS).get()).size).toBe(0);
    expect(await auditDocs()).toEqual([]);
  });

  it("advances the watermark and records exactly the audit event, in one act", async () => {
    const a = act();
    const out = await acts.revoke(a);
    expect(out.replayed).toBe(false);
    expect(await reader.get("graffiticode")).toBe(T0);
    const mark = (await getFirestore().collection(SERVICE_JOB_REVOCATIONS).doc("graffiticode").get()).data();
    expect(mark).toEqual({ revokedBefore: T0, updatedAt: a.at, lastAct: a.actId });
    expect(await auditDocs()).toEqual([{
      schema: REVOCATION_AUDIT_SCHEMA,
      actId: a.actId,
      event: REVOCATION_EVENT,
      installation: "graffiticode",
      previousCutoff: null,
      newCutoff: T0,
      reason: "key compromise drill",
      operator: OPERATOR,
      at: a.at,
    }]);
  });

  it("moves only forward: an equal or earlier cutoff is refused and writes nothing", async () => {
    await acts.revoke(act());
    for (const cutoff of [T0, T0 - 1]) {
      await expect(acts.revoke(act({ cutoff, expectPrevious: T0 }))).rejects.toMatchObject({ reason: "not-advancing" });
    }
    const later = act({ cutoff: T0 + HOUR, expectPrevious: T0, at: T0 + 2 * HOUR });
    await acts.revoke(later);
    expect(await reader.get("graffiticode")).toBe(T0 + HOUR);
    expect((await auditDocs()).map(d => [d.previousCutoff, d.newCutoff])).toEqual(expect.arrayContaining([[null, T0], [T0, T0 + HOUR]]));
    expect(await auditDocs()).toHaveLength(2);
  });

  it("refuses when the watermark isn't the one previewed, and writes nothing", async () => {
    await acts.revoke(act());
    await expect(acts.revoke(act({ cutoff: T0 + HOUR, expectPrevious: null, at: T0 + 2 * HOUR }))).rejects.toMatchObject({ reason: "previous-changed" });
    await expect(acts.revoke(act({ cutoff: T0 + HOUR, expectPrevious: T0 - 1, at: T0 + 2 * HOUR }))).rejects.toMatchObject({ reason: "previous-changed" });
    expect(await reader.get("graffiticode")).toBe(T0);
    expect(await auditDocs()).toHaveLength(1);
  });

  // The emulator resolves the contention with transaction retries and backoff,
  // which takes a few seconds: more than jest's 5 s default allows for safely.
  it("two concurrent acts from the same preview: exactly one lands", async () => {
    const results = await Promise.allSettled([
      acts.revoke(act({ cutoff: T0 })),
      acts.revoke(act({ cutoff: T0 - HOUR })),
    ]);
    expect(results.filter(r => r.status === "fulfilled")).toHaveLength(1);
    expect(results.filter(r => r.status === "rejected").map(r => r.reason.reason)).toEqual(["previous-changed"]);
    const audits = await auditDocs();
    expect(audits).toHaveLength(1);
    expect(await reader.get("graffiticode")).toBe(audits[0].newCutoff);
  }, 20_000);

  it("a retry of a committed act replays; the same id for another act is refused", async () => {
    const a = act();
    await acts.revoke(a);
    const again = await acts.revoke(a);
    expect(again.replayed).toBe(true);
    expect(await auditDocs()).toHaveLength(1);
    await expect(acts.revoke({ ...a, cutoff: T0 - 5 })).rejects.toMatchObject({ reason: "act-conflict" });
    expect(await reader.get("graffiticode")).toBe(T0);
  });

  it("a retry with any other chosen field is act-conflict, and writes nothing", async () => {
    const a = act();
    await acts.revoke(a);
    const mark = async () => (await getFirestore().collection(SERVICE_JOB_REVOCATIONS).doc("graffiticode").get()).data();
    const before = { mark: await mark(), audits: await auditDocs() };
    for (const changed of [
      { reason: "a different reason" },
      { expectPrevious: T0 - HOUR },
      { operator: { ...OPERATOR, email: "other@example.com" } },
    ]) {
      await expect(acts.revoke({ ...a, ...changed, at: a.at + 5000 })).rejects.toMatchObject({ reason: "act-conflict" });
    }
    expect(await mark()).toEqual(before.mark);
    expect(await auditDocs()).toEqual(before.audits);
    expect(before.audits[0].reason).toBe("key compromise drill");
    // The same act at a later attempt time is still a replay.
    expect((await acts.revoke({ ...a, at: a.at + 5000 })).replayed).toBe(true);
  });

  it("refuses a cutoff after the act, a service account, an unverified operator, or no reason", async () => {
    await expect(acts.revoke(act({ cutoff: T0 + 2000, at: T0 + 1000 }))).rejects.toMatchObject({ reason: "cutoff-in-future" });
    await expect(acts.revoke(act({ operator: { ...OPERATOR, email: "auth-run@graffiticode.iam.gserviceaccount.com" } }))).rejects.toMatchObject({ reason: "operator-invalid" });
    await expect(acts.revoke(act({ operator: { ...OPERATOR, verifiedVia: "flag" } }))).rejects.toMatchObject({ reason: "operator-invalid" });
    await expect(acts.revoke(act({ reason: " " }))).rejects.toMatchObject({ reason: "reason-invalid" });
    await expect(acts.revoke(act({ installation: "Not An Id" }))).rejects.toMatchObject({ reason: "installation-invalid" });
    expect(await reader.get("graffiticode")).toBeNull();
    expect(await auditDocs()).toEqual([]);
  });

  it("is per installation", async () => {
    await acts.revoke(act({ installation: "artcompiler" }));
    expect(await reader.get("artcompiler")).toBe(T0);
    expect(await reader.get("graffiticode")).toBeNull();
  });
});
