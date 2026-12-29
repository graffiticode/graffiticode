// Every refusal reason Policy, Broker and api can emit has a failure category
// (@graffiticode/common/failures, spec FAIL-01). Scans their sources for each
// form a reason takes there, so a new reason without a category fails here
// instead of reaching callers as `unavailable`.
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { REASON_CATEGORIES, FAILURE_CATEGORIES, classify } from "@graffiticode/common/failures";

const sources = dir => readdirSync(new URL(`../../packages/${dir}/src/`, import.meta.url), { recursive: true })
  .filter(f => /\.[jt]s$/.test(f) && !/\.(spec|test)\.[jt]s$/.test(f) && !/(^|\/)(test|__tests__)\//.test(f))
  .map(f => ({ file: `${dir}/src/${f}`, text: readFileSync(new URL(`../../packages/${dir}/src/${f}`, import.meta.url), "utf8") }));

// The forms a refusal reason takes in Policy and Broker.
const FORMS = [
  /\bdeny\("([a-z0-9-]+)"/g, // policy: deny("reason", record)
  /\brefuse\("([a-z0-9-]+)"/g, // broker: refuse("reason", status)
  /\brefusal: "([a-z0-9-]+)"/g, // policy: { refusal: "reason" }
  /\bnew (?:BrokerRefused|PolicyDenied|AuthorizationDenied|AdmissionRefused)\("([a-z0-9-]+)"/g,
  /\bnew ReceiptReadRefused\("([a-z0-9-]+)"/g, // broker: receipt reads (B5)
  /\breason: "([a-z0-9-]+)"/g, // audited denials (caller-rejected, route-not-allowed-for-caller)
  /\breason = (?:[^;]*?: )?"([a-z0-9-]+)";/g, // broker: an outcome's reason (provider-rejected, …)
  /\bdeny\([^;]*?\? "([a-z0-9-]+)" : "([a-z0-9-]+)"/g, // policy: deny(expired ? "token-expired" : "bad-token", …)
  /\b(?:failedWith|failure)\([^;]*?, "([a-z0-9-]+)"(?:\)|, )/g, // api: failedWith(message, "code"), failure(message, "code"[, category, recordedState])
  /\bartifactNotStored\(\{ error: "([a-z0-9-]+)"/g, // api: artifactNotStored({ error: "code", … })
  /\brefuseChain\([^;]*?, "([a-z0-9-]+)"/g, // api: refuseChain(message, "code", stage?) (chain admission, W4)
  /\bnew CommandRefused\("([a-z0-9-]+)"/g, // policy: command records (B5)
  /\bnew SaveHeadRefused\("([a-z0-9-]+)"/g, // policy: save heads (M1/W6)
  /\bnew NotWritten\("([a-z0-9-]+)"/g, // broker: a write that wrote nothing, with its reason (C5, gcs.js)
  /\brefused\(res, [^;]*?"([a-z0-9-]+)"(?: : "([a-z0-9-]+)")?\);/g, // api: refused(res, status, "reason") (/command, B5)
  /\bconst [A-Z_]+_REASON = "([a-z0-9-]+)";/g, // api: a named fallback reason (PREFLIGHT_REFUSED_REASON, error handling 1c)
  /\bstateRefusal\("([a-z0-9-]+)"/g, // api: an instance-state refusal (instance-state.js, form-state Phase 3)
];
// Reasons returned from a function rather than in one of the forms above.
const RETURNED = {
  liveRefusal: /return "([a-z0-9-]+)";/g,
  provenanceRefusal: /return "([a-z0-9-]+)";/g,
  authorizationReason: /return "([a-z0-9-]+)";/g,
  // Contract v2 (W4): mint's and authorize-execution's plan checks.
  contractRefusalFor: /(?:return|\?) "([a-z0-9-]+)"/g,
  // Commands (B5): an owner request's refusal, and a payload's problem.
  ownerRefusal: /return "([a-z0-9-]+)";/g,
  requestProblem: /return "([a-z0-9-]+)";/g,
  // Repairs (B6): the eligibility gates.
  repairGate: /return "([a-z0-9-]+)";/g,
};

// Strings the forms also match that aren't refusals: audit annotations of an
// allowed or recorded outcome.
const NOT_REFUSALS = new Set(["canary-during-maintenance", "system-preview", "publication", "outcome-not-recorded", "unclassified-reason", "new", "reused",
  // A preview grant's issue audit (policy.ts issuePreviewGrant), an allowed outcome.
  "issued",
  // Reconciliation's findings, on allowed outcomes (WRITE-02, W5).
  "applied", "unresolved", "no-evidence", "evidence-format-unknown", "read-failed", "resolution-conflict",
  // C5d: a staging refusal's receipt, final and never read (decision 5).
  "refused",
  // Commands (B5): a key the legacy path holds, and a lease taken over.
  "legacy-key", "takeover",
  // Repairs (B6): a repair admitted, and a verdict recorded in the ledger.
  "repair", "reconciled",
  // Save heads (M1/W6): an execution reference validated for a save.
  "validated",
  // The unsettled answer (M1/W6, #596 §4): reasons on an allowed read, a state, never a refusal.
  "legacy-unsettled", "legacy-no-settlement-record", "command-settled",
  // GET /model (console plan B): a completed inspection that has no model to show, a 200 with
  // available: false. Nothing was refused; a request that fails is an error envelope.
  "model-inspection-unsupported",
  // GET /state/eligibility (form-state Phase 3): a chain the caller can't read, answered as a
  // 200 with eligible: false, like one that isn't there. Nothing was refused.
  "not-found"]);

const functionBody = (text, name) => {
  const start = text.search(new RegExp(`const ${name} = `));
  if (start < 0) return "";
  const end = text.indexOf("\n  };", start) >= 0 ? text.indexOf("\n  };", start) : text.indexOf("\n};", start);
  return text.slice(start, end < 0 ? undefined : end);
};

const emitted = () => {
  const found = new Map();
  const add = (reason, file) => { if (!NOT_REFUSALS.has(reason)) found.set(reason, [...(found.get(reason) ?? []), file]); };
  for (const { file, text } of [...sources("policy"), ...sources("broker"), ...sources("api")]) {
    for (const form of FORMS) {
      for (const m of text.matchAll(form)) for (const reason of m.slice(1)) if (reason) add(reason, file);
    }
    for (const [name, form] of Object.entries(RETURNED)) {
      for (const m of functionBody(text, name).matchAll(form)) add(m[1], file);
    }
    // MAINTENANCE and other reason constants.
    for (const m of text.matchAll(/export const [A-Z_]+ = "([a-z-]+)";/g)) if (/maintenance/.test(m[1])) add(m[1], file);
  }
  return found;
};

test("every refusal reason Policy, Broker and api emit has a category", () => {
  const found = emitted();
  assert.ok(found.size > 40, `found only ${found.size} reasons: the scan is broken`);
  const missing = [...found].filter(([reason]) => !REASON_CATEGORIES[reason]).map(([reason, files]) => `${reason} (${[...new Set(files)].join(", ")})`);
  assert.deepEqual(missing, [], `unclassified reasons:\n  ${missing.join("\n  ")}`);
});

test("a reason registered for another repository isn't also emitted here", () => {
  const found = emitted();
  for (const reason of EMITTED_ELSEWHERE) {
    assert.ok(REASON_CATEGORIES[reason], `${reason} is registered`);
    assert.ok(!found.has(reason), `${reason} is emitted here now: remove it from EMITTED_ELSEWHERE`);
  }
});

test("every category in the table is one of the five", () => {
  for (const [reason, category] of Object.entries(REASON_CATEGORIES)) assert.ok(FAILURE_CATEGORIES.includes(category), `${reason}: ${category}`);
});

// Reasons registered for another repository's emitters, which this scan can't
// read: graffiticode-app's generation jobs (error handling step 4, owner
// decision 4; app packages/core/src/lib/generation-reasons.ts maps its codes
// to these). Each is still registered, categorized and fixture-tested here.
const EMITTED_ELSEWHERE = new Set(["credentials-refused", "generation-failed", "compiler-output-invalid", "verification-failed", "out-of-scope"]);

// Instance-state reasons (docs/form-state-and-instances.md), emitted by the language servers
// (the Rust kernel and its dialects), which this scan doesn't read, and relayed by the api
// with their category. Each must appear as a literal in a language crate (checked below), or
// be registered ahead of its emitter: the form-state plan's kernel phase registers the
// reasons its later phases emit (L0179's fold, the api's /state routes). An api emitter
// takes its reason out of this set once the scan reads it.
// L0179's fold alone emits these two; the api relays them (instance-state.js saveRefusal).
const EMITTED_BY_LANGUAGES = new Set(["change-refused", "derived-refused"]);
// Registered ahead of their emitters: none now.
const REGISTERED_AHEAD = new Set();

// Every language crate's Rust source (languages/<lang>/crates/<crate>/src), and nothing else.
const rustSources = () => {
  const root = new URL("../../languages/", import.meta.url);
  if (!existsSync(root)) return "";
  const texts = [];
  for (const lang of readdirSync(root)) {
    const crates = new URL(`${lang}/crates/`, root);
    if (!existsSync(crates)) continue;
    for (const crate of readdirSync(crates)) {
      const src = new URL(`${crate}/src/`, crates);
      if (!existsSync(src)) continue;
      for (const f of readdirSync(src, { recursive: true })) {
        if (String(f).endsWith(".rs")) texts.push(readFileSync(new URL(String(f), src), "utf8"));
      }
    }
  }
  return texts.join("\n");
};

test("a reason the language servers emit is registered, and a language crate emits it", () => {
  const found = emitted();
  const rust = rustSources();
  for (const reason of EMITTED_BY_LANGUAGES) {
    assert.ok(REASON_CATEGORIES[reason], `${reason} is registered`);
    assert.ok(!found.has(reason), `${reason} is emitted in a form this scan reads now: remove it from EMITTED_BY_LANGUAGES`);
    if (!REGISTERED_AHEAD.has(reason)) assert.ok(rust.includes(`"${reason}"`), `${reason} appears in no language crate`);
  }
  for (const reason of REGISTERED_AHEAD) {
    assert.ok(EMITTED_BY_LANGUAGES.has(reason), `${reason} is in EMITTED_BY_LANGUAGES`);
  }
});

// Reasons this code no longer emits that a release it may still roll back to
// does, so every consumer keeps classifying them. `item-scope-unavailable`:
// Policy refused item work outside Graffiticode until Broker's I2b; a Policy
// rolled back below the slice that lifted it (still above its
// I-installations-2 floor) emits it again.
const RETIRED_STILL_CLASSIFIED = new Set(["item-scope-unavailable"]);

test("a retired reason is still registered and no longer emitted here", () => {
  const found = emitted();
  for (const reason of RETIRED_STILL_CLASSIFIED) {
    assert.ok(REASON_CATEGORIES[reason], `${reason} is registered`);
    assert.ok(!found.has(reason), `${reason} is emitted here again: remove it from RETIRED_STILL_CLASSIFIED`);
  }
});

test("the table has no stale reasons the code no longer emits", () => {
  const found = emitted();
  // Reasons only reached through a wrapper or a constant the scan reads.
  const stale = Object.keys(REASON_CATEGORIES).filter(r => !found.has(r) && !EMITTED_ELSEWHERE.has(r) && !RETIRED_STILL_CLASSIFIED.has(r) && !EMITTED_BY_LANGUAGES.has(r));
  assert.deepEqual(stale, [], `reasons in the table that nothing emits: ${stale.join(", ")}`);
});

test("system preview signing limits are busy, not denied: unavailable", () => {
  const found = emitted();
  // Policy's mint bucket and Broker's per-session slots.
  assert.ok(found.get("rate-limited")?.some(f => f.startsWith("policy/")), "rate-limited is emitted by Policy");
  assert.ok(found.get("session-exhausted")?.some(f => f.startsWith("broker/")), "session-exhausted is emitted by Broker");
  for (const reason of ["rate-limited", "session-exhausted"]) assert.deepEqual(classify(reason), { category: "unavailable", classified: true });
  assert.equal(classify("authorization-denied:rate-limited").category, "unavailable");
  // A system-session token without `sexp` is the existing bad-token.
  assert.equal(classify("bad-token").category, "authentication");
});

test("wrapped reasons classify as the reason they wrap", () => {
  assert.equal(classify("authorization-denied:token-expired").category, "authentication");
  assert.equal(classify("authorization-denied:maintenance").category, "unavailable");
  assert.equal(classify("authorization-denied:not-granted").category, "permission");
  assert.deepEqual(classify("authorization-denied:something-new"), { category: "unavailable", classified: false });
});
