// SPDX-License-Identifier: MIT

//! Every program in the published documentation compiles as it says: each ```gc block in
//! `spec/*.md` and `spec/template.gc` is valid, and each ```gc-invalid <code> block fails with an
//! error of that code. `npm run cases` parses them into `doc-cases.json`.

use graffiticode_l0000::{Compiler, Identity};
use graffiticode_l0189::L0189;
use serde::Deserialize;
use serde_json::{Value as Json, json};

#[derive(Deserialize)]
struct DocCase {
    name: String,
    expect: String,
    ast: Json,
}

#[tokio::test]
async fn every_documented_program_compiles_as_documented() {
    let cases: Vec<DocCase> = serde_json::from_str(include_str!("doc-cases.json")).unwrap();
    assert!(!cases.is_empty());
    for case in cases {
        let compiled = Compiler::new(L0189).compile(&case.ast, &json!({}), &json!({}), Identity::default()).await;
        match (case.expect.as_str(), compiled.result) {
            ("valid", Ok(_)) => {}
            ("valid", Err(errors)) => panic!("{}: {}", case.name, serde_json::to_string_pretty(&errors).unwrap()),
            (code, Ok(_)) => panic!("{}: expected an error {code}, but it compiled", case.name),
            (code, Err(errors)) => assert!(
                errors.iter().any(|e| e.code.as_deref() == Some(code)),
                "{}: expected {code}, got {}",
                case.name,
                serde_json::to_string(&errors).unwrap()
            ),
        }
    }
}
