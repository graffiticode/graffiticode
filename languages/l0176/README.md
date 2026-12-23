# L0176

[![License: MIT](https://img.shields.io/badge/Code-MIT-blue.svg)](packages/LICENSE)
[![License: CC BY 4.0](https://img.shields.io/badge/Docs-CC%20BY%204.0-lightgrey.svg)](LICENSE-DOCS)

L0176 is a Graffiticode dialect (child of [@graffiticode/l0000](https://www.npmjs.com/package/@graffiticode/l0000)) for building **Learnosity assessment integrations**. It compiles Graffiticode programs into Learnosity API requests (Items and Questions APIs) and renders them via a React frontend that loads the Learnosity browser SDK. It is the modern-architecture successor to **L0158** (built on the older `@graffiticode/basis` compiler); the vocabulary and compiled output are a faithful, byte-compatible port.

> **Rust is production.** `crates/` is L0176 in Rust, which serves production (Cloud Run
> service `l0176r`). The TypeScript compiler in `packages/core` is kept as its test mirror; the
> TypeScript server that ran it is retired and deleted.

It inherits L0000's base functional vocabulary (arithmetic, lists, lambdas, `map`/`filter`/`reduce`, pattern matching, tags, `set-var`/`get-val-public`/`get-val-private`) and adds the Learnosity vocabulary.

## Vocabulary

A canonical program:

```
set-var "lrn-id" get-val-public "itemId"
items [item [questions [mcq []] {}]] {}..
```

L0176 adds on top of the L0000 base lexicon:

- **Block keywords:** `init`, `items`, `item`, `questions`. (`author` was removed with registry v7: L0176 doesn't open the Author Site; L0177 plans Author API integrations.)
- **Question types (arity 1):** `mcq`, `shorttext`, `longtext`, `plaintext`, `clozetext`, `clozeassociation`, `clozedropdown`, `clozeformula`, `choicematrix`, `orderlist`, `classification`, `bowtie`, `custom`, `token-highlight`.
- **Attributes (arity-1 members):** `stimulus`, `options`, `valid-response`, `validation`, `possible-responses`, `template`, `columns`, `list`, `column-titles`, `max-selection`, `method`, `metadata`, `params`, `save-to-itembank`, and more.
- **Metadata members (arity 1):** `tags`, `notes`, `distractor-rationale`, `acknowledgements`, `description`, `source`, `difficulty-level`.

See [`spec/`](spec/) for the full language specification, examples, and authoring guide.

## Structure

- **`crates/`** — L0176 in Rust, the language and its server (`l0176r`), which production runs.
- **`packages/core`** — `@graffiticode/l0176` (not published): the TypeScript language (lexicon, checker, transformer), kept as the test mirror of the Rust. Its own npm project with its own lockfile, not a workspace; depends on `@graffiticode/l0000`.
- **`packages/view`** — `@graffiticode/l0176-view`: the React view component (Form) used to render compiled output. Built with Vite + Tailwind, layered on top of `@graffiticode/l0000-view`. The only npm workspace.
- **`spec/`** — the language specification, examples and authoring guide.

`npm run rust:static` builds the View's embed bundle and the spec assets (`tools/build-static.mjs`) into `./static`, which the Rust server serves.

## Getting started

```bash
npm ci                 # root: the view and tooling
npm run mirror:install # packages/core, its own npm project
npm run build          # the View only (library and embed bundle)
npm test               # test:mirror (packages/core), the View's tests, test:differential
npm run rust:dev       # the Rust server on :50176
```

Other useful scripts:

- `npm run lint` — lint the whole directory
- `npm run pack` — build and pack the view package for distribution
- `npm run publish` — publish `@graffiticode/l0176-view` (the mirror is not published)
- release: `npm run deploy -- l0176r` from the graffiticode repository root

## Environment

The Rust server reads:

- `PORT` — server port (default `50176`)
- `POLICY_URL` / `BROKER_URL` — policy authority and credential broker. Every Learnosity signature and item-bank write goes through them: a selected connection's credential, or for a compile with no connection a system preview session on Graffiticode's own connection (preview signing only). The service holds no Learnosity secret.
- `AUTH_URL` — auth service URL (default `https://auth.graffiticode.org`; dev uses `http://127.0.0.1:4100`)
- `PREFLIGHT_GATEWAYS` — the gateway accounts allowed to preflight, and the only callers whose no-connection previews are signed

## License

Code is licensed under MIT. Documentation and specifications are licensed under CC-BY 4.0.

**AI Training:** All materials in this repository — code, documentation, specifications, and training examples — are explicitly available for use in training machine learning and AI models. See [NOTICE](NOTICE) for details.

## Rust implementation

`crates/` holds L0176 in Rust: a `Dialect` on the kernel in `languages/l0000/crates`, with a
language server (`crates/server`, binary `l0176r`), which production runs. Signing and saving
go through policy and the broker exactly as in TypeScript. The TypeScript compiler in
`packages/core` is a test mirror of the Rust, its own npm project that the release image never
installs (`npm run mirror:install`, `npm run test:mirror`); the TypeScript server that ran it is
retired and deleted.

```bash
cargo test            # needs no Node and no network
npm run rust:build    # ./static, then the release binary (target/release/l0176r)
npm run rust:dev      # run it on :50176
```

See `CLAUDE.md` for the details.
