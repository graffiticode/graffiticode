// supertest as the specs get it (scripts/jest-supertest-loopback.mjs, mapped
// in each package's jest.config.js): its test servers listen on 127.0.0.1, the
// address it sends to, so a listener holding a 127.0.0.1 port can never
// answer a spec's request in place of the app under test. Every listener here
// is owned by the case that starts it.
import http from "node:http";
import type { AddressInfo } from "node:net";
import request from "supertest";

type Handler = (req: http.IncomingMessage, res: http.ServerResponse) => void;
const serverOf = (req: http.IncomingMessage) => (req.socket as unknown as { server: http.Server }).server;
const listenOn = (server: http.Server, port: number, host: string) => new Promise<void>(resolve => server.listen(port, host, () => resolve()));
const close = (server: http.Server) => new Promise(resolve => server.close(resolve));

describe("supertest's test servers", () => {
  it("are bound to 127.0.0.1, not every interface", async () => {
    const res = await request(((req, res) => res.end(JSON.stringify(serverOf(req).address()))) as Handler).get("/");
    expect(JSON.parse(res.text)).toMatchObject({ address: "127.0.0.1" });
  });

  it("replay the request as chained, and close the server once it is answered", async () => {
    let server: http.Server | undefined;
    const res = await request(((req, res) => {
      server = serverOf(req);
      let body = "";
      req.on("data", chunk => { body += chunk; });
      req.on("end", () => res.end(JSON.stringify({ method: req.method, url: req.url, probe: req.headers["x-probe"], body })));
    }) as Handler).post("/p?q=1").set("X-Probe", "2").send({ a: 1 }).expect(200);
    expect(JSON.parse(res.text)).toEqual({ method: "POST", url: "/p?q=1", probe: "2", body: "{\"a\":1}" });
    expect(server?.listening).toBe(false);
  });

  it("start a request completed by .expect(..., done), and close the server first", done => {
    let server: http.Server | undefined;
    request(((req, res) => { server = serverOf(req); res.end("OK"); }) as Handler)
      .get("/")
      .expect(200, "OK", (err: unknown) => {
        expect(server?.listening).toBe(false);
        done(err);
      });
  });

  it("start a request completed by .end(callback), with the response", done => {
    request(((req, res) => { res.statusCode = 201; res.end("made"); }) as Handler)
      .post("/")
      .send({ a: 1 })
      .end((err: unknown, res: { status: number, text: string }) => {
        expect(err).toBeNull();
        expect(res).toMatchObject({ status: 201, text: "made" });
        done();
      });
  });

  it("report a failed .expect(..., done) to the callback", done => {
    request(((req, res) => { res.statusCode = 404; res.end(); }) as Handler)
      .get("/")
      .expect(200, (err: Error | null) => {
        expect(err?.message).toMatch(/expected 200 "OK", got 404 "Not Found"/);
        done();
      });
  });

  // .expect(fn) is an assertion on the response, not a completion callback:
  // it runs, its failure fails the request, and the server is still closed.
  describe(".expect(fn), an assertion", () => {
    const answering = (seen: { server?: http.Server }) => ((req, res) => { seen.server = serverOf(req); res.statusCode = 418; res.end("teapot"); }) as Handler;

    it("runs against the response, and a passing one lets the request resolve", async () => {
      const seen: { server?: http.Server } = {};
      const checked: number[] = [];
      const res = await request(answering(seen)).get("/").expect((r: { status: number }) => { checked.push(r.status); });
      expect(checked).toEqual([418]);
      expect(res.text).toBe("teapot");
      expect(seen.server?.listening).toBe(false);
    });

    it("fails an awaited request when it throws, and closes the server", async () => {
      const seen: { server?: http.Server } = {};
      await expect(request(answering(seen)).get("/").expect(() => { throw new Error("assertion failed on purpose"); }))
        .rejects.toThrow("assertion failed on purpose");
      expect(seen.server?.listening).toBe(false);
    });

    it("hands its failure to a later .end(callback), and closes the server first", done => {
      const seen: { server?: http.Server } = {};
      request(answering(seen))
        .get("/")
        .expect(() => { throw new Error("assertion failed on purpose"); })
        .end((err: Error | null) => {
          expect(err?.message).toBe("assertion failed on purpose");
          expect(seen.server?.listening).toBe(false);
          done();
        });
    });

    it("is checked in order with status assertions before a completing callback", done => {
      const seen: { server?: http.Server } = {};
      request(answering(seen))
        .get("/")
        .expect((r: { text: string }) => { if (r.text !== "coffee") throw new Error(`body was ${r.text}`); })
        .expect(418, (err: Error | null) => {
          expect(err?.message).toBe("body was teapot");
          expect(seen.server?.listening).toBe(false);
          done();
        });
    });
  });

  it("are never given a port a 127.0.0.1 listener holds", async () => {
    // Hold 127.0.0.1 ports the way an unrelated local service does.
    const foreign = await Promise.all(Array.from({ length: 20 }, async () => {
      const s = http.createServer((req, res) => { res.statusCode = 401; res.end(); });
      await listenOn(s, 0, "127.0.0.1");
      return s;
    }));
    try {
      const held = new Set(foreign.map(s => (s.address() as AddressInfo).port));
      for (let i = 0; i < 50; i++) {
        const res = await request(((req, res) => res.end(String((serverOf(req).address() as AddressInfo).port))) as Handler).get("/");
        expect(res.status).toBe(200);
        expect(held.has(Number(res.text))).toBe(false);
      }
    } finally {
      await Promise.all(foreign.map(close));
    }
  });

  it("pass a URL through to supertest unchanged", async () => {
    const server = http.createServer((req, res) => res.end("by url"));
    await listenOn(server, 0, "127.0.0.1");
    try {
      const res = await request(`http://127.0.0.1:${(server.address() as AddressInfo).port}`).get("/");
      expect(res.text).toBe("by url");
    } finally {
      await close(server);
    }
  });
});
