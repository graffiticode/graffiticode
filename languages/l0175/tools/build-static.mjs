// SPDX-License-Identifier: MIT
//
// Emits L0175's public spec assets into a directory, from spec/ alone: no compiler is imported, so
// the Rust release image builds them without the TypeScript mirror (docs/mirror-release-isolation-
// plan.md). The Rust server serves /lexicon.json from the lexicon in its binary, so no
// lexicon.json is written here.
//   - spec.html          spec/spec.md through spec-md
//   - instructions.md    L0000's instructions (the published @graffiticode/l0000 spec) + L0175's,
//                        with the task-model table spliced in
//   - targets.json       spec/targets.json, the source of record for the per-target structure
//   - stems.md, usage-guide.md  with the task-model table spliced in
//   - language-info.json spec/language-info.json with authoring_guide from usage-guide's Overview
//   - scope.json, schema.json, template.gc, unparse-hints.json, examples.md, verbatim
//
//   node tools/build-static.mjs <out dir>
import { createRequire } from "module";
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "fs";
import { dirname, join } from "path";
import { fileURLToPath } from "url";

const require = createRequire(import.meta.url);
const specMarkdown = require("spec-md");
const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const specDir = join(root, "spec");
const outDir = process.argv[2];
if (!outDir) {
  console.error("usage: node tools/build-static.mjs <out dir>");
  process.exit(2);
}

// The per-target task-model → item-type table, generated from spec/targets.json. Spliced into the
// spec `.md` files so a doc can never carry a table the compiler contradicts (the c1-t9 "tm3 =
// EBSR" drift came from a hand-maintained table going stale).
function renderTaskModelTable(targets) {
  const maxTm = Math.max(...Object.values(targets).map((t) => Object.keys(t.taskModels).length));
  const cols = Array.from({ length: maxTm }, (_, i) => `tm${i + 1}`);
  const header = `| Target | ${cols.join(" | ")} |`;
  const sep = `|--------|${cols.map(() => "-----|").join("")}`;
  const rows = Object.entries(targets).map(([id, t]) => {
    const cells = cols.map((c) => t.taskModels[c] || "—");
    return `| \`${id}\` — ${t.label} | ${cells.join(" | ")} |`;
  });
  return [header, sep, ...rows].join("\n");
}

// Replace the body between a pair of `<!-- GENERATED:<name> START … -->` / `… END -->` markers.
// Fails if the markers are missing, so a doc that loses its generated block fails the build loudly.
function spliceGenerated(md, name, body) {
  const re = new RegExp(`(<!-- GENERATED:${name} START[^>]*-->)[\\s\\S]*?(<!-- GENERATED:${name} END -->)`);
  if (!re.test(md)) {
    console.error(`build-static: missing GENERATED:${name} markers in a spec .md`);
    process.exit(1);
  }
  return md.replace(re, `$1\n${body}\n$2`);
}

// Wipe and repopulate, so an asset that stops being emitted cannot linger.
rmSync(outDir, { recursive: true, force: true });
mkdirSync(outDir, { recursive: true });

const targetsText = readFileSync(join(specDir, "targets.json"), "utf-8");
const taskModelTable = renderTaskModelTable(JSON.parse(targetsText).targets);

writeFileSync(join(outDir, "spec.html"), await Promise.resolve(specMarkdown.html(join(specDir, "spec.md"))));

// The parent's instructions, through its published "./spec/*" export.
const parentInstructions = readFileSync(require.resolve("@graffiticode/l0000/spec/instructions.md"), "utf-8");
const ownInstructions = spliceGenerated(readFileSync(join(specDir, "instructions.md"), "utf-8"), "task-models", taskModelTable);
writeFileSync(join(outDir, "instructions.md"), `${parentInstructions}\n\n${ownInstructions}`);

// The served, machine-readable copy of the source of record (for the console RAG pipeline and
// other non-TypeScript consumers).
writeFileSync(join(outDir, "targets.json"), targetsText);

writeFileSync(
  join(outDir, "stems.md"),
  spliceGenerated(readFileSync(join(specDir, "stems.md"), "utf-8"), "task-models", taskModelTable),
);

// examples.md is the prompt list the console's corpus pipeline generates from. unparse-hints.json
// (optional) maps node tags to /* */ annotations the console's spec generator reads.
for (const f of ["scope.json", "schema.json", "template.gc", "unparse-hints.json", "examples.md"]) {
  const src = join(specDir, f);
  if (existsSync(src)) copyFileSync(src, join(outDir, f));
}

// usage-guide.md (agent-facing) gets the same table, then is served and mined for language-info's
// authoring_guide.
const usageGuide = spliceGenerated(readFileSync(join(specDir, "usage-guide.md"), "utf-8"), "task-models", taskModelTable);
writeFileSync(join(outDir, "usage-guide.md"), usageGuide);
const overview = usageGuide.match(/^##\s+Overview\s*\n([\s\S]*?)(?=^##\s)/m);
if (!overview) {
  console.error("build-static: spec/usage-guide.md is missing a '## Overview' section.");
  process.exit(1);
}
const authoringGuide = overview[1].trim();
if (authoringGuide.length < 100) {
  console.error(`build-static: extracted Overview is ${authoringGuide.length} chars (min 100).`);
  process.exit(1);
}
const envelope = JSON.parse(readFileSync(join(specDir, "language-info.json"), "utf-8"));
delete envelope.authoring_guide;
writeFileSync(join(outDir, "language-info.json"), `${JSON.stringify({ ...envelope, authoring_guide: authoringGuide }, null, 2)}\n`);
console.log(`build-static: wrote ${outDir}`);
