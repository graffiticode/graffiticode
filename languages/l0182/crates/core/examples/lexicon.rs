// SPDX-License-Identifier: MIT

//! Prints the lexicon the server serves at `/lexicon.json`, as the server serializes it
//! (`serde_json::to_string` of [`graffiticode_l0182::lexicon`]): `cargo run -q --example lexicon`.
//! Test path only: it checks a release image serves the binary's lexicon
//! (docs/mirror-release-isolation-plan.md, item 1).

fn main() {
    print!("{}", serde_json::to_string(graffiticode_l0182::lexicon()).expect("the lexicon serializes"));
}
