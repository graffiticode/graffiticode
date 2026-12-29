import { jest } from "@jest/globals";
import { buildCommandMaterialize, buildCommandStart, buildCompile, buildInterpreter } from "./comp.js";
import { buildGetBaseUrlForLanguage } from "./lang/base-url.js";
import { buildCompile as buildLangCompile } from "./lang/compile.js";
import { buildTaskStorer } from "./storage/tasks.js";
import { DATA1, TASK1 } from "./testing/fixture.js";
import { clearFirestore } from "./testing/firestore.js";
import { getCompilerHost, getCompilerPort, isNonEmptyString } from "./util.js";

describe("comp", () => {
  describe("compile", () => {
    let langCompile;
    let compile;
    beforeEach(() => {
      langCompile = jest.fn();
      compile = buildCompile({ langCompile });
    });

    it("should forward connectionId at the top level, not in options", async () => {
      langCompile.mockResolvedValue(DATA1);

      await compile({ ...TASK1, connectionId: "conn-1" });

      expect(langCompile).toHaveBeenCalledWith(
        `L${TASK1.lang}`,
        { code: TASK1.code, data: {}, auth: null, options: {}, connectionId: "conn-1" },
        { uid: null }
      );
    });

    it("should forward the invocation token and stage beside the connection", async () => {
      langCompile.mockResolvedValue(DATA1);

      await compile({ ...TASK1, connectionId: "conn-1", invocationToken: "i.n.v", stage: "s1" });

      expect(langCompile).toHaveBeenCalledWith(
        `L${TASK1.lang}`,
        { code: TASK1.code, data: {}, auth: null, options: {}, connectionId: "conn-1", invocationToken: "i.n.v", stage: "s1" },
        { uid: null }
      );
    });

    it("should call langCompile", async () => {
      langCompile.mockResolvedValue(DATA1);

      await expect(compile({ ...TASK1 })).resolves.toBe(DATA1);

      expect(langCompile).toHaveBeenCalledWith(`L${TASK1.lang}`, { code: TASK1.code, data: {}, auth: null, options: {} }, { uid: null });
    });
  });

  describe("interpreter (plan B3)", () => {
    it("asks for the model, then interprets it, each with the compile's token, options and identity", async () => {
      const langCompile = /** @type {any} */ (jest.fn()).mockResolvedValue({});
      const callerIdentity = /** @type {any} */ (jest.fn()).mockResolvedValue({ "X-Caller-Identity": "id" });
      const interpreter = buildInterpreter({ langCompile, callerIdentity });
      await interpreter.model({ lang: "0184", code: TASK1.code, auth: "tok", options: { o: 1 }, uid: "u1" });
      await interpreter.interpret({ lang: "0184", model: { digest: "d" }, input: { data: 1, errors: [] }, mode: "present", auth: "tok", options: { o: 1 }, uid: "u1", baseUrl: "https://pinned" });
      expect(langCompile.mock.calls).toEqual([
        ["L0184", { code: TASK1.code, data: {}, auth: "tok", options: { o: 1 }, form: "model" }, { uid: "u1", path: "/compile", retryReset: true, headers: { "X-Caller-Identity": "id" } }],
        ["L0184", { model: { digest: "d" }, input: { data: 1, errors: [] }, mode: "present", auth: "tok", options: { o: 1 } }, { uid: "u1", path: "/interpret", retryReset: true, baseUrl: "https://pinned", headers: { "X-Caller-Identity": "id" } }],
      ]);
    });
  });

  // Instance state (form-state plan Phase 3): a read sends its state only
  // when there is one, and a save's fold is exactly the kernel's `apply`
  // body (languages/l0000/crates/server/tests/app.rs comp_js_apply).
  describe("instance state", () => {
    it("sends a read's state only when there is one, and an apply as the kernel takes it", async () => {
      const langCompile = /** @type {any} */ (jest.fn()).mockResolvedValue({ data: 1, errors: [] });
      const interpreter = buildInterpreter({ langCompile });
      const model = { digest: "d" };
      await interpreter.interpret({ lang: "0179", model, input: {}, mode: "present" });
      await interpreter.interpret({ lang: "0179", model, input: {}, mode: "present", state: { v: 1, sheets: {} } });
      const changes = [{ type: "set-cell", sheet: "s1", cell: "A1", text: "10" }];
      await interpreter.apply({ lang: "0179", model, state: null, changes, derived: null, uid: "u1", baseUrl: "https://pinned" });
      expect(langCompile.mock.calls).toEqual([
        ["L0179", { model, input: {}, mode: "present", auth: null, options: {} }, { uid: null, path: "/interpret", retryReset: true }],
        ["L0179", { model, input: {}, mode: "present", state: { v: 1, sheets: {} }, auth: null, options: {} }, { uid: null, path: "/interpret", retryReset: true }],
        ["L0179", { model, state: null, changes, derived: null, operation: "apply", auth: null, options: {} }, { uid: "u1", path: "/interpret", retryReset: true, baseUrl: "https://pinned" }],
      ]);
      // Key for key, in the kernel test's order.
      expect(Object.keys(langCompile.mock.calls[2][1])).toEqual(["model", "state", "changes", "derived", "operation", "auth", "options"]);
    });
  });

  describe("a stored task's lang, however it is written", () => {
    beforeEach(async () => {
      await clearFirestore();
    });

    it.each(["0174", "L0174", "l0174"])("%s goes from the task store to L0174's compiler", async lang => {
      const fetch = /** @type {any} */ (jest.fn()).mockResolvedValue(
        /** @type {any} */ ({ status: 200, json: async () => ({ data: 1, errors: [] }) }));
      const getBaseUrlForLanguage = buildGetBaseUrlForLanguage(
        /** @type {any} */ ({ isNonEmptyString, env: {}, getConfig: () => ({}), getCompilerHost, getCompilerPort }));
      const compile = buildCompile({ langCompile: buildLangCompile(/** @type {any} */ ({ getBaseUrlForLanguage, fetch })) });
      const taskStorer = buildTaskStorer();

      const id = await taskStorer.create({ task: { ...TASK1, lang }, auth: null });
      const [task] = await taskStorer.get({ id, auth: null });
      await expect(compile({ lang: task.lang, code: task.code })).resolves.toMatchObject({ data: 1 });

      expect(fetch.mock.calls.map(([url]) => url)).toEqual(["https://l0174.graffiticode.org:443/compile"]);
    });

    it.each(["0174", "L0174", "l0174"])("%s names one language in every call", async lang => {
      const langCompile = /** @type {any} */ (jest.fn()).mockResolvedValue({});
      const call = /** @type {any} */ ({ lang, code: TASK1.code });
      await buildInterpreter({ langCompile }).model(call);
      await buildInterpreter({ langCompile }).interpret(call);
      await buildCommandStart({ langCompile })(call);
      await buildCommandMaterialize({ langCompile })(call);
      expect(langCompile.mock.calls.map(([name]) => name)).toEqual(["L0174", "L0174", "L0174", "L0174"]);
    });
  });
});
