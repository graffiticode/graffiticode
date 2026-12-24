// SPDX-License-Identifier: MIT

//! The stage entry points report exactly the errors a compile reports at that stage
//! (docs/l0187-typescript-mirror-plan.md, "Diagnostics are compared at the stage that emits
//! them"). For every test program and documented program:
//!
//! - `evaluated` fails ⇒ the compile fails with exactly its errors, and so does `semantic`;
//! - else `semantic` fails ⇒ the compile fails with exactly its errors (resolution);
//! - else every error the compile reports, if any, is from a later stage (not `source`);
//! - and `measured` fails ⇒ the compile fails with exactly its errors, all `resource` or
//!   `content-limit` (stages R and M); else the compile's errors, if any, are `layout`.
//!
//! The mirror's fixtures are compared with these entry points (`tests/conformance.rs`), so a stage
//! that missed a production diagnostic (the `check` hook) would hide a difference.

use graffiticode_l0000::{Compiler, Diagnostic, Identity};
use graffiticode_l0187::{L0187, evaluated, measured, semantic};
use serde::Deserialize;
use serde_json::{Value as Json, json};

#[derive(Deserialize)]
struct Case {
    name: String,
    ast: Json,
}

fn all_cases() -> Vec<Case> {
    let mut cases: Vec<Case> = serde_json::from_str(include_str!("cases.json")).unwrap();
    cases.extend(serde_json::from_str::<Vec<Case>>(include_str!("doc-cases.json")).unwrap());
    cases
}

async fn compiled(ast: &Json) -> Result<(), Vec<Diagnostic>> {
    Compiler::new(L0187).compile(ast, &json!({}), &json!({}), Identity::default()).await.result.map(|_| ())
}

fn text(errors: &[Diagnostic]) -> String {
    serde_json::to_string_pretty(errors).unwrap()
}

#[tokio::test]
async fn each_stage_reports_the_errors_a_compile_reports_there() {
    let mut failures = Vec::new();
    let (mut at_evaluation, mut at_resolution, mut later, mut at_measurement) =
        (Vec::new(), Vec::new(), Vec::new(), Vec::new());
    for case in all_cases() {
        let compile = compiled(&case.ast).await;
        let evaluation = evaluated(&case.ast).await;
        let resolution = semantic(&case.ast).await.map(|_| ());
        let compile_errors = compile.as_ref().err().map(|e| text(e));
        match (&evaluation, &resolution) {
            (Err(e), _) => {
                at_evaluation.push(case.name.clone());
                if compile_errors.as_deref() != Some(&text(e)) {
                    failures.push(format!("{}: evaluated's errors are not the compile's", case.name));
                }
                if resolution.as_ref().err().map(|r| text(r)).as_deref() != Some(&text(e)) {
                    failures.push(format!("{}: semantic's errors are not evaluated's", case.name));
                }
            }
            (Ok(()), Err(r)) => {
                at_resolution.push(case.name.clone());
                if compile_errors.as_deref() != Some(&text(r)) {
                    failures.push(format!("{}: semantic's errors are not the compile's", case.name));
                }
            }
            (Ok(()), Ok(())) => {
                if let Err(errors) = &compile {
                    later.push(case.name.clone());
                    if let Some(e) = errors.iter().find(|e| e.category.as_deref() == Some("source")) {
                        failures.push(format!("{}: a source error after stage S: {}", case.name, e.message));
                    }
                }
                match measured(&case.ast).await {
                    Err(m) => {
                        at_measurement.push(case.name.clone());
                        if compile_errors.as_deref() != Some(&text(&m)) {
                            failures.push(format!("{}: measured's errors are not the compile's", case.name));
                        }
                        if let Some(e) = m
                            .iter()
                            .find(|e| !matches!(e.category.as_deref(), Some("resource") | Some("content-limit")))
                        {
                            failures.push(format!("{}: measured reported a non-R/M error: {}", case.name, e.message));
                        }
                    }
                    Ok(_) => {
                        if let Err(errors) = &compile
                            && let Some(e) = errors.iter().find(|e| e.category.as_deref() != Some("layout"))
                        {
                            failures.push(format!("{}: an R/M error measured missed: {}", case.name, e.message));
                        }
                    }
                }
            }
        }
    }
    eprintln!(
        "stop in evaluation: {}\nstop in resolution: {}\nstop later: {}\nstop in R or M: {}",
        at_evaluation.join(" "),
        at_resolution.join(" "),
        later.join(" "),
        at_measurement.join(" ")
    );
    assert!(
        !at_evaluation.is_empty() && !at_resolution.is_empty() && !at_measurement.is_empty(),
        "every stage stops some program"
    );
    assert!(failures.is_empty(), "{}", failures.join("\n"));
}
