// No service logs a request URL or an error unredacted (common/src/redact.ts).
// 2026-12-04: the api's access log wrote `GET /data?…&access_token=<token>`
// for every 4xx, and its HTTPS redirect line wrote the whole request URL.
// The behaviour is tested in common/src/redact.spec.ts with synthetic tokens;
// this holds every service's source to using it.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

const root = new URL("../../", import.meta.url).pathname;
const PACKAGES = ["api", "auth", "common", "auth-client", "policy", "broker", "deploy"];
const sources = () => {
  const out = [];
  const walk = dir => {
    for (const name of readdirSync(dir)) {
      const p = path.join(dir, name);
      if (statSync(p).isDirectory()) {
        if (!["node_modules", "dist", ".compiled-test", "testing"].includes(name)) walk(p);
      } else if (/\.(js|ts)$/.test(name) && !/\.(spec|test)\.(js|ts)$/.test(name) && !name.endsWith(".d.ts")) {
        out.push(p);
      }
    }
  };
  for (const pkg of PACKAGES) {
    const src = path.join(root, "packages", pkg, "src");
    try { walk(src); } catch { /* a package without src */ }
  }
  return out;
};
const rel = p => path.relative(root, p);
const lines = file => readFileSync(file, "utf8").split("\n").map((text, i) => ({ file: rel(file), line: i + 1, text }));
// Code lines only: a comment may describe what a line would have logged.
const all = () => sources().flatMap(lines).filter(l => !/^\s*(\/\/|\*|\/\*)/.test(l.text));

test("access logs go through accessLog, never morgan directly", () => {
  const raw = all().filter(l => /\bmorgan\s*\(/.test(l.text) && !l.file.endsWith("common/src/redact.ts"));
  assert.deepEqual(raw.map(l => `${l.file}:${l.line}`), []);
});

test("an error object is never logged raw", () => {
  const raw = all().filter(l => /console\.(error|warn|log)\(\s*(err|error|e|x)(\.stack)?\s*\)/.test(l.text));
  assert.deepEqual(raw.map(l => `${l.file}:${l.line}`), []);
});

test("a log line naming a request URL redacts it", () => {
  const raw = all().filter(l => /(console\.(log|error|warn|info)|\blog)\(.*\b(req\.(url|originalUrl)|formUrl|location|redirectUrl)\b/.test(l.text) && !/redact(Url|Text)\(/.test(l.text));
  assert.deepEqual(raw.map(l => `${l.file}:${l.line}`), []);
});

test("the guard sees the api's app and common's http (it is not vacuous)", () => {
  const files = sources().map(rel);
  assert.ok(files.includes("packages/api/src/app.js"));
  assert.ok(files.includes("packages/common/src/http.ts"));
  const app = readFileSync(path.join(root, "packages/api/src/app.js"), "utf8");
  assert.match(app, /accessLog\("combined"/);
  assert.match(app, /redactUrl\(req\.url\)/);
  assert.match(app, /console\.error\(redactError\(err\)\)/);
});
