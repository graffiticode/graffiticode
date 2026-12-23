# L0185 — fetch and shape data

A Graffiticode dialect that fetches JSON or CSV from a public https URL — or takes data written
inline — and reshapes it: filter, pick, rename, derive, group and summarize, sort, join. The
output is the transformed data itself. Built on `@graffiticode/l0000`. Replaces L0170.

```
sort-by ["revenue" DESC]
summarize {orders: COUNT revenue: [SUM "amount"]}
group-by ["region"]
where ["status" EQUALS "paid"]
fetch "https://l0185.graffiticode.org/data/sales.csv"
{}..
```

| Directory | Published as | What |
| --- | --- | --- |
| `crates/` | — | L0185 in Rust: the compiler, the guarded fetcher and the language server production runs |
| `packages/view` | `@graffiticode/l0185-view` | The Form (a record table or a JSON tree), for the shared View |
| `packages/core` | not published from here | The TypeScript compiler, a test mirror of the Rust; its own npm project, not a workspace |
| `spec/`, `data/` | — | The spec, and the sample data served at `/data/<file>` |

See `CLAUDE.md` for how it is built, and `spec/` for the language.

## Rust implementation

`crates/` holds L0185 in Rust: a `Dialect` on the kernel in `languages/l0000/crates`, with a
language server (`crates/server`, binary `l0185r`) that fetches through the same guarded HTTPS
fetcher. It is production. `attributes.ts` in the TypeScript mirror remains the single source of
truth for the vocabulary.

```bash
cargo test            # needs no Node and no network
npm run rust:build    # ./static, then the release binary (target/release/l0185r)
npm run rust:dev      # run it on :50185
```

See `CLAUDE.md` for the details.
