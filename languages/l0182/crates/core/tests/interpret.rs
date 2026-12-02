// SPDX-License-Identifier: MIT

//! Ordinary C1-style interpretation: value models are interpreted by identity, while programs
//! that read input are plans evaluated by the kernel. Both modes match compile over the full
//! TypeScript-derived corpus; no assignment table, request, store or authority is required.

use std::sync::{
    Arc,
    atomic::{AtomicUsize, Ordering},
};

use graffiticode_l0000::{Compiler, Diagnostic, Identity, Mode, ModelKind, Value};
use graffiticode_l0182::js::Js;
use graffiticode_l0182::source::{Candidate, Files, SurveySource};
use graffiticode_l0182::{L0182, assigned::key};
use serde::Deserialize;
use serde_json::{Value as Json, json};

mod common;
use common::Prog;

#[derive(Deserialize)]
struct Case {
    src: String,
    ast: Json,
    fixture: Option<Served>,
}

#[derive(Deserialize)]
struct Served {
    data: Json,
}

fn written(result: &Result<Value, Vec<Diagnostic>>) -> Result<Option<String>, String> {
    match result {
        Ok(value) => Ok(value.to_json().map(|value| graffiticode_l0000::json_text(&value))),
        Err(errors) => Err(format!("{errors:?}")),
    }
}

#[tokio::test]
async fn every_case_interprets_exactly_as_it_compiles() {
    let cases: Vec<Case> = serde_json::from_str(include_str!("conformance/cases.json")).unwrap();
    assert_eq!(cases.len(), 3606, "review corpus additions or removals");
    let inputs = [json!({}), json!({"unrelated": 1}), json!({"data": {"unrelated": 2}, "errors": []})];
    let (mut values, mut plans, mut failures) = (0, 0, Vec::new());
    for case in &cases {
        let compiler = match &case.fixture {
            Some(served) => Compiler::new(L0182::with_source(graffiticode_l0182::source::Fixture(served.data.clone()))),
            None => Compiler::new(L0182::default()),
        };
        let model = match compiler.model(&case.ast, &json!({})).await {
            Ok(model) => model,
            Err(errors) => {
                let compiled = compiler.compile(&case.ast, &json!({}), &json!({}), Identity::default()).await;
                if written(&compiled.result) != Err(format!("{errors:?}")) {
                    failures.push(format!("{}: model errors {errors:?}, compile {:?}", case.src, compiled.result));
                }
                continue;
            }
        };
        match &model.kind {
            ModelKind::Value(_) => values += 1,
            ModelKind::Plan(_) => plans += 1,
        }
        for input in &inputs {
            let compiled = compiler.compile(&case.ast, input, &json!({}), Identity::default()).await;
            for mode in [Mode::Evaluate, Mode::Present] {
                let interpreted = compiler.interpret(&model, input, &json!({}), mode, Identity::default()).await;
                if interpreted.needs_assignment.is_some() || written(&interpreted.result) != written(&compiled.result) {
                    failures.push(format!(
                        "{} ({input}, {mode:?}): compile {:?}, interpret {:?}",
                        case.src, compiled.result, interpreted
                    ));
                }
            }
        }
    }
    eprintln!("identity gate: {values} value models, {plans} plans, {} corpus cases", cases.len());
    let count = failures.len();
    failures.truncate(8);
    assert!(failures.is_empty(), "{count} mismatches:\n{}", failures.join("\n\n"));
    assert!(values > 100, "input-independent survey programs must be value models");
}

struct Counted {
    files: Files,
    calls: Arc<AtomicUsize>,
}

impl SurveySource for Counted {
    fn candidates(&self, id: &Js) -> Result<Vec<Candidate>, String> {
        self.calls.fetch_add(1, Ordering::SeqCst);
        self.files.candidates(id)
    }
    fn missing(&self, id: &Js) -> String {
        self.files.missing(id)
    }
    fn named(&self, id: &Js) -> bool {
        self.files.named(id)
    }
}

fn program(survey: &str, session: Option<&str>, answered: bool) -> Json {
    let mut p = Prog::default();
    let session = session.map(|session| p.str(session));
    let response = if answered {
        let option = p.str("o0");
        let options = p.form("LIST", &[option]);
        let choices = p.form("CHOICES", &[options]);
        let attrs = p.form("LIST", &[choices]);
        vec![p.form("RESPONSE", &[attrs])]
    } else {
        Vec::new()
    };
    let survey = p.survey(survey, session, &response);
    p.program(&[survey])
}

#[tokio::test]
async fn value_models_are_complete_and_interpret_without_reading_the_source() {
    for (survey, session, answered) in [
        ("civic-priorities", Some("s-1"), false),
        ("civic-priorities", Some("s-1"), true),
        ("civic-priorities", None, false),
        ("civic-priorities-7", Some("s-1"), false),
    ] {
        let calls = Arc::new(AtomicUsize::new(0));
        let compiler = Compiler::new(L0182::with_source(Counted { files: Files::installed(), calls: calls.clone() }));
        let model = compiler.model(&program(survey, session, answered), &json!({})).await.unwrap();
        let ModelKind::Value(expected) = &model.kind else { panic!("a complete value model") };
        let read_at_compile = calls.load(Ordering::SeqCst);
        assert!(read_at_compile > 0);
        for input in [Json::Null, json!({"data": {"session": "another"}, "errors": []})] {
            for mode in [Mode::Evaluate, Mode::Present] {
                let result = compiler.interpret(&model, &input, &json!({}), mode, Identity::default()).await;
                assert!(result.needs_assignment.is_none());
                assert_eq!(result.result.unwrap().to_json(), Some(expected.clone()));
                assert_eq!(calls.load(Ordering::SeqCst), read_at_compile, "interpret is identity");
            }
        }
    }
}

#[tokio::test]
async fn input_dependent_sessions_use_the_normal_plan_path_without_assignments() {
    let mut p = Prog::default();
    let fallback = p.form("RECORD", &[]);
    let data = p.form("DATA", &[fallback]);
    let field = p.str("session");
    let session = p.form("GET", &[field, data]);
    let survey = p.survey("civic-priorities", Some(session), &[]);
    let code = p.program(&[survey]);
    let compiler = Compiler::new(L0182::default());
    let model = compiler.model(&code, &json!({})).await.unwrap();
    assert!(matches!(model.kind, ModelKind::Plan(_)));
    for session in ["s-1", "s-2", "items/abc/def"] {
        let input = json!({"session": session});
        let compiled = compiler.compile(&code, &input, &json!({}), Identity::default()).await;
        assert!(compiled.result.is_ok());
        for mode in [Mode::Evaluate, Mode::Present] {
            let result = compiler.interpret(&model, &input, &json!({}), mode, Identity::default()).await;
            assert!(result.needs_assignment.is_none());
            assert_eq!(written(&result.result), written(&compiled.result));
            // Even an obsolete table supplied by a direct caller cannot change the pure draw.
            let table =
                json!({key("civic-priorities", session): {"instance": "civic-priorities-3", "digest": "ignored"}});
            let result =
                compiler.interpret_assigned(&model, &input, &json!({}), mode, Identity::default(), Some(&table)).await;
            assert!(result.needs_assignment.is_none());
            assert_eq!(written(&result.result), written(&compiled.result));
        }
    }
}

#[tokio::test]
async fn answering_a_survey_preserves_its_version_across_value_models() {
    let compiler = Compiler::new(L0182::default());
    let taking = compiler.model(&program("civic-priorities", Some("s-1"), false), &json!({})).await.unwrap();
    let answering = compiler.model(&program("civic-priorities", Some("s-1"), true), &json!({})).await.unwrap();
    let (ModelKind::Value(taking), ModelKind::Value(answering)) = (taking.kind, answering.kind) else {
        panic!("both revisions are value models")
    };
    assert_eq!(taking["survey"]["instance"], answering["survey"]["instance"]);
    assert_eq!(taking["survey"], answering["survey"]);
    assert!(answering.get("response").is_some());
}
