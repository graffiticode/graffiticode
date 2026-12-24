// SPDX-License-Identifier: MIT

//! Writes the positioned board the current Rust compiles for every test program and documented
//! program that compiles, in the order of tests/cases.json then tests/doc-cases.json, to the path
//! given (docs/l0187-typescript-mirror-plan.md, phase 5, "Live geometry check"): `[{"name",
//! "board"}]`, each board without its `report`, so the mirror's validator judges the geometry on
//! its own. `cargo run -q --example boards -- <out.json>`; tests/conformance/generate.mjs writes
//! it to a temporary file, never to the repository.

use graffiticode_l0000::{Compiler, Identity};
use graffiticode_l0187::L0187;
use serde_json::{Value as Json, json};

#[tokio::main]
async fn main() {
    let out_path = std::env::args().nth(1).expect("usage: boards <out.json>");
    let dir = std::path::Path::new(env!("CARGO_MANIFEST_DIR"));
    let mut out = Vec::new();
    for file in ["tests/cases.json", "tests/doc-cases.json"] {
        let cases: Vec<Json> = serde_json::from_str(&std::fs::read_to_string(dir.join(file)).unwrap()).unwrap();
        for case in cases {
            let compiled =
                Compiler::new(L0187).compile(&case["ast"], &json!({}), &json!({}), Identity::default()).await;
            if let Ok(value) = compiled.result {
                let mut board = value.to_json().expect("a board");
                board.as_object_mut().expect("an object").remove("report");
                out.push(json!({ "name": case["name"], "board": board }));
            }
        }
    }
    std::fs::write(&out_path, serde_json::to_string(&out).unwrap()).unwrap();
    eprintln!("wrote {} boards to {out_path}", out.len());
}
