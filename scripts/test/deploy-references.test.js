import test from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

// A script that reads a language service's deploy.json entry by name
// (deploy.l0176.env…) crashes once that entry is removed, as the A7 cleanup
// removed l0000 and l0176. Every such read must name a configured service.
const root = new URL("../../", import.meta.url).pathname;
const services = JSON.parse(readFileSync(path.join(root, "deploy.json"), "utf8")).services;

function scriptFiles(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap(e => {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) return e.name === "test" || e.name === "node_modules" ? [] : scriptFiles(p);
    return /\.(m?js|ts)$/.test(e.name) ? [p] : [];
  });
}

test("every deploy.json entry a script reads by name is configured", () => {
  const reads = /\b(?:deploy|services|deployServices)(?:\.|\[["'])(l\d{4}r?)\b/g;
  const missing = [];
  for (const file of scriptFiles(path.join(root, "scripts"))) {
    for (const [, name] of readFileSync(file, "utf8").matchAll(reads)) {
      if (!services[name]) missing.push(`${path.relative(root, file)}: ${name}`);
    }
  }
  assert.deepEqual(missing, []);
});
