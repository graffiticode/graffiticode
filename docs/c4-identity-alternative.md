# C4: L0182 pure draw and ordinary identity interpretation

**Status:** owner correction, 2026-12-01: L0182 uses the same ordinary identity-interpreter path as C1 languages. This replaces #506's permanent compile-only choice. The pure draw, immutable published survey sets and retirement of the stateful assignment/continuation design remain accepted. #507 implements the pure draw and #508 the read-only compatibility report; neither merge approves a release or production read. The identity-interpreter code and manifest declaration are prepared separately from activation.

**Rollout simplified (owner decision, 2026-12-03):** historical responses are not preserved. The owner accepts historical version changes, missing-survey errors and validation failures (section 3, item 7). The static preservation manifest stays empty, and preservation comparisons, revision pinning, pause records and operator tooling are no longer rollout prerequisites. What remains before the language release is normal interpreter verification and the corpus ping (section 6). This decision changes documentation only: it approves no staging, production request, release or activation.

This document supersedes the stateful design: the assignment plan, the runtime lifecycle and the continuation race review. None of its assignment, freeze, respondent-authority or continuation machinery is required for ordinary interpretation. On 2026-12-03 the owner had that design removed entirely: its documents, harnesses and code (API, kernel and console) are deleted, and remain only in git history.

## 1. Where L0182 starts

*Historical (as of 2026-12-01).* Production then routed L0182 to l0182r through the legacy adapter, under `COMPILE_GENERATION_L0182=rust-1`, on a revision that predated the pure-draw change. Since 2026-12-03 the api serves L0182 interpreted (`INTERPRETER_L0182=on`, `COMPILE_GENERATION_L0182=interp-1`); see the interpreter plan, C4.

- Survey content is compiled into the binary from `languages/l0182/packages/core/data/<id>-<n>.json`.
- A response is code. Revising an answer makes a new immutable task; a read adds no answer.
- The old compiler drew a version in process-local memory. Restarts and other instances could choose another version for the same response. Slice 0 found seven multi-version identities whose answered outputs showed different versions.
- The pure draw fixes that runtime state. It also makes an ordinary input-independent survey program eligible for a complete value model, interpreted by identity.

## 2. Language and interpreter contract

### I1. The draw is a pure function

For a bare survey reference with a non-empty session:

`index = u64_be(SHA-256(UTF-8 "<survey ref>\n<session>")[0..8]) mod n`

Candidates are sorted lexicographically by instance name before selecting the index. The session is normalized by the existing language rules. The same survey reference and session produce the same version across instances, restarts and program revisions.

Named versions load the exact named file. Sessionless occurrences retain the stateless pick from #507: the program digest, survey reference and per-reference occurrence ordinal select a candidate. Changing a sessionless program can change its pick; it has no durable respondent identity.

### I2. Published survey sets are immutable

Published files are never edited or removed, and a published survey id never gains or loses a candidate. Revised content or a revised candidate set needs a new survey id. The draw indexes into the sorted candidates, so changing a published id's membership would remap the version for existing sessions.

`published-surveys.json` records file digests. The Rust test catches a file edit, removal or unlisted addition. Changes to the manifest are a review boundary: existing ids, candidate membership and digests must be preserved; adding a file and updating the same id's manifest entry together does not make that change valid.

### I3. Sessions belong to programs, not a submission store

The console keeps its server-owned `respondentSession`, demonstrated from the canonical task. Revisions and claims retain the response's demonstrated session; Copy and Share reconstruct a fresh unanswered response with the new item's session. Existing ambiguous, historical-copy and sessionless cases require explicit handling, never an invented identity. The console transition is graffiticode-app#160.

A holder is not necessarily the person who answered. A claim changes the holder and preserves the response; it does not establish authorship or create a submission event.

### I4. Ordinary identity interpretation

- Like C1 languages, an input-independent program compiles to a complete `kind: value` model. It already contains the selected survey version and validated response.
- `POST /interpret` returns that value unchanged in both `evaluate` and `present`. It performs no survey lookup, draw, assignment creation or freeze.
- A program that explicitly reads upstream input stays a `kind: plan` model. The standard kernel evaluates it against that input, using the same pure draw as `/compile`, with no assignment table or exchange.
- The manifest declares L0182 with immutable caps in both modes, no producer/interpreter pair and no `getOrCreate`. The API uses its ordinary model and stage caches.
- Declaration is inert until a separately approved `INTERPRETER_L0182=on` and a new compile generation are deployed. No environment or deployment configuration changes here.

## 3. Historical compatibility and trade-offs

1. Balancing is statistical by hash, not an exact draw cycle. This retains the reversal of the 2026-11-27 balancing choice.
2. A changed published survey needs a new id. This retains the reversal of in-place content changes.
3. During the pure-draw language release, keeping `rust-1` preserves ordinary successful legacy cache hits. It does not protect revisions, refreshes or cache misses from using the new draw.
4. Interpreter activation bypasses the legacy compile cache and requires a new generation. It therefore re-evaluates historical tasks too. The compatibility report and owner decisions must precede activation; keeping `rust-1` during the earlier language release is not an activation safeguard.
5. The report covers answered identities and those shown a version but not yet answered. It lists saved versions, the pure pick, conflicting observations, unavailable versions and missing evidence, without selecting an original where the evidence conflicts. Naming a demonstrated original version is one possible owner-reviewed resolution. There is no automatic reset, backfill write or bulk rewrite.
6. No submitter attribution is added. Current ownership does not prove who wrote a historical answer.
7. **Accepted historical outcomes (owner decision, 2026-12-03).** The rollout does not preserve what historical responses showed. When a historical task is rebuilt under the pure draw, it may:
   - **change version.** An identity whose recorded version differs from its pure pick, or whose recorded versions conflict, takes the pure pick;
   - **report a missing survey.** A response that references a survey that is no longer installed (a bare reference or a named version) gets a missing-survey error. It is not redrawn, and nothing in the preservation manifest affects this. Only an installed source or an approved alias would change it, and neither is planned;
   - **fail validation.** A saved answer can be invalid against the version it now gets.

   The static preservation lookup (#513) stays in the language with an empty manifest, so it changes no result. Revisions need no pin: a revision keeps its survey reference and demonstrated session (I3), so the pure draw selects the same version again. That stability depends on I2. Changing a published survey's candidate membership would remap existing sessions, so membership stays immutable.

## 4. Parity and the TypeScript reference

TypeScript remains the legacy compile/evaluate reference. It does not gain the Rust model/interpreter architecture. Captured TypeScript results remain the independent conformance baseline; expected results are never regenerated from Rust and called parity.

For L0182, the pure-draw differences are explicit in the compile conformance gate. The interpreter gate compares ordinary interpretation with the Rust compile over the full corpus, both modes and several inputs. It covers identity value models, the input-dependent plan path and matching errors. Dedicated tests prove that interpreting a value does not consult the survey source and that neither path requests assignments.

## 5. What is kept and what is retired

Kept:
- the pure draw, stateless picker, published data and digest manifest;
- the standard Rust model/interpreter contract and L0182's manifest declaration;
- the pure evidence extractor and read-only report tooling;
- console session folding and write checks (#142's core), fresh Copy/Share (#152/#157) and the ordinary claim transition (#160);
- TypeScript and its fixtures as the independent parity reference.

Retired (removed 2026-12-03, owner decision):
- the stateful assignment store, draw cycles, retained-model store, cutover barrier, quarantine and audited resolution writers;
- the API assignment exchange (#493/#494/#496) and continuation routes (#499);
- the console respondent-authority route (#142's route half), C1/C3/C5 console continuation steps (#143), pending-destination hiding (#144), runner (#145), claim orchestration (#149), transfer orchestration/comments (#155/#156), and the explicit continuation actions/mutations/fetchers (#158);
- the stateful race and lifecycle harnesses (#487/#489) and generic assignment-only kernel support once its consumers have been checked.

L0182's ordinary interpreter and manifest entry are kept. Pure helpers still used by the compiler or report must survive cleanup. The broader API/frontend retirement remains separate from this identity-interpreter change, and no production collection or grant is created by it.

## 6. Rollout and approval boundaries

1. Merge the language/manifest/identity tests and the corrected documents as code only. Deployment settings stay unchanged and the interpreter flag stays off.
2. Review and merge bounded report tooling. Approve its identity/IAM, count and full production-read steps separately. Keep scan-completeness statistics with the private report; excluded non-head chains and undecodable ids remain explicit gaps.
3. Review differences and gaps for both answered and shown-but-unanswered identities. *(Done: the full report was reviewed privately, and on 2026-12-03 the owner accepted the historical outcomes in section 3, item 7, instead of preserving them. No preservation entries, production comparison, revision pin, pause record or operator tool is a prerequisite. Existing evidence is unchanged.)*
4. Separately approve the l0182r release. With the API interpreter flag off and `rust-1` unchanged, legacy `/compile` takes the pure draw. Before it, run normal interpreter verification and the corpus ping. Run the live parity gate with the intended draw differences named, including sessionless cases.
5. Separately approve an API release carrying the declaration with the flag off, the standard interpreted gate, and a staged activation with `INTERPRETER_L0182=on` paired with a new generation such as `interp-1`. Canary identity behavior, plan inputs, both modes, cache hits/misses, API entry points and representative historical outcomes of each accepted kind before promotion.
6. Rollback uses the standard interpreter procedure: turn the flag off by value in a forward release with a fresh generation, or use a compatible release receipt. Cache misses after rollback follow the accepted historical outcomes; rollback does not recover an old random draw. No continuation floors, binding protocol or assignment cutover is introduced.
7. Retire inactive stateful C4 code after the language release, checking consumers before removing shared helpers. Keep ordinary interpretation and parity coverage. *(Done 2026-12-03, after activation: removed without separate review at the owner's direction.)*

Releases, production access, migrations, resets and all C5d holds remain unchanged.

## 7. Decisions

- Owner correction, 2026-12-01: L0182 receives ordinary C1-style identity interpretation; permanent compile-only routing from #506 is superseded.
- The pure draw and immutable published candidate sets remain selected.
- The stateful assignment/freeze/continuation design remains retired.
- Historical cases were reviewed from the full report. On 2026-12-03 the owner accepted historical version changes, missing-survey errors and validation failures instead of preserving them; there are still no automatic resets or backfill writes.
- The static preservation manifest stays empty. Preservation comparisons, revision pinning, pause records and operator tooling are removed as rollout prerequisites (owner decision, 2026-12-03).
- Published candidate membership stays immutable, because changing it can remap existing sessions.
- Normal interpreter verification and the corpus ping remain required before the language release.
- Each release, activation, production read and broader retirement keeps its separate approval boundary.
