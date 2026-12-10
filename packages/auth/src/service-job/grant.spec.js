import { createHmac } from "node:crypto";
import { signActAsGrant, verifyActAsGrant, verifyActAsGrantV2 } from "@graffiticode/common/act-as";
import { ServiceJobGrantError, signServiceJobGrant, verifyServiceJobGrant } from "./grant.js";

const KEY = "k".repeat(32);
const D = "a".repeat(64);
/** @returns {any} */
const grant = (over = {}) => ({
  purpose: "service-job-observe",
  installation: "graffiticode",
  uid: "alice",
  subject: "job-1:save",
  authz: D,
  record: "b".repeat(64),
  period: 1,
  seq: 0,
  issuedAt: 1_000,
  notAfter: 2_000,
  ...over,
});
const reason = fn => {
  try {
    fn();
  } catch (err) {
    expect(err).toBeInstanceOf(ServiceJobGrantError);
    return err.reason;
  }
  throw new Error("expected a refusal");
};

describe("svc-grant.v1", () => {
  it("round-trips every field under the auth-only key", () => {
    const token = signServiceJobGrant(KEY, grant());
    expect(token.startsWith("svc-grant.v1.")).toBe(true);
    expect(verifyServiceJobGrant(KEY, token, 1_500)).toEqual(grant());
  });

  it("needs a key of at least 32 characters, to sign or verify", () => {
    expect(() => signServiceJobGrant("short", grant())).toThrow(/SERVICE_JOB_GRANT_KEY/);
    expect(() => verifyServiceJobGrant(undefined, "x", 0)).toThrow(/SERVICE_JOB_GRANT_KEY/);
  });

  it("refuses another key, a changed payload, an expired grant and a malformed one", () => {
    const token = signServiceJobGrant(KEY, grant());
    expect(reason(() => verifyServiceJobGrant("j".repeat(32), token, 1_500))).toBe("bad-signature");
    const [payload, sig] = token.slice("svc-grant.v1.".length).split(".");
    const changed = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(payload, "base64url").toString()), u: "mallory" })).toString("base64url");
    expect(reason(() => verifyServiceJobGrant(KEY, `svc-grant.v1.${changed}.${sig}`, 1_500))).toBe("bad-signature");
    expect(reason(() => verifyServiceJobGrant(KEY, token, 2_000))).toBe("expired");
    expect(reason(() => verifyServiceJobGrant(KEY, "svc-grant.v1.abc", 1_500))).toBe("malformed");
    const p = Buffer.from(JSON.stringify({ p: "generation" })).toString("base64url");
    const forged = `svc-grant.v1.${p}.${createHmac("sha256", KEY).update(`svc-grant.v1.${p}`).digest("base64url")}`;
    expect(reason(() => verifyServiceJobGrant(KEY, forged, 1_500))).toBe("malformed");
  });

  it("signs only the service-job purposes", () => {
    for (const purpose of ["generation", "effect", "service_job", ""]) {
      expect(() => signServiceJobGrant(KEY, grant({ purpose }))).toThrow();
    }
    expect(() => signServiceJobGrant(KEY, grant({ purpose: "service-job" }))).not.toThrow();
  });

  it("is never another format: a shared-secret grant is wrong-format here, and this one malformed there", () => {
    const actAs = signActAsGrant(KEY, { purpose: "generation", uid: "alice", subject: "job-1:save", notAfter: 2_000 });
    expect(reason(() => verifyServiceJobGrant(KEY, actAs, 1_500))).toBe("wrong-format");
    const token = signServiceJobGrant(KEY, grant());
    expect(() => verifyActAsGrant(KEY, token, { purpose: "generation", uid: "alice", subject: "job-1:save" }, 1_500))
      .toThrow(expect.objectContaining({ reason: "malformed" }));
    expect(() => verifyActAsGrantV2(KEY, token, { purpose: "generation", uid: "alice", subject: "job-1:save", installation: "graffiticode" }, 1_500))
      .toThrow(expect.objectContaining({ reason: "malformed" }));
  });
});
