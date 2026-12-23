# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this
repository.

## What this is

L0183 is a Graffiticode dialect for **concept webs**: a hub in the centre, nodes on a circle
around it, and lines between them. A node or line with `assess` is a **blank** the learner fills
by dragging from a tray. It succeeds L0169 and is **not** source-compatible with it — see
"Relationship to L0169".

It is also the base of a **Learnosity custom question type**, embedded from L0176 with
`custom [lang "0183" …]`, exactly as L0179 is. That fixes the compiled output's shape; see
"The output contract".

> **Rust is production.** `crates/` is L0183 in Rust, which serves production (Cloud Run service `l0183r`). `packages/core` is the TypeScript compiler, kept as a test mirror of the Rust (`docs/typescript-reference-compilers.md`); it is its own npm project, which the release image never installs. `packages/view` (the Form and `./scoring`) and `packages/integrations/learnosity` are the npm workspaces.

## Commands

```bash
npm ci                   # root: view, Learnosity integration and tooling
npm run mirror:install   # packages/core, its own npm project (not a workspace)
npm run build            # view → view:embed → learnosity
npm test                 # test:mirror (core), view, test:differential
npm run lint             # ESLint over the directory
npm run -w packages/view dev   # the renderer on Vite alone; /dev.html is the fixture page
npm run rust:build && npm run rust:dev   # the Rust server on :50183 (local auth :4100)
```

Node 22, npm workspaces. `npm run rust:static` (`tools/assemble-static.mjs`) wipes and
repopulates `./static` from `tools/build-static.mjs` (the spec assets, from `spec/` alone),
`view/dist-embed` and `integrations/learnosity/dist`.

`test:differential` regenerates the conformance fixtures from the TypeScript mirror, fails if they
differ, and runs `crates/core`'s tests against them; it also needs `npm ci` in `../l0000`.

Tests are Vitest, per package. **The mirror's suite must run with `packages/core` as the cwd**
(`npm --prefix packages/core test -- src/errors.test.ts`): `docs.test.ts` reads `../../spec/*`
(the language root's `spec/`) relatively. Core tests compile through `src/harness.ts`
(`compile(src, data)`, `errorOf(src)`), which runs the real parser against the real lexicon.

Deploying: release with `npm run deploy -- l0183r` from the graffiticode repository root (deploy CLI; entry in root `deploy.json`, image from `configs/Dockerfile.l0183r.yaml`, runtime `l0183r-run`; see "Deploying the Rust server"). It updates env additively and carries the live
`--max-instances` forward (see L0182's "Deploying"). The `/form` cache headers
and the Cloudflare zone rule are documented in L0182's CLAUDE.md, and apply here unchanged.

## The dialect

The style is `console/docs/language-style-typed-chains.md` (this dialect is its reference
implementation). Read it before adding vocabulary.

- A **chain** describes one thing: arity-2 words, each taking its value and the rest of the
  chain, ending in a record — `text "Receptor" id "r" assess [expected] {}`. Nodes, edges, the
  hub and every settings record are chains.
- A **typed member** wraps a chain: `hub …`, `node …`, `edge …` are arity 1 and evaluate to
  `{node: {...}}`, so a member list can reject a member of the wrong kind.
- A **member list** is homogeneous and typed: `nodes [ node text "A" {} node text "B" {} ] {}`.
  The container is arity 2 and takes the list AND its settings chain. `{}` is the empty
  settings record, not a terminator.
- `assess` is the one chain word whose value is a bracket list: the arity-0 flags `expected`
  or `distractor`, and arity-1 `points`.

`concept-web` is arity 2 too: its parts (`hub`, `nodes`, `edges`), then the program's settings:

```
concept-web [ hub text "…" {} nodes [ … ] tray-align left {} ] title "…" theme DARK {}..
```

A blank carries its own answer: `node text "Mitochondria" assess [expected] {}`. The compiler
moves the text into the key and strips it from the drawn node. A distractor is a member too —
`node text "Chlorophyll" assess [distractor points -1] {}` — joins its list's tray, and is not
drawn.

### The tables drive everything

`src/attributes.ts` holds `chainFields` (arity 2), `memberFields` (arity 1) and `assessFields`
(arity 1 and 0). The lexicon entries and the Checker and Transformer methods are **generated**
from them, arity included. Never hand-write a word's handler. Only the containers
(`CONCEPT_WEB`, `NODES`, `EDGES`) and `PROG` are written out, in `compiler.ts`.

`validAttributes` (what each description accepts) and `validSettings` (what each settings
record accepts) are maintained by hand, and they are the highest-value check in the language: a
chain builds whatever record it is handed, so a misplaced word would otherwise compile clean and
do nothing. The error names the legal set **and where the word belongs** — "is a setting and
goes after the `]` of …", "belongs inside `assess [ … ]`", "is a member of `nodes`".
`memberList` checks each member's words as it goes, so an arity-1 word written in a chain
(`node text "B" points 2 {}` strands the `{}`) is blamed where it was written. `docs.test.ts`
holds `instructions.md`'s two container tables equal to them.

**A chain word written last before a `]`, without its `{}`, swallows the bracket and dies in the
parser** ("Too few arguments for TEXT"), which no compiler error can improve. L0182 removed
chaining over exactly this. L0183 chains everywhere by decision, for one uniform way of writing
properties; the instructions say "every `hub`, `node` and `edge` ends in `{}`" prominently for
that reason.

### Where validation goes

**Value checking lives in the Transformer, never the Checker.** `Checker.LIST` visits only
`elts[0]`, so a Checker rule fires on a list's first element and nowhere else. The Checker only
walks, and every arity-2 Checker method visits **both** children — `elts[1]` is the rest of the
chain, and walking only `elts[0]` silently drops every error below it.

Web-level rules live in `src/web.ts` (`buildWeb`): a hub and at least one drawn node are
required; every node has `text`, and an assessed edge a `label`; `assess` has exactly one of
`expected` (points > 0) or `distractor` (points ≤ 0); a distractor carries nothing but its
answer and `assess`; ids are unique and `hub` is reserved; `from`/`to` resolve by id then exact
text (a blank's too; never a distractor's), and a reference naming nothing or two nodes is an
error that lists the nodes; a distractor may not equal an answer or appear without a blank.
Every message names the fix, and `errors.test.ts` asserts the wording — the generator reads
these and retries.

A record inside the Transformer is still L0000's internal `Record`; run it through
`toPlainObject` before reading it. Strings: the parser eats a single backslash before `t`, `n`
and friends (`\theta` arrives as a tab and "heta"), so the docs require doubled backslashes.

## The output contract

```
{ title?, instructions?, theme?,
  interaction: { type: "concept-web", hub, nodes, edges, trays: {nodes?, edges?},
                 cells: { <blank id>: {value?} } },
  validation: { points, cells: { <blank id>: {assess: {expected, points}, pool, tray} },
                distractors?: { nodes?: {<text>: points}, edges?: {<text>: points} } } }
```

This is `@graffiticode/learnosity-cqt`'s **cell-scoring** contract, and it is not negotiable
without changing that shared package:

- `interaction.cells` has one entry per blank. The learner's answer is its `value`. cqt's
  `mergeResponse` folds a stored response in here.
- `validation.cells[id].assess.expected` is what cqt's "show answers" reads.
- The key lives only in `validation`, so a graded delivery can withhold it.
- `validation.distractors` and each cell's `tray` are L0183's own additions: the scorer gives a
  blank holding a distractor from its tray that distractor's (negative) `points`. `totalScore`
  clamps at 0, but cqt's `scorer.js` sums cell points itself, so under Learnosity a response
  can total below 0.

**Pools** are computed at compile time (`assignPools`): blanks with the same kind and the same
incident edges (direction, style, label, other endpoint) share a pool, and the scorer matches
answers across a pool as a whole. This is L0169's runtime `edgeSignature`, moved into the
compiler so the scorer stays trivial and runs server-side.

**`PROG` takes exactly one thing from `options.data`**: each blank's `value`
(`data.interaction.cells[id].value`). Everything else comes from the fresh compile, so a stale
model riding back in `data` cannot shadow it. Do not reintroduce a blanket `...data` spread.
Through `api.graffiticode.org`, `data` is not the model but L0000's compile response wrapping it
(`{data, errors}`, sometimes nested); `buildWeb` unwraps it. Calling this server directly, as the
tests do, hides that — a missing unwrap made every drop snap back to the tray in production.

## The view

`packages/view` exports `Form` (for the shared View and for cqt), `reduce`, and scoring.

- **Controlled.** `Web.tsx` holds no placement state: `placed` comes in, `onPlace` goes out. A
  placement is `state.apply({type: "response", args: {cells: {n3: {value}}}})` — cqt's shape, so
  one Form serves both hosts. In the embed, `reduce.ts` folds it into `interaction.cells` (the
  shared View would otherwise merge `cells` onto the top level), and the recompile carries it
  back. Under cqt it lands in `responseValue`, which `Form` overlays on `interaction.cells`.
- **Checking is the host's, never the Form's.** The Form shows right and wrong only when
  `showValidationUI` is true (set by whichever host checked) or the program compiled
  `feedback: "instant"` (`instant-feedback true`; default off). Our hosts get a Check button from
  `l0000-view` ≥ 0.2: `main.tsx` passes the `score` binding from `scoring/`, and the View shows the
  score and overlays `showValidationUI` until the next change. Learnosity has its own Check Answer,
  or none. Instant feedback colours only filled blanks; a check also marks empty ones wrong.
- **`feedback`, not `instantFeedback`**: cqt keeps Learnosity's own `instant_feedback` in state
  as `instantFeedback`, and spreads the compiled model over it, so a program key of that name
  would overwrite it.
- **Host detection** is left only for the theme toggle: `questionState`/`responseValue` in the
  model means cqt, which also owns `disabled` and `reset`.
- **Three ways to move an answer**, each because another fails somebody: pointer-event dragging
  (HTML5 drag-and-drop never fires on touch — L0169's tray did nothing on a tablet),
  select-then-place (the keyboard path, and what a tap does), and activating or Deleting a
  filled blank to return its answer.
- **Geometry** is in CSS pixels. Nodes and text have one fixed size, and the web spreads to fill
  its frame (`lib/layout.ts`, whose header holds the safety argument), in two stages:
  - `solve(model)` is the **minimum** layout. It is a function of the model and the measured
    room for each label, never of the frame.
    - Up to 12 nodes, it is one ring in author order. Past 12 it uses concentric rings
      (`lib/rings.ts`): ring 1 holds every hub neighbour, the rest fill by capacity, and graph
      distance only orders them.
    - Edges are quadratic Béziers, bent around any node in their way (`route`).
    - Ring radii grow a step at a time until nothing collides. Whatever still collides is
      reported in `residuals`.
  - `expand(min, frame)` stretches that layout about the hub by one factor `s ≥ 1` on both axes,
    so rings stay circles. It never re-routes, so it cannot create a collision. The view doesn't
    use it; it uses `place(min, s)` with `s` in `[compressionFloor, 1]`, then a zoom (see "Host layout").

  Room is **reserved** so placing an answer moves nothing:
  - A label reserves for every candidate. A blank reserves for every edges-tray item, measured
    offscreen with the real `LabelFace`, taking width and height separately.
  - A tray reserves for all its items (`ReservedTray`), capped at 25dvh, and scrolls inside.

  The arrow marker id is per instance (`useId`).
- **Host layout.** Nodes and text never change size; only the **spacing** between them does, by
  one factor about the hub (`spacingFor`, `place` in `lib/layout.ts`).
  - The minimum layout is the **best fit**, the closest spacing at which nothing collides. The
    web is never spread past it.
  - With less room, in either direction, the spacing compresses to fit, down to
    `compressionFloor`, where nodes would touch. Below best fit each label slides along its own
    line to the first clear spot, or else the one covering least of any node, then of other
    labels; deep compression can still leave labels overlapping (owner decision, 2026-11-11:
    #363 stopped at the first label clash, and the web barely scaled).
  - Past the floor, the whole picture zooms down to fit (`data-l0183-zoom` on the canvas), so the
    frame never scrolls.
  - **In a full-viewport column** (the /form embed marks its `#root` `data-l0183-viewport`), the
    room is the frame's share of the column: the height left after the title, the trays (each
    capped at 25dvh and scrolling inside) and the View's CheckBar, which therefore stays on
    screen.
  - **In page flow** (Learnosity, or a page of several webs), the height is capped at 85% of the
    window.
  - A drag scrolls the frame, or the page, only after resting in an edge zone for 250ms. A
    finger crossing the frame's edge on its way from a tray to a blank must not scroll the blank
    away.
  - A tray's hidden full-height copy (`ReservedTray`) is clipped. Unclipped, it hung below the
    capped tray and made the page scroll into empty space.
  - Below 320px wide, the shared View's CheckBar is wider than the screen. That is
    `l0000-view`'s to fix.
- **Drop feedback.** While a drag is under way, every blank that can take it is ringed and the
  one under the dragged item is highlighted; the dragged tray item dims. **The item targets, not
  the pointer**: with a mouse or pen the item is centred on the cursor, and on touch it rides
  `TOUCH_LIFT` (44px) above the finger, its centre being what is hit-tested. Its outline is solid
  blue only where a drop places it, dashed red over a blank of the wrong kind, dashed grey where a
  drop would return the answer to its tray, and neutral over nothing (`data-l0183-drop`).
- **A drag is followed on the window**, by pointer id: only `pointerdown` is on the source
  element, and capture goes to that element (`currentTarget`), never the inner span hit. A
  recompile or re-render can replace or strip the source mid-drag; with its handlers on the
  element, the release went unheard and the drag stuck to the pointer. Escape cancels a drag, and
  the click after a drag is swallowed only in the same task.
- **Touch** (`lib/gesture.ts`): who owns a touch is decided by where it starts, never by a
  timer.
  - A tray item drags from its grip (`touch-action: none`, shown on coarse pointers). Its body
    pans the tray and is tapped to select.
  - A filled blank drags. The canvas scrolls from its empty space.

  `npm run -w packages/view test:e2e` runs Playwright on the installed Chrome against
  `embed/dev.html?fixture=…` (one fixture under the embed's viewport contract; `&host=learnosity`
  for the Learnosity frame). It drives real touch through CDP, so it checks the browser's own
  scroll-vs-drag decision.
- **Trays are shuffled at render** (`lib/tray.ts`, seeded by content), never at compile time —
  every placement recompiles, and a compile-time shuffle would reorder the tray under the hand.
- **Tailwind**: preflight off, `darkMode: "class"` (the program and the toggle decide, not the
  OS), and the restored preflight rules in `index.css` are scoped under `:where(.l0183-web)` —
  `:where()` keeps them below the utilities they reset.
- Logic that can be wrong without looking wrong is pure and tested without a DOM: `scoring/`, `lib/geom.ts`, `lib/rings.ts`, `lib/metrics.ts`, `lib/gesture.ts`,
  `lib/layout.ts`, `lib/tray.ts`, `components/web/reduce.ts`.

**`src/scoring/` is published on its own `./scoring` subpath and must stay free of React and the
DOM.** Learnosity runs `scorer.js` server-side; the scorer imports the subpath, never the root.

## The Learnosity integration

`packages/integrations/learnosity` is only bindings over `@graffiticode/learnosity-cqt`, copied
from L0179. The output filenames `question.js`, `scorer.js` and `question.css` are a **published
contract**: L0176's `buildCustom` synthesizes `https://l0183.graffiticode.org/{…}` from the
language id. `define: {"process.env.NODE_ENV": "production"}` is load-bearing (without it React's
dev build ships and runs). `question.ts` passes a `suggestedAnswerLabel` that shows the answer
alone, because cqt's default `key: expected` would show blank ids like `n3`.

Check the scorer in bare Node by stubbing `LearnosityAmd.define`, evaluating
`static/scorer.js` (after `npm run rust:static`), and calling `new Scorer({data}, response).score()`.

## Spec is tested

`docs.test.ts` gates `spec/`: every fenced program in `spec.md`, `instructions.md` and
`usage-guide.md` compiles and validates against `schema.json`; every L0183 word is documented
with the lexicon's signature; the container tables equal `validAttributes`/`validSettings`;
`examples.md` numbering tiles and prompts ask for content, not code; no placeholder image hosts;
every `scope.json` `out_of_scope` sentence carries a keyword the MCP router keeps
(`ONLY when | do NOT | does NOT | not built yet | never`).

`usage-guide.md`'s `## Overview` is injected into `language-info.json` as `authoring_guide`;
the build fails without it. `tools/build-static.mjs` also publishes `examples.md`, which the
console's corpus scripts read.

## Relationship to L0169

L0183 supersedes L0169. It does **not** read L0169 programs or stored data; existing L0169 items
stay with L0169, which is deprecated in the console catalog.

Defects in L0169 deliberately not reproduced — don't reintroduce them by copying from it:

- Arity-2 chains everywhere, so `align` written for one tray leaked into the other.
- `value` vs `text`: a value-only node rendered blank; a graded node carrying its own answer
  rendered correct before the learner did anything.
- A separately authored tray that had to repeat the answer key exactly.
- Edge references that named nothing were dropped silently; `*` wildcards and list-valued
  `from`/`to` expanded into many droppable edges.
- Edge grades coloured only when an incident node was graded.
- Learner answers never left the component: no response, no score, nothing saved.
- HTML5 drag-and-drop (dead on touch), no keyboard path, one global arrow marker id, a hand-kept
  hex palette that drifted from Tailwind, and a Checker that checked three things.
- `method "value"` (the only method), per-element `w`/`h`/`rounded`/`bg`/`border` (replaced by
  closed sets `shape`/`color`/`size`), and a stale `schema.json` and training corpus.

## Related repos

- `l0000` — base language and the shared View (npm dependencies).
- `integrations/packages/learnosity-cqt` — the shared custom-question runtime.
- `l0176` — embeds L0183 as `custom [lang "0183" …]`; `buildCustom` is generic over the id.
- `l0179` — the model for the Learnosity integration and the `./scoring` subpath.
- `console/src/lib/languages.ts` — the catalog. L0183 must be registered there to reach users,
  and L0169's entry marked deprecated in its favour.
- `graffiticode-mcp-server` — `NATIVE_LANGUAGES` and `item-content.ts` need an L0183 entry.

## The Rust implementation (`crates/`)

This directory holds **two implementations of L0183**. `crates/` is the language in Rust, which production runs (`l0183r`): the api routes L0183 there (`BASE_URL_L0183`, interpreter plan A1, 2026-10-30; evidence in `docs/evidence/track-a-batch-l0174-l0175-l0183/`). `packages/core` is the TypeScript compiler, kept as its test mirror; the TypeScript server that ran it is retired and deleted. `packages/view` (the Form and `./scoring`), `packages/integrations/learnosity` (`question.js`, `scorer.js`, `question.css`) and `spec/` are what the Rust server serves.

- `crates/core` (`graffiticode-l0183`) — `L0183` implements `Dialect` from `graffiticode-l0000` and claims `PROG`.
  - `src/attributes.rs` — the vocabulary tables, read from `src/attributes.json`, which is **generated from `src/attributes.ts`** by `npm run rust:fixtures` (`chainFields`, `memberFields`, `assessFields`, `validAttributes`, `validSettings`); `attributes.ts` stays the single source of truth. `check_value`, `merge_attributes`, `assert_known_attributes`/`assert_known_settings` and the "belongs in" hints, word for word.
  - `src/lib.rs` — the words, dispatched from the tables as the TypeScript generates its handlers: chain words, typed members, the `assess` words, the containers `nodes`/`edges`/`concept-web`, and `PROG`'s "a program is one concept web" check.
  - `src/web.rs` — `build_web`: ids, edge references, blanks, trays, pools, the learner's answers from upstream data, and every web-level error.
  - `src/js.rs`, `src/text.rs` — the JavaScript readings of values (as in `languages/l0178`).
- `crates/server` (`l0183r-server`, binary `l0183r`) — `l0000r_server::serve(L0183, lexicon())`.
- `tools/assemble-static.mjs` — writes the spec assets (`tools/build-static.mjs`, from `spec/` alone), the `/form` embed and the Learnosity bundles into `./static` for the Rust server. There is no `lexicon.json` in it: the server serves `/lexicon.json` from the lexicon in its binary.
- `crates/core/examples/lexicon.rs` — test path only: prints the lexicon the server serves at `/lexicon.json` (`cargo run -q --example lexicon`).

Not ported, deliberately: the view, the Learnosity integration and its scorer (browser and Learnosity-side JavaScript, served as static files), `tools/build-static.mjs` and the spec, and the TypeScript tests. Nothing on the compile path calls a JavaScript library, so no Node worker is needed.

**The Rust side depends on `languages/l0000` by relative path.** Read "The Rust implementation" in `languages/l0000/CLAUDE.md`.

```bash
cargo test            # conformance and unit tests; needs no Node and no network
npm run rust:build    # rust:static, then cargo build --release -p l0183r-server
npm run rust:dev      # cargo run -p l0183r-server on :50183 with AUTH_URL=http://127.0.0.1:4100
npm run rust:lint     # cargo clippy --all-targets -- -D warnings
npm run rust:fixtures # build packages/core, then regenerate src/attributes.json, src/lexicon-additions.json and the fixture
```

### What the Rust must get exactly right

- **Error order and short-circuiting.** A word reports after its arguments (the TypeScript concatenates `e0`, `e1`, then its own). A chain word and a member still report their own error over a failed argument, but `nodes`, `edges` and `concept-web` add nothing when an argument failed (compared with `Evaluator::error_count`), and `PROG` checks the program only when nothing failed.
- **Key order.** A chain builds its record innermost first (`text "A" color "b" {}` is `{color, text}`), and every object takes JavaScript's order: array-index keys first. Blank ids and distractor texts like `"2"` move to the front of `cells` and `distractors`.
- **JavaScript readings of record literals.** A description, list or settings record may be a record literal instead of words, so `build_web` reads plain JSON as JavaScript does: `Object.keys` of a string is its indices, `??` falls back on null, comparisons are `===`, `points` is compared through `ToNumber` and summed with `+`, `trayAlign || default`, and Node's `TypeError`s (`Cannot read properties of undefined (reading 'forEach')`, `rest.text.trim is not a function`) where the TypeScript would throw them.
- **Upstream data.** Only each blank's `value` (a string) is taken; the `{data, errors}` envelope is unwrapped however deep it nests (the kernel unwraps the first).
- **Pools** sort edge signatures by UTF-16 code units, as `Array.prototype.sort` does.

### Conformance

`crates/core/tests/conformance/generate.mjs` builds its corpus mostly from the tables: every chain word written in every description and settings record (values of every kind where it belongs, a good and a wrong one where it does not), each typed member and `assess` word with good and wrong values, every container given every kind of value, and webs of one to five nodes with blanks, distractors, labelled, styled and assessed edges and pools. Then the spec's programs, `template.gc`, the TypeScript suite's programs (`compiler.test.ts`, `errors.test.ts`, with their helpers evaluated), the learner's answers in upstream data (bare, in nested envelopes, stale models, wrong types), and hand-written cases: record literals in place of words, index-like ids, numbers, special characters, degenerate programs. Every error message in the TypeScript appears at least once. `tests/conformance.rs` requires the same JSON text (field order included) or the same errors for all 1698 cases but the three below.

The deliberate differences, each pinned by its own test:

- A program whose value is a record literal shaped like a compiled web (`{interaction: {type: "concept-web"}}..`) is that record in Rust; TypeScript sees L0000's internal record, its fields unread, and refuses it.
- An undefined value inside a list is `null` in Rust (`assess [get-var "nope"]` is refused with "Got null." rather than "Got nothing.").
- A record literal's field given an undefined value is absent in Rust, so `node text "B" {a: get-var "nope"}` compiles; TypeScript keeps the key and refuses `a`.

Not reproduced, and not in the corpus: a number literal no double holds exactly (`12345678901234567890`) is a `Decimal` object in TypeScript and a number here, and a record-literal key naming an `Object.prototype` member (`constructor`) trips TypeScript's plain-object lookups.

### Deploying the Rust server

`deploy.json` has an `l0183r` entry (own service, `l0183r-run@graffiticode.iam.gserviceaccount.com`, image from `configs/Dockerfile.l0183r.yaml`, snapshot this directory and `languages/l0000`, build step `cargo test --locked`, env `AUTH_URL` only). Its static stage installs the `packages/view` and `packages/integrations/learnosity` workspaces (never the mirror), because L0176's `custom [lang "0183" …]` loads `question.js`/`scorer.js`/`question.css` from this language's host. Compiling makes no network call and needs no secret. Run the deploy with `CLOUDSDK_PYTHON` pointing at Python 3.10 or later (see `languages/l0000/CLAUDE.md`). The account needs no roles.

Rust conventions: `cargo fmt` (`rustfmt.toml`, 120 columns) and `cargo clippy --all-targets -- -D warnings` clean; `static/` and `target/` are gitignored build outputs; `src/attributes.json`, `src/lexicon-additions.json` and `tests/conformance/cases.json` are generated, not edited.
