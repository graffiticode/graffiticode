// SPDX-License-Identifier: MIT

//! The committed `tests/conformance/profile.json`, the profile constants the TypeScript mirror
//! reads, must be what the profile says now (`npm run rust:fixtures` rewrites it).

#[path = "conformance/profile_json.rs"]
mod profile_json;

#[test]
fn the_mirror_profile_fixture_is_current() {
    let committed = include_str!("conformance/profile.json");
    assert!(
        committed == profile_json::profile_text(),
        "tests/conformance/profile.json is stale: run `npm run rust:fixtures`"
    );
}
