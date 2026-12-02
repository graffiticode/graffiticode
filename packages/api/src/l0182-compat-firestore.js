// The Firestore the L0182 compatibility run reads (l0182-compat-run.js): the project, the database
// and the credentials are each named explicitly, and nothing falls back.
//
// - The emulator (FIRESTORE_EMULATOR_HOST set): a `demo-` project only, and no impersonation.
// - A real project: only as an impersonated service account. Its own identity (the caller's
//   credentials) is used for nothing but asking for that account's token; every Firestore call
//   carries the account's token, and if the account can't be impersonated the run fails rather
//   than reading as anyone else. The database is always named, never defaulted.
//
// No environment variable, key file or metadata server supplies the reading identity: the auth
// object handed to Firestore holds the impersonated client and nothing else.

import { Firestore } from "@google-cloud/firestore";
import { GoogleAuth, Impersonated } from "google-auth-library";

const SERVICE_ACCOUNT = /^[a-z][a-z0-9-]{4,28}[a-z0-9]@[a-z][a-z0-9-]{4,28}[a-z0-9]\.iam\.gserviceaccount\.com$/;
const PROJECT = /^[a-z][a-z0-9-]{4,28}[a-z0-9]$/;
// A Firestore database id: "(default)" or a named one.
const DATABASE = /^(\(default\)|[a-z][a-z0-9-]{2,62}[a-z0-9])$/;
const READ_SCOPES = ["https://www.googleapis.com/auth/datastore"];

export class CompatCredentialError extends Error {
  constructor(message) {
    super(message);
    this.name = "CompatCredentialError";
  }
}

// `sourceClient` is the caller's own client, used only to ask for the account's token; tests pass
// one in, and otherwise it is the caller's application-default credentials.
/**
 * @param {{ project?: string, database?: string, impersonate?: string, env?: Record<string, string | undefined>, sourceClient?: any }} options
 */
export async function compatFirestore({ project, database, impersonate, env = process.env, sourceClient = null }) {
  if (typeof project !== "string" || !PROJECT.test(project)) throw new CompatCredentialError("--project must name the project explicitly");
  if (typeof database !== "string" || !DATABASE.test(database)) throw new CompatCredentialError("--database must name the database explicitly (\"(default)\" for the default one)");
  if (env.FIRESTORE_EMULATOR_HOST) {
    if (!project.startsWith("demo-")) throw new CompatCredentialError("against the emulator, the project must be a demo- project");
    if (impersonate) throw new CompatCredentialError("against the emulator, nothing is impersonated");
    return { db: new Firestore({ projectId: project, databaseId: database }), principal: "emulator" };
  }
  if (typeof impersonate !== "string" || !SERVICE_ACCOUNT.test(impersonate)) {
    throw new CompatCredentialError("a real project is read only as an impersonated service account (--impersonate <account>@<project>.iam.gserviceaccount.com)");
  }
  const source = sourceClient ?? await new GoogleAuth({ scopes: ["https://www.googleapis.com/auth/cloud-platform"] }).getClient();
  const impersonated = new Impersonated({ sourceClient: source, targetPrincipal: impersonate, targetScopes: READ_SCOPES, lifetime: 3600 });
  // The only client Firestore can use: GoogleAuth given an authClient never looks elsewhere.
  const auth = new GoogleAuth({ authClient: impersonated, projectId: project, scopes: READ_SCOPES });
  return { db: new Firestore({ projectId: project, databaseId: database, auth }), principal: impersonate, auth, impersonated };
}
