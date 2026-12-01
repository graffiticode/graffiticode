# C4 alternative: identity-only interpretation for L0182

**Status:** proposal, an alternative to [c4-l0182-assignment-plan.md](c4-l0182-assignment-plan.md). Docs only. Nothing here is decided, and nothing already merged is changed by this document. Adopting it reverses two of the owner's 2026-11-27 selections (balancing and content changes, [c4-runtime-lifecycle.md](c4-runtime-lifecycle.md) §10.2 and §10.3) and replaces the accepted continuation protocol (c) with no protocol at all. If it is accepted, the C4 plan, the interpreter design (§12, "L0182 version draws") and the interpreter plan (Track C item 4) are amended to match, and the merged C4 code is retired in its own PRs.

## 1. The observation

L0182 has no dynamic state, whatever its survey framing suggests.

- **Survey content is static.** A survey is one JSON file per version, `<id>-<n>.json` in `languages/l0182/packages/core/data/`, built into the language image (`crates/core/src/source.rs`). It changes only through a language release.
- **A response is code.** Answers enter a program only when its code is updated (`update_item`, the console chat, the editor). Reading, rendering or compiling a program never adds or changes an answer.
- **The one piece of runtime state is the draw:** which version of a multi-version survey a session got. Today that is a process-local map (`source.rs`, `draws: Mutex<Draws>`, and `source.ts`'s `drawn`), lost on every restart and not shared between instances. The source already names the cure: "Naming the version as the id is what makes an answer immune."

So C4 has one question to answer: **which version does `(survey, session)` get, the same way every time?** That is an identity question. Answering it needs a function, not a store.

The current C4 plan answers it with durable state instead: a get-or-create assignment record per identity, draw-without-replacement balancing, a freeze on submission with retained survey models, respondent authority for who may submit, a continuation protocol to race claims against freezes, and a migration with quarantine and audited resolutions. Its collections are listed in [c4-runtime-lifecycle.md](c4-runtime-lifecycle.md) §5: about a dozen, nearly all retained forever. Each of them exists to protect the freeze, or to make the draw durable.

## 2. The proposal

### I1. The draw is a pure function of the identity

For a survey occurrence with a session:

```
version = candidates[ sha256(survey ref + "\n" + session) mod n ]
```

over the survey id's candidate files sorted by instance name, the same shape as the sessionless pick already merged in `languages/l0182/crates/core/src/assigned.rs:193`, keyed by the session instead of the program digest and ordinal.

- **Same answer everywhere:** `/compile` and `/interpret`, every instance, every restart, every revision of the item (the session is the item's, folded into each program).
- **No table, no request, no writes.** The language never asks the api for anything (`needsAssignment` is not used).
- **Sessionless occurrences** keep the stateless pick already selected for them (C4 decision 4, `assigned.rs`).
- **Named versions** (`id "civic-priorities-7"`) load that file, as today.

### I2. A published survey version is immutable

- A published `<id>-<n>.json` is never edited or removed, and a survey id's set of versions never changes after publication. A new or revised set of versions is published under a new survey id.
- Enforced by a checked-in manifest of every published file's digest and a test that fails on any change, removal or addition to an existing id. This is the same rule the platform already keeps for languages ("languages are never deleted").
- This replaces `l0182-survey-models`: the content a response was answered against always exists in the image, at its name.
- It also replaces candidate-set "epochs": because an id's set never changes, I1's result for an identity never changes.

### I3. Respondent identity stays in the program (console, unchanged)

The console's respondent-session foundation (graffiticode-app `docs/respondent-sessions-proposal.md` §4.2) is kept: each L0182 item has a server-owned `respondentSession`, folded into every program it produces, so revisions and claims keep the same session, and a new respondent (Copy, Share) gets a fresh one. That is what makes I1's input stable. Nothing else in that proposal is needed (§4 below).

### What a submission becomes

Nothing. A response is code in an immutable task, interpreted against an immutable survey version chosen by a pure function. There is nothing to freeze, so there is no submission event, no submitter to authorize and nothing for a claim to race.

## 3. Trade-offs

1. **Balancing is statistical, not exact.** Today's draw-without-replacement spreads takers evenly across versions (within one process). A hash spreads them uniformly at random. Only two installed surveys have more than one version, `civic-priorities` (12) and `workplace-pulse` (3), about 29 identities in the slice 0 inventory (`docs/evidence/interpreter-c4-l0182/slice0-inventory.md`, decisions 5 and 6). The design (§12) allows a stateless draw "only if balancing across versions isn't required". **This reverses a selection:** on 2026-11-27 the owner selected durable draws without replacement ([c4-runtime-lifecycle.md](c4-runtime-lifecycle.md) §10.2). Adopting this proposal means re-deciding C4 decision 5 as "uniform, not exact".
2. **No revising a survey in place.** Under I2 a changed survey is a new id. **This also reverses a selection:** §10.3 of the lifecycle doc lets a survey's content change through a reviewed release, with unfrozen records following the new digest and frozen ones keeping the old content. Programs that name the old id keep the old versions. Today removal already breaks programs: the uninstalled `you-can-choose` accounts for 57 identities that fail now (slice 0, §3).
3. **Historical answers are not reproduced exactly.** An answered program with a bare id was checked against whatever its process drew. The hash may pick a different version, as a restart may today; slice 0 already shows 7 multi-version identities with conflicting answered versions from that loss (finding 6). History is not rewritten. If an answered program then fails to validate against its new draw, the fix is the documented escape hatch: name the version. The C4 backfill extractor (merged, `crates/core/src/backfill.rs`) can list the affected tasks and the version each one's saved output shows, so an owner decision can be made per identity, as the current plan already requires for any fresh draw.
4. **The answer isn't pinned to a submitter.** The current plan records who submitted and under which authority. This proposal records nothing beyond the task itself. Who answered is whoever owns the item that holds the program, as for every other language.

## 4. What it removes

Never created:
- `l0182-assignments`, `l0182-survey-models`, `l0182-draw-cycles`, `l0182-cutover`, `l0182-continuation-barrier`, `l0182-task-quarantine`, `l0182-resolutions`, `l0182-session-namespace`, and their canary counterparts;
- `respondent-bindings`, `respondent-binding-history`, `respondent-operations`, `respondent-operation-settlement`, `respondent-operation-index`, and their canary counterparts;
- the console's `continuation-ops` records.

Not needed:
- the assignment exchange on `/interpret`, the getOrCreate manifest capability, and L0182's `private` cache classification (an interpreted L0182 result depends only on the program, so it can take the caps the other C2 languages take; to be confirmed against L0182's privacy needs);
- respondent authority (`/api/internal/respondent-authority`), frontend attestation, the submission principal check;
- the continuation protocol (c) and its race review; claim and transfer are plain copies that keep the folded session, which is exactly "continuing the same response keeps the session";
- the C4 migration (cutover, backfill-as-write, quarantine, audited resolution), beyond the one-time report in §3.3.

Merged and inactive today, retired in separate PRs if this is accepted:
- graffiticode: the L0182 assignment exchange and table path (#491, `assigned.rs`'s session branch), the api assignment store (#493, #494), API integration (#496), continuation routes (#499), the race harness and lifecycle harness evidence code (#487, #489), and `0182`'s getOrCreate entry in `packages/common/src/interpreter-manifest.ts`. The generic kernel exchange (#484) is kept only if another language needs it.
- graffiticode-app: continuation console C1/C3/C5 (#143), destination hiding (#144), recovery runner (#145), claim orchestration (#149), copy reconstruction (#152, unless Copy/Share keep it for fresh sessions), the respondent-authority route and service identity (#142's route half), and the open transfer orchestration PR (#155).

Kept: the respondent-session field and folding (#142's core half), the stateless sessionless pick, the backfill extractor as a read-only report.

## 5. Effect on the MCP surface

- Reads stay pure: `render_item` and `get_item` interpret a program and write nothing, so `readOnlyHint: true` is exactly true for L0182 too.
- `update_item` stays additive for every language: it writes a new task and version, and nothing else. No survey side effect needs disclosing.
- No new tool is needed for surveys, and the server instructions keep "record your response with `update_item`".

## 6. Rollout

1. **Language:** `l0182r` uses I1 in both `/compile` and `/interpret` (the draw map is removed), with the digest manifest and test for I2. Conformance tests pin the pick for fixed identities. Release `l0182r`; its compile behavior changes only for multi-version surveys with a session, whose draws stop varying by process.
2. **Report:** run the backfill extractor read-only over answered multi-version identities and list any whose saved version differs from I1's; owner decision per identity (§3.3).
3. **Interpreter upgrade:** L0182 becomes an ordinary C2 upgrade: manifest entry without getOrCreate, `INTERPRETER_L0182=on` with a new `COMPILE_GENERATION_L0182`, the P3 interpreted gate, staged and canaried like batch 2. Rollback is the flag flip.
4. **Retirement** of the merged C4 code, one PR per repo, after step 3 is live.

The console's `RESPONDENT_SESSIONS` flag can be turned on independently, before or after.

## 7. Decisions for the owner

1. Adopt identity-only interpretation for C4 instead of the durable assignment.
2. Balancing: uniform by hash, not exact. Reverses the 2026-11-27 selection for C4 decision 5 (lifecycle §10.2).
3. Published survey versions immutable; a revised survey is a new id (I2). Reverses the 2026-11-27 selection for C4 decision 6 (lifecycle §10.3).
4. Historical answered identities: handled per identity from the §6.2 report; no bulk change.
5. Retire the merged C4 code listed in §4 after the upgrade is live.
