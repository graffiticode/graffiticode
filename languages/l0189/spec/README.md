<!-- SPDX-License-Identifier: CC-BY-4.0 -->
# L0189 spec sources

The canonical, hand-written sources of L0189's published documentation. `tools/assemble-static.mjs`
builds the served assets from them. Every `gc` block here, and `template.gc`, is compiled by
`crates/core/tests/docs.rs`; a `gc-invalid <code>` block must fail with that code. The word and
property tables in `spec.md` must match `crates/core/src/vocab.rs` (`tests/vocabulary.rs`). The
compiler's contract is `docs/l0189-language-design.md` at the repository root.
