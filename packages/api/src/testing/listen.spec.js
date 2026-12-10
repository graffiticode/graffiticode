// How test servers listen (testing/listen.js).
//
// #503: api route specs failed now and then with a 404 from a route that
// exists, or a 401 for a request that sent no credentials. On macOS a wildcard
// listen can be handed a port another listener holds on 127.0.0.1 alone, and
// 127.0.0.1 on that port then reaches that listener. #503 made test servers
// listen the way supertest did, on every interface. That keeps them off each
// other's ports, but not off listeners outside the run, which hold 127.0.0.1
// ports of their own. Every test server now binds 127.0.0.1, supertest's too
// (scripts/jest-supertest-loopback.mjs). Each case below uses only listeners
// it owns.
import http from "node:http";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import request from "supertest";
import { listenForTest } from "./listen.js";
import { startLangApp } from "./lang.js";

const named = name => http.createServer((_req, res) => res.end(name));
const listenOn = (server, port, host) => new Promise((resolve, reject) => {
  server.once("error", reject);
  server.listen(port, host, () => resolve(/** @type {import("node:net").AddressInfo} */ (server.address()).port));
});
const close = server => new Promise(resolve => server.close(() => resolve(undefined)));
const answer = async url => (await fetch(url)).text();
// Expects a second 127.0.0.1 server to be refused the port, and closes it if it wasn't.
const refusedPort = async port => {
  const second = named("second");
  const outcome = await listenOn(second, port, "127.0.0.1").then(() => "bound", e => e.code);
  if (second.listening) await close(second);
  expect(outcome).toBe("EADDRINUSE");
};

describe("test servers", () => {
  it("a wildcard server can share a port held on 127.0.0.1, and then loses its requests (the collision)", async () => {
    const loopbackOnly = named("127.0.0.1-only server");
    const port = await listenOn(loopbackOnly, 0, "127.0.0.1");
    const wildcard = named("wildcard server");
    try {
      // The address supertest requests, had a wildcard listen been handed this port.
      const bound = await listenOn(wildcard, port).then(() => true, e => e.code);
      if (bound === true) {
        // macOS: both hold the port, and 127.0.0.1 reaches the 127.0.0.1-only one.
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

  it("a server listening as tests do is on 127.0.0.1, and keeps every other 127.0.0.1 server off its port", async () => {
    const first = named("first");
    const url = await listenForTest(first);
    try {
      expect(first.address()).toMatchObject({ address: "127.0.0.1" });
      await refusedPort(Number(new URL(url).port));
      expect(await answer(`${url}/`)).toBe("first");
    } finally {
      await close(first);
    }
  });

  it("supertest's server listens as tests do", async () => {
    const res = await request((req, res) => res.end(JSON.stringify(/** @type {any} */ (req.socket).server.address()))).get("/");
    expect(JSON.parse(res.text)).toMatchObject({ address: "127.0.0.1" });
  });

  it("the fake language server listens as tests do", async () => {
    const langApp = await startLangApp();
    try {
      await refusedPort(Number(new URL(langApp.url).port));
    } finally {
      await langApp.cleanUp();
    }
  });

  it("no api test listens on every interface", () => {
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
    // listen(0) or listen(0, callback): port 0 on every interface.
    const wildcardListen = /\.listen\(\s*0\s*(\)|,\s*(\(|async|function|[A-Za-z_$][\w$]*\s*\)))/;
    const offenders = files.filter(f => f !== self && wildcardListen.test(readFileSync(f, "utf8"))).map(f => relative(root, f));
    expect(offenders).toEqual([]);
  });
});
