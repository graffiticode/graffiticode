// The rules behind scripts/service-job-revoke.js: installation-wide
// revocation of service-job grants, an operator's act (owner's decision,
// 2026-12-11). The credential, token-info, gcloud, Secret Manager and the
// act's store are injected, so every refusal is tested offline
// (scripts/test/service-job-revoke.test.js); the transaction itself is
// @graffiticode/auth/service-job-revocations, tested against the emulator.
//
// Who may act: the owner, or a human operator the owner names, on the
// owner's approval. The tool proves who is acting and refuses a service
// account; who may act at all is the project's IAM on auth's database.
//
//   preview <installation> --cutoff <ISO> --operator <email>
//   revoke  <installation> --cutoff <ISO> --expect-previous <ISO|none>
//           --reason <text> --operator <email> [--act-id <uuid>]
//   [--project <id>] (default graffiticode)
//
// Both run in this order, and stop at the first refusal:
//   1. the request, from the options;
//   2. the operator's identity, before any Firestore call: the auth client's
//      access token, asked of Google's token-info endpoint (scripts/lib/command-hold.js
//      verifyIdentity: email verified, a user's and not a service account's,
//      equal to --operator and the gcloud account). The token is never
//      printed or written;
//   3. the installation, which must be listed in the registry version auth
//      pins in deploy.json, read through that same client;
//   4. auth's database, opened with that same client;
//   5. preview: the current cutoff and counts, read only. revoke: the
//      identity again on the client's current token, then the act, in one
//      transaction that advances the cutoff and records the audit.

import { randomUUID as uuid } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { parseInstallationRegistry } from "@graffiticode/common/installations";
import { HoldRefused, createAuthClient, fetchTokenInfo, verifyIdentity } from "./command-hold.js";

export { createAuthClient };

export const USAGE = [
  "usage: service-job-revoke.js preview <installation> --cutoff <ISO> --operator <email>",
  "       service-job-revoke.js revoke <installation> --cutoff <ISO> --expect-previous <ISO|none> --reason <text> --operator <email> [--act-id <uuid>]",
  "       [--project <id>] (default graffiticode)",
].join("\n");

export class RevokeRefused extends Error {
  constructor(reason, message = reason) {
    super(message);
    this.reason = reason;
  }
}

const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/;
const ACT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const EMAIL = /^[^\s@]{1,200}@[^\s@]{1,120}$/;
const INSTALLATION = /^[a-z][a-z0-9-]{1,62}$/;
export const REASON_MAX = 500;

// A reason is the operator's words, never a credential or a grant: anything
// shaped like a JWT, an svc-grant, a Google token or a long secret-like run
// is refused, so it never reaches the audit.
const CREDENTIAL_SHAPES = [/eyJ[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}\./, /svc-grant/i, /\bya29\./, /\b1\/\/[A-Za-z0-9_-]{10,}/, /[A-Za-z0-9_+/=-]{40,}/];
export const reasonProblem = reason => {
  if (typeof reason !== "string" || !reason.trim()) return "--reason is required";
  if (reason.length > REASON_MAX) return `--reason is at most ${REASON_MAX} characters`;
  if (/[\r\n]/.test(reason)) return "--reason is one line";
  if (CREDENTIAL_SHAPES.some(re => re.test(reason))) return "--reason looks like it holds a credential or a grant; describe the cause instead";
  return null;
};

const parseIso = (value, flag) => {
  if (typeof value !== "string" || !ISO.test(value)) throw new RevokeRefused("usage", `${flag} is an ISO 8601 UTC time, like 2026-12-11T12:00:00Z`);
  const ms = Date.parse(value);
  if (!Number.isSafeInteger(ms) || ms <= 0) throw new RevokeRefused("usage", `${flag} is not a valid time`);
  return ms;
};

const OPTIONS = { "--cutoff": "cutoff", "--expect-previous": "expectPrevious", "--reason": "reason", "--operator": "operator", "--act-id": "actId", "--project": "project" };

export const parse = argv => {
  const [command, installation, ...rest] = argv;
  if (!["preview", "revoke"].includes(command)) throw new RevokeRefused("usage", USAGE);
  if (typeof installation !== "string" || !INSTALLATION.test(installation)) throw new RevokeRefused("usage", `the installation id is required\n${USAGE}`);
  const raw = { cutoff: null, expectPrevious: null, reason: null, operator: null, actId: null, project: null };
  for (let i = 0; i < rest.length; i += 2) {
    const key = OPTIONS[rest[i]];
    if (!key || rest[i + 1] === undefined) throw new RevokeRefused("usage", `unknown or incomplete option ${rest[i]}\n${USAGE}`);
    if (raw[key] !== null) throw new RevokeRefused("usage", `${rest[i]} given twice`);
    raw[key] = rest[i + 1];
  }
  if (!raw.operator || !EMAIL.test(raw.operator)) throw new RevokeRefused("usage", "--operator <email> is required");
  const opts = { command, installation, cutoff: parseIso(raw.cutoff, "--cutoff"), operator: raw.operator, project: raw.project ?? "graffiticode", expectPrevious: null, reason: null, actId: null };
  if (command === "preview") {
    const extra = ["expectPrevious", "reason", "actId"].filter(k => raw[k] !== null);
    if (extra.length) throw new RevokeRefused("usage", `preview takes no ${extra.join(", ")}`);
    return opts;
  }
  if (raw.expectPrevious === null) throw new RevokeRefused("usage", "--expect-previous <ISO|none> is required: the cutoff preview showed");
  opts.expectPrevious = raw.expectPrevious === "none" ? null : parseIso(raw.expectPrevious, "--expect-previous");
  const problem = reasonProblem(raw.reason);
  if (problem) throw new RevokeRefused("usage", problem);
  opts.reason = raw.reason;
  if (raw.actId !== null && !ACT_ID.test(raw.actId)) throw new RevokeRefused("usage", "--act-id is a UUID, the one a previous attempt printed");
  opts.actId = raw.actId;
  return opts;
};

// auth's database (`(default)`), only ever through the given auth client, as
// command-hold.js opens Policy's: nothing is built from ambient credentials.
export const authFirestore = ({ Firestore, projectId, auth }) => {
  if (!auth || typeof auth.getAccessToken !== "function") throw new RevokeRefused("no-auth-client", "auth's database is opened only with the verified auth client");
  return new Firestore({ projectId, auth });
};

const tokenOf = async auth => {
  let answer;
  try {
    answer = await auth.getAccessToken();
  } catch (e) {
    throw new RevokeRefused("credential-failed", `the auth client gave no token (${e?.name ?? "error"})`);
  }
  const token = typeof answer === "string" ? answer : answer?.token ?? answer?.access_token;
  if (typeof token !== "string" || !token) throw new RevokeRefused("credential-failed", "the auth client gave no token");
  return token;
};

// The registry version auth pins, from the repository's deploy.json.
export const pinnedRegistryRef = async ({ root, readFile: read = readFile }) => {
  const config = JSON.parse(await read(join(root, "deploy.json"), "utf8"));
  const ref = config?.services?.auth?.secrets?.INSTALLATION_REGISTRY;
  if (typeof ref !== "string" || !/^[A-Za-z0-9_-]+:[1-9][0-9]*$/.test(ref)) throw new RevokeRefused("registry-pin-missing", "deploy.json pins no INSTALLATION_REGISTRY for auth");
  return ref;
};

// The pinned registry, read through Secret Manager with the verified client's
// token. Its content names callers and secret references, no secret values.
export const readRegistry = async ({ fetch, accessToken, projectId, ref }) => {
  const [secret, version] = ref.split(":");
  const url = `https://secretmanager.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/secrets/${encodeURIComponent(secret)}/versions/${version}:access`;
  let res;
  try {
    res = await fetch(url, { headers: { authorization: `Bearer ${accessToken}` } });
  } catch (e) {
    throw new RevokeRefused("registry-unreadable", `the registry ${ref} could not be read (${e?.name ?? "error"})`);
  }
  const body = await res.json().catch(() => null);
  if (!res.ok || typeof body?.payload?.data !== "string") throw new RevokeRefused("registry-unreadable", `the registry ${ref} could not be read (HTTP ${res.status})`);
  try {
    return parseInstallationRegistry(Buffer.from(body.payload.data, "base64").toString("utf8"));
  } catch (e) {
    throw new RevokeRefused("registry-invalid", `the registry ${ref} doesn't parse: ${e?.message ?? "error"}`);
  }
};

const iso = ms => (ms === null ? "none" : new Date(ms).toISOString());

// One run. `deps`:
//   root                   the repository (for deploy.json)
//   auth                   the one auth client (createAuthClient)
//   Firestore, projectId   to open auth's database with `auth`
//   createActs(db)         -> { preview, revoke } (@graffiticode/auth/service-job-revocations)
//   fetch                  token-info and Secret Manager
//   gcloudAccount()        -> `gcloud config get-value account`
//   readFile, randomUUID, now, onActId(actId)
export const run = async (opts, deps) => {
  const { root, auth, Firestore, projectId, createActs, fetch, gcloudAccount, readFile: read = readFile, randomUUID = uuid, now = () => Date.now(), onActId = () => {} } = deps;
  if (!auth) throw new RevokeRefused("no-auth-client", "the act needs the auth client");
  // 2. Who is acting, before anything reaches Firestore.
  let account = null;
  try {
    account = await gcloudAccount();
  } catch {
    account = null;
  }
  const expected = { operator: opts.operator, intentOperator: opts.operator, gcloudAccount: account };
  const identify = async () => {
    try {
      return verifyIdentity({ tokenInfo: await fetchTokenInfo({ fetch, accessToken: await tokenOf(auth) }), ...expected });
    } catch (e) {
      if (e instanceof HoldRefused) throw new RevokeRefused(e.reason, e.message);
      throw e;
    }
  };
  const operator = await identify();
  // 3. The installation is one the pinned registry lists.
  const ref = await pinnedRegistryRef({ root, readFile: read });
  const registry = await readRegistry({ fetch, accessToken: await tokenOf(auth), projectId, ref });
  if (!Object.prototype.hasOwnProperty.call(registry.installations, opts.installation)) {
    throw new RevokeRefused("installation-unlisted", `${opts.installation} is not listed in ${ref}`);
  }
  // 4. auth's database, through that same client.
  const acts = createActs(authFirestore({ Firestore, projectId, auth }));
  if (opts.command === "preview") {
    const p = await acts.preview({ installation: opts.installation, cutoff: opts.cutoff });
    return {
      command: "preview",
      operator,
      registry: ref,
      installation: p.installation,
      previousCutoff: iso(p.previousCutoff),
      previousCutoffMs: p.previousCutoff,
      newCutoff: iso(p.newCutoff),
      newCutoffMs: p.newCutoff,
      advances: p.advances,
      counts: p.counts,
      next: p.advances ? `revoke ${opts.installation} --cutoff ${iso(p.newCutoff)} --expect-previous ${iso(p.previousCutoff)} --reason <text> --operator ${opts.operator}` : null,
    };
  }
  // 5. The act: the identity again, then one transaction.
  const at = now();
  if (opts.cutoff > at) throw new RevokeRefused("cutoff-in-future", `the cutoff ${iso(opts.cutoff)} is after now: it would revoke grants not yet issued`);
  const again = await identify();
  if (again.email.toLowerCase() !== operator.email.toLowerCase()) throw new RevokeRefused("identity-changed", `the auth client is now ${again.email}, not the verified ${operator.email}`);
  const actId = opts.actId ?? randomUUID();
  onActId(actId);
  const out = await acts.revoke({ actId, installation: opts.installation, cutoff: opts.cutoff, expectPrevious: opts.expectPrevious, reason: opts.reason, operator, at });
  return { command: "revoke", registry: ref, replayed: out.replayed, revokedBefore: iso(out.revokedBefore), audit: out.audit };
};
