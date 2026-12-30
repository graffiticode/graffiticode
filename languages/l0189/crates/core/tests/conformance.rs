// SPDX-License-Identifier: MIT

//! The Rust against the TypeScript mirror's fixture (docs/l0189-language-design.md).
//!
//! `conformance/cases.json` is written by the mirror (`npm run rust:fixtures`), never by the Rust:
//! for every test program (`tests/cases.json`) and documented program (`tests/doc-cases.json`), in
//! that order, the mirror's errors (code and position, sorted) or its resolved view. Compared with
//! the Rust's `resolved(code)`: the same errors, or the same view, field for field. Messages are not
//! compared; `tests/expected.json` pins them.
//!
//! Runs only under the differential test (`scripts/lang-differential.sh l0189`, which regenerates
//! the fixture and sets `LANG_DIFFERENTIAL=1`). A plain `cargo test`, the deploy's `cargo test
//! --locked` included, skips it and never reads the fixture, so a stale mirror fixture cannot
//! block a release.

use graffiticode_l0189::{resolved, resolved_with};
use serde::Deserialize;
use serde_json::{Value as Json, json};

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
    view: Option<Json>,
}

/// `1` and `1.0` are the same number: compare every number as an f64.
fn normalized(value: Json) -> Json {
    match value {
        Json::Number(n) => json!(n.as_f64()),
        Json::Array(items) => Json::Array(items.into_iter().map(normalized).collect()),
        Json::Object(fields) => Json::Object(fields.into_iter().map(|(k, v)| (k, normalized(v))).collect()),
        other => other,
    }
}

#[tokio::test]
async fn the_resolved_view_matches_the_mirror() {
    if std::env::var_os("LANG_DIFFERENTIAL").is_none() {
        eprintln!("skipped: compares with the mirror's fixture; run scripts/lang-differential.sh l0189");
        return;
    }
    let mut cases: Vec<Case> = serde_json::from_str(include_str!("cases.json")).unwrap();
    cases.extend(serde_json::from_str::<Vec<Case>>(include_str!("doc-cases.json")).unwrap());
    let fixture = concat!(env!("CARGO_MANIFEST_DIR"), "/tests/conformance/cases.json");
    let text = std::fs::read_to_string(fixture).expect("conformance/cases.json; run `npm run rust:fixtures`");
    let mirrored: Vec<Mirrored> = serde_json::from_str(&text).unwrap();
    assert_eq!(
        mirrored.iter().map(|m| &m.name).collect::<Vec<_>>(),
        cases.iter().map(|c| &c.name).collect::<Vec<_>>(),
        "conformance/cases.json covers every program, in order: run `npm run rust:fixtures`"
    );
    let mut failures = Vec::new();
    for (case, mirror) in cases.iter().zip(&mirrored) {
        let rust = match resolved(&case.ast).await {
            Ok(view) => json!({ "view": normalized(view) }),
            Err(errors) => {
                let mut errors: Vec<Json> =
                    errors.iter().map(|e| json!({ "code": e.code, "from": e.from, "to": e.to })).collect();
                errors.sort_by_key(|e| (e["from"].as_i64(), e["to"].as_i64(), e["code"].as_str().map(str::to_owned)));
                json!({ "errors": errors })
            }
        };
        let mirror = match (&mirror.errors, &mirror.view) {
            (Some(errors), None) if errors.as_array().is_some_and(|e| !e.is_empty()) => json!({ "errors": errors }),
            (None, Some(view)) => json!({ "view": normalized(view.clone()) }),
            _ => json!({ "malformed": "expected nonempty `errors` or a `view`" }),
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
    assert!(failures.is_empty(), "{} programs differ from the mirror:\n{}", failures.len(), failures.join("\n"));
}

#[derive(Deserialize)]
struct MirroredInput {
    name: String,
    program: String,
    input: Json,
    #[serde(default)]
    errors: Option<Json>,
    #[serde(default)]
    view: Option<Json>,
}

#[derive(Deserialize)]
struct InputCase {
    name: String,
}

/// The same for every input case (`tests/inputs.json`, design §10–§11): input diagnostics,
/// effective view settings and pins, and change lists, on the exact input the mirror was given.
#[tokio::test]
async fn the_view_with_an_input_matches_the_mirror() {
    if std::env::var_os("LANG_DIFFERENTIAL").is_none() {
        eprintln!("skipped: compares with the mirror's fixture; run scripts/lang-differential.sh l0189");
        return;
    }
    let programs: Vec<Case> = serde_json::from_str(include_str!("cases.json")).unwrap();
    let cases: Vec<InputCase> = serde_json::from_str(include_str!("inputs.json")).unwrap();
    let fixture = concat!(env!("CARGO_MANIFEST_DIR"), "/tests/conformance/inputs.json");
    let text = std::fs::read_to_string(fixture).expect("conformance/inputs.json; run `npm run rust:fixtures`");
    let mirrored: Vec<MirroredInput> = serde_json::from_str(&text).unwrap();
    assert_eq!(
        mirrored.iter().map(|m| &m.name).collect::<Vec<_>>(),
        cases.iter().map(|c| &c.name).collect::<Vec<_>>(),
        "conformance/inputs.json covers every input case, in order: run `npm run rust:fixtures`"
    );
    let mut failures = Vec::new();
    for mirror in &mirrored {
        let ast = &programs.iter().find(|p| p.name == mirror.program).expect("the case's program").ast;
        let rust = match resolved_with(ast, &mirror.input).await {
            Ok(view) => json!({ "view": normalized(view) }),
            Err(errors) => {
                let mut errors: Vec<Json> =
                    errors.iter().map(|e| json!({ "code": e.code, "from": e.from, "to": e.to })).collect();
                errors.sort_by_key(|e| (e["from"].as_i64(), e["to"].as_i64(), e["code"].as_str().map(str::to_owned)));
                json!({ "errors": errors })
            }
        };
        let theirs = match (&mirror.errors, &mirror.view) {
            (Some(errors), None) if errors.as_array().is_some_and(|e| !e.is_empty()) => json!({ "errors": errors }),
            (None, Some(view)) => json!({ "view": normalized(view.clone()) }),
            _ => json!({ "malformed": "expected nonempty `errors` or a `view`" }),
        };
        if rust != theirs {
            failures.push(format!(
                "{}:\n  rust:   {}\n  mirror: {}",
                mirror.name,
                serde_json::to_string(&rust).unwrap(),
                serde_json::to_string(&theirs).unwrap()
            ));
        }
    }
    assert!(failures.is_empty(), "{} inputs differ from the mirror:\n{}", failures.len(), failures.join("\n"));
}
