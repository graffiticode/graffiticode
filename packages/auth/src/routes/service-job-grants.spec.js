// M1/W6 service-job grants (docs/m1-w6-service-worker-design.md §4, §9 Auth):
// issuance, the exchange, renewal, reauthorization, revocation and the
// execution-reference binding, through the internal router with a memory
// issuance store, a fake Policy reader and a fake clock.
import { createHmac } from "node:crypto";
import request from "supertest";
import { UnauthenticatedError } from "@graffiticode/common/errors";
import { createHttpApp } from "@graffiticode/common/http";
import { createCallerIdentity } from "@graffiticode/common/caller";
import { signActAsGrant, signActAsGrantV2 } from "@graffiticode/common/act-as";
import { parseInstallationRegistry, registryCallers } from "@graffiticode/common/installations";
import { loadInstallationCredentials } from "@graffiticode/common/installation-auth";
import { canonicalDigest } from "@graffiticode/common/canonical";
import { buildInternalRouter } from "./internal.js";
import { createPseudonymizer } from "../act-as-config.js";
import { buildServiceJobConfig } from "../service-job/config.js";
import { createMemoryIssuanceStore } from "../storage/service-job-grants.js";
import { signServiceJobGrant } from "../service-job/grant.js";
import { OBSERVE_TERM, PERIOD_CAP, TOKEN_LIFE, WRITE_GRACE } from "../service-job/service.js";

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
const T0 = Date.UTC(2026, 11, 10);
const D = c => c.repeat(64);

const registry = parseInstallationRegistry({
  revision: 4,
  installations: [
    {
      id: "graffiticode",
      callers: {
        api: { [APP]: { role: "frontend" }, [MCP]: { role: "frontend" }, [JOBS]: { role: "frontend", serviceRuntime: true } },
        actAs: { [CONSOLE]: { role: "console" }, [JOBS]: { role: "service-job" } },
      },
      itemAuthority: { url: "https://console.example/a", audience: "https://console.example" },
      actAsSecret: "act-as-grant-secret:1",
      internalKey: "auth-internal-api-key:2",
    },
    {
      id: "artcompiler",
      callers: { api: { [B_MCP]: { role: "frontend" } }, actAs: { [B_JOBS]: { role: "service-job" } } },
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

// The user's credential, as auth's verifyToken answers it: "user|<uid>" is
// the user's own, "apikey|<uid>" one exchanged from their own API key,
// "act|<uid>" a delegated token, "bad" invalid, "down" an outage.
const verifyToken = async ({ token }) => {
  const [kind, uid] = String(token).split("|");
  if (kind === "user") return { uid };
  if (kind === "apikey") return { uid, apiKey: true };
  if (kind === "act") return { uid, act: { sub: CONSOLE, purpose: "generation" } };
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

let clock;
let store;
let audits;
let minted;
let policy;
let app;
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
  const serviceJob = buildServiceJobConfig(
    { SERVICE_JOB_GRANT_KEY: key, AUDIT_PSEUDONYM_SECRET: "p".repeat(16) },
    { verifyIdToken, installations: { registry, credentials }, authService, store, policy, audit: r => audits.push(r), now: () => clock },
  );
  app = createHttpApp(a => a.use("/internal", buildInternalRouter({ actAs, serviceJob, authService })));
};

beforeEach(() => {
  clock = T0;
  store = createMemoryIssuanceStore();
  audits = [];
  minted = [];
  policy = {
    validations: [],
    unsettled: [],
    validateExecution: async args => { policy.validations.push(args); return { valid: true }; },
    isUnsettled: async args => { policy.unsettled.push(args); return { state: "unsettled" }; },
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
/** @param {string} grant @param {any} [executionRef] @param {string} [identity] */
const renew = (grant, executionRef = COMMAND, identity = idt(JOBS)) => post("/service-job-grants/renew", { grant, executionRef }, identity);
const reauthorize = (over = {}, identity = idt(MCP)) => post("/service-job-grants/reauthorize", {
  credential: "user|alice", jobId: "job-1", stepId: "save", authorization: authorization(), executionRef: COMMAND, ...over,
}, identity);
const decode = grant => {
  const [payload] = grant.slice("svc-grant.v1.".length).split(".");
  return JSON.parse(Buffer.from(payload, "base64url").toString());
};

describe("issuance: POST /internal/service-job-grants", () => {
  it("issues both grants for the uid the user's own credential proves, bound to the job step and save authorization", async () => {
    const res = await issue().expect(200);
    const out = res.body.data;
    expect(out.authz).toBe(canonicalDigest(authorization()));
    expect(out.writeNotAfter).toBe(T0 + 60 * MIN + WRITE_GRACE);
    expect(out.observeNotAfter).toBe(T0 + OBSERVE_TERM);
    expect(decode(out.writeGrant)).toMatchObject({ p: "service-job", i: "graffiticode", u: "alice", s: "job-1:save", a: out.authz, r: 1, q: 0, n: out.writeNotAfter });
    expect(decode(out.observeGrant)).toMatchObject({ p: "service-job-observe", u: "alice", n: out.observeNotAfter });
    expect(audits).toEqual([expect.objectContaining({ event: "service-job-grant-issue", outcome: "allowed", caller: MCP, installation: "graffiticode", repeat: false })]);
    expect(JSON.stringify(audits)).not.toContain("alice");
    expect(JSON.stringify(audits)).not.toContain("svc-grant");
  });

  it("names no uid of the caller's: a uid in the body is ignored", async () => {
    const res = await issue({ uid: "mallory" }).expect(200);
    expect(decode(res.body.data.writeGrant).u).toBe("alice");
  });

  it("accepts a token exchanged from the user's own API key", async () => {
    const res = await issue({ credential: "apikey|alice" }).expect(200);
    expect(decode(res.body.data.writeGrant).u).toBe("alice");
  });

  it("refuses delegated, invalid and revoked credentials, and answers 503 for an outage", async () => {
    expect(reasonOf(await issue({ credential: "act|alice" }).expect(401))).toBe("delegated-credential");
    expect(reasonOf(await issue({ credential: "bad" }).expect(401))).toBe("credential-rejected");
    expect(reasonOf(await issue({ credential: "revoked|alice" }).expect(401))).toBe("credential-rejected");
    expect(reasonOf(await issue({ credential: "down|alice" }).expect(503))).toBe("credential-unavailable");
    expect(reasonOf(await issue({ credential: undefined }).expect(400))).toBe("bad-request");
    expect(store.records.size).toBe(0);
  });

  it("is called only by a registered frontend that isn't a service runtime", async () => {
    expect(reasonOf(await issue({}, idt(JOBS)).expect(403))).toBe("caller-rejected");
    expect(reasonOf(await issue({}, idt(CONSOLE)).expect(403))).toBe("caller-rejected");
    expect(reasonOf(await issue({}, idt(SA("stranger"))).expect(403))).toBe("caller-rejected");
    expect(reasonOf(await issue({}, null).expect(401))).toBe("caller-rejected");
    expect(store.records.size).toBe(0);
  });

  it("refuses a save authorization other than one learnosity.write-items with maxOperations 1, and an out-of-range deadline", async () => {
    for (const bad of [
      authorization({ action: "learnosity.delete-items" }), authorization({ maxOperations: 2 }),
      { ...authorization(), extra: 1 }, authorization({ inputDigest: "x" }), authorization({ deadlineAt: "soon" }),
    ]) {
      expect(reasonOf(await issue({ authorization: bad }).expect(400))).toBe("bad-request");
    }
    expect(reasonOf(await issue({ authorization: authorization({ deadlineAt: T0 }) }).expect(400))).toBe("bad-deadline");
    expect(reasonOf(await issue({ authorization: authorization({ deadlineAt: T0 + 8 * 24 * 60 * MIN }) }).expect(400))).toBe("bad-deadline");
    expect(reasonOf(await issue({ jobId: "job:1" }).expect(400))).toBe("bad-request");
  });

  it("returns the stored grants for a repeated key, even once expired, and refuses any changed field", async () => {
    const first = (await issue().expect(200)).body.data;
    clock = T0 + 30 * MIN;
    expect((await issue().expect(200)).body.data).toEqual(first);
    clock = T0 + 2 * OBSERVE_TERM;
    expect((await issue({ authorization: authorization() }).expect(400)).body.error.message).toBe("bad-deadline");
    clock = T0 + 30 * MIN;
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
    expect(store.records.size).toBe(1);
    expect(audits.filter(a => a.reason === "grant-request-mismatch")).toHaveLength(7);
  });

  it("keys records by installation: another installation's frontend gets its own", async () => {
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
    expect(() => buildServiceJobConfig(env("short"), { verifyIdToken, installations: { registry, credentials }, authService, store })).toThrow(/at least 32/);
    expect(() => buildServiceJobConfig(env(ACT_AS_SECRET), { verifyIdToken, installations: { registry, credentials }, authService, store })).toThrow(/not be an act-as grant secret/);
    expect(() => buildServiceJobConfig({ ...env(KEY.toLowerCase()), ACT_AS_GRANT_SECRET: KEY.toLowerCase() }, { verifyIdToken, installations: { registry, credentials }, authService, store })).toThrow(/not be an act-as grant secret/);
  });
});

describe("the exchange: POST /internal/act-as for the service-job purposes", () => {
  let grants;
  beforeEach(async () => { grants = (await issue().expect(200)).body.data; audits = []; });

  it("issues the service-job worker a token carrying act.authz, expiring at min(5 minutes, the grant)", async () => {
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
    await exchange(grants.observeGrant, { purpose: "service-job-observe" }).expect(200);
    expect(minted[2].additionalClaims.act.purpose).toBe("service-job-observe");
  });

  it("refuses an expired grant, and a grant for another purpose, uid or subject", async () => {
    expect(reasonOf(await exchange(grants.observeGrant).expect(403))).toBe("grant-wrong-purpose");
    expect(reasonOf(await exchange(grants.writeGrant, { purpose: "service-job-observe" }).expect(403))).toBe("grant-wrong-purpose");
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

describe("renewal: POST /internal/service-job-grants/renew", () => {
  let grants;
  beforeEach(async () => { grants = (await issue().expect(200)).body.data; audits = []; });

  it("issues the next observe grant while Policy reports the execution unsettled, binding the reference once", async () => {
    clock = T0 + 17 * 60 * MIN;
    const res = await renew(grants.observeGrant).expect(200);
    const next = res.body.data;
    expect(next.seq).toBe(1);
    expect(next.observeNotAfter).toBe(clock + OBSERVE_TERM);
    expect(decode(next.observeGrant)).toMatchObject({ p: "service-job-observe", q: 1, r: 1, a: grants.authz, u: "alice", s: "job-1:save" });
    expect(policy.validations).toHaveLength(1);
    expect(policy.validations[0]).toEqual({ installation: "graffiticode", uid: "alice", authorization: authorization(), ref: COMMAND });
    expect(policy.unsettled).toEqual([{ installation: "graffiticode", uid: "alice", authorization: authorization(), ref: COMMAND }]);
    expect(store.records.get(next.record).executionRef).toEqual(COMMAND);
    clock += 17 * 60 * MIN;
    await renew(next.observeGrant).expect(200);
    expect(policy.validations).toHaveLength(1);
    await exchange(next.observeGrant, { purpose: "service-job-observe" }).expect(200);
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
    policy.isUnsettled = async () => ({ state: "settled" });
    expect(reasonOf(await renew(grants.observeGrant).expect(409))).toBe("execution-settled");
  });

  // Owner requirement (2026-12-10): renewal refuses whenever Policy can't
  // establish that the execution is unsettled.
  it("refuses unless Policy answers exactly unsettled: unreachable, unconfigured, unknown or any other answer", async () => {
    const cases = [
      [async () => { throw new Error("ECONNREFUSED"); }, 503, "policy-unavailable"],
      [async () => ({ state: "unknown" }), 409, "execution-state-unknown"],
      [async () => ({ state: "UNSETTLED" }), 409, "execution-state-unknown"],
      [async () => ({ unsettled: true }), 409, "execution-state-unknown"],
      [async () => true, 409, "execution-state-unknown"],
      [async () => null, 409, "execution-state-unknown"],
      [async () => undefined, 409, "execution-state-unknown"],
    ];
    for (const [isUnsettled, status, reason] of cases) {
      policy.isUnsettled = isUnsettled;
      expect(reasonOf(await renew(grants.observeGrant).expect(status))).toBe(reason);
    }
    const { unconfiguredPolicyReader } = await import("../service-job/policy-reader.js");
    policy = unconfiguredPolicyReader;
    build();
    expect(reasonOf(await renew(grants.observeGrant).expect(503))).toBe("policy-unavailable");
    expect(Object.values(Object.fromEntries(store.records))[0].seq).toBe(0);
  });

  it("refuses to bind a reference unless Policy answers exactly valid, and binds nothing", async () => {
    const cases = [
      [async () => { throw new Error("timeout"); }, 503, "policy-unavailable"],
      [async () => ({ valid: false }), 409, "execution-mismatch"],
      [async () => ({ valid: "true" }), 409, "execution-mismatch"],
      [async () => ({}), 409, "execution-mismatch"],
      [async () => null, 409, "execution-mismatch"],
    ];
    for (const [validateExecution, status, reason] of cases) {
      policy.validateExecution = validateExecution;
      expect(reasonOf(await renew(grants.observeGrant).expect(status))).toBe(reason);
    }
    expect(store.records.get(grants.record).executionRef).toBeNull();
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
    policy.validateExecution = async () => { waiting += 1; if (waiting === 2) release(); await gate; return { valid: true }; };
    const [a, b] = await Promise.all([
      renew(grants.observeGrant, { protocol: "command", commandId: "cmd-1" }),
      renew(grants.observeGrant, { protocol: "legacy", invocationId: "inv-1" }),
    ]);
    const statuses = [a.status, b.status].sort();
    expect(statuses).toEqual([200, 409]);
    expect([a, b].find(r => r.status === 409).body.error.message).toBe("grant-request-mismatch");
    const bound = store.records.get(grants.record).executionRef;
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

  it("clips every grant to the period's cap, stops at it, and a token never outlives it", async () => {
    let g = grants.observeGrant;
    let last;
    // The worker renews when a third of the term remains, until the cap.
    for (let n = 1; T0 + n * (2 * OBSERVE_TERM / 3) < T0 + PERIOD_CAP; n += 1) {
      clock = T0 + n * (2 * OBSERVE_TERM / 3);
      last = (await renew(g).expect(200)).body.data;
      expect(last.observeNotAfter).toBe(Math.min(clock + OBSERVE_TERM, T0 + PERIOD_CAP));
      g = last.observeGrant;
    }
    clock = T0 + PERIOD_CAP - 60 * MIN;
    expect(reasonOf(await renew(g).expect(409))).toBe("observation-expired");
    expect(last.observeNotAfter).toBe(T0 + PERIOD_CAP);
    clock = T0 + PERIOD_CAP - 2 * MIN;
    await exchange(g, { purpose: "service-job-observe" }).expect(200);
    expect(minted.at(-1).expiresAt).toBe(T0 + PERIOD_CAP);
    clock = T0 + PERIOD_CAP;
    expect(reasonOf(await exchange(g, { purpose: "service-job-observe" }).expect(403))).toBe("grant-expired");
  });
});

describe("revocation", () => {
  let grants;
  beforeEach(async () => { grants = (await issue().expect(200)).body.data; });
  const revoke = (over = {}, identity = idt(MCP)) => post("/service-job-grants/revoke", { credential: "user|alice", jobId: "job-1", stepId: "save", ...over }, identity);

  it("is refused at the next exchange and the next renewal", async () => {
    await exchange(grants.writeGrant).expect(200);
    await revoke().expect(200);
    expect(reasonOf(await exchange(grants.writeGrant).expect(403))).toBe("revoked");
    expect(reasonOf(await exchange(grants.observeGrant, { purpose: "service-job-observe" }).expect(403))).toBe("revoked");
    expect(reasonOf(await renew(grants.observeGrant).expect(403))).toBe("revoked");
    expect(reasonOf(await reauthorize().expect(403))).toBe("revoked");
    // The original key still answers, but the grants are revoked.
    await issue().expect(200);
    expect(reasonOf(await exchange(grants.writeGrant).expect(403))).toBe("revoked");
  });

  it("only by the record's own user, and idempotently", async () => {
    expect(reasonOf(await revoke({ credential: "user|bob" }).expect(403))).toBe("uid-mismatch");
    expect(reasonOf(await revoke({ credential: "act|alice" }).expect(401))).toBe("delegated-credential");
    const a = (await revoke().expect(200)).body.data;
    clock += MIN;
    expect((await revoke().expect(200)).body.data).toEqual(a);
    expect(reasonOf(await revoke({ jobId: "job-2" }).expect(404))).toBe("unknown-issuance");
  });

  it("takes effect while a renewal waits on Policy", async () => {
    policy.isUnsettled = async () => { await revoke().expect(200); return { state: "unsettled" }; };
    expect(reasonOf(await renew(grants.observeGrant).expect(403))).toBe("revoked");
  });
});

describe("reauthorization: POST /internal/service-job-grants/reauthorize", () => {
  let grants;
  beforeEach(async () => { grants = (await issue().expect(200)).body.data; });

  it("starts a new period from a fresh credential for the same uid, never with a write grant", async () => {
    await renew(grants.observeGrant).expect(200);
    clock = T0 + 40 * 24 * 60 * MIN;
    const res = await reauthorize().expect(200);
    const out = res.body.data;
    expect(out.period).toBe(2);
    expect(out.periodCap).toBe(clock + PERIOD_CAP);
    expect(out.observeNotAfter).toBe(clock + OBSERVE_TERM);
    expect(out.writeGrant).toBeUndefined();
    expect(decode(out.observeGrant)).toMatchObject({ p: "service-job-observe", r: 2, q: 0, a: grants.authz });
    const rec = store.records.get(grants.record);
    expect(rec.writeNotAfter).toBe(grants.writeNotAfter);
    expect(rec.issued.writeGrant).toBe(grants.writeGrant);
    // Observation resumes; write authority doesn't.
    await exchange(out.observeGrant, { purpose: "service-job-observe" }).expect(200);
    expect(reasonOf(await exchange(grants.writeGrant).expect(403))).toBe("grant-expired");
    // The original issuance key still returns the original grants.
    expect((await issue({ authorization: authorization() }).expect(400)).body.error.message).toBe("bad-deadline");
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
    expect(store.records.get(grants.record).period).toBe(1);
  });

  // §9: the submission succeeds, the worker stops before its first renewal,
  // and the first observe grant expires. Fresh user authentication then has
  // Policy validate the reference, binds it and restores observation.
  it("recovers a record with no reference: Policy validates it, it is bound, observation resumes, no write grant", async () => {
    await exchange(grants.writeGrant).expect(200);
    clock = grants.observeNotAfter + MIN;
    expect(reasonOf(await renew(grants.observeGrant).expect(403))).toBe("grant-expired");
    expect(store.records.get(grants.record).executionRef).toBeNull();
    const out = (await reauthorize().expect(200)).body.data;
    expect(policy.validations).toEqual([{ installation: "graffiticode", uid: "alice", authorization: authorization(), ref: COMMAND }]);
    expect(store.records.get(grants.record).executionRef).toEqual(COMMAND);
    expect(out.writeGrant).toBeUndefined();
    clock += 17 * 60 * MIN;
    await renew(out.observeGrant).expect(200);
  });

  it("refuses to bind unless Policy answers exactly valid", async () => {
    for (const [validateExecution, status, reason] of [
      [async () => { throw new Error("down"); }, 503, "policy-unavailable"],
      [async () => ({ valid: false }), 409, "execution-mismatch"],
      [async () => ({ state: "unknown-reference" }), 409, "execution-mismatch"],
    ]) {
      policy.validateExecution = validateExecution;
      expect(reasonOf(await reauthorize().expect(status))).toBe(reason);
    }
    const { unconfiguredPolicyReader } = await import("../service-job/policy-reader.js");
    policy = unconfiguredPolicyReader;
    build();
    expect(reasonOf(await reauthorize().expect(503))).toBe("policy-unavailable");
    const rec = store.records.get(grants.record);
    expect(rec.executionRef).toBeNull();
    expect(rec.period).toBe(1);
  });
});

// Through the HTTP reader against a stand-in Policy (graffiticode#603):
// renewal and reauthorization proceed only on an explicit answer.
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
  const VALID = data({ valid: true, protocol: "command", commandId: "cmd-1", attempt: 1 });
  const UNSETTLED = data({ state: "unsettled", reason: "command-unsettled", protocol: "command", commandId: "cmd-1", attempt: 1 });

  it("renews on 200 unsettled, and refuses 403, 404, 5xx, a timeout and a malformed body", async () => {
    reply = answer(VALID, UNSETTLED);
    const next = (await renew(grants.observeGrant).expect(200)).body.data;
    for (const [unsettled, status, reason] of [
      [data({ state: "settled", protocol: "command", commandId: "cmd-1" }), 409, "execution-settled"],
      [fail(404, "execution-mismatch"), 409, "execution-mismatch"],
      [fail(403, "caller-not-permitted"), 503, "policy-unavailable"],
      [fail(500, "internal"), 503, "policy-unavailable"],
      [fail(503, "unavailable"), 503, "policy-unavailable"],
      [() => {}, 503, "policy-unavailable"],
      [res => res.status(200).send("unsettled"), 503, "policy-unavailable"],
      [data({ state: "unsettled", protocol: "command", commandId: "cmd-2" }), 503, "policy-unavailable"],
    ]) {
      reply = answer(VALID, unsettled);
      expect(reasonOf(await renew(next.observeGrant).expect(status))).toBe(reason);
    }
    expect(store.records.get(grants.record).seq).toBe(1);
  });

  it("binds only on 200 valid: true, and refuses 403, 404, 5xx, a timeout and a malformed body", async () => {
    for (const [validate, status, reason] of [
      [fail(403, "execution-mismatch"), 409, "execution-mismatch"],
      [fail(403, "bad-request"), 503, "policy-unavailable"],
      [fail(404, "execution-mismatch"), 503, "policy-unavailable"],
      [fail(500, "internal"), 503, "policy-unavailable"],
      [() => {}, 503, "policy-unavailable"],
      [res => res.status(200).send("{"), 503, "policy-unavailable"],
      [data({ valid: true, protocol: "legacy", invocationId: "cmd-1" }), 503, "policy-unavailable"],
    ]) {
      reply = answer(validate, UNSETTLED);
      expect(reasonOf(await renew(grants.observeGrant).expect(status))).toBe(reason);
      expect(reasonOf(await reauthorize().expect(status))).toBe(reason);
    }
    const rec = store.records.get(grants.record);
    expect(rec.executionRef).toBeNull();
    expect([rec.period, rec.seq]).toEqual([1, 0]);
    reply = answer(VALID, UNSETTLED);
    expect((await reauthorize().expect(200)).body.data.period).toBe(2);
  });
});
