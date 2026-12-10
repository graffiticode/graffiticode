// The HTTP PolicyReader against a stand-in for Policy's two reads
// (graffiticode#603), served on 127.0.0.1: what auth sends, and that only an
// explicit 200 "unsettled" / valid: true, naming this execution, is ever an
// answer that lets auth proceed.
import express from "express";
import { createHttpPolicyReader, POLICY_CALLER_AUDIENCE } from "./policy-http.js";
import { judgeUnsettled, judgeValidation, PolicyUnavailableError } from "./policy-reader.js";

const D = c => c.repeat(64);
const authorization = {
  identity: D("1"),
  connectionId: "conn-1",
  taskId: "task-1",
  inputDigest: D("2"),
  definitionDigest: D("3"),
  action: "learnosity.write-items",
  maxOperations: 1,
  deadlineAt: 1,
};
const COMMAND = { protocol: "command", commandId: "cmd-1" };
const LEGACY = { protocol: "legacy", invocationId: "inv-1" };
/** @param {any} [ref] */
const args = (ref = COMMAND) => ({ installation: "graffiticode", uid: "alice", authorization, ref });

let server;
let url;
let seen;
let reply;
beforeAll(async () => {
  const app = express();
  app.use(express.json());
  app.post("/v1/save-heads/:identity/:read", (req, res) => {
    seen.push({ path: req.path, headers: req.headers, body: req.body });
    reply(req, res);
  });
  await new Promise(resolve => { server = app.listen(0, "127.0.0.1", () => resolve(undefined)); });
  url = `http://127.0.0.1:${/** @type {any} */ (server.address()).port}`;
});
afterAll(async () => { await new Promise(resolve => server.close(resolve)); });
beforeEach(() => { seen = []; });

const idToken = async audience => `idt-for-${audience}`;
const A = Date.UTC(2026, 11, 9);
const unsettledOf = async (r, a) => (await judgeUnsettled(r, a)).verdict;
const validityOf = async (r, a) => (await judgeValidation(r, a)).verdict;
const reader = (over = {}) => createHttpPolicyReader({ policyUrl: url, idToken, timeoutMs: 300, ...over });
const ok = data => (req, res) => res.status(200).json({ status: "success", error: null, data });
const err = (status, reason) => (req, res) => res.status(status).json({ status: "error", error: { reason, message: reason }, data: null });

describe("HTTP PolicyReader", () => {
  it("asks as caller role auth: its two ID tokens, no user token, the principal in the body", async () => {
    reply = ok({ state: "unsettled", reason: "command-unsettled", protocol: "command", commandId: "cmd-1", attempt: 1, admittedAt: A });
    expect(await reader().isUnsettled(args())).toEqual({ state: "unsettled", admittedAt: A });
    const [req] = seen;
    expect(req.path).toBe(`/v1/save-heads/${D("1")}/unsettled`);
    expect(req.headers["x-serverless-authorization"]).toBe(`Bearer idt-for-${url}`);
    expect(req.headers["x-caller-identity"]).toBe(`idt-for-${POLICY_CALLER_AUDIENCE}`);
    expect(req.headers.authorization).toBeUndefined();
    expect(req.body).toEqual({ connectionId: "conn-1", taskId: "task-1", inputDigest: D("2"), ref: COMMAND, principal: { installation: "graffiticode", uid: "alice" } });
  });

  it("reads unsettled and settled, for a command or a legacy invocation, only when the answer names this execution", async () => {
    reply = ok({ state: "settled", reason: "command-settled", protocol: "command", commandId: "cmd-1", attempt: 1, admittedAt: A });
    expect(await unsettledOf(reader(), args())).toBe("settled");
    reply = ok({ state: "unsettled", reason: "legacy-no-settlement-record", protocol: "legacy", invocationId: "inv-1", attempt: 1, admittedAt: A });
    expect(await unsettledOf(reader(), args(LEGACY))).toBe("unsettled");
    reply = ok({ state: "unsettled", protocol: "command", commandId: "cmd-2", attempt: 1, admittedAt: A });
    expect(await unsettledOf(reader(), args())).toBe("unavailable");
    reply = ok({ state: "unsettled", protocol: "legacy", invocationId: "cmd-1", admittedAt: A });
    expect(await unsettledOf(reader(), args())).toBe("unavailable");
  });

  it("reads a 404 execution-mismatch as a mismatch, and every other status, shape or failure as no answer", async () => {
    reply = err(404, "execution-mismatch");
    expect(await unsettledOf(reader(), args())).toBe("mismatch");
    const none = [
      err(403, "execution-mismatch"), err(403, "caller-not-permitted"), err(403, "installation-unknown"),
      err(404, "not-found"), err(500, "internal"), err(503, "policy-unavailable"), err(429, "busy"),
      ok({ state: "UNSETTLED", protocol: "command", commandId: "cmd-1" }), ok({ state: "unknown", protocol: "command", commandId: "cmd-1" }),
      ok({ unsettled: true }), ok(null), (req, res) => res.status(200).send("unsettled"),
      (req, res) => res.status(200).json({ state: "unsettled", protocol: "command", commandId: "cmd-1" }),
      (req, res) => res.status(201).json({ data: { state: "unsettled", protocol: "command", commandId: "cmd-1" } }),
      () => {}, // a timeout
    ];
    for (const r of none) {
      reply = r;
      expect(await unsettledOf(reader(), args())).toBe("unavailable");
    }
  });

  it("reads validate-execution: valid only on 200 valid: true naming this execution; 403 execution-mismatch is invalid; anything else no answer", async () => {
    reply = ok({ valid: true, protocol: "command", commandId: "cmd-1", attempt: 1, admittedAt: A });
    expect(await judgeValidation(reader(), args())).toEqual({ verdict: "valid", admittedAt: A });
    expect(seen[0].path).toBe(`/v1/save-heads/${D("1")}/validate-execution`);
    expect(seen[0].body.principal).toEqual({ installation: "graffiticode", uid: "alice" });
    reply = err(403, "execution-mismatch");
    expect(await validityOf(reader(), args())).toBe("invalid");
    for (const r of [
      err(403, "bad-request"), err(404, "execution-mismatch"), err(500, "x"), err(502, "x"),
      ok({ valid: "true", protocol: "command", commandId: "cmd-1" }), ok({ valid: true, protocol: "command", commandId: "cmd-9", admittedAt: A }),
      ok({}), (req, res) => res.status(200).send("{not json"), () => {},
    ]) {
      reply = r;
      expect(await validityOf(reader(), args())).toBe("unavailable");
    }
  });

  // #603 (8367ce29): admittedAt is epoch ms or an explicit null on every
  // successful answer. Null is "can't establish"; anything else malformed.
  it("passes a null admission time through as can't-establish, and refuses a malformed one", async () => {
    reply = ok({ state: "unsettled", protocol: "command", commandId: "cmd-1", admittedAt: null });
    expect(await reader().isUnsettled(args())).toEqual({ state: "unsettled", admittedAt: null });
    expect(await unsettledOf(reader(), args())).toBe("admission-unknown");
    reply = ok({ valid: true, protocol: "command", commandId: "cmd-1", admittedAt: null });
    expect(await validityOf(reader(), args())).toBe("admission-unknown");
    for (const admittedAt of [-1, 0, 1.5, "1765238400000", true, {}, undefined]) {
      reply = ok({ state: "unsettled", protocol: "command", commandId: "cmd-1", admittedAt });
      expect(await unsettledOf(reader(), args())).toBe("unavailable");
      reply = ok({ valid: true, protocol: "command", commandId: "cmd-1", admittedAt });
      expect(await validityOf(reader(), args())).toBe("unavailable");
    }
  });

  it("treats an unreachable Policy and a failed identity token as no answer", async () => {
    const closed = createHttpPolicyReader({ policyUrl: "http://127.0.0.1:1", idToken, timeoutMs: 300 });
    await expect(closed.isUnsettled(args())).rejects.toBeInstanceOf(PolicyUnavailableError);
    expect(await validityOf(closed, args())).toBe("unavailable");
    const noToken = reader({ idToken: async () => { throw new Error("metadata down"); } });
    expect(await unsettledOf(noToken, args())).toBe("unavailable");
    expect(seen).toEqual([]);
  });

  it("needs a Policy URL", () => {
    expect(() => createHttpPolicyReader({ policyUrl: undefined, idToken })).toThrow(/POLICY_URL/);
  });
});
