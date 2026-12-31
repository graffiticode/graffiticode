import { buildPolicyJwks, buildRenderGrantVerifier, loggableHeaders, renderGrantMiddleware } from "./render-grant.js";
import { buildPreviewGrantIssuer, buildPreviewGrantVerifier, previewGrantMiddleware } from "./preview-grant.js";
import EventEmitter from "events";
import errorHandler from "errorhandler";
import express from "express";
import { randomUUID } from "node:crypto";
import methodOverride from "method-override";
import { createRequire } from "module";
import { accessLog, redactError, redactText, redactUrl } from "@graffiticode/common/redact";
import cors from "cors";
import { buildValidateToken } from "./auth.js";
import { buildModelCache, parseModelCacheConfig } from "./model-cache.js";
import { cacheVerifications } from "@graffiticode/common/verified-tokens";
import { buildCompile, buildInterpreter, buildCommandStart, buildCommandMaterialize } from "./comp.js";
import { materializeCommand } from "./commands/records.js";
import { ARTIFACT_RESULT_FORM } from "./read.js";
import { buildPolicyCommands } from "./commands/policy-commands.js";
import { buildCommandWorker } from "./commands/worker.js";
import { parseCommandFaults } from "./commands/faults.js";
import { buildCommandRouter } from "./routes/command.js";
import { buildSweep, buildSweepAuthorizer, parseSweepConfig } from "./commands/sweep.js";
import { buildWakeEnqueuer, buildWakeHandler, wakeDeliveryFor, WAKE_ROUTE } from "./commands/wake-tasks.js";
import { parseNonblocking } from "./commands/dispatch-deferred.js";
import { buildCommandEnvelope } from "./commands/dispatch.js";
import { buildEligibility, buildChainEligibility, buildCompileEnvelope, buildCommandBridge, scopesEnabled } from "./commands/bridge.js";
import { buildGetData as buildRouteGetData } from "./routes/data.js";
import { buildGoogleIdTokenVerifier } from "@graffiticode/common/caller";
import { GoogleAuth, OAuth2Client } from "google-auth-library";
import { buildDataApi } from "./data.js";
import { createApiAudit } from "./audit.js";
import { buildCallerIdentity } from "./caller-identity.js";
import { buildPreviewContexts } from "./preview-context.js";
import { buildSigningLimiter, parseSigningLimitConfig } from "./signing-limit.js";
import { requestContextMiddleware, runInRequestContext, withinRequestContext } from "@graffiticode/common/request-context";
import { buildAllocateInvocation, buildMetadataIdToken } from "./invocations.js";
import { buildPublicationClient } from "./publications.js";
import { buildLang } from "./lang/index.js";
import { buildChainAdmission, parseChainAdmission } from "./admission.js";
import * as routes from "./routes/index.js";
import { bodyParseRefusal, buildHttpHandler } from "./routes/utils.js";
import { createStorers } from "./storage/index.js";
import { deadlineMiddleware, withinDeadline } from "./deadline.js";
import { buildInstallationIdentity, loadApiRegistry } from "./installation.js";
import { buildIdentityTelemetry } from "./identity-telemetry.js";
import { buildRequestLifecycle, requestSnapshot } from "./request-lifecycle.js";

const require = createRequire(import.meta.url);

// This line is required to ensure the typescript compiler moves the default
// config into the build directory.
// TODO(kevindyer) Refactor the creation of the app to inject the config
/* eslint-disable import/no-commonjs */
require("./../config/config.json");

EventEmitter.defaultMaxListeners = 15;

global.config = require(process.env.CONFIG || "./../config/config.json");
global.config.useLocalCompiles = process.env.LOCAL_COMPILES === "true";
const env = process.env.NODE_ENV || "development";

// @ts-expect-error TS-MIGRATE: checkJs infers a destructured parameter's type from its default; optional fields read as missing
// Tests may supply `validateToken`, `callerIdToken` (the api's ID-token
// minter for compiles, caller-identity.js), `policyIdToken` (its ID-token
// minter for Policy, with POLICY_URL), `audit` and `signingLimiter`.
export const createApp = ({ authUrl, validateToken: givenValidateToken, callerIdToken, policyIdToken, audit: givenAudit, signingLimiter: givenLimiter, renderGrantVerifier: givenRenderGrantVerifier, previewGrantVerifier: givenPreviewGrantVerifier, previewGrantIssuer: givenPreviewGrantIssuer, installationRegistry, verifyIdToken: givenVerifyIdToken, identityTelemetry } = {}) => {
  // I3: the registry and the inbound service-identity verifier, first: an
  // invalid registry, or leniency beside a second installation, refuses to
  // start (installation.js).
  const installationIdentity = buildInstallationIdentity({
    registry: installationRegistry ?? loadApiRegistry(process.env),
    verifyIdToken: givenVerifyIdToken ?? buildGoogleIdTokenVerifier({ OAuth2Client }),
    // I4 evidence (docs/i4-rollout-plan.md §2): one line per admitted request.
    telemetry: identityTelemetry === undefined ? buildIdentityTelemetry({ snapshotOf: requestSnapshot }) : identityTelemetry,
  });
  const { taskStorer, compileStorer, langOverrideStorer, artifactStorer, stageResultStorer, stateStorer } = createStorers();
  const { compile: langCompile, validateOutput, getBaseUrlForLanguage, getPublicBaseUrlForLanguage, getLangAsset, pingLang } = buildLang({ langOverrideStorer });
  // POLICY_URL (the policy service's run.app URL) enables compiles through a
  // selected connection; without it they are refused, never run unguarded.
  const policyUrl = process.env.POLICY_URL;
  const idToken = policyUrl ? (policyIdToken ?? buildMetadataIdToken()) : null;
  // Every compile to L0176 carries the api's identity (caller-identity.js),
  // minted like preflight's. On Cloud Run (K_SERVICE) the metadata server
  // mints it even without POLICY_URL; locally there is none, and compiles go
  // without it.
  const identityMinter = callerIdToken !== undefined
    ? callerIdToken
    : (idToken ?? (process.env.K_SERVICE ? buildMetadataIdToken() : null));
  // I3p: with Policy, each L0176 compile also carries the request's preview
  // context (preview-context.js).
  const previewContext = policyUrl ? buildPreviewContexts({ policyUrl, idToken }) : undefined;
  const callerIdentity = buildCallerIdentity({ idToken: identityMinter, previewContext });
  const compile = buildCompile({ langCompile, callerIdentity });
  // The interpreter pass (plan B3): used only for languages declared in the
  // interpreter manifest and turned on with INTERPRETER_LNNNN.
  const interpreter = buildInterpreter({ langCompile, callerIdentity });
  const allocateInvocation = policyUrl ? buildAllocateInvocation({ policyUrl, idToken }) : null;
  const publications = policyUrl ? buildPublicationClient({ policyUrl, idToken }) : null;
  // Chain admission (capability plan W4): CHAIN_ADMISSION decides which new
  // invocations are allocated for it; a marked one always takes it. Compilers
  // are resolved without any user's override.
  const chainAdmissionMode = parseChainAdmission(process.env);
  const chainAdmission = policyUrl
    ? buildChainAdmission({ policyUrl, idToken, baseUrlFor: lang => getBaseUrlForLanguage(`L${String(lang).replace(/^L/i, "")}`) })
    : null;
  // Security audit, without user identifiers (audit.js).
  const audit = givenAudit ?? createApiAudit();
  // The per-client limit on system preview signing (signing-limit.js).
  const signingLimiter = givenLimiter ?? buildSigningLimiter({ ...parseSigningLimitConfig(process.env), audit });
  // Interpreted stages' models, per instance (model-cache.js); MODEL_CACHE_TTL_MS=0 turns it off.
  const modelCacheConfig = parseModelCacheConfig(process.env);
  const modelCache = modelCacheConfig.enabled ? buildModelCache({ ttlMs: modelCacheConfig.ttlMs, max: modelCacheConfig.max }) : null;
  // Commands (B5): Policy's command routes, when Policy is configured.
  // C5: COMMAND_SCOPES=on makes this api run contract v3 commands, declared
  // on every ownership call (policy-commands.js).
  const scopes = scopesEnabled(process.env);
  const policyCommands = policyUrl ? buildPolicyCommands({ policyUrl, idToken, scopes }) : null;
  // C6 (D2): the one eligibility rule both routes use, and the compile bridge.
  // The bridge reaches the worker through `commandRunner`, built below.
  let commandRunner = null;
  // With COMMAND_SCOPES the whole chain decides (C5); off, the C6 rule.
  const eligible = chainAdmission
    ? (scopes ? buildChainEligibility : buildEligibility)({ preflight: chainAdmission.preflight, baseUrlFor: chainAdmission.baseUrlFor })
    : null;
  const compileEnvelope = policyCommands ? buildCompileEnvelope({ policy: policyCommands }) : null;
  const commandBridge = policyCommands && eligible
    ? buildCommandBridge({ eligible, getRunner: () => commandRunner, compileEnvelope, scopes })
    : null;
  const dataApi = buildDataApi({
    // D2a: a command's key on /compile is answered from its record.
    commandEnvelope: policyCommands ? buildCommandEnvelope({ policy: policyCommands }) : null,
    commandBridge,
    compile,
    langOverrideStorer,
    validateOutput,
    allocateInvocation,
    artifactStorer,
    publications,
    audit,
    chainAdmission,
    admissionWanted: chainAdmissionMode.wants,
    interpreter,
    stageResults: stageResultStorer,
    modelCache,
  });

  const app = express();
  // Every response names its request (X-Request-Id), and every audit record
  // and error body written while handling it: first, so a response that ends
  // early (a redirect, a CORS preflight, a body a parser rejects) does too.
  app.use(requestContextMiddleware);
  // B1 correlation (request-lifecycle.js): the request's entry-time snapshot
  // (its id and validated attempt key), read by the identity line, and one
  // terminal line for a request that carries an attempt key. Evidence only.
  app.use(buildRequestLifecycle());
  // One deadline for the whole request (deadline.js, error handling PR 2e),
  // from when it arrives: uploading and parsing its body spend it too, and
  // every language, preflight and Policy call it makes, their identity tokens,
  // body reads and retry waits share what is left.
  app.use(deadlineMiddleware());
  app.all("*", (req, res, next) => {
    if (req.headers.host.match(/^localhost/) === null) {
      if (req.headers["x-forwarded-proto"] !== "https" && env === "production") {
        console.log("app.all redirecting headers=" + JSON.stringify(loggableHeaders(req.headers), null, 2) + " url=" + redactUrl(req.url));
        res.redirect(["https://", req.headers.host, req.url].join(""));
      } else {
        next();
      }
    } else {
      next();
    }
  });

  if (["development", "test"].includes(env)) {
    app.use(accessLog("dev"));
    app.use(errorHandler({ dumpExceptions: true, showStack: true }));
  } else {
    app.use(accessLog("combined", {
      skip: (req, res) => res.statusCode < 400
    }));
  }
  app.use(cors());
  // Let the /form redirect (and any embedded response) load inside COEP-isolated
  // hosts (claude.ai / chatgpt.com widget iframes). Without CORP the browser blocks
  // the frame ("This content is blocked") at this first hop before the l0NNN redirect.
  app.use((_req, res, next) => {
    res.setHeader("Cross-Origin-Resource-Policy", "cross-origin");
    next();
  });
  // /preview/sign holds its body to its own, smaller cap (routes/preview.js).
  // The parsers' continuations re-enter the request's context, which their
  // stream callbacks lose (the preview parser does so itself).
  app.use("/preview/sign", withinDeadline(routes.previewSignBodyParser));
  app.use(withinRequestContext(withinDeadline(express.json({ limit: "50mb" }))));
  // A body the parser refused (not JSON, too large) is the request's own 4xx,
  // not the final handler's 500.
  app.use(bodyParseRefusal);
  app.use(methodOverride());
  // C5 render grants (render-grant.js): before every route and before user
  // authentication, so a grant reaches only GET /form and GET /data.
  // One key set for both kinds of grant: Policy signs both.
  const policyJwks = policyUrl && idToken ? buildPolicyJwks({ policyUrl, idToken }) : null;
  app.use(renderGrantMiddleware({
    verify: givenRenderGrantVerifier ?? buildRenderGrantVerifier({ jwks: policyJwks }),
  }));
  // Preview grants (preview-grant.js): after the render grant's, and before
  // user authentication, so a grant reaches only GET /data, POST /compile
  // and POST /preview/sign.
  app.use(previewGrantMiddleware({
    verify: givenPreviewGrantVerifier ?? buildPreviewGrantVerifier({ jwks: policyJwks }),
  }));
  const issuePreviewGrant = givenPreviewGrantIssuer ?? buildPreviewGrantIssuer({ policyUrl, idToken });

  // The command worker (B5): its Policy client, its run, and this instance's
  // name in leases. Only with Policy.
  const commandWorker = policyCommands
    ? (() => {
        const worker = `${process.env.K_REVISION ?? "api"}:${randomUUID()}`;
        const commandMaterialize = buildCommandMaterialize({ langCompile, callerIdentity });
        const run = buildCommandWorker({
          policy: policyCommands,
          taskStorer,
          artifactStorer,
          worker,
          // C6's drive only, and never on the production service (faults.js).
          faults: parseCommandFaults(),
          language: {
            baseUrlFor: lang => getBaseUrlForLanguage(`L${String(lang).replace(/^L/i, "")}`),
            model: interpreter.model,
            interpret: interpreter.interpret,
            start: buildCommandStart({ langCompile, callerIdentity }),
            materialize: commandMaterialize,
            preflight: chainAdmission.preflight,
          },
        });
        commandRunner = { policy: policyCommands, run, worker };
        // B6 (decision 9): a command rebuilt from its records, as its artifact.
        const materialize = ({ commandId }) => materializeCommand({
          policy: policyCommands,
          language: { materialize: commandMaterialize },
          artifactStorer,
          commandId,
          form: ARTIFACT_RESULT_FORM,
          log: line => console.log(line),
        });
        return { policy: policyCommands, run, worker, materialize };
      })()
    : null;
  // D-4's wake delivery (commands/wake-tasks.js; design §7): all of WAKE_*,
  // or none, read once. NONBLOCKING_COMMANDS=on needs it, so a deferred
  // command is never left to an in-process hint after its answer.
  const wakeConfig = wakeDeliveryFor({ env: process.env, nonblocking: Boolean(commandWorker) && parseNonblocking(process.env) });
  const enqueueWake = commandWorker && wakeConfig
    ? (() => {
        const auth = new GoogleAuth({ scopes: ["https://www.googleapis.com/auth/cloud-platform"] });
        return buildWakeEnqueuer({ config: wakeConfig, accessToken: async () => (await auth.getAccessToken()) ?? "" });
      })()
    : null;
  if (commandWorker && wakeConfig) {
    // Cloud Tasks, with the invoker's ID token, before user authentication,
    // as the sweep below. Not under the request's budget: the turn has its own.
    const authorized = buildSweepAuthorizer({ verifyIdToken: buildGoogleIdTokenVerifier({ OAuth2Client }), audience: wakeConfig.audience, callers: [wakeConfig.invoker] });
    const handler = buildWakeHandler({ authorized, policy: commandWorker.policy, run: commandWorker.run, worker: commandWorker.worker });
    app.post(WAKE_ROUTE, async (req, res) => {
      try {
        await handler(req, res);
      } catch (e) {
        console.log(`ERROR command wake: ${redactText(e?.message)}`);
        if (!res.headersSent) res.status(503).json({ status: "error", error: { code: 503, message: "wake failed; the sweeper continues" }, data: null });
      }
    });
  }
  // Recovery of abandoned commands (B5 §7): Cloud Scheduler, with its own ID
  // token, before user authentication (its token isn't a user's). Mounted only
  // with SWEEP_AUDIENCE and SWEEP_CALLERS.
  const sweepConfig = parseSweepConfig(process.env);
  if (commandWorker && sweepConfig) {
    const authorized = buildSweepAuthorizer({ verifyIdToken: buildGoogleIdTokenVerifier({ OAuth2Client }), ...sweepConfig });
    const sweep = buildSweep({ policy: commandWorker.policy, run: commandWorker.run, worker: commandWorker.worker });
    app.post("/internal/commands/sweep", async (req, res) => {
      if (!(await authorized(req))) {
        res.status(401).json({ status: "error", error: { code: 401, message: "not the scheduler" }, data: null });
        return;
      }
      try {
        res.status(200).json({ status: "success", data: await sweep(), error: null });
      } catch (e) {
        console.log(`ERROR command sweep: ${redactText(e?.message)}`);
        res.status(503).json({ status: "error", error: { code: 503, message: "sweep failed; the next one continues" }, data: null });
      }
    });
  }

  // A token that verified is remembered for up to 60 s (common/verified-tokens).
  const validateToken = givenValidateToken ?? cacheVerifications(buildValidateToken({ authUrl }));

  // Authentication
  // I3: every route below (not the sweep, which verifies its own identity)
  // runs in the request's installation context; an invalid service identity
  // is refused here, public reads included.
  app.use(buildHttpHandler(installationIdentity.middleware));
  app.get("/installations", (_req, res) => res.status(200).json({ revision: installationIdentity.revision, lenient: installationIdentity.lenient }));
  app.use(routes.auth({ validateToken }));
  app.use(buildHttpHandler(installationIdentity.actCheck));

  // Routes
  app.use("/", routes.root());
  app.use("/compile", routes.compile({ taskStorer, compileStorer, dataApi, signingLimiter }));
  // Commands (B5, D1): only with Policy, and allocating only for languages
  // whose COMMANDS_LNNNN is on.
  if (commandWorker) {
    // D2a: a legacy key on /command is served by the legacy compile path.
    const getData = buildRouteGetData({ taskStorer, compileStorer, dataApi });
    const legacy = ({ auth, authToken, id, connectionId, idempotencyKey }) => getData({ auth, authToken, ids: [id], connectionId, idempotencyKey });
    app.use("/command", buildCommandRouter({ taskStorer, policy: commandWorker.policy, run: commandWorker.run, worker: commandWorker.worker, legacy, eligible, materialize: commandWorker.materialize, enqueueWake }));
  }
  app.use("/config", routes.configHandler);
  app.use("/data", routes.data({ taskStorer, compileStorer, dataApi, signingLimiter, stateStorer }));
  // Instance states (form-state plan Phase 3), behind INSTANCE_STATE=on.
  app.use("/state", routes.state({ taskStorer, stateStorer, dataApi }));
  app.use("/model", routes.model({ taskStorer, dataApi }));
  app.use("/preview", routes.preview({ compile, signingLimiter, interpreter, modelCache }));
  app.use("/lang-overrides", routes.langOverrides({ langOverrideStorer }));
  const langRouter = routes.buildLangRouter({ pingLang, getLangAsset });
  app.use("/lang", langRouter);
  app.use("/L*", langRouter);
  // Browsers go to a language's public URL (its domain); the api's own calls use its base URL.
  app.use("/form", routes.buildFormRouter({ pingLang, getBaseUrlForLanguage: getPublicBaseUrlForLanguage, issuePreviewGrant })({ taskStorer }));
  app.use("/task", routes.tasks({ taskStorer }));
  app.use("/tasks", routes.tasks({ taskStorer }));
  app.use("/publications", routes.publications({ taskStorer, artifactStorer, publications, allocateInvocation }));

  // Error handling
  app.use((err, req, res, next) => runInRequestContext(req, () => {
    console.error(redactError(err));
    res.set("Cache-Control", "no-store");
    res.sendStatus(500);
  }));

  return app;
};
