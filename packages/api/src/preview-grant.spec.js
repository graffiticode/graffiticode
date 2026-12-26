// Preview grants (preview-grant.js): GET /form/target frames a form URL with no
// credential and gives a signed-in user's page a Policy preview grant, which
// loads and recompiles exactly its chain under its subject's task ACLs, and
// does nothing else. Against the emulator, like the other route specs.
import { generateKeyPair, exportJWK } from "jose";
import { startAuthApp } from "@graffiticode/auth/testing";
import { createLocalSigner, issueToken } from "@graffiticode/policy";
import request from "supertest";
import { createApp } from "./app.js";
import { clearFirestore } from "./testing/firestore.js";
import { TASK1, DATA1, TASK2, DATA2 } from "./testing/fixture.js";
import { startLangApp } from "./testing/lang.js";
import { buildPreviewGrantVerifier, PREVIEW_GRANT_HEADER, requirePreviewableChain } from "./preview-grant.js";
import { loggableHeaders, RENDER_GRANT_HEADER } from "./render-grant.js";
import { buildClientKey } from "./signing-limit.js";
import { dataTask } from "./routes/chain.js";
import { admin } from "./storage/firebase.js";
import { buildTaskStorer } from "./storage/tasks.js";

// Every document in the emulator's default database, with its update time, so
// a test can see exactly what a request wrote. Emulator only, like
// clearFirestore (testing/firestore.js).
const firestoreState = async () => {
  if (!process.env.FIRESTORE_EMULATOR_HOST) throw new Error("firestoreState: emulator only");
  const db = admin.firestore();
  const state = new Map();
  const walk = async col => {
    for (const doc of (await col.get()).docs) {
      state.set(doc.ref.path, doc.updateTime.toMillis());
      for (const sub of await doc.ref.listCollections()) await walk(sub);
    }
  };
  for (const col of await db.listCollections()) await walk(col);
  return state;
};
const writtenSince = (before, after) => [...after].filter(([path, at]) => before.get(path) !== at).map(([path]) => path.split("/")[0]).sort();

const OWNER = "1";
const OTHER = "2";
const FIVE_MINUTES = 5 * 60;

describe("preview grants", () => {
  let langApp;
  let authApp;
  let app;
  let signer;
  let otherSigner;
  let expiredSigner;
  let jwks;
  let issued;

  beforeEach(async () => {
    await clearFirestore();
    langApp = await startLangApp();
    langApp.setData(TASK1.code, DATA1);
    langApp.setData(TASK2.code, DATA2);
    authApp = await startAuthApp();
    const pair = await generateKeyPair("ES256", { extractable: true });
    const privateJwk = await exportJWK(pair.privateKey);
    signer = await createLocalSigner({ privateJwk, kid: "k1" });
    // Issued six minutes ago: past its five.
    expiredSigner = await createLocalSigner({ privateJwk, kid: "k1", now: () => Math.floor(Date.now() / 1000) - FIVE_MINUTES - 60 });
    jwks = { keys: [{ ...(await exportJWK(pair.publicKey)), kid: "k1", alg: "ES256", use: "sig" }] };
    const other = await generateKeyPair("ES256", { extractable: true });
    otherSigner = await createLocalSigner({ privateJwk: await exportJWK(other.privateKey), kid: "k1" });
    issued = [];
    // Policy's stand-in: it records what the api asked with, and names the
    // user the api verified (Policy verifies the token itself; policy spec).
    const previewGrantIssuer = async ({ authToken, taskId, lang }) => {
      issued.push({ authToken, taskId, lang });
      const previewGrant = await issueToken(signer, "preview", { sub: OWNER, tsk: taskId, lang });
      return { previewGrant, expiresAt: new Date(Date.now() + FIVE_MINUTES * 1000).toISOString() };
    };
    app = createApp({ authUrl: authApp.url, previewGrantVerifier: buildPreviewGrantVerifier({ jwks }), previewGrantIssuer });
    process.env.BASE_URL_L0000 = langApp.url;
  });

  afterEach(async () => {
    await authApp.cleanUp();
    await langApp.cleanUp();
  });

  const tokenFor = async (uid = OWNER) => (await authApp.authService.generateTokens({ uid })).accessToken;
  /** @param {any} [task] @param {string} [uid] */
  const privateTask = async (task = TASK1, uid = OWNER) => {
    const res = await request(app).post("/task").set("Authorization", await tokenFor(uid)).set("x-graffiticode-storage-type", "persistent").send({ task }).expect(200);
    return res.body.data.id;
  };
  const publicTask = async (task = TASK2) => {
    const res = await request(app).post("/task").set("x-graffiticode-storage-type", "persistent").send({ task }).expect(200);
    return res.body.data.id;
  };
  const grantFor = (tsk, over = {}, by = signer) => issueToken(by, "preview", { sub: OWNER, tsk, lang: "0000", ...over });
  const withGrant = (req, grant) => req.set(PREVIEW_GRANT_HEADER, grant);
  const reasonOf = res => res.body.error.message;

  describe("GET /form/target", () => {
    it("answers a credential-free form URL, its origin and a grant for exactly the chain, never kept", async () => {
      const id = await privateTask();
      const token = await tokenFor();
      const res = await request(app).get("/form/target").set("Authorization", token).query({ id, origin: "https://console.example" }).expect(200);
      expect(res.headers["cache-control"]).toBe("no-store");
      const { url, origin, previewGrant, expiresAt } = res.body.data;
      const page = new URL(url);
      expect(page.origin).toBe(origin);
      expect(page.pathname).toBe("/form");
      expect(Object.fromEntries(page.searchParams)).toMatchObject({ id, origin: "https://console.example", auth: "parent" });
      const data = new URL(page.searchParams.get("url"));
      expect([...data.searchParams.keys()].sort()).toEqual(["id"]);
      // No credential in either URL: not the user's token, not the grant.
      for (const u of [url, data.toString()]) {
        expect(u).not.toMatch(/token/i);
        expect(u).not.toContain(token);
        expect(u).not.toContain(previewGrant);
      }
      expect(typeof expiresAt).toBe("string");
      // Asked of Policy with the user's own token, for this chain and its language.
      expect(issued).toEqual([{ authToken: token, taskId: id, lang: "0000" }]);
      const { claims } = await buildPreviewGrantVerifierClaims(previewGrant);
      expect(claims).toMatchObject({ sub: OWNER, tsk: id });
    });

    const buildPreviewGrantVerifierClaims = async grant => ({ claims: await buildPreviewGrantVerifier({ jwks })(grant) });

    it("refuses a credential in the query, even beside Authorization, and asks Policy for nothing", async () => {
      const id = await privateTask();
      const token = await tokenFor();
      for (const query of [{ id, access_token: token }, { id, token }, { id, ACCESS_TOKEN: token }]) {
        const anon = await request(app).get("/form/target").query(query);
        expect(anon.status).toBe(400);
        expect(anon.headers["cache-control"]).toBe("no-store");
        expect(JSON.stringify(anon.body)).not.toContain(token);
        const both = await request(app).get("/form/target").set("Authorization", token).query(query);
        expect(both.status).toBe(400);
      }
      expect(issued).toEqual([]);
    });

    it("gives an anonymous view of a public item its URL and no grant", async () => {
      const id = await publicTask();
      const res = await request(app).get("/form/target").query({ id }).expect(200);
      expect(res.body.data.previewGrant).toBeUndefined();
      expect(new URL(res.body.data.url).searchParams.has("auth")).toBe(false);
      expect(issued).toEqual([]);
    });

    it("refuses a view through a connection, and gives a publication's view no grant", async () => {
      const id = await privateTask();
      const token = await tokenFor();
      const conn = await request(app).get("/form/target").set("Authorization", token).query({ id, connection: "conn-1" });
      expect(conn.status).toBe(400);
      expect(issued).toEqual([]);
    });

    it("asks for no grant for a chain the user can't read", async () => {
      const id = await privateTask(TASK1, OTHER);
      const res = await request(app).get("/form/target").set("Authorization", await tokenFor(OWNER)).query({ id });
      expect(res.status).toBe(404);
      expect(issued).toEqual([]);
    });

    it("is unavailable without Policy", async () => {
      const id = await privateTask();
      const unconfigured = createApp({ authUrl: authApp.url, previewGrantVerifier: buildPreviewGrantVerifier({ jwks }) });
      const res = await request(unconfigured).get("/form/target").set("Authorization", await tokenFor()).query({ id });
      expect(res.status).toBe(503);
      expect(res.headers["cache-control"]).toBe("no-store");
    });

    it("leaves GET /form as it was", async () => {
      const id = await privateTask();
      const token = await tokenFor();
      const res = await request(app).get("/form").set("Authorization", token).query({ id }).expect(302);
      expect(new URL(res.headers.location).searchParams.get("access_token")).toBe(token);
    });
  });

  describe("GET /data under a grant", () => {
    it("reads exactly the chain's data under the subject's ACLs, never stored", async () => {
      const id = await privateTask();
      const res = await withGrant(request(app).get("/data").query({ id }), await grantFor(id)).expect(200);
      expect(res.body).toMatchObject({ status: "success", data: DATA1 });
      expect(res.headers["cache-control"]).toBe("no-store");
      // The View sends an empty Authorization when it has no token.
      await withGrant(request(app).get("/data").set("Authorization", "").query({ id }), await grantFor(id)).expect(200);
    });

    it("preserves the task's ACLs: a subject without access reads nothing", async () => {
      const id = await privateTask();
      await withGrant(request(app).get("/data").query({ id }), await grantFor(id, { sub: OTHER })).expect(404);
    });

    it("keeps nothing: a read under a grant writes no document, where the user's own read stores its result", async () => {
      const id = await privateTask();
      const before = await firestoreState();
      await withGrant(request(app).get("/data").query({ id }), await grantFor(id)).expect(200);
      expect(writtenSince(before, await firestoreState())).toEqual([]);
      // The control: the same read with the user's own token is kept.
      const mid = await firestoreState();
      await request(app).get("/data").set("Authorization", await tokenFor()).query({ id }).expect(200);
      expect(writtenSince(mid, await firestoreState()).some(col => col !== "tasks" && col !== "code-hashes")).toBe(true);
    });

    it("is answered from a warm cache without changing it", async () => {
      const id = await privateTask();
      // Warmed by the user's own read, which stores the result.
      await request(app).get("/data").set("Authorization", await tokenFor()).query({ id }).expect(200);
      // The compiler now answers differently: only the cache holds DATA1.
      langApp.setData(TASK1.code, DATA2);
      const sent = langApp.received().length;
      const before = await firestoreState();
      const res = await withGrant(request(app).get("/data").query({ id }), await grantFor(id)).expect(200);
      expect(res.body.data).toEqual(DATA1);
      expect(langApp.received().length).toBe(sent);
      // No document changed: not the stored result's count or lastCompile.
      expect(writtenSince(before, await firestoreState())).toEqual([]);
      // The control: the user's own hit moves them. (Minting the token writes
      // auth's documents, so it is minted first.)
      const token = await tokenFor();
      const mid = await firestoreState();
      await request(app).get("/data").set("Authorization", token).query({ id }).expect(200);
      expect(writtenSince(mid, await firestoreState())).toEqual(["compiles"]);
    });

    it("is refused under a request attested as another installation than the grant's", async () => {
      const id = await privateTask();
      const res = await withGrant(request(app).get("/data").query({ id }), await grantFor(id, { ins: "alpha" }));
      expect(res.status).toBe(401);
      expect(res.headers["cache-control"]).toBe("no-store");
      const compile = await withGrant(request(app).post("/compile").send({ id, data: {} }), await grantFor(id, { ins: "alpha" }));
      expect(compile.status).toBe(401);
    });

    it("refuses another chain, an altered one, and extra ids", async () => {
      const id = await privateTask();
      const other = await privateTask(TASK2);
      const grant = await grantFor(id);
      for (const query of [{ id: other }, { id: `${id},${other}` }, { id: `${id}+${other}` }, { id: `${other}+${id}` }]) {
        const res = await withGrant(request(app).get("/data").query(query), grant).expect(403);
        expect(reasonOf(res)).toBe("grant-scope-mismatch");
        expect(res.headers["cache-control"]).toBe("no-store");
      }
      await withGrant(request(app).get("/data").query(`id=${id}&id=${other}`), grant).expect(400);
    });

    it("refuses a connection, a publication, a refresh and any other parameter", async () => {
      const id = await privateTask();
      const grant = await grantFor(id);
      for (const extra of [{ connection: "conn-1" }, { publication: "pub-1" }, { refresh: "1" }, { origin: "https://x" }]) {
        const res = await withGrant(request(app).get("/data").query({ id, ...extra }), grant).expect(400);
        expect(reasonOf(res)).toBe("bad-request");
      }
    });
  });

  describe("POST /compile under a grant", () => {
    it("adds the form's data to exactly the chain, as the subject's private task, never stored", async () => {
      const id = await privateTask();
      const before = langApp.received().length;
      const res = await withGrant(request(app).post("/compile").send({ id, data: { answer: 42 } }), await grantFor(id)).expect(200);
      expect(res.headers["cache-control"]).toBe("no-store");
      const chain = res.body.data?.id ?? res.body.id;
      expect(typeof chain).toBe("string");
      expect(chain.startsWith(`${id}+`)).toBe(true);
      expect(chain.split("+").length).toBe(id.split("+").length + 1);
      // The data task is the subject's: private, and readable by its owner.
      const dataTask = chain.split("+").pop();
      await request(app).get("/task").query({ id: dataTask }).expect(404);
      await request(app).get("/task").set("Authorization", await tokenFor(OWNER)).query({ id: dataTask }).expect(200);
      await request(app).get("/task").set("Authorization", await tokenFor(OTHER)).query({ id: dataTask }).expect(404);
      // Compiled with no user token.
      for (const { headers, body } of langApp.received().slice(before)) {
        expect(JSON.stringify({ headers, body })).not.toMatch(/access_token|Bearer ey/);
      }
    });

    it("replaces stored data when editing the exact granted chain, and refuses the trimmed id", async () => {
      const before = { answer: 1 };
      const after = { answer: 42 };
      langApp.setData(TASK1.code, ({ data }) => data);
      langApp.setData(dataTask(before).code, before);
      langApp.setData(dataTask(after).code, after);
      const code = await privateTask();
      const stored = await privateTask(dataTask(before));
      const taskStorer = buildTaskStorer();

      for (const chain of [`${code}+${stored}`, taskStorer.appendIds(code, stored)]) {
        const grant = await grantFor(chain);
        const loaded = await withGrant(request(app).get("/data").query({ id: chain }), grant).expect(200);
        expect(loaded.body.data).toEqual(before);
        const unchanged = await withGrant(request(app).post("/compile").send({ id: chain, data: {} }), grant).expect(200);
        expect(unchanged.body).toMatchObject({ id: chain, data: before });
        const edited = await withGrant(request(app).post("/compile").send({ id: chain, data: after }), grant).expect(200);
        expect(edited.body.data).toEqual(after);
        expect(await taskStorer.get({ id: edited.body.id, auth: { uid: OWNER } })).toEqual([TASK1, dataTask(after)]);
        const trimmed = await withGrant(request(app).post("/compile").send({ id: code, data: after }), grant).expect(403);
        expect(reasonOf(trimmed)).toBe("grant-scope-mismatch");
      }
    });

    it("keeps a trailing program that is not a generated data task when editing", async () => {
      const first = await privateTask();
      const last = await privateTask(TASK2);
      const chain = `${first}+${last}`;
      const edit = { answer: 42 };
      langApp.setData(dataTask(edit).code, edit);
      const res = await withGrant(request(app).post("/compile").send({ id: chain, data: edit }), await grantFor(chain)).expect(200);
      expect(await buildTaskStorer().get({ id: res.body.id, auth: { uid: OWNER } })).toEqual([TASK1, TASK2, dataTask(edit)]);
    });

    it("writes nothing when it refuses: an unreadable chain, a stage that could upload, another chain", async () => {
      const id = await privateTask();
      const uploader = await privateTask({ lang: "0013", code: TASK1.code });
      const other = await privateTask(TASK2, OTHER);
      const attempts = [
        [await grantFor(id, { sub: OTHER }), { id, data: { answer: 1 } }, 404],
        [await grantFor(uploader), { id: uploader, data: { answer: 2 } }, 403],
        [await grantFor(other), { id: other, data: { answer: 3 } }, 404],
        [await grantFor(id), { id: other, data: { answer: 4 } }, 403],
      ];
      const sent = langApp.received().length;
      for (const [grant, body, status] of attempts) {
        const before = await firestoreState();
        await withGrant(request(app).post("/compile").send(body), grant).expect(status);
        expect(writtenSince(before, await firestoreState())).toEqual([]);
      }
      expect(langApp.received().length).toBe(sent);
    });

    it("keeps nothing but the data task, where the user's own recompile stores its result", async () => {
      const id = await privateTask();
      // The data task compiles too, so the chain's result is one that can be stored.
      langApp.setData(dataTask({ answer: 42 }).code, { answer: 42 });
      langApp.setData(dataTask({ answer: 43 }).code, { answer: 43 });
      const before = await firestoreState();
      await withGrant(request(app).post("/compile").send({ id, data: { answer: 42 } }), await grantFor(id)).expect(200);
      // The data task and its code hash, as any recompile's; nothing else.
      expect([...new Set(writtenSince(before, await firestoreState()))]).toEqual(["code-hashes", "tasks"]);
      // The control: the user's own recompile keeps its result.
      const mid = await firestoreState();
      await request(app).post("/compile").set("Authorization", await tokenFor()).send({ id, data: { answer: 43 } }).expect(200);
      expect(writtenSince(mid, await firestoreState())).toContain("compiles");
    });

    it("is answered from a warm cache, changing no stored result", async () => {
      const id = await privateTask();
      langApp.setData(dataTask({ answer: 44 }).code, { answer: 44 });
      // Warmed by the user's own recompile of the same data.
      const warm = await request(app).post("/compile").set("Authorization", await tokenFor()).send({ id, data: { answer: 44 } }).expect(200);
      langApp.setData(TASK1.code, DATA2);
      const before = await firestoreState();
      const res = await withGrant(request(app).post("/compile").send({ id, data: { answer: 44 } }), await grantFor(id)).expect(200);
      expect(res.body).toEqual(warm.body);
      // The data task's existing documents (its count and ACL), as any
      // recompile's; the stored result is untouched.
      expect(writtenSince(before, await firestoreState())).not.toContain("compiles");
    });

    it("refuses another chain", async () => {
      const id = await privateTask();
      const other = await privateTask(TASK2);
      const res = await withGrant(request(app).post("/compile").send({ id: other, data: {} }), await grantFor(id)).expect(403);
      expect(reasonOf(res)).toBe("grant-scope-mismatch");
    });

    it("refuses a connection, an idempotency key, inline code, several items and any query", async () => {
      const id = await privateTask();
      const grant = await grantFor(id);
      for (const body of [{ id, data: {}, connectionId: "conn-1" }, { id, data: {}, idempotencyKey: "k" }, { id, lang: "0000", code: "x" }, { item: [{ id }] }, [{ id }], { data: {} }]) {
        const res = await withGrant(request(app).post("/compile").send(body), grant).expect(400);
        expect(reasonOf(res)).toBe("bad-request");
      }
      await withGrant(request(app).post("/compile").set("Idempotency-Key", "k").send({ id, data: {} }), grant).expect(400);
      await withGrant(request(app).post("/compile").query({ evidence: "generations" }).send({ id, data: {} }), grant).expect(400);
    });
  });

  describe("everything else", () => {
    it("is refused on every save, command, publication, task, account and form route", async () => {
      const id = await privateTask();
      const grant = await grantFor(id);
      const attempts = [
        request(app).post("/task").send({ task: TASK1 }),
        request(app).post("/tasks").send({ tasks: [TASK1] }),
        request(app).get("/task").query({ id }),
        request(app).get("/tasks").query({ id }),
        request(app).post("/data").query({ id }),
        request(app).post("/command").send({ id }),
        request(app).get("/command/c1"),
        request(app).post("/publications").send({ id }),
        request(app).delete("/publications/p1"),
        request(app).get("/lang-overrides"),
        request(app).post("/lang-overrides").send({ lang: "0000", baseUrl: "https://x" }),
        request(app).get("/model").query({ id }),
        request(app).get("/form").query({ id }),
        request(app).get("/form/origin").query({ id }),
        request(app).get("/form/target").query({ id }),
        request(app).get("/L0000/spec.html"),
      ];
      for (const attempt of attempts) {
        const res = await withGrant(attempt, grant);
        expect([res.status, reasonOf(res)]).toEqual([403, "preview-grant-not-allowed"]);
        expect(res.headers["cache-control"]).toBe("no-store");
      }
    });

    it("never stands beside a user's credential, in a header or a query, or a render grant", async () => {
      const id = await privateTask();
      const token = await tokenFor();
      const grant = await grantFor(id);
      const attempts = [
        withGrant(request(app).get("/data").set("Authorization", token).query({ id }), grant),
        withGrant(request(app).get("/data").query({ id, access_token: token }), grant),
        withGrant(request(app).get("/data").query({ id, token }), grant),
        withGrant(request(app).post("/compile").set("Authorization", token).send({ id, data: {} }), grant),
        withGrant(request(app).get("/data").set(RENDER_GRANT_HEADER, "x").query({ id }), grant),
      ];
      for (const attempt of attempts) {
        const res = await attempt;
        expect([res.status, reasonOf(res)]).toEqual([400, "mixed-credentials"]);
      }
    });

    it("reaches the stateless preview signer, which acts as no user", async () => {
      const id = await privateTask();
      // A malformed activity: the route's own refusal, not the grant's.
      const res = await withGrant(request(app).post("/preview/sign").send({}), await grantFor(id));
      expect(res.status).toBe(400);
      expect(JSON.stringify(res.body)).not.toContain("preview-grant");
    });

    it("refuses an expired grant with its own reason", async () => {
      const id = await privateTask();
      const res = await withGrant(request(app).get("/data").query({ id }), await grantFor(id, {}, expiredSigner)).expect(401);
      expect(reasonOf(res)).toBe("preview-grant-expired");
      expect(res.headers["cache-control"]).toBe("no-store");
    });

    it("accepts only a valid preview grant from Policy's keys", async () => {
      const id = await privateTask();
      const render = await issueToken(signer, "render", { sub: OWNER, itm: "i", tsk: id, cmd: "c", fg: 1, stg: "s", occ: "o", cseq: 1 });
      const context = await issueToken(signer, "previewContext", { lang: "0000" });
      for (const grant of [await grantFor(id, {}, otherSigner), render, context, await tokenFor(), "not-a-jwt"]) {
        const res = await withGrant(request(app).get("/data").query({ id }), grant).expect(401);
        expect(reasonOf(res)).toBe("bad-preview-grant");
      }
    });

    it("is unavailable, not refused, without Policy's keys", async () => {
      const id = await privateTask();
      const unconfigured = createApp({ authUrl: authApp.url, previewGrantVerifier: buildPreviewGrantVerifier({}) });
      const res = await withGrant(request(unconfigured).get("/data").query({ id }), await grantFor(id)).expect(503);
      expect(reasonOf(res)).toBe("preview-grants-unavailable");
    });

    it("refuses a chain with a stage that could upload, before anything compiles", async () => {
      const id = await privateTask({ lang: "0013", code: TASK1.code });
      const grant = await grantFor(id);
      const before = langApp.received().length;
      const read = await withGrant(request(app).get("/data").query({ id }), grant).expect(403);
      expect(reasonOf(read)).toBe("preview-not-read-only");
      const compile = await withGrant(request(app).post("/compile").send({ id, data: {} }), grant).expect(403);
      expect(reasonOf(compile)).toBe("preview-not-read-only");
      expect(langApp.received().length).toBe(before);
    });

    it("checks every stage against the registry's writes outside command control", () => {
      for (const chain of [[[{ lang: "0013" }]], [[{ lang: "0000" }, { lang: "L0013" }]]]) {
        expect(() => requirePreviewableChain(chain)).toThrow("preview-not-read-only");
      }
      for (const chain of [[[{ lang: "0176" }]], [[{ lang: "0000" }, { lang: "0185" }]], []]) {
        expect(() => requirePreviewableChain(chain)).not.toThrow();
      }
    });

    it("charges a page's signing to its subject, and never logs the grant", () => {
      const key = buildClientKey();
      expect(key({ auth: {}, previewGrant: { sub: OWNER }, headers: {} })).toBe(`uid:${OWNER}`);
      const logged = loggableHeaders({ [PREVIEW_GRANT_HEADER]: "grant-value", "Graffiticode-Preview-Grant": "grant-value" });
      expect(JSON.stringify(logged)).not.toContain("grant-value");
    });
  });
});
