// The token profiles the policy authority issues (RFC 8725). They share a
// signing key but never a validation profile: each has its own `typ`, audience
// and lifetime, the algorithm is fixed, and the issuer is fixed. A session
// token presented to the broker, or an execution or session token presented
// as an invocation, fails verification rather than being read as another kind.
//
//   invocation aud=policy typ=gc-invocation+jwt 30 min one logical invocation,
//                                                      issued to the gateway
//   session   aud=policy  typ=gc-session+jwt  ~15 min  one compile's admission
//   execution aud=broker  typ=gc-exec+jwt     <=60 s   one broker operation
//   replay    aud=broker  typ=gc-replay+jwt   <=60 s   one write's recorded
//                                                      outcome, and nothing else
//   admission aud=policy  typ=gc-admission+jwt 15 min  one admitted plan,
//                                                      held by the gateway and
//                                                      presented at each snapshot
//   preview-context aud=policy typ=gc-preview-context+jwt 60 s  the installation
//                                                      the gateway attests for a
//                                                      system preview of one
//                                                      language (I3p)
//   preview   aud=preview typ=gc-preview+jwt  5 min   one signed-in user's
//                                                      view of one task chain,
//                                                      held by the form page
//
// PROFILES is the one schema both issuance (every signer) and verification
// use (spec TOKEN-01): `typ`, audience, issued and maximum lifetime, and the
// claims each profile must carry. Claims a later release requires (execution
// provenance, admission plans) join their profile with that release.

import { SignJWT, jwtVerify, importJWK, createLocalJWKSet, decodeProtectedHeader } from "jose";
import { randomUUID } from "node:crypto";
import { GRAFFITICODE, isInstallationId } from "@graffiticode/common/installations";

export const ISSUER = "urn:graffiticode:policy";
export const ALG = "ES256";

// How far ahead of the verifier's clock an `iat` may be. Signers and verifiers
// run on different machines.
export const CLOCK_SKEW_SECONDS = 10;

// Every profile's registered claims, set by issuance and never by a caller.
export const RESERVED_CLAIMS = Object.freeze(["iss", "aud", "iat", "exp", "nbf", "jti"]);

const STRING = "string";
const NUMBER = "number";
const BOOLEAN = "boolean";
const STRINGS = "string[]";
const OBJECT = "object";

const CHECKS = {
  [STRING]: v => typeof v === "string" && v.length > 0,
  [NUMBER]: v => typeof v === "number" && Number.isFinite(v),
  [BOOLEAN]: v => typeof v === "boolean",
  [STRINGS]: v => Array.isArray(v) && v.every(s => typeof s === "string"),
  [OBJECT]: v => v !== null && typeof v === "object" && !Array.isArray(v),
};
const isType = (value, type) => CHECKS[type](value);

// Installations (I2.2, docs/installation-boundary-plan.md item 5). Every
// profile may carry `ins`, the installation of the record it names. It is
// absent for Graffiticode, so Graffiticode's tokens are byte for byte what
// they were, and present (never "graffiticode") for every other
// installation. Wherever a token is verified against a record, the claim
// must be that record's installation, and registered now:
//   invocation  Policy, at snapshot, plan lookup and admission: the invocation
//   session     Policy, at mint and a command stage's binds: the command, the
//               publication, or the connection it names
//   admission   Policy, at snapshot: the invocation, with its invocation token
//   execution   Policy, at authorize-execution, as session; Broker (I2b)
//               scopes item resources by it, without Policy's records
//   replay      as execution
//   render      the API and the console, which check `sub`'s task access;
//               tasks aren't per installation, so it is for audit
//   preview     as render
// A claim that disagrees with its record is that profile's bad token.
export const installationClaim = (installation: string): { ins?: string } =>
  (installation === GRAFFITICODE ? {} : { ins: installation });
export const claimedInstallation = (claims: Record<string, unknown>): string =>
  (claims.ins === undefined ? GRAFFITICODE : String(claims.ins));

const profile = ({ typ, audience, ttlSeconds, required, optional = {}, rule = null }) => Object.freeze({
  typ,
  audience,
  ttlSeconds,
  maxTtlSeconds: ttlSeconds,
  required: Object.freeze(required),
  optional: Object.freeze({ ...optional, ins: STRING }),
  rule,
});

// Contract v3 (docs/c5-l0013-commands-plan.md decision 6). A connection is
// optional only in a v3 token; a v2 or v1 token keeps every connection claim
// it always had. The connection claims travel together.
const SCOPED = 3;
const CONNECTION_CLAIMS = ["own", "conn", "backend"];
const presentCount = (claims, names) => names.filter(n => claims[n] !== undefined).length;
const scopedOnly = claims => {
  if (claims.cv !== SCOPED) throw new Error("token claim conn is missing or not a string");
};
// A plan's authority (invocation, admission): its connection, unless v3.
const connectionUnlessScoped = claims => {
  if (claims.conn === undefined) scopedOnly(claims);
};
// A session: its connection's claims, all or none, and none only under v3.
// A v3 session is always bound to its admitted plan (`pld`), with or without a
// connection; v1/v2 sessions keep `pld` optional as before.
const sessionConnection = claims => {
  const n = presentCount(claims, CONNECTION_CLAIMS);
  if (n !== 0 && n !== CONNECTION_CLAIMS.length) throw new Error("token connection claims own, conn and backend go together");
  if (n === 0) scopedOnly(claims);
  if (claims.cv === SCOPED && claims.pld === undefined) throw new Error("token claim pld is required for a contract v3 session");
};
// An execution or replay token selects exactly one scope: a connection (own,
// conn, backend) or an item (`scp`, v3 only).
const oneScope = claims => {
  const n = presentCount(claims, CONNECTION_CLAIMS);
  if (n !== 0 && n !== CONNECTION_CLAIMS.length) throw new Error("token connection claims own, conn and backend go together");
  const item = claims.scp !== undefined;
  if (item === (n !== 0)) throw new Error("token must select exactly one scope");
  if (item) {
    scopedOnly(claims);
    const { scp } = claims;
    const keys = Object.keys(scp).sort().join(",");
    if (keys !== "id,kind" || scp.kind !== "item" || typeof scp.id !== "string" || scp.id === "") throw new Error("token claim scp is not an item scope");
  }
};

export const PROFILES = Object.freeze({
  // A retry past expiry sends its idempotency key again and gets the same
  // invocation in a fresh token.
  invocation: profile({
    typ: "gc-invocation+jwt",
    audience: "urn:graffiticode:policy",
    ttlSeconds: 30 * 60,
    required: { sub: STRING, inv: STRING, seq: NUMBER },
    optional: { conn: STRING, pub: STRING, cv: NUMBER },
    rule: connectionUnlessScoped,
  }),
  session: profile({
    typ: "gc-session+jwt",
    audience: "urn:graffiticode:policy",
    ttlSeconds: 15 * 60,
    required: { sub: STRING, lang: STRING, inv: STRING, stg: STRING, rv: NUMBER, fns: STRINGS },
    // Contract v2 (W4): `cv` on every session; a user session bound to an
    // admitted plan adds `pld` (its digest) and `bind` (its stage).
    // `rpl`: a replay-only session (P1b), for a plan whose registry version
    // has left the window: its mints are replay tokens.
    // B5: a command's session names the command (`cmd`) and the owner's
    // fencing generation (`fg`). Optional for every legacy session; Policy
    // requires them for a command's (decision 6).
    optional: { own: STRING, conn: STRING, backend: STRING, pub: STRING, sys: BOOLEAN, cv: NUMBER, pld: STRING, bind: OBJECT, rpl: BOOLEAN, cmd: STRING, fg: NUMBER },
    rule: sessionConnection,
  }),
  execution: profile({
    typ: "gc-exec+jwt",
    audience: "urn:graffiticode:broker",
    ttlSeconds: 60,
    // `prv` (provenance.js) is required with Broker relying on it (W2): a token
    // from a Policy that predates it is refused, and the caller mints a fresh
    // one for the same operation. `pub` names a publication's.
    required: { sub: STRING, lang: STRING, fn: STRING, op: STRING, sid: STRING, opid: STRING, argd: STRING, rv: NUMBER, prv: STRING },
    // Contract v2 (W4): `cv`, and for user provenance the plan (`pld`) and
    // stage (`stg`) its session was bound to. `sexp`: a system preview
    // session's expiry (epoch seconds), on every token minted under one, so
    // Broker's per-session signature slots outlive every token the session
    // can produce.
    // The scope it selects: a connection (`own`, `conn`, `backend`), or under
    // contract v3 an item (`scp`), exactly one.
    optional: { own: STRING, conn: STRING, backend: STRING, scp: OBJECT, pub: STRING, cv: NUMBER, pld: STRING, stg: STRING, sexp: NUMBER, cmd: STRING, fg: NUMBER },
    rule: oneScope,
  }),
  // A retry's way back to a write's recorded outcome once the plan's registry
  // version has left the window (docs/graffiticode-interpreter-plan.md, P1b).
  // The same claims as an execution token, but its own typ, so it can never
  // be read as one: Broker accepts it only to return a receipt that already
  // exists, and Policy authorizes it only for a replay step.
  replay: profile({
    typ: "gc-replay+jwt",
    audience: "urn:graffiticode:broker",
    ttlSeconds: 60,
    required: { sub: STRING, lang: STRING, fn: STRING, op: STRING, sid: STRING, opid: STRING, argd: STRING, rv: NUMBER, prv: STRING },
    optional: { own: STRING, conn: STRING, backend: STRING, scp: OBJECT, cv: NUMBER, pld: STRING, stg: STRING, cmd: STRING, fg: NUMBER },
    rule: oneScope,
  }),
  // C5: a render grant. Lets L0013's camera render exactly one private item's
  // pinned task for one reserved capture, as the command's subject (`sub`),
  // never as that user in general. Its own typ and audience, so it is never
  // read as any other token; accepted only by the console's form resolver and
  // the API's /form and /data reads, which check `sub`'s access to exactly
  // `tsk`. Bound to the item (`itm`), the task chain its reservation pinned
  // (`tsk`), and the capture: command, owner generation, stage, occurrence and
  // capture sequence. Five minutes at most; recovery asks for a fresh one.
  render: profile({
    typ: "gc-render+jwt",
    audience: "urn:graffiticode:render",
    ttlSeconds: 5 * 60,
    required: { sub: STRING, itm: STRING, tsk: STRING, cmd: STRING, fg: NUMBER, stg: STRING, occ: STRING, cseq: NUMBER },
  }),
  // A preview grant. Lets a form page load and recompile exactly one task
  // chain (`tsk`) in language `lang` as its signed-in user (`sub`), and do
  // nothing else as that user: it is the page's credential in place of the
  // user's own token, which never reaches the page. Issued to the gateway
  // only, for a user whose own token Policy verified (POST /v1/preview-grants).
  // Its own typ and audience, so it is never read as any other token, and the
  // API accepts it only in its own header, on GET /data and POST /compile for
  // exactly `tsk`, through no connection or publication, and on the stateless
  // POST /preview/sign. Five minutes; the page's host asks for a fresh one.
  preview: profile({
    typ: "gc-preview+jwt",
    audience: "urn:graffiticode:preview",
    ttlSeconds: 5 * 60,
    required: { sub: STRING, tsk: STRING, lang: STRING },
  }),
  // One admitted plan for one invocation (W4): issued to the gateway by
  // admission, and presented with each stage's snapshot. Policy's audience.
  admission: profile({
    typ: "gc-admission+jwt",
    audience: "urn:graffiticode:policy",
    ttlSeconds: 15 * 60,
    required: { sub: STRING, inv: STRING, pld: STRING, cv: NUMBER },
    optional: { conn: STRING },
    rule: connectionUnlessScoped,
  }),
  // I3p: the installation the gateway attested (`ins`; absent, Graffiticode)
  // for a system preview of one language. Issued to the gateway
  // (POST /v1/preview-contexts), carried by the language server, and read
  // only by /v1/preview-session, which takes the installation from it and
  // from nothing the compiler says. Its own typ, so no other token is read as
  // one. A minute: it names no user, connection or invocation, only what the
  // gateway attests for every request of that installation.
  previewContext: profile({
    typ: "gc-preview-context+jwt",
    audience: "urn:graffiticode:policy",
    ttlSeconds: 60,
    required: { lang: STRING },
  }),
});

const profileNamed = name => {
  const found = Object.prototype.hasOwnProperty.call(PROFILES, name) ? PROFILES[name] : null;
  if (!found) throw new Error(`unknown token profile ${name}`);
  return found;
};

// The claims a profile requires are present with the right types, and its
// optional ones, when present, too.
const checkProfileClaims = (prof, claims) => {
  for (const [name, type] of Object.entries(prof.required)) {
    if (!isType(claims[name], type)) throw new Error(`token claim ${name} is missing or not a ${type}`);
  }
  for (const [name, type] of Object.entries(prof.optional)) {
    if (claims[name] !== undefined && !isType(claims[name], type)) throw new Error(`token claim ${name} is not a ${type}`);
  }
  if (claims.ins !== undefined && (!isInstallationId(claims.ins) || claims.ins === GRAFFITICODE)) {
    throw new Error("token claim ins is not another installation's id");
  }
  if (prof.rule) prof.rule(claims);
};

const nowSeconds = () => Math.floor(Date.now() / 1000);

// The protected header and payload of a token, built the same way by every
// signer so that the local and KMS signers issue identical tokens for the same
// input.
export const tokenParts = ({ claims, profile: prof, kid, now, jti }) => {
  if (typeof kid !== "string" || kid === "") throw new Error("signer has no kid");
  const reserved = RESERVED_CLAIMS.filter(c => Object.prototype.hasOwnProperty.call(claims, c));
  if (reserved.length) throw new Error(`claims may not set ${reserved.join(", ")}`);
  checkProfileClaims(prof, claims);
  if (!(prof.ttlSeconds > 0 && prof.ttlSeconds <= prof.maxTtlSeconds)) throw new Error("token lifetime exceeds its profile");
  const header = { alg: ALG, kid, typ: prof.typ };
  const payload = { ...claims, iss: ISSUER, aud: prof.audience, iat: now, exp: now + prof.ttlSeconds, jti };
  return { header, payload };
};

// A signer holds the private key; verification needs only the public JWKS.
// (Production signs through Cloud KMS; this local signer is for tests and
// local development.) `now` and `newJti` are injectable so that signers can be
// compared.
export const createLocalSigner = async ({ privateJwk, kid, now = nowSeconds, newJti = () => String(randomUUID()) }) => {
  const key = await importJWK(privateJwk, ALG);
  return {
    kid,
    sign: async (claims, prof) => {
      const { header, payload } = tokenParts({ claims, profile: prof, kid, now: now(), jti: newJti() });
      return new SignJWT(payload).setProtectedHeader(header).sign(key);
    },
  };
};

export const issueToken = async (signer, profileName, claims) => signer.sign(claims, profileNamed(profileName));

// Verifies with the profile's fixed algorithm, issuer, audience and `typ`,
// then everything else the profile requires: a key id the JWKS names, a token
// id, an issued-at time not in the future, an expiry no further from it than
// the profile's maximum lifetime, and the profile's claims. Expiry is checked
// here, independently of any storage TTL.
export const verifyToken = async (jwks, profileName, token, options: { currentDate?: Date } = {}) => {
  const { currentDate } = options;
  const prof = profileNamed(profileName);
  let kid;
  try {
    ({ kid } = decodeProtectedHeader(token));
  } catch {
    throw new Error("token header is malformed");
  }
  if (typeof kid !== "string" || kid === "") throw new Error("token has no kid");
  if (typeof jwks !== "function" && !(jwks.keys || []).some(k => k.kid === kid)) {
    throw new Error("token kid is not in the key set");
  }
  const keySet = typeof jwks === "function" ? jwks : createLocalJWKSet(jwks);
  const { payload, protectedHeader } = await jwtVerify(token, keySet, {
    algorithms: [ALG],
    issuer: ISSUER,
    audience: prof.audience,
    typ: prof.typ,
    requiredClaims: ["iat", "exp", "jti"],
    currentDate,
  });
  const now = Math.floor((currentDate ?? new Date()).getTime() / 1000);
  if (typeof payload.jti !== "string" || payload.jti === "") throw new Error("token jti is missing");
  if (typeof payload.exp !== "number" || typeof payload.iat !== "number") throw new Error("token is missing iat or exp");
  if (payload.iat > now + CLOCK_SKEW_SECONDS) throw new Error("token iat is in the future");
  if (payload.exp <= payload.iat || payload.exp - payload.iat > prof.maxTtlSeconds) {
    throw new Error("token lifetime exceeds its profile");
  }
  checkProfileClaims(prof, payload);
  return { claims: payload, header: protectedHeader };
};
