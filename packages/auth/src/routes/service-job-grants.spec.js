// M1/W6 service-job grants (docs/m1-w6-service-worker-design.md §4, §9 Auth):
// issuance, the exchange, renewal, reauthorization, revocation and the
// execution-reference binding, through the internal router with a memory
// issuance store, the real revocation checks over fake account and credential
// stores, a fake Policy reader and a fake clock.
import { createHmac } from "node:crypto";
import request from "supertest";
import { NotFoundError, UnauthenticatedError } from "@graffiticode/common/errors";
import { createHttpApp } from "@graffiticode/common/http";
import { createCallerIdentity } from "@graffiticode/common/caller";
import { signActAsGrant, signActAsGrantV2 } from "@graffiticode/common/act-as";
import { parseInstallationRegistry, registryCallers } from "@graffiticode/common/installations";
import { loadInstallationCredentials } from "@graffiticode/common/installation-auth";
import { canonicalDigest } from "@graffiticode/common/canonical";
import { buildInternalRouter } from "./internal.js";
import { createPseudonymizer } from "../act-as-config.js";
import { buildServiceJobConfig } from "../service-job/config.js";
import { createRevocationChecks } from "../service-job/revocation.js";
import { unconfiguredPolicyReader } from "../service-job/policy-reader.js";
import { createMemoryInstallationRevocations, createMemoryIssuanceStore } from "../storage/service-job-grants.js";
import { MAX_SVC_GRANT_LENGTH, signServiceJobGrant } from "../service-job/grant.js";
import { DEADLINE_HORIZON, OBSERVE_TERM, PERIOD_CAP, TOKEN_LIFE, WRITE_GRACE } from "../service-job/service.js";

const SA = name => `${name}@graffiticode-app.iam.gserviceaccount.com`;
const CONSOLE = SA("console-run");
const MCP = SA("mcp-run");
const JOBS = SA("jobs-run");
const APP = SA("app-run");
const B_MCP = "mcp-run@artcompiler-app.iam.gserviceaccount.com";
const B_JOBS = "jobs-run@artcompiler-app.iam.gserviceaccount.com";
const AUDIENCE = "urn:graffiticode:auth";
const KEY = "K".repeat(32);
const ACT_AS_SECRET = "g".repeat(32);
const MIN = 60_000;
const DAY = 24 * 60 * MIN;
const T0 = Date.UTC(2026, 11, 10);
const D = c => c.repeat(64);

// A :4-shaped registry: jobs-run@ a service-job act-as caller, and mcp-run@
// the only listed issuer. app-run@ and console-run@ are API callers too.
const registry = parseInstallationRegistry({
  revision: 4,
  installations: [
    {
      id: "graffiticode",
      callers: {
        api: {
          [APP]: { role: "frontend" },
          [CONSOLE]: { role: "frontend" },
          [MCP]: { role: "frontend" },
          [JOBS]: { role: "frontend", serviceRuntime: true },
        },
        actAs: { [CONSOLE]: { role: "console" }, [JOBS]: { role: "service-job" } },
        serviceJobGrants: { [MCP]: { role: "issuer" } },
      },
      itemAuthority: { url: "https://console.example/a", audience: "https://console.example" },
      actAsSecret: "act-as-grant-secret:1",
      internalKey: "auth-internal-api-key:2",
    },
    {
      id: "artcompiler",
      callers: {
        api: { [B_MCP]: { role: "frontend" } },
        actAs: { [B_JOBS]: { role: "service-job" } },
        serviceJobGrants: { [B_MCP]: { role: "issuer" } },
      },
      itemAuthority: { url: "https://console.artcompiler.example/a", audience: "https://console.artcompiler.example" },
      actAsSecret: "artcompiler-act-as:1",
      internalKey: "artcompiler-internal:1",
    },
  ],
});
const credentials = loadInstallationCredentials(registry, ref => ({
  "act-as-grant-secret:1": ACT_AS_SECRET,
  "auth-internal-api-key:2": "gc-internal",
  "artcompiler-act-as:1": "b".repeat(32),
  "artcompiler-internal:1": "b-internal",
})[ref]);

const verifyIdToken = async (token, audience) => {
  const [kind, email, aud] = String(token).split("|");
  if (kind !== "idt" || aud !== audience) throw new Error("bad token");
  // eslint-disable-next-line camelcase
  return { iss: "https://accounts.google.com", email, email_verified: true, aud };
};
const idt = email => `idt|${email}|${AUDIENCE}`;

// The user's credential, as auth's verifyToken answers it:
//   "user|<uid>"    an access token from session sess-<uid>
//   "apikey|<uid>"  one from API key key-<uid>
//   "fb|<uid>"      a Firebase ID token, auth_time AUTH_TIME
//   "nosrc|<uid>"   an access token naming no source
//   "act|<uid>"     a delegated token; "bad" invalid; "revoked" revoked; "down" an outage
const AUTH_TIME = Math.floor(T0 / 1000) - 60;
const verifyToken = async ({ token }) => {
  const [kind, uid] = String(token).split("|");
  if (kind === "user") return { uid, src: { kind: "session", id: `sess-${uid}` } };
  if (kind === "apikey") return { uid, apiKey: true, src: { kind: "api-key", id: `key-${uid}` } };
  // eslint-disable-next-line camelcase
  if (kind === "fb") return { uid, firebase: { sign_in_provider: "custom" }, auth_time: AUTH_TIME };
  if (kind === "nosrc") return { uid };
  if (kind === "act") return { uid, act: { sub: CONSOLE, purpose: "generation" }, src: { kind: "session", id: `sess-${uid}` } };
  if (kind === "revoked") throw Object.assign(new Error("revoked"), { code: "auth/id-token-revoked" });
  if (kind === "down") throw new Error("ECONNRESET");
  throw new UnauthenticatedError();
};

const authorization = (over = {}) => ({
  identity: D("1"),
  connectionId: "conn-1",
  taskId: "task-1",
  inputDigest: D("2"),
  definitionDigest: D("3"),
  action: "learnosity.write-items",
  maxOperations: 1,
  deadlineAt: T0 + 60 * MIN,
  ...over,
});
const COMMAND = { protocol: "command", commandId: "cmd-1" };
// The job's own save is admitted just after issuance.
const ADMITTED = T0 + 2 * MIN;

let clock;
let store;
let audits;
let minted;
let policy;
let app;
let users;
let apiKeys;
let sessions;
let installationRevocations;
let storesDown;

const build = ({ key = KEY } = {}) => {
  const actAs = {
    identifyCaller: createCallerIdentity({ verifyIdToken, audience: AUDIENCE, callers: registryCallers(registry, "actAs"), requireServerlessMatch: false }),
    credentials,
    pseudonymize: createPseudonymizer({ secret: "p".repeat(16) }),
    audit: record => audits.push(record),
    now: () => clock,
  };
  const authService = {
    verifyToken,
    createAccessToken: async args => { minted.push(args); return `token-${minted.length}`; },
  };
  // Auth's account, API-key and session stores, as the revocation checks read them.
  const down = () => { if (storesDown) throw new Error("UNAVAILABLE"); };
  const firebaseAuth = {
    getUser: async uid => {
      down();
      if (!users.has(uid)) throw Object.assign(new Error("no user"), { code: "auth/user-not-found" });
      return users.get(uid);
    },
  };
  const apiKeyStorer = {
    findById: async id => {
      down();
      if (!apiKeys.has(id)) throw new NotFoundError();
      return { id, uid: apiKeys.get(id) };
    },
  };
  const refreshTokenStorer = { findSession: async id => { down(); return sessions.get(id) ?? null; } };
  const revocation = createRevocationChecks({ firebaseAuth, apiKeyStorer, refreshTokenStorer, installationRevocations });
  const serviceJob = buildServiceJobConfig(
    { SERVICE_JOB_GRANT_KEY: key, AUDIT_PSEUDONYM_SECRET: "p".repeat(16) },
    { verifyIdToken, installations: { registry, credentials }, authService, store, policy, revocation, audit: r => audits.push(r), now: () => clock },
  );
  app = createHttpApp(a => a.use("/internal", buildInternalRouter({ actAs, serviceJob, authService })));
};

const addUser = uid => {
  users.set(uid, { uid, disabled: false, tokensValidAfterTime: new Date(T0 - DAY).toUTCString() });
  apiKeys.set(`key-${uid}`, uid);
  sessions.set(`sess-${uid}`, { uid, ended: false });
};

beforeEach(() => {
  clock = T0;
  store = createMemoryIssuanceStore();
  installationRevocations = createMemoryInstallationRevocations();
  audits = [];
  minted = [];
  users = new Map();
  apiKeys = new Map();
  sessions = new Map();
  storesDown = false;
  for (const uid of ["alice", "bob"]) addUser(uid);
  policy = {
    validations: [],
    unsettled: [],
    admittedAt: ADMITTED,
    validateExecution: async args => { policy.validations.push(args); return { valid: true, admittedAt: policy.admittedAt }; },
    isUnsettled: async args => { policy.unsettled.push(args); return { state: "unsettled", admittedAt: policy.admittedAt }; },
  };
  build();
});

const post = (path, body, identity) => {
  const r = request(app).post(`/internal${path}`);
  return (identity ? r.set("X-Caller-Identity", identity) : r).send(body);
};
const reasonOf = res => res.body?.error?.message;
const issue = (over = {}, identity = idt(MCP)) => post("/service-job-grants", {
  credential: "user|alice", jobId: "job-1", stepId: "save", authorization: authorization(), ...over,
}, identity);
const exchange = (grant, over = {}, identity = idt(JOBS)) => post("/act-as", {
  purpose: "service-job", uid: "alice", subject: "job-1:save", grant, ...over,
}, identity);
const observe = (grant, over = {}) => exchange(grant, { purpose: "service-job-observe", ...over });
/** @param {string} grant @param {any} [executionRef] @param {string} [identity] */
const renew = (grant, executionRef = COMMAND, identity = idt(JOBS)) => post("/service-job-grants/renew", { grant, executionRef }, identity);
const reauthorize = (over = {}, identity = idt(MCP)) => post("/service-job-grants/reauthorize", {
  credential: "user|alice", jobId: "job-1", stepId: "save", authorization: authorization(), executionRef: COMMAND, ...over,
}, identity);
const revoke = (over = {}, identity = idt(MCP)) => post("/service-job-grants/revoke", { credential: "user|alice", jobId: "job-1", stepId: "save", ...over }, identity);
const decode = grant => {
  const [payload] = grant.slice("svc-grant.v1.".length).split(".");
  return JSON.parse(Buffer.from(payload, "base64url").toString());
};
const recordOf = id => store.records.get(id);

describe("issuance: POST /internal/service-job-grants", () => {
  it("issues both grants for the uid the user's own credential proves, bound to the job step and save authorization", async () => {
    const res = await issue().expect(200);
    const out = res.body.data;
    expect(out.authz).toBe(canonicalDigest(authorization()));
    expect(out.writeNotAfter).toBe(T0 + 60 * MIN + WRITE_GRACE);
    expect(out.observeNotAfter).toBe(T0 + OBSERVE_TERM);
    expect(decode(out.writeGrant)).toMatchObject({ p: "service-job", i: "graffiticode", u: "alice", s: "job-1:save", a: out.authz, r: 1, q: 0, n: out.writeNotAfter });
    expect(decode(out.observeGrant)).toMatchObject({ p: "service-job-observe", u: "alice", n: out.observeNotAfter });
    expect(recordOf(out.record).periods["1"]).toEqual({ startedAt: T0, cap: T0 + OBSERVE_TERM, provisional: true, source: { kind: "session", id: "sess-alice" } });
    expect(audits).toEqual([expect.objectContaining({ event: "service-job-grant-issue", outcome: "allowed", caller: MCP, installation: "graffiticode", repeat: false })]);
    expect(JSON.stringify(audits)).not.toContain("alice");
    expect(JSON.stringify(audits)).not.toContain("svc-grant");
  });

  it("names no uid of the caller's: a uid in the body is ignored", async () => {
    const res = await issue({ uid: "mallory" }).expect(200);
    expect(decode(res.body.data.writeGrant).u).toBe("alice");
  });

  it("records the credential each grant came from: an API key, a session, a Firebase sign-in", async () => {
    const a = (await issue({ credential: "apikey|alice" }).expect(200)).body.data;
    expect(recordOf(a.record).periods["1"].source).toEqual({ kind: "api-key", id: "key-alice" });
    const b = (await issue({ credential: "fb|alice", jobId: "job-2" }).expect(200)).body.data;
    expect(recordOf(b.record).periods["1"].source).toEqual({ kind: "firebase", authTime: AUTH_TIME });
  });

  it("refuses delegated, invalid, revoked and unsourced credentials, and answers 503 for an outage", async () => {
    expect(reasonOf(await issue({ credential: "act|alice" }).expect(401))).toBe("delegated-credential");
    expect(reasonOf(await issue({ credential: "bad" }).expect(401))).toBe("credential-rejected");
    expect(reasonOf(await issue({ credential: "revoked|alice" }).expect(401))).toBe("credential-rejected");
    expect(reasonOf(await issue({ credential: "nosrc|alice" }).expect(401))).toBe("credential-source-unknown");
    expect(reasonOf(await issue({ credential: "down|alice" }).expect(503))).toBe("credential-unavailable");
    expect(reasonOf(await issue({ credential: undefined }).expect(400))).toBe("bad-request");
    expect(reasonOf(await issue({ credential: "user|a b" }).expect(400))).toBe("unsupported-uid");
    expect(store.records.size).toBe(0);
  });

  // Owner decision 2: an explicit per-installation allowlist (the registry's
  // serviceJobGrants), not every registered frontend.
  it("is called only by a listed issuer: app-run@, console-run@ and jobs-run@ are refused", async () => {
    for (const who of [APP, CONSOLE, JOBS, SA("stranger")]) {
      expect(reasonOf(await issue({}, idt(who)).expect(403))).toBe("caller-rejected");
    }
    expect(reasonOf(await issue({}, null).expect(401))).toBe("caller-rejected");
    expect(store.records.size).toBe(0);
    await issue().expect(200);
  });

  it("refuses a save authorization other than one learnosity.write-items with maxOperations 1", async () => {
    for (const bad of [
      authorization({ action: "learnosity.delete-items" }), authorization({ maxOperations: 2 }),
      { ...authorization(), extra: 1 }, authorization({ inputDigest: "x" }), authorization({ deadlineAt: "soon" }),
    ]) {
      expect(reasonOf(await issue({ authorization: bad }).expect(400))).toBe("bad-request");
    }
    expect(reasonOf(await issue({ jobId: "job:1" }).expect(400))).toBe("bad-request");
    expect(reasonOf(await issue({ jobId: "j".repeat(129) }).expect(400))).toBe("bad-request");
  });

  // Owner decision 3: 24 hours, D-3's admission horizon, for new issuance.
  it("holds a new issuance's deadline to the next 24 hours", async () => {
    expect(reasonOf(await issue({ authorization: authorization({ deadlineAt: T0 }) }).expect(400))).toBe("bad-deadline");
    expect(reasonOf(await issue({ authorization: authorization({ deadlineAt: T0 + DEADLINE_HORIZON + 1 }) }).expect(400))).toBe("bad-deadline");
    const out = (await issue({ authorization: authorization({ deadlineAt: T0 + DEADLINE_HORIZON }) }).expect(200)).body.data;
    expect(out.writeNotAfter).toBe(T0 + DEADLINE_HORIZON + WRITE_GRACE);
    expect(store.records.size).toBe(1);
  });

  // Defect A: a repeat is never held to the horizon.
  it("returns the stored grants for a repeated key even after the deadline and every expiry has passed", async () => {
    const first = (await issue().expect(200)).body.data;
    for (const at of [T0 + 30 * MIN, T0 + 61 * MIN, first.writeNotAfter + MIN, T0 + 2 * OBSERVE_TERM, T0 + 40 * DAY]) {
      clock = at;
      expect((await issue().expect(200)).body.data).toEqual(first);
    }
    expect(store.records.size).toBe(1);
    expect(audits.filter(a => a.repeat === true)).toHaveLength(5);
  });

  it("refuses a repeated key with any changed field, before or after the deadline", async () => {
    await issue().expect(200);
    for (const at of [T0 + 30 * MIN, T0 + 2 * DAY]) {
      clock = at;
      for (const over of [
        { credential: "user|bob" },
        { authorization: authorization({ deadlineAt: T0 + 61 * MIN }) },
        { authorization: authorization({ connectionId: "conn-2" }) },
        { authorization: authorization({ taskId: "task-2" }) },
        { authorization: authorization({ inputDigest: D("9") }) },
        { authorization: authorization({ definitionDigest: D("9") }) },
        { authorization: authorization({ identity: D("9") }) },
      ]) {
        expect(reasonOf(await issue(over).expect(409))).toBe("grant-request-mismatch");
      }
    }
    expect(store.records.size).toBe(1);
    expect(audits.filter(a => a.reason === "grant-request-mismatch")).toHaveLength(14);
  });

  it("keys records by installation: another installation's issuer gets its own", async () => {
    const a = (await issue().expect(200)).body.data;
    const b = (await issue({}, idt(B_MCP)).expect(200)).body.data;
    expect(a.record).not.toBe(b.record);
    expect(decode(b.writeGrant).i).toBe("artcompiler");
  });

  it("answers 503 until configured", async () => {
    const authService = { verifyToken, createAccessToken: async () => "t" };
    expect(buildServiceJobConfig({ AUDIT_PSEUDONYM_SECRET: "p".repeat(16) }, { installations: { registry, credentials }, authService })).toBeNull();
    expect(buildServiceJobConfig({ SERVICE_JOB_GRANT_KEY: KEY, AUDIT_PSEUDONYM_SECRET: "p".repeat(16) }, { installations: null, authService })).toBeNull();
    const bare = createHttpApp(a => a.use("/internal", buildInternalRouter({ actAs: null, serviceJob: null, authService })));
    for (const path of ["", "/renew", "/reauthorize", "/revoke"]) {
      await request(bare).post(`/internal/service-job-grants${path}`).send({}).expect(503);
    }
  });

  it("refuses a short key, or one equal to an act-as secret, at startup", () => {
    const authService = { verifyToken, createAccessToken: async () => "t" };
    const env = k => ({ SERVICE_JOB_GRANT_KEY: k, AUDIT_PSEUDONYM_SECRET: "p".repeat(16) });
    const deps = { verifyIdToken, installations: { registry, credentials }, authService, store, revocation: { check: async () => null } };
    expect(() => buildServiceJobConfig(env("short"), deps)).toThrow(/at least 32/);
    expect(() => buildServiceJobConfig(env(ACT_AS_SECRET), deps)).toThrow(/not be an act-as grant secret/);
    expect(() => buildServiceJobConfig({ ...env(KEY.toLowerCase()), ACT_AS_GRANT_SECRET: KEY.toLowerCase() }, deps)).toThrow(/not be an act-as grant secret/);
  });
});

describe("the exchange: POST /internal/act-as for the service-job purposes", () => {
  let grants;
  beforeEach(async () => { grants = (await issue().expect(200)).body.data; audits = []; });

  it("issues the service-job worker a write token carrying act.authz, expiring at min(5 minutes, the grant)", async () => {
    const res = await exchange(grants.writeGrant).expect(200);
    expect(res.body.data).toEqual({ accessToken: "token-1", expiresIn: TOKEN_LIFE / 1000 });
    expect(minted).toEqual([{
      uid: "alice",
      additionalClaims: { act: { sub: JOBS, purpose: "service-job", subject: "job-1:save", installation: "graffiticode", authz: grants.authz } },
      expiresAt: T0 + TOKEN_LIFE,
    }]);
    expect(audits).toEqual([expect.objectContaining({ event: "act-as", outcome: "allowed", caller: JOBS, purpose: "service-job", grantVersion: "svc-grant.v1" })]);
    clock = grants.writeNotAfter - 2 * MIN;
    const late = await exchange(grants.writeGrant).expect(200);
    expect(late.body.data.expiresIn).toBe(120);
    expect(minted[1].expiresAt).toBe(grants.writeNotAfter);
  });

  it("issues no read token until the execution reference is bound, then clips it to the cap", async () => {
    expect(reasonOf(await observe(grants.observeGrant).expect(409))).toBe("execution-unbound");
    await renew(grants.observeGrant).expect(200);
    await observe(grants.observeGrant).expect(200);
    expect(minted.at(-1).additionalClaims.act.purpose).toBe("service-job-observe");
    expect(minted.at(-1).expiresAt).toBe(T0 + TOKEN_LIFE);
  });

  it("refuses an expired grant, and a grant for another purpose, uid or subject", async () => {
    expect(reasonOf(await exchange(grants.observeGrant).expect(403))).toBe("grant-wrong-purpose");
    expect(reasonOf(await observe(grants.writeGrant).expect(403))).toBe("grant-wrong-purpose");
    expect(reasonOf(await exchange(grants.writeGrant, { uid: "bob" }).expect(403))).toBe("grant-uid-mismatch");
    expect(reasonOf(await exchange(grants.writeGrant, { subject: "job-2:save" }).expect(403))).toBe("grant-subject-mismatch");
    clock = grants.writeNotAfter;
    expect(reasonOf(await exchange(grants.writeGrant).expect(403))).toBe("grant-expired");
    expect(minted).toEqual([]);
  });

  it("refuses another installation's worker", async () => {
    expect(reasonOf(await exchange(grants.writeGrant, {}, idt(B_JOBS)).expect(403))).toBe("grant-installation-mismatch");
  });

  it("refuses the console and the relays: only the service-job role exchanges these purposes", async () => {
    expect(reasonOf(await exchange(grants.writeGrant, {}, idt(CONSOLE)).expect(403))).toMatch(/purpose-not-permitted/);
    // A relay isn't an act-as caller at all.
    await exchange(grants.writeGrant, {}, idt(MCP)).expect(403);
    expect(minted).toEqual([]);
  });

  it("refuses the service-job worker the generation and effect purposes, whatever it presents", async () => {
    const shared = signActAsGrant(ACT_AS_SECRET, { purpose: "generation", uid: "alice", subject: "gen-1", notAfter: T0 + MIN });
    const res = await post("/act-as", { purpose: "generation", uid: "alice", subject: "gen-1", grant: shared }, idt(JOBS)).expect(403);
    expect(reasonOf(res)).toMatch(/purpose-not-permitted/);
    await post("/act-as", { purpose: "effect", uid: "alice", subject: "job-1:save", grant: grants.writeGrant }, idt(JOBS)).expect(403);
    expect(minted).toEqual([]);
  });

  it("refuses the service-job purposes under the shared secret, in either act-as version", async () => {
    // Signed as v1/v2 would be, with the purpose forced in.
    const forge = (version, purpose) => {
      const payload = Buffer.from(JSON.stringify({ p: purpose, u: "alice", s: "job-1:save", n: T0 + MIN, ...(version === 2 ? { i: "graffiticode" } : {}) })).toString("base64url");
      return `${payload}.${createHmac("sha256", ACT_AS_SECRET).update(`act-as.v${version}.${payload}`).digest("base64url")}`;
    };
    for (const purpose of ["service-job", "service-job-observe"]) {
      for (const version of [1, 2]) {
        expect(reasonOf(await exchange(forge(version, purpose), { purpose }).expect(403))).toBe("grant-wrong-format");
      }
    }
    expect(() => signActAsGrantV2(ACT_AS_SECRET, { purpose: /** @type {any} */ ("service-job"), uid: "alice", subject: "job-1:save", notAfter: T0 + MIN, installation: "graffiticode" })).toThrow();
    expect(minted).toEqual([]);
  });

  it("refuses a grant under any other key, the act-as secret included", async () => {
    const claims = decode(grants.writeGrant);
    const forged = signServiceJobGrant(ACT_AS_SECRET, {
      purpose: claims.p,
      installation: claims.i,
      uid: claims.u,
      subject: claims.s,
      authz: claims.a,
      record: claims.k,
      period: claims.r,
      seq: claims.q,
      issuedAt: claims.t,
      notAfter: claims.n,
    });
    expect(reasonOf(await exchange(forged).expect(403))).toBe("grant-bad-signature");
  });

  it("refuses a grant whose issuance record is gone", async () => {
    store.records.clear();
    expect(reasonOf(await exchange(grants.writeGrant).expect(403))).toBe("unknown-issuance");
  });

  it("holds a shared-secret grant to 512 characters, and a service-job grant to the format's maximum", async () => {
    const long = "x".repeat(513);
    const shared = await post("/act-as", { purpose: "generation", uid: "alice", subject: "gen-1", grant: long }, idt(CONSOLE)).expect(400);
    expect(reasonOf(shared)).toMatch(/purpose, uid, subject and grant/);
    await exchange(`svc-grant.v1.${"x".repeat(MAX_SVC_GRANT_LENGTH)}`).expect(400);
    expect(MAX_SVC_GRANT_LENGTH).toBeGreaterThan(512);
    expect(MAX_SVC_GRANT_LENGTH).toBeLessThan(1100);
  });

  it("answers 503 for the service-job purposes until configured, and leaves the console's exchange as it was", async () => {
    const actAs = {
      identifyCaller: createCallerIdentity({ verifyIdToken, audience: AUDIENCE, callers: registryCallers(registry, "actAs"), requireServerlessMatch: false }),
      credentials,
      pseudonymize: createPseudonymizer({ secret: "p".repeat(16) }),
      audit: () => {},
      now: () => clock,
    };
    const authService = { createAccessToken: async () => "console-token" };
    const bare = createHttpApp(a => a.use("/internal", buildInternalRouter({ actAs, serviceJob: null, authService })));
    await request(bare).post("/internal/act-as").set("X-Caller-Identity", idt(JOBS)).send({ purpose: "service-job", uid: "alice", subject: "job-1:save", grant: grants.writeGrant }).expect(503);
    const v1 = signActAsGrant(ACT_AS_SECRET, { purpose: "generation", uid: "alice", subject: "gen-1", notAfter: T0 + MIN });
    const ok = await request(bare).post("/internal/act-as").set("X-Caller-Identity", idt(CONSOLE)).send({ purpose: "generation", uid: "alice", subject: "gen-1", grant: v1 }).expect(200);
    expect(ok.body.data).toEqual({ accessToken: "console-token", expiresIn: 300 });
  });

  it("leaves the console's generation and effect exchange unchanged with service-job grants configured", async () => {
    const v2 = signActAsGrantV2(ACT_AS_SECRET, { purpose: "effect", uid: "alice", subject: "src:k:t", notAfter: T0 + MIN, installation: "graffiticode" });
    const res = await post("/act-as", { purpose: "effect", uid: "alice", subject: "src:k:t", grant: v2 }, idt(CONSOLE)).expect(200);
    expect(res.body.data.expiresIn).toBe(300);
    expect(minted).toEqual([{ uid: "alice", additionalClaims: { act: { sub: CONSOLE, purpose: "effect", subject: "src:k:t", installation: "graffiticode" } } }]);
  });
});

// Defect B: the longest supported identifiers, end to end.
describe("maximum-length identifiers", () => {
  it("issue, exchange both purposes and renew with a 128-character uid, job id and step id", async () => {
    const uid = "u".repeat(120) + "-1234567";
    const jobId = "123e4567-e89b-12d3-a456-426614174000".padEnd(128, "j");
    const stepId = "s".repeat(128);
    addUser(uid);
    expect(uid).toHaveLength(128);
    const grants = (await issue({ credential: `user|${uid}`, jobId, stepId }).expect(200)).body.data;
    expect(grants.writeGrant.length).toBeGreaterThan(512);
    expect(grants.writeGrant.length).toBeLessThanOrEqual(MAX_SVC_GRANT_LENGTH);
    const subject = `${jobId}:${stepId}`;
    await exchange(grants.writeGrant, { uid, subject }).expect(200);
    const next = (await renew(grants.observeGrant).expect(200)).body.data;
    expect(next.observeGrant.length).toBeLessThanOrEqual(MAX_SVC_GRANT_LENGTH);
    await observe(grants.observeGrant, { uid, subject }).expect(200);
    await observe(next.observeGrant, { uid, subject }).expect(200);
    clock += 17 * 60 * MIN;
    await renew(next.observeGrant).expect(200);
    expect(minted.map(m => m.uid)).toEqual([uid, uid, uid]);
  });
});

describe("renewal: POST /internal/service-job-grants/renew", () => {
  let grants;
  beforeEach(async () => { grants = (await issue().expect(200)).body.data; audits = []; });

  it("binds the reference with its admission time, sets the cap from it, and renews while Policy reports unsettled", async () => {
    clock = T0 + 17 * 60 * MIN;
    const next = (await renew(grants.observeGrant).expect(200)).body.data;
    expect(next.seq).toBe(1);
    expect(next.periodCap).toBe(ADMITTED + PERIOD_CAP);
    expect(next.observeNotAfter).toBe(clock + OBSERVE_TERM);
    expect(decode(next.observeGrant)).toMatchObject({ p: "service-job-observe", q: 1, r: 1, a: grants.authz, u: "alice", s: "job-1:save" });
    expect(policy.validations).toEqual([{ installation: "graffiticode", uid: "alice", authorization: authorization(), ref: COMMAND }]);
    expect(policy.unsettled).toEqual([{ installation: "graffiticode", uid: "alice", authorization: authorization(), ref: COMMAND }]);
    const rec = recordOf(next.record);
    expect([rec.executionRef, rec.admittedAt, rec.periods["1"].provisional]).toEqual([COMMAND, ADMITTED, false]);
    clock += 17 * 60 * MIN;
    await renew(next.observeGrant).expect(200);
    expect(policy.validations).toHaveLength(1);
    expect(policy.unsettled).toHaveLength(2);
  });

  it("is only the service-job worker's, with an observe grant of its own installation", async () => {
    expect(reasonOf(await renew(grants.observeGrant, COMMAND, idt(CONSOLE)).expect(403))).toBe("caller-not-permitted");
    expect(reasonOf(await renew(grants.observeGrant, COMMAND, idt(MCP)).expect(403))).toBe("caller-rejected");
    expect(reasonOf(await renew(grants.observeGrant, COMMAND, idt(B_JOBS)).expect(403))).toBe("grant-installation-mismatch");
    expect(reasonOf(await renew(grants.writeGrant).expect(403))).toBe("grant-wrong-purpose");
    clock = grants.observeNotAfter;
    expect(reasonOf(await renew(grants.observeGrant).expect(403))).toBe("grant-expired");
    expect(policy.unsettled).toEqual([]);
  });

  it("refuses when the execution has settled", async () => {
    policy.isUnsettled = async () => ({ state: "settled", admittedAt: ADMITTED });
    expect(reasonOf(await renew(grants.observeGrant).expect(409))).toBe("execution-settled");
  });

  it("refuses unless Policy answers exactly unsettled with an admission time: unreachable, unconfigured, unknown or any other answer", async () => {
    const cases = [
      [async () => { throw new Error("ECONNREFUSED"); }, 503, "policy-unavailable"],
      [async () => ({ state: "mismatch" }), 409, "execution-mismatch"],
      [async () => ({ state: "unknown" }), 409, "execution-state-unknown"],
      [async () => ({ state: "UNSETTLED", admittedAt: ADMITTED }), 409, "execution-state-unknown"],
      [async () => ({ unsettled: true }), 409, "execution-state-unknown"],
      [async () => true, 409, "execution-state-unknown"],
      [async () => null, 409, "execution-state-unknown"],
      [async () => undefined, 409, "execution-state-unknown"],
      [async () => ({ state: "unsettled", admittedAt: null }), 409, "admission-unknown"],
      [async () => ({ state: "unsettled" }), 409, "admission-unknown"],
      [async () => ({ state: "unsettled", admittedAt: ADMITTED + 1 }), 409, "admission-unknown"],
    ];
    for (const [isUnsettled, status, reason] of cases) {
      policy.isUnsettled = isUnsettled;
      expect(reasonOf(await renew(grants.observeGrant).expect(status))).toBe(reason);
    }
    policy = unconfiguredPolicyReader;
    build();
    expect(reasonOf(await renew(grants.observeGrant).expect(503))).toBe("policy-unavailable");
    expect(recordOf(grants.record).seq).toBe(0);
  });

  it("refuses to bind a reference unless Policy answers exactly valid with an admission time, and binds nothing", async () => {
    const cases = [
      [async () => { throw new Error("timeout"); }, 503, "policy-unavailable"],
      [async () => ({ valid: false }), 409, "execution-mismatch"],
      [async () => ({ valid: "true", admittedAt: ADMITTED }), 409, "execution-mismatch"],
      [async () => ({}), 409, "execution-mismatch"],
      [async () => null, 409, "execution-mismatch"],
      [async () => ({ valid: true, admittedAt: null }), 409, "admission-unknown"],
      [async () => ({ valid: true }), 409, "admission-unknown"],
    ];
    for (const [validateExecution, status, reason] of cases) {
      policy.validateExecution = validateExecution;
      expect(reasonOf(await renew(grants.observeGrant).expect(status))).toBe(reason);
    }
    const rec = recordOf(grants.record);
    expect([rec.executionRef, rec.admittedAt, rec.periods["1"].provisional]).toEqual([null, null, true]);
    expect(policy.unsettled).toEqual([]);
  });

  it("refuses a malformed reference, and once bound, any other", async () => {
    expect(reasonOf(await renew(grants.observeGrant, { protocol: "command" }).expect(400))).toBe("bad-request");
    expect(reasonOf(await renew(grants.observeGrant, { protocol: "other", id: "x" }).expect(400))).toBe("bad-request");
    const next = (await renew(grants.observeGrant).expect(200)).body.data;
    expect(reasonOf(await renew(next.observeGrant, { protocol: "command", commandId: "cmd-2" }).expect(409))).toBe("grant-request-mismatch");
    expect(reasonOf(await renew(next.observeGrant, { protocol: "legacy", invocationId: "cmd-1" }).expect(409))).toBe("grant-request-mismatch");
  });

  it("two concurrent binds of different references leave one bound and refuse the other", async () => {
    // Both pass Policy's validation before either binds.
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    let waiting = 0;
    policy.validateExecution = async () => { waiting += 1; if (waiting === 2) release(); await gate; return { valid: true, admittedAt: ADMITTED }; };
    const [a, b] = await Promise.all([
      renew(grants.observeGrant, { protocol: "command", commandId: "cmd-1" }),
      renew(grants.observeGrant, { protocol: "legacy", invocationId: "inv-1" }),
    ]);
    expect([a.status, b.status].sort()).toEqual([200, 409]);
    expect([a, b].find(r => r.status === 409).body.error.message).toBe("grant-request-mismatch");
    const bound = recordOf(grants.record).executionRef;
    expect([COMMAND, { protocol: "legacy", invocationId: "inv-1" }]).toContainEqual(bound);
  });

  it("returns the renewal already made for a repeat of the same grant, and refuses older ones", async () => {
    const first = (await renew(grants.observeGrant).expect(200)).body.data;
    const again = (await renew(grants.observeGrant).expect(200)).body.data;
    expect(again.observeGrant).toBe(first.observeGrant);
    const second = (await renew(first.observeGrant).expect(200)).body.data;
    expect(second.seq).toBe(2);
    expect(reasonOf(await renew(grants.observeGrant).expect(403))).toBe("grant-superseded");
  });

  it("clips every grant to admission + 30 days, renews up to it, and a token never outlives it", async () => {
    const cap = ADMITTED + PERIOD_CAP;
    let g = grants.observeGrant;
    let last;
    // The worker renews when a third of the term remains, until the cap.
    for (let n = 1; !last || last.observeNotAfter < cap; n += 1) {
      clock = T0 + n * (2 * OBSERVE_TERM / 3);
      last = (await renew(g).expect(200)).body.data;
      expect(last.observeNotAfter).toBe(Math.min(clock + OBSERVE_TERM, cap));
      g = last.observeGrant;
    }
    expect(last.observeNotAfter).toBe(cap);
    // Before the cap a renewal still succeeds, clipped to it.
    clock = cap - 60 * MIN;
    const atCap = (await renew(g).expect(200)).body.data;
    expect(atCap.observeNotAfter).toBe(cap);
    g = atCap.observeGrant;
    clock = cap - 2 * MIN;
    await observe(g).expect(200);
    expect(minted.at(-1).expiresAt).toBe(cap);
    clock = cap;
    expect(reasonOf(await observe(g).expect(403))).toBe("grant-expired");
    expect(reasonOf(await renew(g).expect(403))).toBe("grant-expired");
  });

  // Owner decision 5: the cap comes from the execution's own admission, so
  // adopting an older execution gives a shorter cap than issuance + 30 days.
  it("caps observation of an adopted, older execution from its original admission", async () => {
    policy.admittedAt = T0 - 20 * DAY;
    const next = (await renew(grants.observeGrant).expect(200)).body.data;
    expect(next.periodCap).toBe(T0 + 10 * DAY);
    expect(next.periodCap).toBeLessThan(T0 + PERIOD_CAP);
    let g = next.observeGrant;
    for (let n = 1; T0 + n * 16 * 60 * MIN < T0 + 10 * DAY; n += 1) {
      clock = T0 + n * 16 * 60 * MIN;
      g = (await renew(g).expect(200)).body.data.observeGrant;
    }
    clock = T0 + 10 * DAY - MIN;
    const last = (await renew(g).expect(200)).body.data;
    expect(last.observeNotAfter).toBe(T0 + 10 * DAY);
    await observe(last.observeGrant).expect(200);
    clock = T0 + 10 * DAY;
    expect(reasonOf(await renew(last.observeGrant).expect(403))).toBe("grant-expired");
    expect(minted.every(m => m.expiresAt <= T0 + 10 * DAY)).toBe(true);
  });

  it("ends at once for an adopted execution admitted 30 days or more before: no read token at all", async () => {
    policy.admittedAt = T0 - 31 * DAY;
    const before = structuredClone(recordOf(grants.record));
    expect(reasonOf(await renew(grants.observeGrant).expect(409))).toBe("observation-expired");
    // Refused, so nothing is bound: the record is as it was.
    expect(recordOf(grants.record)).toEqual(before);
    expect(reasonOf(await observe(grants.observeGrant).expect(409))).toBe("execution-unbound");
    expect(minted).toEqual([]);
  });
});

// Owner review of #604 at 6fd413da, P1: a renewal or reauthorization that
// Policy doesn't fully allow must leave the record exactly as it was. Before
// the fix the reference and cap were written after validation and before the
// unsettled answer, so a refused renewal unlocked the original observe grant.
describe("a refused renewal or reauthorization binds nothing", () => {
  let grants;
  beforeEach(async () => { grants = (await issue().expect(200)).body.data; });

  const unavailable = () => { policy.isUnsettled = async () => { throw new Error("ECONNRESET"); }; };
  const settled = () => { policy.isUnsettled = async () => ({ state: "settled", admittedAt: ADMITTED }); };
  const mismatch = () => { policy.validateExecution = async () => ({ valid: false }); };
  /** @type {any[]} */
  const attempts = [
    ["renewal", () => renew(grants.observeGrant)],
    ["reauthorization", () => reauthorize()],
  ];
  /** @type {any[]} */
  const answers = [
    ["validate ok, unsettled unavailable", unavailable, 503, "policy-unavailable"],
    ["validate ok, unsettled answers settled", settled, 409, "execution-settled"],
    ["validate answers a mismatch", mismatch, 409, "execution-mismatch"],
  ];
  for (const [what, attempt] of attempts) {
    for (const [when, answer, status, reason] of answers) {
      it(`${what}, ${when}: nothing bound, and the original observe grant still can't be exchanged`, async () => {
        answer();
        const before = structuredClone(recordOf(grants.record));
        expect(reasonOf(await attempt().expect(status))).toBe(reason);
        expect(recordOf(grants.record)).toEqual(before);
        expect(recordOf(grants.record).executionRef).toBeNull();
        expect(recordOf(grants.record).periods["1"]).toMatchObject({ cap: T0 + OBSERVE_TERM, provisional: true });
        expect(reasonOf(await observe(grants.observeGrant).expect(409))).toBe("execution-unbound");
        expect(minted).toEqual([]);
      });
    }
  }

  it("a later allowed renewal then binds as usual", async () => {
    unavailable();
    await renew(grants.observeGrant).expect(503);
    policy.isUnsettled = async () => ({ state: "unsettled", admittedAt: ADMITTED });
    const next = (await renew(grants.observeGrant).expect(200)).body.data;
    expect(next.periodCap).toBe(ADMITTED + PERIOD_CAP);
    await observe(grants.observeGrant).expect(200);
  });
});

// Owner review of #604 at 6fd413da, P2: an execution admitted long ago keeps
// what remains of its window. The first observe grant's provisional expiry
// (issuance + 24h) may lie past the authoritative cap; the renewal is still
// allowed, clipped to the cap, and refused only once the cap has passed.
describe("renewal near the cap of an older execution", () => {
  let grants;
  beforeEach(async () => { grants = (await issue().expect(200)).body.data; });

  it("admitted 29.5 days earlier: renewal succeeds and its grant expires exactly at the cap", async () => {
    policy.admittedAt = T0 - 29.5 * DAY;
    const cap = policy.admittedAt + PERIOD_CAP;
    expect(cap).toBe(T0 + 12 * 60 * MIN);
    expect(grants.observeNotAfter).toBeGreaterThan(cap);
    const next = (await renew(grants.observeGrant).expect(200)).body.data;
    expect(next.periodCap).toBe(cap);
    expect(next.observeNotAfter).toBe(cap);
    expect(decode(next.observeGrant).n).toBe(cap);
    expect(recordOf(grants.record)).toMatchObject({ executionRef: COMMAND, admittedAt: policy.admittedAt, observeNotAfter: cap });
  });

  it("a token from it expires at min(5 minutes, the cap)", async () => {
    policy.admittedAt = T0 - 29.5 * DAY;
    const cap = policy.admittedAt + PERIOD_CAP;
    const next = (await renew(grants.observeGrant).expect(200)).body.data;
    await observe(next.observeGrant).expect(200);
    expect(minted.at(-1).expiresAt).toBe(T0 + TOKEN_LIFE);
    clock = cap - 3 * MIN;
    await observe(next.observeGrant).expect(200);
    expect(minted.at(-1).expiresAt).toBe(cap);
    // The original grant, past the cap on paper, is clipped the same way.
    await observe(grants.observeGrant).expect(200);
    expect(minted.at(-1).expiresAt).toBe(cap);
  });

  it("admitted 30 days and 1 ms earlier: refused, and nothing bound", async () => {
    policy.admittedAt = T0 - PERIOD_CAP - 1;
    const before = structuredClone(recordOf(grants.record));
    expect(reasonOf(await renew(grants.observeGrant).expect(409))).toBe("observation-expired");
    expect(recordOf(grants.record)).toEqual(before);
    expect(minted).toEqual([]);
  });

  it("at the boundary: refused exactly at the cap, allowed 1 ms before it with a grant ending at the cap", async () => {
    policy.admittedAt = T0 - PERIOD_CAP;
    expect(reasonOf(await renew(grants.observeGrant).expect(409))).toBe("observation-expired");
    policy.admittedAt = T0 - PERIOD_CAP + 1;
    const next = (await renew(grants.observeGrant).expect(200)).body.data;
    expect(next.observeNotAfter).toBe(T0 + 1);
    await observe(next.observeGrant).expect(200);
    expect(minted.at(-1).expiresAt).toBe(T0 + 1);
    clock = T0 + 1;
    expect(reasonOf(await observe(next.observeGrant).expect(403))).toBe("grant-expired");
    expect(reasonOf(await observe(grants.observeGrant).expect(409))).toBe("observation-expired");
  });
});

describe("revocation", () => {
  let grants;
  beforeEach(async () => { grants = (await issue().expect(200)).body.data; });

  // Every way authority ends must be refused at the next exchange of either
  // grant and at the next renewal.
  const refusedEverywhere = async reason => {
    expect(reasonOf(await exchange(grants.writeGrant).expect(403))).toBe(reason);
    expect(reasonOf(await observe(grants.observeGrant).expect(403))).toBe(reason);
    expect(reasonOf(await renew(grants.observeGrant).expect(403))).toBe(reason);
  };
  const working = async () => {
    await exchange(grants.writeGrant).expect(200);
    await renew(grants.observeGrant).expect(200);
    await observe(grants.observeGrant).expect(200);
  };

  it("by the user: refused at the next exchange and renewal, and the original key answers revoked", async () => {
    await working();
    await revoke().expect(200);
    await refusedEverywhere("revoked");
    expect(reasonOf(await reauthorize().expect(403))).toBe("revoked");
    expect(reasonOf(await issue().expect(403))).toBe("revoked");
    // The job's own state is untouched: nothing but revokedAt changed.
    const rec = recordOf(grants.record);
    expect([rec.executionRef, rec.seq, rec.issued.writeGrant]).toEqual([COMMAND, 1, grants.writeGrant]);
  });

  it("by the user only, and idempotently", async () => {
    expect(reasonOf(await revoke({ credential: "user|bob" }).expect(403))).toBe("uid-mismatch");
    expect(reasonOf(await revoke({ credential: "act|alice" }).expect(401))).toBe("delegated-credential");
    const a = (await revoke().expect(200)).body.data;
    clock += MIN;
    expect((await revoke().expect(200)).body.data).toEqual(a);
    expect(reasonOf(await revoke({ jobId: "job-2" }).expect(404))).toBe("unknown-issuance");
  });

  it("takes effect while a renewal waits on Policy", async () => {
    policy.isUnsettled = async () => { await revoke().expect(200); return { state: "unsettled", admittedAt: ADMITTED }; };
    expect(reasonOf(await renew(grants.observeGrant).expect(403))).toBe("revoked");
  });

  it("when the account is disabled, or no longer exists", async () => {
    await working();
    users.get("alice").disabled = true;
    await refusedEverywhere("account-disabled");
    users.delete("alice");
    await refusedEverywhere("account-not-found");
  });

  it("when the API key the grant came from is removed", async () => {
    grants = (await issue({ credential: "apikey|alice", jobId: "job-k" }).expect(200)).body.data;
    const ex = (g, purpose = "service-job") => exchange(g, { purpose, subject: "job-k:save" });
    await ex(grants.writeGrant).expect(200);
    await renew(grants.observeGrant).expect(200);
    apiKeys.delete("key-alice");
    expect(reasonOf(await ex(grants.writeGrant).expect(403))).toBe("credential-revoked");
    expect(reasonOf(await ex(grants.observeGrant, "service-job-observe").expect(403))).toBe("credential-revoked");
    expect(reasonOf(await renew(grants.observeGrant).expect(403))).toBe("credential-revoked");
    // A key of the same id now another user's is no better.
    apiKeys.set("key-alice", "bob");
    expect(reasonOf(await ex(grants.writeGrant).expect(403))).toBe("credential-revoked");
  });

  it("when the session the grant came from is revoked or has ended", async () => {
    await working();
    sessions.set("sess-alice", { uid: "alice", ended: true });
    await refusedEverywhere("credential-revoked");
    sessions.delete("sess-alice");
    await refusedEverywhere("credential-revoked");
  });

  it("when the Firebase sign-in's refresh tokens are revoked", async () => {
    grants = (await issue({ credential: "fb|alice", jobId: "job-f" }).expect(200)).body.data;
    const ex = g => exchange(g, { subject: "job-f:save" });
    await ex(grants.writeGrant).expect(200);
    users.get("alice").tokensValidAfterTime = new Date((AUTH_TIME + 1) * 1000).toUTCString();
    expect(reasonOf(await ex(grants.writeGrant).expect(403))).toBe("credential-revoked");
    expect(reasonOf(await renew(grants.observeGrant).expect(403))).toBe("credential-revoked");
  });

  it("installation-wide: every record created up to the revocation, for good; later issuance starts fresh", async () => {
    await working();
    await installationRevocations.revokeInstallation("graffiticode", T0);
    await refusedEverywhere("installation-revoked");
    expect(reasonOf(await reauthorize().expect(403))).toBe("installation-revoked");
    expect(reasonOf(await issue().expect(403))).toBe("installation-revoked");
    // Another installation's records are untouched.
    const b = (await issue({}, idt(B_MCP)).expect(200)).body.data;
    await exchange(b.writeGrant, {}, idt(B_JOBS)).expect(200);
    clock = T0 + MIN;
    const fresh = (await issue({ jobId: "job-2" }).expect(200)).body.data;
    await exchange(fresh.writeGrant, { subject: "job-2:save" }).expect(200);
    // It only moves forward.
    expect(await installationRevocations.revokeInstallation("graffiticode", T0 - DAY)).toBe(T0);
  });

  it("answers 503, never allows, when a store can't be read", async () => {
    storesDown = true;
    expect(reasonOf(await exchange(grants.writeGrant).expect(503))).toBe("revocation-unavailable");
    expect(reasonOf(await renew(grants.observeGrant).expect(503))).toBe("revocation-unavailable");
    expect(reasonOf(await issue({ jobId: "job-2" }).expect(503))).toBe("revocation-unavailable");
    expect(minted).toEqual([]);
  });
});

describe("reauthorization: POST /internal/service-job-grants/reauthorize", () => {
  let grants;
  beforeEach(async () => { grants = (await issue().expect(200)).body.data; });

  it("starts a new period from a fresh credential for the same uid, never with a write grant", async () => {
    await renew(grants.observeGrant).expect(200);
    clock = T0 + 40 * DAY;
    const out = (await reauthorize({ credential: "apikey|alice" }).expect(200)).body.data;
    expect(out.period).toBe(2);
    expect(out.periodCap).toBe(clock + PERIOD_CAP);
    expect(out.observeNotAfter).toBe(clock + OBSERVE_TERM);
    expect(out.writeGrant).toBeUndefined();
    expect(decode(out.observeGrant)).toMatchObject({ p: "service-job-observe", r: 2, q: 0, a: grants.authz });
    const rec = recordOf(grants.record);
    expect(rec.writeNotAfter).toBe(grants.writeNotAfter);
    expect(rec.issued.writeGrant).toBe(grants.writeGrant);
    expect(rec.periods["2"].source).toEqual({ kind: "api-key", id: "key-alice" });
    // Observation resumes; write authority doesn't.
    await observe(out.observeGrant).expect(200);
    expect(reasonOf(await exchange(grants.writeGrant).expect(403))).toBe("grant-expired");
    // The original issuance key still returns the original grants.
    expect((await issue().expect(200)).body.data.writeGrant).toBe(grants.writeGrant);
    // The new period answers to its own source: the old session revoked leaves it working.
    sessions.delete("sess-alice");
    await observe(out.observeGrant).expect(200);
  });

  // Owner decision 1: reauthorization asks Policy, even with a bound reference.
  it("asks Policy whether the execution is unsettled, with a reference already bound, and refuses otherwise", async () => {
    await renew(grants.observeGrant).expect(200);
    const asked = policy.unsettled.length;
    await reauthorize().expect(200);
    expect(policy.unsettled).toHaveLength(asked + 1);
    for (const [isUnsettled, status, reason] of [
      [async () => ({ state: "settled", admittedAt: ADMITTED }), 409, "execution-settled"],
      [async () => { throw new Error("down"); }, 503, "policy-unavailable"],
      [async () => ({ state: "maybe" }), 409, "execution-state-unknown"],
      [async () => ({ state: "unsettled", admittedAt: null }), 409, "admission-unknown"],
      [async () => ({ state: "mismatch" }), 409, "execution-mismatch"],
    ]) {
      policy.isUnsettled = isUnsettled;
      expect(reasonOf(await reauthorize().expect(status))).toBe(reason);
    }
    expect(recordOf(grants.record).period).toBe(2);
  });

  it("refuses another uid, a delegated credential, and any changed deadline, authorization or reference", async () => {
    await renew(grants.observeGrant).expect(200);
    expect(reasonOf(await reauthorize({ credential: "user|bob" }).expect(403))).toBe("uid-mismatch");
    expect(reasonOf(await reauthorize({ credential: "act|alice" }).expect(401))).toBe("delegated-credential");
    expect(reasonOf(await reauthorize({ authorization: authorization({ deadlineAt: T0 + 90 * MIN }) }).expect(409))).toBe("grant-request-mismatch");
    expect(reasonOf(await reauthorize({ authorization: authorization({ connectionId: "conn-9" }) }).expect(409))).toBe("grant-request-mismatch");
    expect(reasonOf(await reauthorize({ executionRef: { protocol: "command", commandId: "cmd-9" } }).expect(409))).toBe("grant-request-mismatch");
    expect(reasonOf(await reauthorize({ jobId: "job-9" }).expect(404))).toBe("unknown-issuance");
    expect(reasonOf(await reauthorize({}, idt(JOBS)).expect(403))).toBe("caller-rejected");
    expect(reasonOf(await reauthorize({}, idt(APP)).expect(403))).toBe("caller-rejected");
    expect(recordOf(grants.record).period).toBe(1);
  });

  // §9: the submission succeeds, the worker stops before its first renewal,
  // and the first observe grant expires. Fresh user authentication then has
  // Policy validate the reference, binds it and restores observation.
  it("recovers a record with no reference: Policy validates it, it is bound, observation resumes, no write grant", async () => {
    await exchange(grants.writeGrant).expect(200);
    clock = grants.observeNotAfter + MIN;
    expect(reasonOf(await renew(grants.observeGrant).expect(403))).toBe("grant-expired");
    expect(recordOf(grants.record).executionRef).toBeNull();
    const out = (await reauthorize().expect(200)).body.data;
    expect(policy.validations).toEqual([{ installation: "graffiticode", uid: "alice", authorization: authorization(), ref: COMMAND }]);
    const rec = recordOf(grants.record);
    expect([rec.executionRef, rec.admittedAt]).toEqual([COMMAND, ADMITTED]);
    expect(out.writeGrant).toBeUndefined();
    await observe(out.observeGrant).expect(200);
    clock += 17 * 60 * MIN;
    await renew(out.observeGrant).expect(200);
  });

  it("refuses to bind unless Policy answers exactly valid with an admission time", async () => {
    for (const [validateExecution, status, reason] of [
      [async () => { throw new Error("down"); }, 503, "policy-unavailable"],
      [async () => ({ valid: false }), 409, "execution-mismatch"],
      [async () => ({ state: "unknown-reference" }), 409, "execution-mismatch"],
      [async () => ({ valid: true, admittedAt: null }), 409, "admission-unknown"],
    ]) {
      policy.validateExecution = validateExecution;
      expect(reasonOf(await reauthorize().expect(status))).toBe(reason);
    }
    policy = unconfiguredPolicyReader;
    build();
    expect(reasonOf(await reauthorize().expect(503))).toBe("policy-unavailable");
    const rec = recordOf(grants.record);
    expect([rec.executionRef, rec.period]).toEqual([null, 1]);
  });
});

// Through the HTTP reader against a stand-in Policy (graffiticode#603,
// 8367ce29): renewal and reauthorization proceed only on an explicit answer.
describe("renewal and reauthorization against Policy over HTTP", () => {
  let policyServer;
  let reply;
  beforeAll(async () => {
    const express = (await import("express")).default;
    const papp = express();
    papp.use(express.json());
    papp.post("/v1/save-heads/:identity/:read", (req, res) => reply(req.params.read, res));
    await new Promise(resolve => { policyServer = papp.listen(0, "127.0.0.1", () => resolve(undefined)); });
  });
  afterAll(async () => { await new Promise(resolve => policyServer.close(resolve)); });

  let grants;
  beforeEach(async () => {
    const { createHttpPolicyReader } = await import("../service-job/policy-http.js");
    policy = createHttpPolicyReader({ policyUrl: `http://127.0.0.1:${/** @type {any} */ (policyServer.address()).port}`, idToken: async a => `idt-${a}`, timeoutMs: 300 });
    build();
    grants = (await issue().expect(200)).body.data;
  });
  const answer = (validate, unsettled) => (read, res) => (read === "validate-execution" ? validate(res) : unsettled(res));
  const data = d => res => res.status(200).json({ status: "success", error: null, data: d });
  const fail = (status, reason) => res => res.status(status).json({ status: "error", error: { reason }, data: null });
  const valid = (over = {}) => data({ valid: true, protocol: "command", commandId: "cmd-1", attempt: 1, admittedAt: ADMITTED, ...over });
  const unsettled = (over = {}) => data({ state: "unsettled", reason: "command-unsettled", protocol: "command", commandId: "cmd-1", attempt: 1, admittedAt: ADMITTED, ...over });

  it("renews on 200 unsettled, and refuses 403, 404, 5xx, a timeout, a malformed body and a null admission time", async () => {
    reply = answer(valid(), unsettled());
    const next = (await renew(grants.observeGrant).expect(200)).body.data;
    expect(next.periodCap).toBe(ADMITTED + PERIOD_CAP);
    for (const [u, status, reason] of [
      [unsettled({ state: "settled" }), 409, "execution-settled"],
      [fail(404, "execution-mismatch"), 409, "execution-mismatch"],
      [fail(403, "caller-not-permitted"), 503, "policy-unavailable"],
      [fail(500, "internal"), 503, "policy-unavailable"],
      [fail(503, "unavailable"), 503, "policy-unavailable"],
      [() => {}, 503, "policy-unavailable"],
      [res => res.status(200).send("unsettled"), 503, "policy-unavailable"],
      [unsettled({ commandId: "cmd-2" }), 503, "policy-unavailable"],
      [unsettled({ admittedAt: null }), 409, "admission-unknown"],
      [unsettled({ admittedAt: -5 }), 503, "policy-unavailable"],
      [unsettled({ admittedAt: "1765324800000" }), 503, "policy-unavailable"],
      [unsettled({ admittedAt: undefined }), 503, "policy-unavailable"],
    ]) {
      reply = answer(valid(), u);
      expect(reasonOf(await renew(next.observeGrant).expect(status))).toBe(reason);
    }
    expect(recordOf(grants.record).seq).toBe(1);
  });

  it("binds only on 200 valid: true with an admission time, and refuses 403, 404, 5xx, a timeout, a malformed body and null", async () => {
    for (const [v, status, reason] of [
      [fail(403, "execution-mismatch"), 409, "execution-mismatch"],
      [fail(403, "bad-request"), 503, "policy-unavailable"],
      [fail(404, "execution-mismatch"), 503, "policy-unavailable"],
      [fail(500, "internal"), 503, "policy-unavailable"],
      [() => {}, 503, "policy-unavailable"],
      [res => res.status(200).send("{"), 503, "policy-unavailable"],
      [valid({ protocol: "legacy", invocationId: "cmd-1" }), 503, "policy-unavailable"],
      [valid({ admittedAt: null }), 409, "admission-unknown"],
      [valid({ admittedAt: 0 }), 503, "policy-unavailable"],
      [valid({ admittedAt: 1.5 }), 503, "policy-unavailable"],
      [valid({ admittedAt: {} }), 503, "policy-unavailable"],
    ]) {
      reply = answer(v, unsettled());
      expect(reasonOf(await renew(grants.observeGrant).expect(status))).toBe(reason);
      expect(reasonOf(await reauthorize().expect(status))).toBe(reason);
    }
    const rec = recordOf(grants.record);
    expect([rec.executionRef, rec.period, rec.seq]).toEqual([null, 1, 0]);
    reply = answer(valid(), unsettled());
    expect((await reauthorize().expect(200)).body.data.period).toBe(2);
  });

  it("caps an adopted, older execution from the admittedAt Policy reports", async () => {
    const admittedAt = T0 - 25 * DAY;
    reply = answer(valid({ admittedAt }), unsettled({ admittedAt }));
    const next = (await renew(grants.observeGrant).expect(200)).body.data;
    expect(next.periodCap).toBe(admittedAt + PERIOD_CAP);
    expect(next.periodCap).toBeLessThan(T0 + PERIOD_CAP);
    expect(next.observeNotAfter).toBe(T0 + OBSERVE_TERM);
  });
});
