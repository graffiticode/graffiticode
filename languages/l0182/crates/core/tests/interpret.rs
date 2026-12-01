// SPDX-License-Identifier: MIT

//! The interpretation gate (C4, `docs/c4-l0182-assignment-plan.md` §4): every conformance case
//! interpreted through the assignment exchange, the way the api would drive it.
//!
//! L0182 is no longer to be interpreted (`docs/c4-identity-alternative.md`): `/compile` takes a
//! pure draw, and this path is retired after that release. Until then this gate checks that the
//! exchange still agrees with the compile: the test plays the api, answering every request with
//! the compile's own pure draw (`draw::session_pick`), or `absent` when there is no candidate,
//! and the interpreted result must equal the plain compile, except where the extractor can't name
//! an identity. The deepest exchange is reported and bounded by 16 calls.

use graffiticode_l0000::{Compilation, Compiler, Identity, Mode, json_text};
use graffiticode_l0182::L0182;
use graffiticode_l0182::backfill::extract;
use graffiticode_l0182::draw::session_pick;
use graffiticode_l0182::js::Js;
use graffiticode_l0182::source::{Candidate, Files, Fixture, SurveySource};
use serde::Deserialize;
use serde_json::{Value as Json, json};

#[derive(Deserialize)]
struct Case {
    src: String,
    ast: Json,
    fixture: Option<Served>,
    expect: Expect,
}

#[derive(Deserialize)]
struct Expect {
    errors: Option<Vec<String>>,
}

#[derive(Deserialize)]
struct Served {
    data: Json,
}

fn cases() -> Vec<Case> {
    serde_json::from_str(include_str!("conformance/cases.json")).unwrap()
}

/// The conformance test's own deliberate differences from TypeScript, which concern compiling
/// and are skipped here too.
fn diverges(case: &Case) -> bool {
    case.ast.to_string().contains("\"GET_VAL_PUBLIC\"")
        || (case.src.contains("12345678901234567890")
            && case.expect.errors.iter().flatten().any(|e| e.contains("native code")))
}

fn inner(case: &Case) -> Box<dyn SurveySource> {
    match &case.fixture {
        Some(served) => Box::new(Fixture(served.data.clone())),
        None => Box::new(Files::installed()),
    }
}

/// The api's side of the exchange, answering with the compile's pure draw.
#[derive(Default)]
struct Api {
    table: serde_json::Map<String, Json>,
}

impl Api {
    fn answer(&mut self, request: &Json) {
        let key = request["key"].as_str().expect("a request names its key").to_owned();
        assert!(!self.table.contains_key(&key), "asked again for {key}");
        let survey = request["identity"]["survey"].as_str().unwrap();
        let session = request["identity"]["session"].as_str().unwrap();
        let mut candidates: Vec<(&str, &str)> = request["candidates"]
            .as_array()
            .unwrap()
            .iter()
            .map(|c| (c["instance"].as_str().unwrap(), c["digest"].as_str().unwrap()))
            .collect();
        candidates.sort();
        let entry = match candidates.as_slice() {
            [] => json!({ "absent": true }),
            [(instance, digest)] if *instance == survey => json!({ "instance": instance, "digest": digest }),
            _ => {
                let (instance, digest) = candidates[session_pick(survey, session, candidates.len())];
                json!({ "instance": instance, "digest": digest })
            }
        };
        self.table.insert(key, entry);
    }
}

/// What a run gave: the value's JSON text, or the error messages.
fn outcome(compiled: &Compilation) -> Result<Option<String>, Vec<String>> {
    match &compiled.result {
        Ok(value) => Ok(value.to_json().map(|json| json_text(&json))),
        Err(errors) => Err(errors.iter().map(|e| e.message.clone()).collect()),
    }
}

/// Interprets a case through the exchange. Returns the outcome, the final table and the
/// number of calls.
async fn exchange(case: &Case) -> (Result<Option<String>, Vec<String>>, Json, usize) {
    let compiler = Compiler::new(L0182::with_source(BoxedSource(inner(case))));
    let model = match compiler.model(&case.ast, &json!({})).await {
        Ok(model) => model,
        Err(errors) => return (Err(errors.into_iter().map(|e| e.message).collect()), json!({}), 0),
    };
    let mut api = Api::default();
    for call in 1..=16 {
        let table = Json::Object(api.table.clone());
        let compiled = compiler
            .interpret_assigned(&model, &json!({}), &json!({}), Mode::Evaluate, Identity::default(), Some(&table))
            .await;
        match &compiled.needs_assignment {
            Some(requests) => {
                assert!(!requests.is_empty(), "{}: an empty needsAssignment", case.src);
                for request in requests {
                    api.answer(request); // asserts progress: never a key already answered
                }
            }
            None => return (outcome(&compiled), table, call),
        }
    }
    panic!("{}: no result within 16 calls", case.src);
}

struct BoxedSource(Box<dyn SurveySource>);

impl SurveySource for BoxedSource {
    fn candidates(&self, id: &Js) -> Result<Vec<Candidate>, String> {
        self.0.candidates(id)
    }
    fn missing(&self, id: &Js) -> String {
        self.0.missing(id)
    }
    fn named(&self, id: &Js) -> bool {
        self.0.named(id)
    }
}

async fn compile_with(source: impl SurveySource + 'static, ast: &Json) -> Result<Option<String>, Vec<String>> {
    let compiled =
        Compiler::new(L0182::with_source(source)).compile(ast, &json!({}), &json!({}), Identity::default()).await;
    outcome(&compiled)
}

/// Where interpreting can't be compared with the compile: an occurrence whose identity the
/// extractor can't name (its program computes the survey or session).
fn deliberate(case: &Case) -> bool {
    !extract(&case.ast, None, false)["quarantine"].as_array().unwrap().is_empty()
}

#[tokio::test]
async fn every_case_interprets_through_the_exchange() {
    let cases = cases();
    assert!(cases.len() >= 3000, "the fixture looks truncated: {} cases", cases.len());
    let mut unexplained = Vec::new();
    let mut deliberate_count = 0;
    let mut deepest = (0, String::new());
    for case in cases.iter().filter(|case| !diverges(case)) {
        let (interpreted, _table, calls) = exchange(case).await;
        if calls > deepest.0 {
            deepest = (calls, case.src.clone());
        }
        let compiled = compile_with(BoxedSource(inner(case)), &case.ast).await;
        if deliberate(case) {
            deliberate_count += 1;
        } else if compiled != interpreted {
            unexplained.push(format!("{}\n  interpreted {interpreted:?}\n  compiled    {compiled:?}", case.src));
        }
    }
    eprintln!(
        "interpretation gate: deepest exchange {} calls ({}); {deliberate_count} cases not comparable",
        deepest.0, deepest.1
    );
    let other = unexplained.len();
    unexplained.truncate(5);
    assert!(other == 0, "{other} cases differ from the compile:\n\n{}", unexplained.join("\n\n"));
    assert!(deepest.0 <= 16);
}
