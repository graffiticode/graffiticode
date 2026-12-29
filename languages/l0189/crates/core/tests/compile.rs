// SPDX-License-Identifier: MIT

//! Compiles every test program and compares the result with the reviewed snapshot in
//! `expected.json`: the output for a valid program; for an invalid one (`invalid-*`), every
//! error's message, code, category and position. Error text is a product surface, so a change to
//! any message shows up here.
//!
//! After a deliberate change, regenerate and review the diff:
//!
//! ```text
//! UPDATE_EXPECT=1 cargo test --test compile
//! ```

use std::collections::BTreeMap;
use std::path::Path;

use graffiticode_l0000::{Compiler, Identity};
use graffiticode_l0189::L0189;
use serde::Deserialize;
use serde_json::{Value as Json, json};

#[derive(Deserialize)]
struct Case {
    name: String,
    ast: Json,
}

fn cases() -> Vec<Case> {
    serde_json::from_str(include_str!("cases.json")).unwrap()
}

pub async fn compile(ast: &Json, data: &Json) -> Json {
    let compiled = Compiler::new(L0189).compile(ast, data, &json!({}), Identity::default()).await;
    match compiled.result {
        Ok(value) => json!({ "data": value.to_json() }),
        Err(errors) => json!({ "errors": errors }),
    }
}

#[tokio::test]
async fn every_program_compiles_as_reviewed() {
    let path = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/expected.json");
    let mut actual = BTreeMap::new();
    for case in cases() {
        let result = compile(&case.ast, &json!({})).await;
        let failed = result.get("errors").is_some();
        let invalid = case.name.starts_with("invalid-");
        assert_eq!(failed, invalid, "{}: {}", case.name, serde_json::to_string_pretty(&result).unwrap());
        actual.insert(case.name, result);
    }
    let text = serde_json::to_string_pretty(&actual).unwrap() + "\n";
    if std::env::var_os("UPDATE_EXPECT").is_some() {
        std::fs::write(&path, &text).unwrap();
        return;
    }
    let expected: BTreeMap<String, Json> =
        serde_json::from_str(&std::fs::read_to_string(&path).expect("tests/expected.json; run with UPDATE_EXPECT=1"))
            .unwrap();
    let mut differences = Vec::new();
    for (name, result) in &actual {
        match expected.get(name) {
            Some(want) if want == result => {}
            Some(want) => differences.push(format!(
                "{name}\n  expected {}\n  got      {}",
                serde_json::to_string(want).unwrap(),
                serde_json::to_string(result).unwrap()
            )),
            None => differences.push(format!("{name}: no snapshot")),
        }
    }
    for name in expected.keys().filter(|name| !actual.contains_key(*name)) {
        differences.push(format!("{name}: snapshot of a program that no longer exists"));
    }
    assert!(
        differences.is_empty(),
        "{} differ (UPDATE_EXPECT=1 to accept):\n\n{}",
        differences.len(),
        differences.join("\n\n")
    );
}

/// Upstream data never reaches the board, and a program that reads none compiles the same
/// against any input.
#[tokio::test]
async fn upstream_data_never_reaches_the_view() {
    for case in cases().iter().filter(|c| !c.name.starts_with("invalid-")) {
        let alone = compile(&case.ast, &json!({})).await;
        let chained = compile(&case.ast, &json!({ "data": { "x": 10, "nodes": [] }, "errors": [] })).await;
        assert_eq!(alone, chained, "{}", case.name);
    }
}

/// Identical input compiles to identical bytes.
#[tokio::test]
async fn compiling_is_repeatable() {
    for case in cases() {
        let first = serde_json::to_string(&compile(&case.ast, &json!({})).await).unwrap();
        let second = serde_json::to_string(&compile(&case.ast, &json!({})).await).unwrap();
        assert_eq!(first, second, "{}", case.name);
    }
}

/// The resolved stage (what the TypeScript mirror is compared on) is the compile's output
/// without its layout, and reports exactly the compile's errors.
#[tokio::test]
async fn the_resolved_stage_is_the_compile_without_layout() {
    for case in cases() {
        let full = compile(&case.ast, &json!({})).await;
        match graffiticode_l0189::resolved(&case.ast).await {
            Ok(resolved) => {
                let mut data = full["data"].clone();
                data.as_object_mut().unwrap().remove("layout");
                assert_eq!(resolved, data, "{}", case.name);
            }
            Err(errors) => assert_eq!(json!({ "errors": errors }), full, "{}", case.name),
        }
    }
}

/// A function keeps its id, and its calls their ids and endpoints, when it moves to another
/// module (the brief's change-review rule; the R0 demo's identity check).
#[tokio::test]
async fn a_moved_function_keeps_its_identity() {
    let all = cases();
    let find = |name: &str| all.iter().find(|c| c.name == name).unwrap();
    let before = compile(&find("task-path").ast, &json!({})).await["data"].clone();
    let after = compile(&find("task-path-moved").ast, &json!({})).await["data"].clone();
    let node = |d: &Json, id: &str| d["nodes"].as_array().unwrap().iter().find(|n| n["id"] == id).cloned().unwrap();
    let (b, a) = (node(&before, "save-state"), node(&after, "save-state"));
    assert_eq!(b["parent"], "storage");
    assert_eq!(a["parent"], "store");
    assert_eq!(a["source"], json!({ "path": "packages/api/src/workflow-store.js", "line": 9 }));
    let into = |d: &Json| -> Vec<Json> {
        d["edges"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|e| e["to"] == "save-state" || e["from"] == "save-state")
            .cloned()
            .collect()
    };
    assert_eq!(into(&before), into(&after));
}
