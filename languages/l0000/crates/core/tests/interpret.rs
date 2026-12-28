// SPDX-License-Identifier: MIT

//! The interpreter pass's kernel contract (docs/graffiticode-interpreter-plan.md, B1): a task
//! compiles on its own to a model, and interpreting the model against an input gives exactly what
//! compiling the task against that input gives today.

use std::sync::Arc;

use async_trait::async_trait;
use graffiticode_l0000::{
    Ast, Compiler, Diagnostic, Dialect, Identity, L0000, LanguageSchema, Mode, Model, ModelKind, SchemaError,
    SchemaSource,
};
use serde::Deserialize;
use serde_json::{Value as Json, json};

#[derive(Deserialize)]
struct Case {
    src: String,
    data: Json,
    ast: Json,
    schema: Option<Option<Json>>,
}

struct OneSchema(Option<Json>);

#[async_trait]
impl SchemaSource for OneSchema {
    async fn schema(&self, lang: &str) -> Result<Arc<LanguageSchema>, SchemaError> {
        match &self.0 {
            Some(schema) => LanguageSchema::new(schema).map(Arc::new),
            None => Err(SchemaError(format!("HTTP 404 from https://api.graffiticode.org/L{lang}/schema.json"))),
        }
    }
}

fn cases() -> Vec<Case> {
    serde_json::from_str(include_str!("conformance/cases.json")).unwrap()
}

fn compiler_for(case: &Case) -> Compiler {
    match &case.schema {
        Some(schema) => Compiler::new(L0000).with_schemas(OneSchema(schema.clone())),
        None => Compiler::new(L0000),
    }
}

/// Every conformance case: a plan model interpreted against the case's data gives the same
/// compilation, value or errors, as compiling the case against it.
#[tokio::test]
async fn a_plan_model_interprets_exactly_as_its_program_compiles() {
    let cases = cases();
    assert!(cases.len() > 350, "the fixture looks truncated: {} cases", cases.len());
    let mut failures = Vec::new();
    for case in &cases {
        let compiler = compiler_for(case);
        let compiled = compiler.compile(&case.ast, &case.data, &json!({}), Identity::default()).await;
        match compiler.model(&case.ast, &json!({})).await {
            Err(errors) => {
                // Only a program that doesn't compile has no model, and it fails the same way.
                if compiled.result.as_ref().err() != Some(&errors) {
                    failures
                        .push(format!("{}: no model ({errors:?}), but compiled to {:?}", case.src, compiled.result));
                }
            }
            Ok(model) => {
                if model.kind != ModelKind::Plan(case.ast.clone()) {
                    failures.push(format!(
                        "{}: L0000 declares nothing input-independent, so every model is a plan",
                        case.src
                    ));
                }
                let interpreted =
                    compiler.interpret(&model, &case.data, &json!({}), Mode::Evaluate, Identity::default()).await;
                // The same compilation in its own mode: a compile is `present`.
                assert_eq!((compiled.mode, interpreted.mode), (Mode::Present, Mode::Evaluate));
                let interpreted = graffiticode_l0000::Compilation { mode: Mode::Present, ..interpreted };
                // Compared as printed: NaN (`div 0 0`) is never equal to itself.
                if format!("{interpreted:?}") != format!("{compiled:?}") {
                    failures.push(format!(
                        "{} (data {}):\n  compiled    {:?}\n  interpreted {:?}",
                        case.src, case.data, compiled.result, interpreted.result
                    ));
                }
            }
        }
    }
    assert!(failures.is_empty(), "{} of {} cases differ:\n{}", failures.len(), cases.len(), failures.join("\n"));
}

/// L0000's words, with every program that can't read its input declared independent of it
/// (what a dialect whose own words never read the input declares, as L0184 does).
struct Independent;

#[async_trait]
impl Dialect for Independent {
    fn lang_id(&self) -> &str {
        "0000"
    }
    fn input_independent(&self, ast: &Ast) -> bool {
        !ast.reads_input()
    }
}

/// Every conformance case, against its own data: a program [`Ast::reads_input`] clears compiles
/// to a value model, evaluated once with no input, and that value is exactly what compiling it
/// against the case's data gives, as the server writes it (JSON text, and whether there is a
/// value at all). The rest are plans, as before.
#[tokio::test]
async fn a_program_that_doesn_t_read_its_input_is_a_value_equal_to_its_compile() {
    let cases = cases();
    let (mut values, mut plans, mut failures) = (0, 0, Vec::new());
    for case in &cases {
        let compiler = match &case.schema {
            Some(schema) => Compiler::new(Independent).with_schemas(OneSchema(schema.clone())),
            None => Compiler::new(Independent),
        };
        let compiled = compiler.compile(&case.ast, &case.data, &json!({}), Identity::default()).await;
        let Ok(model) = compiler.model(&case.ast, &json!({})).await else { continue };
        match &model.kind {
            ModelKind::Value(_) => values += 1,
            ModelKind::Plan(_) => plans += 1,
        }
        let interpreted = compiler.interpret(&model, &case.data, &json!({}), Mode::Present, Identity::default()).await;
        let written = |result: &Result<graffiticode_l0000::Value, Vec<Diagnostic>>| match result {
            Ok(value) => Ok(value.to_json().map(|json| graffiticode_l0000::json_text(&json))),
            Err(errors) => Err(format!("{errors:?}")),
        };
        if written(&interpreted.result) != written(&compiled.result) {
            failures.push(format!(
                "{} (data {}):\n  compiled    {:?}\n  interpreted {:?}",
                case.src, case.data, compiled.result, interpreted.result
            ));
        }
    }
    assert!(values > 100 && plans > 10, "{values} value models and {plans} plans: the split looks wrong");
    assert!(failures.is_empty(), "{} of {} cases differ:\n{}", failures.len(), cases.len(), failures.join("\n"));
}

#[test]
fn reading_the_input_is_a_data_form_or_a_get_var_that_may_name_it() {
    let ast = |code: Json| Ast::from_json(&code).unwrap();
    let get_var = |name: Json| {
        ast(json!({ "1": { "tag": "STR", "elts": [name] }, "2": { "tag": "GET_VAR", "elts": [1] }, "root": 2 }))
    };
    assert!(!get_var(json!("x")).reads_input());
    assert!(get_var(json!("data")).reads_input());
    // A name computed at run time might be "data".
    let computed = ast(json!({
        "1": { "tag": "STR", "elts": ["da"] }, "2": { "tag": "STR", "elts": ["ta"] },
        "3": { "tag": "CONCAT", "elts": [1, 2] }, "4": { "tag": "GET_VAR", "elts": [3] }, "root": 4,
    }));
    assert!(computed.reads_input());
    let data = ast(json!({ "1": { "tag": "RECORD", "elts": [] }, "2": { "tag": "DATA", "elts": [1] }, "root": 2 }));
    assert!(data.reads_input());
    // Only what the program can reach counts.
    let unreachable = ast(json!({
        "1": { "tag": "NUM", "elts": ["1"] }, "2": { "tag": "RECORD", "elts": [] },
        "3": { "tag": "DATA", "elts": [2] }, "root": 1,
    }));
    assert!(!unreachable.reads_input());
}

/// A dialect that declares every program input-independent: L0000's words, nothing more.
struct Constant;

#[async_trait]
impl Dialect for Constant {
    fn lang_id(&self) -> &str {
        "0000"
    }
    fn input_independent(&self, _ast: &Ast) -> bool {
        true
    }
}

/// A program that doesn't read its input, from the corpus.
fn constant_case() -> Case {
    cases().into_iter().find(|c| c.src == "add 1 2..").expect("the corpus has add 1 2")
}

#[tokio::test]
async fn an_input_independent_program_compiles_to_a_value_that_interprets_by_identity() {
    let case = constant_case();
    let compiler = Compiler::new(Constant);
    let model = compiler.model(&case.ast, &json!({})).await.unwrap();
    assert_eq!(model.kind, ModelKind::Value(json!(3)));
    for input in [json!({}), json!({ "data": { "a": 1 }, "errors": [] }), json!([1, 2])] {
        let interpreted = compiler.interpret(&model, &input, &json!({}), Mode::Present, Identity::default()).await;
        assert_eq!(interpreted.result.unwrap().to_json(), Some(json!(3)));
        assert!(interpreted.effects.is_empty());
    }
}

#[test]
fn a_model_s_digest_covers_its_key_order() {
    use graffiticode_l0000::ModelKind;
    use graffiticode_l0000::preflight::digest_of;
    // Two values equal up to key order: different results as text, so different models.
    let a =
        Model::new("0186", ModelKind::Value(json!({ "type": "connector", "from": "a", "to": "b", "toSide": "auto" })));
    let b =
        Model::new("0186", ModelKind::Value(json!({ "type": "connector", "toSide": "auto", "from": "a", "to": "b" })));
    assert_ne!(a.digest(), b.digest());
    // The key-sorted digest models carried before 2026-11-07 is refused since the transition ended
    // (B5 slice 4b): admission binds the exact digest only.
    let mut legacy = a.to_json();
    legacy["digest"] = json!(digest_of(&json!({ "lang": "0186", "kind": "value", "carried": legacy["value"] })));
    assert_ne!(legacy["digest"], a.to_json()["digest"]);
    assert!(Model::from_json(&legacy).unwrap_err().contains("digest doesn't match"));
    // The exact one is read.
    assert_eq!(Model::from_json(&a.to_json()).unwrap(), a);
}

#[tokio::test]
async fn a_model_round_trips_through_json_and_refuses_tampering() {
    let case = constant_case();
    for compiler in [Compiler::new(L0000), Compiler::new(Constant)] {
        let model = compiler.model(&case.ast, &json!({})).await.unwrap();
        assert_eq!(Model::from_json(&model.to_json()).unwrap(), model);
    }
    let mut plan = Compiler::new(L0000).model(&case.ast, &json!({})).await.unwrap().to_json();
    plan["program"]["root"] = json!("1");
    assert!(Model::from_json(&plan).unwrap_err().contains("digest doesn't match"));
    // The digest binds the language and the kind too: relabelling either is refused.
    let good = Compiler::new(L0000).model(&case.ast, &json!({})).await.unwrap().to_json();
    let mut as_value = good.clone();
    as_value["kind"] = json!("value");
    as_value["value"] = good["program"].clone();
    assert!(Model::from_json(&as_value).unwrap_err().contains("digest doesn't match"));
    let mut other_lang = good.clone();
    other_lang["lang"] = json!("0158");
    assert!(Model::from_json(&other_lang).unwrap_err().contains("digest doesn't match"));
    assert!(Model::from_json(&good).is_ok());
    for bad in [
        json!(1),
        json!({ "lang": "0000", "kind": "other", "digest": "x" }),
        json!({ "lang": "0000", "kind": "value", "digest": "x" }),
    ] {
        assert!(Model::from_json(&bad).unwrap_err().starts_with("Error: not a model: "));
    }
}

#[tokio::test]
async fn a_model_from_another_language_is_refused() {
    let case = constant_case();
    let model = Model::new("0158", ModelKind::Plan(case.ast.clone()));
    let interpreted =
        Compiler::new(L0000).interpret(&model, &json!({}), &json!({}), Mode::Evaluate, Identity::default()).await;
    let errors = interpreted.result.unwrap_err();
    assert_eq!(errors[0].code.as_deref(), Some("model-language-mismatch"));
}

/// A dialect with an interpretation of its own, told which mode it is in.
struct Interpreting;

#[async_trait]
impl Dialect for Interpreting {
    fn lang_id(&self) -> &str {
        "0000"
    }
    async fn interpret(
        &self,
        _model: &Model,
        input: &Json,
        _state: Option<&Json>,
        mode: Mode,
    ) -> Option<Result<Json, Vec<Diagnostic>>> {
        Some(Ok(json!({ "input": input, "present": mode == Mode::Present })))
    }
}

#[tokio::test]
async fn a_dialect_may_interpret_its_own_plans_and_sees_the_mode() {
    let case = constant_case();
    let compiler = Compiler::new(Interpreting);
    let model = compiler.model(&case.ast, &json!({})).await.unwrap();
    let interpreted =
        compiler.interpret(&model, &json!({ "a": 1 }), &json!({}), Mode::Present, Identity::default()).await;
    assert_eq!(interpreted.result.unwrap().to_json(), Some(json!({ "input": { "a": 1 }, "present": true })));
}

#[test]
fn modes_are_evaluate_by_default_or_present() {
    assert_eq!(Mode::from_json(&Json::Null), Ok(Mode::Evaluate));
    assert_eq!(Mode::from_json(&json!("evaluate")), Ok(Mode::Evaluate));
    assert_eq!(Mode::from_json(&json!("present")), Ok(Mode::Present));
    assert!(Mode::from_json(&json!("render")).is_err());
}

#[tokio::test]
async fn by_default_a_language_can_t_materialize() {
    let case = constant_case();
    let compiler = Compiler::new(L0000);
    let model = compiler.model(&case.ast, &json!({})).await.unwrap();
    assert!(!L0000.materializes());
    let refused = compiler.materialize(&model, &json!({}), &json!({}), graffiticode_l0000::Recorded::default()).await;
    assert_eq!(refused.result.unwrap_err()[0].code.as_deref(), Some("materialize-unsupported"));
    assert_eq!(refused.mode, Mode::Replay);
}

// Instance state (docs/form-state-and-instances.md §3.4-§3.5).

#[tokio::test]
async fn by_default_a_language_declares_no_changes() {
    let case = constant_case();
    let compiler = Compiler::new(L0000);
    let model = compiler.model(&case.ast, &json!({})).await.unwrap();
    let refused = compiler
        .apply(&model, None, &[json!({ "type": "set-cell" })], None, &json!({}), Default::default())
        .await
        .unwrap_err();
    assert_eq!(refused[0].code.as_deref(), Some("changes-not-understood"));
}

#[tokio::test]
async fn an_apply_needs_a_change_and_a_model_of_its_own_language() {
    let case = constant_case();
    let compiler = Compiler::new(L0000);
    let model = compiler.model(&case.ast, &json!({})).await.unwrap();
    let refused = compiler.apply(&model, None, &[], None, &json!({}), Default::default()).await.unwrap_err();
    assert_eq!(refused[0].code.as_deref(), Some("bad-request"));
    let foreign = Model::new("0158", ModelKind::Plan(case.ast.clone()));
    let refused = compiler.apply(&foreign, None, &[json!({})], None, &json!({}), Default::default()).await.unwrap_err();
    assert_eq!(refused[0].code.as_deref(), Some("model-language-mismatch"));
}

/// A dialect whose program reads the instance state through the evaluator.
struct StateReading;

#[async_trait]
impl Dialect for StateReading {
    fn lang_id(&self) -> &str {
        "0000"
    }
    fn overrides(&self, op: &graffiticode_l0000::Op) -> bool {
        *op == graffiticode_l0000::Op::Prog
    }
    async fn eval(
        &self,
        cx: &mut graffiticode_l0000::Evaluator<'_>,
        id: graffiticode_l0000::NodeId,
        _op: &graffiticode_l0000::Op,
        _elts: &[graffiticode_l0000::NodeId],
    ) -> Option<graffiticode_l0000::value::Value> {
        let program = cx.eval_kernel(id).await.to_json();
        let state = cx.state().cloned();
        Some(graffiticode_l0000::value::Value::from_json(&json!({ "program": program, "state": state })))
    }
}

#[tokio::test]
async fn only_an_instance_read_s_evaluation_sees_its_state() {
    let case = constant_case();
    let compiler = Compiler::new(StateReading);
    let model = compiler.model(&case.ast, &json!({})).await.unwrap();
    let state = json!({ "v": 1 });
    let read = compiler
        .interpret_with_state(&model, &json!({}), Some(&state), &json!({}), Mode::Present, Identity::default())
        .await;
    assert_eq!(read.result.unwrap().to_json().unwrap()["state"], state);
    let plain = compiler.interpret(&model, &json!({}), &json!({}), Mode::Present, Identity::default()).await;
    assert_eq!(plain.result.unwrap().to_json().unwrap()["state"], Json::Null);
    let compiled = compiler.compile(&case.ast, &json!({}), &json!({}), Identity::default()).await;
    assert_eq!(compiled.result.unwrap().to_json().unwrap()["state"], Json::Null);
}

#[tokio::test]
async fn a_value_model_with_a_state_is_refused_not_shown_without_it() {
    let model = Model::new("0000", ModelKind::Value(json!(3)));
    let state = json!({ "v": 1 });
    let read = Compiler::new(L0000)
        .interpret_with_state(&model, &json!({}), Some(&state), &json!({}), Mode::Present, Identity::default())
        .await;
    assert_eq!(read.result.unwrap_err()[0].code.as_deref(), Some("state-unavailable"));
}
