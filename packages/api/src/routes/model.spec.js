// GET /model (console Model tab, plan PR B), with the real interpreter
// declarations, fake language calls and in-memory stores: no emulator, no
// language server.
import { jest } from "@jest/globals";
import express from "express";
import request from "supertest";
import { canonicalDigest } from "@graffiticode/common/canonical";
import { INTERPRETER_DECLARATIONS } from "@graffiticode/common/interpreter-manifest";
import { buildInterpreter } from "../comp.js";
import { buildDataApi } from "../data.js";
import { getInterpreterLanguages } from "../interpret.js";
import { buildCompile as buildLangCompile } from "../lang/compile.js";
import { buildModelCache } from "../model-cache.js";
import { buildMemoryStageResultStorer } from "../storage/stage-results.js";
import buildDataRoute from "./data.js";
import buildModelRoute from "./model.js";

// L0184 (charts) compiles to a value, L0185 (fetch & shape) to a plan. L0002
// is never turned on, so it is compile-only.
const ON = { INTERPRETER_L0184: "on", INTERPRETER_L0185: "on" };

const program = name => ({ 1: { tag: "STR", elts: [name] }, root: 1 });
const task = (lang, name = `p-${lang}`) => ({ lang, code: program(name) });

const encodeId = taskIds => Buffer.from(JSON.stringify({ taskIds }), "utf8").toString("base64url");
const memoryTasks = () => {
  const tasks = new Map();
  return {
    async create({ task }) {
      const key = canonicalDigest(task).slice(0, 16);
      tasks.set(key, { lang: task.lang, code: task.code });
      return encodeId([key]);
    },
    async get({ id }) {
      return id.split(/[ +]/g)
        .flatMap(part => JSON.parse(Buffer.from(part, "base64url").toString("utf8")).taskIds)
        .map(key => tasks.get(key));
    },
  };
};
const memoryCompiles = () => ({ async get() { return undefined; }, async create({ id }) { return id; } });

const KIND = { "0184": "value", "0185": "plan" };
const modelOf = (lang, code) => ({ lang, kind: KIND[lang], digest: canonicalDigest({ lang, code }), program: code });

/** @param {any} [opts] */
const setup = ({ modelReply, modelCache = null, interpreter: given = null } = {}) => {
  const compile = /** @type {any} */ (jest.fn(async ({ lang }) => ({ data: { by: lang }, errors: [] })));
  /** @type {any} */
  const interpreter = given ?? {
    model: jest.fn(async ({ lang, code }) => modelReply?.({ lang, code }) ?? { model: modelOf(lang, code), errors: [], revision: "r1" }),
    interpret: jest.fn(async ({ lang, input }) => ({ data: { by: lang, from: input }, errors: [], revision: "r1" })),
  };
  const taskStorer = memoryTasks();
  const compileStorer = memoryCompiles();
  const dataApi = buildDataApi(/** @type {any} */ ({
    compile,
    interpreter,
    modelCache,
    stageResults: buildMemoryStageResultStorer({}),
    getInterpreterLanguages: () => getInterpreterLanguages(ON, INTERPRETER_DECLARATIONS),
    getLanguageGenerations: () => ({}),
    onStage: () => {},
  }));
  const app = express();
  app.use((/** @type {any} */ req, _res, next) => {
    req.auth = { context: { uid: "u1" }, token: "token" };
    next();
  });
  app.use("/data", buildDataRoute({ taskStorer, compileStorer, dataApi }));
  app.use("/model", buildModelRoute({ taskStorer, dataApi }));
  const chain = async tasks => (await Promise.all(tasks.map(t => taskStorer.create({ task: t })))).join("+");
  return { app, chain, compile, interpreter };
};

describe("GET /model", () => {
  /** @type {any} */
  let fetchSpy;
  beforeEach(() => {
    fetchSpy = jest.spyOn(globalThis, "fetch");
  });
  afterEach(() => {
    fetchSpy.mockRestore();
  });

  it("answers a value model (L0184) with its identity, never its data", async () => {
    const t = setup();
    const id = await t.chain([task("0184")]);
    const res = await request(t.app).get("/model").set("Authorization", "token").query({ id }).expect(200);
    expect(res.headers["cache-control"]).toBe("no-store");
    const code = program("p-0184");
    expect(res.body).toEqual({
      status: "success",
      data: {
        available: true,
        lang: "L0184",
        taskId: id,
        stage: 0,
        stageCount: 1,
        kind: "value",
        revision: "r1",
        digest: canonicalDigest({ lang: "0184", code }),
        model: modelOf("0184", code),
        errors: [],
      },
    });
    expect(t.interpreter.model).toHaveBeenCalledTimes(1);
    expect(t.interpreter.model.mock.calls[0][0]).toMatchObject({ lang: "0184", auth: "token", uid: "u1" });
    expect(t.interpreter.interpret).not.toHaveBeenCalled();
  });

  it("answers a plan model (L0185) without running it: no interpret, no fetch", async () => {
    const t = setup();
    const id = await t.chain([task("0185")]);
    const res = await request(t.app).get("/model").query({ id }).expect(200);
    expect(res.body.data).toMatchObject({ available: true, lang: "L0185", kind: "plan", revision: "r1", errors: [] });
    expect(res.body.data.model.kind).toBe("plan");
    expect(t.interpreter.interpret).not.toHaveBeenCalled();
    expect(t.compile).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("says a compile-only stage has no model to inspect, and compiles nothing", async () => {
    const t = setup();
    const id = await t.chain([task("0002")]);
    const res = await request(t.app).get("/model").query({ id }).expect(200);
    expect(res.body.data).toEqual({
      available: false,
      reason: "model-inspection-unsupported",
      lang: "L0002",
      taskId: id,
      stage: 0,
      stageCount: 1,
      kind: null,
      revision: null,
      digest: null,
      model: null,
      errors: [],
    });
    expect(t.interpreter.model).not.toHaveBeenCalled();
    expect(t.compile).not.toHaveBeenCalled();
  });

  it("inspects one stage of a chain, independent of the others", async () => {
    const t = setup();
    const id = await t.chain([task("0184"), task("0185")]);
    const head = await request(t.app).get("/model").query({ id }).expect(200);
    expect(head.body.data).toMatchObject({ lang: "L0184", stage: 0, stageCount: 2, kind: "value" });
    const upstream = await request(t.app).get("/model").query({ id, stage: "1" }).expect(200);
    expect(upstream.body.data).toMatchObject({ lang: "L0185", stage: 1, stageCount: 2, kind: "plan" });
    // Each stage's model alone: no stage was run to feed another.
    expect(t.interpreter.model.mock.calls.map(([c]) => c.lang)).toEqual(["0184", "0185"]);
    expect(t.interpreter.interpret).not.toHaveBeenCalled();
    expect(t.compile).not.toHaveBeenCalled();
  });

  it("answers 200 with the diagnostics, and no model, when one blocks", async () => {
    const diagnostics = [
      { message: "unknown word", from: 3, to: 7, severity: "error" },
      { message: "deprecated", from: 0, to: 2, severity: "warning" },
    ];
    const t = setup({ modelReply: () => ({ errors: diagnostics, revision: "r2" }) });
    const id = await t.chain([task("0184")]);
    const res = await request(t.app).get("/model").query({ id }).expect(200);
    expect(res.body.data).toMatchObject({ available: true, kind: null, revision: "r2", digest: null, model: null, errors: diagnostics });
  });

  it("carries warnings beside a model", async () => {
    const warnings = [{ message: "deprecated", from: 0, to: 2, severity: "warning" }];
    const t = setup({ modelReply: ({ lang, code }) => ({ model: modelOf(lang, code), errors: warnings, revision: "r1" }) });
    const id = await t.chain([task("0184")]);
    const res = await request(t.app).get("/model").query({ id }).expect(200);
    expect(res.body.data).toMatchObject({ kind: "value", errors: warnings });
    expect(res.body.data.model).not.toBeNull();
  });

  it("fails the request, not the inspection, when it can't be made", async () => {
    const t = setup();
    const id = await t.chain([task("0184")]);
    await request(t.app).get("/model").expect(400);
    await request(t.app).get("/model").query({ id: `${id},${id}` }).expect(400);
    await request(t.app).get("/model").query({ id, stage: "1" }).expect(400);
    await request(t.app).get("/model").query({ id, stage: "-1" }).expect(400);
    await request(t.app).get("/model").query({ id, stage: "x" }).expect(400);
    expect(t.interpreter.model).not.toHaveBeenCalled();
  });

  it("is unavailable (503) when the compiler doesn't answer, or answers no model", async () => {
    for (const reply of [{ responseLost: true }, { notSent: true }, { errors: [], revision: "r1" }]) {
      const t = setup({ modelReply: () => reply });
      const id = await t.chain([task("0184")]);
      const res = await request(t.app).get("/model").query({ id }).expect(503);
      expect(res.headers["cache-control"]).toBe("no-store");
    }
  });

  it("shares the model cache with /data", async () => {
    const t = setup({ modelCache: buildModelCache() });
    const id = await t.chain([task("0184")]);
    await request(t.app).get("/model").query({ id }).expect(200);
    await request(t.app).get("/data").query({ id }).expect(200);
    await request(t.app).get("/model").query({ id }).expect(200);
    expect(t.interpreter.model).toHaveBeenCalledTimes(1);
    expect(t.interpreter.interpret).toHaveBeenCalledTimes(1);
  });

  it("never caches a model with a blocking diagnostic", async () => {
    const t = setup({ modelCache: buildModelCache(), modelReply: () => ({ errors: [{ message: "bad", from: 0, to: 1 }], revision: "r1" }) });
    const id = await t.chain([task("0184")]);
    await request(t.app).get("/model").query({ id }).expect(200);
    await request(t.app).get("/model").query({ id }).expect(200);
    expect(t.interpreter.model).toHaveBeenCalledTimes(2);
  });

  // A refusal (a 4xx the language service answered) is about the call, never
  // the program: it fails the request with its status, reason and category,
  // and is never reported as the source's diagnostics. Through the real
  // language client, so the refusal is the one a language service gives.
  describe("a language service that refuses the model call", () => {
    const refusing = (status, error) => {
      const fetch = /** @type {any} */ (jest.fn(async () => new Response(JSON.stringify({ error }), { status, headers: { "Content-Type": "application/json" } })));
      const langCompile = buildLangCompile({ getBaseUrlForLanguage: async () => "http://lang.test", fetch, log: () => {} });
      return { fetch, interpreter: buildInterpreter({ langCompile }) };
    };

    it.each([
      ["401, with a reason", 401, { reason: "bad-token", message: "token rejected" }, { reason: "bad-token", category: "authentication" }],
      ["403, with none", 403, { message: "not allowed" }, { category: "permission" }],
    ])("%s: the request fails with its status, never a 200 with diagnostics", async (_name, status, error, expected) => {
      const { fetch, interpreter } = refusing(status, error);
      const t = setup({ interpreter, modelCache: buildModelCache() });
      const id = await t.chain([task("0184")]);
      const res = await request(t.app).get("/model").query({ id }).expect(status);
      expect(res.headers["cache-control"]).toBe("no-store");
      expect(res.body.status).toBe("error");
      expect(res.body.error).toMatchObject({ code: status, ...expected });
      expect(res.body.error.message).toContain(`Language server refused the call (${status}`);
      expect(res.body).not.toHaveProperty("data");
      // Never cached: the next request asks the language again.
      await request(t.app).get("/model").query({ id }).expect(status);
      expect(fetch).toHaveBeenCalledTimes(2);
      expect(t.compile).not.toHaveBeenCalled();
    });
  });
});
