// SPDX-License-Identifier: MIT

//! Static checks, run before a program is evaluated.
//!
//! The parser reports a syntax error by putting an `ERROR` node in the tree. Every `ERROR`
//! reachable from the root is reported here, so a program with one is never evaluated.

use std::collections::HashSet;

use crate::ast::{Ast, Node, NodeId, Op};
use crate::error::{Diagnostic, Report, excerpt};
use crate::format::Pattern;

/// The kernel's checks of `ast`, without a pool: [`check_into`] reports into a request's
/// findings.
pub fn check(ast: &Ast) -> Vec<Diagnostic> {
    let mut errors = Vec::new();
    check_into(ast, &mut errors);
    errors
}

/// The kernel's checks of `ast`, reported into `errors`.
pub fn check_into(ast: &Ast, errors: &mut impl Report) {
    let mut seen = HashSet::new();
    let mut pending = vec![ast.root()];
    while let Some(id) = pending.pop() {
        if !seen.insert(id) {
            continue;
        }
        let Some(Node::Form { op, elts }) = ast.get(id) else { continue };
        let more = match op {
            Op::Error => parse_error(ast, id, elts).report_to(errors),
            // The console resolves the named value when the program is saved and stores it as
            // the second element; without it there is nothing to return.
            Op::GetValPrivate | Op::GetValPublic if elts.len() < 2 => {
                let word = if *op == Op::GetValPrivate { "get-val-private" } else { "get-val-public" };
                Diagnostic::at(format!("{word} requires a resolved value."), ast.span(id)).report_to(errors)
            }
            // A literal pattern is checked here, so a bad one fails before anything runs and
            // points at the pattern; a computed one is checked when it is used.
            Op::FormatNumber => {
                pending.extend(elts.iter().rev());
                if let Some((&pattern, Some(Node::Str(text)))) = elts.first().map(|id| (id, ast.get(*id)))
                    && let Err(err) = Pattern::parse(text)
                {
                    Diagnostic::at(format!("format-number: {err}"), ast.span(pattern)).report_to(errors)
                } else {
                    true
                }
            }
            // Pushed in reverse so errors come out in source order.
            _ => {
                pending.extend(elts.iter().rev());
                true
            }
        };
        if !more {
            break;
        }
    }
}

/// `ERROR(message, from, to)`.
fn parse_error(ast: &Ast, id: NodeId, elts: &[NodeId]) -> Diagnostic {
    let message = match elts.first().and_then(|&elt| ast.get(elt)) {
        Some(Node::Str(message)) => match excerpt(message) {
            whole if whole.len() == message.len() => message.clone(),
            part => format!("{part}…"),
        },
        _ => "Syntax error.".to_owned(),
    };
    let offset = |i: usize| match elts.get(i).and_then(|&elt| ast.get(elt)) {
        Some(Node::Num(n)) if n.to_f64().is_finite() => Some(n.to_f64() as i64),
        _ => None,
    };
    match (offset(1), offset(2)) {
        (Some(from), Some(to)) => Diagnostic::spanning(message, from, to),
        _ => Diagnostic::at(message, ast.span(id)),
    }
}
