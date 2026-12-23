# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this
repository.

## What this is

L0182 is a Graffiticode dialect for **taking surveys**. A program names the survey being taken
and — once something has answered — carries the response to it. A survey has one of two
**styles**, declared by its data:

- **ranked-choice** — a set of options; the response is `choices` in priority order plus at most
  one `write-in` that was not in the set.
- **rating** — a list of items, each on a scale (Likert agreement/frequency/importance/
  satisfaction/likelihood presets, NPS, stars, labelled or numeric custom scales, semantic
  differentials, opt-outs); the response is `ratings [[item … rating …] …]` plus an optional
  `comment` where the survey asks for one.

Three commitments the rest of the design follows from:

- **The flow is not in the language.** L0182 describes no screens, steps, ordering, navigation
  or submission, and there is no player anywhere in this repo. Anything that would reintroduce
  a survey-taking flow here is the wrong direction; that belongs to a different language or a
  different client reading this record.
- **The survey is not in the language either.** A program says `id "civic-priorities"` and nothing
  else about it: the options or items, the scales, the title, the instructions and the bounds are
  read from the back end by the compiler (`src/source.ts`). There is no word for any of them, and
  adding one would hand the survey to whoever takes it. The client does not see the survey until the first turn
  instantiates it.
- **The code is the interface.** A person writes the response in the console's editor; an agent
  writes it through `update_item`. They are the same client, so both produce the identical
  record and there is nothing to keep in parity. The view only renders it.

This repo previously held a survey proxy, an in-memory mock backend, an adaptive sampler and a
five-screen React player. All of it is gone — see "What was deleted, and why it is not coming
back" before proposing anything that resembles it.

> **Rust is production.** `crates/` is L0182 in Rust, which serves production (Cloud Run
> service `l0182r`, since the interpreter plan's Track A; interpreted by the API under
> `INTERPRETER_L0182=on` and `COMPILE_GENERATION_L0182=interp-1`). `packages/core` is the
> TypeScript compiler, kept as a test mirror of the Rust (`docs/typescript-reference-compilers.md`);
> it is its own npm project, which the release image never installs, and it stays the source of
> truth for the vocabulary and the conformance fixtures. `packages/view` is the renderer and the
> only npm workspace. `spec/`, `data/` (the surveys) and `published-surveys.json` are at this
> directory's root. Everything down to "The Rust implementation" describes the TypeScript side.

## Commands

```bash
npm ci                 # root: the view and tooling
npm run mirror:install # packages/core, its own npm project (not a workspace)
npm run build          # the view library and its embed bundle
npm test               # test:mirror (packages/core), the view's suite, test:differential
npm run lint           # ESLint over the whole directory (npm run lint:fix to write)
npm run format         # Prettier over the whole directory (printWidth 100, double quotes)
npm run publish        # the view (@graffiticode/l0182-view) to npm; the mirror is not published from here
# release: npm run deploy -- l0182r, from the graffiticode repository root (read "Deploying")
npm run gcp:logs       # Cloud Run logs for l0182r

npm run -w packages/view dev   # the renderer on Vite alone; /dev.html is the fixture page
```

Node 22 (`.nvmrc`, and `engines` refuses lower), npm workspaces.

`data/` holds the surveys themselves, beside `spec/` rather than inside it so that nothing
serving `spec/` can serve a survey by accident. It is at the language root because both
implementations read it: the Rust crate embeds it, the mirror's `source.ts` reads it.

`npm run rust:static` (`tools/assemble-static.mjs`) wipes and repopulates `./static` from
`tools/build-static.mjs` (the spec assets, from `spec/` alone) and `view/dist-embed`. It is not
incremental — a stale file cannot survive it, which is the point.

Tests are Vitest, colocated as `*.test.ts`, and there is no root config — the mirror and the view
each run their own. **The mirror's suite must run with `packages/core` as the cwd**, which its
script does: `docs.test.ts` and `source.test.ts` read `../../spec/*` and `../../data/` (the
language root's) by relative path. `test:differential` regenerates the conformance fixtures from
the mirror, fails if they differ, and runs `crates/core`'s tests against them; it also needs
`npm ci` in `../l0000`.

Run one file, or one case, through that same script for the same reason — `npx vitest` from the
root has the wrong cwd:

```bash
npm --prefix packages/core test -- src/survey.test.ts
npm --prefix packages/core test -- src/survey.test.ts -t "choices"
```

Core tests compile through `src/harness.ts` — `compile(src, values)` and `errorOf(src, values)`,
which run the real parser against the real lexicon, append the `..` terminator if it is missing,
and fold `values` in as public values so `get-val-public "itemId"` resolves the way the console
resolves it. A new test that wires the parser itself is doing by hand what every other test gets
from there.

`survey.test.ts` serves the survey from a `setSource` fixture; `source.test.ts` is the one suite
that reads the real `data/` directory, because a stub there would test the stub.

### Environment

The Rust server reads `PORT` (`npm run rust:dev` uses 50182) and `AUTH_URL` (token
verification; `rust:dev` uses `http://127.0.0.1:4100`). That is the whole environment. There is no service URL and no credential: everything a program
needs is in the program.

### Deploying

Release with `npm run deploy -- l0182r` from the graffiticode repository root (deploy CLI; entry in root `deploy.json`, image from `configs/Dockerfile.l0182r.yaml`, runtime `l0182r-run`; see "Deploying the Rust server" below). It tests, builds, deploys a no-traffic candidate, checks `/` and
`/lexicon.json`, then promotes.

The two rules the old Cloud Build configs carried still hold, and the deploy CLI meets both:

- **Env is additive.** It passes `--update-env-vars`, never `--set-env-vars`, so a variable
  added out of band survives a release.
- **Scaling is never reset.** It passes no `--max-instances`, so the live value (20, matching
  the sibling languages) carries forward. This service once ran pinned to 1 for the in-memory
  mock backend; if that ever needs changing, use `gcloud run services update --max-instances`.

## Architecture

The view workspace and the mirror, on the published `@graffiticode/l0000` and
`@graffiticode/l0000-view`.

- **`packages/core`** (`@graffiticode/l0182`) — the TypeScript compiler, a test mirror of the
  Rust; its own npm project (own `package-lock.json`), not a workspace. `attributes.ts` is the vocabulary
  as data; `lexicon.ts` and `compiler.ts` both generate from it; `source.ts` finds the survey;
  `survey.ts` reads the program, builds the response and dispatches on the data's `style` to
  `ranked.ts` or `rating.ts`, which hold each style's assembly and every rule; `scales.ts` holds
  the scale presets and normalises every scale form to one list of points; `resolve.ts` is the
  text/id/position lookup both styles share. The root's `spec/` is what agents read and its
  `data/` is what the compiler reads.
- **`packages/view`** (`@graffiticode/l0182-view`) — the renderer. It does **not** depend on
  `@graffiticode/l0182`: that dependency was dropped so the published view installs from npm on
  its own, which is why the view keeps its own model types in `lib/survey.ts` rather than
  importing them from core.

### One attribute table, and no arity-2 words at all

`attributes.ts` holds one row per word, and the lexicon entry, the Checker method and the
Transformer method are all generated from it — arity included, so a word can never be declared
with one arity and handled with another. **Never hand-write an attribute handler.**

Every word is arity 1. Only the two containers (`survey`, `response`) and `PROG` are written out.
`ratings` is a generated row (`expects: "records"`) whose value is a **member list** — one
attribute list per answer, the style guide's array-of-objects form. It appears in
`validAttributes` so its words (`item`, `rating`) get the "belongs inside" hint, but it is not an
item type: `itemTypes` is the list `language-info.json` must match. `readRatings` in `rating.ts`
merges and checks each entry.

The language used to carry a second table of arity-2 chaining words that configured an activity
from outside its brackets, and that shape had a trap the compiler could never see: a config word
written as the last word inside an item satisfied its own arity by swallowing the closing
bracket, so the program died in the parser with "Too few arguments" rather than with anything a
generator could act on. **Do not reintroduce chaining.** If a word ever needs to sit outside the
brackets again, reconsider the shape first.

The style is attribute lists, per `console/docs/language-authoring-style.md` — the canonical
spec for authoring a Graffiticode dialect. Read it before adding vocabulary.

### `response` nests in the source and is lifted in the output

`PROG` takes the program's **last** expression (`compiler.ts`), so a program written as two
top-level expressions would silently discard the first. That is why `response [...]` is written
inside `survey`'s attribute list — it evaluates to a single-key record like any attribute, and
the list merges it — and why `buildSurvey` then lifts it back out to the top level. It is not
part of the survey; it is an answer to one, and anything reading the output must be able to tell
them apart.

### Value validation goes in the Transformer, never the Checker

`Checker.LIST` (inherited from L0000) visits only `elts[0]`. A rule written as a Checker method
therefore fires on the first element of a list and nowhere else — in a style built on lists,
almost nowhere. L0166 shipped a Checker rule rejecting negative points that silently did nothing
for exactly this reason. The generated Checker methods here walk the tree and do not judge.

### The compiler is the only enforcement there is

This is the load-bearing consequence of deleting the player. Nothing at delivery time can hold a
response inside the survey's rules, so the compiler checks more than a form-backed language
would need to. Ranked choice (`ranked.ts`): every `choices` entry names an option in the set, none
repeats, the count is within `minChoices`/`maxChoices`, and `write-in` does not repeat an option.
Rating (`rating.ts`): every `item` names an item, none is rated twice, every answer is on its
item's scale, every required item is answered, and `comment` only where the survey asks for one.
Both: a response in the other style's words is refused by name. Removing any of those does not
degrade a warning — it makes a meaningless record compile.

### Error messages are a product surface

The generator is an LLM that reads a compile error and tries again, so the wording is not a
diagnostic. Every message names the fix:

> response: `choices` has 4 options, but this survey's `maxChoices` is 3. Choose fewer options —
> keep the most important ones.

A message may only name a fix the reader can make. `min-choices`/`max-choices` stopped being words
when the survey left the language, and the messages that still told a program to "lower
`min-choices`" were pointing at a fix that did not exist.

The tests assert on that text, not merely that compilation failed. A message that stops naming
the fix is a regression even when the program still errors.

### `choices` and `item` name an entry by text, by id, or by position

Both take any of the three, and `resolveRef` in `resolve.ts` normalises all of them to ids before
they reach the output — so the compiled record is identical whichever was written and the input
form costs nothing downstream.

**Text is not a convenience. It is the only notation whoever answers can actually use**, and
leaving it out was a real bug rather than a missing nicety. The options live in the survey, so they
do not exist until the program compiles — which means whoever writes the response, a person or
the code generator, has never seen an id or a position. A guessed position that lands in range
compiles cleanly and records the wrong options, silently. That shipped: an `update_item` asking for
three ideas by name produced `selection [2 3 5]` (the word before `choices`) and recorded three different ones.

Three smaller rules hold it together:

- **A number is always a position, a string never is**, so those cannot collide even for a set
  whose ids look like numbers: `choices [1]` is the second option, `choices ["1"]` is the option
  called `1`. Between the two string forms an id wins — it is the canonical key.
- **Text matching folds case, trims, and collapses whitespace**, because a generator reflows
  lines. Two options that normalise to the same key make that key ambiguous, and it is refused by
  name rather than resolved to the first.
- **0-based positions**, matching the ids the language derives for a set that has none — a
  position _is_ the number in the derived id (`o0…` for options, `q0…` for items). The range
  message says where counting starts, because an off-by-one records a different ranking rather
  than failing.

**A number in `rating` is the opposite: the scale's own value, never a position.** NPS `9` is 9;
`4` on a five-point agreement scale is "Agree" because its values run 1–5. On a scale the number
IS the answer, and a 0-based reading would shift every Likert answer by one without failing. A
string `rating` matches a point's label, the item's own `anchors` for its ends, the scale's
`optOut`, or a number in quotes — folded the same way as option text.

### A survey is looked up, drawn, and held by session

`src/source.ts`. A program names a survey; the compiler finds it in the language root's `data/`,
a directory hard-coded relative to the module (`new URL("../../../data/", import.meta.url)`) so
it resolves identically from `dist/` and from `src/` under vitest. (The Rust compiler embeds the
same files; see "The Rust implementation".)

- **A survey id names a SET of files.** `civic-priorities-1.json` … `civic-priorities-12.json` are
  versions of one survey, and `id "civic-priorities"` draws one of them **without replacement**: a
  drawn version is marked taken until every version has been taken, at which point the marks
  clear and the cycle restarts. (The TypeScript only. Production's Rust takes a pure draw by
  session instead; see "What the Rust must get exactly right".) `id "civic-priorities-7"` names a version outright — no draw, no
  mark — and that is what pins an answer to the version it answers.
- **`<id>-<n>` is the whole naming rule**, so `civic` cannot match `civic-priorities-3`, and an
  id is validated against `[a-z0-9][a-z0-9-]*` **before** any disk access: nothing resembling a
  path reaches `readFileSync`.
- **`session-id` is what survives the answering turn.** Adding a response rewrites the program,
  so it compiles again, and a second draw would check the answer against options its taker never
  saw. The word is written `session-id get-val-public "itemId"`, which the console resolves at
  PARSE time (`console/src/lib/code-generation/generate-for-request.ts:516`) — so from turn two
  the program carries the literal id and `drawn: Map<session, instance>` hands back the same
  version. L0158 uses the same mechanism.
- **An unknown session DRAWS rather than refusing.** Refusing was considered and is wrong: a
  first turn may legitimately arrive with its answer already in it ("answer the civic-priorities
  survey with …" reaches the compiler as one program), and from inside the source a brand-new
  session and a forgotten one are indistinguishable.
- **An empty `session-id` is no session.** That is what an unresolved `get-val-public` folds to,
  and honouring it would hand every such compile one shared version.

Two limits, both inherited from how the platform runs compiles rather than from this file. Both
are documented in `spec/` rather than fixed, and fixing either needs a store this language server
does not have:

- **The memory is process-local.** Cloud Run runs up to 20 instances and scales to zero when
  idle, so a session that answers some minutes later may land on a server that never drew for it
  and be given another version. Nothing depends on `--max-instances=1`, and it must not.
- **Identical programs share one compile.** A task id is content-addressed over the program
  (`graffiticode/packages/api/src/storage/tasks.js:6-9`, `data.js:8-11`), with no TTL, so two
  takers whose programs are textually identical get one stored compile and one version between
  them. `session-id` is what makes each item's program distinct, which is the other half of why
  it is written in every program.

**`setSource` is the test seam**, mirroring `setSchemaFetcher` in the base language, and it is
also the shape any other back end plugs into: a survey does not have to come from a file, and
nothing in the language changes if it stops doing so.

### Options and items keep the service's ids when they have them

A survey's data holds a bare string or a `{id, text}` record per option or item. An entry that
names its own id keeps it; one that does not is numbered positionally, `o0`/`q0` upward. Both forms exist for
one reason: a survey comes from somewhere, and when that somewhere carried ids they have to
survive into `choices`, because a selection of positional ids means nothing back at the service
the set came from.

### `PROG` ignores `options.data`, deliberately

It used to spread it, because the React player wrote the participant's answer back through it on
every recompile. That forced the compiler to unwrap the `{data, errors}` envelope storage wraps
a stored model in — **in a loop**, because a second layer was observed appearing after the first
round trip. That envelope drew blood three times across this codebase: it buried the response
one level below where the Form read it (a survey that silently would not resume), `l0000-view`
normalises it in `ne()`, and `graffiticode-mcp-server` rejected every survey as "not a survey"
for reading `.activity` off it.

Nothing writes back now, so the compiled value is the whole model and the envelope cannot reach
it. `prog.test.ts` pins that: an envelope in `data`, singly and doubly wrapped, must not appear
in the output. If a data-side response is ever wanted again, it comes back as **one key where
data wins over the compiled value** — not as a blanket spread, which is what let a stale compile
shadow a fresh one.

### What the server serves, and why the headers are load-bearing

These rules were the TypeScript server's (`app.ts`, retired and deleted with its tests); three
were shipped bug fixes. The Rust server keeps all of them (`crates/server/src/main.rs` sets the
caching, `languages/l0000/crates/server` does the rest). Changing any of them looks harmless
locally, where there is no CDN and no cross-origin host.

- **Public static needs no token.** `lexicon.json`, `schema.json`, `spec.html`,
  `instructions.md`, `language-info.json`, `usage-guide.md`, `scope.json` and `template.gc` must
  be fetchable with no token — an agent reads them before it has one. Only `/compile`,
  `/interpret` and `/preflight` are authenticated, and `GET /` is a health check rather than the
  embed's `index.html`.
- **`/assets/*` is immutable, `/form` must never be held.** The bundle's filenames carry a
  content hash, so a new build is a new name and those may be cached forever. The embed HTML
  _names_ that bundle, so caching it caches the whole deploy: new assets sit there unreferenced
  while every visitor keeps running the previous build — a failure that looks exactly like a
  successful deploy. `no-cache` alone was not enough behind Cloudflare, which served a HIT with
  `age: 1191` and rewrote the header, so `/form` goes out with `Cache-Control`,
  `CDN-Cache-Control` **and** `Cloudflare-CDN-Cache-Control` all `no-store`. **Those three
  headers are necessary and NOT sufficient** — see below.
- **`Cross-Origin-Resource-Policy: cross-origin` on every response.** Without it a COEP-isolated
  host — the claude.ai and chatgpt.com widget iframes — blocks the `/form` frame outright.

### The `/form` headers cannot win on their own — the zone overrides them

The three `no-store` headers above are what the origin can do, and the origin does it correctly.
The Cloudflare zone in front of it ignores them. Verified 2026-09-08, after a deploy that
shipped a CSS change: `https://l0182.graffiticode.org/form` answered `cf-cache-status: HIT` with
`age: 2009`, naming the **previous** bundle, and its `cache-control` came back rewritten to
`max-age=3600, must-revalidate` — while `cdn-cache-control: no-store` passed through untouched,
which is the tell that the rewrite is the zone's and not ours.

That does damage twice, and the second one is the one that surprises:

- The edge serves a stale HTML shell naming the previous bundle. Both bundles are present, so
  nothing 404s and nothing looks broken — the old build simply keeps running.
- The rewritten `max-age=3600` then instructs **every visitor's browser** to hold that shell for
  an hour. A purge clears Cloudflare's copy and **cannot reach that one**. This is not
  theoretical: after a purge the page still rendered the old build until a hard reload.

So a deploy that changes anything in the view is not visible until the zone is fixed, and
**the fix is zone configuration, not code** — there is nothing left to change in the server:

- A Cache Rule with action **Bypass cache**, matching:

  ```
  (ends_with(http.host, ".graffiticode.org") and starts_with(http.request.uri.path, "/form"))
  ```

  Scoped to every language host on purpose: the shell-naming-hashed-assets shape is shared, so
  this is every language server's bug, not L0182's. Bypassing costs nothing — `/form` is a small
  shell the origin already marks `no-store`, and `/assets/*` stays immutable, which is where the
  bytes are.

- **Browser Cache TTL → Respect Existing Headers** (Caching → Configuration). This is the half
  that a purge cannot substitute for. Without it the rule above fixes only the edge.

Verify with `curl -sI https://l0182.graffiticode.org/form`: it must say `cf-cache-status: BYPASS`
(or `DYNAMIC`) **and** carry the origin's own `cache-control: no-store, no-cache,
must-revalidate`. A `max-age=3600` there means the Browser Cache TTL half is still missing.

Two things that cost time when diagnosing this, both worth knowing before you start:

- **The console's iframe loads `l0182.graffiticode.org/form`, not `api.graffiticode.org`.**
  `FormIFrame.tsx` builds an `api.graffiticode.org/form?…` URL that redirects to the language
  host, and the two hostnames are separate cache entries — the api one can be fresh while the
  one actually rendering is stale, which makes a spot-check on the wrong host look clean.
- **The cache key ignores the query string**, so `?cb=1` is not a cache-buster; every iframe URL
  shares one entry despite carrying a distinct `access_token` and `id`. A trailing slash
  (`/form/`) _is_ a distinct key, which is useful for confirming what the origin would serve —
  and useless as a fix, since the next deploy just makes that path stale too.

The fastest discriminator is which asset filename the HTML names: compare the Cloud Run origin
URL (`gcloud run services describe l0182r --format='value(status.url)'`) against the public
hostname. Same name, the deploy is at fault; different names, it is the CDN.

## The view is a renderer, not a player

`components/survey/Survey.tsx` is the frame and the ranked-choice body; `Rating.tsx` is the
rating body. It is **read-only by design rather than by stage**. Adding a control would create a third way to answer that neither of the two real
clients — the console editor and `update_item` — shares.

A ranked-choice survey shows the initial state and the current one **side by side**: left is the
set as code generation inlined it, right is what came back. Options carried into `choices` are dimmed on the
left rather than removed, so the column keeps its shape and what was passed over stays visible.
The columns stack on a narrow viewport, because this is published as an embed and renders inside
other people's pages. A survey with no `response` shows the right column explicitly empty and
captioned — that is the state code generation leaves an item in, and it must read as awaiting a
response rather than as broken. A rating survey is one row per item instead: a scale already
shows before and after at once, every point it offers with the answer filled in. Points are
`<span>`s wrapped with `flex-wrap`, not a table, so a seven-label agreement scale still fits a
phone-width embed.

`Survey` is exported as `Form` too, because that is the prop name the shared View takes. **No
`reduce` is passed** — L0182 has no actions of its own, so the `LanguageReducer` hook is unused
here and L0179 is again its only user.

**There is no DOM in the view suite, deliberately.** `vitest.config.ts` pulls in no jsdom, which
is what keeps a published component's dev tree free of a rendering library. So the logic that
can be wrong without looking wrong lives in `lib/survey.ts` as pure functions —
`resolveChoices`, `boundsLabel`, `resolveRatings`, `scaleEnds`, `answerText` — and
`lib/survey.test.ts` is what tests it. Do not reach
for a render test; put the logic in `lib/` and keep the component a projection of it.
`embed/dev.html` is the way to _look_ at it: it renders every state against fixed models with no
API behind them, and Vite builds only `index.html`, so it never reaches the embed bundle.

**`resolveChoices` and `resolveRatings` name what they cannot place rather than dropping it.** The compiler refuses
those, so they only arrive on a record assembled outside it — but silently dropping one would
render a shorter ranking than the one actually recorded, which is the kind of wrong that looks
right.

### Preflight is off, and four rules have to come back

`tailwind.config.js` disables preflight so this published component never injects a global reset
into a consumer app or the page hosting the `/form` iframe. But preflight is also what sets
`border-style: solid; border-width: 0` — without it every `border-*` utility renders no border
at all — plus `box-sizing`, the list reset and the `button` reset. `src/index.css` restores them,
scoped to `.l0182-survey`, **every selector wrapped in `:where()`**: that contributes zero
specificity, so the reset sits under the utilities it is resetting for. Written without it,
`.l0182-survey button` scores (0,1,1) and beats `.bg-green-700` — which shipped once, rendering
every filled control as plain text. The component's root carries that class; a new tree that
wants borders must sit inside it.

## Spec is tested, not decorative

`docs.test.ts` is the gate on `spec/`. A wrong example is not a documentation nit — the
generator writes from `instructions.md` and retrieves from `examples.md`, so it is reproduced
verbatim into generated programs.

- Every fenced program in `spec.md`, `instructions.md` and `usage-guide.md`, plus `template.gc`,
  **compiles** —
  not merely parses. Programs are recognized by the `..` terminator rather than a list of
  opening words, because a list goes stale the moment the vocabulary changes.
- Every documented word exists in the lexicon with the signature claimed, and every L0182 word
  (derived as `lexicon` minus L0000's) is documented. The Functions table is **generated** from
  the lexicon — regenerate it rather than hand-editing. There is no script for it: print one
  `| \`word\` | \`type\` | arity | description |`row per L0182 entry of`src/lexicon.ts`, then run
  Prettier over the file.
- `schema.json` is validated against **real compiled output**, including a case asserting that
  `additionalProperties: false` actually bites. Draft 2020-12, so the test imports
  `ajv/dist/2020.js`; the hoisted ajv 6 cannot read it.
- The `## Which words each container takes` table must equal `validAttributes` exactly.
- `examples.md` numbering is coherent: prompts run `1..N`, category ranges tile the list, and
  the stated count is the count present.
- **`scope.json` carries the keywords the MCP router extracts.** `limitSentences()` in
  `graffiticode-mcp-server` inlines only sentences matching
  `/\b(ONLY when|do NOT|does NOT|are not built|not built yet|EARLY|never)\b/i` into the server
  instructions. A negative clause without one of those words never reaches the router — and
  L0180 absorbs survey requests, exactly as it over-captured cloze requests 3/3 before this was
  tuned. The test asserts several `out_of_scope` sentences carry one, and that L0180 is named.

Prose is still prose. Nothing can check that an `in_scope` line describes a capability
accurately, so re-read `scope.json` whenever the language changes.

`spec/usage-guide.md`'s `## Overview` is extracted into `static/language-info.json` as
`authoring_guide` by `tools/build-static.mjs`, and the build **fails** if it is missing or under
100 chars. Edit the Overview, not the JSON.

**`data/` holds the surveys**, a peer of `spec/` rather than inside it, and they are NOT served
by this language server — `tools/build-static.mjs` never reads `data/`, so no survey reaches
`static/`. Serving them would let whoever takes a survey read it, or a client render it,
before taking it, which is the thing the split exists to prevent.

Every file is `<survey-id>-<n>.json` and declares its `"style"` — required, not inferred, because
a rating file that lost it would otherwise fail as a ranked-choice survey with no options, which
names the wrong fault. (A bare JSON list is the one shorthand, and means ranked-choice options.)
`docs.test.ts` compiles each file as a program and validates it against the schema, so a file
that stops being a valid survey fails the build rather than somebody's first prompt. It also
asserts every id the docs name is installed, that both styles are installed, that the ranked
surveys meaning to bound a response carry `minChoices`/`maxChoices` themselves, and that the
rating corpus covers every scale form — a preset, NPS, stars, a numeric range, hand-labelled
points, an opt-out, anchors, bare-string items, an optional item and a comment. The shapes differ
on purpose: a corpus of one shape teaches the generator one shape. The documented ANSWER
examples all name a single-version survey — one with several draws a version at
random, so a documented selection would match only sometimes.

**Two of the served assets are not the file you edited.** `tools/build-static.mjs` concatenates
L0000's `instructions.md` with L0182's, and `/lexicon.json` is the merged base + L0182 lexicon,
which the Rust server serves from its binary (`cargo run -q --example lexicon` prints it), so `static/instructions.md` legitimately holds prose that appears in no file in this repo —
editing `spec/instructions.md` changes only the tail. Diff `spec/` against `static/` with that
in mind.

## Adding a word

1. Add its row to `attributeFields`. Arity 1; there is no other option. Every L0182 word is a row
   there now — only the two containers are hand-written.
2. Add it to the container's list in `validAttributes`.
3. Handle it in `buildResponse` in `survey.ts` and in the style it belongs to (`ranked.ts` or
   `rating.ts`), with its default and its error messages — each naming the fix. A word only one
   style takes must also be refused on the other by `assertStyleWords`.
4. If the renderer needs it, add it to the model types in `packages/view/src/lib/survey.ts` and
   project it there, not in the component.
5. Extend `spec/schema.json`.
6. Document it in `spec/instructions.md` (the container table **and** the generated Functions
   table) and in `spec/spec.md`, each with a compiling example.
7. Add prompts to `examples.md`, updating the category range and the stated count.
8. Revisit `spec/language-info.json` and `spec/scope.json`.

## What was deleted, and why it is not coming back here

The repo carried all of this until the flow left the language. It is recorded because the
obvious next feature request re-proposes one of them:

- **A survey proxy** (`/survey/open|answer|results`) that the form and the MCP tools both called,
  so a participation was identical whichever client it arrived on. There is one client now — code
  — so there is nothing to converge, and `parity.test.ts` had nothing left to assert.
- **An in-memory mock backend** with a 20-idea seed pool, least-shown-first sampling over a
  rotating window, and per-actor-class tallies. It was the only reason for `--max-instances=1`.
- **An adaptive sampler**, `sample N`, and the whole "the ideas are not authored, they live in
  the pool" model. The options are a survey's own now, read from `data/` — never authored, and
  never sampled within a version.
- **A five-screen React player** (`start`/`select`/`rank`/`contribute`/`results`/`thanks`), its
  `KINDS` registry, drag-and-drop ranking, and the `navigate`/`response` action split.
- **`participants` and `audience`**, the human-vs-agent gate and the per-population ranking.
  Both clients are the same client now, so there is no population to separate.
- **`scripts/post-response.mjs`**, which posted a response as task data. Responses are code.
- **The words that authored a survey** — `ideas` (now `options`, a key in the data, never a
  word), `title`, `instructions`, `min-choices`, `max-choices`, and `name` — plus **`fetch`** (`src/fetch.ts`, its scheme and host checks and
  its timeout), CSV reading, and the whole "point the program at a dataset" model. A survey is
  one JSON file that says everything it is; CSV could carry a list and nothing else, so a survey
  stored that way had no title, no instructions and no bounds of its own.
  The survey comes from the back end; a program that could write any of this could edit the
  survey it is taking. The parse errors they now produce are the point: they are out of the
  lexicon, not merely refused by `survey`.

If a live pool, cross-participant aggregation or an interactive flow is wanted, it is a service
plus a different client — not a return of these.

## Back-port surface (for L0180)

**There isn't one any more.** `items`, `navigation`, `submission` and `activity.ts` are deleted
here. L0180 already holds its copy of them on branch `activity-level` and is unaffected; the two
languages have diverged and no longer share a shape. Sections and item banks — QTI's `selection`
and `ordering` over an authored bank — remain L0180's business, and were always the wrong
construct here.

`title` is arity 1 again, which also removes the one correction that contract carried: it could
not be back-ported at arity 2 because L0180 already had `title` at arity 1 inside `stimulus`.

## Not built yet

Aggregating across responses — a group ranking, an average rating, an NPS score, a tally, or any
live result. Authoring a survey: the options, items, scales, wording and bounds belong to `data/`
and no word writes them. Reading a survey
from anywhere but the filesystem, or authenticating to one — `setSource` is where that would go.
A durable session→version memory: none is needed. The Rust compile serves a session the same
version every time by a pure function (`draw.rs`), and C4's assignment store was dropped
(`docs/c4-identity-alternative.md`). Sampling within a survey: a version is
served whole and in order. An interactive survey-taking flow. Mixing the two styles in one survey — a file is one style.
Other questionnaire items — demographics, fixed free-text questions, branching logic. Reverse-coded
items or any scoring of a scale. Ranking or rating objects other than a line of text. Any analysis of the responses collected. Enforced one-response-per-person.

## Related repos

- `l0000` — the base language and the View harness. Both are npm dependencies, not workspaces.
- `l0158` — the dialect `session-id get-val-public "itemId"` is borrowed from; its
  `set-var "lrn-id" get-val-public "itemId"` is the same mechanism, and its instructions show how
  hard a generator has to be told to copy such a line verbatim.
- `console/docs/language-authoring-style.md` — the style spec this dialect follows.
- `console/src/lib/languages.ts` — the catalog. **L0182 must be registered here to reach any
  user.** Its `routingHint` covers both survey styles, and L0182 carries no `brands`
  entry (console `87cfc14` on `main`); keep its `do NOT` and `never` clauses when editing, or L0180
  starts absorbing survey requests. `scripts/eval-scope-gate.ts --only survey` there is the
  routing check for rating requests, and it reads the DEPLOYED `scope.json`. L0182 declares no
  `composesWith` and should not: the compiler reads the survey itself rather than binding an
  upstream.
- `graffiticode-mcp-server` — its `open_survey` / `answer_survey` tools target the deleted proxy.
  The agent path is now plain `create_item` / `update_item`, which is exactly the path a person
  uses.
- `l0180` — the assessment dialect this was originally copied from.

## The Rust implementation (`crates/`)

This directory holds **two implementations of L0182**. `crates/` is L0182 in Rust, on its own
service `l0182r`, which production runs. `packages/core` is the TypeScript compiler, kept as its
test mirror; the TypeScript server that ran it is retired and deleted (its Cloud Run service
`l0182` left production in the interpreter plan's A7). `packages/view`, `spec/` and the surveys
in `data/` are shared by both.

- `crates/core` (`graffiticode-l0182`) — `L0182` implements `Dialect` from `graffiticode-l0000`
  (`src/lib.rs`): every attribute word, plus `survey` and `response`. The modules mirror the
  TypeScript ones: `attributes.rs` (the type checks, the merge and the "belongs inside" hint),
  `source.rs`, `survey.rs`, `ranked.rs`, `rating.rs`, `scales.rs`, `resolve.rs`. The attribute
  table, the containers' words, the scale presets and the default wording are read from
  `src/vocab.json`, **generated from `attributes.ts`, `scales.ts` and `survey.ts`** by
  `npm run rust:fixtures`; the TypeScript stays the single source of truth. `src/js.rs` is the
  JavaScript reading of values (`undefined` vs `null`, key order, `String()`, `JSON.stringify`,
  `\s` and `trim`, `showValue`).
- **The surveys are embedded.** `crates/core/build.rs` reads `data/*.json` at build
  time and `include_str!`s every file, so the binary carries them and the runtime image holds
  only the binary and `static/` (the Dockerfile's Rust stage copies `data/` for the build).
  `data/` stays the one place a survey is added; a rebuild picks it up. As in the TypeScript,
  the files are never served.
- `crates/server` (`l0182r-server`, binary `l0182r`) —
  `l0000r_server::serve_with(L0182::default(), lexicon(), caching)`, with `/form` never held and
  `/assets/*` immutable.
- `crates/core/examples/lexicon.rs` — test path only: prints the lexicon the server serves at
  `/lexicon.json` (`cargo run -q --example lexicon`).
- `tools/assemble-static.mjs` — builds the spec assets (`tools/build-static.mjs`, from `spec/`
  alone, no `lexicon.json`) and the `/form` bundle into `./static`.

**The Rust side depends on `languages/l0000` by relative path.** Read "The Rust implementation"
in `languages/l0000/CLAUDE.md`.

```bash
cargo test            # conformance, dialect and unit tests; needs no Node and no network
npm run rust:build    # rust:static, then cargo build --release -p l0182r-server
npm run rust:dev      # cargo run -p l0182r-server on :50182 with AUTH_URL=http://127.0.0.1:4100
npm run rust:lint     # cargo clippy --all-targets -- -D warnings
npm run rust:fixtures # build packages/core, then regenerate src/vocab.json, src/lexicon-additions.json and the fixture
```

**Not ported, and why.** The view (`packages/view`) is a React renderer and stays TypeScript.
`tools/build-static.mjs`, the spec and the docs tests stay as they are: none of them is on the
compile path. The compile calls no library worth keeping in JavaScript.

### What the Rust must get exactly right

- **The draw — deliberately NOT the TypeScript's.** The Rust `/compile` takes a pure draw
  (`src/draw.rs`, `docs/c4-identity-alternative.md` I1), with no memory: a survey id with a
  session is served `candidates[sha256("<ref>\n<session>") mod n]`, the candidates sorted by
  instance name; without a session, the stateless pick over the program's digest, the ref and the
  occurrence's ordinal (`assigned::pick`). A named version (`civic-priorities-7`) is served as
  itself; an empty session is no session; an id is validated before any lookup. The
  TypeScript's per-process draw without replacement (`source.ts`) is kept only as the retired
  reference: the conformance test checks the 22 cases that draw for outcome and version shape
  only, and pins their number (`tests/conformance.rs`, `draws`). `tests/dialect.rs` pins
  `session_pick` against values computed outside Rust; changing it re-draws every unanswered
  respondent and needs an owner decision.
- **Preservation comes before the draw** (`src/preserve.rs`). A static manifest can keep a
  version for a survey identity: for one program (keyed by the SHA-256 of the stored program's
  canonical JSON, the bytes `@graffiticode/common/canonical` writes) or for the identity in any
  program (SHA-256 of `"<ref>\n<session>"`). The order is a named version, then the program's
  entry, then the identity's entry, then the draw. A kept version that isn't installed is refused,
  never redrawn, and so is a matched entry labelled with another survey. Two entries for one key,
  or entries labelling one identity with different surveys, never load: that is how conflicting
  evidence surfaces.
  The lookup runs inside `draw::resolve`, so compile, value models and input-dependent plans all
  agree. The program comes from the kernel's `Evaluator::program`, and nothing in a result or a
  model records that a manifest was consulted.
  - **The manifest is a private build input.** `build.rs` embeds the file named by
    `L0182_PRESERVATION_MANIFEST` only if its full SHA-256 is the one
    `crates/core/preservation.lock.json` names. Without it, the lock must name none. The lock
    also names the generation the manifest ships under (`-p<first 8 hex>`, a label only).
    With a manifest, `scripts/test/l0182-preservation.test.js` requires the API's
    `COMPILE_GENERATION_L0182` to equal that label, so a manifest change is always a generation
    change for every cache. With no manifest (the lock's `manifest: null`) nothing is bound: the
    API's generation moves on its own (`interp-1` at activation) but may not carry a `-p` label.
  - **Keys are pinned.** `tests/preservation-vectors.json`, written with the JavaScript canonical
    implementation, pins them on both sides.
  - **Status.** `/egress` reports the manifest's digest, generation and entry count, and never
    an entry.
  - **Empty by decision.** The owner kept the manifest empty (2026-12-03,
    `docs/c4-identity-alternative.md`): historical responses aren't preserved, so the lookup
    changes no result.
- **Published surveys are immutable** (I2). `published-surveys.json` (the language root's) lists every
  published version with the SHA-256 of its file, and `tests/published.rs` fails on an edited,
  removed or unlisted file. A revised survey is a new id; an existing id never gains, loses or
  changes a version.
- **Messages are a product surface.** Every message is the TypeScript's, byte for byte,
  including where a value is shown (`showValue`), quoted (`JSON.stringify`) or interpolated
  (`String()`), and JavaScript's own `TypeError` text where a response written as a record
  literal skips `response`'s checks (`authored.choices.forEach is not a function`, …).
- **Field order.** Records are built in the TypeScript's order; a scale keeps the order its
  fields were first set in (`display` from a preset precedes `optOut`; one set after follows
  it). A program's record literal and a survey file's objects take JavaScript's key order
  (array-index keys first).
- **Errors accumulate** as in TypeScript: a word that fails reports and stands in `{}`, so its
  container merges nothing and the compile goes on.

### Conformance

`crates/core/tests/conformance/generate.mjs` runs the TypeScript suite itself, with the mirror's
own vitest and parser (`packages/core/node_modules`), under `record.setup.mjs`, recording every program it parses with its public values and the survey its
`setSource` fixture was serving, then compiles each one with the built TypeScript. Beyond those:
the spec's programs and `template.gc`; every installed survey and version, bare and with a
session, answered in every notation (text, id, position, folded text) and wrongly every way, and
every point of every distinct scale answered by value, quoted value, label, folded label, anchor
and opt-out; every attribute word with 25 kinds of value, alone and inside each container;
160 fixture surveys (the suite's, and data breaking each rule in `ranked.ts`, `rating.ts` and
`scales.ts`) taken bare and answered; and hand-written cases (bad ids, draws across several
expressions, sessions, record-literal responses, degenerate programs). A case with a `fixture` is
served that data as the suite serves one (`Fixture` in `source.rs`); the rest record the installed TypeScript surveys with no draws taken and `Math.random()` always 0.
Rust uses the pure draw, with those intended differences checked separately.

3,606 cases. Every reachable error message in the TypeScript appears at least once; the only ones
that do not ("no options", "not readable JSON", "No surveys are installed") cannot happen with
the installed data. `tests/conformance.rs` requires the same JSON text, field order included, or
the same errors, with the pure-draw cases explicitly separated and the differences below pinned. `tests/dialect.rs` covers stability across compiler instances, the independently pinned hash
vectors, named versions, sessionless determinism, and unrelated input never reaching a survey.

The deliberate differences, each pinned by its own test:

- **An unresolved `get-val-public`** (no public value folded in at parse time) is refused by the
  kernel's checker; TypeScript evaluates it to undefined and `session-id` refuses that.
- **A number too precise for a float** (`12345678901234567890`) is a `Decimal` object in
  TypeScript. Where a word only says it got "a record" both agree, and written out both print
  `12345678901234567000`; as an entry of an attribute list TypeScript merges the `Decimal`'s
  internal fields as words.
- **A survey file that is not valid JSON** would name the parser's error in its message, which
  differs between `JSON.parse` and `serde_json`. No installed survey reaches it (untested).

### Ordinary identity interpretation

L0182 follows the C1 contract. Its pure draw and immutable published survey sets let
`input_independent` return `!ast.reads_input()`. A normal survey program therefore compiles to a
complete value model containing its version and validated response. The shared `/interpret`
returns that value unchanged in both modes, without consulting the source or drawing again.

Programs that read `data`, or use variables that may name it, stay plans. The ordinary kernel
runs the plan against its upstream input and uses the same pure draw as `/compile`. Neither
path keeps state, freezes a response or calls respondent authority. The stateful C4 assignment
exchange was dropped (`docs/c4-identity-alternative.md`) and its kernel support removed.

The interpreter manifest declares L0182 with immutable caps in both modes and no `getOrCreate`.
The API's `deploy.json` sets `INTERPRETER_L0182=on` with the fresh compile generation
`interp-1`. It takes effect only when an API release carrying it is promoted, a separate
owner-approved step.

`tests/interpret.rs` checks the entire 3,606-case corpus against ordinary compile in both modes
and against several inputs. It also proves that a value interpretation never consults the
source, input-dependent sessions take the ordinary plan path, and answering a survey keeps its version across value models. `tests/stateless.rs`
keeps the bounded-DAG/cycle digest and stateless-picker regressions.

The TypeScript implementation is retained as the legacy parity reference; it gains no
interpreter. The pure-draw differences remain explicit in compile conformance. `assigned.rs`
holds only helpers shared by the draw, the extractor and the report: the identity `key`,
`is_version_of`, the sessionless pick (`pick`, `sessionless`) and `program_digest`.

Activation bypasses old compile-cache entries (`interp-1` is a new namespace), so historical
tasks are re-evaluated. The owner accepted the outcomes (version changes, missing-survey errors,
validation failures; `docs/c4-identity-alternative.md` §3 item 7), for activation as for the
pure-draw release.

**The backfill extractor** (`backfill::extract`, CLI `l0182-extract`, reading
`{ program, output?, errors? }` on stdin) is pure. From a stored program and its saved output it
reports:
- demonstrated identities, with instance, response and error-free. An identity counts as
  demonstrated only when exactly one literal occurrence and exactly one record match it;
- unresolved identities, with a reason: absent from the output, an ambiguous match, conflicting
  instances, or an instance that isn't a version;
- task-level quarantine reasons: a computed id, session or attribute list, or an unattributable
  or unmatched record;
- sessionless occurrences, for review only.

It never draws, evaluates a survey, or reads a store. `tests/backfill.rs` covers it on fixtures.

**The compatibility report** (`compat::report`, CLI `l0182-compat`) is the pre-release report
for the pure draw (`docs/c4-identity-alternative.md` §6.2). It reads records from stdin, one
`{ task, program, output?, errors? }` per line, ending with the reader's end marker
`{ "end": true, "records": n }`. Input without the marker, or with a wrong count, is an
incomplete read: the CLI exits 2 and writes nothing. `--out` and `--raw-out` write the redacted
and raw reports from the same input, each to a new 0600 file (an existing one is refused). Error
messages are fixed text with a line number, never a record's content.

Runs go through the graffiticode api's `packages/api/src/l0182-compat-run.js` (`count`: aggregation queries only;
`full`: the bounded read piped into this CLI).
- **Reading:** the reader is read-only and never uses the compile store's counting `get`. It reads
  at most `--max-tasks` / `--max-compiles` documents, every call races a deadline, and retries are
  bounded.
- **Credentials:** a real project is read only as an impersonated service account, with the
  project and database named, and only with `--production-read-approved`.
- **Publishing:** reports are published under their final names only when both processes finish.
  Statistics go to `stats.json`, or `stats.incomplete.json` with a nonzero exit. The output
  directory is 0700 and nothing is overwritten.

For every identity, the report sets the versions saved compiles demonstrate beside the I1 pick
(`draw::session_pick` over the installed candidates, sorted by name). It separates answered
identities from shown-but-unanswered ones. Each identity gets a status:
- `unchanged`;
- `differs`: one saved version, and the pick is another;
- `conflict`: saved versions disagree. All of them are listed and none is chosen;
- `no-evidence`;
- `named`;
- `not-installed`.

`missing` lists unavailable evidence even beside a status. Sessions and task ids are redacted by
default; `--raw` keeps them, and survey content is never included. It is pure, and
`tests/compat.rs` covers it on synthetic fixtures, with the pick checked against
`tests/dialect.rs`'s Python-pinned vectors.

### Deploying the Rust server

`deploy.json` has an `l0182r` entry (own service, `l0182r-run@graffiticode.iam.gserviceaccount.com`,
image from `configs/Dockerfile.l0182r.yaml`, snapshot this directory and `languages/l0000`, build
step `cargo test --locked`, env `AUTH_URL` only). It needs no credential and makes no network
call at compile time. The image's Rust stage copies `data/` for `build.rs`; the static stage
installs only the view workspace, never the mirror. Run the deploy with `CLOUDSDK_PYTHON` pointing at Python
3.10 or later (see `languages/l0000/CLAUDE.md`). The account needs no roles.

The shared Rust server sends the same headers the retired `app.ts` did: `/form`'s three `no-store` headers,
`/assets/*`'s `immutable`, Express's static defaults and `Cross-Origin-Resource-Policy`
(interpreter plan P4); read "What the server serves" before changing them. The
legacy TypeScript draw is process-local; Rust uses the deterministic draw. Historical saved
versions and fresh draws can differ at the transition, so the compatibility report and owner
decisions precede release or activation.

Rust conventions: `cargo fmt` (`rustfmt.toml`, 120 columns) and
`cargo clippy --all-targets -- -D warnings` clean; `static/` and `target/` are gitignored build
outputs; `src/vocab.json`, `src/lexicon-additions.json` and `tests/conformance/cases.json` are
generated, not edited.
