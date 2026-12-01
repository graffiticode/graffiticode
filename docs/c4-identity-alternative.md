# C4 alternative: L0182 stays compile-only, with a pure draw

**Status:** **accepted (owner, 2026-12-01): all five decisions in §7.** It supersedes [c4-l0182-assignment-plan.md](c4-l0182-assignment-plan.md), [c4-runtime-lifecycle.md](c4-runtime-lifecycle.md) and [c4-continuation-race-review.md](c4-continuation-race-review.md). The language change (§6.1) is #507. Its release, and each retirement PR, are separate approvals.

Adopting it:
- drops C4 (interpreter plan Track C item 4). L0182 is never upgraded to the interpreter and stays on the api's legacy `/compile` adapter permanently, as the out-of-repo languages do;
- reverses two of the owner's 2026-11-27 selections: balancing and content changes ([c4-runtime-lifecycle.md](c4-runtime-lifecycle.md) §10.2 and §10.3);
- replaces the accepted continuation protocol (c) with no protocol;
- retires the merged, inactive C4 code (§5), in its own PRs.

## 1. Where L0182 is today

- **It is compile-only in production.** The api routes L0182 to `l0182r` through the legacy adapter (`COMPILE_GENERATION_L0182=rust-1`; there is no `INTERPRETER_L0182`). The serving `l0182r` revision predates the C4 language code (#491), so nothing in production depends on C4.
- **Survey content is static.** A survey is one JSON file per version, `<id>-<n>.json` in `languages/l0182/packages/core/data/`, built into the image (`crates/core/src/source.rs`). It changes only through a language release.
- **A response is code.** Answers enter a program only when its code is updated (`update_item`, the console chat, the editor). Compiling or rendering a program never adds or changes an answer.
- **The one piece of runtime state is the draw:** which version of a multi-version survey a session got. It is a process-local map (`source.rs:165`, `draws: Mutex<Draws>`), lost on every restart and not shared between instances (`l0182r` scales to 20).

**The bug C4 set out to fix is that draw.** An answer is a code update, so it makes a new task, and that task's compile may run on another instance or after a restart and draw a different version. The answer is then checked against options its respondent never saw. Slice 0 found 7 multi-version identities with answered outputs showing different versions (`docs/evidence/interpreter-c4-l0182/slice0-inventory.md`, finding 6).

Fixing it needs the draw to be the same every time for a session. That needs a function, not a store, and not the interpreter.

## 2. The proposal

### I1. The compile draw is a pure function of the identity

In `/compile`, for a survey occurrence with a session:

```
version = candidates[ sha256(survey ref + "\n" + session) mod n ]
```

over the survey id's candidate files sorted by instance name.

- Same answer on every instance, after every restart, and for every revision of the item (the session is the item's, folded into each program).
- The process-local draw map is removed.
- **Sessionless occurrences** use the stateless pick already merged in `languages/l0182/crates/core/src/assigned.rs:193` (`sha256(program digest, ref, ordinal) mod n`), moved to the compile path.
- **Named versions** (`id "civic-priorities-7"`) load that file, as today.

### I2. A published survey version is immutable

- A published `<id>-<n>.json` is never edited or removed, and a survey id's set of versions never changes after publication. A new or revised set of versions is published under a new survey id.
- Enforced by a checked-in manifest of every published file's digest, and a test that fails on any change, removal, or addition to an existing id.
- So the content a response was answered against always exists, at its name, and I1's result for an identity never changes.

### I3. Respondent identity stays in the program (console)

The console's respondent-session foundation (graffiticode-app `docs/respondent-sessions-proposal.md` §4.2) is kept: each L0182 item has a server-owned `respondentSession`, folded into every program it produces, so revisions and claims keep their session and a new respondent (Copy, Share) gets a fresh one. That is what makes I1's input stable. Nothing else in that proposal is needed (§5). `RESPONDENT_SESSIONS` can be turned on independently of this change.

### What a submission becomes

Nothing. A response is code in an immutable task, compiled against an immutable survey version chosen by a pure function. There is nothing to freeze, so no submission event, no submitter to authorize, and nothing for a claim to race.

## 3. Trade-offs

1. **Balancing is statistical, not exact.** Today's draw-without-replacement spreads takers evenly across versions, within one process. A hash spreads them uniformly at random. Only two installed surveys have more than one version, `civic-priorities` (12) and `workplace-pulse` (3), about 29 identities in slice 0 (decisions 5 and 6). The design (`graffiticode-interpreter-design.md` §12) allows a stateless draw "only if balancing across versions isn't required". **This reverses the 2026-11-27 selection** of durable draws without replacement (lifecycle §10.2).
2. **No revising a survey in place.** A changed survey is a new id; programs that name the old id keep the old versions. **This reverses the 2026-11-27 selection** that lets content change through a reviewed release (lifecycle §10.3). Removing a survey already breaks its programs today: the uninstalled `you-can-choose` accounts for 57 identities that fail now (slice 0, §3).
3. **Historical answers are not rewritten, and not re-drawn.** The api stores successful legacy compiles per task (`packages/api/src/data.js`, `compileStorer`; L0182 doesn't opt out). `COMPILE_GENERATION_L0182` stays at `rust-1`, so a task already compiled keeps the result it was served; only tasks compiled after the release use I1. Bumping the generation would re-draw history, which this proposal does not do. A respondent's next revision of an existing answer does use I1, and may get a different version than the one their earlier answer was checked against, exactly as a restart can today. The C4 backfill extractor (merged, `crates/core/src/backfill.rs`) lists those identities before the release (§6.2), for an owner decision per identity; the documented fix for any one of them is to name its version.
4. **No interpreter benefits for L0182:** no models, no stage cache. At L0182's volume this is negligible. L0182 joins the languages the legacy adapter serves permanently.
5. **No submitter record.** The current plan records who submitted and under which authority. This records nothing beyond the task. Who answered is whoever owns the item that holds the program, as for every other language.

## 4. Effect on the MCP surface

- Reads stay pure: `render_item` and `get_item` compile a program and write nothing, so `readOnlyHint: true` is exactly true for L0182.
- `update_item` stays additive for every language: it writes a new task and version and nothing else. No survey side effect needs disclosing.
- No new tool is needed for surveys; the server instructions keep "record your response with `update_item`".

## 5. What it removes

Never created:
- `l0182-assignments`, `l0182-survey-models`, `l0182-draw-cycles`, `l0182-cutover`, `l0182-continuation-barrier`, `l0182-task-quarantine`, `l0182-resolutions`, `l0182-session-namespace`, and their canary counterparts;
- `respondent-bindings`, `respondent-binding-history`, `respondent-operations`, `respondent-operation-settlement`, `respondent-operation-index`, and their canary counterparts;
- the console's `continuation-ops` records.

Not needed:
- L0182's `/interpret`, the assignment exchange, and its entry in the interpreter manifest (getOrCreate, `private` caps);
- respondent authority (`/api/internal/respondent-authority`), frontend attestation, the submission principal check;
- the continuation protocol (c) and its race review; claim and transfer are plain copies that keep the folded session, which is exactly "continuing the same response keeps the session";
- the C4 migration (cutover, backfill-as-write, quarantine, audited resolution), beyond the one-time read-only report in §6.2.

Merged and inactive today, retired in separate PRs:
- **graffiticode:**
  - L0182's assignment path (#491: `assigned.rs`'s table branch, keeping `pick` and the extractor);
  - the api assignment store (#493, #494);
  - API integration (#496) and continuation routes (#499);
  - the race and lifecycle harness code (#487, #489);
  - `0182`'s entry in `packages/common/src/interpreter-manifest.ts`.
  - The generic kernel exchange (#484) stays only if another language needs it.
- **graffiticode-app:**
  - continuation console C1/C3/C5 (#143), destination hiding (#144), recovery runner (#145), claim orchestration (#149);
  - copy reconstruction (#152), unless Copy and Share keep it for fresh sessions;
  - the respondent-authority route and service identity (#142's route half);
  - the open transfer orchestration PR (#155).

Kept: the respondent-session field and folding (#142's core half), the stateless pick (now in `/compile`), and the backfill extractor as a read-only report.

## 6. Rollout

1. **Language change:** I1 and I2 in `l0182r`'s `/compile` (the draw map removed, the digest manifest and its test added). Conformance tests pin the pick for fixed identities, sessionless programs and named versions.
2. **Report:** before the release, run the backfill extractor read-only over answered multi-version identities and list those whose saved version differs from I1's (§3.3). Owner decision per identity; no bulk change.
3. **Release `l0182r`** through the deploy CLI, with the live parity gate against the serving revision. The only expected differences are multi-version surveys with a session, whose draws stop varying by process; each is listed in the release evidence. No api release: `COMPILE_GENERATION_L0182` stays `rust-1`. Rollback is the previous `l0182r` revision.
4. **Plan amendments:** interpreter plan Track C item 4 replaced by "L0182 stays on the legacy adapter, with a pure draw"; the interpreter design's §12 L0182 bullets marked superseded; the C4 plan and lifecycle doc marked superseded by this document.
5. **Retirement** of the merged C4 code (§5), one PR per repo, after step 3 is live.

## 7. Decisions (accepted by the owner, 2026-12-01)

1. Drop C4: L0182 stays compile-only on the legacy adapter permanently.
2. Balancing: uniform by hash, not exact. Reverses the 2026-11-27 selection for C4 decision 5 (lifecycle §10.2).
3. Published survey versions immutable; a revised survey is a new id. Reverses the 2026-11-27 selection for C4 decision 6 (lifecycle §10.3).
4. Historical answered identities: handled per identity from the §6.2 report; no bulk change, no generation bump.
5. Retire the merged C4 code listed in §5 after the `l0182r` release.
