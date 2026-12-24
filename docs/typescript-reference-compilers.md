# TypeScript reference compilers for differential testing

Status: accepted policy (owner decision, 2026-12-22, #539). Rust is the production compiler; TypeScript mirrors serve only development and testing. This note sets policy; implementation is tracked in #647, and nothing here changes a deployment.

## Decision (2026-12-22)

- **Every language keeps a TypeScript compiler as a test mirror of its Rust implementation.** That is L0000 and every language derived from it, L0176, and L0187. None is removed.
- **Rust is the production compiler for all of them.** L0000 and every L0000-derived language serve production from Rust; no TypeScript compiler serves production traffic. No TypeScript service is deployed: `l0000` and `l0176`, the last two, were retired on 2026-12-22 once the plans that pinned their revisions no longer did (A7, #658).
- **Interpreter plan A6 is deprecated.** A6 (removing a switched language's TypeScript compiler and server source) predates this goal. No further language goes through it. Work already done under A6 that decoupled Rust from the TypeScript stays: static assets built from `spec/` without importing the compiler, and the frozen, provenance-recorded conformance fixtures. Those fixtures remain reviewed expectations; a mirror never regenerates them.
- **L0184's TypeScript compiler is restored** from its pre-A6 source (removed in #258, 2026-11-03) and brought up to the current language: every change since then made in Rust only must be implemented in it from the specification and checked against the frozen fixtures, never translated from the Rust evaluator.
- **L0187 gets a TypeScript compiler**, written from its specification and `FIGJAM_V1` contract as an independent implementation, under the rules below. Done for every stage but layout and routing (phases 1–5, #654, #669, #671, #672, #673; 2026-12-24): evaluation, the semantic board, measurement and sizing, and an independent validator that judges every board the current Rust compiles from the conformance corpus (the test programs and documented programs). Layout and routing stay Rust-only: phase 7 (the plan's option B) is deferred (owner decision, 2026-12-24). See `languages/l0187/CLAUDE.md` and `languages/l0187/crates/core/tests/conformance/PROVENANCE.md`.
- **A mirror is a test dependency only.** Rust builds, static assets, releases and deploy scripts must not depend on it. It is not deployed, and no `lNNNN` TypeScript service is rebuilt from it.
- **The pilot below calibrates the differential harness, not whether mirrors exist.** If its targets are missed, the harness (corpus size, CI placement, normalization) is changed; the mirrors stay.

## Rationale and scope

An independent implementation can expose semantic regressions that unit tests and frozen snapshots miss. TypeScript and Rust differ in coercion, numbers, missing values, iteration and error handling, making their disagreements useful evidence. Agents reduce the cost of maintaining both, but review, dependencies and CI still cost time.

Keep a small, readable TypeScript compiler core for each participating language, without maintaining a second production service. This does not retire shared TypeScript views or tooling. Existing conformance generators, such as [L0000's](../languages/l0000/crates/core/tests/conformance/generate.mjs), already record TypeScript results for Rust tests. Some dialects, including [L0184](../languages/l0184/crates/core/tests/conformance/PROVENANCE.md), instead retain frozen fixtures after removing TypeScript. Under the 2026-12-22 decision those dialects get a mirror again: L0184's is restored and L0187's is written new. Historical service pins remain outside this policy.

## Authority and conformance

The versioned language specification and reviewed conformance suite define correctness. Neither compiler is the oracle, and agreement alone does not prove correctness. Resolve ambiguities in the specification before changing either implementation.

Each semantic change includes a specification update where needed, independently justified expected results, and valid, invalid and boundary cases. Keep historical fixture provenance. Compiler-generated snapshots are evidence to review, never automatically accepted truth; do not regenerate expectations merely to make a failure pass. A mismatch becomes a minimized regression case and a fix to whichever implementation violates the contract, possibly both.

## Comparison contract

Run both compilers on identical programs, upstream data, schemas and configuration. Compare canonical semantic models, including defaults, references and contractually observable diagnostics. Normalize only explicitly unordered object keys and declared nonsemantic metadata; preserve array order, types, tags, missing/null/undefined distinctions and numeric semantics. Any numeric tolerance must come from the specification.

For interpreter languages, compare evaluated models with direct compilation using identical input, and compare model structure wherever it is contractual. Check dynamic metadata separately. Retain exact serialization, digest, signature and protocol assertions where bytes matter; semantic comparison supplements existing byte-level conformance tests. Timeouts, crashes and unexpected errors fail independently, even when both implementations fail alike.

## Deterministic, side-effect-free execution

Prefer in-process compiler cores with no credentials or live network. Inject fixed clocks, seeded randomness, deterministic IDs and fixture-backed schema, fetch, storage and broker adapters. Record and compare intended operations without executing writes. Keep live integration tests separate.

Use specification examples, reviewed regressions, edge cases, seeded property-based generation and metamorphic properties. Save seeds, inputs, revisions and model diffs; minimize failures for replay. Shared ASTs isolate evaluator differences but leave parser bugs shared, so retain source-to-model and parser conformance checks too.

## Agent-assisted maintenance and independence

Implement each language change from the same specification and acceptance cases in both cores. Agents may maintain vocabulary, adapters and tests, but must not mechanically translate one evaluator into the other or copy its outputs into expectations. Share declarative contracts and test inputs, not semantic evaluation code. Review reasoning and expected outcomes independently; a separate agent run alone does not establish independence. Keep TypeScript simple rather than matching Rust's optimizations or internal architecture.

## Proposed CI policy

- Required on relevant pull requests: both cores' unit/conformance suites, reviewed fixtures and a bounded deterministic differential corpus. Base-kernel changes cover all participating dialects; dialect changes cover that dialect and affected dependencies. Add explicit language jobs because languages have separate builds outside the root workspaces.
- Run a larger seeded corpus nightly; retain reproducible failure artifacts and add minimized cases to the required suite. Nightly failures require triage before releasing affected semantics.
- Fail on unexplained mismatches, unexpected skips or stale mirrors. Intentional divergences require a narrow case/path allowlist with specification rationale, owner and review/removal condition. Never blanket-ignore fields or refresh snapshots automatically.

## Risks, pilot and success criteria

Risks include correlated agent mistakes, shared-parser blind spots, over-normalization, stale references and dependency/CI overhead. Independent expected results, preserved byte checks, bounded corpora and measured review effort mitigate these; Rust integration and production checks remain necessary.

Pilot L0000 and L0003's pure compiler paths for two weeks. Record mismatch classifications, seeded defects detected, CI duration, flaky runs and human review time. Proposed acceptance targets: zero unexplained mismatches or flaky runs; detect at least one deliberately seeded semantic defect in each implementation; added warm CI time below five minutes; and human maintenance below 30 minutes per language per week. Roll the differential harness out to the other languages once the evidence meets these targets. If it does not, change the harness (corpus size, CI placement, normalization) and run the pilot again; the mirrors are kept either way, and reviewed conformance cases and provenance are preserved.
