// SPDX-License-Identifier: MIT
// The SSRF boundary. Address checks are pure; the request path runs against a local stub server
// reached through the TEST-ONLY options (http allowed, a fake resolver, and loopback treated as
// "public") — options source text can never set.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import http from "node:http";
import zlib from "node:zlib";
import net from "node:net";
import type { AddressInfo } from "node:net";
import { checkUrl, isPublicAddress, makeGuardedFetcher } from "./fetch.js";

describe("addresses", () => {
  const refused = [
    "127.0.0.1", "127.8.9.10", "10.0.0.1", "172.16.5.4", "192.168.1.1", "169.254.169.254", "100.64.0.1", "0.0.0.0",
    "224.0.0.1", "240.0.0.1", "255.255.255.255", "::1", "::", "fe80::1", "fc00::1", "fd00:ec2::254", "ff02::1",
    "::ffff:127.0.0.1", "::ffff:169.254.169.254", "64:ff9b::7f00:1", "2002:7f00:1::", "2001:0:4136:e378::1",
  ];
  for (const a of refused) it(`refuses ${a}`, () => expect(isPublicAddress(a)).toBe(false));
  for (const a of ["8.8.8.8", "93.184.216.34", "2606:4700:4700::1111"]) it(`allows ${a}`, () => expect(isPublicAddress(a)).toBe(true));
});

describe("URLs", () => {
  const bad = [
    "http://example.org/x.json", "ftp://example.org/x", "https://user:pw@example.org/x", "https://example.org:8443/x",
    "https://localhost/x", "https://db.internal/x", "https://printer.local/x", "https://metadata.google.internal/x",
    "https://127.0.0.1/x", "https://2130706433/x", "https://0x7f.1/x", "https://[::1]/x", "https://169.254.169.254/latest",
    // A trailing dot names the same host (DNS's absolute form), so it must not slip past the names above.
    "https://metadata.google.internal./x", "https://METADATA.GOOGLE.INTERNAL./x", "https://metadata.google.internal../x",
    "https://localhost./x", "https://db.internal./x", "https://printer.local./x", "https://a.localhost./x",
    "https://169.254.169.254./latest",
  ];
  for (const u of bad) {
    it(`refuses ${u} before connecting`, () => expect(() => checkUrl(u)).toThrow(/cannot be fetched|is not a URL/));
  }
  it("never echoes a resolved address", () => {
    expect(() => checkUrl("https://2130706433/x")).toThrow(/^fetch: "https:\/\/2130706433\/x" cannot be fetched/);
  });
  it("allows a public https URL", () => expect(checkUrl("https://example.org/data.json").hostname).toBe("example.org"));
  it("allows a public host written with a trailing dot", () => expect(checkUrl("https://example.org./data.json").hostname).toBe("example.org."));
});

describe("requests (stub server)", () => {
  let server: http.Server;
  let port = 0;
  beforeAll(async () => {
    server = http.createServer((req, res) => {
      const u = req.url ?? "/";
      if (u === "/data.json") return res.writeHead(200, { "content-type": "application/json" }).end('[{"a":1}]');
      if (u === "/to-private") return res.writeHead(302, { location: "http://evil.test:" + port + "/data.json" }).end();
      if (u === "/to-literal") return res.writeHead(302, { location: "http://127.0.0.2:" + port + "/data.json" }).end();
      if (u === "/to-ftp") return res.writeHead(302, { location: "ftp://good.test/x" }).end();
      if (u === "/loop") return res.writeHead(302, { location: "/loop" }).end();
      if (u === "/slow") return setTimeout(() => res.end("[]"), 2_000);
      if (u === "/big") return res.writeHead(200, { "content-type": "application/json" }).end("[" + "1,".repeat(600_000) + "1]");
      if (u === "/bomb") {
        const zipped = zlib.gzipSync(Buffer.alloc(3_000_000, 32));
        return res.writeHead(200, { "content-type": "application/json", "content-encoding": "gzip" }).end(zipped);
      }
      if (u === "/gz") return res.writeHead(200, { "content-type": "application/json", "content-encoding": "gzip" }).end(zlib.gzipSync('{"ok":true}'));
      res.writeHead(404).end();
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    port = (server.address() as AddressInfo).port;
  });
  afterAll(() => server.close());

  const fake: Record<string, string[]> = { "good.test": ["127.0.0.1"], "evil.test": ["10.0.0.5"], "mixed.test": ["127.0.0.1", "10.0.0.5"] };
  const fetcher = (o: any = {}) =>
    makeGuardedFetcher({
      protocols: ["http:", "https:"],
      resolve: async (h) => (fake[h] ?? []).map((address) => ({ address, family: 4 })),
      isAllowedAddress: (a) => a === "127.0.0.1",
      cacheTtlMs: 0,
      proxy: null,
      ...o,
    });
  const at = (host: string, path: string) => `http://${host}:${port}${path}`;

  it("fetches a public address", async () => {
    expect(await fetcher()(at("good.test", "/data.json"))).toEqual({ text: '[{"a":1}]', contentType: "application/json" });
  });
  it("refuses a host that resolves to a private address", async () => {
    await expect(fetcher()(at("evil.test", "/data.json"))).rejects.toThrow(/cannot be fetched/);
  });
  it("refuses a host when ANY resolved address is private", async () => {
    await expect(fetcher()(at("mixed.test", "/data.json"))).rejects.toThrow(/cannot be fetched/);
  });
  it("re-checks every redirect", async () => {
    await expect(fetcher()(at("good.test", "/to-private"))).rejects.toThrow(/cannot be fetched/);
    await expect(fetcher()(at("good.test", "/to-literal"))).rejects.toThrow(/cannot be fetched/);
    await expect(fetcher()(at("good.test", "/to-ftp"))).rejects.toThrow(/cannot be fetched/);
  });
  it("stops a redirect loop", async () => {
    await expect(fetcher()(at("good.test", "/loop"))).rejects.toThrow(/redirected more than 3 times/);
  });
  it("times out", async () => {
    await expect(fetcher({ timeoutMs: 300 })(at("good.test", "/slow"))).rejects.toThrow(/timed out after 0 s|timed out/);
  });
  it("caps the body, and counts decoded bytes against a gzip bomb", async () => {
    await expect(fetcher({ maxBytes: 1_000_000 })(at("good.test", "/big"))).rejects.toThrow(/larger than 1 MB/);
    await expect(fetcher({ maxBytes: 1_000_000 })(at("good.test", "/bomb"))).rejects.toThrow(/larger than 1 MB/);
  });
  it("decodes gzip", async () => {
    expect((await fetcher()(at("good.test", "/gz"))).text).toBe('{"ok":true}');
  });
  it("reports a status", async () => {
    await expect(fetcher()(at("good.test", "/nope"))).rejects.toThrow(/the server answered 404/);
  });

  // ISOLATE-01: behind the egress proxy. This stand-in tunnels a CONNECT for a name that
  // resolves publicly (good.test, here the stub) and answers 403 for one landing on a private
  // address (evil.test), as the egress proxy's network rules do. It never consults the
  // fetcher's resolver: in proxy mode the fetcher doesn't resolve at all.
  describe("through the egress proxy", () => {
    let proxy: net.Server;
    let proxyUrl = "";
    let seen: string[] = [];
    beforeAll(async () => {
      proxy = net.createServer((socket) => {
        socket.once("data", (head) => {
          const line = head.toString().split("\r\n")[0];
          seen.push(line);
          const [method, target] = line.split(" ");
          const host = target.split(":")[0];
          if (host === "down.test") {
            socket.end("HTTP/1.1 503 Service Unavailable\r\ncontent-length: 0\r\n\r\n");
            return;
          }
          if (method !== "CONNECT" || host !== "good.test") {
            socket.end("HTTP/1.1 403 Forbidden\r\nx-isolate01-refused: address\r\ncontent-length: 0\r\n\r\n");
            return;
          }
          const upstream = net.connect(port, "127.0.0.1", () => {
            socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
            upstream.pipe(socket);
            socket.pipe(upstream);
          });
          upstream.on("error", () => socket.destroy());
          socket.on("error", () => upstream.destroy());
        });
      });
      await new Promise<void>((r) => proxy.listen(0, "127.0.0.1", r));
      proxyUrl = `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`;
    });
    afterAll(() => proxy.close());

    const proxied = (o: any = {}) =>
      makeGuardedFetcher({
        protocols: ["http:", "https:"],
        isAllowedAddress: (a) => a === "127.0.0.1",
        // Never called in proxy mode; fails the test if it is.
        resolve: async () => {
          throw new Error("the fetcher resolved a name itself");
        },
        cacheTtlMs: 0,
        proxy: proxyUrl,
        ...o,
      });

    it("fetches through the proxy", async () => {
      seen = [];
      expect(await proxied()(at("good.test", "/data.json"))).toEqual({ text: '[{"a":1}]', contentType: "application/json" });
      expect(seen).toEqual([`CONNECT good.test:${port} HTTP/1.1`]);
    });
    it("a refusal by the proxy reads as the guard's own", async () => {
      seen = [];
      await expect(proxied()(at("evil.test", "/data.json"))).rejects.toThrow(/^fetch: "http:\/\/evil\.test:\d+\/data\.json" cannot be fetched/);
      expect(seen).toEqual([`CONNECT evil.test:${port} HTTP/1.1`]);
    });
    it("any other failure of the tunnel is a failed connection, not a refusal or a timeout", async () => {
      await expect(proxied()(at("down.test", "/data.json"))).rejects.toThrow(/failed: could not connect\./);
    });
    it("re-checks every redirect hop, at the proxy and before it", async () => {
      seen = [];
      await expect(proxied()(at("good.test", "/to-private"))).rejects.toThrow(/cannot be fetched/);
      expect(seen.at(-1)).toBe(`CONNECT evil.test:${port} HTTP/1.1`);
      seen = [];
      // A literal private address is refused before any connection, proxy or not.
      await expect(proxied()(at("good.test", "/to-literal"))).rejects.toThrow(/cannot be fetched/);
      expect(seen).toEqual([`CONNECT good.test:${port} HTTP/1.1`]);
      await expect(proxied()(at("good.test", "/to-ftp"))).rejects.toThrow(/cannot be fetched/);
    });
    it("keeps the redirect cap, timeout, size cap and decoding", async () => {
      await expect(proxied()(at("good.test", "/loop"))).rejects.toThrow(/redirected more than 3 times/);
      await expect(proxied({ timeoutMs: 300 })(at("good.test", "/slow"))).rejects.toThrow(/timed out/);
      await expect(proxied({ maxBytes: 1_000_000 })(at("good.test", "/bomb"))).rejects.toThrow(/larger than 1 MB/);
      expect((await proxied()(at("good.test", "/gz"))).text).toBe('{"ok":true}');
      await expect(proxied()(at("good.test", "/nope"))).rejects.toThrow(/the server answered 404/);
    });
    it("checks the URL before going to the proxy", async () => {
      seen = [];
      await expect(proxied()("https://metadata.google.internal/x")).rejects.toThrow(/cannot be fetched/);
      await expect(proxied()("https://169.254.169.254/latest")).rejects.toThrow(/cannot be fetched/);
      expect(seen).toEqual([]);
    });
    it("reads the proxy from HTTPS_PROXY by default", async () => {
      const before = process.env.HTTPS_PROXY;
      process.env.HTTPS_PROXY = proxyUrl;
      try {
        seen = [];
        const f = makeGuardedFetcher({ protocols: ["http:", "https:"], isAllowedAddress: (a) => a === "127.0.0.1", cacheTtlMs: 0 });
        expect((await f(at("good.test", "/data.json"))).text).toBe('[{"a":1}]');
        expect(seen.length).toBe(1);
      } finally {
        if (before === undefined) delete process.env.HTTPS_PROXY;
        else process.env.HTTPS_PROXY = before;
      }
    });
  });
});
