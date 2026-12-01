// SPDX-License-Identifier: MIT

//! Published surveys are immutable (`docs/c4-identity-alternative.md` I2). The pure draw
//! (`draw.rs`) gives an identity the same version forever only if a survey id's versions never
//! change, and an answer stays readable only if the version it was given against still exists.
//!
//! `packages/core/published-surveys.json` lists every published version with the SHA-256 of its
//! file. This test fails if an installed file is edited, removed, or added without an entry. A
//! new survey is a new id with new entries; an existing id never gains, loses or changes a
//! version — review holds the manifest to that, since an edit to it is visible in the diff.

use std::collections::BTreeMap;

use graffiticode_l0182::source::{Files, digest_of};
use serde_json::Value as Json;

fn published() -> BTreeMap<String, String> {
    let manifest: Json = serde_json::from_str(include_str!("../../../packages/core/published-surveys.json")).unwrap();
    let mut versions = BTreeMap::new();
    for (id, files) in manifest["surveys"].as_object().expect("surveys") {
        for (name, digest) in files.as_object().expect("versions") {
            assert!(
                name.strip_prefix(id.as_str())
                    .and_then(|rest| rest.strip_prefix('-'))
                    .is_some_and(|n| { !n.is_empty() && n.bytes().all(|b| b.is_ascii_digit()) }),
                "{name} is listed under {id}"
            );
            assert!(versions.insert(name.clone(), digest.as_str().unwrap().to_owned()).is_none(), "{name} twice");
        }
    }
    versions
}

#[test]
fn every_installed_survey_is_published_unchanged() {
    let published = published();
    let files = Files::installed();
    let installed: BTreeMap<String, String> =
        files.files().map(|(name, text)| (name.to_owned(), digest_of(text))).collect();
    for (name, digest) in &installed {
        match published.get(name) {
            None => panic!(
                "{name}.json is installed but not published: add it to published-surveys.json (a new survey id only)"
            ),
            Some(expected) => {
                assert_eq!(digest, expected, "{name}.json changed after publication; publish a new survey id instead")
            }
        }
    }
    for name in published.keys() {
        assert!(installed.contains_key(name), "{name}.json was published and is no longer installed");
    }
}
