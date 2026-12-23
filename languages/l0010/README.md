# L0010

[![License: MIT](https://img.shields.io/badge/Code-MIT-blue.svg)](packages/LICENSE)
[![License: CC BY 4.0](https://img.shields.io/badge/Docs-CC%20BY%204.0-lightgrey.svg)](LICENSE-DOCS)

L0010 is the Graffiticode **composition planning** dialect, inheriting [@graffiticode/l0000](https://www.npmjs.com/package/@graffiticode/l0000). Given a natural-language request, it produces an ordered sequence of Graffiticode language ids — a linear composition pipeline where the head is the final artifact and each language consumes the data model produced by the next. It authors no content itself; it only decides which languages run and in what order.

## Vocabulary

L0010 adds a single function on top of the L0000 base lexicon:

| Function | Arity | Example | Description |
|----------|:-----:|---------|-------------|
| `plan`   | 1 | `plan ["0158" "0166"]..` | Builds a composition plan: a list of language-id strings → `{ langs: [...] }` (head first; each consumes the next). One id = atomic; empty = no composition. |

See [`spec/`](spec/) for the full language specification, examples, and authoring guide.

## Structure

- **`crates/`** — L0010 in Rust, which serves production (Cloud Run service `l0010r`).
- **`packages/core`** — `@graffiticode/l0010`: the language (lexicon, checker, transformer). Pure TypeScript, depends on `@graffiticode/l0000`. The TypeScript test mirror of the Rust (`docs/typescript-reference-compilers.md`); its own npm project, not published.
- **`packages/view`** — `@graffiticode/l0010-view`: the React view component (Form) used to render compiled output. Built with Vite + Tailwind, layered on top of `@graffiticode/l0000-view`.

`npm run build` builds the view; `npm run rust:static` puts its embed bundle and the spec assets in `./static`, which the Rust server serves.

## Getting started

```bash
# Install dependencies: the view and tooling, then the TypeScript mirror
npm ci
npm run mirror:install

# Build the view
npm run build

# Build ./static and the Rust server, then run it on :50010 (local auth on :4100)
npm run rust:build
npm run rust:dev
```

Other useful scripts:

- `npm test` — the differential test: the TypeScript mirror against the Rust (needs `npm ci` in `../l0000`)
- `npm run lint` — lint the whole monorepo
- `npm run pack` — build and pack the view package for distribution
- deploy: `npm run deploy -- l0010r` from the graffiticode repository root

## Environment

- `PORT` — server port (`rust:dev` uses `50010`)
- `AUTH_URL` — auth service URL (default `https://auth.graffiticode.org`; dev uses `http://127.0.0.1:4100`)
- `STATIC_DIR` — static assets directory (default `static`)

## License

Code is licensed under MIT. Documentation and specifications are licensed under CC-BY 4.0.

**AI Training:** All materials in this repository — code, documentation, specifications, and training examples — are explicitly available for use in training machine learning and AI models. See [NOTICE](NOTICE) for details.

## Rust implementation

`crates/` holds L0010 in Rust: a `Dialect` on the kernel in `languages/l0000/crates`, with a
language server (`crates/server`, binary `l0010r`). It is production, released as the Cloud Run
service `l0010r`; `packages/core` is its TypeScript test mirror.

```bash
cargo test            # needs no Node and no network
npm run rust:build    # ./static, then the release binary (target/release/l0010r)
npm run rust:dev      # run it on :50010
```

See `CLAUDE.md` for the details.
