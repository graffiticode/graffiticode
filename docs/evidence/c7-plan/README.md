# C7 evidence: parity experiment and inventory

Operator verification, not independent review. The plan is [`docs/c7-l0000-interpreter-plan.md`](../../c7-l0000-interpreter-plan.md).

## Parity experiment (2026-12-07, local)

`parity.mjs` and `parity-2026-12-07.json`: a local `l0000r`, `/compile` against model and `/interpret` in both modes. 288 of 324 comparisons were identical. The 36 differences are all a bare `null` input (plan D2).

## Inventory (C7.1), 2026-12-07T19:43:26Z

`inventory-2026-12-07.json` holds the output of `scripts/c7-inventory.js`: counts and revision names only. It was run once, from #552's reviewed head `41c38114`, with project `graffiticode` and databases `(default)` and `policy`, under the approved limits:
- a 30-day compile window;
- caps of 100,000 compiles, 50,000 language lookups, 20,000 code lookups and 5,000 command documents;
- a 30-minute global deadline.

Program content stayed in memory. The run took 2 minutes 19 seconds.

### Process record

The owner approved the merge of #552 and the run **on the condition that all seven CI checks pass on `41c38114` first**. GitHub Actions was in an outage, so no CI had run.

The operator took the user's chat message "skip to ci for now" as waiving that condition, and then:
- merged #552 at 19:43Z (`6f2d4d5a`);
- ran the inventory at 19:43–19:45Z.

**The outage did not waive the condition (owner, 2026-12-07).** Both steps happened before it was met.

CI on `41c38114` started after the outage. All seven checks passed (`unit`, `emulated`, `at12-rollback` and the four `images`), with the last, `emulated`, finishing after both steps. An earlier `emulated` run was cancelled during the outage.

The owner reviewed the result: it is internally consistent and within the read limits, no repeat read is needed, and nothing calls for reverting the inert code.

### Reads

| Source | Fetched | Cap | Truncated | In flight at report |
|---|---|---|---|---|
| `compiles` (window 2026-11-07T19:43Z to 2026-12-07T19:43Z) | 1,201 | 100,000 | no | 0 |
| `tasks` language lookups | 1,202 | 50,000 | no | 0 |
| `tasks` code lookups (L0000 only) | 274 | 20,000 | no | 0 |
| `commands` documents | 1 | 5,000 | no | 0 |
| Count aggregations | 56 queries | n/a | no | n/a |

Nothing was unresolved: no missing task, language or code, and no bad chain id. The deadline wasn't reached.

### Results

**L0000 tasks** in the window's chains: 274 distinct.

| Class | Tasks |
|---|---|
| JSON data-task shape (exempt, D1) | 120 |
| `use` (exempt, D4) | 6 |
| Eligible for interpretation: constant | 144 |
| Eligible for interpretation: reads input | 4 |

So 148 distinct tasks are eligible. Overall, 111,132 tasks have `lang "0000"` and none has `"L0000"`.

**Compile records** (whole-chain store entries in the window):

| Role | Records | Summed `count` |
|---|---|---|
| No L0000 | 928 | 3,299 |
| Exempt L0000 stages only | 127 | 139 |
| An authored L0000 stage at the head | 143 | 582 |
| An authored L0000 stage at the tail | 3 | 6 |
| In the middle | 0 | 0 |

So 146 compile records contain an authored L0000 stage. Across them, authored stages have 19 neighbouring stages (14 constant L0000, 3 `use` L0000, 2 data tasks), so most are a lone L0000 program.

**Pins (plan §4)**
- **Commands:** 1 non-terminal command, with no L0000 stage.
- **`l0000`:** admitted plans pin 3 revisions: `rmv5mguhi` (18), `rmvpfi6qb` (17) and `rmvfgwjmz` (5), 40 in total.
- **`l0000r`:** admitted plans pin 8 revisions, 227 in total: `rmw8gtkc2` (153), `rmvv1zoul` (33), `rmx7yxzh0` (24), `rmw45hiib` (7), `rmw6otj5l` (4), `rmvtxygjb` (3), `rmvtunrmt` (2) and `rmw7zi7jk` (1).
- C7 releases neither service, so no pinned revision is retired.

### What this does and doesn't measure

- **It covers the selected whole-chain store records only:** non-interpreted chains without a connection, compiled in the window.
  - Interpreted chains (for example an L0179 item over a data task) and connection chains aren't in that store, so they aren't counted.
  - So these counts understate how often data tasks run, and don't measure L0000 use in those chains.
- **The six `use` tasks** describe L0000 only. They can't size the pre-existing schema-cache issue across the other kernel languages, which needs its own measurement.

## The B drives (2026-12-07/08)

`drives/`: each drive's report as the CLI wrote it. They hold counts, latencies, the failure and the budget used, and no ids, tokens or programs.
- `drive-1-2026-12-07.json`: stopped at a `c7-off` cold expected-value check (the drive's L0002 fixture; #562).
- `drive-2-2026-12-07.json`: gates failed on shape 3 (an interpreted L0000 stage cost the chain its whole-chain store; D1c, #564) and shape 4. Its report predates saved latency stats.
- `drive-3-2026-12-08.json`: candidate `api-rmxdyvyl2-af9303`. Correctness, attribution and the non-exempt gates passed; the symmetric exempt gate failed with `c7-on` faster. **This result is kept as recorded.**
- `drive-3-reevaluated.json`: the same report re-judged offline under the owner's amended, one-sided exempt rule (2026-12-08). It passes. This re-evaluation is not a new drive.
- `isolation-1-2026-12-08.json`: cache isolation, run once (02:11:20Z, 39 s) from `8e95465e` after its seven CI checks, against the unchanged candidate and production `api-rmxdt0ck7-626d50`. It passed:
  - 60 fresh chains, each read off → on → off with the expected value;
  - the first `c7-on` read missed for all 50 chains with an L0000 stage;
  - the second `c7-off` read hit for all 40 all-legacy chains;
  - separate `rust-1` and `interp-1` compile documents for all 30 exempt or fallback chains;
  - 0 of 230 requests answered 5xx, and every budget line was exactly at its cap.

## Activation and closeout (2026-12-08)

`closeout-2026-12-08.json` records the promotion of `api-rmxdyvyl2-af9303` (the staged image, not rebuilt) and the checks after it.

**A re-baseline exception.** The first `promote` was refused by the drift check. The service had moved from generation 355 to 356 because the operator removed the stale tag `rmxduj1gf-116db2` after staging; that removal was approved, and the template and traffic were identical. The owner approved a one-time re-baseline: only the receipt's `stagedFingerprint` was updated, after a fresh read showed that exact state. The original receipt and evidence are preserved. The record holds the old and new fingerprint and receipt hashes. Every other promotion check ran unchanged.

**After promotion:**
- **Canary** `canary-hgsqk`: 33/33 (production runs report 33; tag runs add 3).
- **Synthetic checks**, 9/9 on the second run: interpreted L0000 (shapes 1 and 2), fallback (3) and exempt upstream `use` (6), cold and repeat, plus a form-state compile. Totals: 30 of 30 api requests and at most 16 of 20 new task documents. The first run failed every check because of the operator script's own bug: it compared the reply envelope instead of `data.data`. Shape 4 didn't fit the remaining budget; it passed drive 3 and isolation on the candidate.
- **Thumbnail capture and same-key replay**, through the database-read wrapper: 6/6.
- **Log scan:** no 5xx responses and no error-severity entries since promotion.
- **The `/form` purge** in Cloudflare is the owner's step; no Cloudflare credentials are in the operator environment.

No Policy release or IAM grant was part of this. The legacy command stays held.

Operator verification, not independent review.

