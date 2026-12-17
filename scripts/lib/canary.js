/* eslint-disable camelcase -- Learnosity wire fields are snake_case */
// The W0 canary (capability plan W0, docs/protected-execution.md): an end-to-end
// check of protected execution, run as the dedicated canary account through its
// sandbox connection, usually while protected execution is otherwise paused.
// Everything it needs is injected, so it can be tested without the cloud
// (scripts/test/canary.test.js). Entry point: scripts/canary.js.
//
// Gateway path, as the canary user (gateway -> L0176 -> Policy -> Broker):
//   preview   POST /compile of a preview program through the connection
//             returns a signed preview request
//   write     POST /compile of a save program returns the saved item, and the
//             same request again (same idempotency key, a fresh execution
//             token for the same operation) returns the same outcome
//   effects   (W3b, spec FAIL-01) the write's response says what the save
//             did: one save-to-itembank effect, succeeded, with its steps;
//             the retry's says the same effect was replayed
//   saved read (config.savedRead; READ-01) GET /data of the saved result
//             through the connection, twice: each freshly signed, keeping
//             the saved references, with no save effect; and bounded audit
//             evidence that no write was logged for the connection during
//             the views (a fixed 120 s observation of Policy's and Broker's
//             security-audit records, which must include the views' own
//             read signings)
//
// Direct path, as the gateway and compiler service identities (the only way
// to hold an execution token):
//   token replay    one preview execution token executes once; reusing it is
//                   refused (409 token-replayed)
//   receipt replay  two fresh write tokens for one operation: the first writes,
//                   the second returns the recorded receipt (replayed: true)
//                   and writes nothing
//   revocation probe (W2: live authorization, owner-permission revocation)
//                   the canary owns its connection, so it narrows its own
//                   permissions to `init` and back. A fresh token for an
//                   operation that already wrote is refused once narrowed
//                   (authorization-denied:not-granted) and writes nothing; a
//                   token minted before narrowing records `failed` with no
//                   step taken. The exact original permissions are restored
//                   in a finally and read back; any mismatch fails the run.
//                   Real grant revocation is covered by Broker's tests.
//   author removed  (registry v7, AUTHOR-01 closed by removal) for the
//                   connection's own owner, who holds every function: Policy's
//                   snapshot leaves `author` out of `allowed`, and Broker,
//                   which has no Author operation, refuses
//                   learnosity.sign-author as operation-mismatch (a v6 Broker
//                   answered operation-not-enabled)
//
// Chain admission (W4, capability plan section F; `chainAdmission`, once the
// canary connection is in api's CHAIN_ADMISSION). The canary looks up the
// gateway's own invocation as the gateway: the same connection, task, input
// digest and idempotency key reuse it, which gives the invocation token
// Policy's plan lookup needs.
//   pinned          the write's invocation is marked and has a plan, every
//                   stage pinned to an approved revision with its tag URL;
//                   L0176's is the revision serving now (which must resolve)
//   L0000 stage     a preview with input data, which api runs as an L0000
//                   stage feeding L0176: both stages pinned, each to the
//                   revision serving its language now
//   denied final stage  (AT-03, live) a chain whose first stage previews and
//                   whose final stage saves, while the canary has narrowed
//                   its own permissions to `init`: refused at admission
//                   (not-granted), with no effects, no signed request in the
//                   response and no plan stored, so no stage ran. The
//                   permissions are restored in a finally and read back.
//   retry across a deploy  (AT-07, live; `retryState`) one run stores its
//                   write's task, key and pinned revision; after L0176 is
//                   deployed, the next run retries it: the same outcome,
//                   replayed, under the same plan, still pinned to the old
//                   revision (no plan-mismatch)
//   direct path     a marked invocation is preflighted at L0176 and admitted
//                   as the gateway would, and its snapshots carry the plan
// Reconciliation (`reconcile`, W5 WRITE-02, once Policy and Broker have it):
//   reconcile      the gateway write, by its key, as the console: applied and
//                  final, every record carrying the operation's mark
// Commands (`command`, C6 slice 5, D1/D3: COMMANDS_L0176=on), as the console
// saves. The write above goes through the compile bridge (D2); this one is the
// same save sent as POST /command.
//   command write  a save of its own program (its own task and stored result)
//                  completes, with a result
//   command write: saved  the command answers its outcome, not the result:
//                  a view through the connection shows the saved item
//   command write retry  the same key answers the same command and outcome,
//                  and the view's references are unchanged (nothing new
//                  written)
//   command status  the command's status URL reads the same outcome
//   command preview refused  a chain with no write isn't a command
//                  (409 no-effects); the console compiles it instead
//   reconcile: command  (with `reconcile`) the command's key reconciles as
//                  the bridge write's does
// With the bridge retired (`bridgeRetired`, D4: the api under test has
// BRIDGE_L0176=off; scripts/canary.js reads it from the deployed revision):
//   gateway write: bridge retired  a compile that would save is refused
//                  `bridge-retired`, with nothing saved
//   gateway write  and its effects, retry and retry effects run as POST
//                  /command: completed, one recorded outcome with its steps,
//                  the same command for the same key, and no new outcome
//   chain admission, the saved read and its audit, the retry across a deploy
//                  and reconcile use that command's record
//   denied final stage  sent as a command: failed, reason not-granted, never
//                  admitted
// Snapshots (`snap`, C5d slice 1 item 5, docs/c5d-snapshot-commands-plan.md):
// as the canary, a capture of a canary-owned item (config.snap) through
// connectionless POST /command, as the console's "Generate thumbnail" is once
// the bridge makes it a command. `snapOnly` runs these checks alone (no
// connection needed). The records come from Policy (the command's result, as
// the gateway) and, through `snapReads` (the operator's credentials), from
// Policy's database (the command's reservations, the item's capture sequence)
// and the thumbnails bucket (the published object's metadata).
//   snap command   the command completes, with a result
//   snap url       the result's url is the item's object in
//                  config.thumbnailBucket: https://storage.googleapis.com/
//                  <bucket>/<item>.png?v=...
//   snap sequence  the published object's captureSequence is the one Policy
//                  reserved for the command (its one reservation)
//   snap command id  the published object's commandId is the command's
//   snap retry     the same key answers the same command and outcome, with
//                  no second reservation (the command's reservations and the
//                  item's next capture sequence unchanged) and no second
//                  capture (the object's generation unchanged)
// With L0013's bridge retired (`snapBridgeRetired`, D4: the api under test has
// BRIDGE_L0013=off; scripts/canary.js reads it from the deployed revision):
//   snap compile: bridge retired  a compile of the same capture, under a new
//                  key, is refused `bridge-retired` and captures nothing (the
//                  item's next capture sequence and the object's generation
//                  unchanged)
// `apiInvoker` (any run): an account whose ID token for the api's URL goes in
// X-Serverless-Authorization on every api request, for a private api (a
// drive's), as the console invokes it.
//
// After the cutover (`afterCutover`, Policy's MIN_CONTRACT_VERSION=2):
//   v1 refused      every new invocation is marked, and a snapshot without
//                   an admitted plan (the v1 shape) is refused, plan-required
//
// Returns one result per check; the caller decides how to report and exit.

import { BASELINE_CHECK, END_EQUALS_START } from "../../packages/deploy/src/canary-checks.js";
import { createHash, randomBytes } from "node:crypto";
import { argsDigest as canonicalDigest } from "@graffiticode/broker";
import { decodeChainId } from "@graffiticode/common/chain";

const ITEM = "item [questions [mcq []] {}]";
export const PREVIEW_PROGRAM = `set-var "lrn-id" "canary" items [${ITEM}] {}..`;
export const SAVE_PROGRAM = `set-var "lrn-id" "canary" save-to-itembank items [${ITEM}] {}..`;
// The command write's own program, so its task and stored result are its own.
export const COMMAND_PROGRAM = `set-var "lrn-id" "canary-command" save-to-itembank items [${ITEM}] {}..`;
// C3 (`l0185Tail`): the command write again, over an L0185 stage that fetches
// (interpreted once INTERPRETER_L0185 is on), so a save's pinned input comes
// from a fetch. Its own program, so its task and stored result are its own.
export const COMMAND_OVER_FETCH_PROGRAM = `set-var "lrn-id" "canary-c3" save-to-itembank items [${ITEM}] {}..`;
export const L0185_FETCH_URL = "https://l0185.graffiticode.org/data/orders.json";
// `fetch "<L0185_FETCH_URL>" {}..`, as L0185's parser writes it.
export const L0185_FETCH_TASK = Object.freeze({
  lang: "0185",
  code: {
    1: { tag: "STR", elts: [L0185_FETCH_URL] },
    2: { tag: "RECORD", elts: [] },
    3: { tag: "FETCH", elts: [1, 2] },
    4: { tag: "EXPRS", elts: [3] },
    5: { tag: "PROG", elts: [4] },
    root: 5,
  },
});

// C5d (`snap`): `snap item "<item>" {}..`, as L0013's parser writes it: the
// console's "Generate thumbnail" program.
export const snapTask = item => ({
  lang: "0013",
  code: {
    1: { tag: "STR", elts: [item] },
    2: { tag: "RECORD", elts: [] },
    3: { tag: "ITEM", elts: [1, 2] },
    4: { tag: "SNAP", elts: [3] },
    5: { tag: "EXPRS", elts: [4] },
    6: { tag: "PROG", elts: [5] },
    root: 6,
  },
});
export const DEFAULT_THUMBNAIL_BUCKET = "graffiticode-thumbnails";
// Where Broker publishes an item's capture (packages/broker/src/gcs.ts
// thumbnailUrl), up to its `?v=` digest.
export const snapUrlPrefix = (bucket, item) => `https://storage.googleapis.com/${bucket}/${item}.png?v=`;

const sha256 = s => createHash("sha256").update(s).digest("hex");
// The gateway's input digest for a compile without options (api's
// inputDigest({})), so the canary can reuse the gateway's invocation.
const NO_OPTIONS_DIGEST = sha256("{}");

// Anything in the output carrying a Learnosity signed request: a `security`
// block (object or JSON text) with a string `signature`, as Items requests
// have, or the security fields merged into the request itself, as the SDK
// signs Questions requests (string `signature`, `consumer_key`, `timestamp`).
const isSecurity = value => Boolean(value) && typeof value === "object" && typeof value.signature === "string";
const isQuestionsSigned = value => isSecurity(value) && typeof value.consumer_key === "string" && typeof value.timestamp === "string";
export const hasSignedRequest = value => {
  if (Array.isArray(value)) return value.some(hasSignedRequest);
  if (value && typeof value === "object") {
    let security = value.security;
    if (typeof security === "string") {
      try { security = JSON.parse(security); } catch { security = null; }
    }
    if (isSecurity(security) || isQuestionsSigned(value)) return true;
    return Object.values(value).some(hasSignedRequest);
  }
  if (typeof value === "string" && (value.includes("\"security\"") || value.includes("\"signature\""))) {
    try { return hasSignedRequest(JSON.parse(value)); } catch { return false; }
  }
  return false;
};

// The save's entries in a compile's effects (api returns them beside data).
const saveEffects = res => (Array.isArray(res.json?.data?.effects) ? res.json.data.effects : []).filter(e => e?.fn === "save-to-itembank");
const describeEffects = effects => effects.length ? effects.map(e => `${e.status}${e.replayed ? " replayed" : ""} steps=${JSON.stringify(e.steps)}`).join("; ") : "no save effect in the response";

// The item references a save wrote (Broker's result: { saved, references }).
// From registry v8 each save writes new records, so the canary collects them
// to archive at the end of a run.
export const savedItemReferences = value => {
  const out = new Set();
  const walk = v => {
    if (Array.isArray(v)) return v.forEach(walk);
    if (!v || typeof v !== "object") return;
    if (v.saved === true && Array.isArray(v.references)) v.references.filter(r => typeof r === "string").forEach(r => out.add(r));
    Object.values(v).forEach(walk);
  };
  walk(value);
  return [...out];
};

// --provider (AT-10 release-verify): what the gateway preview's signed
// request shows about Broker's preview signing, checked against the deployed
// configuration and the preview consumer's operator attestation. Keys appear
// only as fingerprints; nothing signed is printed.
export const keyFingerprint = key => (typeof key === "string" && key ? `...${key.slice(-4)} sha256:${sha256(key).slice(0, 12)}` : null);
// The first signed request in a compile's output, as { api, security, request }:
// a Questions request carries its security fields merged in; an Items request
// wraps { security, request }.
export const signedPreviewRequest = value => {
  if (Array.isArray(value)) {
    for (const v of value) { const found = signedPreviewRequest(v); if (found) return found; }
    return null;
  }
  if (!value || typeof value !== "object") return null;
  if (isQuestionsSigned(value)) return { api: "questions", security: value, request: value };
  let security = value.security;
  if (typeof security === "string") { try { security = JSON.parse(security); } catch { security = null; } }
  if (isSecurity(security)) {
    let request = value.request;
    if (typeof request === "string") { try { request = JSON.parse(request); } catch { request = null; } }
    return { api: "items", security, request: request ?? {} };
  }
  for (const v of Object.values(value)) { const found = signedPreviewRequest(v); if (found) return found; }
  return null;
};
// Learnosity's security time (YYYYMMDD-HHmm, UTC) as epoch ms, or null.
export const learnosityMs = text => {
  const m = /^(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})$/.exec(String(text ?? ""));
  return m ? Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5]) : null;
};
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// provider: { expiresMinutes, previewConnection, attestation: { connectionId,
// consumerKey, expiresAt } | null }. Returns [{ name, ok, detail }].
export const providerChecks = ({ signed, cacheControl, provider, now }) => {
  const checks = [];
  const add = (name, ok, detail) => checks.push({ name: `provider: ${name}`, ok: Boolean(ok), detail });
  if (!signed) {
    add("signed request", false, "no signed request in the gateway preview");
    return checks;
  }
  const consumer = keyFingerprint(signed.security.consumer_key);
  const att = provider.attestation;
  add("preview consumer", att && consumer === att.consumerKey,
    att ? `signed by ${consumer}; the attested preview consumer is ${att.consumerKey}` : "no preview consumer attestation");
  const expires = learnosityMs(signed.security.expires);
  const ahead = expires === null ? null : (expires - now) / 60_000;
  add("expires", ahead !== null && ahead > 0 && ahead <= provider.expiresMinutes + 1,
    expires === null ? "the signed request carries no expires" : `expires ${Math.round(ahead * 10) / 10} min ahead (Broker's limit ${provider.expiresMinutes})`);
  add("pinned fields", signed.request?.type === "local_practice" && UUID.test(String(signed.request?.session_id ?? "")),
    `type ${signed.request?.type ?? "absent"}, session_id ${UUID.test(String(signed.request?.session_id ?? "")) ? "a fresh uuid" : "missing or not a uuid"}`);
  add("no-store", /(^|,)\s*no-store\s*(,|$)/i.test(cacheControl ?? ""), `POST /compile Cache-Control: ${cacheControl ?? "absent"}`);
  const attExpires = att ? Date.parse(att.expiresAt) : NaN;
  add("attestation", att && att.connectionId === provider.previewConnection && attExpires > now,
    att ? `connection ${att.connectionId === provider.previewConnection ? "matches" : `${att.connectionId} isn't`} BROKER_PREVIEW_CONNECTIONS; expires ${att.expiresAt} (${Math.floor((attExpires - now) / 86_400_000)} days)` : "no attestation file");
  return checks;
};

// The saved read's audit observation: how long to keep reading the window's
// audit events after the reads, and how often. Logs arrive late and in no
// order, so the whole period always runs: seeing the reads' own events says
// nothing about whether a write's has arrived yet.
export const AUDIT_OBSERVE_MS = 120_000;
export const AUDIT_POLL_MS = 10_000;
// Between the write and the reads, so the write's own events fall outside the
// window, which is widened by AUDIT_SKEW_MS each side for clock skew.
const READ_GAP_MS = 5_000;
const AUDIT_SKEW_MS = 2_000;
const opidStage = opid => (typeof opid === "string" ? opid.split("/")[1] : undefined);
const isWriteEvent = e => e?.fn === "save-to-itembank" || e?.op === "learnosity.write-items";
// A read signing that counts as the window's positive control: Broker
// executed `init`, successfully, in the `read` stage of the views' own
// invocation. Anything less (a denial, another invocation, another stage)
// says nothing about whether this window's records have arrived.
const opidInvocation = opid => (typeof opid === "string" ? opid.split("/")[0] : undefined);
const isReadSigning = (e, readInvocationId) => e?.event === "execute" && e?.outcome === "allowed" && e?.fn === "init" &&
  opidStage(e?.opid) === "read" && opidInvocation(e?.opid) === readInvocationId;
// Why the views' signatures aren't fresh, without printing any of them.
export const signatureProblems = (signatures, writeSignature) => {
  const problems = [];
  signatures.forEach((s, i) => { if (!s) problems.push(`view ${i + 1} is unsigned`); });
  if (signatures[0] && signatures[0] === signatures[1]) problems.push("both views carry the same signature");
  signatures.forEach((s, i) => { if (s && writeSignature && s === writeSignature) problems.push(`view ${i + 1} reuses the write's signature`); });
  return problems;
};

const hasSavedItem = value => {
  if (Array.isArray(value)) return value.some(hasSavedItem);
  if (value && typeof value === "object") return value.saved === true || Object.values(value).some(hasSavedItem);
  return false;
};

// http({ method, url, headers, body }) -> { status, json }
// idToken(account, audience) -> a Google ID token for that service account
// accessToken() -> the canary user's access token
// parse(src) -> the program's AST (L0176)
// servingRevision(lang) -> the revision serving that language now (W4)
// retryState { load, save, clear } -> the retry across a deploy's record (W4)
// archiveDrafts(itemReferences) -> { archived, failed, reason? }, optional:
//   retires the drafts this run saved (cleanup, never a check)
// auditEvents({ since, until, connectionId }) -> the security-audit records
//   (Policy's and Broker's) for the connection in [since, until] (ISO times),
//   for the saved read's write observation; optional
//
// config.savedRead (default false here; scripts/canary.js turns it on): after
// the gateway write, view the saved result twice through the connection
// (GET /data, READ-01) and check each is freshly signed, keeps the saved
// references, and writes nothing. config.auditCheck (default true) observes
// the audit log for the last; false skips that part only, and says so.
//
// snapReads (with config.snap), the operator's reads:
//   reservations(commandId) -> Policy's reservation records of the command
//   itemCaptures(item)      -> Policy's item-captures record, or null
//   object(bucket, name)    -> { generation, metadata } of the object, or null
// The canary's own owner permissions on its connection, through Policy's console
// routes, as the console caller with the canary's user token. Shared by the run
// (managing) and by recovery (scripts/canary.js --recover).
export const ownerPermissions = async ({ http, idToken, userToken, policyUrl, consoleAccount, connectionId }) => {
  const asConsole = {
    "X-Serverless-Authorization": `Bearer ${await idToken(consoleAccount, policyUrl)}`,
    "X-Caller-Identity": await idToken(consoleAccount, "urn:graffiticode:policy"),
  };
  const manage = (method, path, body) => http({ method, url: `${policyUrl}${path}`, headers: { ...asConsole, Authorization: userToken }, body });
  const current = async () => {
    const listed = await manage("GET", "/v1/connections");
    const mine = Array.isArray(listed.json?.data) ? listed.json.data.find(c => c.connectionId === connectionId) : null;
    if (!mine) throw new Error(`GET /v1/connections: ${listed.status}, ${connectionId} not listed`);
    return mine.ownerPermissions ?? null;
  };
  const setPermissions = async permissions => {
    const res = await manage("PUT", `/v1/connections/${encodeURIComponent(connectionId)}/owner-permissions`, { permissions });
    if (res.status !== 200) throw new Error(`PUT owner-permissions: ${res.status} ${JSON.stringify(res.json?.error ?? null)}`);
  };
  return { current, setPermissions };
};
export { BASELINE_CHECK, END_EQUALS_START, RESTORE_CHECKS } from "../../packages/deploy/src/canary-checks.js";
export const runCanary = async ({ http: send, archiveDrafts = null, auditEvents = null, snapReads = null, idToken, accessToken, parse, config, servingRevision = null, retryState = null, onBaseline = null, beforeNarrow = null, runId = randomBytes(4).toString("hex"), log = () => {}, sleep = ms => new Promise(resolve => setTimeout(resolve, ms)), now = Date.now }) => {
  const {
    apiUrl, policyUrl, brokerUrl, gatewayAccount, compilerAccount, consoleAccount, connectionId, revocationProbe = true,
    chainAdmission = false, afterCutover = false, languageUrl = null, reconcile = false, provider = null,
    savedRead = false, auditCheck = true, command = false, bridgeRetired = false, l0185Tail = false,
    snap = null, snapOnly = false, snapBridgeRetired = false, thumbnailBucket = DEFAULT_THUMBNAIL_BUCKET, apiInvoker = null, apiAudience = null
  } = config;
  const results = [];
  // Every response passes through here, so the run knows each draft it saved.
  const saved = new Set();
  // A private api (`apiInvoker`): its invoker token on every api request. The
  // token's audience is the service's stable URL (`apiAudience`), which Cloud
  // Run requires even when the request goes to a revision's tag URL.
  const apiOrigin = new URL(apiUrl).origin;
  if (apiInvoker && !apiAudience) throw new Error("apiInvoker needs apiAudience, the api service's stable URL");
  let invokerToken = null;
  const toApi = url => {
    try { return new URL(url).origin === apiOrigin; } catch { return false; }
  };
  const http = async request => {
    if (apiInvoker && toApi(request.url)) {
      invokerToken ??= idToken(apiInvoker, apiAudience);
      request = { ...request, headers: { ...(request.headers ?? {}), "X-Serverless-Authorization": `Bearer ${await invokerToken}` } };
    }
    const res = await send(request);
    for (const r of savedItemReferences(res?.json)) saved.add(r);
    return res;
  };
  const record = (name, ok, detail) => {
    results.push({ name, ok, detail });
    log(`${ok ? "PASS" : "FAIL"} ${name}: ${detail}`);
    return ok;
  };
  const attempt = async (name, fn) => {
    try {
      await fn();
    } catch (err) {
      record(name, false, err.message);
    }
  };

  const userToken = await accessToken();
  const asUser = { Authorization: userToken };
  // Private Cloud Run services: the invoker token for the service URL, and the
  // caller identity for its URN, both for the same service account.
  const asService = async (account, url, urn) => ({
    "X-Serverless-Authorization": `Bearer ${await idToken(account, url)}`,
    "X-Caller-Identity": await idToken(account, urn),
  });

  const postTask = async src => {
    const res = await http({ method: "POST", url: `${apiUrl}/task`, headers: asUser, body: { task: { lang: "0176", code: await parse(src) } } });
    const id = res.json?.data?.id;
    if (res.status !== 200 || typeof id !== "string") throw new Error(`POST /task: ${res.status} ${JSON.stringify(res.json?.error ?? null)}`);
    return id;
  };
  const compile = (id, idempotencyKey) =>
    http({ method: "POST", url: `${apiUrl}/compile`, headers: asUser, body: { id, data: {}, connectionId, idempotencyKey } });
  const errorsOf = res => [...(res.json?.data?.errors ?? []), ...(res.json?.errors ?? [])];
  // POST /command (C6, D1), its answer, and a view of a task through the
  // connection (GET /data, the stored result).
  const postCommand = (id, idempotencyKey) =>
    http({ method: "POST", url: `${apiUrl}/command`, headers: asUser, body: { id, data: {}, connectionId, idempotencyKey } });
  const answerOf = res => (res.status === 200 && res.json?.status === "success" ? res.json.data : null);
  const describeRes = res => `${res.status} ${JSON.stringify(res.json?.data ?? res.json?.error ?? null)}`;
  const viewOf = id => http({ method: "GET", url: `${apiUrl}/data?id=${encodeURIComponent(id)}&connection=${encodeURIComponent(connectionId)}`, headers: asUser });
  // A command's answer in the shape a bridged compile names it, for planOf.
  const asCompiled = commandId => ({ json: { data: { command: { commandId } } } });
  const policy = path => `${policyUrl}${path}`;
  const broker = path => `${brokerUrl}${path}`;

  // As the gateway: an invocation (the gateway's own, for the same task, input
  // and key), and its plan.
  const allocate = async ({ taskId, idempotencyKey, inputDigest = NO_OPTIONS_DIGEST, admission = false }) => {
    const res = await http({
      method: "POST",
      url: policy("/v1/invocations"),
      headers: { ...(await asService(gatewayAccount, policyUrl, "urn:graffiticode:policy")), ...asUser },
      body: { connectionId, taskId, inputDigest, idempotencyKey, ...(admission ? { admission: true } : {}) }
    });
    if (typeof res.json?.data?.invocationToken !== "string") throw new Error(`POST /v1/invocations: ${res.status} ${JSON.stringify(res.json?.error ?? null)}`);
    return res.json.data;
  };
  // C6: a key the compile bridge ran as a command has no legacy invocation
  // to look up (Policy refuses that, command-protocol). Its record says what
  // ran instead: its invocation, its admission (the plan's stages, pinned at
  // admission) and its outcome. The compile response names the command.
  const commandOf = res => res?.json?.data?.command?.commandId ?? null;
  const commandRecords = async (commandId, what) => {
    const res = await http({
      method: "GET",
      url: policy(`/v1/commands/${encodeURIComponent(commandId)}/records/${what}`),
      headers: await asService(gatewayAccount, policyUrl, "urn:graffiticode:policy")
    });
    if (res.status !== 200 || !res.json?.data) throw new Error(`GET /v1/commands/${commandId}/records/${what}: ${res.status} ${JSON.stringify(res.json?.error ?? null)}`);
    return res.json.data;
  };
  const commandState = commandId => commandRecords(commandId, "state");
  const commandPlan = admission => (admission
    ? {
        planDigest: admission.planDigest,
        stages: Object.entries(admission.stages ?? {})
          .sort(([a], [b]) => Number(a.slice(1)) - Number(b.slice(1)))
          .map(([stage, a]) => ({ stage, lang: a.lang, revision: a.revision, tagUrl: a.tagUrl, available: typeof a.tagUrl === "string" }))
      }
    : null);
  // The invocation and plan a compile ran under: its command's, when the
  // response (`compiled`) names one, else the gateway's invocation for the key.
  const planOf = async (taskId, idempotencyKey, compiled = null) => {
    const commandId = commandOf(compiled);
    if (commandId) {
      const state = await commandState(commandId);
      return { invocation: { reused: true, contract: 2, invocationId: state.invocationId, command: state }, plan: commandPlan(state.admission) };
    }
    const invocation = await allocate({ taskId, idempotencyKey });
    const res = await http({
      method: "POST",
      url: policy("/v1/invocations/plan"),
      headers: { ...(await asService(gatewayAccount, policyUrl, "urn:graffiticode:policy")), ...asUser },
      body: { invocationToken: invocation.invocationToken }
    });
    if (res.status !== 200 || !res.json?.data) throw new Error(`POST /v1/invocations/plan: ${res.status} ${JSON.stringify(res.json?.error ?? null)}`);
    return { invocation, plan: res.json.data.plan ?? null };
  };
  const allPinned = plan => Boolean(plan) && plan.stages.length > 0 &&
    plan.stages.every(s => s.available === true && typeof s.tagUrl === "string" && typeof s.revision === "string");
  const describePlan = plan => (plan ? `plan ${String(plan.planDigest).slice(0, 12)} ${plan.stages.map(s => `${s.stage}=${s.revision}${s.available ? "" : " (unavailable)"}`).join(" ")}` : "no plan");
  const isWrite = res => res.status === 200 && errorsOf(res).length === 0 && hasSavedItem(res.json?.data);
  const isReplayedWrite = res => {
    const effects = saveEffects(res);
    return effects.length === 1 && effects[0].status === "succeeded" && effects[0].replayed === true;
  };

  // C5d (`snap`): a connectionless capture of a canary-owned item.
  const snapChecks = () => attempt("snap", async () => {
    if (!snapReads) throw new Error("no operator reads for the snapshot check");
    const res = await http({ method: "POST", url: `${apiUrl}/task`, headers: asUser, body: { task: snapTask(snap) } });
    const taskId = res.json?.data?.id;
    if (res.status !== 200 || typeof taskId !== "string") throw new Error(`POST /task (L0013): ${res.status} ${JSON.stringify(res.json?.error ?? null)}`);
    const key = `canary:${runId}:snap`;
    // No connectionId: a capture needs none (C5, COMMAND_SCOPES=on).
    const postSnap = () => http({ method: "POST", url: `${apiUrl}/command`, headers: asUser, body: { id: taskId, data: {}, idempotencyKey: key } });
    const first = await postSnap();
    const answer = answerOf(first);
    const done = Boolean(answer) && !answer.protocol && typeof answer.commandId === "string" && answer.outcome === "completed" && answer.result === "available";
    if (!record("snap command", done, done ? `command ${answer.commandId} completed for ${snap}` : describeRes(first))) return;
    const { commandId } = answer;

    // The result Policy recorded: L0013's `{ url, item }`.
    const { result } = await commandRecords(commandId, "result");
    let value = null;
    try { value = JSON.parse(result?.text); } catch { /* not JSON */ }
    const url = typeof value?.url === "string" ? value.url : null;
    const prefix = snapUrlPrefix(thumbnailBucket, snap);
    const underBucket = Boolean(url) && url.startsWith(prefix) && url.length > prefix.length;
    record("snap url", underBucket, !url
      ? `no url in the command's result: ${String(result?.text ?? "no result").slice(0, 200)}`
      : underBucket ? url : `${url} is not ${prefix}...`);

    // The reservation Policy made, and what Broker published.
    const name = `${snap}.png`;
    const where = `gs://${thumbnailBucket}/${name}`;
    const reservations = await snapReads.reservations(commandId);
    const object = await snapReads.object(thumbnailBucket, name);
    const reservation = reservations.length === 1 ? reservations[0] : null;
    const reserved = reservation?.captureSequence ?? null;
    const meta = object?.metadata ?? {};
    const published = meta.captureSequence ?? null;
    const sameSequence = Boolean(object) && Number.isSafeInteger(reserved) && reservation.item === snap && published === String(reserved);
    record("snap sequence", sameSequence, !object
      ? `nothing published at ${where}`
      : reservations.length !== 1
        ? `${reservations.length} reservations for command ${commandId}, expected 1`
        : reservation.item !== snap
          ? `the reservation is for ${reservation.item}, not ${snap}`
          : `reserved ${reserved}, published ${published ?? "none"} at ${where} (generation ${object.generation})`);
    record("snap command id", Boolean(object) && meta.commandId === commandId, !object
      ? `nothing published at ${where}`
      : `${where} names command ${meta.commandId ?? "none"}${meta.commandId === commandId ? "" : `, not ${commandId}`}`);

    // The same key again: the same command, nothing reserved or captured again.
    const capturesBefore = await snapReads.itemCaptures(snap);
    const again = answerOf(await postSnap());
    const reservationsAfter = await snapReads.reservations(commandId);
    const objectAfter = await snapReads.object(thumbnailBucket, name);
    const capturesAfter = await snapReads.itemCaptures(snap);
    const problems = [];
    if (!again) problems.push("no answer for the same key");
    else {
      if (again.commandId !== commandId) problems.push(`command ${again.commandId}, not ${commandId}`);
      if (again.outcome !== answer.outcome) problems.push(`outcome ${again.outcome}, not ${answer.outcome}`);
    }
    if (reservationsAfter.length !== reservations.length || reservationsAfter.some(r => r.captureSequence !== reserved)) {
      problems.push(`the command's reservations ${JSON.stringify(reservations.map(r => r.captureSequence))} became ${JSON.stringify(reservationsAfter.map(r => r.captureSequence))}`);
    }
    // Each observation must exist before it is compared: a counter or a
    // generation missing from both reads is a failed observation, never "unchanged".
    const nextBefore = capturesBefore?.nextCaptureSequence ?? null;
    const nextAfter = capturesAfter?.nextCaptureSequence ?? null;
    const validNext = n => Number.isSafeInteger(n) && Number.isSafeInteger(reserved) && n > reserved;
    if (!validNext(nextBefore) || !validNext(nextAfter)) {
      problems.push(`the item's next capture sequence isn't readable past the reserved ${reserved ?? "none"} (before ${nextBefore ?? "none"}, after ${nextAfter ?? "none"})`);
    } else if (nextBefore !== nextAfter) {
      problems.push(`the item's next capture sequence moved from ${nextBefore} to ${nextAfter}`);
    }
    const validGeneration = g => typeof g === "string" && /^[1-9][0-9]*$/.test(g);
    const genBefore = object?.generation ?? null;
    const genAfter = objectAfter?.generation ?? null;
    if (!validGeneration(genBefore) || !validGeneration(genAfter)) {
      problems.push(`${where} has no readable generation (before ${genBefore ?? "none"}, after ${genAfter ?? "none"})`);
    } else if (genBefore !== genAfter) {
      problems.push(`${where} changed generation ${genBefore} -> ${genAfter}`);
    }
    if (reservationsAfter.length !== 1) problems.push(`${reservationsAfter.length} reservations after the retry, expected 1`);
    record("snap retry", problems.length === 0, problems.length === 0
      ? `the same command and outcome for the same key; one reservation, next capture sequence ${nextAfter ?? "none"} and generation ${objectAfter?.generation ?? "none"} unchanged`
      : problems.join("; "));

    // D4: the same capture as a compile is refused, and captures nothing.
    if (snapBridgeRetired) {
      const refused = await compile(taskId, `${key}:compile`);
      const codes = errorsOf(refused).map(e => e?.code ?? e?.message);
      const objectRefused = await snapReads.object(thumbnailBucket, name);
      const capturesRefused = await snapReads.itemCaptures(snap);
      const nextRefused = capturesRefused?.nextCaptureSequence ?? null;
      const unchanged = validNext(nextRefused) && nextRefused === nextAfter && validGeneration(objectRefused?.generation ?? null) && objectRefused.generation === genAfter;
      record("snap compile: bridge retired", refused.status === 200 && codes.includes("bridge-retired") && unchanged,
        `${refused.status} ${JSON.stringify(codes)}; next capture sequence ${nextAfter ?? "none"} -> ${nextRefused ?? "none"}, generation ${genAfter ?? "none"} -> ${objectRefused?.generation ?? "none"}`);
    }
  });
  if (snapOnly) {
    if (!snap) throw new Error("snapOnly needs config.snap");
    await snapChecks();
    return { ok: results.length > 0 && results.every(r => r.ok), results, cleanup: { saved: 0, archived: 0, failed: 0, skipped: null } };
  }

  // The retry across a deploy (W4): a write recorded by an earlier run, under
  // a plan pinned to the revision that served then, retried now.
  const pending = chainAdmission && retryState ? await retryState.load() : null;
  if (pending) {
    await attempt("retry across a deploy", async () => {
      const now = servingRevision ? await servingRevision("0176") : null;
      if (!record("retry across a deploy: deployed", Boolean(now) && now !== pending.revision,
        now === pending.revision ? `L0176 still serves ${now}, the revision the write was pinned to; deploy L0176, then run the canary again` : `pinned ${pending.revision}, serving ${now}`)) return;
      if (bridgeRetired) {
        // D4: the retry is a command; its record answers, and nothing runs again.
        const res = await postCommand(pending.taskId, pending.key);
        const answer = answerOf(res);
        const { plan } = answer ? await planOf(pending.taskId, pending.key, asCompiled(answer.commandId)) : { plan: null };
        const { outcomes } = answer ? await commandRecords(answer.commandId, "outcomes") : { outcomes: [] };
        const samePlan = plan?.planDigest === pending.planDigest && plan.stages.every(s => s.revision === pending.revision);
        const ok = answer?.outcome === "completed" && outcomes.length === 1 && samePlan;
        record("retry across a deploy", ok, ok
          ? `the same command, completed on ${pending.revision} under the same plan, one write`
          : `${describeRes(res)}; ${outcomes.length} outcome(s); ${describePlan(plan)}`);
        if (ok) await retryState.clear();
        return;
      }
      const again = await compile(pending.taskId, pending.key);
      const { plan } = await planOf(pending.taskId, pending.key, again);
      const samePlan = plan?.planDigest === pending.planDigest && plan.stages.every(s => s.revision === pending.revision);
      const ok = isWrite(again) && isReplayedWrite(again) && samePlan;
      record("retry across a deploy", ok, ok
        ? `replayed on ${pending.revision} under the same plan`
        : `${again.status} ${JSON.stringify(errorsOf(again))} ${describeEffects(saveEffects(again))}; ${describePlan(plan)}`);
      if (ok) await retryState.clear();
    });
  }

  // Gateway path.
  await attempt("gateway preview", async () => {
    const id = await postTask(PREVIEW_PROGRAM);
    const res = await compile(id, `canary:${runId}:preview`);
    const errors = errorsOf(res);
    record("gateway preview", res.status === 200 && errors.length === 0 && hasSignedRequest(res.json?.data),
      res.status === 200 && errors.length === 0 ? (hasSignedRequest(res.json?.data) ? "signed preview returned" : "no signed request in the output") : `${res.status} ${JSON.stringify(errors)}`);
    if (provider) {
      for (const c of providerChecks({ signed: signedPreviewRequest(res.json?.data), cacheControl: res.headers?.["cache-control"] ?? null, provider, now: now() })) record(c.name, c.ok, c.detail);
    }
  });
  let saveTaskId = null;
  let saveKey = null;
  // What the write produced, for the saved read: its references and the
  // signature its own render carried.
  let savedWrite = null;
  await attempt("gateway write", async () => {
    saveTaskId = await postTask(SAVE_PROGRAM);
    const key = `canary:${runId}:save`;
    saveKey = key;
    // What the write ran as, for the plan: the bridged compile's response, or
    // the command's answer in that shape.
    let ran;
    if (bridgeRetired) {
      // D4: a compile that would save is refused, and starts nothing.
      const refused = await compile(saveTaskId, `${key}:compile`);
      const codes = errorsOf(refused).map(e => e?.code ?? e?.message);
      record("gateway write: bridge retired", refused.status === 200 && codes.includes("bridge-retired") && !hasSavedItem(refused.json?.data) && saveEffects(refused).length === 0,
        `${refused.status} ${JSON.stringify(codes)}, ${saveEffects(refused).length} effects`);
      // The save itself, as a command.
      const first = await postCommand(saveTaskId, key);
      const answer = answerOf(first);
      const done = Boolean(answer) && typeof answer.commandId === "string" && answer.outcome === "completed" && answer.result === "available";
      if (!record("gateway write", done, done ? `command ${answer.commandId} completed` : describeRes(first))) return;
      ran = asCompiled(answer.commandId);
      const shown = await viewOf(saveTaskId);
      savedWrite = { references: savedItemReferences(shown.json?.data), signature: null, response: ran };
      const { outcomes } = await commandRecords(answer.commandId, "outcomes");
      record("gateway write effects", outcomes.length === 1 && outcomes[0].outcome === "completed" && Array.isArray(outcomes[0].steps) && outcomes[0].steps.length > 0,
        `${outcomes.length} outcome(s): ${outcomes.map(o => `${o.outcome} steps=${JSON.stringify(o.steps ?? [])}`).join("; ")}`);
      const again = answerOf(await postCommand(saveTaskId, key));
      record("gateway write retry", Boolean(again) && again.commandId === answer.commandId && again.outcome === "completed",
        again ? `command ${again.commandId} ${again.outcome} for the same idempotency key` : "no answer");
      const { outcomes: after } = await commandRecords(answer.commandId, "outcomes");
      record("gateway write retry effects", after.length === outcomes.length,
        `${after.length} outcome(s) after the retry, ${outcomes.length} before: nothing written again`);
    } else {
      const first = await compile(saveTaskId, key);
      const ok = first.status === 200 && errorsOf(first).length === 0 && hasSavedItem(first.json?.data);
      if (!record("gateway write", ok, ok ? "draft saved through the connection" : `${first.status} ${JSON.stringify(errorsOf(first))}`)) return;
      ran = first;
      savedWrite = { references: savedItemReferences(first.json?.data), signature: signedPreviewRequest(first.json?.data)?.security?.signature ?? null, response: first };
      const wrote = saveEffects(first);
      record("gateway write effects", wrote.length === 1 && wrote[0].status === "succeeded" && !wrote[0].replayed && Array.isArray(wrote[0].steps) && wrote[0].steps.length > 0,
        describeEffects(wrote));
      const again = await compile(saveTaskId, key);
      const same = again.status === 200 && errorsOf(again).length === 0 && hasSavedItem(again.json?.data);
      record("gateway write retry", same, same ? "same outcome for the same idempotency key" : `${again.status} ${JSON.stringify(errorsOf(again))}`);
      const replayed = saveEffects(again);
      record("gateway write retry effects", replayed.length === 1 && replayed[0].status === "succeeded" && replayed[0].replayed === true,
        describeEffects(replayed));
    }
    if (!chainAdmission) return;
    // W4: that write ran under a plan, pinned to approved revisions.
    const { invocation, plan } = await planOf(saveTaskId, key, ran);
    // Evidence, not assumption: without the serving revision the check fails.
    const serving = servingRevision ? await servingRevision("0176") : null;
    const l0176 = plan ? plan.stages.filter(s => s.lang === "0176") : [];
    const pinned = invocation.reused === true && invocation.contract === 2 && allPinned(plan) &&
      typeof serving === "string" && l0176.length > 0 && l0176.every(s => s.revision === serving);
    record("chain admission: pinned", pinned, invocation.reused !== true
      ? "the gateway's invocation for this write wasn't found"
      : `contract ${invocation.contract}, ${describePlan(plan)}, ${typeof serving === "string" ? `L0176 serving ${serving}` : "L0176's serving revision unknown"}`);
    if (pinned && retryState && !pending) {
      await retryState.save({ taskId: saveTaskId, key, revision: plan.stages[0].revision, planDigest: plan.planDigest });
      log("recorded this write for the retry across a deploy: deploy L0176, then run the canary again");
    }
  });

  // C6 slice 5 (`command`): the save as a command, as the console sends it.
  let commandKey = null;
  if (command) {
    const view = viewOf;
    const describe = describeRes;
    await attempt("command write", async () => {
      const taskId = await postTask(COMMAND_PROGRAM);
      const key = `canary:${runId}:command`;
      commandKey = key;
      const first = await postCommand(taskId, key);
      const answer = answerOf(first);
      const done = Boolean(answer) && !answer.protocol && typeof answer.commandId === "string" && answer.outcome === "completed" && answer.result === "available";
      if (!record("command write", done, done ? `command ${answer.commandId} completed` : describe(first))) return;
      const before = await view(taskId);
      const references = savedItemReferences(before.json?.data);
      const shown = before.status === 200 && errorsOf(before).length === 0 && hasSavedItem(before.json?.data) && references.length > 0;
      record("command write: saved", shown, shown ? `the view shows ${JSON.stringify(references)}` : `${before.status} ${JSON.stringify(errorsOf(before))}`);
      const again = answerOf(await postCommand(taskId, key));
      const after = await view(taskId);
      const same = Boolean(again) && again.commandId === answer.commandId && again.outcome === "completed" &&
        JSON.stringify(savedItemReferences(after.json?.data).sort()) === JSON.stringify([...references].sort());
      record("command write retry", same, same
        ? "the same command and outcome for the same key; the view's references are unchanged"
        : `${JSON.stringify(again)}; the view shows ${JSON.stringify(savedItemReferences(after.json?.data))}`);
      const status = await http({ method: "GET", url: `${apiUrl}${answer.statusUrl}`, headers: asUser });
      const read = answerOf(status);
      record("command status", Boolean(read) && read.commandId === answer.commandId && read.outcome === "completed",
        read ? `${answer.statusUrl}: ${read.outcome}` : describe(status));
    });
    if (l0185Tail) {
      await attempt("command over L0185", async () => {
        const saveId = await postTask(COMMAND_OVER_FETCH_PROGRAM);
        const res = await http({ method: "POST", url: `${apiUrl}/task`, headers: asUser, body: { task: L0185_FETCH_TASK } });
        const fetchId = res.json?.data?.id;
        if (res.status !== 200 || typeof fetchId !== "string") throw new Error(`POST /task (L0185): ${res.status} ${JSON.stringify(res.json?.error ?? null)}`);
        const id = `${saveId}+${fetchId}`;
        const key = `canary:${runId}:command-l0185`;
        const first = await postCommand(id, key);
        const answer = answerOf(first);
        const done = Boolean(answer) && typeof answer.commandId === "string" && answer.outcome === "completed" && answer.result === "available";
        if (!record("command over L0185", done, done ? `command ${answer.commandId} completed over ${L0185_FETCH_URL}` : describeRes(first))) return;
        const shown = await viewOf(id);
        const references = savedItemReferences(shown.json?.data);
        const ok = shown.status === 200 && errorsOf(shown).length === 0 && hasSavedItem(shown.json?.data) && references.length > 0;
        record("command over L0185: saved", ok, ok ? `the view shows ${JSON.stringify(references)}` : `${shown.status} ${JSON.stringify(errorsOf(shown))}`);
        // The same key again: the same command and outcome, and no second write.
        const again = answerOf(await postCommand(id, key));
        const after = await viewOf(id);
        const same = Boolean(again) && again.commandId === answer.commandId && again.outcome === "completed" &&
          JSON.stringify(savedItemReferences(after.json?.data).sort()) === JSON.stringify([...references].sort());
        record("command over L0185 retry", same, same
          ? "the same command and outcome for the same key; the view's references are unchanged"
          : `${JSON.stringify(again)}; the view shows ${JSON.stringify(savedItemReferences(after.json?.data))}`);
      });
    }
    await attempt("command preview refused", async () => {
      const id = await postTask(PREVIEW_PROGRAM);
      const res = await postCommand(id, `canary:${runId}:command-preview`);
      record("command preview refused", res.status === 409 && res.json?.error?.reason === "no-effects", describe(res));
    });
  }

  // READ-01 live: a view of the saved result through the connection signs the
  // stored activity afresh (a `read` stage, view-safe functions only, no plan)
  // and never runs the save again. POST /compile above can't show this: the
  // view is GET /data, a different path, which failed `plan-required` from the
  // contract-v2 cutover until Policy and Broker learned the read stage.
  if (savedRead) {
    await attempt("saved read", async () => {
      if (!savedWrite || !saveTaskId) {
        record("saved read", false, "no saved write to view");
        return;
      }
      await sleep(READ_GAP_MS);
      const since = now();
      const view = () => http({
        method: "GET",
        url: `${apiUrl}/data?id=${encodeURIComponent(saveTaskId)}&connection=${encodeURIComponent(connectionId)}`,
        headers: asUser,
      });
      const reads = [await view(), await view()];
      const until = now();
      const signatures = reads.map(r => signedPreviewRequest(r.json?.data)?.security?.signature ?? null);
      const clean = reads.every(r => r.status === 200 && errorsOf(r).length === 0);
      const problems = signatureProblems(signatures, savedWrite.signature);
      const fresh = clean && problems.length === 0;
      record("saved read: signed", fresh, clean
        ? (fresh ? "each view freshly signed" : problems.join("; "))
        : reads.map(r => `${r.status} ${JSON.stringify(errorsOf(r).map(e => e?.code ?? e?.message))}`).join("; "));
      const expected = JSON.stringify([...savedWrite.references].sort());
      const kept = savedWrite.references.length > 0 && reads.every(r => JSON.stringify(savedItemReferences(r.json?.data).sort()) === expected);
      record("saved read: references", kept, kept
        ? `both views keep ${expected}`
        : `the write saved ${expected}; the views show ${reads.map(r => JSON.stringify(savedItemReferences(r.json?.data))).join(", ")}`);
      const effects = reads.flatMap(saveEffects);
      record("saved read: no save effects", effects.length === 0, effects.length ? describeEffects(effects) : "no save effect in either view");
      if (!auditCheck) {
        log("SKIP saved read: audit (--no-audit-check): no audit evidence that the views wrote nothing");
        return;
      }
      if (!auditEvents) {
        record("saved read: audit", false, "no audit source to observe the views with");
        return;
      }
      // The views' invocation, as the gateway finds it: api allocates one per
      // stored artifact, keyed `read.<the write's invocation>`. Both lookups
      // must find an existing invocation, or the controls can't be tied to
      // these views.
      const { invocation: writeInvocation } = commandOf(savedWrite.response)
        ? await planOf(saveTaskId, saveKey, savedWrite.response)
        : { invocation: await allocate({ taskId: saveTaskId, idempotencyKey: saveKey }) };
      const readInvocation = await allocate({ taskId: saveTaskId, idempotencyKey: `read.${writeInvocation.invocationId}` });
      if (writeInvocation.reused !== true || readInvocation.reused !== true) {
        record("saved read: audit", false, writeInvocation.reused !== true ? "the write's invocation wasn't found" : "the views' invocation wasn't found");
        return;
      }
      const readInvocationId = readInvocation.invocationId;
      // Bounded audit evidence: the window's records, read for the whole
      // observation period. A write anywhere in it fails at once; the reads'
      // own signings must have arrived by the end, or the window proves nothing.
      const window = { since: new Date(since - AUDIT_SKEW_MS).toISOString(), until: new Date(until + AUDIT_SKEW_MS).toISOString(), connectionId };
      const deadline = until + AUDIT_OBSERVE_MS;
      let writes = [];
      let signings = [];
      for (;;) {
        const events = await auditEvents(window);
        writes = events.filter(isWriteEvent);
        signings = events.filter(e => isReadSigning(e, readInvocationId));
        if (writes.length || now() >= deadline) break;
        await sleep(AUDIT_POLL_MS);
      }
      const seconds = AUDIT_OBSERVE_MS / 1000;
      // One successful signing per view, each under its own execution token.
      const tokens = new Set(signings.map(e => e.jti).filter(j => typeof j === "string" && j));
      if (writes.length) {
        record("saved read: audit", false, `a write was logged for this connection between ${window.since} and ${window.until}: ${writes.map(e => `${e.event} ${e.fn ?? ""} ${e.op ?? ""} ${e.opid ?? ""}`.trim()).join("; ")}`);
      } else if (tokens.size < reads.length) {
        record("saved read: audit", false, `only ${tokens.size} of ${reads.length} successful read signings (distinct execution tokens, the views' invocation) were logged within ${seconds} s, so the window can't be relied on`);
      } else {
        record("saved read: audit", true, `bounded evidence: no write was logged for this connection between ${window.since} and ${window.until} within a ${seconds} s observation; read signings observed: ${tokens.size}`);
      }
    });
  }

  // W4: a real L0000 -> L0176 chain. Input data makes the gateway prepend an
  // L0000 stage that runs first (api's compile route), so L0000 is
  // preflighted, admitted and bound as a Policy caller too. A preview, so it
  // writes nothing.
  if (chainAdmission) {
    await attempt("chain admission: L0000 stage", async () => {
      const previewId = await postTask(PREVIEW_PROGRAM);
      const key = `canary:${runId}:chain`;
      const res = await http({ method: "POST", url: `${apiUrl}/compile`, headers: asUser, body: { id: previewId, data: { canary: runId }, connectionId, idempotencyKey: key } });
      const errors = errorsOf(res);
      const chainId = res.json?.id;
      if (!record("chain admission: L0000 stage: compiled", res.status === 200 && errors.length === 0 && hasSignedRequest(res.json?.data) && typeof chainId === "string",
        res.status === 200 && errors.length === 0 ? (hasSignedRequest(res.json?.data) ? "signed preview returned" : "no signed request in the output") : `${res.status} ${JSON.stringify(errors)}`)) return;
      const { invocation, plan } = await planOf(chainId, key, res);
      const serving = { "0176": servingRevision ? await servingRevision("0176") : null, "0000": servingRevision ? await servingRevision("0000") : null };
      const langs = plan ? plan.stages.map(s => s.lang) : [];
      const ok = invocation.reused === true && allPinned(plan) && JSON.stringify(langs) === JSON.stringify(["0176", "0000"]) &&
        plan.stages.every(s => typeof serving[s.lang] === "string" && s.revision === serving[s.lang]);
      record("chain admission: L0000 stage", ok, invocation.reused !== true
        ? "the gateway's invocation for this chain wasn't found"
        : `${describePlan(plan)}, serving L0176 ${serving["0176"] ?? "unknown"}, L0000 ${serving["0000"] ?? "unknown"}`);
    });
  }

  // The canary's own permissions on its connection, through Policy's console
  // routes, as the console caller with the canary's user token. The denied
  // final stage and the revocation probe narrow them to `init` and back.
  const managing = async () => {
    const { current, setPermissions } = await ownerPermissions({ http, idToken, userToken, policyUrl, consoleAccount, connectionId });
    // #634: each narrowing first confirms the run still owns its lease and open run (beforeNarrow throws otherwise).
    const narrow = async () => {
      if (beforeNarrow) await beforeNarrow();
      await setPermissions([{ lang: "0176", fn: "init" }]);
    };
    // Restore exactly what was there, and prove it.
    const restore = async (name, saved) => attempt(name, async () => {
      await setPermissions(saved);
      const now = await current();
      record(name, JSON.stringify(now) === JSON.stringify(saved), `owner permissions ${JSON.stringify(now)}, expected ${JSON.stringify(saved)}`);
    });
    return { current, setPermissions, narrow, restore };
  };

  // The owner-permission baseline (#634): read before anything narrows them, and
  // persisted through `onBaseline` (the coordination run record) first. If it
  // can't be read or persisted, nothing narrows: both narrowing checks are skipped
  // and the run fails.
  let permissionsStart = null;
  let baselineRead = false;
  let narrowingAllowed = true;
  if (onBaseline && (chainAdmission || revocationProbe)) {
    narrowingAllowed = false;
    await attempt(BASELINE_CHECK, async () => {
      const start = await (await managing()).current();
      await onBaseline(start);
      permissionsStart = start;
      baselineRead = true;
      narrowingAllowed = record(BASELINE_CHECK, true, `owner permissions ${JSON.stringify(start)} recorded before narrowing`);
    });
  }

  // W4, AT-03 live: the final stage is refused at admission, so the stage
  // before it, which only previews and is granted, never runs either.
  if (chainAdmission && narrowingAllowed) {
    // Set once the permissions have been read: only then is there anything to restore.
    let owner = null;
    let saved = null;
    try {
      await attempt("denied final stage", async () => {
        const manager = await managing();
        saved = await manager.current();
        owner = manager;
        const chainId = `${saveTaskId ?? await postTask(SAVE_PROGRAM)}+${await postTask(PREVIEW_PROGRAM)}`;
        const key = `canary:${runId}:denied`;
        await owner.narrow();
        if (bridgeRetired) {
          // D4: the chain is sent as a command; Policy refuses its admission,
          // records why, and the answer names the reason. Nothing ran.
          const res = await postCommand(chainId, key);
          const answer = answerOf(res);
          const state = answer ? await commandState(answer.commandId) : null;
          const ok = answer?.outcome === "failed" && answer.reason === "not-granted" &&
            state?.admission === null && state?.admissionRefusal?.reason === "not-granted";
          record("denied final stage", ok, answer
            ? `command ${answer.outcome} (${answer.reason ?? "no reason"}), ${state?.admission === null ? "never admitted" : "admitted"}`
            : describeRes(res));
          return;
        }
        const res = await compile(chainId, key);
        const errors = errorsOf(res);
        const effects = Array.isArray(res.json?.data?.effects) ? res.json.data.effects : [];
        const { invocation, plan } = await planOf(chainId, key, res);
        // As a command (C6), the refusal at admission finishes it failed,
        // never admitted. Policy records why (admissionRefusal), and the
        // response carries that reason as a legacy refusal did; before that
        // release it said only that the command failed (command-not-completed).
        const command = invocation.command ?? null;
        const reason = command?.admissionRefusal?.reason ?? null;
        const refused = command
          ? command.status === "failed" && command.admission === null &&
            (reason === null
              ? errors.some(e => e?.code === "command-not-completed")
              : reason === "not-granted" && errors.some(e => e?.code === "not-granted"))
          : errors.some(e => e?.code === "not-granted");
        const ok = res.status === 200 && refused && effects.length === 0 &&
          !hasSavedItem(res.json?.data) && !hasSignedRequest(res.json?.data) && plan === null;
        record("denied final stage", ok, `${res.status} ${JSON.stringify(errors.map(e => e?.code ?? e?.message))}, ${effects.length} effects, ${command ? `command ${command.status}${reason ? ` (${reason})` : ""}, ` : ""}${describePlan(plan)}`);
      });
    } finally {
      if (owner) await owner.restore("denied final stage: permissions restored", saved);
    }
  }

  // Direct path: allocate an invocation as the gateway, then snapshot, mint
  // and execute as the compiler. A marked invocation (W4) is preflighted at
  // L0176 and admitted first, as the gateway does, and its snapshot carries
  // the plan.
  const direct = async () => {
    const compilerAtPolicy = await asService(compilerAccount, policyUrl, "urn:graffiticode:policy");
    const compilerAtBroker = await asService(compilerAccount, brokerUrl, "urn:graffiticode:broker");
    const taskId = saveTaskId ?? await postTask(SAVE_PROGRAM);
    const snapshotAt = (invocationToken, plan = {}) => http({
      method: "POST",
      url: policy("/v1/snapshot"),
      headers: { ...compilerAtPolicy, ...asUser },
      body: { lang: "0176", connectionId, fns: ["init", "save-to-itembank", "author"], invocationToken, stage: "s0", ...plan }
    });

    if (afterCutover) {
      await attempt("v1 refused", async () => {
        const inv = await allocate({ taskId, idempotencyKey: `canary:${runId}:v1`, inputDigest: sha256(`canary:${runId}:v1`) });
        if (!record("v1 refused: invocation marked", inv.contract === 2 && inv.minContractVersion === 2,
          `contract ${inv.contract}, Policy's minimum ${inv.minContractVersion}`)) return;
        const snap = await snapshotAt(inv.invocationToken);
        record("v1 refused", snap.status === 403 && snap.json?.error?.reason === "plan-required",
          `a snapshot without a plan answered ${snap.status} ${snap.json?.error?.reason ?? "with a session"}`);
      });
    }

    const inv = await allocate({ taskId, idempotencyKey: `canary:${runId}:direct`, inputDigest: sha256(`canary:${runId}`), admission: chainAdmission });
    let plan = {};
    if (inv.contract === 2) {
      if (!languageUrl) throw new Error("a marked invocation needs L0176's URL (languageUrl) for its preflight");
      const pre = await http({
        method: "POST",
        url: `${languageUrl}/preflight`,
        headers: { "X-Caller-Identity": await idToken(gatewayAccount, "urn:graffiticode:0176") },
        body: { stage: "s0", lang: "0176", code: await parse(SAVE_PROGRAM) }
      });
      const manifest = pre.json?.data?.manifest;
      if (pre.status !== 200 || !manifest) throw new Error(`L0176 /preflight: ${pre.status} ${JSON.stringify(pre.json?.error ?? null)}`);
      const admitted = await http({
        method: "POST",
        url: policy("/v1/admissions"),
        headers: { ...(await asService(gatewayAccount, policyUrl, "urn:graffiticode:policy")), ...asUser },
        // The canonical chain: a task id is itself an encoded chain of one.
        body: { invocationToken: inv.invocationToken, taskIds: decodeChainId(taskId), stages: [manifest] }
      });
      const admissionToken = admitted.json?.data?.admissionToken;
      if (!record("direct path: admitted", typeof admissionToken === "string",
        typeof admissionToken === "string" ? `s0 pinned to ${manifest.revision}` : `${admitted.status} ${JSON.stringify(admitted.json?.error ?? null)}`)) return;
      plan = { admissionToken, manifest };
    }
    const invocationToken = inv.invocationToken;
    const snap = await snapshotAt(invocationToken, plan);
    const sessionToken = snap.json?.data?.sessionToken;
    if (!sessionToken) throw new Error(`POST /v1/snapshot: ${snap.status} ${JSON.stringify(snap.json?.error ?? null)}`);
    const allowed = snap.json.data.allowed ?? [];
    const mint = async (fn, op, occurrenceId, payload) => {
      const res = await http({
        method: "POST",
        url: policy("/v1/mint"),
        headers: compilerAtPolicy,
        body: { sessionToken, fn, op, occurrenceId, argsDigest: canonicalDigest(payload) }
      });
      const token = res.json?.data?.executionToken;
      if (!token) throw new Error(`POST /v1/mint ${op}: ${res.status} ${JSON.stringify(res.json?.error ?? null)}`);
      return token;
    };
    const execute = (token, op, payload) =>
      http({ method: "POST", url: broker("/v1/execute"), headers: { ...compilerAtBroker, Authorization: `Bearer ${token}` }, body: { op, payload } });

    await attempt("author removed", async () => {
      // The canary owns the connection and holds every function, so only the
      // registry can leave Author out.
      if (!record("author removed: policy", allowed.includes("init") && !allowed.includes("author"),
        `snapshot allowed ${JSON.stringify(allowed)}`)) return;
      const op = "learnosity.sign-items-preview";
      const payload = { id: "canary", questions: [{ type: "mcq", response_id: `canary-author-${runId}` }] };
      const token = await mint("init", op, "CANARY_AUTHOR:1.0", payload);
      const res = await execute(token, "learnosity.sign-author", { reference: "graffiticode-canary" });
      record("author removed", res.status === 403 && res.json?.error?.reason === "operation-mismatch",
        `broker answered ${res.status} ${res.json?.error?.reason ?? res.json?.data?.status}`);
    });

    await attempt("token replay", async () => {
      const op = "learnosity.sign-items-preview";
      const payload = { id: "canary", questions: [{ type: "mcq", response_id: `canary-${runId}` }] };
      const token = await mint("init", op, "CANARY_PREVIEW:1.0", payload);
      const first = await execute(token, op, payload);
      if (!record("token replay: first use", first.status === 200 && first.json?.data?.status === "succeeded", `${first.status} ${first.json?.data?.status ?? JSON.stringify(first.json?.error ?? null)}`)) return;
      const reused = await execute(token, op, payload);
      record("token replay", reused.status === 409 && reused.json?.error?.reason === "token-replayed",
        `reuse answered ${reused.status} ${reused.json?.error?.reason ?? reused.json?.data?.status}`);
    });

    await attempt("receipt replay", async () => {
      const op = "learnosity.write-items";
      const payload = {
        questionRecords: [{ type: "mcq", reference: "canary-q-0", data: { type: "mcq", stimulus: "Canary", options: [{ label: "A", value: "0" }], validation: { valid_response: { score: 1, value: ["0"] } } } }],
        itemRecords: [{ reference: "graffiticode-canary", status: "unpublished", definition: { widgets: [{ reference: "canary-q-0" }] }, questions: [{ reference: "canary-q-0" }] }]
      };
      const [a, b] = [await mint("save-to-itembank", op, "CANARY_SAVE:1.0", payload), await mint("save-to-itembank", op, "CANARY_SAVE:1.0", payload)];
      const first = await execute(a, op, payload);
      if (!record("receipt replay: first write", first.status === 200 && first.json?.data?.status === "succeeded" && !first.json?.data?.replayed,
        `${first.status} ${first.json?.data?.status ?? JSON.stringify(first.json?.error ?? null)}`)) return;
      const second = await execute(b, op, payload);
      record("receipt replay", second.status === 200 && second.json?.data?.replayed === true && second.json?.data?.status === "succeeded",
        `fresh token for the same operation answered ${second.status} ${second.json?.data?.status} replayed=${second.json?.data?.replayed}`);
    });

    if (!revocationProbe || !narrowingAllowed) return;
    const { current, setPermissions, narrow, restore } = await managing();
    const saved = await current();
    const op = "learnosity.write-items";
    const payload = {
      questionRecords: [{ type: "mcq", reference: "canary-q-0", data: { type: "mcq", stimulus: "Canary", options: [{ label: "A", value: "0" }], validation: { valid_response: { score: 1, value: ["0"] } } } }],
      itemRecords: [{ reference: "graffiticode-canary", status: "unpublished", definition: { widgets: [{ reference: "canary-q-0" }] }, questions: [{ reference: "canary-q-0" }] }]
    };
    try {
      await attempt("revocation probe", async () => {
        // A writes; B, a fresh token for the same operation, is held.
        const [a, b] = [await mint("save-to-itembank", op, "CANARY_PROBE:1.0", payload), await mint("save-to-itembank", op, "CANARY_PROBE:1.0", payload)];
        const first = await execute(a, op, payload);
        if (!record("revocation probe: first write", first.status === 200 && first.json?.data?.status === "succeeded",
          `${first.status} ${first.json?.data?.status ?? JSON.stringify(first.json?.error ?? null)}`)) return;
        await narrow();
        const replay = await execute(b, op, payload);
        record("revocation probe: replay after narrowing", replay.status === 403 && replay.json?.error?.reason === "authorization-denied:not-granted",
          `answered ${replay.status} ${replay.json?.error?.reason ?? replay.json?.data?.status}`);
        // C is minted with the permissions back, then they're narrowed again.
        await setPermissions(saved);
        const c = await mint("save-to-itembank", op, "CANARY_PROBE:2.0", payload);
        await narrow();
        const late = await execute(c, op, payload);
        const data = late.json?.data;
        record("revocation probe: minted, then narrowed", late.status === 200 && data?.status === "failed" &&
          Array.isArray(data.steps) && data.steps.length === 0 && data.reason === "authorization-denied:not-granted",
        `answered ${late.status} ${data?.status ?? JSON.stringify(late.json?.error ?? null)} steps=${JSON.stringify(data?.steps)} ${data?.reason ?? ""}`);
      });
    } finally {
      await restore("revocation probe: permissions restored", saved);
    }
  };
  await attempt("direct path", direct);

  // WRITE-02 (W5, `reconcile`): reconcile the gateway write, as the console
  // with the canary's own user token, by the exact key it used. Broker reads
  // nothing until the write's deadline plus a grace period, so a too-early
  // answer is waited out once. Every record must carry the operation's mark:
  // applied, and final.
  const reconcileKey = (name, key, what) => attempt(name, async () => {
    if (!key) throw new Error(`no ${what} to reconcile`);
    const asConsole = await asService(consoleAccount, policyUrl, "urn:graffiticode:policy");
    const ask = () => http({ method: "POST", url: policy("/v1/receipts/reconcile"), headers: { ...asConsole, ...asUser }, body: { connectionId, idempotencyKey: key } });
    let res = await ask();
    const early = (res.json?.data?.operations ?? []).filter(o => o.verdict === "too-early");
    if (res.status === 200 && early.length) {
      const until = Math.max(...early.map(o => Date.parse(o.retryAfter)));
      const wait = Math.min(Math.max(until - now(), 0) + 2000, 180_000);
      log(`  reconcile: waiting ${Math.round(wait / 1000)} s for the write's deadline and grace period`);
      await sleep(wait);
      res = await ask();
    }
    const ops = res.json?.data?.operations ?? [];
    const ok = res.status === 200 && ops.length > 0 && ops.every(o => o.verdict === "applied" && o.final === true);
    const landed = ops.flatMap(o => o.records ?? []).filter(r => r.landed).length;
    record(name, ok, res.status === 200
      ? `${ops.map(o => o.verdict).join(", ") || "no write operations"}; ${landed} record(s) carry the mark`
      : `${res.status} ${res.json?.error?.reason ?? ""}`);
  });
  if (snap) await snapChecks();
  if (reconcile) {
    await reconcileKey("reconcile", saveKey, "gateway write");
    if (command) await reconcileKey("reconcile: command", commandKey, "command write");
  }

  // Independent of the two restores: the permissions now equal the baseline.
  let permissionsEnd = null;
  if (baselineRead) {
    await attempt(END_EQUALS_START, async () => {
      permissionsEnd = await (await managing()).current();
      record(END_EQUALS_START, JSON.stringify(permissionsEnd) === JSON.stringify(permissionsStart),
        `owner permissions ${JSON.stringify(permissionsEnd)}, at start ${JSON.stringify(permissionsStart)}`);
    });
  }

  // Cleanup, not a check: the drafts this run saved.
  let cleanup = { saved: saved.size, archived: 0, failed: 0, skipped: null };
  if (saved.size && archiveDrafts) {
    try {
      cleanup = { ...cleanup, ...(await archiveDrafts([...saved])) };
    } catch (e) {
      cleanup = { ...cleanup, failed: saved.size, reason: String(e?.message ?? e).slice(0, 200) };
    }
  } else if (saved.size) {
    cleanup.skipped = "no Data API credential (LRN_SANDBOX_KEY, LRN_SANDBOX_SECRET)";
  }
  log(`drafts saved this run: ${cleanup.saved}; archived ${cleanup.archived}, not archived ${cleanup.failed}${cleanup.skipped ? ` (skipped: ${cleanup.skipped})` : ""}${cleanup.reason ? ` (${cleanup.reason})` : ""}${cleanup.failed || cleanup.skipped ? `: ${[...saved].join(" ")}` : ""}`);
  return { ok: results.length > 0 && results.every(r => r.ok), results, cleanup, permissionsStart, permissionsEnd };
};
