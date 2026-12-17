import request from "supertest";
import { createHttpApp } from "@graffiticode/common/http";
import { buildAuthenticateRouter } from "./authenticate.js";

// POST /authenticate/google with a fake firebaseAuth: no emulator state is read or written.
const authError = code => Object.assign(new Error(code), { code });

describe("POST /authenticate/google: ID-token revocation", () => {
  let calls;
  let verify;
  let app;
  beforeEach(() => {
    calls = [];
    // eslint-disable-next-line camelcase
    verify = async () => ({ uid: "google-sub-1", email: "a@example.com", email_verified: true });
    const firebaseAuth = { verifyIdToken: async (...args) => { calls.push(args); return verify(...args); } };
    const deps = {
      firebaseAuth,
      authService: { generateTokens: async ({ uid }) => ({ accessToken: `access-${uid}`, refreshToken: `refresh-${uid}`, firebaseCustomToken: `custom-${uid}` }) },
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

  it("refuses a revoked ID token, issuing nothing", async () => {
    verify = async () => { throw authError("auth/id-token-revoked"); };
    const res = await post();
    expect(res.status).toBe(401);
    expect(JSON.stringify(res.body)).toMatch(/revoked; sign in again/);
    expect(JSON.stringify(res.body)).not.toMatch(/access-/);
  });

  it("refuses the ID token of a disabled account", async () => {
    verify = async () => { throw authError("auth/user-disabled"); };
    const res = await post();
    expect(res.status).toBe(401);
    expect(JSON.stringify(res.body)).toMatch(/Account disabled/);
  });

  it("refuses an invalid ID token as before", async () => {
    verify = async () => { throw authError("auth/argument-error"); };
    const res = await post();
    expect(res.status).toBe(401);
    expect(JSON.stringify(res.body)).toMatch(/Invalid Google ID token/);
  });

  it("fails closed as a server error when the revocation lookup itself fails", async () => {
    verify = async () => { throw authError("auth/internal-error"); };
    const res = await post();
    expect(res.status).toBeGreaterThanOrEqual(500);
    expect(JSON.stringify(res.body)).not.toMatch(/access-/);
  });
});
