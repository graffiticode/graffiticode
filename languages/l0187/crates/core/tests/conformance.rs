// SPDX-License-Identifier: MIT

//! The Rust against the TypeScript mirror's fixtures (docs/l0187-typescript-mirror-plan.md).
//!
//! `conformance/cases.json` is written by the mirror (`npm run rust:fixtures`), never by the Rust:
//! for every test program (`tests/cases.json`) and documented program (`tests/doc-cases.json`), in
//! that order, what the mirror reports for stage S (evaluation and resolution): `errors`, each with
//! its message, position, code and category, or the `board` it declares (`semantic-board.md`).
//! Compared with the Rust's `semantic(code)`: the same errors, or the same board, field for field
//! (numbers by value).
//!
//! Runs only under the differential test (`scripts/lang-differential.sh l0187`, which regenerates the
//! fixture and sets `LANG_DIFFERENTIAL=1`). A plain `cargo test`, the deploy's `cargo test --locked`
//! included, skips it and never reads the fixture, so a missing or stale mirror fixture cannot block
//! a Rust release. The Rust-only stage checks (`tests/stages.rs`) stay in the deploy gate.

use graffiticode_l0187::semantic;
use serde::Deserialize;
use serde_json::Value as Json;

#[derive(Deserialize)]
struct Case {
    name: String,
    ast: Json,
}

#[derive(Deserialize)]
struct Mirrored {
    name: String,
    #[serde(default)]
    errors: Option<Json>,
    #[serde(default)]
    board: Option<Json>,
}

/// `100` and `100.0` are the same number: compare every number as an f64.
fn normalized(value: Json) -> Json {
    match value {
        Json::Number(n) => serde_json::json!(n.as_f64()),
        Json::Array(items) => Json::Array(items.into_iter().map(normalized).collect()),
        Json::Object(fields) => Json::Object(fields.into_iter().map(|(k, v)| (k, normalized(v))).collect()),
        other => other,
    }
}

#[tokio::test]
async fn stage_s_matches_the_mirror() {
    if std::env::var_os("LANG_DIFFERENTIAL").is_none() {
        eprintln!("skipped: compares with the mirror's fixture; run scripts/lang-differential.sh l0187");
        return;
    }
    let mut cases: Vec<Case> = serde_json::from_str(include_str!("cases.json")).unwrap();
    cases.extend(serde_json::from_str::<Vec<Case>>(include_str!("doc-cases.json")).unwrap());
    let fixture = concat!(env!("CARGO_MANIFEST_DIR"), "/tests/conformance/cases.json");
    let text = std::fs::read_to_string(fixture).expect("conformance/cases.json; run `npm run rust:fixtures`");
    let mirrored: Vec<Mirrored> = serde_json::from_str(&text).unwrap();
    let names = |v: &mut dyn Iterator<Item = &String>| v.cloned().collect::<Vec<_>>();
    assert_eq!(
        names(&mut mirrored.iter().map(|m| &m.name)),
        names(&mut cases.iter().map(|c| &c.name)),
        "conformance/cases.json covers every program, in order: run `npm run rust:fixtures`"
    );
    let mut failures = Vec::new();
    for (case, mirror) in cases.iter().zip(&mirrored) {
        let rust = match semantic(&case.ast).await {
            Ok(board) => serde_json::json!({ "board": normalized(serde_json::to_value(board).unwrap()) }),
            Err(errors) => serde_json::json!({ "errors": serde_json::to_value(errors).unwrap() }),
        };
        let mirror = match (&mirror.errors, &mirror.board) {
            (Some(errors), None) if errors.as_array().is_some_and(|e| !e.is_empty()) => {
                serde_json::json!({ "errors": errors })
            }
            (None, Some(board)) => serde_json::json!({ "board": normalized(board.clone()) }),
            _ => serde_json::json!({ "malformed": "expected nonempty `errors` or a `board`" }),
        };
        if rust != mirror {
            failures.push(format!(
                "{}:\n  rust:   {}\n  mirror: {}",
                case.name,
                serde_json::to_string(&rust).unwrap(),
                serde_json::to_string(&mirror).unwrap()
            ));
        }
    }
    assert!(failures.is_empty(), "{} of {} programs differ:\n\n{}", failures.len(), cases.len(), failures.join("\n\n"));
}
