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
//! cases pin it until the parser is fixed (a separate parser PR and release, after which
//! `positions.json` is regenerated).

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
/// `error-presentation` rule allows. Owner decision (2026-11-29, #501): Rust's positions are
/// kept, and TypeScript's `-1` is legacy.
///
/// Each one is pinned exactly: the program, the error as Rust words it (`comparable`), and
/// Rust's span. TypeScript must have reported that error (or, for `Type Error: …`, one of its
/// own wording) with no position. Any other span for it, shortened, shifted or new, fails, and
/// so does an entry that is no longer observed.
const PINNED: &[(&str, &str, i64, i64)] = &[
    (
        "map (<x: mul 2 x>) (get \"items\" (data {}))..",
        "map: expected a list, got undefined (a missing key or unbound upstream?)",
        0,
        3,
    ),
    (
        "filter (<x: gt x 1>) (get \"items\" (data {}))..",
        "filter: expected a list, got undefined (a missing key or unbound upstream?)",
        0,
        6,
    ),
    (
        "reduce (<a b: add a b>) 0 (get \"items\" (data {}))..",
        "reduce: expected a list, got undefined (a missing key or unbound upstream?)",
        0,
        6,
    ),
    ("map (<x: x>) 42..", "map: expected a list, got a number", 0, 3),
    ("format-number \"0\" \"12\"..", "format-number: expected a number, got \"12\"", 0, 13),
    ("format-number 0 1..", "format-number: the pattern must be a string, got 0", 0, 13),
    ("range 0 1 0..", "Error in RANGE operation:", 0, 5),
    ("hd []..", "Error in HD operation:", 0, 2),
    ("tl []..", "Error in TL operation:", 0, 2),
    ("last []..", "Error in LAST operation:", 0, 4),
    ("hd 5..", "Error in HD operation:", 0, 2),
    ("tl 5..", "Error in TL operation:", 0, 2),
    ("cons 1 2..", "Error in CONS operation:", 0, 4),
    ("isempty 5..", "Error in ISEMPTY operation:", 0, 7),
    ("get \"x\" 5..", "get: expected a record or list, got a number", 0, 3),
    ("set \"x\" 1 5..", "set: expected a record, got a number", 0, 3),
    ("lt \"a\" 1..", "Error in LT operation:", 0, 2),
    ("hd (tl [])..", "Error in TL operation:", 4, 6),
    ("hd (tl [])..", "Error in HD operation:", 0, 2),
    ("[(hd []) (hd [])]..", "Error in HD operation:", 2, 4),
    ("[(hd []) (hd [])]..", "Error in HD operation:", 10, 12),
    ("format-number \"0\" (div 1 0)..", "format-number: cannot format Infinity", 0, 13),
    ("format-number \"0.00\" \"x\"..", "format-number: expected a number, got \"x\"", 0, 13),
    ("data use \"0166\"..", "upstream data does not match L0166:", 0, 4),
    ("data use \"0166\"..", "use: failed to load L0166/schema.json:", 5, 8),
    ("use \"abc\"..", "use: argument must be a language id, got \"abc\"", 0, 3),
    ("concat \"😀\" (hd [])..", "Error in HD operation:", 13, 15),
    ("add \"中\"\n(hd [])..", "Error in HD operation:", 9, 11),
];

/// Whether a Rust position is pinned, and so allowed where TypeScript gave none.
fn pinned(src: &str, message: &str, from: i64, to: i64) -> bool {
    PINNED.contains(&(src, message, from, to))
}

/// Compares Rust's errors with TypeScript's for every case: the mismatches, and the pinned
/// entries observed.
async fn compare(cases: &[Case]) -> (Vec<String>, Vec<(String, String, i64, i64)>, usize) {
    let mut mismatches = Vec::new();
    let mut observed = Vec::new();
    let mut positioned = 0;
    for case in cases {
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
        let unpositioned_by_typescript = |message: &str| {
            case.errors
                .iter()
                .any(|e| e.from == -1 && (comparable(&e.message) == message || has_no_counterpart(&e.message)))
        };
        // Every error TypeScript reported, at the same place, or at a pinned Rust position.
        for expected in case.errors.iter().filter(|e| !has_no_counterpart(&e.message)) {
            let wanted = (comparable(&expected.message), expected.from, expected.to);
            let at_pinned =
                expected.from == -1 && said.iter().any(|&(m, f, t)| m == wanted.0 && pinned(&case.src, m, f, t));
            if !said.contains(&wanted) && !at_pinned {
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
        // ...and no positioned error TypeScript didn't report, unless it is pinned.
        for &(message, from, to) in said.iter().filter(|(_, from, _)| *from >= 0) {
            let same = case.errors.iter().any(|e| comparable(&e.message) == message && e.from == from && e.to == to);
            if same {
                continue;
            }
            if pinned(&case.src, message, from, to) && unpositioned_by_typescript(message) {
                observed.push((case.src.clone(), message.to_owned(), from, to));
            } else {
                mismatches.push(format!(
                    "({:?}, {message:?}, {from}, {to}): Rust positions it; TypeScript doesn't",
                    case.src
                ));
            }
        }
    }
    (mismatches, observed, positioned)
}

fn cases() -> Vec<Case> {
    serde_json::from_str(include_str!("conformance/positions.json")).unwrap()
}

#[tokio::test]
async fn positions_agree_with_the_typescript_implementation() {
    let cases = cases();
    let non_ascii = cases.iter().filter(|c| c.set == "positions" && !c.src.is_ascii()).count();
    assert!(
        cases.len() >= 60 && non_ascii >= 14,
        "the fixture looks truncated: {} cases, {non_ascii} non-ASCII",
        cases.len()
    );
    let (mismatches, observed, positioned) = compare(&cases).await;
    assert!(mismatches.is_empty(), "{} position mismatches:\n{}", mismatches.len(), mismatches.join("\n"));
    assert!(positioned >= 30, "only {positioned} positioned errors were compared");
    // Every pinned entry is still observed, once.
    let mut seen: Vec<(&str, &str, i64, i64)> =
        observed.iter().map(|(s, m, f, t)| (s.as_str(), m.as_str(), *f, *t)).collect();
    seen.sort();
    let mut expected = PINNED.to_vec();
    expected.sort();
    assert_eq!(seen, expected, "the pinned runtime positions changed");
    assert_eq!(PINNED.len(), 28);
    // Each pinned span is exactly a function's name in the source, in UTF-16 units.
    for (src, message, from, to) in PINNED {
        let name = utf16_slice(src, *from, *to).unwrap_or_default();
        assert!(
            !name.is_empty() && name.bytes().all(|b| b.is_ascii_lowercase() || b == b'-'),
            "{src:?} {message:?}: {from}..{to} is {name:?}"
        );
    }
}

/// The pin is exact: the same error at a shortened or shifted span is a mismatch.
#[tokio::test]
async fn a_shortened_or_shifted_runtime_span_is_rejected() {
    assert!(pinned("hd []..", "Error in HD operation:", 0, 2));
    for (from, to) in [(0, 1), (1, 2), (1, 3), (0, 3)] {
        assert!(!pinned("hd []..", "Error in HD operation:", from, to), "{from}..{to}");
        let mut case = cases().into_iter().find(|c| c.src == "hd []..").unwrap();
        case.ast["4"]["coord"] = json!({ "from": from, "to": to });
        let (mismatches, ..) = compare(&[case]).await;
        assert!(!mismatches.is_empty(), "a span of {from}..{to} for hd was accepted");
    }
    // ...and so is a span on another program than the one pinned.
    assert!(!pinned("tl []..", "Error in HD operation:", 0, 2));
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
