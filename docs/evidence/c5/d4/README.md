# C5 D4 with C5c: retiring L0013's compile bridge, and the old bucket's grants

**Status: D4 live (2026-12-06, api `rmxca25fz-35bf7c`); C5c incomplete.** The grants are removed and
the policy and Troubleshooter checks pass. The 33 object ACLs were read on 2026-12-07: six objects are
owned by the L0013 accounts, which awaits the owner's decision; see [Step 35](../../../capability-policy-iam-review.md#step-35-d4-with-c5c-l0013s-bridge-off-and-the-old-buckets-grants-d4-live-c5c-incomplete-six-objects-owned-by-l0013-accounts).
The owner waived the rest of the observation window on 2026-12-06; the notice is
https://github.com/orgs/graffiticode/discussions/548.
The runbook is [Step 35](../../../capability-policy-iam-review.md#step-35-d4-with-c5c-l0013s-bridge-off-and-the-old-buckets-grants-d4-live-c5c-incomplete-six-objects-owned-by-l0013-accounts).

## The decision (owner, 2026-12-05)

- **New captures require sign-in.** The public-capture exception for anonymous callers ends
  ([C5 plan, decision 4](../../../c5-l0013-commands-plan.md#4-the-public-capture-exception-bridge-only-for-anonymous-callers)).
  Anonymous capture only ever ran through the compile bridge, so turning the bridge off ends it.
- **Thumbnails stay public.** `gs://graffiticode-thumbnails` keeps `allUsers:
  roles/storage.legacyObjectReader`, so anyone can view a thumbnail by its URL.
- **Signed-in non-owners** may still capture a public item through `POST /command`. Policy records
  it with `publicCapture: true`, under the per-item rate limit.

## What changes

- **api:** `BRIDGE_L0013=off`. A compile that reaches an L0013 capture starts nothing:
  - A key that already holds a command is answered from its record.
  - Anything else is refused `bridge-retired`, naming `POST /command`.
  - An anonymous caller's refusal also says to sign in.
  - Retirement now applies when any of a chain's writes is in a retired language, not only the
    first.
- **Canary:** with `--snap`, against an api with `BRIDGE_L0013=off`, it also checks that a compile
  of the same capture is refused and captures nothing (`snap compile: bridge retired`).
- **C5c:** `l0013-run` and `l0013r-run` lose `roles/storage.objectAdmin` on
  `gs://graffiticode.appspot.com`, in one etag-protected edit (`scripts/c5c/old-bucket-grants.js`).
  Neither then holds any role on either thumbnails bucket.

## Bridge usage, 2026-11-29 to the console's D3 promotion

Source: the api's `bridge` telemetry lines, cross-checked against Policy's L0013 command documents
and l0013r's request log. Aggregates are in [`bridge-usage-2026-12-06.json`](bridge-usage-2026-12-06.json).
No tokens, URLs, user ids or raw user agents are recorded.

| Window | Language | Known canary | Other callers |
|---|---|---|---|
| 7 days before promotion | L0013 | 9 lines (8 canary keys, 1 operator replay as the canary) | 6 lines: one signed-in user, all `failed`, browser or no user agent, 2026-12-04 22:00–22:03Z |
| 7 days before promotion | L0176 | 33 lines: the 6-hourly canary's `retired-refused` check | none |
| after promotion (read at about 20 minutes) | L0013 | none (the D3 canary capture went through `POST /command`) | none |

- **No anonymous L0013 capture in the window.** The 41 anonymous L0013 commands Policy has ever
  recorded were the C5a gate and C5d staged-drive runs, from 2026-11-18 to 2026-11-24.
- **The six other-caller lines** are the L0187 capture failures reported on 2026-12-04 (fixed by
  #543). They came from the console before D3, which used the bridge then.
- **Since D3**, the console captures through `POST /command`. No client outside the console and the
  canary has been seen using the L0013 bridge.

**Coverage limits:**
- **Activation:** L0013 bridge lines start at C5d activation (2026-12-04), so the 7-day window holds
  about 34 hours of them. Before that, l0013r's request log shows 2 compiles in the window.
- **Unlogged compiles:** the bridge writes no line for a compile it hands back before deciding (a
  preflight refusal or outage, no runner, `worker-unsupported`). None of those starts a command.
- **Client family** comes from the caller-controlled User-Agent.
- **The after window was read at about 20 minutes.** Read it again through 2026-12-07T03:23:56Z (24
  hours after the latest possible promotion time), with the same query, before the release. It gates
  the release, not the merge.

## Proposed transition notice

To publish before the api release, wherever API changes are announced:

> **L0013 thumbnail captures now go through POST /command and require sign-in.** From
> &lt;date&gt;, a compile (`POST /compile` or `GET /data`) that would capture a thumbnail is refused
> with `bridge-retired` and starts nothing. Send the capture as `POST /command { id, data,
> idempotencyKey }`, signed in, with one idempotency key per capture, reused for every retry of it.
> The console's "Generate thumbnail" already does this. Anonymous captures are no longer accepted.
> Thumbnails remain publicly viewable at their URLs. Signed-in users may still capture public items
> they don't own, subject to the per-item rate limit. A compile retried with a key that already
> holds a capture is still answered from that capture's record.

**Owner, 2026-12-06:** approved for the day of the release, with no deprecation period, provided the
completed observation window finds no unexplained callers. If it does, the release waits, and the
notice goes out first, with a date at least a week out.

## C5c verification (owner, 2026-12-06)

C5c is checked by **configuration verification**, not an observed denial:
- **The two policy readbacks:** `check` requires both, well formed. Missing or malformed evidence fails.
- **Policy Troubleshooter:** each account, each bucket, create and delete, must answer
  `ALLOW_ACCESS_STATE_NOT_GRANTED`. An unknown or incomplete result stops the rollout.
- **ACLs, read separately:** the Troubleshooter doesn't evaluate Cloud Storage ACLs.

`l0013r-run`'s `objectAdmin` on `gs://graffiticode-l0013-evidence` stays unchanged; it doesn't block
C5c.
