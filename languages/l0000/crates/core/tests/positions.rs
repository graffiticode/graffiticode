// SPDX-License-Identifier: MIT

//! Error positions agree with the TypeScript implementation (error handling proposal, PR 2d).
//!
//! `conformance/positions.json` (regenerate with `conformance/positions.mjs`) holds every
//! failing program of the conformance corpus and programs whose errors sit after or beside
//! non-ASCII text (BMP characters, an astral emoji, combining marks, a ZWJ sequence) and on
//! several lines (LF, blank lines, CRLF), each with the errors TypeScript reported and where.
//! For every case the Rust kernel must report each of those errors with the same `from` and
//! `to`, and no positioned error TypeScript didn't.
//!
//! **The unit.** `from` and `to` are offsets into the program's source in UTF-16 code units,
//! `from` inclusive and `to` exclusive; `-1` for both means no position. Both kernels take
//! them from the AST `@graffiticode/parser` produced (a JavaScript string's indices), and
//! neither recomputes them; this test also checks each one by slicing the source in UTF-16
//! units and comparing the text with what JavaScript sliced.
//!
//! **A parser quirk, shared by both kernels.** A list element that is neither first nor last
//! is reported one unit right of where it starts (`[1 foo bar]` puts `foo` at 4, not 3; its
//! `text` is `"oo "`). It comes from the parser, upstream of both kernels, so they agree; the
//! cases pin it until the parser is fixed, which would change public positions and is a
//! separate decision.

use std::sync::Arc;

use async_trait::async_trait;
use graffiticode_l0000::{Compiler, Identity, L0000, LanguageSchema, SchemaError, SchemaSource};
use serde::Deserialize;
use serde_json::{Value as Json, json};

#[derive(Deserialize)]
struct Case {
    src: String,
    set: String,
    data: Json,
    ast: Json,
    errors: Vec<Expected>,
    /// Present for `use` cases (as in cases.json): the schema the upstream language
    /// publishes, or null if its fetch fails.
    #[serde(default, deserialize_with = "present")]
    schema: Option<Option<Json>>,
}

fn present<'de, D: serde::Deserializer<'de>>(deserializer: D) -> Result<Option<Option<Json>>, D::Error> {
    Option::<Json>::deserialize(deserializer).map(Some)
}

#[derive(Deserialize, Debug)]
struct Expected {
    message: String,
    from: i64,
    to: i64,
    text: Option<String>,
}

struct OneSchema(Option<Json>);

#[async_trait]
impl SchemaSource for OneSchema {
    async fn schema(&self, lang: &str) -> Result<Arc<LanguageSchema>, SchemaError> {
        match &self.0 {
            Some(schema) => LanguageSchema::new(schema).map(Arc::new),
            None => Err(SchemaError(format!("HTTP 404 from https://api.graffiticode.org/L{lang}/schema.json"))),
        }
    }
}

/// Error text this implementation words differently; only the prefix is compared (as in
/// conformance.rs).
fn comparable(message: &str) -> &str {
    if message.starts_with("Error in ")
        && let Some(end) = message.find(" operation:")
    {
        return &message[..end + " operation:".len()];
    }
    for prefix in ["upstream data does not match L0166:", "use: failed to load L0166/schema.json:"] {
        if message.starts_with(prefix) {
            return prefix;
        }
    }
    message
}

/// Messages conformance.rs also leaves out: they exposed TypeScript's implementation.
fn has_no_counterpart(message: &str) -> bool {
    message.contains("SyntaxError") || message.starts_with("Type Error:")
}

/// The source between two UTF-16 offsets, as JavaScript's `slice` gives it.
fn utf16_slice(src: &str, from: i64, to: i64) -> Option<String> {
    let units: Vec<u16> = src.encode_utf16().collect();
    let (from, to) = (usize::try_from(from).ok()?, usize::try_from(to).ok()?);
    String::from_utf16(units.get(from..to)?).ok()
}

/// The one class of position mismatch, surfaced and pinned, not absorbed: a **runtime error**
/// (an operation refusing its arguments: `hd []`, `map (<x: x>) 42`, `format-number "0" (div
/// 1 0)`, a failed `use`, …) is positioned by Rust at the name of the function that raised it,
/// and not at all (`-1`) by TypeScript. It is the difference lang-parity's L0000
/// `error-presentation` rule already allows, and the Rust behaviour is what production
/// serves. Changing either side changes public positions: a separate decision.
///
/// A mismatch is accepted only when TypeScript reported the same error with no position and
/// Rust's span is exactly the function's name in the source. Their number is pinned, so a
/// new one, or one fewer, fails here.
fn at_the_function_name(src: &str, message: &str, from: i64, to: i64) -> bool {
    utf16_slice(src, from, to).is_some_and(|name| {
        !name.is_empty()
            && name.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
            && message.to_lowercase().contains(&name)
    })
}
const RUNTIME_ERRORS_POSITIONED_ONLY_BY_RUST: usize = 28;

#[tokio::test]
async fn positions_agree_with_the_typescript_implementation() {
    let cases: Vec<Case> = serde_json::from_str(include_str!("conformance/positions.json")).unwrap();
    let non_ascii = cases.iter().filter(|c| c.set == "positions" && !c.src.is_ascii()).count();
    assert!(
        cases.len() >= 60 && non_ascii >= 14,
        "the fixture looks truncated: {} cases, {non_ascii} non-ASCII",
        cases.len()
    );
    let mut mismatches = Vec::new();
    let mut positioned = 0;
    let mut runtime_positioned = 0;
    for case in &cases {
        let compiler = match &case.schema {
            Some(schema) => Compiler::new(L0000).with_schemas(OneSchema(schema.clone())),
            None => Compiler::new(L0000),
        };
        let result = compiler.compile(&case.ast, &case.data, &json!({}), Identity::default()).await.result;
        let Err(errors) = result else {
            mismatches.push(format!("{:?}: TypeScript failed, Rust compiled", case.src));
            continue;
        };
        let said: Vec<(&str, i64, i64)> = errors.iter().map(|e| (comparable(&e.message), e.from, e.to)).collect();
        // Every error TypeScript reported, at the same place.
        for expected in case.errors.iter().filter(|e| !has_no_counterpart(&e.message)) {
            let wanted = (comparable(&expected.message), expected.from, expected.to);
            let runtime = |(m, f, t): &&(&str, i64, i64)| {
                expected.from == -1 && *m == wanted.0 && *f >= 0 && at_the_function_name(&case.src, m, *f, *t)
            };
            if !said.contains(&wanted) && said.iter().any(|said| runtime(&said)) {
                runtime_positioned += 1;
                continue;
            }
            if !said.contains(&wanted) {
                let at: Vec<_> = said.iter().filter(|(m, ..)| *m == wanted.0).map(|(_, f, t)| (f, t)).collect();
                mismatches.push(format!(
                    "{:?}: {:?} expected at {}..{}, Rust at {at:?}",
                    case.src, expected.message, expected.from, expected.to
                ));
            }
            if expected.from >= 0 {
                positioned += 1;
                // The offsets are UTF-16 units: slicing the source that way gives JavaScript's text.
                assert_eq!(utf16_slice(&case.src, expected.from, expected.to), expected.text, "{:?}", case.src);
            }
        }
        // ...and no positioned error TypeScript didn't report.
        for (message, from, to) in said.iter().filter(|(_, from, _)| *from >= 0) {
            let known = case.errors.iter().any(|e| {
                comparable(&e.message) == *message
                    && ((e.from == *from && e.to == *to)
                        || (e.from == -1 && at_the_function_name(&case.src, message, *from, *to)))
            });
            // TypeScript worded it as one of its own (`Type Error: …`, no counterpart) with no
            // position: the same class.
            let reworded = !known
                && at_the_function_name(&case.src, message, *from, *to)
                && case.errors.iter().any(|e| e.from == -1 && has_no_counterpart(&e.message));
            if reworded {
                runtime_positioned += 1;
            }
            if !known && !reworded {
                mismatches
                    .push(format!("{:?}: Rust positions {message:?} at {from}..{to}; TypeScript doesn't", case.src));
            }
        }
    }
    assert!(mismatches.is_empty(), "{} position mismatches:\n{}", mismatches.len(), mismatches.join("\n"));
    assert!(positioned >= 30, "only {positioned} positioned errors were compared");
    assert_eq!(
        runtime_positioned, RUNTIME_ERRORS_POSITIONED_ONLY_BY_RUST,
        "runtime errors Rust positions at the function name and TypeScript doesn't"
    );
}

#[test]
fn the_unit_is_utf16_code_units() {
    // An astral character is two units, one character and four bytes: only units put `foo`
    // at 9 in `add "😀" foo..`.
    let src = "add \"😀\" foo..";
    assert_eq!(utf16_slice(src, 9, 12).as_deref(), Some("foo"));
    assert_ne!(src.char_indices().nth(9).map(|(at, _)| &src[at..at + 3]), Some("foo"));
    assert_ne!(src.get(9..12), Some("foo"));
}
