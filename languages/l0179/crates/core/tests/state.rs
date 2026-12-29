// SPDX-License-Identifier: MIT

//! Instance state (docs/form-state-and-instances.md §3.3–§3.5) against the TypeScript mirror.
//!
//! `conformance/state.json` holds, for each case, a program, a state and either a save's changes
//! (`apply`: the folded state or the refusal the mirror gives) or nothing more (`get`: the
//! program's output with the state laid over it). Here the same cases go through the kernel, as
//! the server runs them: `Compiler::apply` (which computes the baseline itself) and
//! `Compiler::interpret_with_state`. Each must give the same JSON text, or the same refusal.
//! Regenerate with `npm run rust:fixtures`.

use graffiticode_l0000::{Compiler, Identity, Mode, Model, json_text};
use graffiticode_l0179::L0179;
use graffiticode_l0179::state::MAX_CELLS;
use serde::Deserialize;
use serde_json::{Value as Json, json};

#[derive(Deserialize)]
struct Case {
    op: String,
    src: String,
    ast: Json,
    state: Json,
    #[serde(default)]
    changes: Vec<Json>,
    #[serde(default)]
    derived: Json,
    expect: Expect,
}

#[derive(Deserialize)]
struct Expect {
    text: Option<String>,
    error: Option<Refusal>,
}

#[derive(Deserialize, Debug, PartialEq)]
struct Refusal {
    code: String,
    message: String,
}

fn cases() -> Vec<Case> {
    serde_json::from_str(include_str!("conformance/state.json")).unwrap()
}

fn present(json: &Json) -> Option<&Json> {
    if json.is_null() { None } else { Some(json) }
}

async fn model(compiler: &Compiler, ast: &Json) -> Model {
    compiler.model(ast, &json!({})).await.expect("the program compiles")
}

#[tokio::test]
async fn agrees_with_the_typescript_mirror() {
    let cases = cases();
    assert!(cases.len() >= 60, "the fixture looks truncated: {} cases", cases.len());
    let compiler = Compiler::new(L0179);
    let mut failures = Vec::new();
    for (index, case) in cases.iter().enumerate() {
        let model = model(&compiler, &case.ast).await;
        let label = format!("case {index} ({} {})", case.op, case.src.split_whitespace().collect::<Vec<_>>().join(" "));
        let actual = match case.op.as_str() {
            "apply" => compiler
                .apply(
                    &model,
                    present(&case.state),
                    &case.changes,
                    present(&case.derived),
                    &json!({}),
                    Default::default(),
                )
                .await
                .map(|state| json_text(&state))
                .map_err(|errors| Refusal {
                    code: errors[0].code.clone().unwrap_or_default(),
                    message: errors[0].message.clone(),
                }),
            "get" => {
                let read = compiler
                    .interpret_with_state(
                        &model,
                        &json!({}),
                        Some(&case.state),
                        &json!({}),
                        Mode::Present,
                        Identity::default(),
                    )
                    .await;
                match read.result {
                    Ok(value) => Ok(json_text(&value.to_json().unwrap())),
                    Err(errors) => Err(Refusal { code: format!("{errors:?}"), message: String::new() }),
                }
            }
            other => panic!("unknown op {other}"),
        };
        let expected = match (&case.expect.text, &case.expect.error) {
            (Some(text), None) => Ok(text.clone()),
            (None, Some(error)) => Err(Refusal { code: error.code.clone(), message: error.message.clone() }),
            _ => panic!("{label}: a case expects a text or an error"),
        };
        if actual != expected {
            failures.push(format!("{label}\n  expected {expected:?}\n  got      {actual:?}"));
        }
    }
    let total = failures.len();
    failures.truncate(8);
    assert!(failures.is_empty(), "{total} of {} cases disagree:\n\n{}", cases.len(), failures.join("\n\n"));
}

/// A read without a state is exactly the program's compile: the overlay never runs.
#[tokio::test]
async fn a_read_without_a_state_is_untouched() {
    let compiler = Compiler::new(L0179);
    for case in cases().iter().filter(|case| case.op == "get") {
        let model = model(&compiler, &case.ast).await;
        let plain = compiler.interpret(&model, &json!({}), &json!({}), Mode::Present, Identity::default()).await;
        let compiled = compiler.compile(&case.ast, &json!({}), &json!({}), Identity::default()).await;
        assert_eq!(plain.result.unwrap().to_json(), compiled.result.unwrap().to_json(), "{}", case.src);
    }
}

/// Too many overridden cells: past the bound the state is refused, whatever its size.
#[tokio::test]
async fn a_state_with_too_many_cells_is_refused() {
    let compiler = Compiler::new(L0179);
    // A grid of 26 × 100 = 2,600 cells: `cell Z100` sets its extent.
    let ast = cases().into_iter().find(|case| case.src.contains("cell Z100")).unwrap().ast;
    let model = model(&compiler, &ast).await;
    let changes = |n: usize| -> Vec<Json> {
        (0..n)
            .map(|i| json!({ "type": "set-cell", "sheet": "s1", "cell": format!("{}{}", (b'A' + (i % 26) as u8) as char, i / 26 + 1), "text": "1" }))
            .collect()
    };
    // Z100 gives 2,600 cells: all of them fit.
    let all = compiler.apply(&model, None, &changes(2_600), None, &json!({}), Default::default()).await.unwrap();
    assert_eq!(all["sheets"]["s1"]["cells"].as_object().unwrap().len(), 2_600);
    // Folding a state already at the bound refuses one more.
    let mut cells = serde_json::Map::new();
    for i in 0..MAX_CELLS {
        cells.insert(format!("A{}", i + 1), json!({ "text": "1" }));
    }
    let full = json!({ "v": 1, "sheets": { "s1": { "cells": cells } } });
    let one_more = [json!({ "type": "set-cell", "sheet": "s1", "cell": "B1", "text": "1" })];
    let refused = compiler.apply(&model, Some(&full), &one_more, None, &json!({}), Default::default()).await;
    // A1..A20000 are outside Z100's grid, but the prior state is only checked for shape, and the
    // count is checked after folding.
    assert_eq!(refused.unwrap_err()[0].code.as_deref(), Some("state-too-large"));
}
