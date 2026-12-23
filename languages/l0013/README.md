# L0013

[![License: MIT](https://img.shields.io/badge/Code-MIT-blue.svg)](packages/LICENSE)
[![License: CC BY 4.0](https://img.shields.io/badge/Docs-CC%20BY%204.0-lightgrey.svg)](LICENSE-DOCS)

L0013 is a Graffiticode dialect — the first child of [@graffiticode/l0000](https://www.npmjs.com/package/@graffiticode/l0000). It inherits L0000's base functional vocabulary (arithmetic, lists, lambdas, `map`/`filter`/`reduce`, pattern matching, tags) and adds a small set of UI primitives for rendering hello greetings, images, and themed output.

## Vocabulary

L0013 adds the following on top of the L0000 base lexicon:

| Function | Arity | Example | Description |
|----------|:-----:|---------|-------------|
| `hello`  | 1 | `hello "world"..` | Renders **hello, world!** |
| `image`  | 1 | `image "https://example.com/photo.jpg"..` | Renders an image at the given URL |
| `theme`  | 2 | `theme DARK hello "world"..` | Wraps a UI expression in a theme (`DARK` or `LIGHT`) with a toggle |
| `id`     | 2 | `id "tag" expr..` | Tags an expression with a stable identifier |

See [`spec/`](spec/) for the full language specification, examples, and authoring guide.

## Structure

- **`crates/`** — L0013 in Rust: the dialect, the headless-Chrome capture pipeline and the language server (`l0013r`), which production runs.
- **`packages/view`** — `@graffiticode/l0013-view`, the one npm workspace: the React view component (Form) used to render compiled output. Built with Vite + Tailwind, layered on top of `@graffiticode/l0000-view`.
- **`packages/core`** — `@graffiticode/l0013`: the TypeScript compiler, kept as a test mirror of the Rust. It is its own npm project, not a workspace, so the release image never installs it.
- **`spec/`** — the language specification. `tools/build-static.mjs` turns it into the public spec assets the Rust server serves.

## Getting started

```bash
npm ci                   # root: view and tooling
npm run mirror:install   # packages/core, its own npm project
npm run build            # the view library and its embed bundle
npm test                 # the mirror's suite, then the differential test
```

Other useful scripts:

- `npm run lint` — lint the whole monorepo
- `npm run pack` — build and pack the view package for distribution
- deploy: `npm run deploy -- l0013r` from the graffiticode repository root

## License

Code is licensed under MIT. Documentation and specifications are licensed under CC-BY 4.0.

**AI Training:** All materials in this repository — code, documentation, specifications, and training examples — are explicitly available for use in training machine learning and AI models. See [NOTICE](NOTICE) for details.

## Rust implementation

`crates/` holds L0013 in Rust: the dialect (`crates/core`), the headless-Chrome capture pipeline
(`crates/capture`) and a language server (`crates/server`, binary `l0013r`) on the kernel in
`languages/l0000/crates`. It is production.

```bash
cargo test            # the Chrome tests skip where no Chrome is installed
npm run rust:build    # ./static, then the release binary (target/release/l0013r)
npm run rust:dev      # run it on :50013
```

See `CLAUDE.md` for the details.
