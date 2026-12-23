# L0000

The root Graffiticode language: base compiler, lexicon, and inheritance contract that child languages extend.

> **Rust is production.** `crates/` is L0000 in Rust, which serves production (Cloud Run
> service `l0000r`). The TypeScript L0000 in `packages/core` is kept as its test mirror and is
> the published kernel; the TypeScript server that ran it is retired and deleted.

## Packages

- **`packages/core`** (`@graffiticode/l0000`) — the language core: compiler, lexicon, and JSON
  Form spec (`packages/core/spec`). Published to npm and consumed by every language's TypeScript
  mirror; here it is the test mirror of the Rust. Its own npm project with its own lockfile, not
  a workspace.
- **`packages/view`** (`@graffiticode/l0000-view`) — the shared View harness (React) inherited by
  child languages, plus the base JSON Form renderer. The only npm workspace.

## Requirements

- Node.js `>=22` (see `.nvmrc`)
- npm 10.9.2 (declared via `packageManager`)

## Common scripts

Run from this directory:

```bash
npm ci                 # root: the view and tooling
npm run mirror:install # packages/core, its own npm project
npm run build          # the view library and its embed bundle (the View only)
npm test               # test:mirror (packages/core), then test:differential
npm run lint           # eslint across the directory
npm run format         # prettier write
npm run publish:kernel # build and publish @graffiticode/l0000 (manual, owner)
npm run publish:view   # build and publish @graffiticode/l0000-view (manual, owner)
# release: npm run deploy -- l0000r, from the graffiticode repository root
```

## Rust implementation

`crates/` holds L0000 in Rust: the kernel (`crates/core`, which Rust child languages build on)
and a language server (`crates/server`, binary `l0000r`), which production runs. It is released
to its own Cloud Run service, `l0000r`.

```bash
cargo test            # needs no Node and no network
npm run rust:build    # ./static, then the release binary (target/release/l0000r)
npm run rust:dev      # run it on :50000
npm run rust:static   # ./static: the View bundle and the spec assets (tools/build-static.mjs)
```

See `CLAUDE.md` for the details.
