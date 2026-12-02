// SPDX-License-Identifier: MIT

//! L0182 — surveys: ranked choice and rating scales. A program names the survey being taken
//! and, once something has answered, carries the response to it:
//!
//! ```text
//! survey [
//!   id "team-retro"
//!   session-id get-val-public "itemId"
//!   response [ choices ["fix the flaky tests before adding features"] write-in "…" ]
//! ]..
//! ```
//!
//! What the survey asks — its options or items, scales, wording and bounds — is not in the
//! program: the compiler reads it from the installed surveys (`source.rs`). Every word is an
//! attribute that evaluates to a one-key record; `survey`, `response` and each `ratings` entry
//! merge a list of them. All checking happens where a value is used.

pub mod assigned;
pub mod attributes;
pub mod backfill;
pub mod compat;
pub mod draw;
pub mod js;
pub mod preserve;
pub mod ranked;
pub mod rating;
pub mod resolve;
pub mod scales;
pub mod source;
pub mod survey;

use std::sync::{Arc, LazyLock};

use async_trait::async_trait;
use graffiticode_l0000::{Ast, Diagnostic, Dialect, Evaluator, Lexicon, NodeId, Op, Value};
use serde_json::Value as Json;

use crate::attributes::{VOCAB, check_value};
use crate::js::{Js, Obj};
use crate::preserve::{Lock, Preservation};
use crate::source::{Files, SurveySource};

/// The words L0182 adds to the base lexicon. Generated from the TypeScript package by
/// `tests/conformance/generate.mjs`.
const ADDITIONS_JSON: &str = include_str!("lexicon-additions.json");

static LEXICON: LazyLock<Lexicon> = LazyLock::new(|| {
    let additions = serde_json::from_str(ADDITIONS_JSON).expect("the embedded lexicon additions are valid");
    Lexicon::base().merge(additions, &[], Some("L0182")).expect("L0182 redefines no base word")
});

/// L0182's vocabulary: the base lexicon with the survey words laid over it.
pub fn lexicon() -> &'static Lexicon {
    &LEXICON
}

/// The dialect, holding the source it reads surveys from and the preservation manifest the draw
/// consults (`preserve.rs`). The default reads the installed surveys and the manifest this build
/// embeds; `with_source` is the seam the TypeScript calls `setSource`, and preserves nothing
/// until `with_preservation` gives it a manifest.
#[derive(Clone)]
pub struct L0182 {
    source: Arc<dyn SurveySource>,
    preservation: Arc<Preservation>,
}

impl Default for L0182 {
    /// Panics if the embedded manifest doesn't load or names a version that isn't installed, so
    /// a server with a bad manifest never starts.
    fn default() -> Self {
        let preservation = Preservation::embedded().unwrap_or_else(|e| panic!("{e}"));
        let source = Files::default();
        if let Err(problems) = preservation.validate(&source) {
            panic!("{}", problems.join("; "));
        }
        L0182::with_source(source).with_preservation(preservation)
    }
}

impl L0182 {
    pub fn with_source(source: impl SurveySource + 'static) -> Self {
        L0182 { source: Arc::new(source), preservation: Arc::new(Preservation::none()) }
    }

    /// The same dialect with `preservation` consulted before the draw. The caller validates it
    /// ([`Preservation::validate`]); an entry whose version can't be served is refused where
    /// it's used.
    pub fn with_preservation(self, preservation: Preservation) -> Self {
        L0182 { preservation: Arc::new(preservation), ..self }
    }
}

fn record(field: &str, value: Js) -> Value {
    Js::Obj(Obj::from([(field.to_owned(), value)])).to_value()
}

fn empty() -> Value {
    Js::Obj(Obj::new()).to_value()
}

/// Reports a failed word and stands in the empty record for it, so the enclosing list merges
/// nothing and the compile goes on to report everything else.
fn refuse(cx: &mut Evaluator<'_>, message: String) -> Value {
    cx.report_diagnostic(Diagnostic::new(message));
    empty()
}

#[async_trait]
impl Dialect for L0182 {
    fn lang_id(&self) -> &str {
        "0182"
    }

    /// For `/egress`: which preservation manifest this build carries (its full digest and the
    /// generation label it ships under), so a release check can compare it with
    /// `COMPILE_GENERATION_L0182`. Never an entry.
    fn status(&self) -> Option<Json> {
        let lock = Lock::embedded().ok();
        Some(serde_json::json!({
            "preservation": {
                "schema": preserve::SCHEMA,
                "generation": lock.as_ref().map(|l| l.generation.clone()),
                "manifest": self.preservation.digest(),
                "entries": self.preservation.len(),
            }
        }))
    }

    /// Published survey data and the draw are immutable functions of the program. As with
    /// the C1 languages, evaluate input-independent programs once into a value model; an
    /// explicit read of upstream input stays a plan evaluated by the ordinary kernel.
    fn input_independent(&self, ast: &Ast) -> bool {
        !ast.reads_input()
    }

    async fn eval(&self, cx: &mut Evaluator<'_>, id: NodeId, op: &Op, elts: &[NodeId]) -> Option<Value> {
        let tag = op.tag();
        if tag != "SURVEY" && tag != "RESPONSE" && !VOCAB.attributes.contains_key(tag) {
            return None;
        }
        let arg = cx.eval_arg(id, elts, 0).await;
        // Preserve the shared kernel's suspension rule for a pending argument. L0182 itself
        // never creates an assignment request.
        if arg.contains_pending() {
            return Some(cx.suspend(&[]));
        }
        let raw = Js::from_value(&arg);
        if tag == "SURVEY" {
            let asked = match survey::read_survey_attributes(&raw) {
                Ok(asked) => asked,
                Err(message) => return Some(refuse(cx, message)),
            };
            // Compile and plan interpretation use the same pure draw. L0182 has no assignment
            // exchange: value models are already complete and interpreted by identity.
            let resolved = draw::resolve(cx, &*self.source, &self.preservation, &asked);
            let loaded = match resolved {
                assigned::Resolved::Loaded(loaded) => loaded,
                assigned::Resolved::Pending(pending) => return Some(pending),
                assigned::Resolved::Refused(diagnostic) => {
                    cx.report_diagnostic(diagnostic);
                    return Some(empty());
                }
            };
            let built = survey::build_survey(&asked, &loaded);
            return Some(match built {
                Ok(compiled) => compiled.to_value(),
                Err(message) => refuse(cx, message),
            });
        }
        if tag == "RESPONSE" {
            return Some(match survey::build_response(&raw) {
                Ok(response) => record("response", response),
                Err(message) => refuse(cx, message),
            });
        }
        let row = VOCAB.attributes.get(tag)?;
        Some(match check_value(tag, row, &raw) {
            Some(message) => refuse(cx, message),
            None => record(&row.field, raw),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_lexicon_carries_every_word() {
        for word in
            ["survey", "response", "id", "session-id", "choices", "write-in", "ratings", "item", "rating", "comment"]
        {
            assert!(lexicon().get(word).is_some(), "{word}");
        }
    }
}
