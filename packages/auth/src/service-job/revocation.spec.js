// The revocation checks against auth's real stores, under the emulators:
// Firebase Auth's user record, api-keys/<id>, refresh-tokens/<id> and
// service-job-revocations/<installation>; and the `src` claim auth's own
// access tokens now carry, which names the credential a grant came from.
import { decodeJwt } from "jose";
import { randomUUID } from "node:crypto";
import { getAuth, getFirestore } from "../firebase.js";
import { cleanUpFirebase } from "../testing/firebase.js";
import { buildApiKeyStorer } from "../storage/api-keys.js";
import { buildRefreshTokenStorer } from "../storage/refresh-tokens.js";
import { createFirestoreInstallationRevocations } from "../storage/service-job-grants.js";
import { createOperatorRevocations } from "../storage/service-job-revocations.js";
import { createServices } from "../services/index.js";
import { createStorers } from "../storage/index.js";
import { createRevocationChecks } from "./revocation.js";
import { sourceOf } from "./service.js";

describe("service-job revocation checks (Firestore and Auth emulators)", () => {
  let firebaseAuth;
  let apiKeyStorer;
  let refreshTokenStorer;
  let installationRevocations;
  let checks;
  let uid;
  beforeEach(async () => {
    firebaseAuth = getAuth();
    apiKeyStorer = buildApiKeyStorer();
    refreshTokenStorer = buildRefreshTokenStorer();
    installationRevocations = createFirestoreInstallationRevocations();
    checks = createRevocationChecks({ firebaseAuth, apiKeyStorer, refreshTokenStorer, installationRevocations });
    uid = `user-${Math.random().toString(36).slice(2)}`;
    await firebaseAuth.createUser({ uid });
  });
  afterEach(cleanUpFirebase);

  const check = (source, over = {}) => checks.check({ installation: "graffiticode", uid, source, createdAt: Date.now(), ...over });

  it("an API key: good while it exists for this uid; revoked once removed", async () => {
    const { id } = await apiKeyStorer.create({ uid });
    expect(await check({ kind: "api-key", id })).toBeNull();
    await apiKeyStorer.removeById(id);
    expect(await check({ kind: "api-key", id })).toBe("credential-revoked");
    const other = await apiKeyStorer.create({ uid: "someone-else" });
    expect(await check({ kind: "api-key", id: other.id })).toBe("credential-revoked");
  });

  it("a session: good while active for this uid; revoked once deleted", async () => {
    const { id, token } = await refreshTokenStorer.createRefreshToken({ uid });
    expect(await check({ kind: "session", id })).toBeNull();
    expect(await refreshTokenStorer.findSession(id)).toEqual({ uid, ended: false });
    await refreshTokenStorer.deleteRefreshToken(token);
    expect(await refreshTokenStorer.findSession(id)).toBeNull();
    expect(await check({ kind: "session", id })).toBe("credential-revoked");
    expect(await refreshTokenStorer.findSession("a/b")).toBeNull();
  });

  it("the account: disabled, deleted, or its refresh tokens revoked after the sign-in", async () => {
    const authTime = Math.floor(Date.now() / 1000) - 120;
    expect(await check({ kind: "firebase", authTime })).toBeNull();
    await firebaseAuth.revokeRefreshTokens(uid);
    expect(await check({ kind: "firebase", authTime })).toBe("credential-revoked");
    const { id } = await apiKeyStorer.create({ uid });
    expect(await check({ kind: "api-key", id })).toBeNull();
    await firebaseAuth.updateUser(uid, { disabled: true });
    expect(await check({ kind: "api-key", id })).toBe("account-disabled");
    await firebaseAuth.deleteUser(uid);
    expect(await check({ kind: "api-key", id })).toBe("account-not-found");
  });

  it("an unnamed source is never good", async () => {
    expect(await check(null)).toBe("credential-source-unknown");
    expect(await check({ kind: "firebase" })).toBe("credential-source-unknown");
  });

  it("installation-wide: records created at or before revokedBefore, which only moves forward", async () => {
    const { id } = await apiKeyStorer.create({ uid });
    const t = Date.now();
    const operator = { email: "owner@example.com", verifiedVia: "tokeninfo", azp: "client" };
    const acts = createOperatorRevocations({ db: getFirestore() });
    expect(await installationRevocations.get("graffiticode")).toBeNull();
    await acts.revoke({ actId: randomUUID(), installation: "graffiticode", cutoff: t, expectPrevious: null, reason: "test", operator, at: t });
    expect(await installationRevocations.get("graffiticode")).toBe(t);
    await expect(acts.revoke({ actId: randomUUID(), installation: "graffiticode", cutoff: t - 1000, expectPrevious: t, reason: "test", operator, at: t }))
      .rejects.toMatchObject({ reason: "not-advancing" });
    expect(await installationRevocations.get("graffiticode")).toBe(t);
    expect(await check({ kind: "api-key", id }, { createdAt: t })).toBe("installation-revoked");
    expect(await check({ kind: "api-key", id }, { createdAt: t + 1 })).toBeNull();
    expect(await check({ kind: "api-key", id }, { installation: "artcompiler", createdAt: t - 1 })).toBeNull();
  });
});

describe("access tokens name their source credential (src)", () => {
  let services;
  let storers;
  beforeEach(() => {
    storers = createStorers();
    services = createServices({ firebaseAuth: getAuth(), ...storers });
  });
  afterEach(cleanUpFirebase);

  it("from an API key: its id", async () => {
    const { id, token } = await storers.apiKeyStorer.create({ uid: "alice" });
    const ctx = await services.apiKeyService.authenticate({ token });
    expect(ctx.additionalClaims).toEqual({ apiKey: true, src: { kind: "api-key", id } });
    const claims = decodeJwt(await services.authService.createAccessToken(ctx));
    expect(sourceOf({ ...claims, uid: claims.sub })).toEqual({ kind: "api-key", id });
    const withId = await services.apiKeyService.authenticateWithId({ id, token });
    expect(withId.additionalClaims.src).toEqual({ kind: "api-key", id });
  });

  it("from a session: its id, at sign-in and on every refresh", async () => {
    const { refreshToken, accessToken } = await services.authService.generateTokens({ uid: "alice", additionalClaims: { oauth: true } });
    const first = decodeJwt(accessToken);
    expect(first.src).toEqual({ kind: "session", id: expect.any(String) });
    expect(first.oauth).toBe(true);
    const refreshed = decodeJwt(await services.authService.generateAccessToken({ refreshToken }));
    expect(refreshed.src).toEqual(first.src);
    expect(await storers.refreshTokenStorer.findSession(/** @type {any} */ (first.src).id)).toEqual({ uid: "alice", ended: false });
  });
});
