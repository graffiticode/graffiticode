// SPDX-License-Identifier: MIT

//! L0177 under the interpreter pass (docs/graffiticode-interpreter-plan.md, C2): Learnosity Author API recipes. Its words
//! never read the input, so a design that reaches no `data` is input-independent and compiles to
//! a value model (the resolved design, which console spec generation reads); one that does is a
//! plan the kernel evaluates. Interpreting either against an input gives exactly what compiling
//! the case against that input gives, as the server writes it, in both modes. Each case is checked
//! against its own recorded data, against none, and against an upstream value and envelope, so a
//! value model whose design depended on its input would fail here.

use graffiticode_l0000::{Compiler, Diagnostic, Identity, Mode, ModelKind, Value};
use graffiticode_l0177::L0177;
use serde::Deserialize;
use serde_json::{Value as Json, json};

#[derive(Deserialize)]
struct Case {
    src: String,
    ast: Json,
    #[serde(default)]
    data: Json,
}

fn cases() -> Vec<Case> {
    serde_json::from_str(include_str!("conformance/cases.json")).unwrap()
}

/// What the server writes for a result: the JSON text of its value (none when undefined), or
/// its errors.
fn written(result: &Result<Value, Vec<Diagnostic>>) -> Result<Option<String>, String> {
    match result {
        Ok(value) => Ok(value.to_json().map(|json| graffiticode_l0000::json_text(&json))),
        Err(errors) => Err(format!("{errors:?}")),
    }
}

#[tokio::test]
async fn every_case_interprets_exactly_as_it_compiles() {
    let all = cases();
    assert!(all.len() >= 99, "the fixture looks truncated: {} cases", all.len());
    let compiler = Compiler::new(L0177);
    let (mut values, mut plans, mut failures) = (0, 0, Vec::new());
    for case in &all {
        let model = match compiler.model(&case.ast, &json!({})).await {
            Ok(model) => model,
            Err(errors) => {
                // Only a program that doesn't compile has no model, and it fails the same way.
                let compiled = compiler.compile(&case.ast, &json!({}), &json!({}), Identity::default()).await;
                if written(&compiled.result) != Err(format!("{errors:?}")) {
                    failures
                        .push(format!("{}: no model ({errors:?}), but compiled to {:?}", case.src, compiled.result));
                }
                continue;
            }
        };
        match &model.kind {
            ModelKind::Value(_) => values += 1,
            ModelKind::Plan(_) => plans += 1,
        }
        let mut inputs = vec![json!({}), json!({ "secret": 1 }), json!({ "data": { "secret": 1 }, "errors": [] })];
        if !case.data.is_null() {
            inputs.insert(0, case.data.clone());
        }
        for input in &inputs {
            let compiled = compiler.compile(&case.ast, input, &json!({}), Identity::default()).await;
            for mode in [Mode::Evaluate, Mode::Present] {
                let interpreted = compiler.interpret(&model, input, &json!({}), mode, Identity::default()).await;
                if written(&interpreted.result) != written(&compiled.result) {
                    failures.push(format!(
                        "{} (input {input}, {mode:?}):\n  compiled    {:?}\n  interpreted {:?}",
                        case.src,
                        written(&compiled.result),
                        written(&interpreted.result)
                    ));
                }
            }
        }
    }
    let total = failures.len();
    failures.truncate(10);
    assert!(failures.is_empty(), "{total} of {} cases differ:\n\n{}", all.len(), failures.join("\n\n"));
    // The corpus's designs read no input, so they are values: what spec generation reads.
    assert!(values > 0, "no value models: L0177's designs should be input-independent");
    println!("{values} values, {plans} plans");
}

/// A value model carries the resolved design, so the derived parts a spec needs are in it: the
/// paths, the picker restriction (group_defaults, groups and templates) and completeness. A design
/// that reads its input is still a plan.
#[tokio::test]
async fn a_design_compiles_to_a_value_carrying_its_derived_parts() {
    let compiler = Compiler::new(L0177);
    let mut checked = 0;
    for case in cases() {
        let Ok(model) = compiler.model(&case.ast, &json!({})).await else { continue };
        let ModelKind::Value(value) = &model.kind else { continue };
        if value.get("question_type_groups").is_none() {
            continue;
        }
        assert!(value.get("paths").is_some_and(Json::is_object), "{}: no paths", case.src);
        assert_eq!(value.get("group_defaults"), Some(&json!(false)), "{}", case.src);
        assert!(value.get("picker_templates").is_some(), "{}: no picker templates", case.src);
        assert!(value.get("complete").is_some_and(Json::is_boolean), "{}", case.src);
        checked += 1;
    }
    assert!(checked > 0, "no case with a picker restriction compiled to a value");
}
