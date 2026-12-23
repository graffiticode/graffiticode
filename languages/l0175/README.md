# L0175

[![License: MIT](https://img.shields.io/badge/Code-MIT-blue.svg)](packages/LICENSE)
[![License: CC BY 4.0](https://img.shields.io/badge/Docs-CC%20BY%204.0-lightgrey.svg)](LICENSE-DOCS)

L0175 is a Graffiticode dialect (child of [@graffiticode/l0000](https://www.npmjs.com/package/@graffiticode/l0000)) for composing **5th-grade English Language Arts assessment items** — Smarter Balanced · Grade 5 · Claim 1 (Reading), Targets 1, 2, 4, 8, 9, 10, 11 and 13 (Key
Details, Central Ideas, Reasoning & Evidence, Word Meanings, Text Structures & Features). The
example below is Target 4. Target 13 also takes section `headings` and dual-text sets (`stimuli`).

A program authors, inline, a *superset* of tagged content for one passage (or, for Target 13,
two texts) —
candidate inference `claim`s and evidence `source`s — plus one or more intended `outcome`s.
The compiler **composes** each outcome by selecting the best-fitting content and assembling
a finished item in one of three task models: `ebsr` (two-part selected response),
`hot-text` (select text), or `short-text` (constructed response). It selects and validates
authored content against the guideline; it does not generate content.

## Example

```
passage "The Tide Pool"
type literary
lines [ "Mara crouched at the edge of the tide pool, ignoring the picnic behind her." ]
claims [ claim id "c1" status supported dimension character subject "Mara"
  text "Mara is more interested in the tide pool than in the picnic." cites ["e1"] {} ]
evidence [ source id "e1" line 1 status directly-supports supports ["c1"] {} ]
outcomes [ outcome type ebsr dimension character subject "Mara" standard rl-1 {} ]
{}..
```

See [`spec/`](spec/) for the full vocabulary, examples, and authoring guide, and [`guidelines/`](guidelines/) for the source SBAC guideline PDFs.

## Structure

| Directory | Published as | What |
| --- | --- | --- |
| `crates/` | — | L0175 in Rust: the compiler and the language server production runs |
| `packages/view` | `@graffiticode/l0175-view` | The React view (Form) that renders compiled output, layered on `@graffiticode/l0000-view`; the only npm workspace |
| `packages/core` | not published from here | The TypeScript compiler, a test mirror of the Rust; its own npm project, not a workspace |
| `spec/` | — | The vocabulary, examples, authoring guide, and `targets.json`, the per-target data |

## Getting started

```bash
npm ci                 # root: the view and tooling
npm run mirror:install # packages/core, its own npm project
npm run build          # the view library and its embed bundle
npm test               # test:mirror, the view's specs, test:differential
```

Other useful scripts:

- `npm run lint` — lint the whole directory
- `npm run pack` / `npm run publish` — pack or publish the view package
- `npm run deploy -- l0175r` from the graffiticode repository root — release the Rust server

## Environment

The Rust server reads `PORT` (`npm run rust:dev` uses `50175`) and `AUTH_URL` (`rust:dev` uses
`http://127.0.0.1:4100`).

## License

Code is licensed under MIT. Documentation and specifications are licensed under CC-BY 4.0.

**AI Training:** All materials in this repository — code, documentation, specifications, and training examples — are explicitly available for use in training machine learning and AI models. See [NOTICE](NOTICE) for details.

## Rust implementation

`crates/` holds L0175 in Rust: a `Dialect` on the kernel in `languages/l0000/crates`, with a
language server (`crates/server`, binary `l0175r`). It is production (`l0175r`). The TypeScript
compiler in `packages/core` is a test mirror of the Rust, its own npm project that the release
image never installs (`npm run mirror:install`, `npm run test:mirror`); it is the source of the
conformance fixtures and the RAG helpers (`embedding.ts`, `verify-example.ts`, not ported). The
TypeScript server that ran it is retired and deleted.

```bash
cargo test            # needs no Node and no network
npm run rust:build    # ./static, then the release binary (target/release/l0175r)
npm run rust:dev      # run it on :50175
```

See `CLAUDE.md` for the details.
