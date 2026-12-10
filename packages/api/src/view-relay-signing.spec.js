// I4/I6, browser edits: a preview's recompile after an edit, as the owning
// frontend's attesting relay sends it (graffiticode-app core
// lib/attested-view.ts attestedCompile: the View's { id, data[, generation] },
// the user's token as Authorization, the frontend's X-Caller-Identity),
// through the real api app, strict (three installations registered), to a
// fake L0176 and a real Policy. What L0176 receives decides its signing
// (I3p, preview-context.js): it opens a system session only for a verified
// gateway's compile, and Policy then decides from the forwarded preview
// context, so:
//   - Graffiticode's frontend: the gateway identity and Graffiticode's
//     context, which Policy allows a system session;
//   - another installation's frontend: its own context, which Policy refuses
//     (`no-system-connection`): it is never signed as Graffiticode's;
//   - no frontend identity (the browser itself): no gateway identity and no
//     context, so L0176 opens no system session at all.
// In every case the user's authorization reaches the compile unchanged.
import request from "supertest";
import { generateKeyPair, exportJWK } from "jose";
import { GRAFFITICODE, parseInstallationRegistry } from "@graffiticode/common/installations";
import {
  createPolicy, createPolicyApp, createLocalSigner, createMemoryConnectionStore, createMemoryInvocationStore,
  createMemoryPublicationStore, createProtectedSwitch, createInstallations, verifyToken,
} from "@graffiticode/policy";
import { createApp } from "./app.js";
import { API_AUDIENCE } from "./installation.js";
import { PREVIEW_CONTEXT_HEADER } from "./preview-context.js";
import { createStorers } from "./storage/index.js";
import { clearFirestore } from "./testing/firestore.js";
import { startLangApp } from "./testing/lang.js";
import http from "node:http";
import { listenForTest } from "./testing/listen.js";

const SA = name => `${name}@example.iam.gserviceaccount.com`;
const entry = id => ({
  id,
  callers: { api: { [SA(`${id}-frontend`)]: { role: "frontend" } }, policy: { [SA(`${id}-console`)]: { role: "console" } } },
  itemAuthority: { url: `https://console.${id}.example/item-authority`, audience: `https://console.${id}.example` },
  actAsSecret: `${id}-act-as:1`,
  internalKey: `${id}-internal-key:1`,
});
const REGISTRY = parseInstallationRegistry({ revision: 2, installations: [entry(GRAFFITICODE), entry("alpha"), entry("beta")] });

// A fake Google verifier: a frontend's token is its email, for the api's audience.
// eslint-disable-next-line camelcase -- Google's claim name
const verifyIdToken = async (token, audience) => ({ email: token, email_verified: audience === API_AUDIENCE });
const validateToken = async token => {
  if (!String(token).startsWith("user:")) throw new Error("bad user token");
  return { uid: String(token).slice(5) };
};

const l0176 = text => ({ lang: "0176", code: { 1: { tag: "STR", elts: [text] }, 2: { tag: "EXPRS", elts: [1] }, root: 2 } });
const TASK = l0176("relayed");
const PREVIEW = { data: { type: "questions", data: { questions: [] } }, errors: [], cache: false };
const GATEWAY = "id-token-for-urn:graffiticode:0176";

let policyServer;
let policyBase;
let jwks;
let langApp;
let taskStorer;
const saved = { policy: process.env.POLICY_URL, l0176: process.env.BASE_URL_L0176, lenient: process.env.INSTALLATION_IDENTITY_LENIENT };

beforeAll(async () => {
  const pair = await generateKeyPair("ES256", { extractable: true });
  const signer = await createLocalSigner({ privateJwk: await exportJWK(pair.privateKey), kid: "k1" });
  jwks = { keys: [{ ...(await exportJWK(pair.publicKey)), kid: "k1", alg: "ES256", use: "sig" }] };
  const installations = createInstallations(REGISTRY);
  const policy = createPolicy({
    signer,
    jwks,
    protectedSwitch: createProtectedSwitch({ readFlag: async () => ({ enabled: true }) }),
    connections: createMemoryConnectionStore([{ connectionId: "conn-sys", ownerUid: "0xsystem", backend: "learnosity", status: "active" }]),
    invocations: createMemoryInvocationStore(),
    publications: createMemoryPublicationStore(),
    systemConnections: { learnosity: "conn-sys" },
    installations,
    audit: async () => {},
  });
  const app = createPolicyApp({
    policy,
    manager: null,
    // The api is Policy's gateway; L0176, its compiler for 0176.
    identifyCaller: async req => (req.get("X-Test-Caller") === "l0176" ? { role: "compiler", lang: "0176", email: SA("l0176") } : { role: "gateway", email: SA("api") }),
    verifyUser: async () => null,
    publicJwks: { keys: [] },
    audit: async () => {},
    installations,
  });
  policyServer = http.createServer(app);
  policyBase = await listenForTest(policyServer);
});

afterAll(async () => {
  policyServer.close();
  for (const [name, value] of [["POLICY_URL", saved.policy], ["BASE_URL_L0176", saved.l0176], ["INSTALLATION_IDENTITY_LENIENT", saved.lenient]]) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

beforeEach(async () => {
  await clearFirestore();
  langApp = await startLangApp();
  process.env.BASE_URL_L0176 = langApp.url;
  process.env.POLICY_URL = policyBase;
  delete process.env.INSTALLATION_IDENTITY_LENIENT;
  langApp.setData(TASK.code, PREVIEW);
  ({ taskStorer } = createStorers());
});

afterEach(async () => {
  await langApp.cleanUp();
});

const strictApp = () => createApp(/** @type {any} */ ({
  validateToken,
  verifyIdToken,
  installationRegistry: REGISTRY,
  callerIdToken: async audience => `id-token-for-${audience}`,
  policyIdToken: async () => "api-policy-id-token",
  signingLimiter: { charge: async () => {} },
}));

// The relay's recompile (attestedCompile), as `frontend`'s server sends it, or
// the browser's own, with no identity.
const recompile = (frontend, id) => {
  const req = request(strictApp()).post("/compile")
    .set("Authorization", "user:alice")
    .set("x-graffiticode-storage-type", "persistent")
    .send({ id, data: {} });
  return frontend ? req.set("X-Caller-Identity", SA(frontend)) : req;
};

// L0176's request to Policy, as the kernel sends it once it opens a system
// session: the preview context it was handed, forwarded unread.
const previewSession = context => fetch(`${policyBase}/v1/preview-session`, {
  method: "POST",
  headers: { "Content-Type": "application/json", "X-Test-Caller": "l0176", ...(context ? { [PREVIEW_CONTEXT_HEADER]: context } : {}) },
  body: JSON.stringify({ lang: "0176" }),
}).then(r => /** @type {Promise<any>} */ (r.json()));

describe("a preview's recompile through the owning frontend's relay, strict", () => {
  it("through Graffiticode's frontend: L0176 gets the gateway identity and Graffiticode's context, which Policy allows", async () => {
    const id = await taskStorer.create({ task: TASK });
    await recompile("graffiticode-frontend", id).expect(200);
    const [received] = langApp.received();
    expect(received.headers["x-caller-identity"]).toBe(GATEWAY);
    const context = received.headers[PREVIEW_CONTEXT_HEADER.toLowerCase()];
    expect(typeof context).toBe("string");
    expect((await verifyToken(jwks, "previewContext", context)).claims.ins).toBeUndefined();
    expect((await previewSession(context)).data.allowed).toEqual(["init"]);
    // The user's authorization reaches the compile unchanged.
    expect(received.body.auth).toBe("user:alice");
  });

  it("through another installation's frontend: its own context, which Policy refuses: never signed as Graffiticode's", async () => {
    const id = await taskStorer.create({ task: TASK });
    await recompile("alpha-frontend", id).expect(200);
    const [received] = langApp.received();
    const context = received.headers[PREVIEW_CONTEXT_HEADER.toLowerCase()];
    expect(typeof context).toBe("string");
    expect((await verifyToken(jwks, "previewContext", context)).claims.ins).toBe("alpha");
    expect((await previewSession(context)).error).toMatchObject({ reason: "no-system-connection" });
    // Nor can it be read as Graffiticode's without its context.
    expect((await previewSession(null)).error).toMatchObject({ reason: "preview-context-missing" });
    expect(received.body.auth).toBe("user:alice");
  });

  it("from the browser itself, with no frontend identity: no gateway identity and no context, so no system session", async () => {
    const id = await taskStorer.create({ task: TASK });
    await recompile(null, id).expect(200);
    const [received] = langApp.received();
    expect(received.headers["x-caller-identity"]).toBeUndefined();
    expect(received.headers[PREVIEW_CONTEXT_HEADER.toLowerCase()]).toBeUndefined();
    expect(received.body.auth).toBe("user:alice");
  });

  it("refuses an identity no installation registers, before anything is compiled", async () => {
    const id = await taskStorer.create({ task: TASK });
    await recompile("stranger-frontend", id).expect(401);
    expect(langApp.received()).toEqual([]);
  });
});
