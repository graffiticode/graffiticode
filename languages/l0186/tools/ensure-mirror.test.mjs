import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { staleReason, versionOnDisk } from "./ensure-mirror.mjs";

const lock = {
  "": { name: "core" },
  "node_modules/@graffiticode/parser": { version: "1.11.2" },
  "node_modules/@graffiticode/l0000": { version: "0.10.2" },
  "node_modules/@rolldown/binding-android-arm64": { version: "1.5.1", optional: true },
};
const required = ["@graffiticode/parser", "@graffiticode/l0000"];
const onDisk = (versions) => (k) => versions[k] ?? null;
const current = {
  "node_modules/@graffiticode/parser": "1.11.2",
  "node_modules/@graffiticode/l0000": "0.10.2",
};

test("a current install is left alone; other platforms' optional packages are not needed", () => {
  assert.equal(staleReason(lock, onDisk(current), required), null);
});

test("a missing package, a wrong version or no lockfile is stale", () => {
  assert.equal(staleReason(null, onDisk(current), required), "no package-lock.json");
  assert.match(staleReason(lock, onDisk({}), required), /parser missing/);
  assert.match(
    staleReason(
      lock,
      onDisk({ ...current, "node_modules/@graffiticode/parser": "1.11.1" }),
      required,
    ),
    /1\.11\.1, lockfile 1\.11\.2/,
  );
});

test("the parser and kernel must be installed even when the lockfile marks them optional", () => {
  const optional = {
    ...lock,
    "node_modules/@graffiticode/l0000": { version: "0.10.2", optional: true },
  };
  const { ["node_modules/@graffiticode/l0000"]: _, ...noKernel } = current;
  assert.match(staleReason(optional, onDisk(noKernel), required), /l0000 missing/);
  assert.match(staleReason({ "": {} }, onDisk(current), required), /parser not in the lockfile/);
});

test("a parser directory removed behind npm's hidden lockfile is stale", () => {
  // The hidden lockfile still lists the parser, but its directory is gone: only the manifest on
  // disk tells.
  const dir = mkdtempSync(join(tmpdir(), "ensure-mirror-"));
  try {
    for (const [k, version] of Object.entries(current)) {
      mkdirSync(join(dir, k), { recursive: true });
      writeFileSync(join(dir, k, "package.json"), JSON.stringify({ version }));
    }
    writeFileSync(
      join(dir, "node_modules/.package-lock.json"),
      JSON.stringify({ packages: Object.fromEntries(Object.entries(lock).filter(([k]) => k)) }),
    );
    rmSync(join(dir, "node_modules/@graffiticode/parser"), { recursive: true });
    assert.equal(staleReason(lock, versionOnDisk(dir), required).includes("parser missing"), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
