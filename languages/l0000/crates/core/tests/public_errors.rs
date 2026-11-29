// SPDX-License-Identifier: MIT

//! Every shared public-error vector (`@graffiticode/common`'s `fixtures/public-errors.json`,
//! copied byte for byte into `tests/fixtures`; scripts/test/rust-failure-table.test.js checks
//! the copy) reproduces exactly in Rust: unregistered and inherited-name reasons, allowlisted
//! and malformed details, recorded-state precedence, and the temporary fallback.

use graffiticode_l0000::public_error::{PublicErrorOptions, RecoveryContext, to_public_error};
use serde_json::Value;

#[test]
fn reproduces_every_shared_vector() {
    let fixtures: Value = serde_json::from_str(include_str!("fixtures/public-errors.json")).unwrap();
    assert_eq!(fixtures["version"], 1);
    let cases = fixtures["cases"].as_array().unwrap();
    assert!(cases.len() >= 27, "only {} cases", cases.len());
    for case in cases {
        let options = &case["options"];
        let text = |field: &str| options[field].as_str();
        let options = PublicErrorOptions {
            recovery: RecoveryContext {
                operation: text("operation"),
                recorded_state: text("recordedState"),
                temporary: options["temporary"] == true,
            },
            request_ref: text("requestRef"),
        };
        let name = case["name"].as_str().unwrap();
        assert_eq!((name, to_public_error(&case["error"], &options)), (name, case["expected"].clone()));
    }
}
