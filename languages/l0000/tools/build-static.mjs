// SPDX-License-Identifier: MIT
//
// Emits L0000's public spec assets into a directory, from the spec alone: no compiler is imported,
// so the Rust release image builds them without the TypeScript mirror (docs/mirror-release-
// isolation-plan.md). The Rust server serves /lexicon.json from the lexicon in its binary, so no
// lexicon.json is written here.
//
// L0000's spec stays in packages/core/spec, unlike the other languages' (spec/ at the language
// root): it ships in the published kernel, @graffiticode/l0000, whose "./spec/*" export every
// dialect's static build reads its parent instructions from. This reads those files as source;
// it does not install or build the package.
//   - spec.html          spec.md through spec-md
//   - language-info.json language-info.json with authoring_guide from usage-guide's Overview
//   - instructions.md, usage-guide.md, scope.json, schema.json, template.gc, verbatim
//
//   node tools/build-static.mjs <out dir>
import { createRequire } from "module";
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "fs";
import { dirname, join } from "path";
import { fileURLToPath } from "url";

const require = createRequire(import.meta.url);
const specMarkdown = require("spec-md");
const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const specDir = join(root, "packages/core/spec");
const outDir = process.argv[2];
if (!outDir) {
  console.error("usage: node tools/build-static.mjs <out dir>");
  process.exit(2);
}
// Wipe and repopulate, so an asset that stops being emitted cannot linger.
rmSync(outDir, { recursive: true, force: true });
mkdirSync(outDir, { recursive: true });

writeFileSync(join(outDir, "spec.html"), await Promise.resolve(specMarkdown.html(join(specDir, "spec.md"))));

for (const f of ["instructions.md", "usage-guide.md", "scope.json", "schema.json", "template.gc"]) {
  const src = join(specDir, f);
  if (existsSync(src)) copyFileSync(src, join(outDir, f));
}

const usageGuide = readFileSync(join(specDir, "usage-guide.md"), "utf-8");
const overview = usageGuide.match(/^##\s+Overview\s*\n([\s\S]*?)(?=^##\s)/m);
if (!overview) {
  console.error("build-static: packages/core/spec/usage-guide.md is missing a '## Overview' section.");
  process.exit(1);
}
const authoringGuide = overview[1].trim();
if (authoringGuide.length < 100) {
  console.error(
    `build-static: extracted Overview is ${authoringGuide.length} chars (min 100). ` +
      "Expand the '## Overview' section of packages/core/spec/usage-guide.md.",
  );
  process.exit(1);
}
const envelope = JSON.parse(readFileSync(join(specDir, "language-info.json"), "utf-8"));
if ("authoring_guide" in envelope) {
  console.error(
    "build-static: packages/core/spec/language-info.json must not contain 'authoring_guide'; " +
      "it is build-injected from the usage guide's Overview.",
  );
  process.exit(1);
}
writeFileSync(join(outDir, "language-info.json"), `${JSON.stringify({ ...envelope, authoring_guide: authoringGuide }, null, 2)}\n`);
console.log(`build-static: wrote ${outDir}`);
