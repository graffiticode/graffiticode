#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// Checks the package as npm ships it: `npm pack` of the built dist/, extracted into a throwaway
// consumer's own node_modules, then
//   - a strict TypeScript consumer importing Form, View, FormProps, FormComponent and
//     CompileError type-checks against the packed declarations;
//   - a negative control (a name the package doesn't export) fails with TS2305;
//   - at runtime the packed entry exports exactly Form and View, View is
//     @graffiticode/l0000-view's own, and the packed index.js is the built one.
// Run after `npm run build`:  npm run test:pack   (or: node scripts/check-packed-types.mjs [tgz])
// With a tarball argument it checks that file instead of packing (P2 uses this on the artifact).
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const pkgDir = path.resolve(here, "..");
const langDir = path.resolve(pkgDir, "..", "..");
const pkg = JSON.parse(fs.readFileSync(path.join(pkgDir, "package.json"), "utf8"));
const tsc = path.join(langDir, "node_modules", ".bin", "tsc");

const fail = (msg) => { console.error(`FAIL ${msg}`); process.exitCode = 1; };
const sha = (file) => createHash("sha256").update(fs.readFileSync(file)).digest("hex");

// Real path: on macOS the temp dir is a symlink, and resolution reports the real one.
const work = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "l0176-view-pack-")));
try {
  let tgz = process.argv[2] ? path.resolve(process.argv[2]) : null;
  if (!tgz) {
    if (!fs.existsSync(path.join(pkgDir, "dist", "index.js"))) throw new Error("no dist/: run `npm run build` first");
    const out = execFileSync("npm", ["pack", "--json", "--pack-destination", work], { cwd: pkgDir, encoding: "utf8" });
    tgz = path.join(work, JSON.parse(out)[0].filename);
  }
  console.log(`checking ${path.basename(tgz)} sha256 ${sha(tgz)}`);

  // The consumer: the packed package in its own node_modules; its dependency and peers are the
  // language's installed ones (l0000-view as locked, React), linked beside it.
  const consumer = path.join(work, "consumer");
  const target = path.join(consumer, "node_modules", ...pkg.name.split("/"));
  fs.mkdirSync(target, { recursive: true });
  execFileSync("tar", ["-xzf", tgz, "-C", target, "--strip-components=1"]);
  for (const dep of ["@graffiticode/l0000-view", "react", "react-dom", "@types/react", "@types/react-dom", "csstype"]) {
    const from = path.join(langDir, "node_modules", ...dep.split("/"));
    if (!fs.existsSync(from)) continue;
    const to = path.join(consumer, "node_modules", ...dep.split("/"));
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.symlinkSync(from, to, "dir");
  }
  fs.writeFileSync(path.join(consumer, "package.json"), JSON.stringify({ name: "consumer", private: true, type: "module" }));

  const tscArgs = (file) => ["--noEmit", "--strict", "--module", "esnext", "--moduleResolution", "bundler",
    "--target", "es2022", "--jsx", "react-jsx", "--lib", "es2022,dom", "--skipLibCheck", "false", file];

  // 1. A strict consumer of every export, values and types.
  fs.writeFileSync(path.join(consumer, "consumer.tsx"), `
import { Form, View, type FormProps, type FormComponent, type CompileError } from "${pkg.name}";
const errors: CompileError[] = [{ message: "m" }];
const props: FormProps = { state: { data: {}, errors, apply: () => {} } } as FormProps;
const asComponent: FormComponent = Form;
export const a = <Form {...props} />;
export const b = <View Form={asComponent} />;
`);
  try {
    execFileSync(tsc, tscArgs("consumer.tsx"), { cwd: consumer, encoding: "utf8", stdio: "pipe" });
    console.log("ok   strict consumer of Form, View, FormProps, FormComponent, CompileError type-checks");
  } catch (e) {
    fail(`strict consumer doesn't type-check:\n${e.stdout}${e.stderr}`);
  }

  // 2. Negative control: a name that isn't exported must be an error.
  fs.writeFileSync(path.join(consumer, "negative.ts"), `import { NotExported } from "${pkg.name}";\nvoid NotExported;\n`);
  try {
    execFileSync(tsc, tscArgs("negative.ts"), { cwd: consumer, encoding: "utf8", stdio: "pipe" });
    fail("negative control type-checked: the declarations accept anything");
  } catch (e) {
    if (/TS2305/.test(`${e.stdout}`)) console.log("ok   negative control fails with TS2305");
    else fail(`negative control failed for another reason:\n${e.stdout}${e.stderr}`);
  }

  // 3. Runtime, from the packed copy.
  const script = path.join(consumer, "runtime.mjs");
  fs.writeFileSync(script, `
const v = await import("${pkg.name}");
const base = await import("@graffiticode/l0000-view");
console.log(JSON.stringify({ exports: Object.keys(v).sort(), sameView: v.View === base.View, form: typeof v.Form,
  resolved: import.meta.resolve("${pkg.name}") }));
`);
  const got = JSON.parse(execFileSync(process.execPath, [script], { cwd: consumer, encoding: "utf8" }).trim());
  if (JSON.stringify(got.exports) !== JSON.stringify(["Form", "View"])) fail(`runtime exports ${got.exports}`);
  else if (!got.sameView) fail("runtime View isn't @graffiticode/l0000-view's View");
  else if (got.form !== "function") fail(`runtime Form is a ${got.form}`);
  else if (!got.resolved.startsWith(pathToFileURL(target).href)) fail(`resolved ${got.resolved}, not the packed copy`);
  else console.log("ok   runtime exports Form and View (the shared View), from the packed copy");

  // 4. The packed JavaScript is the built JavaScript (when checking this build).
  if (!process.argv[2]) {
    const packed = sha(path.join(target, "dist", "index.js"));
    const built = sha(path.join(pkgDir, "dist", "index.js"));
    if (packed !== built) fail("packed dist/index.js differs from the build");
    else console.log(`ok   packed dist/index.js is the build's (${packed.slice(0, 16)})`);
  }
} finally {
  fs.rmSync(work, { recursive: true, force: true });
}
if (!process.exitCode) console.log("packed-package check passed");
