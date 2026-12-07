// C7 synthetic parity (docs/c7-l0000-interpreter-plan.md): a local l0000r, /compile vs
// /compile {form: "model"} + /interpret in evaluate and present, over generated data tasks and
// authored DATA programs, against bare, list, scalar, null and envelope inputs.
//   (cd languages/l0000 && cargo build --release -p l0000r-server)
//   PORT=50123 AUTH_URL=http://127.0.0.1:9 GRAFFITICODE_API_URL=http://127.0.0.1:9 languages/l0000/target/release/l0000r &
//   node docs/evidence/c7-plan/parity.mjs out.json
import { readFileSync } from "node:fs";
const { parser } = await import("../../../node_modules/@graffiticode/parser/src/index.js");
const lexicon = JSON.parse(readFileSync(new URL("../../../languages/l0000/crates/core/src/lexicon.json", import.meta.url), "utf8"));
const URL_ = "http://127.0.0.1:50123";
const post = async (path, body) => { const r = await fetch(URL_ + path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }); return { status: r.status, text: await r.text() }; };
const strip = t => { try { const j = JSON.parse(t); for (const k of ["revision", "cache", "expiresAt"]) delete j[k]; return JSON.stringify(j); } catch { return t; } };
const dataTask = d => ({ 1: { elts: [typeof d === "string" ? d : JSON.stringify(d)], tag: "STR" }, 2: { elts: [1], tag: "JSON" }, root: 2 });
const literals = ['{}', '{"a":1}', '{"b":1,"a":2}', '{"n":0.1,"big":12345678901234567890,"e":1e21,"neg":-0,"f":1.0,"tiny":5e-324}',
  '{"u":"é😀\\u0000\\n"}', '[1,"x",null,true,{"k":[]}]', '{"a":1,"a":2}', '"just a string"', '42', 'null', '{"deep":{"x":{"y":{"z":[1,2,{"w":3}]}}}}', '{bad json'];
const sources = ["data {}..", "data {a: 1 b: 2}..", "get \"a\" data {a: 0}..", "data use \"0179\"..", "json \"{oops\"..", "{x: data {}}.."];
const inputs = [{}, { a: 9 }, { c: 3 }, [7, 8], 5, "s", null, { data: { a: 9 }, errors: [] }, { data: null, errors: [{ message: "upstream failed" }] }];
const programs = [
  ...literals.map(l => ({ name: `dataTask ${l.slice(0, 40)}`, code: dataTask(l), literal: l })),
  ...await Promise.all(sources.map(async s => ({ name: s, code: await parser.parse(0, s, structuredClone(lexicon)) }))),
];
const rows = []; let mism = 0, identityMism = 0;
for (const p of programs) {
  const m = await post("/compile", { code: p.code, data: {}, form: "model" });
  const mj = JSON.parse(m.text);
  for (const input of inputs) {
    const c = await post("/compile", { code: p.code, data: input });
    const out = { program: p.name, input: JSON.stringify(input), compile: strip(c.text), compileCache: JSON.parse(c.text).cache ?? null, kind: mj.model?.kind ?? (mj.errors ? "no-model" : "?") };
    for (const mode of ["evaluate", "present"]) {
      if (!mj.model) { out[mode] = "(no model)"; continue; }
      const i = await post("/interpret", { model: mj.model, input, mode });
      out[mode] = strip(i.text); out[mode + "Cache"] = JSON.parse(i.text).cache ?? null;
      if (strip(i.text) !== strip(c.text)) mism++;
    }
    if (p.literal && JSON.stringify(input) === "{}") {
      let id; try { id = JSON.stringify({ data: JSON.parse(p.literal) }); } catch { id = "(JSON.parse throws)"; }
      out.jsonParseIdentity = id; const cd = (() => { try { return JSON.stringify({ data: JSON.parse(c.text).data }); } catch { return "?"; } })();
      out.identityEqual = id === cd; if (!out.identityEqual) identityMism++;
    }
    rows.push(out);
  }
}
const { writeFileSync } = await import("node:fs");
writeFileSync(process.argv[2], JSON.stringify(rows, null, 1));
console.log("programs", programs.length, "inputs", inputs.length, "comparisons", rows.length * 2, "compile/interpret mismatches", mism);
console.log("model kinds", [...new Set(rows.map(r => r.program + " => " + r.kind))].length && Object.entries(rows.reduce((a, r) => (a[r.kind] = (a[r.kind] ?? 0) + 1, a), {})));
console.log("data-task literal vs JSON.parse identity mismatches", identityMism);
for (const r of rows.filter(r => r.identityEqual === false)) console.log("  ", r.program, "\n     l0000r:", r.compile.slice(0, 160), "\n     JSON.parse:", r.jsonParseIdentity.slice(0, 160));
