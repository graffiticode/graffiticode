// SPDX-License-Identifier: MIT

//! The stateless picker and its bounded program digest, shared by compile and value models.
//! These regressions survive retirement of the stateful assignment exchange.

use graffiticode_l0000::{Ast, Compilation, Compiler, Identity, Mode};
use graffiticode_l0182::L0182;
use graffiticode_l0182::assigned::{key, program_digest};
use serde_json::{Value as Json, json};

mod common;
use common::Prog;

async fn interpret(code: &Json, table: &Json) -> Compilation {
    let compiler = Compiler::new(L0182::default());
    let model = compiler.model(code, &json!({})).await.expect("a model");
    compiler.interpret_assigned(&model, &json!({}), &json!({}), Mode::Evaluate, Identity::default(), Some(table)).await
}

fn value(compiled: &Compilation) -> Json {
    assert!(compiled.needs_assignment.is_none(), "an identity interpreter never asks for assignments");
    compiled.result.as_ref().unwrap_or_else(|errors| panic!("{errors:?}")).to_json().unwrap()
}

// ---- The program digest: bounded, with shared subgraphs and cycles ----

/// A program whose untaken branch holds `shape` (a DAG or a cycle) and whose taken branch is a
/// sessionless survey, so the program digest is computed.
fn untaken(build: impl FnOnce(&mut Prog) -> u32) -> Json {
    let mut p = Prog::default();
    let hidden = build(&mut p);
    let no = p.node("BOOL", vec![json!(false)]);
    let shown = p.survey("civic-priorities", None, &[]);
    let branch = p.form("IF", &[no, hidden, shown]);
    p.program(&[branch])
}

#[tokio::test]
async fn the_program_digest_is_bounded_for_a_shared_dag_and_a_cycle() {
    // 45 nodes, each referring twice to the one before: 2^44 paths if expanded.
    let dag = untaken(|p| {
        let mut prev = p.str("leaf");
        for _ in 0..44 {
            prev = p.form("LIST", &[prev, prev]);
        }
        prev
    });
    // A list that contains itself.
    let cycle = untaken(|p| {
        let leaf = p.str("leaf");
        let list = p.form("LIST", &[leaf]);
        let mut pool = std::mem::take(p);
        pool.set_elts(list, &[leaf, list]);
        *p = pool;
        list
    });
    for code in [dag, cycle] {
        // Expanding the graph (the previous digest) never returned for either; this is linear.
        let started = std::time::Instant::now();
        let first = value(&interpret(&code, &json!({})).await);
        assert!(started.elapsed() < std::time::Duration::from_secs(5), "{:?}", started.elapsed());
        assert_eq!(value(&interpret(&code, &json!({})).await), first);
        let digest = program_digest(&Ast::from_json(&code).unwrap());
        assert_eq!(digest, program_digest(&Ast::from_json(&code).unwrap()));
    }
}

#[test]
fn the_program_digest_covers_the_program_and_nothing_else() {
    let make = |text: &str| {
        let mut p = Prog::default();
        let s = p.str(text);
        p.program(&[s])
    };
    let a = program_digest(&Ast::from_json(&make("a")).unwrap());
    assert_ne!(a, program_digest(&Ast::from_json(&make("b")).unwrap()));
    // Source positions don't count.
    let mut placed = make("a");
    placed["1"]["coord"] = json!({ "from": 0, "to": 3 });
    assert_eq!(a, program_digest(&Ast::from_json(&placed).unwrap()));
}

// ---- Sessionless (selected: stateless reads) ----

#[tokio::test]
async fn a_sessionless_occurrence_is_never_requested_and_picks_statelessly() {
    let mut p = Prog::default();
    let a = p.survey("civic-priorities", None, &[]);
    let b = p.survey("civic-priorities", None, &[]);
    let list = p.form("LIST", &[a, b]);
    let code = p.program(&[list]);
    let first = value(&interpret(&code, &json!({})).await);
    for _ in 0..3 {
        assert_eq!(value(&interpret(&code, &json!({})).await), first);
    }
    // A table, even one naming these surveys, changes nothing: nothing is looked up.
    let table = json!({ key("civic-priorities", ""): { "instance": "civic-priorities-1", "digest": "ignored" } });
    assert_eq!(value(&interpret(&code, &table).await), first);
    assert!(first[0]["survey"].get("sessionId").is_none());
}
