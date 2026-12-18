import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "../src/config.js";

const cli = fileURLToPath(new URL("../src/cli.js", import.meta.url));
const commands = [
  { name: "complete", args: ["complete", "auth", "--release", "review-r1"] },
  { name: "lock clear", args: ["lock", "clear", "--holder", "release:auth:review-r1", "--reason", "review"] },
];

for (const command of commands) {
  test(`${command.name} rejects unsupported --plan instead of executing`, () => {
    assert.throws(() => parseArgs([...command.args, "--plan"]), /--plan is not supported for complete or lock clear/);
  });

  test(`${command.name} CLI rejects --plan before reading config or accessing cloud state`, () => {
    const missing = path.join(os.tmpdir(), `gc-missing-plan-config-${randomUUID()}.json`);
    const run = spawnSync(process.execPath, [cli, ...command.args, "--plan", "--config", missing], { encoding: "utf8" });
    assert.notEqual(run.status, 0);
    const output = String(run.stdout ?? "") + String(run.stderr ?? "");
    assert.match(output, /--plan is not supported for complete or lock clear/);
    assert.doesNotMatch(output, /ENOENT/);
  });
}
