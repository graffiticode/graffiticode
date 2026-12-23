// SPDX-License-Identifier: MIT

//! Prints the lexicon the server serves at `/lexicon.json`, as the server serializes it
//! (`serde_json::to_string` of [`graffiticode_l0000::Lexicon::base`], which `l0000r` passes to
//! `serve`): `cargo run -q --example lexicon`. Test path only: it checks a release image serves
//! the binary's lexicon (docs/mirror-release-isolation-plan.md, item 1).

fn main() {
    print!("{}", serde_json::to_string(&graffiticode_l0000::Lexicon::base()).expect("the lexicon serializes"));
}
