// SPDX-License-Identifier: MIT

//! Prints `tests/conformance/negatives.json`: every test and documented program the Rust rejects,
//! with each error's code and position, sorted. Written by the Rust and read by the TypeScript
//! mirror's suite, which must reject each program with the same errors. Test path only: run by
//! `npm run rust:fixtures` (generate.mjs), never by `emit` or `cargo test`.

use graffiticode_l0189::resolved;
use serde::Deserialize;
use serde_json::{Value as Json, json};

#[derive(Deserialize)]
struct Case {
    name: String,
    ast: Json,
}

#[tokio::main(flavor = "current_thread")]
async fn main() {
    let mut cases: Vec<Case> = serde_json::from_str(include_str!("../tests/cases.json")).unwrap();
    cases.extend(serde_json::from_str::<Vec<Case>>(include_str!("../tests/doc-cases.json")).unwrap());
    let mut out = Vec::new();
    for case in cases {
        if let Err(errors) = resolved(&case.ast).await {
            let mut errors: Vec<Json> =
                errors.iter().map(|e| json!({ "code": e.code, "from": e.from, "to": e.to })).collect();
            errors.sort_by_key(|e| (e["from"].as_i64(), e["to"].as_i64(), e["code"].as_str().map(str::to_owned)));
            out.push(json!({ "name": case.name, "errors": errors }));
        }
    }
    println!("{}", serde_json::to_string_pretty(&out).unwrap());
}
