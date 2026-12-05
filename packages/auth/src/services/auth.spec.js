import { jest } from "@jest/globals";
import { UnauthenticatedError } from "@graffiticode/common/errors";
import { createLocalJWKSet } from "jose";
import { createApp } from "../app.js";
import { cleanUpFirebase, signInAndGetIdToken } from "../testing/firebase.js";
import { buildGenerateTokens, buildVerifyAccessToken } from "./auth.js";

const uid = "abc123";

describe("services/auth", () => {
  let appDeps;
  beforeEach(() => {
    appDeps = createApp();
  });

  afterEach(async () => {
    await cleanUpFirebase();
  });

  it("should propagate additional claims through the refresh token", async () => {
    const additionalClaims = { foo: "bar" };
    const { refreshToken } = await appDeps.authService.generateTokens({ uid, additionalClaims });

    const accessToken = await appDeps.authService.generateAccessToken({ refreshToken });

    const certs = await appDeps.keysService.getPublicCerts();
    const JWKS = createLocalJWKSet({ keys: certs });
    const { payload } = await buildVerifyAccessToken({ JWKS })(accessToken);
    expect(payload).toHaveProperty("foo", "bar");
  });

  describe("verifyToken", () => {
    it("should return auth context for accessToken", async () => {
      const token = await appDeps.authService.createAccessToken({ uid });

      const authContext = await appDeps.authService.verifyToken({ token });

      expect(authContext).toHaveProperty("uid", uid);
    });

    it("should return auth context for firebaseCustomToken", async () => {
      const customToken = await appDeps.authService.createFirebaseCustomToken({ uid });
      const token = await signInAndGetIdToken(customToken);

      const authContext = await appDeps.authService.verifyToken({ token });

      expect(authContext).toHaveProperty("uid", uid);
    });

    it("should throw Unauthenticated for invalid access token", async () => {
      let token = await appDeps.authService.createAccessToken({ uid });
      token = [...token.split(".").slice(0, 2), "not-a-valid-signature"].join(".");

      await expect(appDeps.authService.verifyToken({ token })).rejects.toThrow(UnauthenticatedError);
    });
  });

  // Review blocker 3: issuance fails, then removing the new refresh token
  // fails too; neither line may carry it (it is opaque: no pattern finds it).
  describe("generateTokens cleanup logging", () => {
    it("never logs the refresh token when issuance and cleanup both fail", async () => {
      const refreshToken = "synthetic-opaque-refresh-token-0123456789";
      const logged = [];
      const capture = (...args) => { logged.push(args.map(String).join(" ")); };
      const spies = [
        jest.spyOn(console, "log").mockImplementation(capture),
        jest.spyOn(console, "warn").mockImplementation(capture),
        jest.spyOn(console, "error").mockImplementation(capture),
      ];
      let cleanupSettled;
      const settled = new Promise(resolve => { cleanupSettled = resolve; });
      const generateTokens = buildGenerateTokens({
        generateRefreshToken: async () => refreshToken,
        createAccessToken: async () => { throw Object.assign(new Error(`sign failed for session ${refreshToken}`), { refresh_token: refreshToken }); },
        createFirebaseCustomToken: async () => "synthetic-custom",
        refreshTokenStorer: {
          deleteRefreshToken: async () => {
            setTimeout(cleanupSettled, 0);
            throw new Error(`no document refresh-tokens/${refreshToken}`);
          },
        },
      });
      try {
        await expect(generateTokens({ uid, additionalClaims: {}, meta: {} })).rejects.toThrow("sign failed");
        await settled;
        await new Promise(resolve => setTimeout(resolve, 0));
      } finally {
        spies.forEach(s => s.mockRestore());
      }
      expect(logged.some(l => l.startsWith("Failed to remove the new refreshToken"))).toBe(true);
      expect(logged.filter(l => l.includes(refreshToken))).toEqual([]);
    });
  });
});
