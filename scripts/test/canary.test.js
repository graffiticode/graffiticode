import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { generateKeyPair, exportJWK } from "jose";
import { canonicalDigest } from "@graffiticode/common/canonical";
import { languageRoute, routedRevision, serviceEnv } from "../lib/canary-env.js";
import { encodeChainId, decodeChainId } from "@graffiticode/common/chain";
import { REGISTRY_VERSION } from "@graffiticode/common/protected-registry";
import {
  createPolicy, createLocalSigner, createMemoryConnectionStore, createMemoryInvocationStore, createMemoryPublicationStore,
  createAudit, createPseudonymizer, createProtectedSwitch, PolicyDenied, createConnectionManager,
  createMemoryLeaseFence, createMemoryApprovals
} from "@graffiticode/policy";
import {
  createBroker, buildOperations, createMemoryOnceStore, createMemoryReceiptStore, createMemorySecretStore, createMemoryActivityStore, BrokerRefused, localAuthorizer
} from "@graffiticode/broker";
import { REQUIRED_CHECKS } from "../../packages/deploy/src/canary-checks.js";
import { runCanary, snapTask, signatureProblems, hasSignedRequest, savedItemReferences, providerChecks, signedPreviewRequest, keyFingerprint, learnosityMs, BASELINE_CHECK, END_EQUALS_START, RESTORE_CHECKS } from "../lib/canary.js";
import { createDraftArchiver } from "../lib/canary-archive.js";

const CANARY = "0xcanary";
// api's input digest for a compile without options (inputDigest({})).
const NO_OPTIONS = createHash("sha256").update("{}").digest("hex");
const CONN = "conn-canary";
// A private api's stable service URL: config.apiUrl stands for a tag URL of it.
const STABLE_API = "https://api-c5d-drive-sja7fatcta-uc.a.run.app";
const config = {
  apiUrl: "https://api.test",
  policyUrl: "https://policy.test",
  brokerUrl: "https://broker.test",
  gatewayAccount: "api-run@p.iam.gserviceaccount.com",
  compilerAccount: "l0176-run@p.iam.gserviceaccount.com",
  consoleAccount: "console-run@p.iam.gserviceaccount.com",
  languageUrl: "https://l0176.test",
  connectionId: CONN
};
const CALLERS = {
  [config.gatewayAccount]: { role: "gateway" },
  [config.compilerAccount]: { role: "compiler", lang: "0176" },
  [config.consoleAccount]: { role: "console" }
};

// What L0176's preflight declares for the canary's programs (W4 PR 5).
const requiredFor = src => (src.includes("save-to-itembank") ? ["init", "save-to-itembank"] : ["init"]);
const imageOf = revision => `sha256:${canonicalDigest(revision)}`;
const manifestOf = (code, stage, revision, lang = "0176") => ({
  stage,
  lang,
  sourceDigest: canonicalDigest(code),
  programDigest: canonicalDigest({ code, lowered: true }),
  optionsDigest: canonicalDigest({}),
  revision,
  imageDigest: imageOf(revision),
  // L0000 has no protected functions: registry version 0, nothing required.
  registryVersion: lang === "0000" ? 0 : REGISTRY_VERSION,
  requiredFunctions: lang === "0000" ? [] : requiredFor(code.src),
});

// Real in-memory Policy and Broker behind a fake HTTP router. `tweak` breaks a
// rule to prove the canary notices. With `tweak.chain`, the canary connection
// is in CHAIN_ADMISSION: the gateway stand-in allocates a marked invocation,
// preflights every stage (at the plan's pinned revision on a retry) and is
// admitted before it runs anything, as api does (W4 section F); `tweak.min`
// is Policy's minimum contract version.
const world = async ({ tweak = {} } = {}) => {
  const pair = await generateKeyPair("ES256", { extractable: true });
  const signer = await createLocalSigner({ privateJwk: await exportJWK(pair.privateKey), kid: "k1" });
  const jwks = { keys: [{ ...(await exportJWK(pair.publicKey)), kid: "k1", alg: "ES256", use: "sig" }] };
  const audit = createAudit({ sink: () => {}, pseudonymize: createPseudonymizer({ secret: "test-secret-0123456789" }) });
  // Paused, with the canary configured: the canary still runs.
  const protectedSwitch = createProtectedSwitch({ cacheMs: 0, readFlag: async () => ({ enabled: false, canary: { uid: CANARY, connectionId: CONN } }) });
  // The canary's connection, with owner permissions of its own (`initial`),
  // which the revocation probe must restore exactly.
  const connections = createMemoryConnectionStore([{
    connectionId: CONN,
    ownerUid: CANARY,
    backend: "learnosity",
    status: "active",
    ...(tweak.initialPermissions !== undefined ? { ownerPermissions: tweak.initialPermissions } : {})
  }]);
  // L0176's approved revisions; `deploy` serves a new one, keeping the old
  // one approved behind its tag, as a release does.
  const approvals = createMemoryApprovals(new Map());
  const serving = { "0176": null, "0000": null };
  const deploy = (revision, lang = "0176") => {
    approvals.records.set(`${lang}/${revision}`, { lang, revision, imageDigest: imageOf(revision), tag: revision, tagUrl: `https://${revision}.test`, status: "approved", contractVersions: [1, 2] });
    serving[lang] = revision;
  };
  deploy("l0176-ra");
  deploy("l0000-ra", "0000");
  const leases = new Map();
  const reconcileAsks = [];
  const clock = { now: Date.parse("2026-10-14T17:00:00Z"), slept: [] };
  const policy = createPolicy({
    signer,
    jwks,
    protectedSwitch,
    connections,
    invocations: createMemoryInvocationStore({ leases }),
    publications: createMemoryPublicationStore(),
    approvals,
    fence: createMemoryLeaseFence({ leases }),
    ...(tweak.min ? { minContractVersion: tweak.min } : {}),
    audit,
    // Broker's reconciliation, as it answers (its logic is tested in
    // packages/broker/src/reconcile.spec.ts): too early on the first ask, then
    // the verdict for the invocation Policy resolved. `unreconciled` stands
    // for a write whose marks aren't found.
    brokerReconcile: async ({ invocationId }) => {
      reconcileAsks.push(invocationId);
      const operationId = `${invocationId}/s0/n1.0`;
      if (reconcileAsks.length === 1) return { invocationId, operations: [{ operationId, verdict: "too-early", retryAfter: new Date(clock.now + 90_000).toISOString() }] };
      return tweak.unreconciled
        ? { invocationId, operations: [{ operationId, verdict: "unresolved", final: false, records: [{ landed: false }] }] }
        : { invocationId, operations: [{ operationId, verdict: "applied", final: true, records: [{ landed: true }, { landed: true }] }] };
    },
  });
  const writes = [];
  const broker = createBroker({
    jwks,
    audit,
    protectedSwitch,
    operations: buildOperations({
      sdk: { init: (service, consumer, secret, body) => ({ service, body }) },
      domain: "d",
      dataApi: async ({ route }) => { writes.push(route); return { meta: { status: true } }; }
    }),
    secrets: createMemorySecretStore({ [CONN]: { ownerUid: CANARY, backend: "learnosity", key: "k", secret: "s" } }),
    once: tweak.noReplayProtection ? { claim: async () => true } : createMemoryOnceStore(),
    receipts: tweak.noReceipts ? { claim: async () => ({ created: true }), putStep: async () => {}, getSteps: async () => [], getOutcome: async () => null, putOutcome: async () => {} } : createMemoryReceiptStore(),
    activity: createMemoryActivityStore(),
    // `noLiveAuthorization` stands for a Broker that predates W2.
    authorize: tweak.noLiveAuthorization ? async () => ({ decisionId: "always" }) : localAuthorizer(policy)
  });
  const manager = createConnectionManager({
    connections, grants: null, audit, brokerAdmin: { createSecret: async () => {}, rotateSecret: async () => {}, deleteSecret: async () => {} }
  });

  const callerOf = (headers, urn) => {
    const [kind, account, aud] = String(headers["X-Caller-Identity"] ?? "").split("|");
    const invoker = String(headers["X-Serverless-Authorization"] ?? "").replace(/^Bearer /, "").split("|");
    assert.equal(kind, "id");
    assert.equal(aud, urn);
    assert.equal(invoker[1], account, "invoker and caller identity must be the same account");
    return CALLERS[account];
  };
  const user = headers => (headers.Authorization === "user-token" ? { uid: CANARY } : null);
  const ok = data => ({ status: 200, json: { status: "success", data } });
  const refused = (status, reason) => ({ status, json: { status: "error", error: { code: status, reason } } });
  const tasks = new Map();
  const compiles = new Map();
  const commands = new Map();
  const commandKeys = new Set();
  const commandStates = new Map();
  const commandOutcomes = new Map();
  // The saved read (READ-01): each save's stored result, by task id, and the
  // security-audit records the views leave, as Policy and Broker log them.
  const stored = new Map();
  // C5d (`snap`): commands by key, Policy's reservations and item-captures
  // records, the bucket's objects (`bucket`), and each command's result text.
  const snaps = { bucket: tweak.snapBucket ?? "graffiticode-thumbnails", keys: [], commands: new Map(), reservations: new Map(), itemCaptures: new Map(), objects: new Map(), results: new Map(), reads: [] };
  // The operator's reads, as scripts/canary.js makes them (copies, as JSON
  // over the wire would be).
  const snapReads = {
    reservations: async commandId => { snaps.reads.push(["reservations", commandId]); return structuredClone(snaps.reservations.get(commandId) ?? []); },
    itemCaptures: async item => { snaps.reads.push(["itemCaptures", item]); return structuredClone(snaps.itemCaptures.get(item) ?? null); },
    object: async (bucket, name) => {
      snaps.reads.push(["object", bucket, name]);
      return bucket === snaps.bucket ? structuredClone(snaps.objects.get(name) ?? null) : null;
    },
  };
  // A private api (`privateApi`): every api request must carry the invoker's
  // ID token for the api's URL.
  const apiRequests = [];
  const auditLog = [];
  let views = 0;
  const gateway = { role: "gateway" };
  // The gateway stand-in's admission of a chain: null, or the refusal.
  const admitChain = async ({ id, idempotencyKey }) => {
    const taskIds = decodeChainId(id);
    const inv = await policy.allocateInvocation({ caller: gateway, user: { uid: CANARY }, connectionId: CONN, taskId: id, inputDigest: createHash("sha256").update("{}").digest("hex"), idempotencyKey, admission: !tweak.noAdmission });
    if (inv.contract !== 2) return null;
    const { plan } = await policy.planLookup({ caller: gateway, user: { uid: CANARY }, invocationToken: inv.invocationToken });
    // `ignorePlan` stands for a gateway that preflights what serves now on a retry.
    const at = (i, lang) => (plan && !tweak.ignorePlan ? plan.stages[i].revision : serving[lang]);
    const stages = taskIds.map((t, i) => {
      const { lang, code } = tasks.get(t);
      return manifestOf(code, `s${i}`, at(i, lang), lang);
    });
    try {
      await policy.admit({ caller: gateway, user: { uid: CANARY }, invocationToken: inv.invocationToken, taskIds, stages });
    } catch (e) {
      if (e instanceof PolicyDenied) return e.reason;
      throw e;
    }
    return null;
  };

  const http = async ({ method, url, headers, body }) => {
    const { origin, pathname } = new URL(url);
    if (origin === config.apiUrl) {
      apiRequests.push({ method, pathname, invoker: headers?.["X-Serverless-Authorization"] ?? null });
      // Cloud Run checks the token's audience against the service's stable URL,
      // whatever URL (a revision's tag) the request went to.
      if (tweak.privateApi && headers?.["X-Serverless-Authorization"] !== `Bearer id|${tweak.privateApi}|${STABLE_API}`) return refused(403, "invoker-required");
    }
    try {
      if (origin === config.apiUrl && pathname === "/task") {
        const id = encodeChainId([`t${tasks.size + 1}`]);
        tasks.set(`t${tasks.size + 1}`, body.task);
        return ok({ id });
      }
      if (origin === config.apiUrl && pathname === "/compile") {
        // As api's compile route: input data becomes an L0000 task, run first.
        // `noDataStage` stands for a gateway that drops it.
        if (body.data && Object.keys(body.data).length && !tweak.noDataStage) {
          const dataTask = `t${tasks.size + 1}`;
          tasks.set(dataTask, { lang: "0000", code: { src: JSON.stringify(body.data) } });
          body = { ...body, id: `${body.id}+${encodeChainId([dataTask])}` };
        }
        const withId = res => ({ ...res, json: { ...res.json, id: body.id } });
        // C5d (`snap`): a compile of a capture. Retired (D4, BRIDGE_L0013=off)
        // it starts nothing; on, the bridge captures under a fresh key.
        const snapTaskOf = decodeChainId(body.id).map(t => tasks.get(t)).find(t => t?.lang === "0013");
        if (snapTaskOf) {
          if (tweak.snapBridgeRetired) {
            return withId(ok({ errors: [{ message: "Error: saves through POST /compile are retired for L0013, send them as POST /command", code: "bridge-retired" }] }));
          }
          const item = snapTaskOf.code[1].elts[0];
          const captures = snaps.itemCaptures.get(item) ?? { item, nextCaptureSequence: 1 };
          snaps.itemCaptures.set(item, { ...captures, nextCaptureSequence: captures.nextCaptureSequence + 1 });
          const prior = snaps.objects.get(`${item}.png`);
          snaps.objects.set(`${item}.png`, { ...prior, generation: String(Number(prior?.generation ?? 1000) + 1) });
          return withId(ok({ data: { url: `https://storage.googleapis.com/${snaps.bucket}/${item}.png?v=bridged` }, errors: [] }));
        }
        const saving = decodeChainId(body.id).some(t => (tasks.get(t).code.src ?? "").includes("save-to-itembank"));
        // `commands` (C6, COMMANDS_L0176=on): the bridge runs a save as a
        // command. Its key is then the command's: Policy's legacy route
        // refuses it (command-protocol), and the record says what ran.
        // `bridgeRetired` (D4, BRIDGE_L0176=off): a compile that would save
        // starts nothing.
        if (tweak.bridgeRetired && saving) {
          return withId(ok({ errors: [{ message: "Error: saves through POST /compile are retired for L0176, send them as POST /command", code: "bridge-retired" }] }));
        }
        const asCommand = tweak.commands && saving;
        const commandId = asCommand ? `c:${body.idempotencyKey}` : null;
        if (asCommand) commandKeys.add(body.idempotencyKey);
        if (tweak.chain) {
          const refusal = await admitChain(body);
          if (refusal && asCommand) {
            // Not admitted: the command finishes failed, and says only that.
            // `commandReason`: Policy records why (C6), and the bridge reports
            // it as a legacy refusal did.
            const why = tweak.commandReason ? { admissionRefusal: { reason: refusal, at: "2026-11-10T00:00:00Z" } } : {};
            commandStates.set(commandId, { commandId, invocationId: null, status: "failed", phase: "allocated", admission: null, ...why });
            const error = tweak.commandReason
              ? { message: `Error: permission denied (${refusal})`, code: refusal }
              : { message: `Error: the command is failed, read it at /command/${commandId}`, code: "command-not-completed" };
            return withId(ok({ errors: [error], effects: [], command: { commandId, outcome: "failed" } }));
          }
          if (refusal) return withId(ok({ errors: [{ message: `Error: permission denied (${refusal})`, code: refusal }] }));
        }
        if (tweak.unsignedPreview && !saving) return withId(ok({ data: { request: "{}" }, errors: [] }));
        if (!saving) return withId(ok({ data: { request: JSON.stringify({ security: { signature: "sig" } }) }, errors: [] }));
        // As L0176 and api report a save (W3b): replayed on a retry with the same key.
        const seen = (compiles.get(body.idempotencyKey) ?? 0) + 1;
        compiles.set(body.idempotencyKey, seen);
        const effect = { fn: "save-to-itembank", op: "learnosity.write-items", status: "succeeded", steps: ["questions", "items"], stage: "s0", ...(seen > 1 ? { replayed: true } : {}) };
        const itemBank = { saved: true, references: [`gc-${body.id}-i0`], questionReferences: [`gc-${body.id}-q0`] };
        // As api: the write runs under the gateway's invocation for this key,
        // which the stored result names.
        const writeInvocation = await policy.allocateInvocation({ caller: gateway, user: { uid: CANARY }, connectionId: CONN, taskId: body.id, inputDigest: NO_OPTIONS, idempotencyKey: body.idempotencyKey });
        stored.set(body.id, { itemBank, writeInvocationId: writeInvocation.invocationId });
        if (asCommand) {
          const { plan } = tweak.chain ? await policy.planLookup({ caller: gateway, user: { uid: CANARY }, invocationToken: writeInvocation.invocationToken }) : { plan: null };
          const admission = {
            planDigest: plan?.planDigest ?? "digest-unchained",
            stages: Object.fromEntries((plan?.stages ?? [{ stage: "s0", lang: "0176", revision: serving["0176"], tagUrl: `https://${serving["0176"]}.test` }])
              .map(st => [st.stage, { lang: st.lang, revision: st.revision, tagUrl: tweak.commandUnpinned ? null : st.tagUrl, intents: [] }]))
          };
          commandStates.set(commandId, { commandId, invocationId: writeInvocation.invocationId, status: "completed", phase: "admitted", admission });
          return withId(ok({ data: { itemBank }, errors: [], ...(tweak.noEffects ? {} : { effects: [effect] }), command: { commandId, outcome: "completed" } }));
        }
        return withId(ok({ data: { itemBank }, errors: [], ...(tweak.noEffects ? {} : { effects: [effect] }) }));
      }
      // As api's POST /command (C6): a chain with no write is refused
      // no-effects; a save runs once per key and stores its result, and the
      // same key answers the same command. `commandRewrites` stands for an api
      // that runs the save again for the same key, `commandPreviewAccepted`
      // for one that takes a preview as a command.
      // C5d (`snap`): a connectionless capture command over an L0013 task, as
      // api, Policy and Broker run it: one reservation of the item's next
      // capture sequence, and the object published with that sequence and the
      // command's id. Tweaks break one rule each.
      if (origin === config.apiUrl && pathname === "/command" && method === "POST" && !body.connectionId) {
        const [taskId] = decodeChainId(body.id);
        const task = tasks.get(taskId);
        assert.equal(task.lang, "0013", "only a capture is sent without a connection");
        const item = task.code[1].elts[0];
        snaps.keys.push(body.idempotencyKey);
        let cmd = snaps.commands.get(body.idempotencyKey);
        if (!cmd || tweak.snapRetryNewCommand || tweak.snapRetryRecaptures) {
          const commandId = cmd && !tweak.snapRetryNewCommand ? cmd.commandId : `snap-${snaps.commands.size + 1}-${snaps.reservations.size + 1}`;
          if (tweak.snapFails) {
            cmd = { commandId, outcome: "failed", result: "none", statusUrl: `/command/${commandId}` };
          } else {
            const captures = snaps.itemCaptures.get(item) ?? { item, nextCaptureSequence: 1 };
            const captureSequence = captures.nextCaptureSequence;
            snaps.itemCaptures.set(item, { ...captures, nextCaptureSequence: captureSequence + 1 });
            snaps.reservations.set(commandId, [...(snaps.reservations.get(commandId) ?? []), { stage: "s0", occurrenceId: "x:occ", item, captureSequence, state: "published" }]);
            const generation = String(Number(snaps.objects.get(`${item}.png`)?.generation ?? 1000) + 1);
            snaps.objects.set(`${item}.png`, {
              generation,
              metadata: {
                captureSequence: String(tweak.snapSequenceMismatch ? captureSequence + 1 : captureSequence),
                commandId: tweak.snapCommandIdMismatch ? "snap-someone-else" : commandId,
                sha256: "ab".repeat(32),
                item,
              },
            });
            const bucket = tweak.snapWrongBucket ? "graffiticode.appspot.com" : snaps.bucket;
            snaps.results.set(commandId, JSON.stringify({ url: `https://storage.googleapis.com/${bucket}/${item}.png?v=${"ab".repeat(8)}`, item }));
            cmd = { commandId, outcome: "completed", result: "available", statusUrl: `/command/${commandId}` };
          }
          snaps.commands.set(body.idempotencyKey, cmd);
        }
        return ok(cmd);
      }
      if (origin === config.apiUrl && pathname === "/command" && method === "POST") {
        const saving = decodeChainId(body.id).some(t => (tasks.get(t).code.src ?? "").includes("save-to-itembank"));
        if (!saving && !tweak.commandPreviewAccepted) return refused(409, "no-effects");
        // `l0185TailFails` stands for an api whose L0185 stage fails a command over it.
        if (tweak.l0185TailFails && decodeChainId(body.id).some(t => tasks.get(t).lang === "0185")) {
          return ok({ commandId: "cmd-l0185", outcome: "failed", result: "none", statusUrl: "/command/cmd-l0185" });
        }
        let cmd = commands.get(body.idempotencyKey);
        if (!cmd || tweak.commandRewrites) {
          const commandId = `cmd-${commands.size + 1}-${body.idempotencyKey.length}${cmd ? "-again" : ""}`;
          const statusUrl = `/command/${commandId}`;
          commandKeys.add(body.idempotencyKey);
          // Under chain admission, Policy admits the command's chain first; a
          // refusal finishes it failed, with its reason recorded (C6).
          if (tweak.chain) {
            const refusal = await admitChain(body);
            if (refusal) {
              commandStates.set(commandId, { commandId, invocationId: null, status: "failed", phase: "allocated", admission: null, admissionRefusal: { reason: refusal, at: "2026-11-10T00:00:00Z" } });
              cmd = { commandId, outcome: "failed", result: "none", statusUrl, reason: refusal };
              commands.set(body.idempotencyKey, cmd);
              return ok(cmd);
            }
          }
          const writeInvocation = await policy.allocateInvocation({ caller: gateway, user: { uid: CANARY }, connectionId: CONN, taskId: body.id, inputDigest: NO_OPTIONS, idempotencyKey: body.idempotencyKey });
          stored.set(body.id, { itemBank: { saved: true, references: [`gc-${body.id}-${commandId}-i0`] }, writeInvocationId: writeInvocation.invocationId });
          const { plan } = tweak.chain ? await policy.planLookup({ caller: gateway, user: { uid: CANARY }, invocationToken: writeInvocation.invocationToken }) : { plan: null };
          const admission = {
            planDigest: plan?.planDigest ?? "digest-unchained",
            stages: Object.fromEntries((plan?.stages ?? [{ stage: "s0", lang: "0176", revision: serving["0176"], tagUrl: `https://${serving["0176"]}.test` }])
              .map(st => [st.stage, { lang: st.lang, revision: st.revision, tagUrl: st.tagUrl, intents: [] }]))
          };
          commandStates.set(commandId, { commandId, invocationId: writeInvocation.invocationId, status: "completed", phase: "admitted", admission });
          // `commandRewrites` stands for an api that writes again for the same key.
          commandOutcomes.set(commandId, [{ stage: "s0", outcome: "completed", steps: ["questions", "items"] }]);
          if (cmd && tweak.commandRewrites) commandOutcomes.get(cmd.commandId)?.push({ stage: "s0", outcome: "completed", steps: ["questions", "items"] });
          cmd = { commandId, outcome: "completed", result: "available", statusUrl };
          commands.set(body.idempotencyKey, cmd);
        }
        return ok(cmd);
      }
      const commandRead = pathname.match(/^\/command\/([^/]+)$/);
      if (origin === config.apiUrl && commandRead && method === "GET") {
        const cmd = [...commands.values()].find(c => c.commandId === decodeURIComponent(commandRead[1]));
        return cmd ? ok(cmd) : refused(404, "command-not-found");
      }
      if (origin === config.apiUrl && pathname === "/data" && method === "GET") {
        // As api's read path: the stored result, signed afresh for each view
        // in a `read` stage. `readPlanRequired` stands for a Policy from before
        // the read stage, `readLosesReferences` for a view that drops the save.
        const { searchParams } = new URL(url);
        const id = searchParams.get("id");
        const saved = stored.get(id);
        if (!saved || searchParams.get("connection") !== CONN) return ok({ errors: [{ message: "no result", code: "artifact-not-found" }] });
        if (tweak.readPlanRequired) return ok({ errors: [{ message: "Permission check is unavailable; protected functions cannot run.", code: "plan-required" }] });
        views += 1;
        // As api's read path: one invocation per stored artifact for all of its views.
        const readInvocation = await policy.allocateInvocation({ caller: gateway, user: { uid: CANARY }, connectionId: CONN, taskId: id, inputDigest: NO_OPTIONS, idempotencyKey: `read.${saved.writeInvocationId}` });
        // Broker's record of this view's signing, unless a tweak replaces it
        // (`readAudit`): "none", or records that look like controls but aren't.
        const signing = { event: "execute", outcome: "allowed", fn: "init", op: "learnosity.sign-questions-preview", opid: `${readInvocation.invocationId}/read/prog.0`, jti: `jti-read-${views}`, connectionId: CONN, at: clock.now };
        const forged = {
          none: null,
          denied: { ...signing, outcome: "denied", reason: "plan-required" },
          otherInvocation: { ...signing, opid: "inv-unrelated/read/prog.0" },
          otherStage: { ...signing, opid: `${readInvocation.invocationId}/s0/prog.0` },
          sameToken: { ...signing, jti: "jti-read-1" },
          // The review's repro: identical denied records from an unrelated invocation.
          unrelatedDenied: { ...signing, outcome: "denied", reason: "plan-required", opid: "inv-unrelated/read/prog.0", jti: "jti-x" },
        };
        const record = tweak.readAudit ? forged[tweak.readAudit] : signing;
        if (record) auditLog.push(record);
        const itemBank = tweak.readLosesReferences ? { saved: true, references: [] } : saved.itemBank;
        // eslint-disable-next-line camelcase -- Learnosity's field names
        const request = { consumer_key: "k", timestamp: "20261023-1900", signature: `sig-read-${views}`, questions: [] };
        return ok({ data: { type: "questions", data: { questions: [], itemBank }, request }, errors: [] });
      }
      if (origin === config.policyUrl) {
        const caller = callerOf(headers, "urn:graffiticode:policy");
        if (pathname === "/v1/invocations") {
          if (commandKeys.has(body.idempotencyKey)) return refused(403, "command-protocol");
          return ok(await policy.allocateInvocation({ caller, user: user(headers), ...body }));
        }
        const snapResult = pathname.match(/^\/v1\/commands\/([^/]+)\/records\/result$/);
        if (snapResult && method === "GET") {
          assert.equal(caller?.role, "gateway", "a command's records are read as the gateway");
          const text = snaps.results.get(decodeURIComponent(snapResult[1]));
          return text ? ok({ result: { text, digest: createHash("sha256").update(text).digest("hex") } }) : ok({ result: null });
        }
        const commandRecord = pathname.match(/^\/v1\/commands\/([^/]+)\/records\/(state|outcomes)$/);
        if (commandRecord && method === "GET") {
          assert.equal(caller?.role, "gateway", "a command's records are read as the gateway");
          const id = decodeURIComponent(commandRecord[1]);
          if (commandRecord[2] === "outcomes") return commandStates.has(id) ? ok({ outcomes: commandOutcomes.get(id) ?? [] }) : refused(404, "command-not-found");
          const state = commandStates.get(id);
          return state ? ok(state) : refused(404, "command-not-found");
        }
        if (pathname === "/v1/invocations/plan") return ok(await policy.planLookup({ caller, user: user(headers), ...body }));
        if (pathname === "/v1/admissions") return ok(await policy.admit({ caller, user: user(headers), ...body }));
        if (pathname === "/v1/snapshot") {
          const snap = await policy.snapshot({ caller, user: user(headers), ...body });
          // `policyAllowsAuthor` stands for a Policy still on registry v6 with Author enabled.
          return ok(tweak.policyAllowsAuthor ? { ...snap, allowed: [...snap.allowed, "author"] } : snap);
        }
        if (pathname === "/v1/mint") return ok(await policy.mint({ caller, ...body }));
        if (pathname === "/v1/connections" && method === "GET") return ok(await manager.list({ caller, user: user(headers) }));
        if (pathname === "/v1/receipts/reconcile") return ok(await policy.reconcile({ caller, user: user(headers), ...body }));
        const permissions = pathname.match(/^\/v1\/connections\/([^/]+)\/owner-permissions$/);
        if (permissions && method === "PUT") {
          // `brokenRestore` stands for a restore that doesn't put back what was there.
          const asked = tweak.brokenRestore && body.permissions === (tweak.initialPermissions ?? null) ? [] : body.permissions;
          return ok(await manager.setOwnerPermissions({ caller, user: user(headers), connectionId: decodeURIComponent(permissions[1]), permissions: asked }));
        }
      }
      if (origin === config.languageUrl && pathname === "/preflight") {
        assert.equal(headers["X-Caller-Identity"], `id|${config.gatewayAccount}|urn:graffiticode:0176`);
        return ok({ manifest: manifestOf(body.code, body.stage, serving["0176"]) });
      }
      if (origin === config.brokerUrl && pathname === "/v1/execute") {
        const caller = callerOf(headers, "urn:graffiticode:broker");
        // `v6Broker` stands for a Broker still on registry v6, Author gated off.
        if (tweak.v6Broker && body.op === "learnosity.sign-author") return refused(403, "operation-not-enabled");
        return ok(await broker.execute({ caller, token: headers.Authorization.replace(/^Bearer /, ""), op: body.op, payload: body.payload }));
      }
    } catch (err) {
      if (err instanceof BrokerRefused) return refused(err.status, err.reason);
      if (err instanceof PolicyDenied) return refused(403, err.reason);
      throw err;
    }
    return { status: 404, json: null };
  };
  const idToken = async (account, audience) => (tweak.noImpersonation ? Promise.reject(new Error("permission denied to impersonate")) : `id|${account}|${audience}`);
  // The audit source the saved read polls: the window's records, as Cloud
  // Logging would return them. `auditWrite` adds a write in the window, at
  // once ("now") or only from the third poll ("late", a log that arrives after
  // the reads' own).
  const polls = [];
  const auditEvents = async ({ since, until, connectionId }) => {
    polls.push(clock.now);
    const from = Date.parse(since);
    const to = Date.parse(until);
    const inWindow = auditLog.filter(e => e.connectionId === connectionId && e.at >= from && e.at <= to);
    const write = { event: "execute", fn: "save-to-itembank", op: "learnosity.write-items", opid: "inv-x/s0/n1.0", connectionId, at: from + 1 };
    if (tweak.auditWrite === "now" || (tweak.auditWrite === "late" && polls.length >= 3)) inWindow.push(write);
    return inWindow;
  };
  return { http, idToken, writes, connections, deploy, serving, reconcileAsks, clock, auditEvents, polls, snaps, snapReads, apiRequests };
};

const memoryRetryState = () => {
  const state = { value: null };
  return { state, load: async () => state.value, save: async v => { state.value = v; }, clear: async () => { state.value = null; } };
};
const run = async (w, over = {}, { retryState = null, runId = "t1", servingRevision = async lang => w.serving[lang], archiveDrafts = null, auditEvents = w.auditEvents, snapReads = w.snapReads, onBaseline = null, beforeNarrow = null, http = w.http } = {}) => runCanary({
  archiveDrafts,
  auditEvents,
  snapReads,
  // A clock the canary's waits advance, so nothing really sleeps.
  now: () => w.clock.now,
  sleep: async ms => { w.clock.slept.push(ms); w.clock.now += ms; },
  http,
  onBaseline,
  beforeNarrow,
  idToken: w.idToken,
  accessToken: async () => "user-token",
  parse: async src => ({ src, code: src }),
  config: { ...config, ...over },
  servingRevision,
  retryState,
  runId
});
const byName = results => Object.fromEntries(results.map(r => [r.name, r.ok]));

test("passes end to end while paused with the canary configured, writing once for the replayed operation", async () => {
  const w = await world();
  const { ok, results } = await run(w);
  assert.equal(ok, true, JSON.stringify(results));
  assert.deepEqual(Object.keys(byName(results)), [
    "gateway preview", "gateway write", "gateway write effects", "gateway write retry", "gateway write retry effects",
    "author removed: policy", "author removed",
    "token replay: first use", "token replay", "receipt replay: first write", "receipt replay",
    "revocation probe: first write", "revocation probe: replay after narrowing", "revocation probe: minted, then narrowed",
    "revocation probe: permissions restored"
  ]);
  // One write for the receipt replay, one for the probe; nothing after narrowing.
  assert.deepEqual(w.writes, ["/itembank/questions", "/itembank/items", "/itembank/questions", "/itembank/items"]);
  assert.equal((await w.connections.get(CONN)).ownerPermissions ?? null, null);
});

test("restores owner permissions the canary connection already had, exactly", async () => {
  const initial = [{ lang: "0176", fn: "init" }, { lang: "0176", fn: "save-to-itembank" }];
  const w = await world({ tweak: { initialPermissions: initial } });
  const { ok, results } = await run(w);
  assert.equal(ok, true, JSON.stringify(results));
  assert.deepEqual((await w.connections.get(CONN)).ownerPermissions, initial);
});

// #634: the baseline is persisted before anything narrows, and checked again at the end.
const tracing = w => {
  const events = [];
  const http = async request => {
    if (request.method === "PUT" && /owner-permissions$/.test(request.url)) events.push("narrow-or-restore");
    return w.http(request);
  };
  return { events, http };
};

test("#634: persists the owner-permission baseline before the first narrowing, and checks end equals start", async () => {
  const initial = [{ lang: "0176", fn: "init" }, { lang: "0176", fn: "save-to-itembank" }];
  const w = await world({ tweak: { initialPermissions: initial } });
  const { events, http } = tracing(w);
  const baselines = [];
  const out = await run(w, {}, { http, onBaseline: async b => { events.push("baseline"); baselines.push(b); } });
  assert.equal(out.ok, true, JSON.stringify(out.results.filter(r => !r.ok)));
  assert.equal(events[0], "baseline");
  assert.ok(events.filter(e => e === "narrow-or-restore").length >= 3);
  assert.deepEqual(baselines, [initial]);
  assert.equal(byName(out.results)[BASELINE_CHECK], true);
  assert.equal(byName(out.results)[END_EQUALS_START], true);
  assert.deepEqual(out.permissionsStart, initial);
  assert.deepEqual(out.permissionsEnd, initial);
  assert.equal(byName(out.results)[RESTORE_CHECKS[1]], true);
});

test("#634: under chain admission, both narrowings follow the baseline and both restores pass", async () => {
  const w = await world({ tweak: { chain: true } });
  const { events, http } = tracing(w);
  const out = await run(w, { chainAdmission: true }, { http, onBaseline: async () => { events.push("baseline"); } });
  assert.equal(out.ok, true, JSON.stringify(out.results.filter(r => !r.ok)));
  assert.equal(events[0], "baseline");
  for (const name of [BASELINE_CHECK, END_EQUALS_START, ...RESTORE_CHECKS]) assert.equal(byName(out.results)[name], true, name);
});

test("#634: a narrowing the coordination guard refuses never reaches Policy, and the run fails", async () => {
  const w = await world();
  const { events, http } = tracing(w);
  const out = await run(w, {}, { http, onBaseline: async () => {}, beforeNarrow: async () => { throw new Error("under another acquisition; not narrowing"); } });
  assert.equal(out.ok, false);
  assert.equal(events.filter(e => e === "narrow-or-restore").length, 1, "only the restore in finally, back to the baseline");
  assert.equal(byName(out.results)[END_EQUALS_START], true);
});

test("#634: a passing chain-admission run reports every check release completion requires, by name", async () => {
  const w = await world({ tweak: { chain: true } });
  const out = await run(w, { chainAdmission: true }, { onBaseline: async () => {} });
  assert.equal(out.ok, true, JSON.stringify(out.results.filter(r => !r.ok)));
  const passed = new Set(out.results.filter(r => r.ok).map(r => r.name));
  const missing = REQUIRED_CHECKS.filter(n => !passed.has(n));
  assert.deepEqual(missing, [], `names the canary never reports: ${missing.join(", ")}`);
});

test("#634: when the baseline cannot be persisted, nothing narrows and the run fails", async () => {
  const w = await world();
  const { events, http } = tracing(w);
  const out = await run(w, { chainAdmission: true }, { http, onBaseline: async () => { throw new Error("coordination write failed: 503"); } });
  assert.equal(out.ok, false);
  assert.deepEqual(events, []);
  assert.equal(byName(out.results)[BASELINE_CHECK], false);
  assert.equal(out.results.some(r => r.name.startsWith("revocation probe") || r.name.startsWith("denied final stage")), false);
  assert.equal(out.permissionsStart, null);
});

test("#634: a restore that does not put the baseline back fails end equals start", async () => {
  const w = await world({ tweak: { brokenRestore: true } });
  const out = await run(w, {}, { onBaseline: async () => {} });
  assert.equal(out.ok, false);
  assert.equal(byName(out.results)[END_EQUALS_START], false);
});

test("fails the revocation probe against a Broker without live authorization", async () => {
  const w = await world({ tweak: { noLiveAuthorization: true } });
  const { ok, results } = await run(w);
  assert.equal(ok, false);
  assert.equal(byName(results)["revocation probe: replay after narrowing"], false);
  assert.equal(byName(results)["revocation probe: minted, then narrowed"], false);
  // Permissions are restored however the probe went.
  assert.equal(byName(results)["revocation probe: permissions restored"], true);
});

test("fails the canary when owner permissions aren't restored exactly", async () => {
  const { ok, results } = await run(await world({ tweak: { brokenRestore: true } }));
  assert.equal(ok, false);
  assert.equal(byName(results)["revocation probe: permissions restored"], false);
});

test("skips the probe when asked, before W2 is released", async () => {
  const w = await world({ tweak: { noLiveAuthorization: true } });
  const { ok, results } = await run(w, { revocationProbe: false });
  assert.equal(ok, true, JSON.stringify(results));
  assert.equal(results.some(r => r.name.startsWith("revocation probe")), false);
});

test("fails token replay when the broker accepts a reused execution token", async () => {
  const { results, ok } = await run(await world({ tweak: { noReplayProtection: true } }));
  assert.equal(ok, false);
  assert.equal(byName(results)["token replay"], false);
});

test("fails receipt replay when a fresh token for the same operation writes again", async () => {
  const w = await world({ tweak: { noReceipts: true } });
  // Without the probe's own write, so the count is the replay's alone.
  const { results, ok } = await run(w, { revocationProbe: false });
  assert.equal(ok, false);
  assert.equal(byName(results)["receipt replay"], false);
  assert.equal(w.writes.length, 4);
});

test("fails the gateway preview without a signed request, and the direct path without impersonation", async () => {
  const unsigned = await run(await world({ tweak: { unsignedPreview: true } }));
  assert.equal(byName(unsigned.results)["gateway preview"], false);
  const noImpersonation = await run(await world({ tweak: { noImpersonation: true } }));
  assert.equal(noImpersonation.ok, false);
  assert.match(noImpersonation.results.find(r => r.name === "direct path").detail, /impersonate/);
  assert.equal(byName(noImpersonation.results)["gateway write"], true);
});

test("recognizes signed requests as objects or JSON text, and nothing else", () => {
  assert.equal(hasSignedRequest({ request: { security: { signature: "s" } } }), true);
  assert.equal(hasSignedRequest({ request: JSON.stringify({ security: { signature: "s" } }) }), true);
  assert.equal(hasSignedRequest({ text: "mentions security and signature" }), false);
  assert.equal(hasSignedRequest({ security: { signature: 7 } }), false);
  // Questions requests carry the security fields at the top level.
  // eslint-disable-next-line camelcase -- Learnosity's field names
  const questions = { consumer_key: "k", timestamp: "20261005-2012", user_id: "u", signature: "s", questions: [] };
  assert.equal(hasSignedRequest({ request: questions }), true);
  assert.equal(hasSignedRequest({ request: JSON.stringify(questions) }), true);
  assert.equal(hasSignedRequest({ request: { signature: "s" } }), false);
});

test("fails author removed when Policy still offers Author", async () => {
  const { results, ok } = await run(await world({ tweak: { policyAllowsAuthor: true } }));
  assert.equal(ok, false);
  assert.equal(byName(results)["author removed: policy"], false);
  assert.equal(byName(results)["token replay"], true);
});

test("fails author removed against a Broker still on registry v6", async () => {
  const { results, ok } = await run(await world({ tweak: { v6Broker: true } }));
  assert.equal(ok, false);
  assert.equal(byName(results)["author removed: policy"], true);
  assert.equal(byName(results)["author removed"], false);
  assert.match(results.find(r => r.name === "author removed").detail, /operation-not-enabled/);
});

test("fails when the gateway's write response doesn't say what the save did (W3b effects)", async () => {
  const w = await world({ tweak: { noEffects: true } });
  const { ok, results } = await run(w);
  assert.equal(ok, false);
  const failed = results.filter(r => !r.ok).map(r => [r.name, r.detail]);
  assert.deepEqual(failed, [["gateway write effects", "no save effect in the response"], ["gateway write retry effects", "no save effect in the response"]]);
});

// W4 (capability plan section F, AT-03 and AT-07 live, AT-12's canary).
const W4_CHECKS = ["chain admission: pinned", "chain admission: L0000 stage: compiled", "chain admission: L0000 stage", "denied final stage", "direct path: admitted"];

test("W4: passes with the canary connection under chain admission, every write pinned and the denied chain refused at admission", async () => {
  const w = await world({ tweak: { chain: true } });
  const { ok, results } = await run(w, { chainAdmission: true });
  assert.equal(ok, true, JSON.stringify(results));
  const names = Object.keys(byName(results));
  for (const name of W4_CHECKS) assert.ok(names.includes(name), name);
  assert.match(results.find(r => r.name === "chain admission: pinned").detail, /s0=l0176-ra/);
  assert.match(results.find(r => r.name === "chain admission: L0000 stage").detail, /s0=l0176-ra s1=l0000-ra/);
  // The denied chain wrote nothing: the receipt replay's and the probe's writes only.
  assert.deepEqual(w.writes, ["/itembank/questions", "/itembank/items", "/itembank/questions", "/itembank/items"]);
});

test("W4: fails pinned admission and the denied final stage when the gateway doesn't admit chains", async () => {
  const { ok, results } = await run(await world({ tweak: { chain: true, noAdmission: true } }), { chainAdmission: true });
  assert.equal(ok, false);
  assert.equal(byName(results)["chain admission: pinned"], false);
  assert.equal(byName(results)["denied final stage"], false);
  assert.match(results.find(r => r.name === "denied final stage").detail, /1 effects/);
});

test("W4: retries a write across an L0176 deploy, still pinned to the revision it was admitted on", async () => {
  const w = await world({ tweak: { chain: true } });
  const retryState = memoryRetryState();
  const first = await run(w, { chainAdmission: true }, { retryState, runId: "r1" });
  assert.equal(first.ok, true, JSON.stringify(first.results));
  assert.equal(retryState.state.value.revision, "l0176-ra");
  // Run again without a deploy: refused, and the record is kept.
  const early = await run(w, { chainAdmission: true }, { retryState, runId: "r2" });
  assert.equal(byName(early.results)["retry across a deploy: deployed"], false);
  assert.match(early.results.find(r => r.name === "retry across a deploy: deployed").detail, /deploy L0176/);
  assert.notEqual(retryState.state.value, null);
  w.deploy("l0176-rb");
  const after = await run(w, { chainAdmission: true }, { retryState, runId: "r3" });
  assert.equal(after.ok, true, JSON.stringify(after.results));
  assert.equal(byName(after.results)["retry across a deploy"], true);
  assert.match(after.results.find(r => r.name === "retry across a deploy").detail, /replayed on l0176-ra/);
  assert.equal(retryState.state.value, null);
});

test("W4: fails the retry across a deploy when the gateway preflights the new revision instead of the pinned one", async () => {
  const w = await world({ tweak: { chain: true, ignorePlan: true } });
  const retryState = memoryRetryState();
  assert.equal((await run(w, { chainAdmission: true }, { retryState, runId: "r1" })).ok, true);
  w.deploy("l0176-rb");
  const { ok, results } = await run(w, { chainAdmission: true }, { retryState, runId: "r2" });
  assert.equal(ok, false);
  assert.equal(byName(results)["retry across a deploy"], false);
  assert.match(results.find(r => r.name === "retry across a deploy").detail, /plan-mismatch/);
});

test("W4: after the cutover, v1-shaped sessions are refused and the direct path runs under plans", async () => {
  const w = await world({ tweak: { chain: true, min: 2 } });
  const { ok, results } = await run(w, { chainAdmission: true, afterCutover: true });
  assert.equal(ok, true, JSON.stringify(results));
  assert.equal(byName(results)["v1 refused: invocation marked"], true);
  assert.equal(byName(results)["v1 refused"], true);
  assert.equal(byName(results)["receipt replay"], true);
});

test("W4: fails the v1 check if Policy hasn't cut over", async () => {
  const { ok, results } = await run(await world({ tweak: { chain: true } }), { chainAdmission: true, afterCutover: true });
  assert.equal(ok, false);
  assert.equal(byName(results)["v1 refused: invocation marked"], false);
});

// Review of PR 7c: missing evidence is a failure, never a pass.
test("W4: fails pinned admission when the serving revision can't be resolved", async () => {
  const { ok, results } = await run(await world({ tweak: { chain: true } }), { chainAdmission: true }, { servingRevision: async () => null });
  assert.equal(ok, false);
  assert.equal(byName(results)["chain admission: pinned"], false);
  assert.match(results.find(r => r.name === "chain admission: pinned").detail, /serving revision unknown/);
  assert.equal(byName(results)["chain admission: L0000 stage"], false);
});

test("W4: fails pinned admission when L0176's stage is pinned to another revision than the one serving", async () => {
  const w = await world({ tweak: { chain: true } });
  const { ok, results } = await run(w, { chainAdmission: true }, { servingRevision: async lang => (lang === "0176" ? "l0176-other" : w.serving[lang]) });
  assert.equal(ok, false);
  assert.equal(byName(results)["chain admission: pinned"], false);
});

test("W4: fails the L0000 stage check when the chain runs without its L0000 stage", async () => {
  const { ok, results } = await run(await world({ tweak: { chain: true, noDataStage: true } }), { chainAdmission: true });
  assert.equal(ok, false);
  assert.equal(byName(results)["chain admission: L0000 stage: compiled"], true);
  assert.equal(byName(results)["chain admission: L0000 stage"], false);
});

// WRITE-02 (W5): the canary reconciles its own gateway write, by its key.
test("reconcile: asks for the gateway write by its exact key, waits out the too-early answer once, and passes on applied", async () => {
  const w = await world({ tweak: { chain: true } });
  const { ok, results } = await run(w, { chainAdmission: true, reconcile: true });
  assert.equal(ok, true, JSON.stringify(results));
  assert.match(results.find(r => r.name === "reconcile").detail, /^applied; 2 record\(s\) carry the mark/);
  // Two asks for the same invocation, with one wait between them (90 s + 2 s).
  assert.equal(w.reconcileAsks.length, 2);
  assert.equal(new Set(w.reconcileAsks).size, 1);
  assert.deepEqual(w.clock.slept, [92_000]);
});

test("reconcile: fails when the write's marks aren't found", async () => {
  const w = await world({ tweak: { chain: true, unreconciled: true } });
  const { ok, results } = await run(w, { chainAdmission: true, reconcile: true });
  assert.equal(ok, false);
  assert.equal(byName(results).reconcile, false);
  assert.match(results.find(r => r.name === "reconcile").detail, /^unresolved; 0 record/);
});

test("reconcile is opt-in: without it, Policy is never asked", async () => {
  const w = await world({ tweak: { chain: true } });
  const { ok } = await run(w, { chainAdmission: true });
  assert.equal(ok, true);
  assert.deepEqual(w.reconcileAsks, []);
});

// C6 slice 5: the save as POST /command, as the console sends it.
test("--command: saves through POST /command once per key, shows it in the view, and a preview isn't a command", async () => {
  const w = await world();
  const { ok, results } = await run(w, { command: true, savedRead: false });
  assert.equal(ok, true, JSON.stringify(results));
  const names = Object.keys(byName(results));
  for (const name of ["command write", "command write: saved", "command write retry", "command status", "command preview refused"]) {
    assert.ok(names.includes(name), name);
  }
  assert.ok(names.indexOf("gateway write") < names.indexOf("command write"), "the bridge path still runs, first");
});

test("--l0185-tail: saves through POST /command over an L0185 fetch stage, and shows it in the view", async () => {
  const w = await world();
  const { ok, results } = await run(w, { command: true, l0185Tail: true, savedRead: false });
  assert.equal(ok, true, JSON.stringify(results));
  assert.equal(byName(results)["command over L0185"], true);
  assert.equal(byName(results)["command over L0185: saved"], true);
  assert.equal(byName(results)["command over L0185 retry"], true);
  const { results: without } = await run(await world(), { command: true, savedRead: false });
  assert.ok(!without.some(r => r.name.startsWith("command over L0185")));
});

test("--l0185-tail: fails when the command over L0185 doesn't complete", async () => {
  const w = await world({ tweak: { l0185TailFails: true } });
  const { ok, results } = await run(w, { command: true, l0185Tail: true, savedRead: false });
  assert.equal(ok, false);
  assert.equal(byName(results)["command over L0185"], false);
  assert.equal(byName(results)["command write"], true);
});

test("--command off: the canary never posts a command", async () => {
  const w = await world();
  const { results } = await run(w);
  assert.ok(!results.some(r => r.name.startsWith("command")));
});

test("--command: fails the retry when the api writes again for the same key", async () => {
  const w = await world({ tweak: { commandRewrites: true } });
  const { ok, results } = await run(w, { command: true });
  assert.equal(ok, false);
  assert.equal(byName(results)["command write"], true);
  assert.equal(byName(results)["command write retry"], false);
});

test("--command: fails when the api takes a preview as a command", async () => {
  const w = await world({ tweak: { commandPreviewAccepted: true } });
  const { ok, results } = await run(w, { command: true });
  assert.equal(ok, false);
  assert.equal(byName(results)["command preview refused"], false);
});

test("--command with --reconcile reconciles the command's key as well as the bridge write's", async () => {
  const w = await world({ tweak: { chain: true } });
  const { ok, results } = await run(w, { chainAdmission: true, reconcile: true, command: true });
  assert.equal(ok, true, JSON.stringify(results));
  assert.equal(byName(results)["reconcile: command"], true);
  assert.equal(new Set(w.reconcileAsks).size, 2, "two invocations: the bridge write's and the command's");
});

// C6 (COMMANDS_L0176=on): the bridge runs every save as a command, so a save's
// key is the command's, and Policy refuses it on the legacy invocation route
// (command-protocol). Every check that looked up the gateway's invocation
// reads the command's record instead.
const PRODUCTION = { chainAdmission: true, savedRead: true, reconcile: true, command: true };

test("C6: passes with saves run as commands, reading each command's record, never the legacy route", async () => {
  const w = await world({ tweak: { chain: true, commands: true } });
  const { ok, results } = await run(w, PRODUCTION);
  assert.equal(ok, true, JSON.stringify(results.filter(r => !r.ok)));
  const detail = name => results.find(r => r.name === name).detail;
  assert.match(detail("chain admission: pinned"), /contract 2, plan .* s0=l0176-ra/);
  assert.match(detail("denied final stage"), /command failed, no plan/);
  assert.match(detail("saved read: audit"), /^bounded evidence/);
});

test("C6: the legacy lookups the canary made before fail exactly as production did", async () => {
  // What the canary saw from 2026-11-10: the gateway write, the saved read's
  // audit and the denied final stage asked the legacy route for a command's key.
  const w = await world({ tweak: { chain: true, commands: true } });
  const { results } = await run(w, PRODUCTION);
  assert.ok(!results.some(r => /command-protocol/.test(r.detail)), "no check reaches the legacy route with a command's key");
});

test("C6: a refused command's reason, once Policy records it, is the denied final stage's evidence", async () => {
  const w = await world({ tweak: { chain: true, commands: true, commandReason: true } });
  const { ok, results } = await run(w, PRODUCTION);
  assert.equal(ok, true, JSON.stringify(results.filter(r => !r.ok)));
  assert.match(results.find(r => r.name === "denied final stage").detail, /\["not-granted"\].*command failed \(not-granted\), no plan/);
});

test("C6: fails pinned admission when a command's stage isn't pinned to a tag", async () => {
  const w = await world({ tweak: { chain: true, commands: true, commandUnpinned: true } });
  const { ok, results } = await run(w, { chainAdmission: true });
  assert.equal(ok, false);
  assert.equal(byName(results)["chain admission: pinned"], false);
});

test("C6: a command's save retries across an L0176 deploy under the plan it was admitted on", async () => {
  const w = await world({ tweak: { chain: true, commands: true } });
  const retryState = memoryRetryState();
  const first = await run(w, { chainAdmission: true }, { retryState, runId: "c1" });
  assert.equal(first.ok, true, JSON.stringify(first.results.filter(r => !r.ok)));
  w.deploy("l0176-rb");
  const after = await run(w, { chainAdmission: true }, { retryState, runId: "c2" });
  assert.equal(byName(after.results)["retry across a deploy"], true, JSON.stringify(after.results.filter(r => !r.ok)));
});

// D4 (BRIDGE_L0176=off): the canary's own saves go through POST /command,
// and a compile that would save must be refused.
const RETIRED = { ...PRODUCTION, bridgeRetired: true };

test("D4: with the bridge retired, every check runs through POST /command, and a compile that would save is refused", async () => {
  const w = await world({ tweak: { chain: true, commands: true, bridgeRetired: true } });
  const { ok, results } = await run(w, RETIRED);
  assert.equal(ok, true, JSON.stringify(results.filter(r => !r.ok)));
  const detail = name => results.find(r => r.name === name).detail;
  assert.match(detail("gateway write: bridge retired"), /bridge-retired/);
  assert.match(detail("gateway write"), /^command .* completed$/);
  assert.match(detail("gateway write effects"), /^1 outcome\(s\): completed/);
  assert.match(detail("gateway write retry effects"), /nothing written again/);
  assert.match(detail("chain admission: pinned"), /contract 2, plan .* s0=l0176-ra/);
  assert.match(detail("denied final stage"), /command failed \(not-granted\), never admitted/);
  assert.match(detail("saved read: audit"), /^bounded evidence/);
});

test("D4: a command's save retries across an L0176 deploy under the plan it was admitted on", async () => {
  const w = await world({ tweak: { chain: true, commands: true, bridgeRetired: true } });
  const retryState = memoryRetryState();
  const first = await run(w, { chainAdmission: true, bridgeRetired: true }, { retryState, runId: "d1" });
  assert.equal(first.ok, true, JSON.stringify(first.results.filter(r => !r.ok)));
  w.deploy("l0176-rb");
  const after = await run(w, { chainAdmission: true, bridgeRetired: true }, { retryState, runId: "d2" });
  assert.equal(byName(after.results)["retry across a deploy"], true, JSON.stringify(after.results.filter(r => !r.ok)));
  assert.equal(retryState.state.value, null);
});

test("D4: fails when a compile that would save isn't refused", async () => {
  const w = await world({ tweak: { chain: true, commands: true } });
  const { ok, results } = await run(w, RETIRED);
  assert.equal(ok, false);
  assert.equal(byName(results)["gateway write: bridge retired"], false);
});

test("D4: fails when a retry with the same key writes again", async () => {
  const w = await world({ tweak: { commands: true, bridgeRetired: true, commandRewrites: true } });
  const { ok, results } = await run(w, { bridgeRetired: true });
  assert.equal(ok, false);
  assert.ok(byName(results)["gateway write retry"] === false || byName(results)["gateway write retry effects"] === false, JSON.stringify(results));
});

// Registry v8: every save writes new drafts, so a run archives what it saved.
test("collects the item references each save returned", () => {
  assert.deepEqual(savedItemReferences({ data: { itemBank: { saved: true, references: ["gc-a-i0"], questionReferences: ["gc-a-q0"] }, effects: [] } }), ["gc-a-i0"]);
  assert.deepEqual(savedItemReferences([{ saved: true, references: ["x"] }, { result: { saved: true, references: ["x", "y"] } }, { saved: false, references: ["z"] }]), ["x", "y"]);
});

test("archives the drafts it saved when given an archiver, and only reports them without one", async () => {
  const w = await world();
  const asked = [];
  const out = await run(w, {}, { archiveDrafts: async refs => { asked.push(...refs); return { archived: refs.length, failed: 0 }; } });
  assert.equal(out.ok, true);
  assert.ok(asked.length > 0 && out.cleanup.saved === asked.length && out.cleanup.archived === asked.length);
  const bare = await run(await world());
  assert.equal(bare.ok, true);
  assert.match(bare.cleanup.skipped, /LRN_SANDBOX_KEY/);
});

test("the archiver reads each item back and writes it again as archived", async () => {
  const calls = [];
  const sdk = { init: (service, security, secret, body, action) => ({ security: JSON.stringify(security), request: JSON.stringify(body), action }) };
  const fetch = async (url, { body }) => {
    const action = body.get("action");
    const request = JSON.parse(body.get("request"));
    calls.push({ action, request });
    const data = action === "get" ? request.references.filter(r => r !== "gone").map(reference => ({ reference, status: "unpublished", definition: {} })) : [];
    return { ok: true, status: 200, json: async () => ({ meta: { status: true }, data }) };
  };
  const archive = createDraftArchiver({ sdk, key: "k", secret: "s", domain: "d", fetch });
  assert.deepEqual(await archive(["a", "gone"]), { archived: 1, failed: 1, reason: "1 not found" });
  assert.deepEqual(calls.map(c => c.action), ["get", "set"]);
  assert.deepEqual(calls[1].request.items, [{ reference: "a", status: "archived", definition: {} }]);
});

// --provider (AT-10 release-verify). Learnosity wire fields are snake_case.
/* eslint-disable camelcase */
test("provider checks pass on a preview signed by the attested consumer, with Broker's expires, pinned fields and no-store", () => {
  const now = Date.UTC(2026, 9, 19, 15, 30);
  const key = "preview-consumer-key-kigb";
  const signed = signedPreviewRequest({ data: { request: { consumer_key: key, timestamp: "20261019-1530", user_id: "u", signature: "$02$x", expires: "20261019-1540", type: "local_practice", session_id: "6f1c2a3b-4d5e-4f60-8a7b-9c0d1e2f3a4b", questions: [] } } });
  assert.equal(signed.api, "questions");
  const provider = { expiresMinutes: 10, previewConnection: "conn-p", attestation: { connectionId: "conn-p", consumerKey: keyFingerprint(key), expiresAt: "2027-01-16" } };
  const checks = providerChecks({ signed, cacheControl: "no-store", provider, now });
  assert.deepEqual(checks.map(c => [c.name, c.ok]), [
    ["provider: preview consumer", true], ["provider: expires", true], ["provider: pinned fields", true], ["provider: no-store", true], ["provider: attestation", true],
  ]);
  // Never the key itself.
  assert.ok(!JSON.stringify(checks).includes(key));
});

test("provider checks fail on another consumer, a long or missing expires, unpinned fields, a storable response, or a stale attestation", () => {
  const now = Date.UTC(2026, 9, 19, 15, 30);
  const signed = request => signedPreviewRequest({ request: { consumer_key: "owner-key", timestamp: "20261019-1530", user_id: "u", signature: "$02$x", ...request } });
  const provider = { expiresMinutes: 10, previewConnection: "conn-p", attestation: { connectionId: "conn-other", consumerKey: keyFingerprint("preview-key"), expiresAt: "2026-10-01" } };
  const byName = checks => Object.fromEntries(checks.map(c => [c.name.replace("provider: ", ""), c.ok]));
  const out = byName(providerChecks({ signed: signed({ expires: "20261019-1700", type: "submit_practice", session_id: "chosen" }), cacheControl: "private, max-age=60", provider, now }));
  assert.deepEqual(out, { "preview consumer": false, expires: false, "pinned fields": false, "no-store": false, attestation: false });
  assert.equal(byName(providerChecks({ signed: signed({}), cacheControl: null, provider, now })).expires, false);
  assert.deepEqual(providerChecks({ signed: null, cacheControl: "no-store", provider, now }).map(c => c.ok), [false]);
  assert.equal(byName(providerChecks({ signed: signed({}), cacheControl: "no-store", provider: { ...provider, attestation: null }, now })).attestation, false);
  // Items requests wrap { security, request }.
  assert.equal(signedPreviewRequest({ security: JSON.stringify({ consumer_key: "k", signature: "$02$y" }), request: "{\"type\":\"local_practice\"}" }).request.type, "local_practice");
  assert.equal(learnosityMs("20261019-1540"), Date.UTC(2026, 9, 19, 15, 40));
  assert.equal(learnosityMs("nonsense"), null);
});

test("--provider adds its checks to a run, from the gateway preview", async () => {
  const w = await world();
  const out = await run(w, { provider: { expiresMinutes: 10, previewConnection: "conn-p", attestation: null } });
  const names = out.results.map(r => r.name).filter(n => n.startsWith("provider: "));
  assert.ok(names.length >= 1, JSON.stringify(out.results.map(r => r.name)));
});

// READ-01 live: the view of a saved result (GET /data through the connection).
const SAVED_READ = ["saved read: signed", "saved read: references", "saved read: no save effects", "saved read: audit"];
const savedReadOf = results => Object.fromEntries(results.filter(r => r.name.startsWith("saved read")).map(r => [r.name, r]));

test("saved read: two views of the saved result, each freshly signed, keeping its references, writing nothing", async () => {
  const w = await world();
  const { ok, results } = await run(w, { savedRead: true });
  assert.equal(ok, true, JSON.stringify(results));
  const read = savedReadOf(results);
  assert.deepEqual(Object.keys(read), SAVED_READ);
  assert.match(read["saved read: audit"].detail, /^bounded evidence: no write was logged for this connection between .* within a 120 s observation; read signings observed: 2$/);
});

test("saved read: the audit observation always runs its whole period, even once the reads' own records are in", async () => {
  const w = await world();
  await run(w, { savedRead: true });
  // Polled every 10 s from the reads to the end of the 120 s period: the
  // reads' signings were there on the first poll, and it kept going.
  const gaps = w.polls.slice(1).map((t, i) => t - w.polls[i]);
  assert.ok(gaps.every(g => g === 10_000), JSON.stringify(gaps));
  assert.ok(w.polls.at(-1) - w.polls[0] >= 120_000, `observed ${w.polls.at(-1) - w.polls[0]} ms`);
});

test("saved read: fails when the view is refused plan-required (the contract-v2 bug)", async () => {
  const { ok, results } = await run(await world({ tweak: { readPlanRequired: true } }), { savedRead: true });
  assert.equal(ok, false);
  const read = savedReadOf(results);
  assert.equal(read["saved read: signed"].ok, false);
  assert.match(read["saved read: signed"].detail, /plan-required/);
});

test("saved read: fails when a view loses the saved references", async () => {
  const { ok, results } = await run(await world({ tweak: { readLosesReferences: true } }), { savedRead: true });
  assert.equal(ok, false);
  assert.equal(savedReadOf(results)["saved read: references"].ok, false);
});

test("saved read: fails on a write the audit log shows, though the views' responses report no effects", async () => {
  const { ok, results } = await run(await world({ tweak: { auditWrite: "now" } }), { savedRead: true });
  assert.equal(ok, false);
  const read = savedReadOf(results);
  assert.equal(read["saved read: no save effects"].ok, true);
  assert.equal(read["saved read: audit"].ok, false);
  assert.match(read["saved read: audit"].detail, /a write was logged/);
});

test("saved read: fails on a write whose log arrives after the reads' own", async () => {
  const w = await world({ tweak: { auditWrite: "late" } });
  const { ok, results } = await run(w, { savedRead: true });
  assert.equal(ok, false);
  assert.equal(savedReadOf(results)["saved read: audit"].ok, false);
  // It stopped at the write, on the third poll, not at the controls on the first.
  assert.equal(w.polls.length, 3);
});

test("saved read: fails, not skips, when the reads' own signings never reach the log", async () => {
  const { ok, results } = await run(await world({ tweak: { readAudit: "none" } }), { savedRead: true });
  assert.equal(ok, false);
  assert.match(savedReadOf(results)["saved read: audit"].detail, /only 0 of 2 successful read signings/);
});

// Records that look like the views' signings but don't show this window's
// records arrived: each must leave the control unmet, and the run failed.
for (const [kind, why] of [
  ["unrelatedDenied", "two identical denied records from an unrelated invocation (the review's repro)"],
  ["denied", "denied signings"],
  ["otherInvocation", "successful signings under another invocation"],
  ["otherStage", "successful signings outside the read stage"],
  ["sameToken", "two records of one execution token"],
]) {
  test(`saved read: the audit control isn't met by ${why}`, async () => {
    const { ok, results } = await run(await world({ tweak: { readAudit: kind } }), { savedRead: true });
    assert.equal(ok, false);
    const audit = savedReadOf(results)["saved read: audit"];
    assert.equal(audit.ok, false);
    assert.match(audit.detail, /successful read signings \(distinct execution tokens, the views' invocation\)/);
  });
}

test("saved read: its failure output carries no signature", async () => {
  // A view whose signature repeats: the detail says so, and prints none of them.
  const w = await world();
  const http = async req => {
    const res = await w.http(req);
    if (req.method === "GET" && res.json?.data?.data?.request) res.json.data.data.request.signature = "SECRET-SIGNATURE-VALUE";
    return res;
  };
  const { ok, results } = await runCanary({
    auditEvents: w.auditEvents,
    now: () => w.clock.now,
    sleep: async ms => { w.clock.now += ms; },
    http,
    idToken: w.idToken,
    accessToken: async () => "user-token",
    parse: async src => ({ src, code: src }),
    config: { ...config, savedRead: true },
    servingRevision: async lang => w.serving[lang],
    runId: "t1",
  });
  assert.equal(ok, false);
  const signed = savedReadOf(results)["saved read: signed"];
  assert.equal(signed.ok, false);
  assert.equal(signed.detail, "both views carry the same signature");
  assert.equal(JSON.stringify(results).includes("SECRET-SIGNATURE-VALUE"), false);
});

test("names what's wrong with the views' signatures, never the signatures", () => {
  assert.deepEqual(signatureProblems(["a", "b"], "w"), []);
  assert.deepEqual(signatureProblems([null, "b"], "w"), ["view 1 is unsigned"]);
  assert.deepEqual(signatureProblems(["a", "a"], null), ["both views carry the same signature"]);
  assert.deepEqual(signatureProblems(["w", "b"], "w"), ["view 1 reuses the write's signature"]);
});

test("saved read: without an audit source it fails; --no-audit-check skips only that part, and says so", async () => {
  const none = await run(await world(), { savedRead: true }, { auditEvents: null });
  assert.equal(none.ok, false);
  assert.equal(savedReadOf(none.results)["saved read: audit"].ok, false);
  const lines = [];
  const w = await world();
  const skipped = await runCanary({
    auditEvents: w.auditEvents,
    now: () => w.clock.now,
    sleep: async ms => { w.clock.now += ms; },
    http: w.http,
    idToken: w.idToken,
    accessToken: async () => "user-token",
    parse: async src => ({ src, code: src }),
    config: { ...config, savedRead: true, auditCheck: false },
    servingRevision: async lang => w.serving[lang],
    runId: "t1",
    log: line => lines.push(line)
  });
  assert.equal(skipped.ok, true, JSON.stringify(skipped.results));
  assert.equal("saved read: audit" in savedReadOf(skipped.results), false);
  assert.ok(lines.some(l => /^SKIP saved read: audit \(--no-audit-check\)/.test(l)), lines.join("\n"));
  assert.deepEqual(w.polls, []);
});

test("a language's route is the service, and any tag, its api URL names", () => {
  assert.deepEqual(languageRoute("0000", {}), { service: "l0000", tag: null });
  assert.deepEqual(languageRoute("0000", { BASE_URL_L0000: "https://l0000r-sja7fatcta-uc.a.run.app" }), { service: "l0000r", tag: null });
  assert.deepEqual(languageRoute("0000", { BASE_URL_L0000: "https://release-123---l0000r-sja7fatcta-uc.a.run.app" }), { service: "l0000r", tag: "release-123" });
  assert.deepEqual(languageRoute("0184", { BASE_URL_L0000: "https://l0000r-sja7fatcta-uc.a.run.app" }), { service: "l0184", tag: null });
  assert.deepEqual(languageRoute("0176", { BASE_URL_L0176: "https://l0176.graffiticode.org" }), { service: "l0176", tag: null });
  assert.deepEqual(languageRoute("0176", { BASE_URL_L0176: "not a url" }), { service: "l0176", tag: null });
  // A service name with dashes (C5d's drive) is resolved whole, stable or tagged (#441 review).
  assert.deepEqual(languageRoute("0176", { BASE_URL_L0176: "https://l0176r-c5d-drive-sja7fatcta-uc.a.run.app" }), { service: "l0176r-c5d-drive", tag: null });
  assert.deepEqual(languageRoute("0176", { BASE_URL_L0176: "https://c5d-1---l0176r-c5d-drive-sja7fatcta-uc.a.run.app" }), { service: "l0176r-c5d-drive", tag: "c5d-1" });
  assert.deepEqual(languageRoute("0013", { BASE_URL_L0013: "https://l0013r-c5d-drive-123456789.us-central1.run.app" }), { service: "l0013r-c5d-drive", tag: null });
  assert.deepEqual(languageRoute("0013", { BASE_URL_L0013: "https://rel---l0013r-c5d-drive-123456789.us-central1.run.app" }), { service: "l0013r-c5d-drive", tag: "rel" });
});

test("a route reaches its tag's revision, else the one serving all traffic", () => {
  const service = {
    status: {
      traffic: [
        { revisionName: "l0000r-new", percent: 100, tag: "new" },
        { revisionName: "l0000r-old", percent: 0, tag: "release-123" },
      ]
    }
  };
  assert.equal(routedRevision(service, null), "l0000r-new");
  assert.equal(routedRevision(service, "release-123"), "l0000r-old");
  assert.equal(routedRevision(service, "gone"), null);
  assert.equal(routedRevision({ status: { traffic: [{ latestRevision: true, percent: 100 }], latestReadyRevisionName: "l0000r-latest" } }, null), "l0000r-latest");
});

test("serviceEnv reads a described service's literal env, so routes follow the live api", () => {
  const api = {
    spec: {
      template: {
        spec: {
          containers: [{
            env: [
              { name: "BASE_URL_L0176", value: "https://l0176r-sja7fatcta-uc.a.run.app" },
              { name: "INTERNAL_SECRET", valueFrom: { secretKeyRef: { name: "s", key: "1" } } },
            ]
          }]
        }
      }
    }
  };
  assert.deepEqual(serviceEnv(api), { BASE_URL_L0176: "https://l0176r-sja7fatcta-uc.a.run.app" });
  assert.deepEqual(languageRoute("0176", serviceEnv(api)), { service: "l0176r", tag: null });
  assert.deepEqual(serviceEnv(undefined), {});
});

test("a domain route names the service its mapping serves; the env is the deployed revision's", async () => {
  const { languageRoute, revisionEnv, domainServices } = await import("../lib/canary-env.js");
  const domains = domainServices([{ metadata: { name: "l0000.graffiticode.org" }, spec: { routeName: "l0000r" } }, { metadata: {}, spec: {} }]);
  assert.deepEqual(domains, { "l0000.graffiticode.org": "l0000r" });
  assert.deepEqual(languageRoute("0000", { BASE_URL_L0000: "https://l0000.graffiticode.org" }, domains), { service: "l0000r", tag: null });
  // An unmapped domain, or none given, keeps the old default.
  assert.deepEqual(languageRoute("0176", { BASE_URL_L0176: "https://l0176.graffiticode.org" }, domains), { service: "l0176", tag: null });
  assert.deepEqual(languageRoute("0000", { BASE_URL_L0000: "https://l0000.graffiticode.org" }), { service: "l0000", tag: null });
  assert.deepEqual(revisionEnv({ spec: { containers: [{ env: [{ name: "BASE_URL_L0176", value: "https://l0176r-x-uc.a.run.app" }, { name: "S", valueFrom: {} }] }] } }), { BASE_URL_L0176: "https://l0176r-x-uc.a.run.app" });
  assert.deepEqual(revisionEnv(null), {});
});

// C5d (`snap`, docs/c5d-snapshot-commands-plan.md slice 1 item 5): a
// connectionless capture of a canary-owned item through POST /command.
const SNAP_ITEM = "7vwaCAIyMNCJEzgIfyYY";
const SNAP_CHECKS = ["snap command", "snap url", "snap sequence", "snap command id", "snap retry"];
const snapRun = (w, over = {}, opts = {}) => run(w, { snap: SNAP_ITEM, snapOnly: true, connectionId: null, ...over }, opts);

test("--snap with L0013's bridge retired (D4): a compile of the capture is refused bridge-retired and captures nothing", async () => {
  const w = await world({ tweak: { snapBridgeRetired: true } });
  const { ok, results } = await snapRun(w, { snapBridgeRetired: true });
  assert.equal(ok, true, JSON.stringify(results));
  assert.deepEqual(results.map(r => r.name), [...SNAP_CHECKS, "snap compile: bridge retired"]);
  assert.equal(w.snaps.itemCaptures.get(SNAP_ITEM).nextCaptureSequence, 2, "only the command captured");
  // An api whose bridge still captures fails the check.
  const live = await world();
  const out = await snapRun(live, { snapBridgeRetired: true });
  assert.equal(out.ok, false);
  const failed = out.results.filter(r => !r.ok);
  assert.deepEqual(failed.map(r => r.name), ["snap compile: bridge retired"]);
  assert.match(failed[0].detail, /next capture sequence 2 -> 3/);
  // Without the option, no compile is sent.
  const plain = await world({ tweak: { snapBridgeRetired: true } });
  assert.deepEqual((await snapRun(plain)).results.map(r => r.name), SNAP_CHECKS);
});

test("--snap: captures the item through a connectionless command, published with its reserved sequence and command id, once per key", async () => {
  const w = await world();
  const { ok, results } = await snapRun(w);
  assert.equal(ok, true, JSON.stringify(results));
  assert.deepEqual(results.map(r => r.name), SNAP_CHECKS);
  // The same run-unique key twice; one command, one reservation, one capture.
  assert.deepEqual(w.snaps.keys, ["canary:t1:snap", "canary:t1:snap"]);
  assert.equal(w.snaps.commands.size, 1);
  const [commandId] = [...w.snaps.reservations.keys()];
  assert.equal(w.snaps.reservations.get(commandId).length, 1);
  assert.equal(w.snaps.itemCaptures.get(SNAP_ITEM).nextCaptureSequence, 2);
  assert.match(results.find(r => r.name === "snap url").detail, new RegExp(`^https://storage\\.googleapis\\.com/graffiticode-thumbnails/${SNAP_ITEM}\\.png\\?v=`));
  // The object read from the configured bucket, under its item's name.
  assert.ok(w.snaps.reads.some(([what, bucket, name]) => what === "object" && bucket === "graffiticode-thumbnails" && name === `${SNAP_ITEM}.png`));
  // Snap only: nothing else ran, nothing written to Learnosity.
  assert.deepEqual(w.writes, []);
});

test("--snap: a run-unique key per run", async () => {
  const w = await world();
  assert.equal((await snapRun(w)).ok, true);
  const again = await snapRun(w, {}, { runId: "t2" });
  assert.equal(again.ok, true, JSON.stringify(again.results));
  assert.deepEqual(w.snaps.keys, ["canary:t1:snap", "canary:t1:snap", "canary:t2:snap", "canary:t2:snap"]);
  assert.equal(w.snaps.itemCaptures.get(SNAP_ITEM).nextCaptureSequence, 3, "two runs, two captures");
});

test("--snap: the checks follow the rest of the canary's when not run alone", async () => {
  const w = await world();
  const { ok, results } = await run(w, { snap: SNAP_ITEM });
  assert.equal(ok, true, JSON.stringify(results));
  assert.deepEqual(results.slice(-SNAP_CHECKS.length).map(r => r.name), SNAP_CHECKS);
  assert.ok(results.some(r => r.name === "gateway write"));
});

test("--snap: the configured thumbnails bucket (a drive's)", async () => {
  const w = await world({ tweak: { snapBucket: "graffiticode-c5d-drive" } });
  const { ok, results } = await snapRun(w, { thumbnailBucket: "graffiticode-c5d-drive" });
  assert.equal(ok, true, JSON.stringify(results));
  // Expecting production's bucket, the drive's capture is in the wrong place.
  const other = await snapRun(await world({ tweak: { snapBucket: "graffiticode-c5d-drive" } }));
  assert.equal(other.ok, false);
  assert.equal(byName(other.results)["snap url"], false);
  assert.match(other.results.find(r => r.name === "snap sequence").detail, /nothing published at gs:\/\/graffiticode-thumbnails\//);
});

test("--snap: fails when the command doesn't complete", async () => {
  const w = await world({ tweak: { snapFails: true } });
  const { ok, results } = await snapRun(w);
  assert.equal(ok, false);
  assert.deepEqual(results.map(r => [r.name, r.ok]), [["snap command", false]]);
  assert.match(results[0].detail, /"outcome":"failed"/);
});

const onlyFails = (results, name) => {
  assert.deepEqual(results.map(r => r.name), SNAP_CHECKS);
  assert.deepEqual(results.filter(r => !r.ok).map(r => r.name), [name], JSON.stringify(results));
};

test("--snap: fails when the result's url isn't in the thumbnails bucket", async () => {
  const { ok, results } = await snapRun(await world({ tweak: { snapWrongBucket: true } }));
  assert.equal(ok, false);
  onlyFails(results, "snap url");
  assert.match(results.find(r => r.name === "snap url").detail, /graffiticode\.appspot\.com.* is not https:\/\/storage\.googleapis\.com\/graffiticode-thumbnails\//);
});

test("--snap: fails when the published captureSequence isn't the reserved one", async () => {
  const { ok, results } = await snapRun(await world({ tweak: { snapSequenceMismatch: true } }));
  assert.equal(ok, false);
  onlyFails(results, "snap sequence");
  assert.match(results.find(r => r.name === "snap sequence").detail, /reserved 1, published 2/);
});

test("--snap: fails when the published object names another command", async () => {
  const { ok, results } = await snapRun(await world({ tweak: { snapCommandIdMismatch: true } }));
  assert.equal(ok, false);
  onlyFails(results, "snap command id");
  assert.match(results.find(r => r.name === "snap command id").detail, /names command snap-someone-else, not snap-1-1/);
});

test("--snap: fails when the same key starts a new command", async () => {
  const { ok, results } = await snapRun(await world({ tweak: { snapRetryNewCommand: true } }));
  assert.equal(ok, false);
  onlyFails(results, "snap retry");
  assert.match(results.find(r => r.name === "snap retry").detail, /command snap-2-2, not snap-1-1/);
});

test("--snap: fails when the same key reserves and captures again", async () => {
  const { ok, results } = await snapRun(await world({ tweak: { snapRetryRecaptures: true } }));
  assert.equal(ok, false);
  onlyFails(results, "snap retry");
  const { detail } = results.find(r => r.name === "snap retry");
  assert.match(detail, /reservations \[1\] became \[1,2\]/);
  assert.match(detail, /next capture sequence moved from 2 to 3/);
  assert.match(detail, /changed generation 1001 -> 1002/);
});

// #441 review: an observation missing from both reads is a failure, never "unchanged".
test("--snap: fails when the item's capture counter can't be read, before and after", async () => {
  const w = await world();
  const reads = { ...w.snapReads, itemCaptures: async () => null };
  const { ok, results } = await snapRun(w, {}, { snapReads: reads });
  assert.equal(ok, false);
  onlyFails(results, "snap retry");
  assert.match(results.find(r => r.name === "snap retry").detail, /next capture sequence isn't readable/);
});

test("--snap: fails when the item's capture counter isn't past the reservation", async () => {
  const w = await world();
  const reads = { ...w.snapReads, itemCaptures: async item => ({ item, nextCaptureSequence: 1 }) };
  const { ok, results } = await snapRun(w, {}, { snapReads: reads });
  assert.equal(ok, false);
  onlyFails(results, "snap retry");
});

test("--snap: fails when the object's generation is missing from both reads", async () => {
  const w = await world();
  const reads = {
    ...w.snapReads,
    object: async (bucket, name) => {
      const o = await w.snapReads.object(bucket, name);
      if (o) delete o.generation;
      return o;
    },
  };
  const { ok, results } = await snapRun(w, {}, { snapReads: reads });
  assert.equal(ok, false);
  onlyFails(results, "snap retry");
  assert.match(results.find(r => r.name === "snap retry").detail, /no readable generation/);
});

test("--snap: fails, rather than passing, without the operator's reads", async () => {
  const { ok, results } = await snapRun(await world(), {}, { snapReads: null });
  assert.equal(ok, false);
  assert.deepEqual(results.map(r => [r.name, r.ok]), [["snap", false]]);
});

test("--snap against a private api: every api request carries the invoker's token for the service's stable URL, not the tag URL it goes to", async () => {
  const invoker = "console-run@p.iam.gserviceaccount.com";
  const w = await world({ tweak: { privateApi: invoker } });
  const { ok, results } = await snapRun(w, { apiInvoker: invoker, apiAudience: STABLE_API });
  assert.equal(ok, true, JSON.stringify(results));
  assert.ok(w.apiRequests.length >= 3);
  assert.ok(w.apiRequests.every(r => r.invoker === `Bearer id|${invoker}|${STABLE_API}`));
  // The request URL's own origin as the audience is refused (#441 review).
  const tagAudience = await snapRun(await world({ tweak: { privateApi: invoker } }), { apiInvoker: invoker, apiAudience: config.apiUrl });
  assert.equal(tagAudience.ok, false);
  assert.match(tagAudience.results[0].detail, /POST \/task \(L0013\): 403/);
  // An invoker with no audience is refused outright.
  await assert.rejects(snapRun(await world(), { apiInvoker: invoker }), /apiAudience/);
  // Without the invoker, the private api refuses the canary.
  const refused = await snapRun(await world({ tweak: { privateApi: invoker } }));
  assert.equal(refused.ok, false);
  assert.match(refused.results[0].detail, /POST \/task \(L0013\): 403/);
});

test("--snap: the capture program is the console's, as L0013's parser writes it", async () => {
  const { parser } = await import("@graffiticode/parser");
  const { readFile } = await import("node:fs/promises");
  const lexicon = JSON.parse(await readFile(new URL("../../languages/l0013/crates/core/src/lexicon-additions.json", import.meta.url), "utf8"));
  const parsed = await parser.parse(13, `snap item "${SNAP_ITEM}" {}..`, lexicon);
  // The same tree, whatever the node numbering.
  const shape = (code, id = code.root) => {
    const { tag, elts } = code[id];
    return { tag, elts: tag === "STR" ? elts : elts.map(e => shape(code, e)) };
  };
  const task = snapTask(SNAP_ITEM);
  assert.equal(task.lang, "0013");
  assert.deepEqual(shape(task.code), shape(parsed));
});
