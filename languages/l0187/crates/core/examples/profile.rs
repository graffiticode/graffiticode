// SPDX-License-Identifier: MIT

//! Prints the profile constants the TypeScript mirror shares, as JSON:
//! `cargo run -q --example profile > tests/conformance/profile.json` (the mirror's
//! `npm run rust:fixtures` does this). Test path only; `emit` does not write it.

#[path = "../tests/conformance/profile_json.rs"]
mod profile_json;

fn main() {
    print!("{}", profile_json::profile_text());
}
