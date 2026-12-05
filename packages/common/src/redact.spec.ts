import express from "express";
import request from "supertest";
import { Writable } from "node:stream";
import { describe, expect, it, jest } from "@jest/globals";

import { REDACTED, accessLog, redactError, redactText, redactUrl } from "./redact.js";
import { createHttpApp, errorHandler } from "./http.js";

// Synthetic credentials only: built here, never a real token.
const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
const JWT = `${b64({ alg: "RS256", typ: "JWT" })}.${b64({ sub: "synthetic-user", iat: 1 })}.c3ludGhldGljLXNpZ25hdHVyZQ`;
const OPAQUE = "synthetic-opaque-credential-0123456789";
const leaks = (line: string) => line.includes(JWT) || line.includes(OPAQUE) || /eyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\./.test(line);

const sink = () => {
  const lines: string[] = [];
  const stream = new Writable({ write(chunk, _enc, done) { lines.push(String(chunk)); done(); } });
  return { lines, stream };
};

describe("redactUrl", () => {
  it("removes credential query parameters and keeps the rest", () => {
    const out = redactUrl(`/data?id=abc&access_token=${OPAQUE}&origin=https%3A%2F%2Fconsole.example`);
    expect(out).toBe(`/data?id=abc&access_token=${REDACTED}&origin=https%3A%2F%2Fconsole.example`);
  });

  it("removes a credential first in the query, last, and in a fragment", () => {
    expect(redactUrl(`https://x.example/form?access_token=${OPAQUE}`)).toBe(`https://x.example/form?access_token=${REDACTED}`);
    expect(redactUrl(`https://x.example/cb#id_token=${JWT}&state=s1`)).toBe(`https://x.example/cb#id_token=${REDACTED}&state=s1`);
    expect(redactUrl(`/v?token=${OPAQUE};x=1`)).toBe(`/v?token=${REDACTED};x=1`);
  });

  it("removes a credential inside a URL carried in another URL's parameter (once and twice encoded)", () => {
    const inner = `https://api.example/data?id=t1&access_token=${OPAQUE}&generations=%40L0013%3Dc5d-1`;
    const once = `/form?id=t1&url=${encodeURIComponent(inner)}`;
    const twice = `/r?next=${encodeURIComponent(once)}`;
    for (const url of [once, twice]) {
      const out = redactUrl(url);
      expect(leaks(out)).toBe(false);
      expect(out).toContain("id%3Dt1");
    }
    expect(redactUrl(once)).toContain(`access_token%3D${REDACTED}%26generations`);
  });

  it("is case-insensitive in the name and leaves look-alike names alone", () => {
    expect(redactUrl(`/a?Access_Token=${OPAQUE}`)).toBe(`/a?Access_Token=${REDACTED}`);
    expect(redactUrl("/a?tokenizer=on&my_token_count=3")).toBe("/a?tokenizer=on&my_token_count=3");
  });
});

describe("redactText", () => {
  it("removes JWT-shaped strings and Bearer credentials anywhere", () => {
    const out = redactText(`verify failed for ${JWT} with header Authorization: Bearer ${OPAQUE}`);
    expect(leaks(out)).toBe(false);
    expect(out).toContain(`Bearer ${REDACTED}`);
  });

  it("is empty for nothing", () => {
    expect(redactText(undefined)).toBe("");
    expect(redactText(null)).toBe("");
  });
});

describe("redactError", () => {
  it("keeps the message and stack, without the credential", () => {
    const err = Object.assign(new Error(`request to https://l0187.example/form?access_token=${OPAQUE} failed`), { url: `https://a.example/?id_token=${JWT}`, status: 502 });
    const out = redactError(err);
    expect(leaks(out)).toBe(false);
    expect(out).toMatch(/^Error: request to https:\/\/l0187\.example\/form\?access_token=\[redacted\] failed/);
    expect(out).toContain("\"status\":502");
    expect(out).toContain("at ");
  });

  it("handles a thrown non-Error", () => {
    expect(leaks(redactError({ detail: `Bearer ${OPAQUE}` }))).toBe(false);
    expect(leaks(redactError(`token=${OPAQUE}`))).toBe(false);
  });
});

describe("accessLog", () => {
  const app = (format: "combined" | "dev", stream: Writable) => {
    const a = express();
    a.use(accessLog(format, { stream }));
    a.get("/data", (_req, res) => { res.status(400).json({}); });
    a.get("/form", (_req, res) => { res.redirect(`https://l0187.example/form?access_token=${OPAQUE}`); });
    return a;
  };

  it("writes morgan's combined line with the URL and referrer redacted", async () => {
    const { lines, stream } = sink();
    await request(app("combined", stream))
      .get(`/data?id=probe&access_token=${OPAQUE}`)
      .set("Referer", `https://console.example/items?access_token=${JWT}`)
      .set("User-Agent", "synthetic-agent");
    expect(lines).toHaveLength(1);
    expect(leaks(lines[0])).toBe(false);
    expect(lines[0]).toMatch(new RegExp(`"GET /data\\?id=probe&access_token=\\[redacted\\] HTTP/1\\.1" 400 \\d+ "https://console\\.example/items\\?access_token=\\[redacted\\]" "synthetic-agent"`));
  });

  it("redacts the request line of a redirect, whose Location it never logs", async () => {
    const { lines, stream } = sink();
    const res = await request(app("dev", stream)).get(`/form?id=t1&access_token=${OPAQUE}`);
    expect(res.status).toBe(302);
    expect(lines).toHaveLength(1);
    expect(leaks(lines[0])).toBe(false);
    expect(lines[0]).toMatch(/^GET \/form\?id=t1&access_token=\[redacted\] 302 /);
  });
});

describe("createHttpApp and errorHandler", () => {
  it("createHttpApp's access log redacts the request URL", async () => {
    const logged: string[] = [];
    const out = jest.spyOn(process.stdout, "write").mockImplementation((chunk: any) => { logged.push(String(chunk)); return true; });
    try {
      const app = createHttpApp(a => {
        a.get("/data", (_req, res) => { res.status(404).json({}); });
      });
      await request(app).get(`/data?id=x&access_token=${OPAQUE}`);
    } finally {
      out.mockRestore();
    }
    expect(logged.some(l => l.includes("access_token=[redacted]"))).toBe(true);
    expect(logged.some(leaks)).toBe(false);
  });

  it("errorHandler logs an error after the response started without the credential", () => {
    const logged: string[] = [];
    const err = jest.spyOn(console, "error").mockImplementation((...args: unknown[]) => { logged.push(args.map(String).join(" ")); });
    try {
      errorHandler(new Error(`upstream https://u.example/x?access_token=${OPAQUE} reset; ${JWT}`), {} as any, { headersSent: true } as any, () => {});
    } finally {
      err.mockRestore();
    }
    expect(logged).toHaveLength(1);
    expect(logged[0]).toContain("access_token=[redacted]");
    expect(leaks(logged[0])).toBe(false);
  });
});
