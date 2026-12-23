<!-- SPDX-License-Identifier: CC-BY-4.0 -->
# L0175 targets: notes on the data

`spec/targets.json` is the source of record for L0175's per-target structure (see its use in
`tools/build-static.mjs`, the mirror's `packages/core/src/targets.ts`, and the Rust crate's
`crates/core/src/targets.json`, a copy the conformance generator writes). JSON carries no comments, so the
reasons behind its values are kept here, as they were written beside the data in `targets.ts`.
Edit both together.

## Standard families (`standardFamilies`)

CCSS Grade-5 reading-standard families. A target's `standards` is the full strand for its
text type, so any plausible CCSS code for that text type validates (the `dimStandard` map
still picks the right companion by default). RL.8 is "not applicable to literature";
RL.10/RI.10 are range-of-reading bands, not discrete item standards.

- `L_G5`: vocabulary (T10).
- `RI_STRUCTURE`: T13 (Text Structures & Features) names exactly these three, so it validates
  against them rather than the whole RI strand: an authored `ri-2` on a T13 item is a mistake,
  not a choice.

## Shared tables

The per-target `taskModels` and `errorTypes` values that several targets repeat were shared
constants in `targets.ts`; in the JSON each target carries its own copy.

- **`RE_ERROR_TYPES`**: Distractor error taxonomies reused across targets. Reasoning & Evidence (T4/T11) classifies foils by reasoning failure; Central Ideas (T9) by SIGNIFICANCE (a true statement that just isn't the central idea); Word Meanings (T10) by meaning error.
- **`CENTRAL_IDEA_ERROR_TYPES`**: Shared by BOTH Central Ideas targets (T9 informational, T2 literary): their guidelines describe the same two distractor failures — misinterpreting a detail, and misjudging the SIGNIFICANCE of ideas and details — which this taxonomy splits into a misread plus three significance errors.
- **`RE_TASK_MODELS`**, **`SELECT_TASK_MODELS`**: R&E (T4/T11) and the single-select families share task-model layouts.
- **`CENTRAL_IDEA_TASK_MODELS`**: Central Ideas (T9/T2) is the only family that offers all five item types, so its numbering reaches tm5. NOTE tm3 is EBSR here but hot-text in the SELECT_TASK_MODELS targets.
- **`STRUCTURE_TASK_MODELS`**: Text Structures & Features (T13) offers only the two selected-response models.
- **`STRUCTURE_ERROR_TYPES`**: T13's guideline names two distractor failures: misinterpreting a detail of the text or a text feature, and an erroneous analysis of the text or feature.

## Targets (`targets`)

### `c1-t4`

Claim 1 · Target 4 — Reasoning & Evidence, literary texts (RL standards). The original L0175.

`theme`: theme/topic = determine-the-theme/summarize → RL.2 (the CCSS theme standard), not the
cross-text-comparison RL.9.

### `c1-t11`

Claim 1 · Target 11 — Reasoning & Evidence, informational texts (RI standards).

### `c1-t2`

Claim 1 · Target 2 — Central Ideas, LITERARY texts (RL-1 + RL-2). The literary twin of T9, and
the only other target offering all five item types. Its own emphases, from the guideline:
  - THEME leads. RL-2 is "determine a theme of a story, drama, or poem from details in the
    text … summarize the text", so `theme` is a first-class dimension here, not a T4 borrowing.
  - SUMMARY IS SCOPED. "Items will not ask students to summarize the entire text; students will
    summarize a key event(s) or idea(s)." T9 has no such limit — this is the sharpest T2/T9
    difference and the docs must carry it.
  - `key-detail` covers the guideline's "key event(s) or idea(s)" — in a story the key details
    that build a theme are usually events, so they share one dimension rather than splitting a
    single skill across two tags the compiler treats identically.
Every dimension answers to RL-2 (the theme/summarize standard); RL-1 is added as the base, so a
composed item's standards is ["rl-1", "rl-2"] — exactly the guideline's pair.

- `defaultDok`: tm5 short-text bumps to r-dok3 (dokFor), per the guideline
- `singlePartHotText`: T2 Hot Text (tm4): click the sentence(s) that show the theme

### `c1-t9`

Claim 1 · Target 9 — Central Ideas, informational texts (RI-1 + RI-2). A DIFFERENT skill from
Reasoning & Evidence: whole-text synthesis and significance (the main idea, the key details that
build it, and summary), DOK 2 (3 only for the written summary). Distractors are a SIGNIFICANCE
taxonomy — usually true statements that just aren't the central idea. The only non-R&E target
that allows EBSR and short-text, so its task-model numbering reaches tm5.

- `singlePartHotText`: T9 Hot Text (tm4): click the sentence(s) that show the main idea

### `c1-t1`

Claim 1 · Target 1 — Key Details, LITERARY texts (RL-1 only). The literary mirror of T8: the
inference/conclusion is GIVEN in the stem and the student selects the supporting EVIDENCE
(answerKind "evidence"), same three task models. Unlike T8 the guideline lists NO companion
standard — RL-1 (quote accurately / draw inferences) is the whole of it, so `dimStandard` maps
back to the base and an item's `standards` is just ["rl-1"]. Its literary stems say
"[author/narrator]" and add "line" as a selectable unit; Multi-Select is exactly TWO correct
(T8 allows two or three). DOK 1–2 (default 2).

- `errorTypes`: like T8, wrong answers are non-supporting sources, not distractor claims
- `supporting-evidence`: no companion in the guideline — RL-1 stands alone

### `c1-t8`

Claim 1 · Target 8 — Key Details, informational texts (RI-1 + RI-7). A DIFFERENT model: the
inference/conclusion is GIVEN in the stem and the student selects the supporting EVIDENCE
(answerKind "evidence"). Options are passage sources, not claims; no statement Part A, no
EBSR/short-text. DOK 1–2 (default 2).

- `errorTypes`: T8 wrong answers are non-supporting sources, not distractor claims

### `c1-t10`

Claim 1 · Target 10 — Word Meanings, informational texts (RI-4 + the L-4 family). The most
different model: the question asks for the MEANING of a targeted word/phrase in context, so the
options are candidate MEANINGS (answerKind "meaning"), authored as `word`/`meaning`, not claims.
DOK 1–2. The strategy (context / roots & affixes / word relationships / reference) is expressed
via the authored standard (l-4a / l-4b / l-5c / l-4c).

- `singlePartHotText`: T10 Hot Text is word-level (composeWordMeaning), not sentence-level

### `c1-t13`

Claim 1 · Target 13 — Text Structures & Features, informational texts (RI-1 + RI-5 + RI-7).
"Relate knowledge of text structures … to interpret or explain information." Two evidence
statements: how the OVERALL structure affects meaning (`overall-structure`), and why the author
structured ELEMENTS within the text — an opening, a closing, a section, a sentence — and to what
effect (`structural-element`). `text-feature` is RI-7's half: how a feature (a heading, a section,
a question the author poses) helps the reader find, follow or use information.
  - GO BEYOND IDENTIFYING. "Items should go beyond asking students to identify the way in which a
    text is structured": the correct answer explains an effect or a purpose, never just names
    the structure. The docs carry this; the compiler can't judge it.
  - Only multiple choice (4 options) and multi-select (exactly 2 correct of 5–6), enforced.
  - The only target with dual-text stimuli and section headings switched on.
