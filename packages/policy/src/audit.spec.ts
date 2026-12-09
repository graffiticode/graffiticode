import { createAudit, createPseudonymizer, validateAuditRecord, requestContextMiddleware } from "./index.js";
import { REASON_CATEGORIES } from "@graffiticode/common/failures";

const UID = "0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed";
const capture = () => {
  const records = [];
  const audit = createAudit({ sink: r => records.push(r), pseudonymize: createPseudonymizer({ secret: "test-secret-0123456789" }) });
  return { records, audit };
};

describe("audit values (spec AUDIT-01)", () => {
  it("keeps registry names, bounded ids and listed values", () => {
    const valid = {
      event: "authorize-execution",
      outcome: "allowed",
      lang: "0176",
      fn: "save-to-itembank",
      op: "learnosity.write-items",
      step: "items",
      purpose: "dispatch",
      steps: ["questions"],
      failedStep: "items",
      connectionId: "conn-1",
      invocationId: "inv-9baeae72-b120",
      stage: "s0",
      opid: "inv-9baeae72-b120/s0/n1.0",
      provenance: "user",
      callerRole: "broker",
      reason: "authorization-denied:token-expired",
      category: "authentication",
      registryVersion: 6,
    };
    expect(validateAuditRecord(valid)).toEqual(valid);
  });

  // Registry v10 (C5d refusal plan decision 3): the refusal's step and its
  // purpose, and reconciliation's `refused` verdict (decision 5).
  it("keeps a refusal's record step and reconciliation's refused verdict", () => {
    const step = { event: "execute-step", outcome: "allowed", lang: "0013", fn: "snap", op: "gcs.put-thumbnail", step: "refusal", purpose: "record" };
    expect(validateAuditRecord(step)).toEqual(step);
    expect(validateAuditRecord({ op: "learnosity.write-items", step: "refusal" }).step).toBe("invalid");
    expect(validateAuditRecord({ event: "reconcile", outcome: "allowed", reason: "refused" })).toEqual({ event: "reconcile", outcome: "allowed", reason: "refused" });
  });

  // A refused request can put anything in a field a record copies.
  it.each([
    ["op", { op: "alice@example.com" }],
    ["op", { op: "learnosity.write-items; DROP" }],
    ["fn", { lang: "0176", fn: "<script>secret</script>" }],
    ["fn", { lang: "0176", fn: "author " }],
    ["step", { op: "learnosity.write-items", step: "What is 2+2?" }],
    ["step", { op: "learnosity.sign-items-preview", step: "questions" }],
    ["purpose", { purpose: "exfiltrate" }],
    ["connectionId", { connectionId: UID }],
    ["connectionId", { connectionId: "alice@example.com" }],
    ["invocationId", { invocationId: "inv-" + "x".repeat(200) }],
    ["opid", { opid: `${UID}/s0/n1` }],
    ["stage", { stage: UID }],
    ["reason", { reason: "free text with an email alice@example.com" }],
    ["reason", { reason: "authorization-denied:alice@example.com" }],
    ["callerRole", { callerRole: "admin" }],
    ["outcome", { outcome: "ok!" }],
    ["event", { event: "Event With Spaces" }],
  ])("records an invalid %s as \"invalid\", never as given", (field, record) => {
    const out = validateAuditRecord(record);
    expect(out[field]).toBe("invalid");
    expect(JSON.stringify(out)).not.toMatch(/@|0x5aAeb|What is|script|DROP|exfiltrate/);
  });

  it("validates each of several steps, and drops fields it doesn't know", () => {
    expect(validateAuditRecord({ op: "learnosity.write-items", steps: ["questions", "mallory@example.com"], token: "eyJhbGciOi", payload: { x: 1 } }))
      .toEqual({ op: "learnosity.write-items", steps: ["questions", "invalid"] });
  });

  it("pseudonymizes uid and owner, and never writes them raw", () => {
    const { records, audit } = capture();
    audit({ event: "mint", outcome: "allowed", uid: UID, ownerUid: UID });
    expect(records[0].user).toMatch(/^[0-9a-f]{24}$/);
    expect(JSON.stringify(records)).not.toContain(UID);
  });

  it("stamps the request's server-generated id on every record written within it", async () => {
    const { records, audit } = capture();
    await new Promise<void>(resolve => requestContextMiddleware({}, {}, () => { audit({ event: "snapshot", outcome: "denied", reason: "no-user" }); audit({ event: "snapshot", outcome: "denied", reason: "no-user" }); resolve(); }));
    await new Promise<void>(resolve => requestContextMiddleware({}, {}, () => { audit({ event: "snapshot", outcome: "denied", reason: "no-user" }); resolve(); }));
    expect(records[0].requestId).toMatch(/^[0-9a-f-]{36}$/);
    expect(records[1].requestId).toBe(records[0].requestId);
    expect(records[2].requestId).not.toBe(records[0].requestId);
    // Outside any request, no id.
    audit({ event: "snapshot", outcome: "denied", reason: "no-user" });
    expect(records[3]).not.toHaveProperty("requestId");
  });
});

// D-3 audit: a scoped request's record names the installation, the caller the
// gateway attested and the gateway's request id. Only a service account's
// address, the fixed marker, an installation id and a request id are ever
// written: any other value is "invalid".
describe("the D-3 audit fields", () => {
  const SA = "jobs-run@graffiticode-app.iam.gserviceaccount.com";
  const ID = "5f0c2b1e-8a4d-4c55-9a7e-1d2c3b4a5f60";

  it("keeps a service account, the marker, an installation and a request id", () => {
    const record = { event: "command", outcome: "denied", reason: "service-scopes-disabled", callerRole: "gateway", installation: "graffiticode", gatewayAttestedCaller: SA, gatewayRequestId: ID };
    expect(validateAuditRecord(record)).toEqual(record);
    expect(validateAuditRecord({ gatewayAttestedCaller: "unrecognized" })).toEqual({ gatewayAttestedCaller: "unrecognized" });
  });

  it.each([
    ["a person's address", { gatewayAttestedCaller: "alice@example.com" }],
    ["a default compute account", { gatewayAttestedCaller: "123456789-compute@developer.gserviceaccount.com" }],
    ["a line break", { gatewayAttestedCaller: `${SA}\nforged: 1` }],
    ["a non-string", { gatewayAttestedCaller: { email: SA } }],
    ["a request id with spaces", { gatewayRequestId: "not a request id" }],
    ["an 8-letter request id", { gatewayRequestId: "abcdefgh" }],
    ["a 36-letter request id", { gatewayRequestId: "a".repeat(36) }],
    ["a 64-hex request id", { gatewayRequestId: "0123456789abcdef".repeat(4) }],
    ["a UUID without hyphens", { gatewayRequestId: "5f0c2b1e8a4d4c559a7e1d2c3b4a5f60" }],
    ["an installation with capitals", { installation: "Graffiticode" }],
  ])("records %s as \"invalid\", never as given", (_name, record) => {
    const out = validateAuditRecord(record);
    expect(Object.values(out)).toEqual(["invalid"]);
    expect(JSON.stringify(out)).not.toMatch(/alice|compute|forged|not a request|Graffiticode/);
  });

  it("keeps a UUID gateway request id as given", () => {
    for (const id of [ID, ID.toUpperCase(), "00000000-0000-4000-8000-000000000000"]) {
      expect(validateAuditRecord({ gatewayRequestId: id })).toEqual({ gatewayRequestId: id });
    }
  });

  it("writes the fields through the audit, beside Policy's own request id", async () => {
    const { records, audit } = capture();
    await new Promise<void>(resolve => requestContextMiddleware({}, {}, () => {
      audit({ event: "command", outcome: "denied", reason: "service-scopes-disabled", callerRole: "gateway", installation: "graffiticode", gatewayAttestedCaller: SA, gatewayRequestId: ID, uid: UID });
      resolve();
    }));
    expect(records[0]).toMatchObject({ gatewayAttestedCaller: SA, gatewayRequestId: ID, installation: "graffiticode", category: expect.any(String) });
    // Policy's id is its own; the gateway's is recorded beside it, never as it.
    expect(records[0].requestId).toMatch(/^[0-9a-f-]{36}$/);
    expect(records[0].requestId).not.toBe(ID);
    expect(JSON.stringify(records)).not.toContain(UID);
  });
});

// Every failure record carries its category (spec AUDIT-01), the same one its
// response reports (FAIL-01), whichever service wrote it.
describe("audit categories (spec AUDIT-01)", () => {
  it("gives every denial its reason's category, for every classified reason, wrapped or not", () => {
    const { records, audit } = capture();
    for (const [reason, category] of Object.entries(REASON_CATEGORIES)) {
      audit({ event: "mint", outcome: "denied", reason });
      expect(records.at(-1)).toMatchObject({ reason, category });
    }
    audit({ event: "execute", outcome: "denied", reason: "authorization-denied:token-expired" });
    expect(records.at(-1)).toMatchObject({ category: "authentication" });
  });

  it.each(["failed", "partial", "uncertain"])("gives a %s outcome its reason's category", outcome => {
    const { records, audit } = capture();
    audit({ event: "execute", outcome, reason: "provider-response-lost" });
    expect(records[0]).toMatchObject({ outcome, category: "unavailable" });
  });

  it("keeps a category the record gives, and adds none to successes or replays", () => {
    const { records, audit } = capture();
    audit({ event: "admission", outcome: "denied", reason: "not-granted", category: "permission" });
    audit({ event: "mint", outcome: "allowed", reason: "system-preview" });
    audit({ event: "execute", outcome: "replayed", reason: "uncertain" });
    expect(records[0].category).toBe("permission");
    expect(records.slice(1).map(r => r.category)).toEqual([undefined, undefined]);
  });

  // Enforced: a failure always has a category. One that can't be determined is
  // recorded as "invalid", never left out, and the record is still written.
  it.each([
    ["no reason", { outcome: "denied" }],
    ["an annotation, not a refusal", { outcome: "uncertain", reason: "outcome-not-recorded" }],
    ["an unclassified reason", { outcome: "failed", reason: "unclassified-reason" }],
    ["a category that isn't one of the five", { outcome: "partial", reason: "provider-rejected", category: "oops" }],
  ])("records a failure with %s as category invalid, and still writes it", (_, over) => {
    const { records, audit } = capture();
    audit({ event: "execute", ...over });
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({ event: "execute", outcome: over.outcome, category: "invalid" });
  });
});
