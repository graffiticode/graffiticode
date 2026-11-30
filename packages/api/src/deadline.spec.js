import http from "node:http";
import express from "express";
import request from "supertest";
import { buildPolicyRequest } from "@graffiticode/policy/client";
import {
  budgetedFetch, budgetedPolicyRequest, callBudget, deadlineMiddleware, DeadlineExceeded, fitsWait, MIN_ATTEMPT_MS,
  remainingMs, REQUEST_DEADLINE_MS, runWithDeadline, runWithoutDeadline, withinBudget, withinDeadline,
} from "./deadline.js";
import { buildMetadataIdToken } from "./invocations.js";
import { buildChainAdmission, PreflightUnavailable } from "./admission.js";

// A response whose body never finishes: the headers and one chunk, then
// nothing, until the client gives up.
const startStalling = async ({ status = 200 } = {}) => {
  const sockets = new Set();
  let requests = 0;
  let abandoned = 0;
  const server = http.createServer((_req, res) => {
    requests++;
    res.on("close", () => { abandoned++; });
    res.writeHead(status, { "Content-Type": "application/json" });
    res.write("{\"data\":");
  });
  server.on("connection", socket => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", () => resolve(undefined)));
  const { port } = /** @type {import("node:net").AddressInfo} */ (server.address());
  return {
    url: `http://127.0.0.1:${port}/`,
    requests: () => requests,
    // Responses the client stopped reading (their request was aborted).
    abandoned: () => abandoned,
    close: () => new Promise(resolve => {
      for (const socket of sockets) socket.destroy();
      server.close(() => resolve(undefined));
    }),
  };
};

describe("a request's deadline", () => {
  it("leaves work outside a request unbounded, and bounds work inside one", async () => {
    expect(remainingMs()).toBe(Infinity);
    await runWithDeadline(1000, async () => {
      expect(remainingMs()).toBeGreaterThan(900);
      expect(remainingMs()).toBeLessThanOrEqual(1000);
      // Across an await, still the same budget.
      await new Promise(resolve => setTimeout(resolve, 20));
      expect(remainingMs()).toBeLessThan(990);
      // Work that outlives the request has none.
      await runWithoutDeadline(async () => expect(remainingMs()).toBe(Infinity));
    });
  });

  it("never gives a nested call more than the request has left", async () => {
    await runWithDeadline(200, () => runWithDeadline(10_000, () => {
      expect(remainingMs()).toBeLessThanOrEqual(200);
    }));
    await runWithDeadline(10_000, () => runWithDeadline(200, () => {
      expect(remainingMs()).toBeLessThanOrEqual(200);
    }));
  });

  it("cuts a call's cap to what is left, and sends nothing once it is gone", async () => {
    expect(callBudget(30_000).ms).toBe(30_000);
    await runWithDeadline(500, () => {
      const call = callBudget(30_000);
      expect(call.ms).toBeLessThanOrEqual(500);
      call.clear();
      expect(callBudget(100).ms).toBe(100);
    });
    let clock = 0;
    await runWithDeadline(100, () => {
      clock = 100;
      expect(() => callBudget(30_000)).toThrow(DeadlineExceeded);
      try {
        callBudget(30_000);
      } catch (e) {
        expect(e).toMatchObject({ code: "DEADLINE_EXCEEDED", sent: false });
      }
    }, { now: () => clock });
  });

  it("allows a wait only when it and an attempt after it fit", async () => {
    expect(fitsWait(60_000)).toBe(true);
    await runWithDeadline(MIN_ATTEMPT_MS + 500, () => {
      expect(fitsWait(100)).toBe(true);
      expect(fitsWait(600)).toBe(false);
    });
  });

  it("starts a request's budget when it arrives: parsing its body spends it, and the parser keeps it", async () => {
    // A body parser that takes 100 ms and continues from outside the
    // request's context, as a socket's stream callback does: its
    // continuation is run by a pump started before any request.
    const waiting = [];
    const pump = setInterval(() => {
      const due = waiting.filter(([at]) => Date.now() >= at);
      for (const entry of due) {
        waiting.splice(waiting.indexOf(entry), 1);
        entry[1]();
      }
    }, 5);
    try {
      const slowParser = (_req, _res, next) => { waiting.push([Date.now() + 100, next]); };
      const app = express();
      app.use(deadlineMiddleware({ ms: 300 }));
      app.use(withinDeadline(slowParser));
      app.get("/", (_req, res) => res.json({ left: remainingMs() }));
      const { body } = await request(app).get("/").expect(200);
      expect(body.left).toBeGreaterThan(0);
      expect(body.left).toBeLessThanOrEqual(200);
      // Without withinDeadline the parser's continuation has no budget at
      // all (remainingMs is Infinity, which JSON writes as null).
      const lost = express();
      lost.use(deadlineMiddleware({ ms: 300 }));
      lost.use(slowParser);
      lost.get("/", (_req, res) => res.json({ left: remainingMs() }));
      expect((await request(lost).get("/")).body.left).toBe(null);
    } finally {
      clearInterval(pump);
    }
  });

  it("waits for a promise only as long as the budget allows, and not at all once it's gone", async () => {
    const never = new Promise(() => {});
    const started = Date.now();
    await expect(runWithDeadline(25, () => withinBudget(never))).rejects.toMatchObject({ constructor: DeadlineExceeded, sent: false });
    expect(Date.now() - started).toBeLessThan(500);
    await expect(withinBudget(never, 25)).rejects.toBeInstanceOf(DeadlineExceeded);
    await expect(runWithDeadline(1_000, () => withinBudget(Promise.resolve(7)))).resolves.toBe(7);
  });

  // Review of #502: an expired budget must leave no promise unobserved, or a
  // token provider's later rejection escapes the request as an unhandled
  // rejection (Node exits on one without the api's global handler).
  describe("once the budget is gone, nothing started escapes unhandled", () => {
    let unhandled;
    const listener = reason => unhandled.push(reason);
    beforeEach(() => {
      unhandled = [];
      process.on("unhandledRejection", listener);
    });
    afterEach(() => process.off("unhandledRejection", listener));
    const settle = () => new Promise(resolve => setTimeout(resolve, 50));
    const expired = fn => {
      let clock = 0;
      return runWithDeadline(10, () => {
        clock = 10;
        return fn();
      }, { now: () => clock });
    };
    const rejectingLater = () => new Promise((_resolve, reject) => setTimeout(() => reject(new Error("token provider failed")), 10));

    it("doesn't start a provider it is given as a function, and observes a promise it is given", async () => {
      let started = 0;
      const provider = () => { started++; return rejectingLater(); };
      await expired(async () => {
        await expect(withinBudget(provider)).rejects.toMatchObject({ constructor: DeadlineExceeded, sent: false });
        // A promise already started is observed, though nothing waits for it.
        await expect(withinBudget(provider())).rejects.toBeInstanceOf(DeadlineExceeded);
      });
      expect(started).toBe(1);
      await settle();
      expect(unhandled).toEqual([]);
    });

    it("observes a provider that rejects after a live budget ends the wait", async () => {
      await expect(runWithDeadline(5, () => withinBudget(() => new Promise((_resolve, reject) => setTimeout(() => reject(new Error("late")), 30))))).rejects.toBeInstanceOf(DeadlineExceeded);
      await new Promise(resolve => setTimeout(resolve, 60));
      expect(unhandled).toEqual([]);
    });

    it("leaves none from a preflight whose metadata token provider fails after the budget is gone", async () => {
      // The reviewer's case: the preflight's token comes from the metadata
      // server, whose fetch fails (here, rejects after a moment).
      const admission = buildChainAdmission({
        policyUrl: "https://policy.example",
        idToken: buildMetadataIdToken({ fetch: /** @type {any} */ rejectingLater }),
        baseUrlFor: async () => "https://serving",
        fetch: /** @type {any} */ async () => { throw new Error("never sent"); },
      });
      await expired(() => expect(admission.preflight({ baseUrl: "https://serving", lang: "0176", stage: "s0", code: {} })).rejects.toBeInstanceOf(PreflightUnavailable));
      await settle();
      expect(unhandled).toEqual([]);
    });
  });

  it("holds a Policy call's identity tokens to its limit: a stalled provider ends it", async () => {
    let fetched = 0;
    const call = budgetedPolicyRequest(buildPolicyRequest, {
      policyUrl: "https://policy.example",
      idToken: () => new Promise(() => {}),
      fetch: async () => { fetched++; return new Response("{}"); },
    });
    const started = Date.now();
    await expect(runWithDeadline(25, () => call("GET", "/v1/x"))).rejects.toBeInstanceOf(DeadlineExceeded);
    expect(Date.now() - started).toBeLessThan(500);
    expect(fetched).toBe(0);
  });

  it("holds the metadata server's token, body included, to the operation's limit", async () => {
    const stalledBody = /** @type {any} */ async (_url, init) => new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("eyJ"));
        init.signal.addEventListener("abort", () => controller.error(new Error("aborted")));
      },
    }), { status: 200 });
    const idToken = buildMetadataIdToken({ fetch: stalledBody });
    const started = Date.now();
    await expect(runWithDeadline(25, () => idToken("aud"))).rejects.toBeInstanceOf(DeadlineExceeded);
    expect(Date.now() - started).toBeLessThan(500);
    // A metadata server that never answers at all, likewise.
    const silent = buildMetadataIdToken({ fetch: /** @type {any} */ (_url, init) => new Promise((_resolve, reject) => init.signal.addEventListener("abort", () => reject(new Error("aborted")))) });
    await expect(runWithDeadline(25, () => silent("aud"))).rejects.toBeInstanceOf(DeadlineExceeded);
  });

  it("gives every request REQUEST_DEADLINE_MS from the middleware", async () => {
    expect(REQUEST_DEADLINE_MS).toBe(280_000);
    let seen;
    await new Promise(resolve => deadlineMiddleware()({}, {}, () => {
      seen = remainingMs();
      resolve(undefined);
    }));
    expect(seen).toBeGreaterThan(REQUEST_DEADLINE_MS - 1000);
    expect(seen).toBeLessThanOrEqual(REQUEST_DEADLINE_MS);
  });
});

describe("budgetedFetch", () => {
  let server;
  afterEach(async () => {
    await server?.close();
    server = null;
  });

  it("ends a body that stalls past the request's remaining budget, and abandons the request", async () => {
    server = await startStalling();
    const doFetch = budgetedFetch(fetch, { capMs: 30_000 });
    const started = Date.now();
    await runWithDeadline(300, async () => {
      const res = await doFetch(server.url);
      expect(res.status).toBe(200);
      await expect(res.json()).rejects.toMatchObject({ constructor: DeadlineExceeded, sent: true });
    });
    expect(Date.now() - started).toBeLessThan(2_000);
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(server.abandoned()).toBe(1);
  });

  it("holds a body to its own cap with no request budget", async () => {
    server = await startStalling();
    const res = await budgetedFetch(fetch, { capMs: 200 })(server.url);
    const started = Date.now();
    await expect(res.json()).rejects.toBeInstanceOf(DeadlineExceeded);
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  it("sends nothing once the budget is gone", async () => {
    server = await startStalling();
    let clock = 0;
    await runWithDeadline(10, async () => {
      clock = 10;
      await expect(budgetedFetch(fetch, { capMs: 30_000 })(server.url)).rejects.toMatchObject({ sent: false });
    }, { now: () => clock });
    expect(server.requests()).toBe(0);
  });

  it("reads a whole answer that arrives in time, and passes everything else through", async () => {
    const quick = http.createServer((_req, res) => {
      res.writeHead(201, { "Content-Type": "application/json", "X-Test": "1" });
      res.end("{\"ok\":true}");
    });
    await new Promise(resolve => quick.listen(0, "127.0.0.1", () => resolve(undefined)));
    const { port } = /** @type {import("node:net").AddressInfo} */ (quick.address());
    try {
      const res = await runWithDeadline(5_000, () => budgetedFetch(fetch, { capMs: 5_000 })(`http://127.0.0.1:${port}/`));
      expect([res.status, res.ok, res.headers.get("x-test")]).toEqual([201, true, "1"]);
      await expect(res.json()).resolves.toEqual({ ok: true });
    } finally {
      await new Promise(resolve => quick.close(() => resolve(undefined)));
    }
  });
});
