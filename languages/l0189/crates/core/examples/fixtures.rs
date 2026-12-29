// SPDX-License-Identifier: MIT

//! Prints compiled programs as the language server's `/compile` answers them (`{data}` or
//! `{data: null, errors}`), keyed by test program name, for the Figma plugin's tests and its
//! dev fixture loader. Test path only: never run by `emit` or `cargo test`.
//!
//!   cargo run -q --example fixtures [name ...]   (default: every test program)

use graffiticode_l0000::{Compiler, Identity};
use graffiticode_l0189::L0189;
use serde::Deserialize;
use serde_json::{Map, Value as Json, json};

#[derive(Deserialize)]
struct Case {
    name: String,
    ast: Json,
}

#[tokio::main(flavor = "current_thread")]
async fn main() {
    let only: Vec<String> = std::env::args().skip(1).collect();
    let cases: Vec<Case> = serde_json::from_str(include_str!("../tests/cases.json")).unwrap();
    let mut out = Map::new();
    for case in cases.into_iter().filter(|c| only.is_empty() || only.contains(&c.name)) {
        let compiled = Compiler::new(L0189).compile(&case.ast, &json!({}), &json!({}), Identity::default()).await;
        let answer = match compiled.result {
            Ok(value) => json!({ "data": value.to_json() }),
            Err(errors) => json!({ "data": null, "errors": errors }),
        };
        out.insert(case.name, answer);
    }
    println!("{}", serde_json::to_string_pretty(&Json::Object(out)).unwrap());
}
