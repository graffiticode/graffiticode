// The compatibility run's Firestore: the project, database and credentials named explicitly, and
// a real project read only as the impersonated account (no network here: the impersonated client
// is built, never asked for a token).
import { OAuth2Client } from "google-auth-library";
import { CompatCredentialError, compatFirestore } from "./l0182-compat-firestore.js";

const EMULATOR = { FIRESTORE_EMULATOR_HOST: "127.0.0.1:8080" };
const SA = "l0182-compat-reader@graffiticode.iam.gserviceaccount.com";

describe("l0182-compat-firestore", () => {
  it("names the project and the database explicitly, always", async () => {
    await expect(compatFirestore({ database: "(default)", env: EMULATOR })).rejects.toBeInstanceOf(CompatCredentialError);
    await expect(compatFirestore({ project: "demo-x1", env: EMULATOR })).rejects.toThrow(/--database/);
    await expect(compatFirestore({ project: "graffiticode", database: "(default)", impersonate: SA, env: {}, sourceClient: new OAuth2Client() })).resolves.toBeDefined();
    await expect(compatFirestore({ project: "graffiticode", database: "", impersonate: SA, env: {}, sourceClient: new OAuth2Client() })).rejects.toThrow(/--database/);
  });

  it("against the emulator: a demo- project only, and nothing impersonated", async () => {
    await expect(compatFirestore({ project: "graffiticode", database: "(default)", env: EMULATOR })).rejects.toThrow(/demo-/);
    await expect(compatFirestore({ project: "demo-l0182", database: "(default)", impersonate: SA, env: EMULATOR })).rejects.toThrow(/nothing is impersonated/);
    const { db, principal } = await compatFirestore({ project: "demo-l0182", database: "(default)", env: EMULATOR });
    expect(principal).toBe("emulator");
    expect(/** @type {any} */ (db)._settings).toMatchObject({ projectId: "demo-l0182", databaseId: "(default)" });
  });

  it("a real project only as an impersonated service account, never anyone's own credentials", async () => {
    for (const impersonate of [undefined, "", "someone@example.com", "reader@graffiticode.iam.gserviceaccount.com.evil.example"]) {
      await expect(compatFirestore({ project: "graffiticode", database: "(default)", impersonate, env: {}, sourceClient: new OAuth2Client() })).rejects.toThrow(/impersonated service account/);
    }
    const source = new OAuth2Client();
    const { db, principal, auth, impersonated } = await compatFirestore({
      project: "graffiticode", database: "(default)", impersonate: SA, env: { GOOGLE_APPLICATION_CREDENTIALS: "/elsewhere.json" }, sourceClient: source
    });
    expect(principal).toBe(SA);
    // Firestore is handed this auth, whose only client is the impersonated one.
    expect(/** @type {any} */ (db)._settings.auth).toBe(auth);
    expect(/** @type {any} */ (db)._settings).toMatchObject({ projectId: "graffiticode", databaseId: "(default)" });
    expect(await auth.getClient()).toBe(impersonated);
    expect(/** @type {any} */ (impersonated).targetPrincipal).toBe(SA);
    expect(/** @type {any} */ (impersonated).sourceClient).toBe(source);
    expect(/** @type {any} */ (impersonated).targetScopes).toStrictEqual(["https://www.googleapis.com/auth/datastore"]);
  });
});
