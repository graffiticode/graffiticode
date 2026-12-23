// SPDX-License-Identifier: MIT

//! The Rust against the TypeScript mirror's fixtures (docs/l0187-typescript-mirror-plan.md).
//!
//! `conformance/cases.json` is written by the mirror (`npm run rust:fixtures`), never by the Rust:
//! for every test program (`tests/cases.json`) and documented program (`tests/doc-cases.json`), in
//! that order, what the mirror's evaluator reports: `errors`, each with its message, position,
//! code and category, or `[]` when evaluation passes. Phase 2 compares stage S's evaluation; the
//! semantic board (phase 3) joins it later.
//!
//! Runs only under the differential test (`scripts/lang-differential.sh l0187`, which regenerates the
//! fixture and sets `LANG_DIFFERENTIAL=1`). A plain `cargo test`, the deploy's `cargo test --locked`
//! included, skips it and never reads the fixture, so a missing or stale mirror fixture cannot block
//! a Rust release. The Rust-only stage checks (`tests/stages.rs`) stay in the deploy gate.

use graffiticode_l0187::evaluated;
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
    errors: Json,
}

#[tokio::test]
async fn evaluation_matches_the_mirror() {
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
        let rust = match evaluated(&case.ast).await {
            Ok(()) => Json::Array(Vec::new()),
            Err(errors) => serde_json::to_value(errors).unwrap(),
        };
        if rust != mirror.errors {
            failures.push(format!(
                "{}:\n  rust:   {}\n  mirror: {}",
                case.name,
                serde_json::to_string(&rust).unwrap(),
                serde_json::to_string(&mirror.errors).unwrap()
            ));
        }
    }
    assert!(failures.is_empty(), "{} of {} programs differ:\n\n{}", failures.len(), cases.len(), failures.join("\n\n"));
}
