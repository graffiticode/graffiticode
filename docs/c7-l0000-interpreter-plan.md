# C7: interpreting L0000

**Status: DRAFT plan (2026-12-07).** Docs only. Nothing is released or activated by it. Every production read, release, staging and activation below needs its own approval.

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
- **So with L0000 on, almost every chain counts as interpreted:** every `POST /compile` recompile with form state, and every `/data` of an id that ends in a data task. That includes chains whose other stages are external legacy languages (L0002, L0158, L0166, L0170, …).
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

**D1. How the generated data task runs.** Recommended: **(c)**.

| Option | What it does | Cache effect | Calls per request |
|---|---|---|---|
| (a) Interpret it as an ordinary plan | Every L0000 stage is interpreted | Whole-chain store lost for almost every chain (§3) | model + stage cache (+ interpret) |
| (b) Declare `input_independent = !reads_input()` | The data task becomes a value model. Needs an `l0000r` release. | Same loss as (a) | Same as (a); the server answers by identity |
| **(c) Keep generated data tasks on the legacy path** | `isGeneratedDataTask` stages aren't interpreted. C7 covers authored L0000 programs. | Unchanged for data-task-only chains | Unchanged |
| (d) (b), plus let the whole-chain store keep chains whose interpreted stages are all immutable value models | General api change; affects C1 languages too | Kept | as (b) on a miss |

Why (c):
- The data task is a JSON literal. The legacy path already returns its exact value and is cached whole-chain.
- Interpreting it adds calls and per-user cache entries, and buys nothing a literal needs.
- (d) is a cross-language cache change with its own risk. It is worth its own plan if C1 latency ever needs it.

Under (c), also decide D1b:
- **D1b. Declare input independence for authored L0000 programs?** Recommended: **no, for C7.** Authored L0000 stages are rare (count in C7.1), plans already interpret exactly as they compile, and it would add an `l0000r` release. Revisit if C7.1 shows authored constant programs are common.

**D2. A bare `null` input.** The legacy path refuses it with 400; the interpreted path evaluates DATA's argument.
- The api passes `null` only if an upstream legacy stage answers a bare `null`. The tail never gets it (it starts from `{}`).
- Recommended: **accept and record.** It only turns a refusal into a value, which the "no chain is newly refused" invariant allows. Add an api test for it.
- The alternative is to refuse `null` in the api for interpreted L0000 stages.

**D3. The generation.** `rust-1` → `interp-1`, with `INTERPRETER_L0000=on`, as for every Track C language. The deploy tool refuses a flag change without one (`packages/deploy/src/release.js:200`).

**D4. The cache caps.** `0000` declared `interpreter`, `immutable` in both modes. L0000 neither signs nor expires anything; its `use` schema fetch is cached by the server for an hour, and only its result is cached here.

**D5. The production inventory (C7.1),** read-only, with counts only:
- L0000 tasks by shape (generated data task, or authored);
- chains with an authored L0000 stage, by position and by neighbouring language;
- the request share of chains that are legacy apart from the data task;
- whole-chain store hit rates for those chains.

It needs approval as a production read.

## 6. Latency: baseline and acceptance

The B5 budget compares a request on the interpreted path with **the same request on the legacy path**, using L0000 as the default legacy language. C7 removes that default, so its baseline is defined directly:

- **Baseline:** two tags of the **same api commit**, staged together:
  - `c7-off`: `INTERPRETER_L0000` off, `rust-1`;
  - `c7-on`: on, `interp-1`.

  The same driver sends the same requests to both, in the same window and at the same concurrency, after B5's warm-up of 300 fresh requests at twice the drive's concurrency.
- **Shapes measured, at least 200 times each:**
  1. an authored L0000 head over a data task;
  2. an interpreted language (L0179) over an authored L0000 stage;
  3. an authored L0000 stage over an external legacy language;
  4. a data-task-only chain over an external legacy language (must not change under D1(c));
  5. the View loop (`POST /compile` with form state) over an interpreted chain.
- **Acceptance:**
  - Per shape, hits and misses reported separately: p95(on) ≤ 1.5 × p95(off) + 100 ms. This is B5's rule with this baseline.
  - Shape 4 (and every data-task-only chain under D1(c)): the on and off p95 within 10% of each other, and the whole-chain store hit rate on repeats unchanged.
  - The direct `l0000r /compile` p95 and the `ms.{model,cache,interpret}` split are reported, not budgeted.
- **Correctness in the same drive:**
  - every response equals its `c7-off` answer, with no allowance;
  - plus `node scripts/lang-parity.js --lang 0000 --interpreted --rust <l0000r URL>` over the conformance corpus, with no allowance.

## 7. Release boundaries

C7 touches at most two release surfaces, and never the npm kernel.

| Surface | Changes in C7 | Release |
|---|---|---|
| **api** | manifest declares `0000` (via `@graffiticode/common`), the D1(c) exclusion in `data.js`, then `INTERPRETER_L0000=on` with `COMPILE_GENERATION_L0000=interp-1` | The code ships inert first; activation is a separate api release (C7.4) |
| **`l0000r` service** | Nothing under D1(c) with D1b = no. Only (b) or (d), or D1b = yes, changes its `Dialect` | If changed: a pinnable release with its approval recorded, staged, the live interpreted gate, then promoted |
| **`@graffiticode/l0000`** (npm, TypeScript) and **`@graffiticode/l0000-view`** | Nothing | None. C7 doesn't publish. The TypeScript `l0000` service is untouched. |
| **Other Rust languages** (path dependency on `crates/core`) | Nothing under the recommendation; under (b) only the `L0000` struct changes, which they don't use | None |

## 8. Slices

Each slice has its own approval; nothing later starts before its predecessor's checks pass.

- **C7.0: this plan.** Docs only.
- **C7.1: the inventory** (D5). A production read, counts only, under its own approval. It settles D1b and the §4 pin check. Its result is recorded in `docs/evidence/c7-plan/`.
- **C7.2: code, inert** (one PR; implementation, tests and the PR together):
  - **Manifest:** declare `0000` (D4), and bump `INTERPRETER_MANIFEST_VERSION`.
  - **`data.js`:** `isInterpreted` excludes `isGeneratedDataTask` stages (D1(c)), so a chain whose only L0000 stage is its data task isn't an interpreted chain.
  - **api specs:**
    - a data-task-only chain is unchanged (whole-chain store read and write, legacy compile);
    - an authored L0000 head, middle and tail stage are each interpreted, in the right mode;
    - a connection chain is never interpreted;
    - a bare `null` upstream gives DATA's argument (D2);
    - a command is unaffected by the flag;
    - flag on without the manifest is ignored.
  - **Canary:** an authored L0000 stage through the tag, the data-task cache path, and `generations=` holding.
  - **Deploy test:** production pins `INTERPRETER_L0000` and the generation only at C7.4.
  - **Release:** it may be released inert, with the flag off.
- **C7.3: `l0000r`,** only if D1b or (b)/(d) is chosen. A pinnable release: staged, the live `lang-parity --interpreted` gate, the canary through its tag, then promoted. **Rollback:** `npm run rollback -- l0000r --env production --release <id>`. Pinned plans are unaffected.
- **C7.4: activation.**
  - **Stage** the api with `INTERPRETER_L0000=on` and `COMPILE_GENERATION_L0000=interp-1` as `c7-on`, beside `c7-off` (§6).
  - **On the tag:**
    - the standard canary;
    - the §6 drive and gate;
    - an admitted command and a connection compile, each showing its pinned revision (§4);
    - one rollback rehearsal on staged tags (flag off with a new generation, then on), showing no result from the other generation is served.
  - **Promote** with operator evidence, then run the same checks on production, and purge Cloudflare's `/form` cache after the release is live.
- **C7.5: closeout:** evidence, docs, and the interpreter plan's C7 entry.

## 9. Rollback

- **After C7.4:** `npm run rollback -- api --env production --release <C7.4 id>` restores the previous revision: `INTERPRETER_L0000` off and `rust-1`. The pre-activation whole-chain entries under `rust-1` are served again; they were written by the legacy path. Or release forward with `INTERPRETER_L0000="off"` (by value, never removed) and a new generation (`rust-2`).
- **Commands and connection compiles:** unaffected either way (§4).
- **Browsers and the CDN:** a rollback moves the generation, so `/form` hands out new data URLs. Cloudflare caches `/form` redirects for an hour, so purge after the rollback.
- **After C7.2 (inert):** revert, or roll the api back. Nothing is active.
- **After C7.3:** roll `l0000r` back to its previous revision. The api routes by `BASE_URL_L0000` and pinned tags, so nothing else moves.

## 10. Not in C7

- The npm kernel, the TypeScript `l0000` service, and its retirement (A7 for L0000 remains its own decision).
- Commands for L0000: it has no effects.
- A cross-language whole-chain cache change (D1(d)).
- Track N's authorization of `use` schema fetches.
