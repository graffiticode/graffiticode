/* eslint-disable camelcase -- Google ID-token wire fields */
// M1/W6 §4 over HTTP: the two read-only save-head execution reads
// (validate-execution and unsettled), for the gateway as before and for the
// auth service, which names a service-job grant's principal instead of
// sending a user token. Auth reaches those two routes and no other.
import request from "supertest";
import { createHash } from "node:crypto";
import { generateKeyPair, exportJWK } from "jose";
import {
  createPolicy,
  createPolicyApp,
  createCallerIdentity,
  createLocalSigner,
  createMemoryConnectionStore,
  createMemoryInvocationStore,
  createMemoryPublicationStore,
  createMemoryCommandStore,
  createMemoryCommandBackend,
  createMemorySaveHeadStore,
  createAudit,
  createPseudonymizer,
  createProtectedSwitch,
  attemptKey,
  parseCallers,
} from "./index.js";

const OWNER = "0xowneruid";
const OTHER = "0xotheruid";
const AUD = "urn:graffiticode:policy";
const SA = {
  gateway: "api-run@graffiticode.iam.gserviceaccount.com",
  auth: "auth-run@graffiticode.iam.gserviceaccount.com",
  console: "console-run@graffiticode-app.iam.gserviceaccount.com",
  l0176: "l0176-run@graffiticode.iam.gserviceaccount.com",
  broker: "broker-run@graffiticode.iam.gserviceaccount.com",
};
const verifyIdToken = async (token, audience) => {
  const [kind, email, aud] = token.split("|");
  if (kind !== "idt" || aud !== audience) throw new Error("bad token");
  return { iss: "https://accounts.google.com", email, email_verified: true, aud };
};
const forwarded = email =>
  `Bearer ${Buffer.from("{}").toString("base64url")}.${Buffer.from(JSON.stringify({ email })).toString("base64url")}.`;
const verifyUser = async token => {
  if (!token.startsWith("user:")) throw new Error("bad user token");
  return { uid: token.slice(5) };
};
const as = (req, email, { user = `user:${OWNER}` }: { user?: string | null } = {}) => {
  let r = req.set("X-Caller-Identity", `idt|${email}|${AUD}`).set("X-Serverless-Authorization", forwarded(email));
  if (user) r = r.set("Authorization", `Bearer ${user}`);
  return r;
};
const T0 = Date.parse("2026-12-10T12:00:00Z");
const digest = s => createHash("sha256").update(s).digest("hex");
const IDENTITY = digest("item-1|task-1|conn-1");
const REQUEST = "{\"id\":\"task-1\",\"data\":{},\"connectionId\":\"conn-1\"}";
const CALLERS = {
  [SA.gateway]: { role: "gateway" },
  [SA.auth]: { role: "auth" },
  [SA.console]: { role: "console" },
  [SA.l0176]: { role: "compiler", lang: "0176" },
  [SA.broker]: { role: "broker" },
};

let app;
let policy;
let commandStore;
let records;
beforeEach(async () => {
  const pair = await generateKeyPair("ES256", { extractable: true });
  const signer = await createLocalSigner({ privateJwk: await exportJWK(pair.privateKey), kid: "k1" });
  records = [];
  const invocationStore = createMemoryInvocationStore({ now: () => T0 });
  commandStore = createMemoryCommandStore({ invocationStore });
  const backend = createMemoryCommandBackend({ commandStore });
  const audit = createAudit({ sink: r => records.push(r), pseudonymize: createPseudonymizer({ secret: "test-secret-0123456789" }) });
  policy = createPolicy({
    protectedSwitch: createProtectedSwitch({ readFlag: async () => ({ enabled: true }) }),
    signer,
    jwks: { keys: [] },
    connections: createMemoryConnectionStore([
      { connectionId: "conn-1", ownerUid: OWNER, backend: "learnosity", status: "active" },
      { connectionId: "conn-2", ownerUid: OWNER, backend: "learnosity", status: "active" },
    ]),
    invocations: invocationStore,
    commands: commandStore,
    publications: createMemoryPublicationStore(),
    audit,
    now: () => T0,
    saveHeads: createMemorySaveHeadStore({ invocationStore, commandStore, backend }),
    saveHeadsEnabled: true,
  });
  app = createPolicyApp({ policy, manager: {}, identifyCaller: createCallerIdentity({ verifyIdToken, audience: AUD, callers: CALLERS }), verifyUser, publicJwks: { keys: [] }, audit });
});

const submit = () => policy.submitSave({
  caller: { role: "gateway" }, user: { uid: OWNER }, identity: IDENTITY, connectionId: "conn-1", taskId: "task-1", inputDigest: digest("input"), lang: "0176", request: REQUEST, worker: "jobs-1",
});
const authorization = { connectionId: "conn-1", taskId: "task-1", inputDigest: digest("input") };
const PRINCIPAL = { installation: "graffiticode", uid: OWNER };
const read = (route, email, body, opts = {}) => as(request(app).post(`/v1/save-heads/${IDENTITY}/${route}`), email, opts).send(body);
const byAuth = (route, body) => read(route, SA.auth, body, { user: null });

describe("the unsettled read over http", () => {
  it("answers auth, for the principal it names, and the gateway, for its user, alike", async () => {
    const { commandId } = await submit();
    const ref = { protocol: "command", commandId };
    const answer = { state: "unsettled", reason: "command-pending", protocol: "command", commandId, attempt: 1, admittedAt: T0 };
    const viaAuth = await byAuth("unsettled", { ...authorization, ref, principal: PRINCIPAL });
    expect(viaAuth.status).toBe(200);
    expect(viaAuth.body.data).toEqual(answer);
    expect(viaAuth.headers["cache-control"]).toBe("no-store");
    const viaGateway = await read("unsettled", SA.gateway, { ...authorization, ref });
    expect(viaGateway.status).toBe(200);
    expect(viaGateway.body.data).toEqual(answer);
  });

  it("answers settled from a finished command's records", async () => {
    const { commandId } = await submit();
    commandStore.commands.set(commandId, { ...commandStore.commands.get(commandId), status: "failed" });
    const res = await byAuth("unsettled", { ...authorization, ref: { protocol: "command", commandId }, principal: PRINCIPAL });
    expect(res.body.data).toMatchObject({ state: "settled", reason: "command-settled" });
  });

  it("answers a legacy invocation unsettled", async () => {
    const inv = await policy.allocateInvocation({ caller: { role: "gateway" }, user: { uid: OWNER }, ...authorization, idempotencyKey: attemptKey(IDENTITY, 1) });
    const res = await byAuth("unsettled", { ...authorization, ref: { protocol: "legacy", invocationId: inv.invocationId }, principal: PRINCIPAL });
    expect(res.status).toBe(200);
    expect(res.body.data).toEqual({ state: "unsettled", reason: "legacy-no-settlement-record", protocol: "legacy", invocationId: inv.invocationId, attempt: 1, admittedAt: T0 });
  });

  it("refuses 404 anything but the principal's save's execution, the same whether it exists or not", async () => {
    const { commandId } = await submit();
    const ref = { protocol: "command", commandId };
    const cases = [
      { ...authorization, ref, principal: { ...PRINCIPAL, uid: OTHER } },
      { ...authorization, connectionId: "conn-2", ref, principal: PRINCIPAL },
      { ...authorization, taskId: "task-2", ref, principal: PRINCIPAL },
      { ...authorization, inputDigest: digest("other"), ref, principal: PRINCIPAL },
      { ...authorization, ref: { protocol: "command", commandId: `c:${"0".repeat(64)}` }, principal: PRINCIPAL },
    ];
    const bodies = [];
    for (const body of cases) {
      const res = await byAuth("unsettled", body);
      expect(res.status).toBe(404);
      expect(res.body.error).toMatchObject({ reason: "execution-mismatch" });
      expect(res.body.data).toBeNull();
      bodies.push(res.body);
    }
    // Identical but for each response's own requestRef.
    expect(new Set(bodies.map(({ error: { requestRef, ...error } }) => JSON.stringify(error))).size).toBe(1);
    const otherIdentity = await as(request(app).post(`/v1/save-heads/${digest("other")}/unsettled`), SA.auth, { user: null }).send({ ...authorization, ref, principal: PRINCIPAL });
    expect(otherIdentity.status).toBe(404);
  });

  it("refuses auth without a well-formed principal in a registered installation, or with a user token", async () => {
    const { commandId } = await submit();
    const ref = { protocol: "command", commandId };
    for (const principal of [undefined, null, "0xowneruid", { installation: "graffiticode" }, { uid: OWNER }, { installation: "graffiticode", uid: "bad uid" }, { installation: "Not An Id", uid: OWNER }]) {
      const res = await byAuth("unsettled", { ...authorization, ref, principal });
      expect([res.status, res.body.error?.reason]).toEqual([403, "bad-request"]);
    }
    const unknown = await byAuth("unsettled", { ...authorization, ref, principal: { installation: "acme", uid: OWNER } });
    expect([unknown.status, unknown.body.error?.reason]).toEqual([403, "installation-unknown"]);
    const withToken = await read("unsettled", SA.auth, { ...authorization, ref, principal: PRINCIPAL });
    expect([withToken.status, withToken.body.error?.reason]).toEqual([403, "bad-request"]);
  });

  it("refuses a gateway request naming a principal: the gateway's user is its token's", async () => {
    const { commandId } = await submit();
    for (const route of ["unsettled", "validate-execution"]) {
      const res = await read(route, SA.gateway, { ...authorization, ref: { protocol: "command", commandId }, principal: PRINCIPAL });
      expect([res.status, res.body.error?.reason]).toEqual([403, "bad-request"]);
    }
  });
});

describe("validate-execution over http", () => {
  it("is unchanged for the gateway: valid, or 403 execution-mismatch", async () => {
    const { commandId } = await submit();
    const ok = await read("validate-execution", SA.gateway, { ...authorization, ref: { protocol: "command", commandId } });
    expect(ok.status).toBe(200);
    expect(ok.body.data).toEqual({ valid: true, protocol: "command", commandId, attempt: 1, admittedAt: T0 });
    const other = await read("validate-execution", SA.gateway, { ...authorization, ref: { protocol: "command", commandId } }, { user: `user:${OTHER}` });
    expect([other.status, other.body.error?.reason]).toEqual([403, "execution-mismatch"]);
    const noUser = await read("validate-execution", SA.gateway, { ...authorization, ref: { protocol: "command", commandId } }, { user: null });
    expect(noUser.status).toBe(401);
  });

  it("answers auth for the principal it names", async () => {
    const { commandId } = await submit();
    const ok = await byAuth("validate-execution", { ...authorization, ref: { protocol: "command", commandId }, principal: PRINCIPAL });
    expect(ok.status).toBe(200);
    expect(ok.body.data).toEqual({ valid: true, protocol: "command", commandId, attempt: 1, admittedAt: T0 });
    const other = await byAuth("validate-execution", { ...authorization, ref: { protocol: "command", commandId }, principal: { ...PRINCIPAL, uid: OTHER } });
    expect([other.status, other.body.error?.reason]).toEqual([403, "execution-mismatch"]);
  });

  it("is refused to every other caller", async () => {
    const { commandId } = await submit();
    for (const email of [SA.console, SA.l0176, SA.broker]) {
      for (const route of ["unsettled", "validate-execution"]) {
        const res = await read(route, email, { ...authorization, ref: { protocol: "command", commandId } });
        expect(res.status).toBe(403);
      }
    }
  });
});

// Every route the app serves, from its router: auth gets a 403 from each but
// the two reads and the public ones (the health check, jwks, installations,
// protected-execution), and Policy and the manager are never asked.
describe("auth's reach", () => {
  const PUBLIC = new Set(["GET /", "GET /v1/jwks", "GET /v1/installations", "GET /v1/protected-execution"]);
  const READS = new Set(["POST /v1/save-heads/:identity/validate-execution", "POST /v1/save-heads/:identity/unsettled"]);
  const routesOf = (stack, prefix = "") => stack.flatMap(layer => {
    if (layer.route) return Object.keys(layer.route.methods).filter(m => m !== "_all").map(m => `${m.toUpperCase()} ${prefix}${layer.route.path}`);
    if (layer.handle?.stack) return routesOf(layer.handle.stack, `${prefix}${layer.regexp?.toString().includes("v1") ? "/v1" : ""}`);
    return [];
  });

  it("is the two save-head reads and nothing else", async () => {
    const calls = [];
    const recorder = new Proxy({}, { get: (_t, name) => async (...args) => { calls.push([String(name), args]); return { ok: true }; } });
    const stubbed = createPolicyApp({ policy: recorder, manager: recorder, identifyCaller: createCallerIdentity({ verifyIdToken, audience: AUD, callers: CALLERS }), verifyUser, publicJwks: { keys: [] }, audit: async () => {} });
    const routes = routesOf(stubbed._router.stack);
    expect(routes.length).toBeGreaterThan(40);
    for (const route of READS) expect(routes).toContain(route);
    const gated = routes.filter(r => !PUBLIC.has(r) && !READS.has(r));
    for (const route of gated) {
      const [method, path] = route.split(" ");
      const url = path.replace(":identity", IDENTITY).replace(/:[A-Za-z]+/g, "x");
      for (const user of [null, `user:${OWNER}`]) {
        const res = await as(request(stubbed)[method.toLowerCase()](url), SA.auth, { user }).send({ principal: PRINCIPAL });
        expect([route, res.status]).toEqual([route, 403]);
      }
    }
    expect(calls).toEqual([]);
    for (const route of READS) {
      const res = await as(request(stubbed).post(route.split(" ")[1].replace(":identity", IDENTITY)), SA.auth, { user: null }).send({ ...authorization, ref: { protocol: "command", commandId: "c:x" }, principal: PRINCIPAL });
      expect(res.status).toBe(200);
    }
    expect(calls.map(([name, [args]]) => [name, args.user, args.installation, args.caller.role])).toEqual([
      ["validateSaveExecution", { uid: OWNER }, "graffiticode", "auth"],
      ["saveExecutionState", { uid: OWNER }, "graffiticode", "auth"],
    ]);
  });
});

describe("POLICY_CALLERS", () => {
  it("takes role auth only where Policy asks for it; the broker's parse still refuses it", () => {
    const json = JSON.stringify({ [SA.auth]: { role: "auth" } });
    expect(parseCallers(json, { auth: true })).toEqual({ [SA.auth]: { role: "auth" } });
    expect(() => parseCallers(json)).toThrow("unknown role");
  });
});
