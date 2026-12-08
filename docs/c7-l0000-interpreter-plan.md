# C7: interpreting L0000

**Status: C7 complete (2026-12-08).** L0000 is interpreted in production: `api-rmxdyvyl2-af9303` (`INTERPRETER_L0000=on`, `COMPILE_GENERATION_L0000=interp-1`), promoted after B and verified (§11, "Activation"). Rollback target: `api-rmxdt0ck7-626d50`.

C7 is the last Track C upgrade ([interpreter plan](graffiticode-interpreter-plan.md), Track C, item 7). It is last because L0000 is the kernel every other Rust language is built on, and because its data task is in almost every chain.

Each statement below is marked **[confirmed]** (read in code or shown by a test or experiment, with the reference) or **[decision]** (open; a recommendation is given).

## 1. Where L0000 runs today

- **Production runs `l0000r`** (A4, 2026-10-29): `BASE_URL_L0000` names it, with `COMPILE_GENERATION_L0000=rust-1` and no `INTERPRETER_L0000`. **[confirmed]** `deploy.json`.
- **The TypeScript `l0000` service** stays deployed at min 0, pinnable, for admitted plans pinned to its revisions and as A4's rollback target. **[confirmed]** `languages/l0000/CLAUDE.md`.
- **`l0000r` already serves the B1 contract:** `POST /compile {form: "model"}` and `POST /interpret`. L0000's `Dialect` declares nothing: every model is a plan, and a plan is interpreted by the kernel exactly as `/compile` evaluates it. **[confirmed]** `crates/core/src/dialect.rs:148,174,198`.
- **The manifest doesn't declare `0000`,** so `INTERPRETER_L0000=on` would be ignored and logged. **[confirmed]** `packages/common/src/interpreter-manifest.ts`; `packages/api/src/interpret.js` (`getInterpreterLanguages`).
- **The generated data task.** `POST /compile` and `POST /command` turn a request's non-empty `data` into an L0000 task, `JSON "<the data as text>"`, appended at the chain's tail, unless the chain already ends in it. **[confirmed]** `packages/api/src/routes/chain.js`. `isGeneratedDataTask` recognizes it by shape. **[confirmed]** `packages/api/src/generation.js:65`.
- **The tail's input is `{}`.** Chains run right to left from `{}`. **[confirmed]** `packages/api/src/data.js:727`.

## 2. Shared DATA semantics

### Confirmed

- **`data <arg>`** (`crates/core/src/eval.rs:693`):
  - **Unbound input** (undefined, null, `{}` or `[]`): the argument.
  - **A record:** a shallow merge, with upstream keys winning.
  - **A list:** merged under its index keys.
  - **A scalar:** the argument if it's a record, else `{}`.
  - **`data use "<lang>"`:** the upstream is validated against that language's `schema.json` before the merge. A violation reports and yields null. An unreachable schema reports and yields null.
- **An upstream envelope `{data, errors}` is unwrapped** before DATA sees it. An envelope whose `data` is null is unbound, so the argument wins. Its errors aren't carried into this stage's result. **[confirmed]** experiment below.
- **Modes.** L0000 neither declines nor varies by mode: `evaluate` and `present` answer identically, and neither sets `cache`. **[confirmed]** experiment; `cacheable_in` default.
- **Errors.** A program's errors are the same diagnostics, with the same positions, on both paths. A malformed data literal reports `Error in JSON operation: …` with `from: -1, to: -1`. **[confirmed]** experiment.

### Parity evidence

- **Rust tests** (`crates/core/tests/interpret.rs`, run 2026-12-07 at `35e7aa6c`, 10/10):
  - every conformance case's plan model interprets exactly as it compiles;
  - under a dialect declaring `!reads_input()`, every program that doesn't read its input becomes a value model equal to its compile.

  The server's tests (`crates/server/tests/app.rs`) pass 36/36.
- **Local synthetic experiment** ([`evidence/c7-plan/`](evidence/c7-plan/); script `parity.mjs`): 18 programs × 9 inputs, `/compile` against model then `/interpret` in both modes.
  - **Programs:** 12 generated data tasks (key order, duplicate keys, 20-digit and exponent numbers, `-0`, astral and control characters, nested, scalar and list literals, malformed JSON) and 6 authored DATA programs.
  - **Inputs:** `{}`, records, list, number, string, `null`, and two envelopes.
  - **Result:** 288 of 324 comparisons are identical. All 36 differences are one input, a bare `null`: `/compile` refuses `data: null` with 400 `bad-request`, while `/interpret` evaluates it (DATA returns its argument). See decision D2.
  - **Side finding (for D1):** for every well-formed literal, a data task's value equals `JSON.parse` then `JSON.stringify` of its text. The malformed one differs only in having l0000r's error text.

## 3. What activation would change: the cache [confirmed]

- **A chain with any interpreted stage isn't read from or written to the whole-chain compile store** (`data.js:338-347,816`). It also isn't held as immutable by browsers or the CDN unless its URL names the current generations (B4).
- **So with L0000 on and no exemption, almost every chain would count as interpreted:** every `POST /compile` recompile with form state, and every `/data` of an id that ends in a data task. That includes chains whose other stages are external legacy languages (L0002, L0158, L0166, L0170, …).
  - Those compilers would then run on every request, where today a repeat is a whole-chain store hit.
  - This is the main cost of a naive activation.
- **What an interpreted L0000 stage costs per request:**
  - a model call (cached per api instance);
  - a stage-cache lookup, keyed by authority (`user:<uid>` or `anonymous`, `interpret.js` `stageCacheKey`), so identical data tasks from different users don't share entries;
  - an `/interpret` call on a miss.

  The api calls `/interpret` even for a value model (`data.js:557`); only the server answers it by identity.
- **Generation.** `COMPILE_GENERATION_L0000` is part of every L0000 chain's compile-store key (`generation.js:165`). Moving it moves the namespace of every chain with a data task.
  - A rollback that restores `rust-1` makes the pre-activation entries readable again. They were written by the legacy path, which is correct, since interpreted chains never write the store.

## 4. Pinned replay is independent of activation [confirmed]

- **Commands** (B5 and later) already run every stage, L0000's included, as model and interpret at the stage's admitted `tagUrl`, whatever `INTERPRETER_LNNNN` says (`commands/worker.js:235,431,463`).
  - Models and revisions are installed in Policy at admission.
  - Resumption and repair reuse them, with the recorded pinned inputs.
  - Activation changes no admitted command.
- **Connection compiles** (W4 admitted plans) are never interpreted (`data.js:338`). They call the pinned revision's `/compile` (`data.js:627`), including plans pinned to TypeScript `l0000` revisions.
- **Required by this plan:**
  - The TypeScript `l0000` service and its pinned revisions stay as they are.
  - An `l0000r` release, if D1 needs one, is pinnable. Its approved revisions keep their tags: `retire-tags` keeps them, and only `scripts/revisions.js retire` removes one. **[confirmed]** `packages/deploy/README.md`.
- **To confirm before activation** (read-only; needs approval, see C7.1): no non-terminal command or live admitted plan names a revision that a C7 release would retire.

## 5. Decisions

**D1. The JSON data-task shape stays on the legacy path. Approved (owner, 2026-12-07): option (c).**
- **The rule is an exemption by AST shape,** not by origin. An L0000 task whose code is exactly `JSON` over one string literal, the shape `isGeneratedDataTask` recognizes (`generation.js:65`), is never interpreted. It runs through the legacy adapter, as today.
  - A task the api generated from a request's `data` and an authored task with the same shape are treated the same.
  - A chain whose only L0000 stages are exempt (this shape, or D4's) is not an interpreted chain, so the whole-chain store serves it as today.
- **Alternatives considered:**
  - (a) interpret it as an ordinary plan;
  - (b) make it a value model;
  - (d) let the whole-chain store keep chains of immutable value models.

  (a) and (b) lose the whole-chain store for almost every chain (§3). (d) is a cross-language cache change, out of scope.

**D1c. The legacy fallback (owner, 2026-12-07, after the first complete drive).** In a chain with another legacy language and no other interpreted stage, L0000 stays on the legacy path too (`interpret.js` `l0000FallsBack`), so the chain keeps the whole-chain store.
- **Why:** the drive measured an authored L0000 stage over L0002 at a warm p95 of 1,676 ms on `c7-on`, against 309 ms on `c7-off`. Interpreting L0000 made the chain an interpreted chain, so L0002 was compiled again on every request.
- **What doesn't count:** L0000's own exempt stages (the JSON data-task shape, `use`) are never "another legacy language".
- **What still interprets:** L0000-only chains, and chains another language already interprets.
- **Unchanged:** connections and admitted-plan replay.
- **Separate:** the cross-language whole-chain store redesign stays its own work (D1(d)).

**D1b. Authored L0000 programs stay plans. Approved:** no value-model optimization in C7. `l0000r`'s `Dialect` is unchanged, so C7 needs no `l0000r` release.

**D2. A bare `null` input is interpreted normally. Approved.**
- **The difference:** the legacy path refuses `data: null` with 400 `bad-request`. The interpreted path evaluates the program with an unbound input, so DATA returns its argument.
- **When it can happen:** the api passes a bare `null` only if an upstream legacy stage answers one. The tail starts from `{}`.
- **Tests (C7.2):**
  - the returned value and the diagnostics for a bare `null` upstream (`data {a: 1}` gives `{a: 1}` with no errors; `json "{oops"` gives its own diagnostic);
  - an upstream **blocking error** still stops the chain before the L0000 stage runs (`data.js`'s `failed`, unchanged);
  - a non-blocking upstream envelope (`{data: null, errors: [a warning]}`) reaches DATA as unbound.
- **Parity criteria:** this is the single allowance. Everywhere else in §6, interpreted equals legacy with none.

**D3. The generation: `rust-1` → `interp-1`, with `INTERPRETER_L0000=on`. Approved.**
- The generation is in the compile-store key of **every** chain with an L0000 task (`generation.js:165`), the exempt chains included.
- **So activation empties the whole-chain store's namespace for them:** each such chain's first request after activation is a miss, and is compiled and stored again under `interp-1`. A rollback to `rust-1` makes the old entries readable again.
- §6 measures this cold-start effect separately from warm repeats.

**D4. Cache caps, and `use`. Revised after review.**
- **The issue:**
  - `use "<lang>"` fetches that language's `schema.json`, which `l0000r` caches for an hour (`HttpSchemas`, `crates/core/src/schema.rs`).
  - Neither that expiry nor the schema's version reaches the api's stage cache: its key has the model, revision, config, generation, mode, authority and input, but no schema (`interpret.js`, `stageCacheKey`).
  - So a result validated under one schema could stay cached, as `immutable`, after the schema changed.
  - `no-store` would avoid that, but the api refuses a no-store result that feeds another stage (`no-store-intermediate`, `data.js`), so it would break chains.
- **Decision for C7: schema-dependent programs stay outside this activation.**
  - An L0000 task whose code has a `USE` node anywhere in its pool, reachable or not, is exempt like the data-task shape: it runs on the legacy path, exactly as today.
  - Every other L0000 program makes no fetch and depends only on its model and input, so `0000` is declared `interpreter`, `immutable` in both modes.
- **Pre-existing, outside C7** (found during this review; recorded, not changed here):
  - Every kernel-based Rust language inherits `use`: for example, L0179's lexicon is `Lexicon::base()` plus its own words (`languages/l0179/crates/core/src/lib.rs:49`).
  - So the same staleness already applies to interpreted chains that use it, under their languages' `immutable` caps.
  - The legacy whole-chain store has it too: a stored compile isn't keyed by schema either.
  - **A follow-up should make schema use dependency-aware:**
    - the kernel reports an `expiresAt` for any result that fetched a schema (fetch time plus the schema TTL), so it's kept as `shared` until then. The api already accepts that for an intermediate stage (C3); or
    - the schema's digest goes into the result's cache key.

    C7.1's count of `use` programs sizes it.

**D5. The production inventory (C7.1): not yet approved.** Its proposed bounds are below. It runs only with its own approval.

### 5a. The inventory, as proposed (read-only)

| Source | Query | Fields read | Cap |
|---|---|---|---|
| api `(default)` `compiles` | `lastCompile >= T−30d` (ISO-string range), paginated by document name | document **name** (chain id and generation suffix), `count`, `lastCompile`; **never `data`** (field mask) | 100,000 documents |
| api `(default)` `tasks`, for each distinct task id in those chains | get by id | `lang` only (field mask) | 50,000 tasks |
| api `(default)` `tasks`, the L0000 ones among them | get by id | `code` (program content; see below) | 20,000 tasks |
| api `(default)` `tasks` | count aggregations: `lang == "0000"`, `lang == "L0000"` | none (a count) | 2 queries |
| `policy` `commands` | `status == "pending"`; `publication.state == "due"` | `status`, `publication.state`, `admission.stages` (lang, revision, tagUrl) | 5,000 documents |
| `policy` `plans` | count aggregation per L0000 revision (`revisions array-contains`), for each `l0000` and `l0000r` revision that `gcloud run revisions list` returns (metadata) | none (a count) | the listed revisions |

- **Window and deadline:** compiles last touched in the 30 days before the run; the whole read stops at 30 minutes of wall-clock time. A cap or the deadline ends that source, and is reported as truncation, with the number read.
- **No request logs are read.** They can carry tokens in URLs. Whole-chain hit rates aren't recorded anywhere else, so §6's drive measures them instead.
- **Program content:**
  - `code` is read only for L0000 tasks. It is classified in memory by the same rules C7.2 uses: the JSON data-task shape, a `USE` node, or an input read (mirroring `Ast::reads_input`).
  - It is never written to disk, logged or printed. No task id, chain id, uid or revision URL is output.
- **Output (counts only):**
  - L0000 tasks by class: data-task shape, `use`, reads input, constant. Both as read and as a share of the aggregation totals.
  - Chains in the window by L0000 role: none; exempt stages only; authored at head, middle or tail.
  - The neighbouring languages of authored stages.
  - Each class's summed `count`, as a request proxy.
  - Non-terminal commands with an L0000 stage, by revision name.
  - Plans per L0000 revision.
  - Truncation flags and timings.
- **Credentials:** the operator's existing read access, with project and database named explicitly. No grant is needed.
- **Tooling:** `scripts/c7-inventory.js`, with its classification in `scripts/lib/c7-inventory.js`. It is tested offline and against the Firestore emulator, so the run itself is one reviewed command.

## 6. Latency: baseline and acceptance

**Amended 2026-12-07 (owner):** cold requests come from fresh synthetic chains, confirmed by telemetry, and an off→on→off comparison replaces an extra candidate.

The B5 budget compares a request on the interpreted path with **the same request on the legacy path**, using L0000 as the default legacy language. C7 removes that default, so its baseline is defined directly:

- **Baseline:**
  - `c7-off`: production's api revision after C7.2's inert release (§11 A), reached by its own revision URL, with `INTERPRETER_L0000` off and `rust-1`;
  - `c7-on`: the staged candidate, the same code with the flag on and `interp-1`.

  The same driver sends the same requests to both, in the same window and at the same concurrency.
- **External legacy language: L0002,** the template language (`../l0002`), with the pure fixture `hello "<nonce>"..`:
  - AST: `STR` → `HELLO` → `EXPRS` → `PROG`.
  - Its value is its input record merged with `{hello: "<nonce>"}`. It has no effects and no fetches, and it is deterministic.
  - The nonce makes each chain fresh.
- **Shapes:**
  1. an authored L0000 head over a data task (the data task exempt);
  2. L0179 over an authored L0000 stage;
  3. an authored L0000 stage over L0002 (on `c7-on` it falls back to the legacy path, D1c, so it's gated as an exempt shape);
  4. a data task over L0002, exempt-only (must not change);
  5. the View loop (`POST /compile` with form state) over an L0179 item;
  6. an authored L0000 program with `use` (exempt, D4; must not change).
- **Samples per tag:**
  - **Warm-up:** 300 requests on shapes 1, 2, 5 and 6 only (never L0002), excluded from the statistics.
  - **Shapes 1, 2, 5 and 6:** 200 cold and 200 warm each.
  - **Shapes 3 and 4:** 70 cold and 70 warm each.
- **Cold, confirmed by attributable evidence (D3):** a cold request is a chain's first request on that tag, for a chain posted fresh by the drive with a nonce. That chain is new in either namespace. Every sample carries its own request's evidence: `?evidence=generations` on `GET /data` and on `POST /compile`, with per-stage `stages` (api #558, which must reach production before the drive). The api's `stage` log lines carry no request id, so they aren't used. A cold sample counts only when its evidence shows:
  - no whole-chain `cache: "hit"`;
  - each stage run as expected for the tag;
  - every interpreted L0000 stage `cache: "miss"`;
  - L0179's stage a miss on `c7-off`. On `c7-on` it may hit the entry `c7-off` just wrote for the same chain: L0179 is the same revision and generation on both tags, and its stage key doesn't involve L0000's generation.

  Any sample without that evidence fails the drive.

  Cold latency is reported, not budgeted.
- **Warm:** repeats of the same chains, budgeted. Both revisions are warmed up first. Cold requests then keep their order, all of `c7-off` before all of `c7-on`, which L0179's shared stage cache makes part of the cold rule. Warm samples are then **paired and interleaved**: each pair asks both tags for the same chain, one after the other, alternating which tag goes first.
- **Acceptance (warm), enforced. An unmet gate fails the drive:**
  - Per shape, hits and misses reported separately: p95(on) ≤ 1.5 × p95(off) + 100 ms. This is B5's rule with this baseline.
  - Shapes 3, 4 and 6, and every chain whose L0000 stages are exempt or fall back: **one-sided** (owner, 2026-12-08). A shape fails only when p95(on) > 1.10 × p95(off), and the whole-chain store's hit rate on repeats must be unchanged. The first rule was symmetric ("within 10% of each other"); the third drive failed it with `c7-on` faster.
  - A failed gate still reports the percentiles, hit counts and pair counts it was judged on.
  - The direct `l0000r /compile` p95 and the `ms.{model,cache,interpret}` split are reported, not budgeted.
- **Correctness, failing the drive.** Every reply, including warm-up, every warm repeat and all three isolation reads, must:
  - answer 200 with its shape's expected value (computed from the fixtures and the L0179 corpus item);
  - carry no diagnostics.

  Every `c7-on` reply, cold or warm, must equal the `c7-off` reply for the same chain. D2's bare-`null` case is the one allowance; no drive shape produces it, and its tests cover it.
  - plus `node scripts/lang-parity.js --lang 0000 --interpreted --rust <l0000r URL>` over the conformance corpus, with no allowance beyond D2.
- **Cache isolation, off → on → off** (a cache and rollback-path check, not an executed traffic rollback). For 60 chains (10 of each shape) that the drive has made:
  1. request each on `c7-off`;
  2. then on `c7-on`;
  3. then on `c7-off` again.

  Isolation is verified from the caches themselves, not only from generation labels:
  - Each chain with an L0000 stage misses on its first `c7-on` request, as that request's own evidence shows (the whole-chain store, and the stage cache for interpreted L0000), though `c7-off` has just stored its `rust-1` result. Shape 5 has no L0000 stage the caches separate.
  - All three reads equal the shape's expected value, with no diagnostics.
  - The second `c7-off` request is served from its own `rust-1` entry.
  - The synthetic chains' `compiles/{id}@…L0000=rust-1` and `…=interp-1` documents are read directly, by their known ids and with field masks, and are separate, each written only by its own tag.
  - Since switching between these two revisions is what a rollback does, this checks the rollback path's caches. No traffic moves.

## 7. Release boundaries

C7 touches at most two release surfaces, and never the npm kernel.

| Surface | Changes in C7 | Release |
|---|---|---|
| **api** | manifest declares `0000` (via `@graffiticode/common`); `data.js` exempts the JSON data-task shape (D1) and any L0000 task with a `USE` node (D4); then `INTERPRETER_L0000=on` with `COMPILE_GENERATION_L0000=interp-1` | The code ships inert first; activation is a separate api release (C7.4) |
| **`l0000r` service** | Nothing (D1, D1b) | None in C7 |
| **`@graffiticode/l0000`** (npm, TypeScript) and **`@graffiticode/l0000-view`** | Nothing | None. C7 doesn't publish. The TypeScript `l0000` service is untouched. |
| **Other Rust languages** (path dependency on `crates/core`) | Nothing under the recommendation; under (b) only the `L0000` struct changes, which they don't use | None |

## 8. Slices

Each slice has its own approval; nothing later starts before its predecessor's checks pass.

- **C7.0: this plan.** Docs only.
- **C7.1: the inventory** (§5a). **Done, 2026-12-07** ([evidence](evidence/c7-plan/README.md), including the record that it ran before its CI condition was met). It covers whole-chain store records only. It provided the §4 pin check: no non-terminal command has an L0000 stage, and admitted plans pin 3 `l0000` and 8 `l0000r` revisions, none of which C7 retires.
- **C7.2: code, inert** (one PR; implementation, tests and the PR together):
  - **Manifest:** declare `0000` (D4), and bump `INTERPRETER_MANIFEST_VERSION`.
  - **`data.js`:** `isInterpreted` exempts L0000 tasks with the JSON data-task shape (D1) or a `USE` node (D4), so a chain whose only L0000 stages are exempt isn't an interpreted chain.
  - **api specs:**
    - a data-task-only chain is unchanged (whole-chain store read and write, legacy compile);
    - an authored task with the data-task shape is exempt, like a generated one;
    - an L0000 task with a `USE` node, reachable or not, is exempt (D4);
    - an authored L0000 head, middle and tail stage are each interpreted, in the right mode;
    - a connection chain is never interpreted;
    - D2's three cases: value and diagnostics for a bare `null`; a blocking upstream error stopping the chain; a non-blocking envelope reaching DATA unbound;
    - a command is unaffected by the flag;
    - flag on without the manifest is ignored.
  - **Canary:** an authored L0000 stage through the tag, the data-task cache path, and `generations=` holding.
  - **Deploy test:** production pins `INTERPRETER_L0000` and the generation only at C7.4.
  - **Release:** it may be released inert, with the flag off.
- **C7.3: no `l0000r` release** (D1, D1b). The live `lang-parity --lang 0000 --interpreted` gate still runs against production `l0000r` before C7.4.
- **C7.4: activation.**
  - **The `deploy.json` PR:** api `INTERPRETER_L0000="on"` and `COMPILE_GENERATION_L0000="interp-1"`, and the deploy test's pin. Merged pinned after its CI passes.
  - **Stage** `c7-on` from that merge. `c7-off` is production's revision (§6).
  - **On the tag:**
    - the standard canary job, including an admitted command and a connection compile, each on its pinned revision (§4);
    - the §6 drive, cold and warm, with its correctness and cache-isolation checks, within §11's budget.
  - **Promote** (its own approval) with operator evidence, then run the same checks on production, and purge Cloudflare's `/form` cache once the release is live.
- **C7.5: closeout:** evidence, docs, and the interpreter plan's C7 entry.

## 9. Rollback

- **After C7.4:** `npm run rollback -- api --env production --release <C7.4 id>` restores the previous revision: `INTERPRETER_L0000` off and `rust-1`. The pre-activation whole-chain entries under `rust-1` are served again; they were written by the legacy path. Or release forward with `INTERPRETER_L0000="off"` (by value, never removed) and a new generation (`rust-2`).
- **Commands and connection compiles:** unaffected either way (§4).
- **Browsers and the CDN:** a rollback moves the generation, so `/form` hands out new data URLs. Cloudflare caches `/form` redirects for an hour, so purge after the rollback.
- **After C7.2 (inert):** revert, or roll the api back. Nothing is active.

## 10. Not in C7

- The npm kernel, the TypeScript `l0000` service, and its retirement (A7 for L0000 remains its own decision).
- Commands for L0000: it has no effects.
- A cross-language whole-chain cache change (D1(d)).
- Dependency-aware caching for `use` (D4's follow-up). It applies to every kernel language and to the whole-chain store.
- Track N's authorization of `use` schema fetches.

## 11. Next step, as requested (2026-12-07)

Two requests, each needing its own approval. Neither needs another inventory read. Production stays unchanged until A's promotion, and stays inactive until a later approval promotes B.

### A. Release the inert code (C7.2's release)

- **Stage** the api from `main` at a commit whose seven CI checks have passed (`6f2d4d5a` or later), with `deploy.json` unchanged: `INTERPRETER_L0000` unset, `COMPILE_GENERATION_L0000=rust-1`.
- **On the tag:**
  - the standard canary job: 36/36;
  - the snap canary, through the database-read wrapper: 6/6;
  - two C7 checks as the verify account, each answering exactly as production does, with `?evidence=generations` naming only `rust-1`:
    - a data-task chain (`POST /compile` with form state over an L0179 item);
    - an authored L0000 program.
- **Promote** with operator evidence, then run the same checks on production.
- **Rollback:** `npm run rollback -- api --env production --release <id>`, which restores `api-rmxca25fz-35bf7c`.
- **Behavior change:** none. The manifest declares `0000`, but nothing turns it on.

### B. Stage the activation candidate (C7.4), without promoting it

**Design amendments approved 2026-12-07** (fresh chains for cold requests, with telemetry; off→on→off instead of an extra candidate). The live run needs approval of this budget.

- **The `deploy.json` PR, and the drive:**
  - `deploy.json`: api `INTERPRETER_L0000="on"` and `COMPILE_GENERATION_L0000="interp-1"`, and the deploy test's pin. It is merged, pinned, after its CI passes.
  - The driver is `scripts/c7-drive.js`, run as the verify account on synthetic tasks, with §6's shapes, samples, telemetry and isolation check.
- **Budget.** Every call counts. The driver refuses to start a call that would exceed any of its lines, and stops. One deadline (60 minutes) bounds every operation: authentication, each request and its body read, the gcloud subprocess and the verification reads. Nothing starts after it, and anything still pending is abandoned and fails the drive.

| Line | Calls | Cap |
|---|---|---|
| Verify key exchange | 1 | 5 |
| Chain posts (shapes 1, 2 and 6 × 200, shapes 3 and 4 × 70, 15 warm-up chains, 50 isolation chains) | 805 | 1,000 |
| Requests to `c7-off`: the posts, the 300 warm-up, 940 cold, 940 warm, and 120 isolation reads | 3,105 | 3,150 |
| Requests to `c7-on`: 300 warm-up, 940 cold, 940 warm, and 60 isolation reads | 2,240 | 2,300 |
| Isolation requests (60 chains × 3, also counted on their tag) | 180 | 200 |
| api requests in all | 5,345 | 5,500 |
| Requests whose chain has an L0002 stage (2 tags × 280, plus 20 isolation chains × 3; store hits make the real number smaller) | 620 | 650 |
| Isolation documents fetched (30 exempt or fallback chains × 2, by id with a field mask) | 60 | 150 |
| Parity: direct `l0000r` calls (L0000 corpus, compile, model and interpret in two modes) | ≤ 1,900 | 2,000 |
| The standard canary job on the tag | 1 execution | 1 |

- **Limits:** concurrency of at most 16, and at most 60 minutes. The drive stops if more than 1% of requests answer 5xx. Any correctness mismatch fails the drive.
- **Production writes:**
  - synthetic tasks owned by the verify account;
  - whole-chain store entries for exempt chains (`rust-1` on `c7-off`, `interp-1` on `c7-on`);
  - stage-cache entries, which expire by their TTL.

  No user data is read.
- **Output:** counts, latency percentiles per shape (cold and warm, hits and misses), the attributed cold count, warm hit rates, the isolation result and each budget line's use. No ids or tokens.
- **Preconditions:** the evidence change (api #558) has been released to production by its own approval, and `c7-on` is staged from a commit that includes it.
- **Not requested:** promoting `c7-on`. That approval would come with the drive's evidence, and then the Cloudflare `/form` purge.
- **The tag** stays until that decision. If B is abandoned, `retire-tags` removes it.

### B, as run (2026-12-07/08)

[Reports](evidence/c7-plan/drives/), counts and latencies only:
- **Drive 1** (candidate `rmxduj1gf`) stopped at its first `c7-off` cold check. Shape 4's expected value assumed L0002 unwraps its envelope; fixed in #562.
- **Drive 2** (same candidate) passed every correctness check and failed two gates: shape 3 at 1,676 ms against 309 ms (fixed by D1c, #564), and shape 4 more than 10% apart.
- **Drive 3** (candidate `api-rmxdyvyl2-af9303`, from `631d898c`) passed every correctness check, every cold attribution and the non-exempt gates. It failed the symmetric exempt gate with `c7-on` faster (shape 3: 174 against 315 ms; 4: 174 against 242; 6: 166 against 191).
  - **Re-evaluated offline** under the one-sided rule (`scripts/c7-gates.js`): it passes, with every warm sample a hit on both tags ([result](evidence/c7-plan/drives/drive-3-reevaluated.json)). The owner judged a fourth latency drive unnecessary.
  - My suggested reason for `c7-off`'s wider tails, production traffic on its revision, is unverified.
- **Cache isolation** passed (2026-12-08, [report](evidence/c7-plan/drives/isolation-1-2026-12-08.json)). It was run alone, against the unchanged candidate, by `scripts/c7-isolation.js` (`runIsolation`: the drive's own isolation checks), with these bounds:

| Line | Use | Cap |
|---|---|---|
| Fresh chains | 60 | n/a |
| Posts | 50 | 50 |
| Comparison requests (off → on → off) | 180 | 180 |
| api requests in all | 230 | 230 |
| Requests to `c7-off` | 170 | 170 |
| Requests to `c7-on` | 60 | 60 |
| Requests involving L0002 | 60 | 60 |
| Verification documents | 60 | 60 |
| Key exchanges | 1 | 1 |

Concurrency is at most 16 and the deadline 60 minutes. It ran once.

### Activation (2026-12-08)

The owner approved promoting the staged candidate's exact image. The drift check first refused it because of the operator's post-staging tag removal; the owner approved a one-time re-baseline of the receipt's fingerprint only. After promotion: the canary, 9/9 synthetic checks (interpreted, fallback, exempt `use`, repeat-cache hits), the thumbnail capture and replay, and a clean log scan all passed. The details are in the [closeout record](evidence/c7-plan/README.md#activation-and-closeout-2026-12-08).

