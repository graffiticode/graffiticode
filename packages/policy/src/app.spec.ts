/* eslint-disable camelcase -- Google ID-token and Learnosity wire fields */
import request from "supertest";
import { generateKeyPair, exportJWK } from "jose";
import {
  createPolicy,
  createPolicyApp,
  createConnectionManager,
  createCallerIdentity,
  createLocalSigner,
  createMemoryConnectionStore,
  createMemoryInvocationStore,
  createMemoryPublicationStore,
  createMemoryGrantStore,
  createAudit,
  createPseudonymizer,
  createProtectedSwitch,
  verifyUserWithRetry,
  authUnreachable,
  PolicyUnavailable,
  PolicyDenied,
  PolicyMaintenance
} from "./index.js";

const OWNER = "0xowneruid";
const AUD = "urn:graffiticode:policy";
const SA = {
  l0176: "l0176-run@graffiticode.iam.gserviceaccount.com",
  l0000: "l0000-run@graffiticode.iam.gserviceaccount.com",
  console: "console-run@graffiticode-app.iam.gserviceaccount.com",
  gateway: "api-run@graffiticode.iam.gserviceaccount.com",
  broker: "broker-run@graffiticode.iam.gserviceaccount.com",
  stranger: "stranger@example.iam.gserviceaccount.com"
};

// Stand-ins for Google's ID-token verification and the auth service.
// "idt|<email>|<audience>" verifies for that audience; anything else fails.
const verifyIdToken = async (token, audience) => {
  const [kind, email, aud] = token.split("|");
  if (kind !== "idt" || aud !== audience) throw new Error("bad token");
  return { iss: "https://accounts.google.com", email, email_verified: true, aud };
};
const idt = (email, aud = AUD) => `idt|${email}|${aud}`;
// What Cloud Run forwards: the invoker token with its signature stripped.
const forwarded = email =>
  `Bearer ${Buffer.from("{}").toString("base64url")}.${Buffer.from(JSON.stringify({ email })).toString("base64url")}.`;
const verifyUser = async token => {
  if (!token.startsWith("user:")) throw new Error("bad user token");
  return { uid: token.slice(5) };
};

let app;
let records;
let brokerSecrets;
let SNAPSHOT;
let grants;
let protectedEnabled;
let reconciled;
let policyRef;

beforeEach(async () => {
  protectedEnabled = true;
  const pair = await generateKeyPair("ES256", { extractable: true });
  const signer = await createLocalSigner({ privateJwk: await exportJWK(pair.privateKey), kid: "k1" });
  const publicJwks = { keys: [{ ...(await exportJWK(pair.publicKey)), kid: "k1", alg: "ES256", use: "sig" }] };
  records = [];
  const audit = createAudit({ sink: r => records.push(r), pseudonymize: createPseudonymizer({ secret: "test-secret-0123456789" }) });
  grants = createMemoryGrantStore();
  const connections = createMemoryConnectionStore([
    { connectionId: "conn-1", ownerUid: OWNER, backend: "learnosity", status: "active" },
    { connectionId: "conn-sys", ownerUid: "0xgraffiticode", backend: "learnosity", status: "active" }
  ]);
  const policy = createPolicy({
    protectedSwitch: createProtectedSwitch({ cacheMs: 0, readFlag: async () => ({ enabled: protectedEnabled }) }),
    signer,
    jwks: publicJwks,
    connections,
    invocations: createMemoryInvocationStore(),
    publications: createMemoryPublicationStore(),
    grants,
    systemConnections: { learnosity: "conn-sys" },
    // The default burst, but a refill so slow (1 a minute) that none lands
    // while a test drains the bucket over HTTP, however slow the machine.
    systemSigning: { perMinute: 1, burst: 60 },
    audit,
    brokerReconcile: async args => { reconciled.push(args); return { invocationId: args.invocationId, operations: [] }; }
  });
  reconciled = [];
  policyRef = policy;
  const identifyCaller = createCallerIdentity({
    verifyIdToken,
    audience: AUD,
    callers: {
      [SA.l0176]: { role: "compiler", lang: "0176" },
      [SA.l0000]: { role: "compiler", lang: "0000" },
      [SA.console]: { role: "console" },
      [SA.gateway]: { role: "gateway" },
      [SA.broker]: { role: "broker" }
    }
  });
  brokerSecrets = new Map();
  const manager = createConnectionManager({
    connections,
    grants,
    audit,
    brokerAdmin: {
      createSecret: async (id, cred) => { brokerSecrets.set(id, cred); },
      rotateSecret: async (id, cred) => { brokerSecrets.set(id, cred); },
      deleteSecret: async id => { brokerSecrets.delete(id); }
    }
  });
  app = createPolicyApp({ policy, manager, identifyCaller, verifyUser, publicJwks, audit });
  SNAPSHOT = await snapshotBody("conn-1");
});

const as = (req, email, { identity = idt(email), invoker = email, user = `user:${OWNER}` } = {}) => {
  let r = req.set("X-Caller-Identity", identity).set("X-Serverless-Authorization", forwarded(invoker));
  if (user) r = r.set("Authorization", `Bearer ${user}`);
  return r;
};

const invocation = (connectionId, extra = {}) =>
  as(request(app).post("/v1/invocations"), SA.gateway).send({ connectionId, taskId: "task-1", inputDigest: "b".repeat(64), ...extra });
const snapshotBody = async connectionId => ({
  lang: "0176",
  connectionId,
  fns: ["init", "save-to-itembank"],
  invocationToken: (await invocation(connectionId)).body.data?.invocationToken,
  stage: "s0"
});

describe("invocations over http", () => {
  it("are allocated for the gateway only, and reused by idempotency key", async () => {
    const first = await invocation("conn-1", { idempotencyKey: "job-1" });
    expect(first.status).toBe(200);
    const retry = await invocation("conn-1", { idempotencyKey: "job-1" });
    expect(retry.body.data).toMatchObject({ invocationId: first.body.data.invocationId, reused: true });
    const denied = await as(request(app).post("/v1/invocations"), SA.console).send({ connectionId: "conn-1", taskId: "t", inputDigest: "b".repeat(64) });
    expect(denied.status).toBe(403);
    const compiler = await as(request(app).post("/v1/invocations"), SA.l0176).send({ connectionId: "conn-1", taskId: "t", inputDigest: "b".repeat(64) });
    expect(compiler.status).toBe(403);
  });
});

// Chain admission over HTTP (W4 PR 2): the marker, the plan lookup and
// admissions are the gateway's, and a snapshot carries its admission token.
describe("chain admission over http", () => {
  it("marks an invocation for admission, and keeps its plan lookup and admissions to the gateway", async () => {
    const marked = await invocation("conn-1", { idempotencyKey: "job-w4", admission: true });
    expect(marked.body.data).toMatchObject({ contract: 2, planDigest: null });
    const { invocationToken } = marked.body.data;
    const lookup = await as(request(app).post("/v1/invocations/plan"), SA.gateway).send({ invocationToken });
    expect(lookup.status).toBe(200);
    expect(lookup.headers["cache-control"]).toBe("no-store");
    expect(lookup.body.data).toEqual({ contract: 2, plan: null });
    for (const route of ["/v1/invocations/plan", "/v1/admissions"]) {
      const compiler = await as(request(app).post(route), SA.l0176).send({ invocationToken });
      expect(compiler.status).toBe(403);
    }
    // This Policy has no approvals store: admission is refused, not guessed.
    const admitted = await as(request(app).post("/v1/admissions"), SA.gateway).send({ invocationToken, taskIds: ["task-1"], stages: [] });
    expect(admitted.body.error).toMatchObject({ reason: "unavailable", category: "unavailable" });
  });

  it("refuses a marked invocation's snapshot without its plan, or with a forged admission token", async () => {
    const { invocationToken } = (await invocation("conn-1", { idempotencyKey: "job-w4b", admission: true })).body.data;
    const unbound = await as(request(app).post("/v1/snapshot"), SA.l0176).send({ ...SNAPSHOT, invocationToken });
    expect(unbound.body.error).toMatchObject({ reason: "plan-required", category: "conflict" });
    const forged = await as(request(app).post("/v1/snapshot"), SA.l0176).send({ ...SNAPSHOT, invocationToken, admissionToken: "x.y.z", manifest: {} });
    expect(forged.body.error).toMatchObject({ reason: "bad-token", category: "authentication" });
  });
});

describe("sharing over http", () => {
  it("lets the owner share, list and revoke, and the recipient see it", async () => {
    const shared = await as(request(app).post("/v1/connections/conn-1/grants"), SA.console).send({ recipientUid: "0xalice", recipientLabel: "alice@example.com", permissions: [{ lang: "0176", fn: "save-to-itembank" }] });
    expect(shared.status).toBe(200);
    const list = await as(request(app).get("/v1/connections/conn-1/grants"), SA.console);
    expect(list.body.data).toEqual([expect.objectContaining({ recipientLabel: "alice@example.com", pending: false })]);
    const mine = await as(request(app).get("/v1/shared"), SA.console, { user: "user:0xalice" });
    expect(mine.body.data).toEqual([expect.objectContaining({ connectionId: "conn-1", permissions: [{ lang: "0176", fn: "save-to-itembank" }] })]);
    const reshare = await as(request(app).post("/v1/connections/conn-1/grants"), SA.console, { user: "user:0xalice" }).send({ recipientUid: "0xbob", permissions: [{ lang: "0176", fn: "save-to-itembank" }] });
    expect(reshare.body.error.reason).toBe("not-owner");
    const revoked = await as(request(app).delete(`/v1/connections/conn-1/grants/${shared.body.data.grantId}`), SA.console);
    expect(revoked.status).toBe(200);
    expect((await as(request(app).get("/v1/shared"), SA.console, { user: "user:0xalice" })).body.data).toEqual([]);
  });

  it("refuses compilers on the sharing routes", async () => {
    const res = await as(request(app).post("/v1/connections/conn-1/grants"), SA.l0176).send({ recipientUid: "0xalice", permissions: [{ lang: "0176", fn: "save-to-itembank" }] });
    expect(res.status).toBe(403);
  });
});

describe("publications over http", () => {
  it("lets the gateway publish for the owner, and a compiler snapshot a view with no user", async () => {
    const created = await as(request(app).post("/v1/publications"), SA.gateway)
      .send({ connectionId: "conn-1", taskId: "task-1", lang: "0176", artifactInvocationId: "inv-run" });
    expect(created.status).toBe(200);
    const { publicationId } = created.body.data;

    const view = await as(request(app).post(`/v1/publications/${publicationId}/view`), SA.gateway, { user: null }).send();
    expect(view.status).toBe(200);
    const snap = await as(request(app).post("/v1/snapshot"), SA.l0176, { user: null }).send({
      lang: "0176", connectionId: "conn-1", fns: ["init", "save-to-itembank"], invocationToken: view.body.data.invocationToken, stage: "view"
    });
    expect(snap.status).toBe(200);
    expect(snap.body.data.allowed).toEqual(["init"]);

    expect((await as(request(app).delete(`/v1/publications/${publicationId}`), SA.gateway)).status).toBe(200);
    const after = await as(request(app).post(`/v1/publications/${publicationId}/view`), SA.gateway, { user: null }).send();
    expect(after.body.error.reason).toBe("publication-not-found");
  });

  it("refuses anyone but the gateway", async () => {
    const res = await as(request(app).post("/v1/publications"), SA.console)
      .send({ connectionId: "conn-1", taskId: "task-1", lang: "0176", artifactInvocationId: "inv-run" });
    expect(res.status).toBe(403);
  });
});

describe("system preview sessions over http", () => {
  it("give a compiler, with no user, a session that mints preview signing and nothing else", async () => {
    const res = await as(request(app).post("/v1/preview-session"), SA.l0176, { user: null }).send({ lang: "0176" });
    expect(res.status).toBe(200);
    expect(res.body.data.allowed).toEqual(["init"]);
    const mint = body => as(request(app).post("/v1/mint"), SA.l0176, { user: null })
      .send({ sessionToken: res.body.data.sessionToken, occurrenceId: "prog.0", argsDigest: "a".repeat(64), ...body });
    expect((await mint({ fn: "init", op: "learnosity.sign-questions-preview" })).status).toBe(200);
    const write = await mint({ fn: "save-to-itembank", op: "learnosity.write-items" });
    expect(write.status).toBe(403);
    expect(write.body.error.reason).toBe("fn-not-in-session");
  });

  it("refuse the console, the gateway, and another language's compiler", async () => {
    expect((await as(request(app).post("/v1/preview-session"), SA.console).send({ lang: "0176" })).status).toBe(403);
    expect((await as(request(app).post("/v1/preview-session"), SA.gateway).send({ lang: "0176" })).status).toBe(403);
    const other = await as(request(app).post("/v1/preview-session"), SA.l0000, { user: null }).send({ lang: "0176" });
    expect(other.status).toBe(403);
    expect(other.body.error.reason).toBe("caller-language-mismatch");
  });

  it("refuse a missing caller identity", async () => {
    expect((await request(app).post("/v1/preview-session").send({ lang: "0176" })).status).toBe(401);
  });

  it("answer 429 with Retry-After, never cached, once this instance's signing bucket is empty (burst 60)", async () => {
    const res = await as(request(app).post("/v1/preview-session"), SA.l0176, { user: null }).send({ lang: "0176" });
    const mint = n => as(request(app).post("/v1/mint"), SA.l0176, { user: null })
      .send({ sessionToken: res.body.data.sessionToken, fn: "init", op: "learnosity.sign-questions-preview", occurrenceId: `prog.${n}`, argsDigest: "a".repeat(64) });
    for (let n = 0; n < 60; n++) expect((await mint(n)).status).toBe(200);
    const busy = await mint(60);
    expect(busy.status).toBe(429);
    expect(busy.headers["retry-after"]).toBe("60");
    expect(busy.headers["cache-control"]).toBe("no-store");
    expect(busy.body.error).toMatchObject({ code: 429, reason: "rate-limited", category: "unavailable", retryAfter: 60 });
    // A connection's mint is never limited.
    const session = await as(request(app).post("/v1/snapshot"), SA.l0176).send(SNAPSHOT);
    const own = await as(request(app).post("/v1/mint"), SA.l0176)
      .send({ sessionToken: session.body.data.sessionToken, fn: "init", op: "learnosity.sign-questions-preview", occurrenceId: "n1.0", argsDigest: "a".repeat(64) });
    expect(own.status).toBe(200);
  });
});

describe("caller identity", () => {
  it("admits a known compiler whose verified identity matches the invoker", async () => {
    const res = await as(request(app).post("/v1/snapshot"), SA.l0176).send(SNAPSHOT);
    expect(res.status).toBe(200);
    expect(res.body.data.allowed).toEqual(["init", "save-to-itembank"]);
  });

  it("refuses a missing caller identity", async () => {
    const res = await request(app).post("/v1/snapshot").set("Authorization", `Bearer user:${OWNER}`).send(SNAPSHOT);
    expect(res.status).toBe(401);
  });

  it("refuses a caller token for another audience", async () => {
    const res = await as(request(app).post("/v1/snapshot"), SA.l0176, { identity: idt(SA.l0176, "urn:graffiticode:broker") }).send(SNAPSHOT);
    expect(res.status).toBe(401);
  });

  it("refuses an unsigned, crafted caller identity", async () => {
    const crafted = forwarded(SA.l0176).replace("Bearer ", "");
    const res = await as(request(app).post("/v1/snapshot"), SA.l0176, { identity: crafted }).send(SNAPSHOT);
    expect(res.status).toBe(401);
  });

  it("refuses a caller identity that differs from the invoker", async () => {
    const res = await as(request(app).post("/v1/snapshot"), SA.l0176, { invoker: SA.l0000 }).send(SNAPSHOT);
    expect(res.status).toBe(403);
  });

  it("refuses an unknown service account", async () => {
    const res = await as(request(app).post("/v1/snapshot"), SA.stranger).send(SNAPSHOT);
    expect(res.status).toBe(403);
  });
});

describe("route authorization by caller", () => {
  it("refuses the console on compiler routes", async () => {
    expect((await as(request(app).post("/v1/snapshot"), SA.console).send(SNAPSHOT)).status).toBe(403);
    expect((await as(request(app).post("/v1/mint"), SA.console).send({})).status).toBe(403);
  });

  it("refuses a compiler on the gateway's routes", async () => {
    const res = await as(request(app).post("/v1/invocations"), SA.l0176).send({ connectionId: "conn-1" });
    expect(res.status).toBe(403);
    expect(records.some(r => r.reason === "route-not-allowed-for-caller")).toBe(true);
  });

  it("has no intent route", async () => {
    const res = await as(request(app).post("/v1/intents"), SA.console).send({ mode: "save", connectionId: "conn-1" });
    expect(res.status).toBe(404);
  });

  it("binds a compiler to its own language", async () => {
    const res = await as(request(app).post("/v1/snapshot"), SA.l0000).send(SNAPSHOT);
    expect(res.status).toBe(403);
    expect(res.body.error.reason).toBe("caller-language-mismatch");
  });
});

describe("end to end: invocation, snapshot, mint", () => {
  it("lets a compiler's session for the owner mint a write token, with no intent", async () => {
    const snap = await as(request(app).post("/v1/snapshot"), SA.l0176).send(SNAPSHOT);
    expect(snap.body.data.allowed).toEqual(["init", "save-to-itembank"]);
    const mint = await as(request(app).post("/v1/mint"), SA.l0176, { user: null }).send({
      sessionToken: snap.body.data.sessionToken,
      fn: "save-to-itembank",
      op: "learnosity.write-items",
      occurrenceId: "n1.0",
      argsDigest: "a".repeat(64)
    });
    expect(mint.status).toBe(200);
    expect(mint.body.data.operationId).toMatch(/^inv-[0-9a-f-]+\/s0\/n1\.0$/);
  });

  it("lets only Broker ask authorize-execution, and never caches the decision", async () => {
    const snap = await as(request(app).post("/v1/snapshot"), SA.l0176).send(SNAPSHOT);
    const mint = await as(request(app).post("/v1/mint"), SA.l0176, { user: null }).send({
      sessionToken: snap.body.data.sessionToken, fn: "init", op: "learnosity.sign-items-preview", occurrenceId: "n1.0", argsDigest: "a".repeat(64)
    });
    const body = { executionToken: mint.body.data.executionToken, op: "learnosity.sign-items-preview", argsDigest: "a".repeat(64), step: "sign", purpose: "sign", after: null };
    const asked = await as(request(app).post("/v1/authorize-execution"), SA.broker, { user: null }).send(body);
    expect(asked.status).toBe(200);
    expect(asked.body.data.decisionId).toEqual(expect.any(String));
    expect(asked.headers["cache-control"]).toBe("no-store");
    for (const other of [SA.l0176, SA.console, SA.gateway]) {
      const res = await as(request(app).post("/v1/authorize-execution"), other, { user: null }).send(body);
      expect(res.status).toBe(403);
    }
    // Broker reaches nothing else: not mint, not the connection routes.
    expect((await as(request(app).post("/v1/mint"), SA.broker, { user: null }).send({})).status).toBe(403);
    expect((await as(request(app).get("/v1/connections"), SA.broker).send()).status).toBe(403);
    const refused = await as(request(app).post("/v1/authorize-execution"), SA.broker, { user: null }).send({ ...body, argsDigest: "b".repeat(64) });
    expect(refused.status).toBe(403);
    expect(refused.body.error.reason).toBe("args-mismatch");
  });

  it("requires a verified user", async () => {
    const res = await as(request(app).post("/v1/snapshot"), SA.l0176, { user: "forged" }).send(SNAPSHOT);
    expect(res.status).toBe(401);
  });

  it("publishes the verification keys", async () => {
    const res = await request(app).get("/v1/jwks");
    expect(res.body.keys[0]).toMatchObject({ kid: "k1", alg: "ES256" });
    expect(res.body.keys[0].d).toBeUndefined();
  });
});

describe("connection management over http", () => {
  const CRED = { key: "consumer-key", secret: "super-secret-value" };

  it("lets the console create, list, use, disable and delete a user's connection", async () => {
    const created = await as(request(app).post("/v1/connections"), SA.console).send({ backend: "learnosity", label: "Mine", credential: CRED });
    expect(created.status).toBe(200);
    const { connectionId } = created.body.data;
    expect(JSON.stringify(created.body)).not.toContain(CRED.secret);
    expect(brokerSecrets.get(connectionId)).toMatchObject({ backend: "learnosity", ...CRED });

    const listed = await as(request(app).get("/v1/connections"), SA.console);
    expect(listed.body.data.map(c => c.connectionId)).toContain(connectionId);

    const body = await snapshotBody(connectionId);
    const snap = await as(request(app).post("/v1/snapshot"), SA.l0176).send(body);
    expect(snap.body.data.allowed).toEqual(["init", "save-to-itembank"]);

    expect((await as(request(app).post(`/v1/connections/${connectionId}/disable`), SA.console).send()).status).toBe(200);
    const after = await as(request(app).post("/v1/snapshot"), SA.l0176).send(body);
    expect(after.body.error.reason).toBe("connection-disabled");

    expect((await as(request(app).delete(`/v1/connections/${connectionId}`), SA.console)).status).toBe(200);
    expect(brokerSecrets.has(connectionId)).toBe(false);
  });

  it("refuses compilers on management routes", async () => {
    const res = await as(request(app).post("/v1/connections"), SA.l0176).send({ backend: "learnosity", credential: CRED });
    expect(res.status).toBe(403);
    expect(brokerSecrets.size).toBe(0);
  });

  it("refuses another user's connection", async () => {
    const res = await as(request(app).post("/v1/connections/conn-1/rotate"), SA.console, { user: "user:0xsomeoneelse" }).send({ credential: CRED });
    expect(res.status).toBe(403);
    expect(res.body.error.reason).toBe("not-owner");
  });
});

// Every error body carries its failure category (common/failures, spec
// FAIL-01); statuses and reasons are unchanged.
describe("failure categories over http", () => {
  it("classifies denials, maintenance and the generic paths, keeping each status and reason", async () => {
    const denied = await as(request(app).post("/v1/snapshot"), SA.l0000).send(SNAPSHOT);
    expect([denied.status, denied.body.error.reason, denied.body.error.category]).toEqual([403, "caller-language-mismatch", "permission"]);
    // Caller authentication (no identity) and route permission, on the generic path.
    const anonymous = await request(app).post("/v1/snapshot").send(SNAPSHOT);
    expect([anonymous.status, anonymous.body.error.category]).toEqual([401, "authentication"]);
    const wrongRoute = await as(request(app).post("/v1/invocations"), SA.l0176).send({ connectionId: "conn-1" });
    expect([wrongRoute.status, wrongRoute.body.error.category]).toEqual([403, "permission"]);
    // A user token that doesn't verify.
    const forged = await as(request(app).post("/v1/snapshot"), SA.l0176, { user: "forged" }).send(SNAPSHOT);
    expect([forged.status, forged.body.error.category]).toEqual([401, "authentication"]);
    protectedEnabled = false;
    const paused = await as(request(app).post("/v1/preview-session"), SA.l0176, { user: null }).send({ lang: "0176" });
    expect([paused.status, paused.body.error.reason, paused.body.error.category]).toEqual([503, "maintenance", "unavailable"]);
  });

  it("classifies a body the JSON parser rejects as malformed, keeping its status", async () => {
    const res = await as(request(app).post("/v1/snapshot"), SA.l0176).set("Content-Type", "application/json").send("{ not json");
    expect(res.status).toBe(500);
    expect(res.body.error.category).toBe("malformed");
  });
});

describe("request correlation over http (spec AUDIT-01)", () => {
  it("names each request's records with its own server-generated id", async () => {
    records.length = 0;
    await invocation("conn-1");
    const first = records.map(r => r.requestId);
    expect(first.length).toBeGreaterThan(0);
    expect(new Set(first).size).toBe(1);
    expect(first[0]).toMatch(/^[0-9a-f-]{36}$/);
    records.length = 0;
    await invocation("conn-1");
    expect(records[0].requestId).not.toBe(first[0]);
  });

  it("names a refusal before the caller is verified with the request id alone", async () => {
    records.length = 0;
    await request(app).post("/v1/snapshot").set("X-Request-Id", "client-chosen").send(SNAPSHOT);
    const [record] = records;
    expect(record).toMatchObject({ outcome: "denied", reason: "caller-rejected" });
    expect(record.requestId).toMatch(/^[0-9a-f-]{36}$/);
    expect(record).not.toHaveProperty("callerRole");
    expect(JSON.stringify(records)).not.toContain("client-chosen");
  });
});

describe("maintenance over http", () => {
  it("answers 503 maintenance for protected routes while switched off, and reports the state", async () => {
    expect((await request(app).get("/v1/protected-execution")).body).toEqual({ enabled: true, source: "flag" });
    protectedEnabled = false;
    const res = await as(request(app).post("/v1/preview-session"), SA.l0176, { user: null }).send({ lang: "0176" });
    expect(res.status).toBe(503);
    expect(res.body.error).toMatchObject({ code: 503, reason: "maintenance" });
    const snap = await as(request(app).post("/v1/snapshot"), SA.l0176).send(SNAPSHOT);
    expect(snap.status).toBe(503);
    expect((await request(app).get("/v1/protected-execution")).body).toEqual({ enabled: false, source: "flag" });
    // Invocations are still allocated; they authorize nothing by themselves.
    expect((await invocation("conn-1")).status).toBe(200);
  });
});

// Reconciliation (WRITE-02, W5): the console, for the signed-in user's own save.
describe("policy http: reconcile", () => {
  it("takes the console's request for the owner's save, by the key it used", async () => {
    const { invocationId } = await policyRef.allocateInvocation({ caller: { role: "gateway" }, user: { uid: OWNER }, connectionId: "conn-1", taskId: "t", inputDigest: "a".repeat(64), idempotencyKey: "save:t" });
    const res = await as(request(app).post("/v1/receipts/reconcile"), SA.console).send({ connectionId: "conn-1", idempotencyKey: "save:t" });
    expect(res.status).toBe(200);
    expect(reconciled).toEqual([expect.objectContaining({ connectionId: "conn-1", invocationId })]);
  });

  it("refuses any caller but the console", async () => {
    for (const sa of [SA.gateway, SA.l0176, SA.broker]) {
      const res = await as(request(app).post("/v1/receipts/reconcile"), sa).send({ connectionId: "conn-1", idempotencyKey: "save:t" });
      expect(res.status).toBe(403);
    }
    expect(reconciled).toEqual([]);
  });
});

// 2026-10-27: a snapshot's call to auth never arrived, and Policy answered
// 401 "invalid user token" for a valid token. Auth that can't be reached is
// asked once more, then 503 (retry); auth's own refusal is still 401.
describe("user token verification when auth can't be reached", () => {
  const caller = { role: "compiler", lang: "0176", email: SA.l0176 };
  const appWith = (verify, lines = []) => createPolicyApp({
    policy: { snapshot: async () => ({ allowed: true }) },
    manager: {},
    identifyCaller: async () => caller,
    verifyUser: verifyUserWithRetry(verify),
    publicJwks: { keys: [] },
    audit: async () => {},
    log: line => lines.push(line),
  });
  const snapshot = a => request(a).post("/v1/snapshot").set("Authorization", "Bearer user:x").send({ lang: "0176", connectionId: "conn-1", fns: ["init"], invocationToken: "t", stage: "s0" });
  const reset = () => Object.assign(new Error("socket hang up"), { code: "ECONNRESET" });
  const edge = () => Object.assign(new Error("Incorrect statusCode: 502"), { statusCode: 502 });
  const refused = () => Object.assign(new Error("invalid token"), { code: 401 });

  it("asks auth again once when it couldn't be reached, and succeeds", async () => {
    let calls = 0;
    const res = await snapshot(appWith(async () => { if (++calls === 1) throw reset(); return { uid: "x" }; }));
    expect(res.status).toBe(200);
    expect(calls).toBe(2);
  });

  it("answers 503, not 401, when auth still can't be reached, and logs why", async () => {
    for (const fail of [reset, edge]) {
      const lines = [];
      let calls = 0;
      const res = await snapshot(appWith(async () => { calls++; throw fail(); }, lines));
      expect(res.status).toBe(503);
      expect(calls).toBe(2);
      expect(JSON.parse(lines[0])).toMatchObject({ event: "user-token", outcome: "refused", reason: "auth-unreachable" });
    }
  });

  it("still answers 401 for a token auth refused, without asking again", async () => {
    const lines = [];
    let calls = 0;
    const res = await snapshot(appWith(async () => { calls++; throw refused(); }, lines));
    expect(res.status).toBe(401);
    expect(calls).toBe(1);
    expect(JSON.parse(lines[0]).reason).toBe("invalid");
    expect(lines[0]).not.toContain("user:x");
  });

  // 18:52Z the same day: a call that never answered waited out Cloud Run's 300 s.
  it("gives up on an attempt that doesn't answer in time, asks again, then answers 503", async () => {
    let calls = 0;
    const hang = () => new Promise(() => {});
    const a = createPolicyApp({
      policy: { snapshot: async () => ({ allowed: true }) },
      manager: {},
      identifyCaller: async () => caller,
      verifyUser: verifyUserWithRetry(async () => { calls++; return hang(); }, { timeoutMs: 20 }),
      publicJwks: { keys: [] },
      audit: async () => {},
      log: () => {},
    });
    const res = await snapshot(a);
    expect(res.status).toBe(503);
    expect(calls).toBe(2);
    let second = 0;
    const recovers = verifyUserWithRetry(async () => (++second === 1 ? hang() : { uid: "x" }), { timeoutMs: 20 });
    await expect(recovers("user:x")).resolves.toEqual({ uid: "x" });
  });

  it("classifies only transport failures as unreachable", () => {
    expect(authUnreachable(reset())).toBe(true);
    expect(authUnreachable(edge())).toBe(true);
    expect(authUnreachable(Object.assign(new Error("x"), { statusCode: 429 }))).toBe(true);
    expect(authUnreachable(refused())).toBe(false);
    expect(authUnreachable(new Error("no uid"))).toBe(false);
  });
});

// D-3: a scoped allocation has its own route; the gateway's
// X-Graffiticode-Caller and the claim reach Policy only there, and the
// worker's `serviceScopes` reaches lease, sweep and repair.
describe("service-scope routes over http", () => {
  let calls;
  let stubbed;
  beforeEach(() => {
    calls = [];
    const record = name => async args => { calls.push([name, args]); return { ok: true }; };
    const identifyCaller = createCallerIdentity({ verifyIdToken, audience: AUD, callers: { [SA.gateway]: { role: "gateway" } } });
    stubbed = createPolicyApp({
      policy: { allocateCommand: record("allocate"), allocateRepair: record("repair"), leaseCommand: record("lease"), dueCommands: record("due") },
      manager: {},
      identifyCaller,
      verifyUser,
      publicJwks: { keys: [] },
      audit: async () => {},
    });
  });
  const command = { taskId: "t", inputDigest: "b".repeat(64), idempotencyKey: "k", lang: "0176", request: "{}", worker: "api-1", connectionId: "conn-1" };
  const scope = { serviceId: "s", definitionVersion: "7".repeat(64), serviceJobId: "j", actions: ["learnosity.write-items"], limits: { maxOperations: 1 } };
  const runtime = "jobs@p.iam.gserviceaccount.com";

  it("allocates scoped work only on /commands/scoped, with the named caller", async () => {
    const scoped = await as(request(stubbed).post("/v1/commands/scoped"), SA.gateway).set("X-Graffiticode-Caller", runtime)
      .send({ ...command, serviceScope: scope, deadline: "2026-12-08T13:00:00Z", serviceScopes: 1 });
    expect(scoped.status).toBe(200);
    expect(calls[0][1]).toMatchObject({ scoped: true, serviceScope: scope, deadline: "2026-12-08T13:00:00Z", serviceScopes: 1, callerHeader: runtime, preview: false });
    await as(request(stubbed).post("/v1/commands"), SA.gateway).set("X-Graffiticode-Caller", runtime).send({ ...command, serviceScope: scope });
    // The unscoped route passes the claim on, so Policy refuses it rather
    // than dropping it.
    expect(calls[1][1]).toMatchObject({ scoped: false, serviceScope: scope });
    await as(request(stubbed).post("/v1/commands/scoped"), SA.gateway).set("X-Graffiticode-Preview-Context", "ctx").send({ ...command, serviceScope: scope });
    expect(calls[2][1]).toMatchObject({ preview: true, callerHeader: undefined });
  });

  it("passes a repair's claim and caller, and the worker's serviceScopes on lease and sweep", async () => {
    await as(request(stubbed).post("/v1/commands/c:x/repairs"), SA.gateway).set("X-Graffiticode-Caller", runtime)
      .send({ idempotencyKey: "r", worker: "w", deadline: "2026-12-08T13:00:00Z", serviceScopes: 1 });
    expect(calls[0]).toEqual(["repair", expect.objectContaining({ deadline: "2026-12-08T13:00:00Z", serviceScopes: 1, callerHeader: runtime, serviceScope: undefined })]);
    await as(request(stubbed).post("/v1/commands/c:x/lease"), SA.gateway, { user: null }).send({ worker: "w", generation: 1, serviceScopes: 1 });
    expect(calls[1][1]).toMatchObject({ serviceScopes: 1 });
    await as(request(stubbed).get("/v1/commands-due?serviceScopes=1"), SA.gateway, { user: null });
    expect(calls[2][1]).toMatchObject({ serviceScopes: 1 });
    await as(request(stubbed).post("/v1/commands/c:x/repairs"), SA.gateway).set("X-Graffiticode-Preview-Context", "ctx").send({ idempotencyKey: "r", worker: "w" });
    expect(calls[3]).toEqual(["repair", expect.objectContaining({ preview: true })]);
    expect(calls[0][1]).toMatchObject({ preview: false });
  });

  // D-3 audit: the gateway's request id reaches allocation and repair as
  // given; Policy decides what of it to record (policy.ts gatewayAttested).
  it("passes the gateway's request id to allocation and repair, and nothing when it's absent", async () => {
    const id = "5f0c2b1e-8a4d-4c55-9a7e-1d2c3b4a5f60";
    await as(request(stubbed).post("/v1/commands/scoped"), SA.gateway).set("X-Graffiticode-Caller", runtime).set("X-Graffiticode-Request-Id", id)
      .send({ ...command, serviceScope: scope, deadline: "2026-12-08T13:00:00Z", serviceScopes: 1 });
    await as(request(stubbed).post("/v1/commands/c:x/repairs"), SA.gateway).set("X-Graffiticode-Caller", runtime).set("X-Graffiticode-Request-Id", id)
      .send({ idempotencyKey: "r", worker: "w", deadline: "2026-12-08T13:00:00Z", serviceScopes: 1 });
    await as(request(stubbed).post("/v1/commands/scoped"), SA.gateway).send({ ...command, serviceScope: scope });
    expect(calls.map(([, args]) => args.gatewayRequestId)).toEqual([id, id, undefined]);
  });
});

// M1/W6 save heads: each route reaches its Policy call with the identity from
// the path, the user's token, the attested installation, and (for submit
// and retry) what /commands/scoped takes but the key.
describe("save-head routes over http", () => {
  let calls;
  let stubbed;
  beforeEach(() => {
    calls = [];
    const record = name => async args => { calls.push([name, args]); return { ok: true }; };
    const identifyCaller = createCallerIdentity({ verifyIdToken, audience: AUD, callers: { [SA.gateway]: { role: "gateway" }, [SA.l0176]: { role: "compiler" } } });
    stubbed = createPolicyApp({
      policy: { submitSave: record("submit"), claimSaveRetry: record("retry"), resolveSave: record("resolve"), validateSaveExecution: record("validate") },
      manager: {},
      identifyCaller,
      verifyUser,
      publicJwks: { keys: [] },
      audit: async () => {},
    });
  });
  const identity = "a".repeat(64);
  const body = { connectionId: "conn-1", taskId: "t", inputDigest: "b".repeat(64), lang: "0176", request: "{}", worker: "jobs-1", dispatch: "deferred", deadline: "2026-12-10T13:00:00Z", serviceScopes: 1 };

  it("routes resolve, submit, retry and validate to Policy with the path's identity", async () => {
    expect((await as(request(stubbed).get(`/v1/save-heads/${identity}`), SA.gateway)).status).toBe(200);
    expect((await as(request(stubbed).post(`/v1/save-heads/${identity}/attempts`), SA.gateway).set("X-Graffiticode-Caller", "jobs@p.iam.gserviceaccount.com").send({ ...body, idempotencyKey: "ignored" })).status).toBe(200);
    expect((await as(request(stubbed).post(`/v1/save-heads/${identity}/retries`), SA.gateway).send({ ...body, fromAttempt: 1 })).status).toBe(200);
    expect((await as(request(stubbed).post(`/v1/save-heads/${identity}/validate-execution`), SA.gateway).send({ connectionId: "conn-1", taskId: "t", inputDigest: "b".repeat(64), ref: { protocol: "command", commandId: "c:x" } })).status).toBe(200);
    expect(calls.map(([name]) => name)).toEqual(["resolve", "submit", "retry", "validate"]);
    for (const [, args] of calls) expect(args).toMatchObject({ identity, installation: "graffiticode", caller: { role: "gateway" } });
    expect(calls[1][1]).toMatchObject({ dispatch: "deferred", deadline: "2026-12-10T13:00:00Z", serviceScopes: 1, callerHeader: "jobs@p.iam.gserviceaccount.com" });
    expect(calls[1][1]).not.toHaveProperty("idempotencyKey");
    expect(calls[2][1]).toMatchObject({ fromAttempt: 1 });
    expect(calls[3][1]).toMatchObject({ ref: { protocol: "command", commandId: "c:x" } });
  });

  it("is refused to any caller but the gateway, and needs the user's token", async () => {
    expect((await as(request(stubbed).get(`/v1/save-heads/${identity}`), SA.l0176)).status).toBe(403);
    expect((await as(request(stubbed).post(`/v1/save-heads/${identity}/attempts`), SA.gateway, { user: null }).send(body)).status).toBe(401);
    expect(calls).toEqual([]);
  });
});

// C5 (§3, decision 4): the command routes carry the worker's `scopes`, and an
// anonymous allocation (the bridge's) needs no user token.
describe("v3 command routes over http", () => {
  let calls;
  let stubbed;
  beforeEach(() => {
    calls = [];
    const record = name => async args => { calls.push([name, args]); return { ok: true }; };
    const identifyCaller = createCallerIdentity({ verifyIdToken, audience: AUD, callers: { [SA.gateway]: { role: "gateway" } } });
    stubbed = createPolicyApp({
      policy: { allocateCommand: record("allocate"), leaseCommand: record("lease"), dueCommands: record("due"), admitCommand: record("admit") },
      manager: {},
      identifyCaller,
      verifyUser,
      publicJwks: { keys: [] },
      audit: async () => {},
    });
  });
  const command = { taskId: "t", inputDigest: "b".repeat(64), idempotencyKey: "k", lang: "0013", request: "{}", worker: "api-1" };

  it("allocates anonymously without a user token, and otherwise still requires one", async () => {
    expect((await as(request(stubbed).post("/v1/commands"), SA.gateway, { user: null }).send({ ...command, anonymous: true, scopes: 1 })).status).toBe(200);
    expect(calls[0][1]).toMatchObject({ user: null, anonymous: true, scopes: 1, connectionId: null });
    expect((await as(request(stubbed).post("/v1/commands"), SA.gateway, { user: null }).send({ ...command, scopes: 1 })).status).toBe(401);
    // A token that is present must verify, anonymous or not.
    expect((await as(request(stubbed).post("/v1/commands"), SA.gateway, { user: "not-a-user" }).send({ ...command, anonymous: true })).status).toBe(401);
    expect((await as(request(stubbed).post("/v1/commands"), SA.gateway).send({ ...command, connectionId: "conn-1" })).status).toBe(200);
    expect(calls[1][1]).toMatchObject({ user: { uid: OWNER }, anonymous: false, scopes: 0, connectionId: "conn-1" });
  });

  it("passes the worker's scopes on lease, sweep and admission", async () => {
    await as(request(stubbed).post("/v1/commands/c:x/lease"), SA.gateway, { user: null }).send({ worker: "w", generation: 1, scopes: 1 });
    await as(request(stubbed).get("/v1/commands-due?scopes=1"), SA.gateway, { user: null });
    await as(request(stubbed).post("/v1/commands/c:x/admit"), SA.gateway, { user: null }).send({ generation: 1, taskIds: [], stages: [], scopes: 1 });
    expect(calls.map(([name, args]) => [name, args.scopes])).toEqual([["lease", 1], ["due", 1], ["admit", 1]]);
  });

  it("answers a temporary refusal 503 and retryable, and a definite one 403 as before", async () => {
    const answering = error => createPolicyApp({
      policy: { admitCommand: async () => { throw error; } },
      manager: {},
      identifyCaller: createCallerIdentity({ verifyIdToken, audience: AUD, callers: { [SA.gateway]: { role: "gateway" } } }),
      verifyUser,
      publicJwks: { keys: [] },
      audit: async () => {},
    });
    const admit = server => as(request(server).post("/v1/commands/c:x/admit"), SA.gateway, { user: null }).send({ generation: 1 });
    const temporary = await admit(answering(new PolicyUnavailable("item-authority-unavailable")));
    expect(temporary.status).toBe(503);
    expect(temporary.headers["cache-control"]).toBe("no-store");
    expect(temporary.body.error).toMatchObject({ reason: "item-authority-unavailable", category: "unavailable", retryable: true });
    const definite = await admit(answering(new PolicyDenied("not-owner")));
    expect(definite.status).toBe(403);
    expect(definite.body.error).not.toHaveProperty("retryable");
  });

  // Error handling PR 2b: the public fields beside the unchanged ones.
  it("adds the public fields to each refusal, never cached, naming the request", async () => {
    const answering = error => createPolicyApp({
      policy: { admitCommand: async () => { throw error; } },
      manager: {},
      identifyCaller: createCallerIdentity({ verifyIdToken, audience: AUD, callers: { [SA.gateway]: { role: "gateway" } } }),
      verifyUser,
      publicJwks: { keys: [] },
      audit: async () => {},
    });
    const admit = async error => {
      const res = await as(request(answering(error)).post("/v1/commands/c:x/admit"), SA.gateway, { user: null }).send({ generation: 1 });
      expect(res.headers["cache-control"]).toBe("no-store");
      expect(res.body.error.version).toBe(1);
      expect(res.body.error.requestRef).toBe(res.headers["x-request-id"]);
      return res;
    };
    const denied = await admit(new PolicyDenied("not-granted", { detail: { stage: "s0" } }));
    expect(denied.status).toBe(403);
    expect(denied.body.error).toMatchObject({ code: 403, message: "policy denied", reason: "not-granted", category: "permission", detail: { stage: "s0" }, recovery: { action: "change-connection", operation: null } });
    expect(denied.body.error).not.toHaveProperty("retryable");
    // A detail field the reason's spec doesn't allow is not made public.
    expect(denied.body.error).not.toHaveProperty("details");
    const busy = await admit(new PolicyDenied("rate-limited", { retryAfter: 9 }));
    expect([busy.status, busy.headers["retry-after"]]).toEqual([429, "9"]);
    expect(busy.body.error).toMatchObject({ retryAfter: 9, details: { retryAfter: 9 }, recovery: { action: "retry-same-key" } });
    // Not added where it wasn't: the gateway reads `retryable: true` as
    // temporary (api policy-commands.js).
    expect(busy.body.error).not.toHaveProperty("retryable");
    const paused = await admit(new PolicyMaintenance());
    expect(paused.status).toBe(503);
    expect(paused.body.error).toMatchObject({ reason: "maintenance", recovery: { action: "retry-same-key" } });
    expect(paused.body.error).not.toHaveProperty("retryable");
    // Temporary: its existing retryable and its recovery agree.
    const temporary = await admit(new PolicyUnavailable("item-authority-unavailable"));
    expect(temporary.body.error).toMatchObject({ retryable: true, recovery: { action: "retry-same-key" } });
  });
});

// C5 slice 3c: a capture's reservation and staging, for compilers only; the
// rate limit answers 429 with when to retry.
describe("capture routes over http", () => {
  it("take a compiler's reservation and staging, and answer the rate limit 429", async () => {
    const calls = [];
    let limited = false;
    const server = createPolicyApp({
      policy: {
        commandReserve: async args => { calls.push(["reserve", args]); if (limited) throw new PolicyDenied("rate-limited", { retryAfter: 120 }); return { captureSequence: 1 }; },
        commandStage: async args => { calls.push(["stage", args]); return { sha256: "s" }; },
      },
      manager: {},
      identifyCaller: createCallerIdentity({ verifyIdToken, audience: AUD, callers: { [SA.l0176]: { role: "compiler", lang: "0176" }, [SA.gateway]: { role: "gateway" } } }),
      verifyUser,
      publicJwks: { keys: [] },
      audit: async () => {},
    });
    const post = (path, email, body) => as(request(server).post(path), email, { user: null }).send(body);
    expect((await post("/v1/command-reservations", SA.l0176, { sessionToken: "t", occurrenceId: "n0.0", intentId: "snap", item: "i" })).status).toBe(200);
    expect((await post("/v1/command-stagings", SA.l0176, { sessionToken: "t", occurrenceId: "n0.0", png: "AA==" })).status).toBe(200);
    expect(calls.map(([name, args]) => [name, args.occurrenceId])).toEqual([["reserve", "n0.0"], ["stage", "n0.0"]]);
    expect((await post("/v1/command-reservations", SA.gateway, { sessionToken: "t" })).status).toBe(403);
    limited = true;
    const busy = await post("/v1/command-reservations", SA.l0176, { sessionToken: "t", occurrenceId: "n0.0", intentId: "snap" });
    expect(busy.status).toBe(429);
    expect(busy.headers["retry-after"]).toBe("120");
  });
});
