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
  beforeEach(() => {
    calls = [];
    writes = [];
    verify = async () => ({ uid: "google-sub-1", email: "a@example.com" });
    const firebaseAuth = { verifyIdToken: async (...args) => { calls.push(args); return verify(...args); } };
    const oauthLinkStorer = {
      existsByProviderId: async () => false,
      create: async link => { writes.push(["oauth-link", link]); return { id: "link-1", ...link }; },
      remove: async () => {},
    };
    const linkedEmailsService = { addVerified: async rec => { writes.push(["linked-email", rec]); } };
    const oauthService = buildOAuthService({ oauthLinkStorer, linkedEmailsService });
    app = createHttpApp(a => {
      a.use((req, _res, next) => { Object.assign(req, { auth: { uid: "caller", token: {} } }); next(); }); // the separately authenticated caller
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
