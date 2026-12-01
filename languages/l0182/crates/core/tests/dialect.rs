// SPDX-License-Identifier: MIT

//! The dialect across compiles: what one compile cannot show the conformance test.

use graffiticode_l0000::{Compiler, Identity};
use graffiticode_l0182::L0182;
use serde_json::{Value as Json, json};

mod common;
use common::Prog;

/// A program taking `survey` with `session`.
fn taking(survey: &str, session: &str) -> Json {
    let mut p = Prog::default();
    let s = p.session(survey, session);
    p.program(&[s])
}

/// The AST of a corpus program.
fn ast(src: &str) -> Json {
    let cases: Vec<Json> = serde_json::from_str(include_str!("conformance/cases.json")).unwrap();
    cases
        .into_iter()
        .find(|case| case["src"] == src)
        .map(|case| case["ast"].clone())
        .expect("the case is in the corpus")
}

async fn compile(compiler: &Compiler, ast: &Json, data: Json) -> Json {
    compiler.compile(ast, &data, &json!({}), Identity::default()).await.result.unwrap().to_json().unwrap()
}

#[tokio::test]
async fn a_session_keeps_its_version_on_every_compiler() {
    // No memory: separate compilers (separate instances, or a restart) serve the same version.
    let taken = ast(r#"survey [ id "civic-priorities" session-id "s-1" ].."#);
    let first = compile(&Compiler::new(L0182::default()), &taken, json!({})).await["survey"]["instance"].clone();
    for _ in 0..5 {
        let compiler = Compiler::new(L0182::default());
        assert_eq!(compile(&compiler, &taken, json!({})).await["survey"]["instance"], first);
    }
}

#[tokio::test]
async fn the_version_a_session_gets_is_pinned() {
    // I1: sha256("<ref>\n<session>") over the candidates sorted by instance name. A change to
    // these values re-draws every unanswered respondent: it needs an owner decision.
    let compiler = Compiler::new(L0182::default());
    for (session, survey, expected) in [
        ("s-1", "civic-priorities", draw_of("civic-priorities", "s-1", 12)),
        ("s-2", "civic-priorities", draw_of("civic-priorities", "s-2", 12)),
        ("s-1", "workplace-pulse", draw_of("workplace-pulse", "s-1", 3)),
    ] {
        let taken = taking(survey, session);
        assert_eq!(
            compile(&compiler, &taken, json!({})).await["survey"]["instance"],
            json!(expected),
            "{survey} {session}"
        );
    }
}

/// The instance I1 serves: candidates sorted by name, indexed by `session_pick`.
fn draw_of(survey: &str, session: &str, n: usize) -> String {
    let mut names: Vec<String> = (1..=n).map(|v| format!("{survey}-{v}")).collect();
    names.sort();
    names[graffiticode_l0182::draw::session_pick(survey, session, n)].clone()
}

#[test]
fn session_pick_is_pinned() {
    use graffiticode_l0182::draw::session_pick;
    assert_eq!(session_pick("civic-priorities", "s-1", 12), PINNED[0]);
    assert_eq!(session_pick("civic-priorities", "s-2", 12), PINNED[1]);
    assert_eq!(session_pick("workplace-pulse", "s-1", 3), PINNED[2]);
}

#[tokio::test]
async fn without_a_session_a_program_always_gets_the_same_version() {
    let taken = ast(r#"survey [ id "civic-priorities"  ].."#);
    let first = compile(&Compiler::new(L0182::default()), &taken, json!({})).await["survey"]["instance"].clone();
    for _ in 0..5 {
        let compiler = Compiler::new(L0182::default());
        assert_eq!(compile(&compiler, &taken, json!({})).await["survey"]["instance"], first);
    }
}

#[tokio::test]
async fn a_named_version_is_served_as_named() {
    let compiler = Compiler::new(L0182::default());
    let taken = taking("civic-priorities-7", "s-1");
    assert_eq!(compile(&compiler, &taken, json!({})).await["survey"]["instance"], json!("civic-priorities-7"));
}

#[tokio::test]
async fn the_data_a_compile_is_handed_never_reaches_the_output() {
    // PROG ignores `data`: a stored model, an envelope singly or doubly wrapped, or nothing.
    let compiler = Compiler::new(L0182::default());
    let taken = ast(r#"survey [ id "school-1" ].."#);
    let plain = compile(&compiler, &taken, json!({})).await;
    for data in [
        json!({ "response": { "choices": ["o0"] } }),
        json!({ "survey": { "title": "STALE", "options": [] } }),
        json!({ "data": { "survey": { "title": "STALE" } }, "errors": [] }),
        json!({ "data": { "data": { "survey": { "title": "STALE" } }, "errors": [] }, "errors": [] }),
        json!(null),
        json!("nope"),
        json!([]),
    ] {
        assert_eq!(compile(&compiler, &taken, data).await, plain);
    }
}

/// `session_pick` for the identities above, computed independently (Python's hashlib).
const PINNED: [usize; 3] = [8, 3, 0];
