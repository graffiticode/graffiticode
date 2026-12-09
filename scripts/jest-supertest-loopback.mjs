// supertest, with every test server bound to 127.0.0.1: the module each
// package's jest.config.js maps "supertest" to.
//
// supertest 6 starts an app with app.listen(0), on every interface, and sends
// its request to 127.0.0.1:<port>. On macOS a wildcard listen can be handed a
// port that another listener holds on 127.0.0.1 alone, and 127.0.0.1 on that
// port then reaches that listener, not the app under test. This collision is
// confirmed on macOS (2026-12-09: a wildcard bind took a port codex held on
// 127.0.0.1, and that listener answered). It is the likely cause of the
// intermittent route-spec failures (a 404 from a route that exists, a 401 with
// a foreign body). Each failure's response wasn't captured, so that part is
// unproven. #503 kept test servers off each other's ports by listening the
// way supertest does. That can't keep off listeners outside the test run:
// editor or agent helpers, dev servers. Bound to 127.0.0.1, a server is never
// given a port another listener holds there, so every test server binds
// 127.0.0.1 (api's testing/listen.js, auth's testing/app.js).
//
// Binding a host is asynchronous, and supertest reads the port synchronously
// after listen(0). So a request here is lazy: its chained calls (.set, .send,
// .query, .expect, ...) are recorded. When it is awaited, or completed with a
// callback (.end(cb), or .expect(status|body|header, ..., cb), as supertest
// allows; .expect(fn) is an assertion, see `completes`), the app is started
// on 127.0.0.1, the calls are replayed through supertest against that
// listening server, and the server is closed once the response is in. A URL string or an already-listening server is passed to
// supertest unchanged.
//
// This file imports the real supertest by its file path, which the
// "^supertest$" mapping doesn't match.
import http from "node:http";
import real from "supertest/index.js";

const METHODS = ["get", "post", "put", "patch", "delete", "del", "head", "options"];

// `app` listening on 127.0.0.1, and whether this module started it.
export const listening = async app => {
  const server = typeof app === "function" ? http.createServer(app) : app;
  if (server.listening) return { server, owned: false };
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => { server.off("error", reject); resolve(); });
  });
  return { server, owned: true };
};

const close = server => new Promise(resolve => server.close(() => resolve()));

// Whether a chained call completes the request with a callback, exactly as
// supertest decides: .end(cb), or .expect(a, b[, c]) with a callback after a
// status, body or header argument. A function as .expect's first argument is
// an assertion on the response (.expect(res => ...)), never a callback.
const completes = (name, [a, b, c]) => {
  if (name === "end") return typeof a === "function";
  if (name !== "expect" || typeof a === "function") return false;
  return typeof b === "function" || typeof c === "function";
};

const lazy = (app, options, method, path) => {
  const calls = [];
  let promise;
  // The real request with every recorded call applied, against `server`.
  const replay = server => {
    let test = real(server, options)[method](path);
    for (const [name, args] of calls) test = test[name](...args);
    return test;
  };
  const awaited = () => (promise ??= (async () => {
    const { server, owned } = await listening(app);
    try {
      return await replay(server);
    } finally {
      if (owned) await close(server);
    }
  })());
  // Callback-style completion: start now, as supertest does, and hand the
  // callback the outcome once the server this module started is closed.
  const completed = (name, args) => {
    const callback = args[args.length - 1];
    const head = args.slice(0, -1);
    listening(app).then(({ server, owned }) => {
      const test = replay(server);
      test[name](...head, (err, res) => {
        const done = () => callback(err, res);
        if (owned) close(server).then(done); else done();
      });
    }, err => callback(err));
  };
  const proxy = new Proxy({}, {
    get(_target, name) {
      if (name === "then") return (onOk, onErr) => awaited().then(onOk, onErr);
      if (name === "catch") return onErr => awaited().catch(onErr);
      if (name === "finally") return onDone => awaited().finally(onDone);
      if (typeof name === "symbol") return undefined;
      return (...args) => {
        if (completes(name, args)) {
          completed(name, args);
        } else {
          calls.push([name, args]);
        }
        return proxy;
      };
    },
  });
  return proxy;
};

const request = (app, options = {}) => {
  if (typeof app === "string" || (app instanceof http.Server && app.listening)) return real(app, options);
  const obj = {};
  for (const method of METHODS) obj[method] = path => lazy(app, options, method, path);
  return obj;
};
export default Object.assign(request, { Test: real.Test, agent: real.agent });
