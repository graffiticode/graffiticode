// #503: api route specs failed now and then in the combined emulated run with a
// 404 from a route that exists, or a 401 for a request that sent no credentials.
// The request had reached another test server: supertest listens on every
// interface, port 0, for each request, and the fake language, Policy and command
// servers listened on 127.0.0.1 alone. On macOS a wildcard listen can be handed
// a port a 127.0.0.1-only server holds, and 127.0.0.1 on that port then reaches
// the 127.0.0.1-only server. The more ports the run goes through (the combined
// run's earlier targets), the sooner the allocator comes back round to a held
// port. Test servers now listen the way supertest does (testing/listen.js).
import http from "node:http";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { listenForTest } from "./listen.js";
import { startLangApp } from "./lang.js";

const named = name => http.createServer((_req, res) => res.end(name));
const listenOn = (server, port, host) => new Promise((resolve, reject) => {
  server.once("error", reject);
  server.listen(port, host, () => resolve(/** @type {import("node:net").AddressInfo} */ (server.address()).port));
});
const close = server => new Promise(resolve => server.close(() => resolve(undefined)));
const answer = async url => (await fetch(url)).text();
// Expects a second wildcard server to be refused the port, and closes it if it wasn't.
const refusedPort = async port => {
  const second = named("second");
  const outcome = await listenOn(second, port).then(() => "bound", e => e.code);
  if (second.listening) await close(second);
  expect(outcome).toBe("EADDRINUSE");
};

describe("test servers (#503)", () => {
  it("a server on 127.0.0.1 alone does not keep a wildcard server off its port, and then gets its requests", async () => {
    const loopbackOnly = named("127.0.0.1-only server");
    const port = await listenOn(loopbackOnly, 0, "127.0.0.1");
    const wildcard = named("wildcard server");
    try {
      // The address supertest would request, had it been handed this port.
      const bound = await listenOn(wildcard, port).then(() => true, e => e.code);
      if (bound === true) {
        // macOS: both hold the port, and 127.0.0.1 reaches the wrong one.
        expect(await answer(`http://127.0.0.1:${port}/`)).toBe("127.0.0.1-only server");
      } else {
        // Linux refuses the second bind, so it never hands the port out.
        expect(bound).toBe("EADDRINUSE");
      }
    } finally {
      if (wildcard.listening) await close(wildcard);
      await close(loopbackOnly);
    }
  });

  it("a server listening as tests do keeps every other wildcard server off its port", async () => {
    const first = http.createServer((_req, res) => res.end("first"));
    const url = await listenForTest(first);
    const port = Number(new URL(url).port);
    try {
      await refusedPort(port);
      expect(await answer(`${url}/`)).toBe("first");
    } finally {
      await close(first);
    }
  });

  it("the fake language server listens as tests do", async () => {
    const langApp = await startLangApp();
    try {
      await refusedPort(Number(new URL(langApp.url).port));
    } finally {
      await langApp.cleanUp();
    }
  });

  it("no api test listens on 127.0.0.1 alone", () => {
    const root = join(dirname(fileURLToPath(import.meta.url)), "..");
    const files = [];
    const walk = dir => {
      for (const name of readdirSync(dir)) {
        const path = join(dir, name);
        if (statSync(path).isDirectory()) walk(path);
        else if (/\.(js|ts)$/.test(name)) files.push(path);
      }
    };
    walk(root);
    const self = fileURLToPath(import.meta.url);
    const loopbackListen = /\.listen\(\s*0\s*,\s*["'](127\.0\.0\.1|localhost|::1)["']/;
    const offenders = files.filter(f => f !== self && loopbackListen.test(readFileSync(f, "utf8"))).map(f => relative(root, f));
    expect(offenders).toEqual([]);
  });
});
