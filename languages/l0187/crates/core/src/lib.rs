// SPDX-License-Identifier: MIT

//! L0187 — declarative FigJam boards. A program declares content, membership, relationships
//! and meaningful order; the compiler measures, arranges, routes and validates the board and
//! returns it positioned. Coordinates are compiled output, never source
//! (docs/l0187-language-design.md).
//!
//! ```text
//! board [
//!   page [
//!     sticky id "idea" text "Idea" {}
//!     sticky id "plan" text "Plan" {}
//!     connector id "idea-plan" from "idea" to "plan" label "develop" {}
//!   ] id "planning" name "Planning" layout FLOW direction RIGHT {}
//! ] title "Planning board" layout-profile FIGJAM_V1 {}..
//! ```
//!
//! L0187 has no TypeScript implementation: [`vocab`] is the source of truth for its words, and
//! [`lexicon`] is derived from it. Compiling evaluates and checks every word ([`eval`]), builds
//! the semantic board ([`ir`]) and resolves its ids, endpoints and orders ([`resolve`]).

pub mod check;
pub mod diag;
pub mod eval;
pub mod ir;
pub mod layout;
pub mod lexicon;
pub mod lower;
pub mod measure;
pub mod profile;
pub mod resolve;
pub mod route;
pub mod schema;
pub mod size;
pub mod suggest;
pub mod validate;
pub mod vocab;

use async_trait::async_trait;
use graffiticode_l0000::{Ast, Diagnostic, Dialect, Evaluator, Node, NodeId, Op, Value};

use crate::eval::{is_own, key, report};
pub use crate::lexicon::lexicon;
use crate::resolve::SourceMap;
use crate::vocab::{REMOVED_GEOMETRY, REMOVED_OTHER, SAVE_TO_FIGJAM};

#[derive(Clone, Copy, Debug, Default)]
pub struct L0187;

/// L0187 stopped after an early stage, for tests and tools that examine a stage on its own
/// (`evaluated`, `semantic`). It reports the production source diagnostics (`source_checks`), as
/// [`L0187`] does, so a stage's errors are the errors a compile reports at that stage.
#[derive(Clone, Copy, Debug)]
struct StageOnly(Stage);

/// The program's evaluation alone (stage S before resolution): every word's value checks,
/// descriptions, containers and layout rules, and PROG's shape, with no board built. The errors
/// are those a compile reports when it stops in evaluation; `Ok` means evaluation passed. The
/// TypeScript mirror's evaluator is compared with this
/// (`tests/conformance.rs`, docs/l0187-typescript-mirror-plan.md phase 2).
pub async fn evaluated(code: &serde_json::Value) -> Result<(), Vec<Diagnostic>> {
    let compiled = graffiticode_l0000::Compiler::new(StageOnly(Stage::Evaluated))
        .compile(code, &serde_json::json!({}), &serde_json::json!({}), graffiticode_l0000::Identity::default())
        .await;
    compiled.result.map(|_| ())
}

/// What stages R and M make of a program (docs/l0187-typescript-mirror-plan.md, phase 4): every
/// mark's and connector label's measurement, by id, and the width each section's title needs, as
/// `conformance/measurement.md` describes them; or the first failing stage's errors, whose
/// category names the stage (`source`, `resource`, `content-limit`).
pub async fn measured(code: &serde_json::Value) -> Result<serde_json::Value, Vec<Diagnostic>> {
    let compiled = graffiticode_l0000::Compiler::new(StageOnly(Stage::Measured))
        .compile(code, &serde_json::json!({}), &serde_json::json!({}), graffiticode_l0000::Identity::default())
        .await;
    Ok(compiled.result?.to_json().unwrap_or_default())
}

/// [`size::Sizes`] as `conformance/measurement.md` describes it: maps by id, and each line's
/// measured width, which the compiled board does not carry.
fn measurement(sizes: &size::Sizes) -> serde_json::Value {
    let one = |m: &size::Measured| {
        let mut json = serde_json::to_value(m).expect("a measurement serializes");
        json["lines"] = m
            .lines
            .iter()
            .map(|line| {
                let mut l = serde_json::to_value(line).expect("a line serializes");
                l["width"] = serde_json::json!(line.width);
                l
            })
            .collect();
        json
    };
    let by_id = |all: &std::collections::HashMap<String, size::Measured>| {
        all.iter().map(|(id, m)| (id.clone(), one(m))).collect::<serde_json::Map<_, _>>()
    };
    serde_json::json!({
        "marks": by_id(&sizes.marks),
        "labels": by_id(&sizes.labels),
        "titles": sizes.titles.iter().map(|(id, w)| (id.clone(), serde_json::json!(w))).collect::<serde_json::Map<_, _>>(),
    })
}

/// The semantic board a program declares, resolved and with defaults filled, before any
/// measurement or geometry.
pub async fn semantic(code: &serde_json::Value) -> Result<ir::Board, Vec<Diagnostic>> {
    let compiled = graffiticode_l0000::Compiler::new(StageOnly(Stage::Semantic))
        .compile(code, &serde_json::json!({}), &serde_json::json!({}), graffiticode_l0000::Identity::default())
        .await;
    let value = compiled.result?;
    let json = value.to_json().unwrap_or_default();
    serde_json::from_value(json).map_err(|e| vec![Diagnostic::new(format!("internal error: {e}"))])
}

#[async_trait]
impl Dialect for StageOnly {
    fn lang_id(&self) -> &str {
        "0187"
    }

    fn overrides(&self, op: &Op) -> bool {
        *op == Op::Prog
    }

    fn check(&self, ast: &Ast, errors: &mut graffiticode_l0000::Findings) {
        source_checks(ast, errors);
    }

    async fn eval(&self, cx: &mut Evaluator<'_>, id: NodeId, op: &Op, elts: &[NodeId]) -> Option<Value> {
        word(cx, id, op, elts, self.0).await
    }
}

/// Where a compile stops: after evaluation, after resolution (the semantic board), or at the end.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Stage {
    Evaluated,
    Semantic,
    Measured,
    Positioned,
}

async fn word(cx: &mut Evaluator<'_>, id: NodeId, op: &Op, elts: &[NodeId], stage: Stage) -> Option<Value> {
    if *op == Op::Prog {
        return Some(prog(cx, id, elts, stage).await);
    }
    let word = vocab::word_of_tag(op.tag())?;
    let before = cx.error_count();
    let value = if vocab::property(word).is_some() {
        let given = cx.eval_arg(id, elts, 0).await;
        let rest = cx.eval_arg(id, elts, 1).await;
        eval::property(cx, id, word, given, rest)
    } else if vocab::member(word).is_some() {
        let raw = cx.eval_arg(id, elts, 0).await;
        let quiet = cx.error_count() > before;
        eval::member(cx, id, word, raw, quiet)
    } else if word == SAVE_TO_FIGJAM {
        let raw = cx.eval_arg(id, elts, 0).await;
        eval::save_to_figjam(cx, id, raw)
    } else {
        let list = cx.eval_arg(id, elts, 0).await;
        let settings = cx.eval_arg(id, elts, 1).await;
        let quiet = cx.error_count() > before;
        eval::container(cx, id, word, list, settings, quiet)
    };
    Some(value)
}

#[async_trait]
impl Dialect for L0187 {
    fn lang_id(&self) -> &str {
        "0187"
    }

    fn overrides(&self, op: &Op) -> bool {
        *op == Op::Prog
    }

    /// No L0187 word reads upstream data, so a program that does not read it (`data`, a
    /// `get-var` that may name it) compiles to a value model (interpreter plan C1).
    fn input_independent(&self, ast: &Ast) -> bool {
        !ast.reads_input()
    }

    fn check(&self, ast: &Ast, errors: &mut graffiticode_l0000::Findings) {
        source_checks(ast, errors);
    }

    async fn eval(&self, cx: &mut Evaluator<'_>, id: NodeId, op: &Op, elts: &[NodeId]) -> Option<Value> {
        word(cx, id, op, elts, Stage::Positioned).await
    }
}

/// The source diagnostics added after parsing (early `{}`, hints on removed words and missing
/// terminators, which reach us as parser errors). Every stage reports them.
fn source_checks(ast: &Ast, errors: &mut graffiticode_l0000::Findings) {
    explain_removed_words(errors);
    explain_missing_terminator(errors);
    if !save_after_board(ast, errors) {
        early_close(ast, errors);
    }
}

/// The program's top-level expressions, in source order.
fn top_level_exprs(ast: &Ast) -> Vec<NodeId> {
    let Some(Node::Form { elts, .. }) = ast.get(ast.root()) else { return Vec::new() };
    let Some(Node::Form { elts: exprs, .. }) = elts.first().and_then(|&id| ast.get(id)) else { return Vec::new() };
    exprs.clone()
}

/// `save-to-figjam` is a statement before the board (spec "Saving to FigJam"). Written after it,
/// say so at the statement, rather than let the misplaced statement (and the `{}` often written
/// after it) read as an early-closed description. Returns whether it reported.
fn save_after_board(ast: &Ast, errors: &mut graffiticode_l0000::Findings) -> bool {
    let tag = |id: NodeId| match ast.get(id) {
        Some(Node::Form { op, .. }) => Some(op.tag().to_owned()),
        _ => None,
    };
    let exprs = top_level_exprs(ast);
    let Some(board) = exprs.iter().position(|&id| tag(id).as_deref() == Some("BOARD")) else { return false };
    let save_tag = vocab::node_tag(SAVE_TO_FIGJAM);
    let Some(&save) = exprs[board + 1..].iter().find(|&&id| tag(id).as_deref() == Some(save_tag.as_str())) else {
        return false;
    };
    let _ = graffiticode_l0000::Report::report(
        errors,
        diag::source(
            "save-to-figjam-placement",
            "save-to-figjam is written after the board. It is a statement of its own before the board, and takes only the file key: write `save-to-figjam \"https://www.figma.com/board/ABC123/Name\"` on the line above `board [ … ] {}..`.",
            ast.span(save),
        ),
    );
    true
}

/// A tag is written in capitals (`ROW`, `ARROW_LINES`); anything else is read as a word.
fn is_tag_spelling(word: &str) -> bool {
    word.chars().any(|c| c.is_ascii_uppercase())
        && word.chars().all(|c| c.is_ascii_uppercase() || c.is_ascii_digit() || c == '_')
}

/// An unknown word reaches the parser as an undefined reference. For a word L0187 removed, say
/// where placement went (design §6); for any other, classify it (`unknown-word`, `unknown-tag`)
/// and name the likely correct word when one is close (design §11, `suggest`).
fn explain_removed_words(errors: &mut graffiticode_l0000::Findings) {
    let source = diag::Category::Source.name();
    for index in 0..errors.len() {
        let message = &errors[index].message;
        let Some(word) = message.strip_prefix("Undefined reference '").and_then(|rest| rest.strip_suffix("'.")) else {
            continue;
        };
        let (text, code) = if REMOVED_GEOMETRY.contains(&word) {
            (
                format!(
                    " L0187 computes placement, so `{word}` is not a word: arrange content with `layout` (ROW, COLUMN, GRID with `columns`, or FLOW with `direction` and `before`) on the page, section or group that holds it, e.g. `group [ … ] id \"cards\" layout GRID columns 3 {{}}`."
                ),
                "removed-geometry",
            )
        } else if REMOVED_OTHER.contains(&word) {
            (format!(" `{word}` is not part of L0187."), "removed-word")
        } else if is_tag_spelling(word) {
            (format!(" `{word}` is not an L0187 tag.{}", suggest::did_you_mean(word)), "unknown-tag")
        } else {
            (format!(" `{word}` is not an L0187 word.{}", suggest::did_you_mean(word)), "unknown-word")
        };
        if !errors.amend(index, &text, code, source) {
            return;
        }
    }
}

/// A description missing its `{}` leaves its last property a value short. Say how a description
/// ends (design §11: the terminator stays a parser error, taught prominently).
fn explain_missing_terminator(errors: &mut graffiticode_l0000::Findings) {
    let source = diag::Category::Source.name();
    for index in 0..errors.len() {
        let message = &errors[index].message;
        let Some(tag) = message.strip_prefix("Too few arguments for ").and_then(|rest| rest.split('.').next()) else {
            continue;
        };
        let Some(word) = vocab::word_of_tag(tag) else { continue };
        if vocab::property(word).is_none() {
            continue;
        }
        let text = format!(
            " `{word}` takes a value and then the rest of its description: every description ends in `{{}}` after its last word, e.g. `sticky id \"a\" text \"A\" {{}}`."
        );
        if !errors.amend(index, &text, "unterminated-description", source) {
            return;
        }
    }
}

/// A `{}` written before the end of a description ends it there, and the words after it parse
/// as a second top-level description — well formed, and silently dropped. The board is the
/// only top-level expression built from L0187's description words.
fn early_close(ast: &Ast, errors: &mut graffiticode_l0000::Findings) {
    let exprs = top_level_exprs(ast);
    let own: Vec<NodeId> = exprs
        .iter()
        .copied()
        .filter(|&id| matches!(ast.get(id), Some(Node::Form { op, .. }) if is_own(op.tag()) || *op == Op::Record))
        .collect();
    if own.len() > 1 {
        let _ = graffiticode_l0000::Report::report(
            errors,
            diag::source(
                "early-close",
                format!(
                    "A `{{}}` ended a description early: the program has {} top-level descriptions where one `board [ … ] {{}}` was expected, and the words after the early `{{}}` started a new one. Every description ends in exactly one `{{}}`, after its last word: write `sticky id \"a\" text \"A\" fill \"yellow\" {{}}`, not `sticky id \"a\" text \"A\" {{}} fill \"yellow\" {{}}`.",
                    own.len()
                ),
                ast.span(own[1]),
            ),
        );
    }
}

const PROGRAM_EXAMPLE: &str = "board [ page [ sticky id \"a\" text \"Hello\" {} ] id \"p1\" name \"Page 1\" {} ] {}";

/// The program is one board, and optionally one `save-to-figjam` statement. Upstream data is
/// never spread into the output: the board is exactly what this program declares.
async fn prog(cx: &mut Evaluator<'_>, id: NodeId, elts: &[NodeId], stage: Stage) -> Value {
    let before = cx.error_count();
    let values = top_level(cx, id, elts).await;
    if cx.error_count() > before {
        return Value::Record(Default::default());
    }
    let single = |v: &Value, word: &str| matches!(v, Value::Record(r) if r.len() == 1 && r.get(&key(word)).is_some());
    let boards: Vec<&Value> = values.iter().filter(|v| single(v, "board")).collect();
    let saves: Vec<&Value> = values.iter().filter(|v| single(v, SAVE_TO_FIGJAM)).collect();
    if boards.len() != 1 {
        let tail = if saves.is_empty() {
            ""
        } else {
            " save-to-figjam names where to draw it, and needs the board beside it."
        };
        report(
            cx,
            id,
            "program-shape",
            format!("A program is one board, ending in `..`: e.g. {PROGRAM_EXAMPLE}..{tail}"),
        );
        return Value::Record(Default::default());
    }
    if saves.len() > 1 {
        report(
            cx,
            id,
            "save-to-figjam",
            "save-to-figjam is given twice. A board is drawn into one FigJam file: keep one save-to-figjam line.",
        );
        return Value::Record(Default::default());
    }
    let file_key = saves.first().and_then(|v| match v {
        Value::Record(r) => match r.get(&key(SAVE_TO_FIGJAM)) {
            Some(Value::Str(s)) => Some(s.clone()),
            _ => None,
        },
        _ => None,
    });
    if stage == Stage::Evaluated {
        return Value::Record(Default::default());
    }
    let Value::Record(board) = boards[0] else { unreachable!() };
    let board = match ir::build(board.get(&key("board")).expect("a board"), file_key) {
        Ok(board) => board,
        Err(message) => {
            report(cx, id, "internal", message);
            return Value::Record(Default::default());
        }
    };
    let spans = source_map(cx.ast());
    let errors = resolve::resolve(&board, &spans);
    if !errors.is_empty() {
        for error in errors {
            cx.report_diagnostic(error);
        }
        return Value::Record(Default::default());
    }
    if stage == Stage::Semantic {
        return Value::from_json(&serde_json::to_value(&board).expect("the board serializes"));
    }
    let over = resource_limits(&board);
    if !over.is_empty() {
        for (id, message) in over {
            let span = id.and_then(|id| spans.get(&id).and_then(|s| s.first()).copied());
            cx.report_diagnostic(diag::diagnostic(diag::Category::Resource, "resource-limit", message, span));
        }
        return Value::Record(Default::default());
    }
    let sizes = match size::size(&board) {
        Ok(sizes) => sizes,
        Err(limits) => {
            for limit in limits {
                let span = spans.get(&limit.id).and_then(|s| s.first()).copied();
                cx.report_diagnostic(diag::diagnostic(diag::Category::ContentLimit, limit.code, limit.message, span));
            }
            return Value::Record(Default::default());
        }
    };
    if stage == Stage::Measured {
        return Value::from_json(&measurement(&sizes));
    }
    match position(&board, &sizes) {
        Ok(json) => Value::from_json(&json),
        Err(diagnostic) => {
            cx.report_diagnostic(*diagnostic);
            Value::Record(Default::default())
        }
    }
}

/// Lays out, routes, lowers and validates the board. When a connector does not fit, the region
/// that holds both its ends gets one more step of spacing and everything is laid out again, at
/// most `REPAIR_ROUNDS` times; only spacing grows. Only a candidate the independent validator
/// accepts is returned, with its report.
fn position(board: &ir::Board, sizes: &size::Sizes) -> Result<serde_json::Value, Box<Diagnostic>> {
    position_within(board, sizes, profile::limits::REPAIR_ROUNDS, profile::limits::ROUTE_EVALUATIONS)
}

/// [`position`] with explicit work limits: `rounds` of added spacing and `evaluations` route
/// candidates per page. Tests use it to exercise the bounded failure.
pub fn position_within(
    board: &ir::Board,
    sizes: &size::Sizes,
    repair_rounds: usize,
    evaluations_per_page: usize,
) -> Result<serde_json::Value, Box<Diagnostic>> {
    let mut spacing = layout::Spacing::new();
    let mut evaluations = 0;
    let mut rounds = 0;
    // A board that routes but is tangled (connectors that cross, or that had to break the
    // section rule) gets more spacing in the regions concerned while repair rounds remain; the
    // least tangled layout found is kept, so the extra rounds never make a board worse.
    let mut best: Option<(Vec<layout::PageLayout>, route::Routed)> = None;
    let (pages, routed) = loop {
        let pages = layout::layout(board, sizes, &spacing);
        match route::route(board, &pages, sizes, evaluations_per_page) {
            Ok(routed) => {
                evaluations += routed.evaluations;
                let better = best.as_ref().is_none_or(|(_, b)| routed.tangles < b.tangles);
                let untangle = !routed.tangled.is_empty() && rounds < repair_rounds;
                let regions: Vec<String> = routed.tangled.iter().map(|u| u.region.clone()).collect();
                if better {
                    best = Some((pages, routed));
                }
                if !untangle || best.as_ref().is_some_and(|(_, b)| b.tangles == 0) {
                    break best.take().expect("a routed layout");
                }
                for region in regions {
                    *spacing.entry(region).or_insert(0.0) += profile::spacing::REPAIR_STEP;
                }
                rounds += 1;
            }
            Err((unrouted, spent)) => {
                evaluations += spent;
                // Widening to untangle made the board unroutable: keep the best layout found.
                if let Some(found) = best.take() {
                    break found;
                }
                if rounds == repair_rounds {
                    let ids: Vec<String> = unrouted.iter().map(|u| format!("{:?}", u.connector)).collect();
                    return Err(Box::new(diag::diagnostic(
                        diag::Category::Layout,
                        "layout-failure",
                        format!(
                            "The compiler could not route connector {} clear of the board's marks and labels within {}'s bounds ({} rounds of added spacing, {evaluations} route candidates). This is a compiler limitation, not an error in the program.",
                            ids.join(", "),
                            board.profile,
                            rounds + 1
                        ),
                        None,
                    )));
                }
                for u in unrouted {
                    *spacing.entry(u.region).or_insert(0.0) += profile::spacing::REPAIR_STEP;
                }
                rounds += 1;
            }
        }
    };
    let mut json = lower::lower(board, sizes, &pages, &routed.pages);
    let report = validate::validate(board, &json);
    if !report.accepted {
        return Err(Box::new(diag::diagnostic(
            diag::Category::Layout,
            "validation-failure",
            format!(
                "The compiler produced a layout that failed its own geometry checks, so it was not accepted: {}. This is a compiler limitation, not an error in the program.",
                report.failures().join("; ")
            ),
            None,
        )));
    }
    let mut report_json = serde_json::to_value(&report).expect("the report serializes");
    report_json["repair"] = serde_json::json!({ "rounds": rounds, "evaluations": evaluations });
    json["report"] = report_json;
    Ok(json)
}

/// The profile's resource limits (`profile::limits`): how many objects a board may have and how
/// long a text may be. Checked before measuring, so a huge board fails fast and the same way.
fn resource_limits(board: &ir::Board) -> Vec<(Option<String>, String)> {
    use profile::limits::{OBJECTS, TEXT_CHARS};
    let mut out = Vec::new();
    let mut objects = 0;
    let long = |id: &str, word: &str, text: &str, out: &mut Vec<(Option<String>, String)>| {
        let n = text.chars().count();
        if n > TEXT_CHARS {
            out.push((
                Some(id.to_owned()),
                format!("{word} {id:?}: its text is {n} characters, and {} lays out at most {TEXT_CHARS} per text. Split it across several marks.", board.profile),
            ));
        }
    };
    for page in &board.pages {
        objects += 1 + page.connectors.len();
        let mut children = Vec::new();
        ir::walk(&page.region, &mut |child, _| children.push(child));
        objects += children.len();
        for child in children {
            if let ir::Child::Sticky(m) | ir::Child::Shape(m) | ir::Child::Textbox(m) = child {
                long(&m.id, child.word(), &m.text, &mut out);
            }
        }
        for c in &page.connectors {
            if let Some(label) = &c.label {
                long(&c.id, "connector", label, &mut out);
            }
        }
    }
    if objects > OBJECTS {
        out.insert(
            0,
            (None, format!("The board has {objects} pages, marks, regions and connectors, and {} lays out at most {OBJECTS}. Split it into several boards.", board.profile)),
        );
    }
    out
}

/// Where every literal id was written: the span of each `id "…"` property, in source order.
fn source_map(ast: &Ast) -> SourceMap {
    let mut map = SourceMap::new();
    let tag = vocab::node_tag("id");
    for (id, node) in ast.nodes() {
        let Node::Form { op, elts } = node else { continue };
        if op.tag() != tag {
            continue;
        }
        if let (Some(Node::Str(text)), Some(span)) = (elts.first().and_then(|&e| ast.get(e)), ast.span(id)) {
            map.entry(text.clone()).or_default().push(span);
        }
    }
    for spans in map.values_mut() {
        spans.sort_by_key(|s| s.from);
    }
    map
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

/// A `LAMBDA`, or one in parentheses.
fn is_function(ast: &Ast, id: NodeId) -> bool {
    matches!(ast.get(ast.unparenthesized(id)), Some(Node::Form { op: Op::Lambda, .. }))
}
