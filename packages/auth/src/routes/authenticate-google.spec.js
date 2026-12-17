import request from "supertest";
import { createHttpApp } from "@graffiticode/common/http";
import { buildAuthenticateRouter } from "./authenticate.js";
import { TOKEN_ERRORS } from "./google-id-token.js";

// POST /authenticate/google with a fake firebaseAuth: no emulator state is read or written.
const authError = code => Object.assign(new Error(code), { code });
// Backend, configuration and network failures (https://firebase.google.com/docs/auth/admin/errors): server errors.
const SERVER_ERRORS = ["auth/insufficient-permission", "auth/project-not-found", "auth/internal-error", "auth/invalid-credential", "auth/invalid-config", null];

describe("POST /authenticate/google: ID-token revocation and error classification", () => {
  let calls;
  let issued;
  let verify;
  let app;
  beforeEach(() => {
    calls = [];
    issued = [];
    // eslint-disable-next-line camelcase
    verify = async () => ({ uid: "google-sub-1", email: "a@example.com", email_verified: true });
    const firebaseAuth = { verifyIdToken: async (...args) => { calls.push(args); return verify(...args); } };
    const deps = {
      firebaseAuth,
      authService: { generateTokens: async ({ uid }) => { issued.push(uid); return { accessToken: `access-${uid}`, refreshToken: `refresh-${uid}`, firebaseCustomToken: `custom-${uid}` }; } },
      oauthLinkStorer: { existsByProviderId: async () => true, findByProviderId: async () => ({ uid: "u1" }), create: async () => {} },
      linkedEmailsService: { lookup: async () => null },
    };
    app = createHttpApp(a => a.use("/authenticate", buildAuthenticateRouter(deps)));
  });
  const post = () => request(app).post("/authenticate/google").send({ idToken: "id-token" });

  it("verifies the ID token with checkRevoked", async () => {
    const res = await post();
    expect(res.status).toBe(200);
    expect(calls).toEqual([["id-token", true]]);
    expect(res.body.data).toEqual(expect.objectContaining({ uid: "u1", access_token: "access-u1" }));
  });

  it.each(Object.entries(TOKEN_ERRORS))("refuses a token error (%s) as 401 %s, issuing nothing", async (code, message) => {
    verify = async () => { throw authError(code); };
    const res = await post();
    expect(res.status).toBe(401);
    expect(JSON.stringify(res.body)).toContain(message);
    expect(issued).toEqual([]);
  });

  it.each(SERVER_ERRORS)("keeps a backend failure (%s) a server error, never 401, issuing nothing", async code => {
    verify = async () => { throw code ? authError(code) : new Error("socket hang up"); };
    const res = await post();
    expect(res.status).toBeGreaterThanOrEqual(500);
    expect(JSON.stringify(res.body)).not.toMatch(/Invalid Google ID token|revoked|disabled|expired/);
    expect(issued).toEqual([]);
  });
});
