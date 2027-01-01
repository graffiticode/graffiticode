#!/usr/bin/env node
// Checks spec/examples.md against the repository it claims to describe.
//
// Every example (its turns included) that names graffiticode/graffiticode must say
// revision 452bf8c2, and each of its facts must hold at that revision:
//   - `<id> "<name>" at <path>:<line>`: line <line> of <path> defines <name>;
//   - a call `a → b` not marked "(inferred)": b's name appears inside a's body (from a's
//     line to the next top-level definition in its file).
// It also parses the file as the corpus seeder does (numbered entries continued by
// `**Turn N**` lines) and reports the count. It reads git, so run it in a checkout that
// has the revision: `npm run check-example-facts`.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const REPO = "graffiticode/graffiticode";
const REVISION = "452bf8c2";
const here = fileURLToPath(new URL("..", import.meta.url));
const text = readFileSync(`${here}/spec/examples.md`, "utf8");

// The seeder's parser (graffiticode-app create-items-from-prompts.ts extractExamples).
const TURN = /^\*\*Turn\s+\d+\*\*\s*(?:[—–-]\s*)?(.*)$/;
const examples = [];
let open = null;
for (const line of text.split("\n")) {
  const t = line.trim();
  const m = t.match(/^(\d+[a-z]?)\.\s+(.+)$/);
  if (m) { open = { n: m[1], turns: [m[2]] }; examples.push(open); continue; }
  if (open && TURN.test(t)) { open.turns.push(t.match(TURN)[1]); continue; }
  if (!t || t.startsWith("#")) open = null;
}

const files = new Map();
const show = (path) => {
  if (!files.has(path)) {
    try { files.set(path, execFileSync("git", ["show", `${REVISION}:${path}`], { cwd: here, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).split("\n")); }
    catch { files.set(path, null); }
  }
  return files.get(path);
};
const DEF = /^(export\s+)?(async\s+)?function\s+[A-Za-z_$]|^(export\s+)?const\s+[A-Za-z_$][\w$]*\s*=/;

const problems = [];
let real = 0, facts = 0, calls = 0;
for (const ex of examples) {
  const all = ex.turns.join("\n");
  if (!all.includes(REPO)) continue;
  real++;
  for (const r of all.matchAll(/revision "?([\w.+-]*\d[\w.+-]*)/g)) {
    if (r[1] !== REVISION) problems.push(`${ex.n}: revision ${r[1]} is not ${REVISION}`);
  }
  const defs = new Map();
  for (const f of all.matchAll(/([a-z][\w-]*) "([A-Za-z_$][\w$]*)" at ([\w./-]+):(\d+)/g)) {
    const [, id, name, path, line] = f;
    facts++;
    defs.set(id, { name, path, line: Number(line) });
    const src = show(path);
    if (!src) { problems.push(`${ex.n}: ${path} does not exist at ${REVISION}`); continue; }
    const at = src[Number(line) - 1] ?? "";
    if (!new RegExp(`\\b${name.replace(/\$/g, "\\$")}\\b`).test(at) || !DEF.test(at.trim())) {
      problems.push(`${ex.n}: ${path}:${line} does not define ${name} (${at.trim().slice(0, 60)})`);
    }
  }
  for (const c of all.matchAll(/([a-z][\w-]*) → ([a-z][\w-]*)( \(inferred\))?/g)) {
    const [, from, to, inferred] = c;
    if (inferred) continue;
    const a = defs.get(from), b = defs.get(to);
    if (!a || !b) { problems.push(`${ex.n}: call ${from} → ${to} names an id with no fact`); continue; }
    calls++;
    const src = show(a.path) ?? [];
    let end = src.length;
    for (let i = a.line; i < src.length; i++) if (DEF.test(src[i])) { end = i; break; }
    const body = src.slice(a.line, end).join("\n");
    if (!new RegExp(`\\b${b.name}\\b`).test(body)) problems.push(`${ex.n}: ${a.name} (${a.path}:${a.line}) does not call ${b.name}`);
  }
}

const turns = examples.reduce((n, e) => n + e.turns.length, 0);
console.log(`${examples.length} examples (${turns} turns, ${examples.filter((e) => e.turns.length > 1).length} conversations); ${real} name ${REPO}: ${facts} facts and ${calls} direct calls checked at ${REVISION}`);
for (const p of problems) console.log(`FAIL ${p}`);
process.exit(problems.length ? 1 : 0);
