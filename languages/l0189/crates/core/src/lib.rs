// SPDX-License-Identifier: MIT

//! L0189 — software visualization (docs/L0189-software-visualization.md, contract
//! docs/l0189-language-design.md).
//!
//! A program is one `software` snapshot: modules, the functions in them, the calls between
//! functions, where each lives in the repository, and how to show them. A compile checks it,
//! resolves the view (which modules are open, which edges are drawn between which visible
//! owners) and lays it out, returning `{type: "software-view", …}` for the Figma plugin and the
//! form. R0 is compile-only: the view is resolved here, not interpreted.

pub mod layout;
pub mod lexicon;
pub mod model;
pub mod vocab;
pub mod words;

use async_trait::async_trait;
use graffiticode_l0000::{Ast, Diagnostic, Dialect, Evaluator, Identity, Node, NodeId, Op, Record, Value};

pub use crate::lexicon::lexicon;
use crate::words::{key, report};

#[derive(Clone, Copy, Debug, Default)]
pub struct L0189;

/// How far a compile goes: to the resolved view (what the TypeScript mirror is compared on), or
/// to the laid-out view the plugin draws.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Stage {
    Resolved,
    Positioned,
}

#[derive(Clone, Copy, Debug)]
struct StageOnly(Stage);

/// A program compiled to its resolved view, before layout: the source graph and what is
/// visible, or the errors a compile reports.
pub async fn resolved(code: &serde_json::Value) -> Result<serde_json::Value, Vec<Diagnostic>> {
    let compiled = graffiticode_l0000::Compiler::new(StageOnly(Stage::Resolved))
        .compile(code, &serde_json::json!({}), &serde_json::json!({}), Identity::default())
        .await;
    Ok(compiled.result?.to_json().unwrap_or_default())
}

#[async_trait]
impl Dialect for StageOnly {
    fn lang_id(&self) -> &str {
        "0189"
    }

    fn overrides(&self, op: &Op) -> bool {
        *op == Op::Prog
    }

    async fn eval(&self, cx: &mut Evaluator<'_>, id: NodeId, op: &Op, elts: &[NodeId]) -> Option<Value> {
        word(cx, id, op, elts, self.0).await
    }
}

#[async_trait]
impl Dialect for L0189 {
    fn lang_id(&self) -> &str {
        "0189"
    }

    fn overrides(&self, op: &Op) -> bool {
        *op == Op::Prog
    }

    /// No L0189 word reads upstream data, so a program that does not read it compiles to a
    /// value model (interpreter plan C1).
    fn input_independent(&self, ast: &Ast) -> bool {
        !ast.reads_input()
    }

    async fn eval(&self, cx: &mut Evaluator<'_>, id: NodeId, op: &Op, elts: &[NodeId]) -> Option<Value> {
        word(cx, id, op, elts, Stage::Positioned).await
    }
}

async fn word(cx: &mut Evaluator<'_>, id: NodeId, op: &Op, elts: &[NodeId], stage: Stage) -> Option<Value> {
    if *op == Op::Prog {
        return Some(prog(cx, id, elts, stage).await);
    }
    let word = vocab::word_for_tag(op.tag())?;
    // A member or container whose arguments reported an error says nothing more about them:
    // each mistake is reported once, where it was made.
    let before = cx.error_count();
    Some(if vocab::property(word).is_some() {
        let given = cx.eval_arg(id, elts, 0).await;
        let rest = cx.eval_arg(id, elts, 1).await;
        words::property(cx, id, word, given, rest)
    } else if vocab::member(word).is_some() {
        let desc = cx.eval_arg(id, elts, 0).await;
        if cx.error_count() > before {
            return Some(Value::Record(Record::new()));
        }
        words::member(cx, id, word, desc)
    } else {
        let items = cx.eval_arg(id, elts, 0).await;
        let settings = cx.eval_arg(id, elts, 1).await;
        words::container(cx, id, word, items, settings, cx.error_count() > before)
    })
}

const PROGRAM_EXAMPLE: &str = "software [ module [ function id \"run\" name \"runTask\" path \"src/api.ts\" line 12 {} ] id \"api\" name \"Task API\" {} ] repo \"acme/backend\" revision \"4f1c2e9\" time \"2026-12-29T10:00:00Z\" {}";

/// The program is one `software` snapshot. Upstream data is never merged into it.
async fn prog(cx: &mut Evaluator<'_>, id: NodeId, elts: &[NodeId], stage: Stage) -> Value {
    let before = cx.error_count();
    let values = top_level(cx, id, elts).await;
    if cx.error_count() > before {
        return Value::Record(Record::new());
    }
    let snapshots: Vec<&Record> = values
        .iter()
        .filter_map(|v| match v {
            Value::Record(r) if r.len() == 1 => match r.get(&key("software")) {
                Some(Value::Record(s)) => Some(s),
                _ => None,
            },
            _ => None,
        })
        .collect();
    if snapshots.len() != 1 || values.len() != 1 {
        report(
            cx,
            id,
            "program-shape",
            format!("A program is one software snapshot, ending in `..`: e.g. {PROGRAM_EXAMPLE}.."),
        );
        return Value::Record(Record::new());
    }
    let program = match model::build(snapshots[0]) {
        Ok(program) => program,
        Err(problems) => {
            for p in problems {
                let at = p.at.unwrap_or(id);
                report(cx, at, p.code, p.message);
            }
            return Value::Record(Record::new());
        }
    };
    let resolved = model::resolve(&program);
    let mut json = serde_json::to_value(&resolved).expect("the view serializes");
    if stage == Stage::Positioned {
        json["layout"] = serde_json::to_value(layout::layout(&resolved)).expect("the layout serializes");
    }
    Value::from_json(&json)
}

/// The value of every top-level expression, as L0000's `EXPRS` gives them to `PROG`: each in
/// order, or the one value of a parenthesized function applied to the rest.
async fn top_level(cx: &mut Evaluator<'_>, id: NodeId, elts: &[NodeId]) -> Vec<Value> {
    let ast = cx.ast();
    let Some(&exprs) = elts.first() else { return vec![cx.eval_arg(id, elts, 0).await] };
    match ast.get(exprs) {
        Some(Node::Form { op: Op::Exprs, elts: items }) if !(items.len() > 1 && is_function(ast, items[0])) => {
            let mut values = Vec::with_capacity(items.len());
            for &item in items {
                values.push(cx.eval(item).await);
            }
            values
        }
        _ => match cx.eval_arg(id, elts, 0).await {
            Value::List(items) if !matches!(ast.get(exprs), Some(Node::Form { op: Op::Exprs, .. })) => items,
            one => vec![one],
        },
    }
}

fn is_function(ast: &Ast, id: NodeId) -> bool {
    matches!(ast.get(ast.unparenthesized(id)), Some(Node::Form { op: Op::Lambda, .. }))
}
