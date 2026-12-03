// Step 4c: a refusal's HTTP status comes from one place, common/failures
// statusFor (its reason's own status, else its category's). No api source keeps
// its own category → status table. routes/continuations.js is C4's, retired by
// graffiticode#506 and left as it is until it is deleted.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const RETIRED = new Set(["routes/continuations.js"]);

describe("status tables", () => {
  it("no api source maps categories to statuses itself", () => {
    const root = dirname(fileURLToPath(import.meta.url));
    const files = [];
    const walk = dir => {
      for (const name of readdirSync(dir)) {
        const path = join(dir, name);
        if (statSync(path).isDirectory()) walk(path);
        else if (/\.(js|ts)$/.test(name) && !/\.spec\.(js|ts)$/.test(name)) files.push(path);
      }
    };
    walk(root);
    // A table naming at least two categories with their statuses.
    const table = /(authentication|permission|malformed|conflict|unavailable)\s*:\s*\d{3}[\s\S]{0,80}(authentication|permission|malformed|conflict|unavailable)\s*:\s*\d{3}/;
    const offenders = files.map(f => relative(root, f)).filter(f => !RETIRED.has(f) && table.test(readFileSync(join(root, f), "utf8")));
    expect(offenders).toEqual([]);
  });
});
