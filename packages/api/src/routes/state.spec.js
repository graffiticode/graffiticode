// Instance states (form-state plan Phase 3): POST /state, GET
// /state/eligibility and GET /data?handle=, with the real interpreter
// declarations (L0179 declares set-cell), a fake L0179 interpreter and
// in-memory stores.
import { jest } from "@jest/globals";
import express from "express";
import request from "supertest";
import { canonicalDigest } from "@graffiticode/common/canonical";
import { INTERPRETER_DECLARATIONS } from "@graffiticode/common/interpreter-manifest";
import { NotFoundError } from "../errors/http.js";
import { buildDataApi } from "../data.js";
import { getInterpreterLanguages } from "../interpret.js";
import { previewGrantMiddleware } from "../preview-grant.js";
import { buildMemoryStateStorer } from "../storage/states.js";
import { buildMemoryStageResultStorer } from "../storage/stage-results.js";
import { encodeHandle, parseHandle } from "../state-handle.js";
import buildDataRoute from "./data.js";
import buildStateRoute from "./state.js";

const SECRET = "SECRET-CELL-TEXT";
const program = name => ({ 1: { tag: "STR", elts: [name] }, root: 1 });
const sheet = (name = "sheet") => ({ lang: "0179", code: program(name) });

const encodeId = taskIds => Buffer.from(JSON.stringify({ taskIds }), "utf8").toString("base64url");
// Tasks with owners: a task is read by its owner, or by anyone when public.
const memoryTasks = () => {
  const tasks = new Map();
  return {
    async create({ task, uid = null }) {
      const key = canonicalDigest({ task, uid }).slice(0, 16);
      tasks.set(key, { task: { lang: task.lang, code: task.code }, uid });
      return encodeId([key]);
    },
    async get({ id, auth }) {
      return id.split(/[ +]/g)
        .flatMap(part => JSON.parse(Buffer.from(part, "base64url").toString("utf8")).taskIds)
        .map(key => {
          const entry = tasks.get(key);
          if (!entry || (entry.uid !== null && entry.uid !== auth?.uid)) throw new NotFoundError("Task not found");
          return entry.task;
        });
    },
  };
};
const memoryCompiles = () => ({ async get() { return undefined; }, async create({ id }) { return id; } });

// L0179's fold, roughly: each set-cell overrides one cell's text; a cell named
// PROT is refused as protected.
const fold = ({ state, changes, derived }) => {
  const refused = changes.findIndex(c => c.cell === "PROT");
  if (refused >= 0) return { data: null, errors: [{ message: `Error: change ${refused + 1}: PROT is protected`, code: "change-refused", from: -1, to: -1 }], revision: "r1" };
  const sheets = JSON.parse(JSON.stringify(state?.sheets ?? {}));
  for (const c of changes) ((sheets[c.sheet] ??= { cells: {} }).cells[c.cell] = { text: c.text });
  return { data: { v: 1, sheets, derived }, errors: [], revision: "r1" };
};

/** @param {any} [opts] */
const setup = ({ env = { INTERPRETER_L0179: "on", INSTANCE_STATE: "on" }, grant = null, apply = null } = {}) => {
  const flags = { ...env };
  /** @type {any} */
  const interpreter = {
    model: jest.fn(async ({ lang, code }) => ({ model: { lang, kind: "plan", digest: canonicalDigest({ lang, code }), program: code }, errors: [], revision: "r1" })),
    interpret: jest.fn(async ({ lang, state = null }) => ({ data: { by: lang, state }, errors: [], revision: "r1" })),
    apply: jest.fn(async (/** @type {any} */ args) => (apply ? apply(args) : fold(args))),
  };
  const compile = jest.fn(async ({ lang }) => ({ data: { by: lang, compiled: true }, errors: [] }));
  const taskStorer = memoryTasks();
  const stateStorer = buildMemoryStateStorer();
  const stageResults = buildMemoryStageResultStorer({});
  const dataApi = buildDataApi(/** @type {any} */ ({
    compile,
    interpreter,
    stageResults,
    getInterpreterLanguages: () => getInterpreterLanguages(flags, INTERPRETER_DECLARATIONS),
    getLanguageGenerations: () => ({}),
    onStage: () => {},
    instanceState: () => flags.INSTANCE_STATE === "on",
  }));
  const logs = [];
  const app = express();
  app.use(express.json({ limit: "50mb" }));
  if (grant) app.use(previewGrantMiddleware({ verify: async () => grant(), log: () => {} }));
  // The signed-in user named by the X-Test-User header; none is anonymous.
  app.use((/** @type {any} */ req, _res, next) => {
    const uid = req.get("X-Test-User");
    req.auth = uid ? { context: { uid }, token: `token-${uid}` } : { context: null, token: null };
    next();
  });
  app.use("/data", buildDataRoute({ taskStorer, compileStorer: memoryCompiles(), dataApi, stateStorer }));
  app.use("/state", buildStateRoute({ taskStorer, stateStorer, dataApi, log: record => logs.push(JSON.stringify(record)) }));
  return { app, flags, interpreter, compile, taskStorer, stateStorer, stageResults, logs };
};

const change = (cell = "A1", text = "10") => ({ type: "set-cell", sheet: "s1", cell, text });
/** @param {string} id @param {{ base?: any, changes?: any[], derived?: any, editSeq?: number }} [fields] */
const snapshotFor = (id, { base = null, changes = [change()], derived = null, editSeq = 1 } = {}) => ({ v: 1, id, base, changes, derived, editSeq });
const save = (app, uid, body) => {
  const req = request(app).post("/state");
  return (uid ? req.set("X-Test-User", uid) : req).send(body);
};
const read = (app, uid, query) => {
  const req = request(app).get("/data").query(query);
  return uid ? req.set("X-Test-User", uid) : req;
};

describe("POST /state", () => {
  it("folds a snapshot onto the template, stores it, and names it", async () => {
    const { app, taskStorer, stateStorer, interpreter } = setup();
    const id = await taskStorer.create({ task: sheet(), uid: "u1" });
    const res = await save(app, "u1", { id, snapshot: snapshotFor(id, { derived: { sheets: { s1: { A1: { formattedValue: "10" } } } } }), requestId: "r-1" }).expect(200);
    expect(res.headers["cache-control"]).toBe("no-store");
    const handle = res.body.data.handle;
    const parsed = parseHandle(handle);
    expect(parsed.id).toBe(id);
    await expect(stateStorer.get({ id: parsed.state, uid: "u1" })).resolves.toStrictEqual({
      programId: id, lang: "0179", state: { v: 1, sheets: { s1: { cells: { A1: { text: "10" } } } }, derived: { sheets: { s1: { A1: { formattedValue: "10" } } } } },
    });
    // The template's state is null; nothing else rides along.
    expect(interpreter.apply).toHaveBeenCalledTimes(1);
    expect(interpreter.apply.mock.calls[0][0]).toMatchObject({ lang: "0179", state: null, changes: [change()], derived: { sheets: { s1: { A1: { formattedValue: "10" } } } }, uid: "u1" });
    expect(interpreter.apply.mock.calls[0][0].auth).toBeUndefined();
  });

  it("folds a save onto its base's state", async () => {
    const { app, taskStorer, interpreter } = setup();
    const id = await taskStorer.create({ task: sheet(), uid: "u1" });
    const first = (await save(app, "u1", { id, snapshot: snapshotFor(id), requestId: "r-1" }).expect(200)).body.data.handle;
    const second = (await save(app, "u1", { id, snapshot: snapshotFor(id, { base: first, changes: [change("B1", "2")] }), requestId: "r-2" }).expect(200)).body.data.handle;
    expect(second).not.toBe(first);
    expect(interpreter.apply.mock.calls[1][0].state).toEqual({ v: 1, sheets: { s1: { cells: { A1: { text: "10" } } } }, derived: null });
  });

  it("authorizes the caller on the chain with no base, and stores nothing when it can't read it", async () => {
    const { app, taskStorer, stateStorer, interpreter } = setup();
    const id = await taskStorer.create({ task: sheet(), uid: "u1" });
    await save(app, "u2", { id, snapshot: snapshotFor(id), requestId: "r-1" }).expect(404);
    expect(interpreter.apply).not.toHaveBeenCalled();
    expect(stateStorer.entries.size).toBe(0);
  });

  it("is for signed-in users only", async () => {
    const { app, taskStorer } = setup();
    const id = await taskStorer.create({ task: sheet() });
    await save(app, null, { id, snapshot: snapshotFor(id), requestId: "r-1" }).expect(401);
  });

  it("refuses a compound chain", async () => {
    const { app, taskStorer } = setup();
    const head = await taskStorer.create({ task: sheet(), uid: "u1" });
    const data = await taskStorer.create({ task: { lang: "0000", code: program("data") }, uid: "u1" });
    const id = `${head}+${data}`;
    const res = await save(app, "u1", { id, snapshot: snapshotFor(id), requestId: "r-1" }).expect(400);
    expect(res.body.error).toMatchObject({ reason: "compound-state-unsupported", category: "malformed" });
  });

  it("refuses a snapshot taken of another program", async () => {
    const { app, taskStorer, interpreter } = setup();
    const id = await taskStorer.create({ task: sheet("a"), uid: "u1" });
    const other = await taskStorer.create({ task: sheet("b"), uid: "u1" });
    const res = await save(app, "u1", { id, snapshot: snapshotFor(other), requestId: "r-1" }).expect(400);
    expect(res.body.error.reason).toBe("state-program-mismatch");
    expect(interpreter.apply).not.toHaveBeenCalled();
  });

  it("refuses a base saved for another program", async () => {
    const { app, taskStorer } = setup();
    const a = await taskStorer.create({ task: sheet("a"), uid: "u1" });
    const b = await taskStorer.create({ task: sheet("b"), uid: "u1" });
    const handleA = (await save(app, "u1", { id: a, snapshot: snapshotFor(a), requestId: "r-1" }).expect(200)).body.data.handle;
    const res = await save(app, "u1", { id: b, snapshot: snapshotFor(b, { base: handleA }), requestId: "r-2" }).expect(400);
    expect(res.body.error.reason).toBe("state-program-mismatch");
  });

  it("refuses a base whose state the caller isn't on", async () => {
    const { app, taskStorer } = setup();
    const id = await taskStorer.create({ task: sheet() });
    const handle = (await save(app, "u1", { id, snapshot: snapshotFor(id), requestId: "r-1" }).expect(200)).body.data.handle;
    const res = await save(app, "u2", { id, snapshot: snapshotFor(id, { base: handle }), requestId: "r-2" }).expect(403);
    expect(res.body.error.reason).toBe("state-not-found");
  });

  it.each([
    ["a body field it doesn't take", (id) => ({ id, snapshot: snapshotFor(id), requestId: "r-1", extra: 1 })],
    ["no request id", (id) => ({ id, snapshot: snapshotFor(id) })],
    ["a request id that isn't one", (id) => ({ id, snapshot: snapshotFor(id), requestId: "a b" })],
    ["no changes", (id) => ({ id, snapshot: snapshotFor(id, { changes: [] }), requestId: "r-1" })],
    ["another snapshot version", (id) => ({ id, snapshot: { ...snapshotFor(id), v: 2 }, requestId: "r-1" })],
    ["no editSeq", (id) => ({ id, snapshot: { ...snapshotFor(id), editSeq: undefined }, requestId: "r-1" })],
    ["derived that isn't an object", (id) => ({ id, snapshot: snapshotFor(id, { derived: [] }), requestId: "r-1" })],
  ])("refuses %s as malformed", async (_label, body) => {
    const { app, taskStorer, interpreter } = setup();
    const id = await taskStorer.create({ task: sheet(), uid: "u1" });
    const res = await save(app, "u1", body(id)).expect(400);
    expect(res.body.error.category).toBe("malformed");
    expect(interpreter.apply).not.toHaveBeenCalled();
  });

  it.each([
    ["over 256 KiB", id => snapshotFor(id, { changes: [change("A1", "x".repeat(8000))], derived: { sheets: { s1: Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`B${i + 1}`, { formattedValue: "y".repeat(8000) }])) } } })],
    ["over 5,000 changes", id => snapshotFor(id, { changes: Array.from({ length: 5001 }, (_, i) => change(`A${i + 1}`, "1")) })],
    ["a text over 8 KiB", id => snapshotFor(id, { changes: [change("A1", "x".repeat(8193))] })],
    ["a computed value over 8 KiB", id => snapshotFor(id, { derived: { sheets: { s1: { A1: { formattedValue: "x".repeat(8193) } } } } })],
  ])("refuses a snapshot %s", async (_label, snapshot) => {
    const { app, taskStorer, interpreter } = setup();
    const id = await taskStorer.create({ task: sheet(), uid: "u1" });
    const res = await save(app, "u1", { id, snapshot: snapshot(id), requestId: "r-1" }).expect(400);
    expect(res.body.error).toMatchObject({ reason: "snapshot-too-large", category: "malformed" });
    expect(interpreter.apply).not.toHaveBeenCalled();
  });

  it("refuses a change its language doesn't declare", async () => {
    const { app, taskStorer, interpreter } = setup();
    const id = await taskStorer.create({ task: sheet(), uid: "u1" });
    const res = await save(app, "u1", { id, snapshot: snapshotFor(id, { changes: [{ type: "drop-table" }] }), requestId: "r-1" }).expect(400);
    expect(res.body.error.reason).toBe("changes-not-understood");
    expect(interpreter.apply).not.toHaveBeenCalled();
  });

  it("keeps the interpreter's refusal as a definitive 4xx, and stores nothing", async () => {
    const { app, taskStorer, stateStorer } = setup();
    const id = await taskStorer.create({ task: sheet(), uid: "u1" });
    const res = await save(app, "u1", { id, snapshot: snapshotFor(id, { changes: [change("PROT")] }), requestId: "r-1" }).expect(400);
    // The API's words, with the change's position: never the interpreter's message.
    expect(res.body.error).toMatchObject({ reason: "change-refused", category: "malformed", message: "Error: the program refused change 1 in the snapshot" });
    expect(stateStorer.entries.size).toBe(0);
  });

  it("answers an interpreter that didn't answer as unavailable", async () => {
    const { app, taskStorer, stateStorer } = setup({ apply: () => ({ responseLost: true }) });
    const id = await taskStorer.create({ task: sheet(), uid: "u1" });
    await save(app, "u1", { id, snapshot: snapshotFor(id), requestId: "r-1" }).expect(503);
    expect(stateStorer.entries.size).toBe(0);
  });

  it("refuses the save that would take the state over its budget, and stores nothing for it", async () => {
    const { app, taskStorer, stateStorer } = setup();
    const id = await taskStorer.create({ task: sheet(), uid: "u1" });
    // 4,000 cells a save, each snapshot within its own bounds: the sixth would make 24,000.
    let base = null;
    for (let n = 0; n < 5; n++) {
      const changes = Array.from({ length: 4000 }, (_, i) => change(`${String.fromCharCode(65 + n)}${i + 1}`, "1"));
      base = (await save(app, "u1", { id, snapshot: snapshotFor(id, { base, changes }), requestId: `r-${n}` }).expect(200)).body.data.handle;
    }
    const stored = stateStorer.entries.size;
    const changes = Array.from({ length: 4000 }, (_, i) => change(`F${i + 1}`, "1"));
    const res = await save(app, "u1", { id, snapshot: snapshotFor(id, { base, changes }), requestId: "r-5" }).expect(400);
    expect(res.body.error).toMatchObject({ reason: "state-too-large", category: "malformed" });
    expect(stateStorer.entries.size).toBe(stored);
  });

  it("refuses a state over 512 KiB", async () => {
    const { app, taskStorer, stateStorer } = setup({ apply: () => ({ data: { v: 1, sheets: { s1: { cells: { A1: { text: "x".repeat(600 * 1024) } } } } }, errors: [], revision: "r1" }) });
    const id = await taskStorer.create({ task: sheet(), uid: "u1" });
    const res = await save(app, "u1", { id, snapshot: snapshotFor(id), requestId: "r-1" }).expect(400);
    expect(res.body.error.reason).toBe("state-too-large");
    expect(stateStorer.entries.size).toBe(0);
  });

  it("is refused definitively with INSTANCE_STATE off, or the head's interpreter off", async () => {
    for (const env of [{ INTERPRETER_L0179: "on" }, { INSTANCE_STATE: "on" }]) {
      const { app, taskStorer, interpreter } = setup({ env });
      const id = await taskStorer.create({ task: sheet(), uid: "u1" });
      // A 4xx: refused before anything is stored, so the host releases the request.
      const res = await save(app, "u1", { id, snapshot: snapshotFor(id), requestId: "r-1" }).expect(409);
      expect(res.body.error).toMatchObject({ reason: "state-not-saveable", category: "conflict" });
      expect(interpreter.apply).not.toHaveBeenCalled();
    }
  });

  it("refuses a language that declares no changes", async () => {
    const { app, taskStorer } = setup({ env: { INTERPRETER_L0184: "on", INSTANCE_STATE: "on" } });
    const id = await taskStorer.create({ task: { lang: "0184", code: program("chart") }, uid: "u1" });
    const res = await save(app, "u1", { id, snapshot: snapshotFor(id), requestId: "r-1" }).expect(400);
    expect(res.body.error.reason).toBe("changes-not-understood");
  });

  it("is never allowed under a preview grant", async () => {
    const pinned = { tsk: "" };
    const { app, taskStorer, interpreter } = setup({ grant: () => ({ sub: "u1", tsk: pinned.tsk, lang: "0179", jti: "j1" }) });
    const id = pinned.tsk = await taskStorer.create({ task: sheet(), uid: "u1" });
    const res = await request(app).post("/state").set("Graffiticode-Preview-Grant", "grant").send({ id, snapshot: snapshotFor(id), requestId: "r-1" }).expect(403);
    expect(res.body.error.message).toBe("preview-grant-not-allowed");
    await request(app).get("/state/eligibility").query({ id }).set("Graffiticode-Preview-Grant", "grant").expect(403);
    expect(interpreter.apply).not.toHaveBeenCalled();
  });

  it("never echoes what the snapshot supplied in a refusal, whatever the interpreter quoted", async () => {
    const replies = [
      // L0179 quotes a sheet id, an address or a field name the snapshot gave.
      { data: null, errors: [{ code: "change-refused", message: `Error: change 3: sheet "${SECRET}" is not in the program`, from: -1, to: -1 }], revision: "r1" },
      { data: null, errors: [{ code: "derived-refused", message: `Error: derived has an unexpected field "${SECRET}"`, from: -1, to: -1 }], revision: "r1" },
      { data: null, errors: [{ code: "state-program-mismatch", message: `Error: the state's sheet "${SECRET}" isn't the program's`, from: -1, to: -1 }], revision: "r1" },
      { data: null, errors: [{ code: `reason-${SECRET}`, message: `Error: ${SECRET}`, from: -1, to: -1 }], revision: "r1" },
      // A language's 4xx refusal (lang/compile.js refusalEnvelope).
      { errors: [{ message: `Language server refused the call (400, bad-request): ${SECRET}`, code: "bad-request", category: "malformed", status: 400, from: -1, to: -1 }], refused: true },
    ];
    let next = 0;
    const { app, taskStorer, logs } = setup({ apply: () => replies[next++] });
    const id = await taskStorer.create({ task: sheet(), uid: "u1" });
    const bodies = [];
    for (let n = 0; n < replies.length; n++) {
      const res = await save(app, "u1", { id, snapshot: snapshotFor(id, { changes: [{ type: "set-cell", sheet: SECRET, cell: "A1", text: "1" }] }), requestId: `r-${n}` });
      expect(res.status).toBeGreaterThanOrEqual(400);
      bodies.push(res.body);
    }
    expect(bodies.map(b => b.error.reason)).toEqual(["change-refused", "derived-refused", "state-program-mismatch", undefined, "bad-request"]);
    expect(bodies[0].error.message).toBe("Error: the program refused change 3 in the snapshot");
    // A change type the language doesn't declare is named by its position.
    const undeclared = await save(app, "u1", { id, snapshot: snapshotFor(id, { changes: [{ type: SECRET.toLowerCase() }] }), requestId: "r-x" }).expect(400);
    expect(undeclared.body.error).toMatchObject({ reason: "changes-not-understood", message: "Error: change 1 is of a type L0179 doesn't declare" });
    expect(JSON.stringify([...bodies, undeclared.body, ...logs]).toLowerCase()).not.toContain(SECRET.toLowerCase());
  });

  it("logs only the request id, sizes and counts: never a snapshot's contents", async () => {
    const { app, taskStorer, logs } = setup();
    const spy = jest.spyOn(console, "log").mockImplementation(() => {});
    try {
      const id = await taskStorer.create({ task: sheet(), uid: "u1" });
      const derived = { sheets: { s1: { A1: { formattedValue: SECRET } } } };
      const ok = await save(app, "u1", { id, snapshot: snapshotFor(id, { changes: [change("A1", SECRET)], derived }), requestId: "r-1" }).expect(200);
      const refused = await save(app, "u1", { id, snapshot: snapshotFor(id, { changes: [change("PROT", SECRET)], derived }), requestId: "r-2" }).expect(400);
      const malformed = await save(app, "u1", { id, snapshot: { ...snapshotFor(id, { changes: [change("A1", SECRET)] }), v: 9 }, requestId: "r-3" }).expect(400);
      const tooLarge = await save(app, "u1", { id, snapshot: snapshotFor(id, { changes: [change("A1", SECRET.repeat(1000))] }), requestId: "r-4" }).expect(400);
      expect(logs).toHaveLength(4);
      expect(JSON.parse(logs[0])).toMatchObject({ requestId: "r-1", changes: 1, outcome: "saved" });
      expect(JSON.parse(logs[0]).bytes).toBeGreaterThan(0);
      expect(JSON.parse(logs[1])).toMatchObject({ requestId: "r-2", outcome: "refused", reason: "change-refused" });
      expect(JSON.parse(logs[3])).toMatchObject({ requestId: "r-4", outcome: "refused", reason: "snapshot-too-large" });
      const everything = [...logs, ...spy.mock.calls.map(args => args.map(String).join(" ")),
        ...[ok, refused, malformed, tooLarge].map(r => JSON.stringify(r.body))].join("\n");
      expect(everything).not.toContain(SECRET);
    } finally {
      spy.mockRestore();
    }
  });
});

describe("GET /state/eligibility", () => {
  it("answers whether a save could be made now, and writes nothing", async () => {
    const { app, taskStorer, flags, stateStorer } = setup();
    const id = await taskStorer.create({ task: sheet(), uid: "u1" });
    const head = await taskStorer.create({ task: sheet("h"), uid: "u1" });
    const data = await taskStorer.create({ task: { lang: "0000", code: program("data") }, uid: "u1" });
    const ask = async (uid, chain) => (await request(app).get("/state/eligibility").query({ id: chain }).set("X-Test-User", uid).expect(200)).body.data;
    await expect(ask("u1", id)).resolves.toEqual({ eligible: true });
    await expect(ask("u1", `${head}+${data}`)).resolves.toEqual({ eligible: false, reason: "compound-state-unsupported" });
    await expect(ask("u2", id)).resolves.toEqual({ eligible: false, reason: "not-found" });
    // The reasons POST /state would refuse with.
    flags.INTERPRETER_L0179 = "off";
    await expect(ask("u1", id)).resolves.toEqual({ eligible: false, reason: "state-not-saveable" });
    flags.INTERPRETER_L0179 = "on";
    flags.INSTANCE_STATE = "off";
    await expect(ask("u1", id)).resolves.toEqual({ eligible: false, reason: "state-not-saveable" });
    expect(stateStorer.entries.size).toBe(0);
    const res = await request(app).get("/state/eligibility").query({ id }).set("X-Test-User", "u1").expect(200);
    expect(res.headers["cache-control"]).toBe("no-store");
    await request(app).get("/state/eligibility").query({ id }).expect(401);
  });
});

describe("GET /data?handle=", () => {
  const saved = async (ctx, uid = "u1", task = sheet()) => {
    const id = await ctx.taskStorer.create({ task });
    const handle = (await save(ctx.app, uid, { id, snapshot: snapshotFor(id, { changes: [change("A1", "10")] }), requestId: "r-1" }).expect(200)).body.data.handle;
    return { id, handle };
  };
  const STATE = { v: 1, sheets: { s1: { cells: { A1: { text: "10" } } } }, derived: null };

  it("gives the head's interpreter the state, answered no-store, and keeps no copy of the result", async () => {
    const ctx = setup();
    const { id, handle } = await saved(ctx);
    const get = jest.spyOn(ctx.stageResults, "get");
    const put = jest.spyOn(ctx.stageResults, "put");
    const res = await read(ctx.app, "u1", { id, handle }).expect(200);
    await read(ctx.app, "u1", { id, handle }).expect(200);
    // The stage cache is neither read nor written for a state-bearing stage.
    expect(get).not.toHaveBeenCalled();
    expect(put).not.toHaveBeenCalled();
    expect(ctx.stageResults.entries.size).toBe(0);
    // The model is still compiled (and cacheable) as for any read.
    expect(ctx.interpreter.model).toHaveBeenCalled();
    expect(res.body.data.data).toEqual({ by: "0179", state: STATE });
    expect(res.headers["cache-control"]).toBe("no-store");
    expect(ctx.interpreter.interpret.mock.calls.at(-1)[0]).toMatchObject({ state: STATE, mode: "present" });
    // Without a handle the program reads as itself.
    const plain = await read(ctx.app, "u1", { id }).expect(200);
    expect(plain.body.data.data).toEqual({ by: "0179", state: null });
    // A read without a state uses the stage cache as before.
    expect(put).toHaveBeenCalledTimes(1);
    expect(ctx.interpreter.interpret.mock.calls.at(-1)[0]).not.toHaveProperty("state");
  });

  it("refuses a handle saved for another program, and a forged one", async () => {
    const ctx = setup();
    const { handle } = await saved(ctx);
    const other = await ctx.taskStorer.create({ task: sheet("other") });
    const res = await read(ctx.app, "u1", { id: other, handle }).expect(400);
    expect(res.body.error.reason).toBe("state-program-mismatch");
    // A handle naming this program and another program's state.
    const forged = encodeHandle({ id: other, state: parseHandle(handle).state });
    expect((await read(ctx.app, "u1", { id: other, handle: forged }).expect(400)).body.error.reason).toBe("state-program-mismatch");
    // Not a handle at all.
    expect((await read(ctx.app, "u1", { id: other, handle: "h1.!!" }).expect(403)).body.error.reason).toBe("state-not-found");
    expect(ctx.interpreter.interpret).not.toHaveBeenCalled();
  });

  it("refuses a reader not on the state, even with its result in the stage cache", async () => {
    const ctx = setup();
    const { id, handle } = await saved(ctx);
    await read(ctx.app, "u1", { id, handle }).expect(200);
    const calls = ctx.interpreter.interpret.mock.calls.length;
    const res = await read(ctx.app, "u2", { id, handle }).expect(403);
    expect(res.body.error.reason).toBe("state-not-found");
    await read(ctx.app, null, { id, handle }).expect(403);
    expect(ctx.interpreter.interpret.mock.calls.length).toBe(calls);
  });

  it("refuses a reader who can't read the program", async () => {
    const ctx = setup();
    const id = await ctx.taskStorer.create({ task: sheet(), uid: "u1" });
    const handle = (await save(ctx.app, "u1", { id, snapshot: snapshotFor(id), requestId: "r-1" }).expect(200)).body.data.handle;
    await read(ctx.app, "u2", { id, handle }).expect(404);
  });

  it("refuses a handle through a connection or a publication, or beside several ids", async () => {
    const ctx = setup();
    const { id, handle } = await saved(ctx);
    await read(ctx.app, "u1", { id, handle, connection: "conn-1" }).expect(400);
    await read(ctx.app, "u1", { id, handle, publication: "pub-1234" }).expect(400);
    await read(ctx.app, "u1", { id: [id, id], handle }).expect(400);
  });

  it("refuses a saved handle once the head's interpreter is off, never showing the template", async () => {
    const ctx = setup();
    const { id, handle } = await saved(ctx);
    ctx.flags.INTERPRETER_L0179 = "off";
    const res = await read(ctx.app, "u1", { id, handle }).expect(503);
    expect(res.body.error.reason).toBe("state-unavailable");
    expect(ctx.compile).not.toHaveBeenCalled();
    ctx.flags.INTERPRETER_L0179 = "on";
    ctx.flags.INSTANCE_STATE = "off";
    expect((await read(ctx.app, "u1", { id, handle }).expect(503)).body.error.reason).toBe("state-unavailable");
    expect(ctx.compile).not.toHaveBeenCalled();
  });

  describe("under a preview grant", () => {
    it("reads an instance as the grant's subject, on the grant's chain only", async () => {
      const pinned = { tsk: "" };
      const ctx = setup({ grant: () => ({ sub: "u1", tsk: pinned.tsk, lang: "0179", jti: "j1" }) });
      const { id, handle } = await saved(ctx);
      pinned.tsk = id;
      const res = await request(ctx.app).get("/data").query({ id, handle }).set("Graffiticode-Preview-Grant", "grant").expect(200);
      expect(res.body.data.data).toEqual({ by: "0179", state: STATE });
      expect(res.headers["cache-control"]).toBe("no-store");
      // Another program's handle on the grant's chain.
      const other = await saved(ctx, "u1", sheet("other"));
      const mismatched = await request(ctx.app).get("/data").query({ id, handle: other.handle }).set("Graffiticode-Preview-Grant", "grant").expect(400);
      expect(mismatched.body.error.reason).toBe("state-program-mismatch");
      // Another chain than the grant's.
      await request(ctx.app).get("/data").query({ id: other.id, handle: other.handle }).set("Graffiticode-Preview-Grant", "grant").expect(403);
    });

    it("refuses a state the grant's subject isn't on", async () => {
      const pinned = { tsk: "" };
      const ctx = setup({ grant: () => ({ sub: "u2", tsk: pinned.tsk, lang: "0179", jti: "j1" }) });
      const { id, handle } = await saved(ctx);
      pinned.tsk = id;
      const res = await request(ctx.app).get("/data").query({ id, handle }).set("Graffiticode-Preview-Grant", "grant").expect(403);
      expect(res.body.error.reason).toBe("state-not-found");
    });
  });
});
