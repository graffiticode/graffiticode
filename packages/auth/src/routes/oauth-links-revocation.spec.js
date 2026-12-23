/* eslint-disable camelcase */
import request from "supertest";
import { createHttpApp } from "@graffiticode/common/http";
import { buildOAuthLinksRouter } from "./oauth-links.js";
import { buildOAuthService } from "../services/oauth.js";

// POST /oauth-links with a separately authenticated caller and a body ID token. The real link service runs against
// recording fakes, so a refused token is shown to write neither the OAuth link nor the linked-email record.
const authError = code => Object.assign(new Error(code), { code });

describe("POST /oauth-links: body ID-token revocation", () => {
  let calls;
  let writes;
  let verify;
  let app;
  let callerToken;
  beforeEach(() => {
    callerToken = {};
    calls = [];
    writes = [];
    verify = async () => ({ uid: "google-sub-1", email: "a@example.com", email_verified: true });
    const firebaseAuth = { verifyIdToken: async (...args) => { calls.push(args); return verify(...args); } };
    const oauthLinkStorer = {
      existsByProviderId: async () => false,
      create: async link => { writes.push(["oauth-link", link]); return { id: "link-1", ...link }; },
      remove: async () => {},
    };
    const linkedEmailsService = { addVerified: async rec => { writes.push(["linked-email", rec]); } };
    const oauthService = buildOAuthService({ oauthLinkStorer, linkedEmailsService });
    app = createHttpApp(a => {
      a.use((req, _res, next) => { Object.assign(req, { auth: { uid: "caller", token: callerToken } }); next(); }); // the separately authenticated caller
      a.use("/oauth-links", buildOAuthLinksRouter({ firebaseAuth, oauthService }));
    });
  });
  const post = () => request(app).post("/oauth-links").send({ provider: "google", idToken: "id-token" });

  it("verifies the body ID token with checkRevoked, then writes the link and the linked email", async () => {
    const res = await post();
    expect(res.status).toBe(200);
    expect(calls).toEqual([["id-token", true]]);
    expect(writes.map(([kind]) => kind)).toEqual(["oauth-link", "linked-email"]);
  });

  it("refuses a delegated (act-as) caller as 403, before verifying anything, and writes neither record", async () => {
    callerToken = { act: { sub: "console-run@example.iam.gserviceaccount.com", purpose: "generation", subject: "s-1" } };
    const res = await post();
    expect(res.status).toBe(403);
    expect(calls).toEqual([]);
    expect(writes).toEqual([]);
  });

  it("refuses a caller signed in with an API key as 403 and writes neither record", async () => {
    callerToken = { apiKey: true };
    const res = await post();
    expect(res.status).toBe(403);
    expect(writes).toEqual([]);
  });

  it("refuses an email with no ID token as 400 and writes neither record", async () => {
    const res = await request(app).post("/oauth-links").send({ provider: "google", email: "someone@example.com" });
    expect(res.status).toBe(400);
    expect(writes).toEqual([]);
  });

  it("takes the address from the ID token, never from the body", async () => {
    const res = await request(app).post("/oauth-links").send({ provider: "google", idToken: "id-token", email: "someone@example.com" });
    expect(res.status).toBe(200);
    expect(writes.map(([, rec]) => rec.email)).toEqual(["a@example.com", "a@example.com"]);
  });

  it.each([false, undefined])("links without the address when the ID token's email_verified is %s", async verified => {
    verify = async () => ({ uid: "google-sub-1", email: "someone@example.com", email_verified: verified });
    const res = await post();
    expect(res.status).toBe(200);
    expect(writes.map(([kind]) => kind)).toEqual(["oauth-link"]);
    expect(writes[0][1].email).toBeNull();
  });

  it.each(["auth/id-token-revoked", "auth/user-disabled", "auth/id-token-expired", "auth/argument-error"])("refuses a token error (%s) as 401 and writes neither record", async code => {
    verify = async () => { throw authError(code); };
    const res = await post();
    expect(res.status).toBe(401);
    expect(writes).toEqual([]);
  });

  it.each(["auth/insufficient-permission", "auth/project-not-found", "auth/internal-error"])("keeps a backend failure (%s) a server error and writes neither record", async code => {
    verify = async () => { throw authError(code); };
    const res = await post();
    expect(res.status).toBeGreaterThanOrEqual(500);
    expect(writes).toEqual([]);
  });
});
