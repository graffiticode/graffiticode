# Interpreter storage and the policy database

As of 2026-12-28.

## Summary

Only interpreters that cause external effects need authoritative storage: immediate commands (live today) and durable runs (planned, Track E). Identity and read-only interpreters keep no state of their own; at most the platform caches some of their results.

The authoritative records live in Policy's named Firestore database, `policy`, for three reasons. Records that must change together already live there. Policy enforces fencing on every effect, so it must read the fencing state directly. And keeping the records in Policy keeps authority out of the API, which only acts as the worker.

## Storage by interpreter kind

These kinds can be combined: a durable run can also produce an expiring projection ([interpreter design](graffiticode-interpreter-design.md) §6).

| Kind | What it does | Authoritative storage | Cached results | Status |
| --- | --- | --- | --- | --- |
| Identity | `get` returns the model unchanged | None; the compiled model is stored as today | None needed; the API skips the interpreter call | Live |
| Immediate projection | `get` computes a fresh result, such as a signed Learnosity preview or L0185's fetched data | None; the result is rebuilt from the model | Stage result cache or API result cache, only for unsigned, viewer-independent results, until `expiresAt`. Results carrying credentials are never cached on the server | Live |
| Immediate command | `start` runs one bounded invocation, such as L0176 item-bank saves and L0013 snapshots (B5) | `policy` database: `commands/{commandId}` with lease, fencing generation, stage bindings and `outcomes/…`. Broker: `receipts/{sha256(opid)}` per provider write. API: one immutable artifact per invocation in `storage/artifacts.js` | The published artifact is read by connection and publication views | Live |
| Durable run | `start` creates a long-lived execution with timers, events and approvals (Track E, first consumer L0188) | `policy` database: run records, event logs, interrupts, manifest references, checkpoints (D-6) | API database: projections and named outputs in `run-artifacts/…`, rebuilt from `policy` | Planned |

## Durable run layout (D-6)

Run state, manifests and checkpoints share one transactional store, the `policy` database; chunk content and named outputs live elsewhere and are reached by reference.

```mermaid
flowchart LR
  API["API (worker)"] -- command calls --> Policy["Policy service"]
  API -- reads, writes --> APIDB
  Policy -- one transaction --> PDB
  PDB["<b>policy database</b> (Firestore, authoritative)<br/>command records<br/>run records, stateVersion<br/>event logs<br/>interrupts<br/>manifest references<br/>checkpoints<br/>save heads"]
  PDB -- digest refs --> OBJ["<b>Object storage</b><br/>chunk content, addressed by digest<br/>written before its reference commits<br/>orphans collected"]
  PDB -- outbox --> APIDB["<b>API database</b> (Firestore, rebuildable)<br/>result cache<br/>invocation artifacts<br/>named outputs: run-artifacts/…"]
```

Policy commits every state change in one transaction. Chunks are written to object storage first and referenced by digest, so an orphaned chunk is harmless. Sealed manifests reach the API database through an outbox.

## Why the policy database

Policy already holds the records that durable state must commit with, and it is the one service trusted to decide what has happened.

### Records that change together share a transaction

A Firestore transaction can't span two named databases, so the state goes where its partners already are.

- **Key allocation.** Policy's idempotency-key allocation (D2a) lives in `policy`. A command's id and protocol must be written atomically with its key ([B5 plan](b5-commands-plan.md) §2.1).
- **Saves.** One Policy transaction creates or advances the save head, allocates the attempt's command record and records the dispatch intent. The head can never point at an attempt that has no record (D-5).
- **Durable runs.** An artifact-manifest append and its processing checkpoint commit together. So run records, event logs, interrupts, manifest references and checkpoints share one store (D-6).

### Policy enforces the fencing, so it reads the fencing state

- **Each step.** `authorizeStep` requires an unexpired lease and exactly the current fencing generation. Session and execution tokens carry `cmd` and `fg` claims bound to that generation.
- **Each wakeup.** For durable runs (E3), Policy re-checks revocation before minting fresh, scoped tokens.

If the lease and generation lived elsewhere, Policy would authorize against a copy that could be stale. A worker that had lost its lease might still get tokens.

### Authority stays out of the worker

- **The API is the worker.** It calls Policy's command endpoints and never writes the record directly.
- **IAM enforces it.** Each service's `datastore.user` grant is limited to its own database, so `api-run` cannot write to `policy`.
- **Outcomes come from settlement only.** Only Policy and Broker settlement decides an outcome; an API error, a timeout or a compiler never does.

A compromised or buggy API or language server therefore can't forge a run's state or mark a write as done.

## What stays in the API database

Anything that needs no authority stays in the API's database and can be rebuilt from `policy`.

- **The API result cache** holds the current form-facing projection. It is not the source of truth for a durable run, and an evicted entry is rebuilt from the authoritative state ([interpreter design](graffiticode-interpreter-design.md) §7).
- **The per-invocation artifact store** (`packages/api/src/storage/artifacts.js`, sequenced by `artifact-heads`) is unchanged. It still holds one immutable result per invocation.
- **Named outputs** of a durable run, such as a dataset and an exceptions list, go to a new store at `run-artifacts/{runId}/artifacts/{artifactId}/versions/{manifestVersion}`. Each sealed manifest version arrives through an outbox, delivered at least once and published idempotently. A repeat with the same digest is acknowledged; a different digest is refused.

## Status and sources

Immediate commands are live in production. Durable runs are designed but not built: no run-record code exists in `packages/` yet, and the work is the execution observation plan's W2 (Track E steps E1 and E2). Timers and recovery are planned as extensions of the existing `sweep.js` and scheduler, not a new workflow engine. Temporal is named only as a possible implementation.

Sources:

- [execution-observation-plan.md](execution-observation-plan.md): D-5 (save head), D-6 (one transactional store), W2 (run substrate), the outcome rule
- [b5-commands-plan.md](b5-commands-plan.md): §2.1 (why Policy owns the command record), §3 (the command record), §7 (settlement from receipts)
- [graffiticode-interpreter-design.md](graffiticode-interpreter-design.md): §6 (interpreter behaviour), §7 (state, projection and caching)
- [graffiticode-interpreter-plan.md](graffiticode-interpreter-plan.md): Track E, steps E1 to E4
- [capability-policy-iam-review.md](capability-policy-iam-review.md): per-database `datastore.user` conditions
- `packages/policy/src/main.ts`: opens the `policy` database (`POLICY_FIRESTORE_DB`)
