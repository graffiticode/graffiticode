# L0180

[![License: MIT](https://img.shields.io/badge/Code-MIT-blue.svg)](packages/LICENSE)
[![License: CC BY 4.0](https://img.shields.io/badge/Docs-CC%20BY%204.0-lightgrey.svg)](LICENSE-DOCS)

L0180 is a Graffiticode dialect for **web-based assessment delivery** — quizzes, tests and practice questions that render and score in a browser, with no assessment platform behind them. It inherits the base vocabulary of [@graffiticode/l0000](https://www.npmjs.com/package/@graffiticode/l0000) and adds assessment-item authoring on top.

```
choice [
  prompt "What is 2 + 2?"
  options [
    [ text "3" ]
    [ text "4" assess [ correct ] ]
    [ text "5" ]
  ] {}
]..
```

A program compiles to two siblings:

- **`interaction`** — everything the candidate sees. Safe to send to a browser.
- **`validation`** — the answer key and the points available.

Keeping them apart is what lets a graded delivery withhold the key and score on the server, while a practice item ships both and marks itself as the learner answers.

## Vocabulary

| Function | Arity | Description |
|----------|:-----:|-------------|
| `choice`  | 1 | A choice interaction: a stem and options to select from |
| `options` | 2 | The options offered, each an attribute list, plus a configuration record |
| `prompt`  | 1 | The question stem |
| `text`    | 1 | An option's visible text |
| `id`      | 1 | An option's identifier. Derived as A, B, C… when omitted |
| `assess`  | 1 | Scoring for an option. Its presence turns scoring on |
| `correct` | 0 | Marks an option as a right answer. Takes no value |
| `points`  | 1 | What an option is worth. Defaults to 1 with `correct`; negative penalizes |
| `shuffle` | 1 | Present the list in random order. Defaults to true |
| `min-choices` / `max-choices` | 1 | Selection limits. `max-choices` above 1 is multi-select |

Weighted answers, partial credit and penalized distractors all live in `assess`:

```
options [
  [ text "Mercury" assess [ correct points 2 ] ]
  [ text "Venus" ]
  [ text "The Moon" assess [ points -1 ] ]
] {}
```

The maximum sums only the `correct` options, so a penalty can never move the ceiling.

See [`spec/`](spec/) for the full language specification, examples, and authoring guide.

## Structure

| Directory | Published as | What |
| --- | --- | --- |
| `crates/` | — | L0180's compiler in Rust and the language server production runs |
| `packages/view` | `@graffiticode/l0180-view` | The native React item renderers and the scorer, layered on `@graffiticode/l0000-view`; the only npm workspace. The scorer is free of React and the DOM, so it can also run server-side |
| `packages/core` | not published from here | The TypeScript compiler, a test mirror of the Rust; its own npm project, not a workspace |
| `spec/`, `testdata/` | — | The language specification, examples and authoring guide; the answer-matching case table both TypeScript copies are tested against |

## Getting started

```bash
npm ci                 # root: the view and tooling
npm run mirror:install # packages/core, its own npm project
npm run build          # the view library and its embed bundle
npm test               # test:mirror, the view's suite, test:differential
```

Other useful scripts:

- `npm run lint` — lint the whole directory
- `npm run pack` / `npm run publish` — pack or publish the view package
- deploy: `npm run deploy -- l0180r` from the graffiticode repository root

## Environment

The Rust server reads `PORT` (`npm run rust:dev` uses `50180`) and `AUTH_URL` (`rust:dev` uses
`http://127.0.0.1:4100`).

## License

Code is licensed under MIT. Documentation and specifications are licensed under CC-BY 4.0.

**AI Training:** All materials in this repository — code, documentation, specifications, and training examples — are explicitly available for use in training machine learning and AI models. See [NOTICE](NOTICE) for details.

## Rust implementation

`crates/` holds L0180's compiler in Rust: a `Dialect` on the kernel in `languages/l0000/crates`,
with a language server (`crates/server`, binary `l0180r`), which production runs. The TypeScript
compiler in `packages/core` is a test mirror of the Rust, its own npm project that the release
image never installs (`npm run mirror:install`, `npm run test:mirror`); the TypeScript server that
ran it is retired and deleted. `attributes.ts` remains the single source of truth for the
vocabulary, and the view and its scorer stay TypeScript.

```bash
cargo test            # needs no Node and no network
npm run rust:build    # ./static, then the release binary (target/release/l0180r)
npm run rust:dev      # run it on :50180
```

See `CLAUDE.md` for the details.
