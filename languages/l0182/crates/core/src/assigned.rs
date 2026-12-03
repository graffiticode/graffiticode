// SPDX-License-Identifier: MIT

//! Survey helpers shared by the pure draw (`draw.rs`), the backfill extractor and the
//! compatibility report: the identity key, the version rule, and the stateless pick for a
//! sessionless occurrence with its program digest (`docs/c4-identity-alternative.md`).

use std::collections::HashMap;

use graffiticode_l0000::{Ast, Diagnostic, Evaluator, Node, Value, json_text};
use serde_json::{Value as Json, json};
use sha2::{Digest, Sha256};

use crate::js::Js;
use crate::source::{Candidate, Loaded, SurveySource, digest_of, parse};
use crate::survey::Asked;

/// What this run has counted, kept for the invocation only.
#[derive(Default)]
struct Run {
    /// Each ref's sessionless occurrences so far.
    sessionless: HashMap<String, usize>,
    program: Option<String>,
}

/// How an occurrence resolved.
pub enum Resolved {
    Loaded(Loaded),
    Refused(Diagnostic),
}

/// The key of the identity `(ref, session)`: the JSON text of `[ref, session]`.
pub fn key(survey: &str, session: &str) -> String {
    json!([survey, session]).to_string()
}

/// Whether `instance` is what `survey` may be served as: the ref itself for a named version,
/// `<ref>-<n>` for a survey id (the bare/named distinction), never the other.
pub fn is_version_of(instance: &str, survey: &str, named: bool) -> bool {
    if named {
        return instance == survey;
    }
    instance
        .strip_prefix(survey)
        .and_then(|rest| rest.strip_prefix('-'))
        .is_some_and(|n| !n.is_empty() && n.bytes().all(|b| b.is_ascii_digit()))
}

/// The stateless pick for a sessionless occurrence, for the pure draw (`draw.rs`).
pub(crate) fn sessionless(
    cx: &mut Evaluator<'_>,
    source: &dyn SurveySource,
    asked: &Asked,
    survey: &str,
    mut candidates: Vec<Candidate>,
) -> Resolved {
    let ast = cx.ast();
    let run = cx.exec().state::<Run>();
    let ordinal = {
        let count = run.sessionless.entry(survey.to_owned()).or_default();
        *count += 1;
        *count - 1
    };
    let program = run.program.get_or_insert_with(|| program_digest(ast)).clone();
    if candidates.is_empty() {
        return Resolved::Refused(Diagnostic::new(source.missing(&asked.id)));
    }
    candidates.sort_by(|a, b| a.instance.cmp(&b.instance));
    let chosen = &candidates[pick(&program, survey, ordinal, candidates.len())];
    match parse(&chosen.instance, &chosen.text) {
        Ok(data) => Resolved::Loaded(Loaded { instance: Js::Str(chosen.instance.clone()), data }),
        Err(message) => Resolved::Refused(Diagnostic::new(message)),
    }
}

/// The sessionless pick: SHA-256 over the UTF-8 text `"<program>\n<ref>\n<ordinal>"` (the
/// program digest in lower-case hex, the ordinal in decimal), its first eight bytes read as a
/// big-endian `u64`, modulo `n`.
pub fn pick(program: &str, survey: &str, ordinal: usize, n: usize) -> usize {
    let hash = Sha256::digest(format!("{program}\n{survey}\n{ordinal}").as_bytes());
    let mut first = [0u8; 8];
    first.copy_from_slice(&hash[..8]);
    (u64::from_be_bytes(first) % n as u64) as usize
}

/// The program digest: lower-case hex SHA-256 of a canonical text of the program's graph, with
/// bounded work and cycles allowed. The text is `root <id>` and then one line per node reachable
/// from the root, each visited once (`Ast::reachable`), in that order: `<id> <node>`, where a
/// form is `(<TAG> <child id>…)` and a literal is `n:<number>`, `s:<JSON string>`,
/// `i:<JSON string>`, `t:<JSON string>`, `true`, `false` or `null`. Node ids are written, not
/// expanded, so a shared subtree is written once and a cycle is a back reference. Source
/// positions are left out. One stored program always gives the same digest, as its model does.
pub fn program_digest(ast: &Ast) -> String {
    let mut text = format!("root {}\n", ast.root());
    for (id, node) in ast.reachable() {
        text.push_str(&id.to_string());
        text.push(' ');
        match node {
            Node::Num(n) => {
                text.push_str("n:");
                text.push_str(&Value::Num(n.clone()).to_json().map(|j| json_text(&j)).unwrap_or_default());
            }
            Node::Str(s) => text.push_str(&format!("s:{}", Json::String(s.clone()))),
            Node::Ident(s) => text.push_str(&format!("i:{}", Json::String(s.clone()))),
            Node::Bool(b) => text.push_str(if *b { "true" } else { "false" }),
            Node::Tag(s) => text.push_str(&format!("t:{}", Json::String(s.clone()))),
            Node::Null => text.push_str("null"),
            Node::Form { op, elts } => {
                text.push('(');
                text.push_str(op.tag());
                for elt in elts {
                    text.push(' ');
                    text.push_str(&elt.to_string());
                }
                text.push(')');
            }
        }
        text.push('\n');
    }
    digest_of(&text)
}

#[cfg(test)]
mod tests {
    use std::collections::HashSet;

    use super::*;

    #[test]
    fn keys_are_unambiguous() {
        assert_eq!(key("civic-priorities", "s-1"), r#"["civic-priorities","s-1"]"#);
        assert_ne!(key("a", "b\",\"c"), key("a\",\"b", "c"));
    }

    #[test]
    fn versions_of_a_ref() {
        assert!(is_version_of("civic-priorities-7", "civic-priorities", false));
        assert!(is_version_of("civic-priorities-7", "civic-priorities-7", true));
        // The bare/named distinction: neither is served as the other.
        assert!(!is_version_of("civic-priorities", "civic-priorities", false));
        assert!(!is_version_of("civic-priorities-3-1", "civic-priorities-3", true));
        assert!(!is_version_of("civic-priorities-x", "civic-priorities", false));
        assert!(!is_version_of("civic-prioritiesx-1", "civic-priorities", false));
        assert!(!is_version_of("workplace-pulse-1", "civic-priorities", false));
    }

    #[test]
    fn the_pick_is_stable_and_spreads() {
        assert_eq!(pick("p", "s", 0, 12), pick("p", "s", 0, 12));
        let picks: HashSet<usize> = (0..64).map(|o| pick("p", "civic-priorities", o, 12)).collect();
        assert!(picks.len() > 6, "{picks:?}");
        assert!((0..64).all(|o| pick("p", "s", o, 1) == 0));
    }
}
