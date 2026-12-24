// SPDX-License-Identifier: MIT

//! The Rust validator against the TypeScript mirror's (docs/l0187-typescript-mirror-plan.md,
//! phase 5, "Live geometry check").
//!
//! `conformance/verdicts.json` is written by the mirror (`npm run rust:fixtures`): its validator's
//! report on the board the current Rust compiles for every program that compiles. Compared with
//! the report the Rust attaches to the same compile: the same checks, in order, with the same
//! scope, `required` and status. (The generator already fails if the mirror rejects a board the
//! Rust accepted; this also catches a check that changes between passed and unverified.)
//!
//! Runs only under the differential test (`LANG_DIFFERENTIAL=1`), like `tests/conformance.rs`.

use graffiticode_l0000::{Compiler, Identity};
use graffiticode_l0187::L0187;
use serde::Deserialize;
use serde_json::{Value as Json, json};

#[derive(Deserialize)]
struct Case {
    name: String,
    ast: Json,
}

#[derive(Deserialize)]
struct Verdict {
    name: String,
    checks: Json,
}

#[tokio::test]
async fn the_validators_agree() {
    if std::env::var_os("LANG_DIFFERENTIAL").is_none() {
        eprintln!("skipped: compares with the mirror's fixture; run scripts/lang-differential.sh l0187");
        return;
    }
    let mut cases: Vec<Case> = serde_json::from_str(include_str!("cases.json")).unwrap();
    cases.extend(serde_json::from_str::<Vec<Case>>(include_str!("doc-cases.json")).unwrap());
    let fixture = concat!(env!("CARGO_MANIFEST_DIR"), "/tests/conformance/verdicts.json");
    let text = std::fs::read_to_string(fixture).expect("conformance/verdicts.json; run `npm run rust:fixtures`");
    let verdicts: Vec<Verdict> = serde_json::from_str(&text).unwrap();
    let mut compiled = Vec::new();
    for case in &cases {
        let out = Compiler::new(L0187).compile(&case.ast, &json!({}), &json!({}), Identity::default()).await;
        if let Ok(value) = out.result {
            let report = value.to_json().unwrap()["report"].clone();
            let checks: Vec<Json> = report["checks"]
                .as_array()
                .unwrap()
                .iter()
                .map(|c| json!({ "name": c["name"], "scope": c["scope"], "required": c["required"], "status": c["status"] }))
                .collect();
            compiled.push((case.name.clone(), Json::Array(checks)));
        }
    }
    assert_eq!(
        verdicts.iter().map(|v| v.name.as_str()).collect::<Vec<_>>(),
        compiled.iter().map(|(n, _)| n.as_str()).collect::<Vec<_>>(),
        "conformance/verdicts.json covers every board that compiles, in order: run `npm run rust:fixtures`"
    );
    let failures: Vec<String> = compiled
        .iter()
        .zip(&verdicts)
        .filter(|((_, rust), v)| *rust != v.checks)
        .map(|((name, rust), v)| format!("{name}:\n  rust:   {rust}\n  mirror: {}", v.checks))
        .collect();
    assert!(failures.is_empty(), "{} of {} boards differ:\n{}", failures.len(), verdicts.len(), failures.join("\n"));
}
