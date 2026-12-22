# L0003

[![License: MIT](https://img.shields.io/badge/Code-MIT-blue.svg)](packages/LICENSE)
[![License: CC BY 4.0](https://img.shields.io/badge/Docs-CC%20BY%204.0-lightgrey.svg)](LICENSE-DOCS)

L0003 is a Graffiticode dialect — the first child of [@graffiticode/l0000](https://www.npmjs.com/package/@graffiticode/l0000). It inherits L0000's base functional vocabulary (arithmetic, lists, lambdas, `map`/`filter`/`reduce`, pattern matching, tags) and adds a small set of UI primitives for rendering hello greetings, images, and themed output.

## Vocabulary

L0003 adds the following on top of the L0000 base lexicon:

| Function | Arity | Example | Description |
|----------|:-----:|---------|-------------|
| `hello`  | 1 | `hello "world"..` | Renders **hello, world!** |
| `image`  | 1 | `image "https://example.com/photo.jpg"..` | Renders an image at the given URL |
| `theme`  | 2 | `theme DARK hello "world"..` | Wraps a UI expression in a theme (`DARK` or `LIGHT`) with a toggle |
| `id`     | 2 | `id "tag" expr..` | Tags an expression with a stable identifier |

See [`spec/`](spec/) for the full language specification, examples, and authoring guide.

## Structure

- **`crates/`** — L0003 in Rust, which serves production (Cloud Run service `l0003r`).
- **`packages/core`** — `@graffiticode/l0003`: the language (lexicon, checker, transformer). Pure TypeScript, depends on `@graffiticode/l0000`. The TypeScript test mirror of the Rust (`docs/typescript-reference-compilers.md`); its own npm project, not published.
- **`packages/view`** — `@graffiticode/l0003-view`: the React view component (Form) used to render compiled output. Built with Vite + Tailwind, layered on top of `@graffiticode/l0000-view`.

`npm run build` builds the view; `npm run rust:static` puts its embed bundle and the spec assets in `./static`, which the Rust server serves.

## Getting started

```bash
# Install dependencies: the view and tooling, then the TypeScript mirror
npm ci
npm run mirror:install

# Build the view
npm run build

# Build ./static and the Rust server, then run it on :50003 (local auth on :4100)
npm run rust:build
npm run rust:dev
```

Other useful scripts:

- `npm test` — the differential test: the TypeScript mirror against the Rust (needs `npm ci` in `../l0000`)
- `npm run lint` — lint the whole monorepo
- `npm run pack` — build and pack the view package for distribution
- deploy: `npm run deploy -- l0003r` from the graffiticode repository root

## Environment

- `PORT` — server port (`rust:dev` uses `50003`)
- `AUTH_URL` — auth service URL (default `https://auth.graffiticode.org`; dev uses `http://127.0.0.1:4100`)
- `STATIC_DIR` — static assets directory (default `static`)

## License

Code is licensed under MIT. Documentation and specifications are licensed under CC-BY 4.0.

**AI Training:** All materials in this repository — code, documentation, specifications, and training examples — are explicitly available for use in training machine learning and AI models. See [NOTICE](NOTICE) for details.

## Rust implementation

`crates/` holds L0003 in Rust: a `Dialect` on the kernel in `languages/l0000/crates`, with a
language server (`crates/server`, binary `l0003r`). It is production, released as the Cloud Run
service `l0003r`; `packages/core` is its TypeScript test mirror.

```bash
cargo test            # needs no Node and no network
npm run rust:build    # ./static, then the release binary (target/release/l0003r)
npm run rust:dev      # run it on :50003
```

See `CLAUDE.md` for the details.
