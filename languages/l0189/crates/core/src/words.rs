// SPDX-License-Identifier: MIT

//! The word handlers, all driven by [`crate::vocab`]:
//!
//! - a **property** (`name "Task API" {}`) checks its value and adds it to the rest of its chain;
//! - a **member** (`function …`, `calls …`) checks its description — every key one of its
//!   properties, every value one that property takes, its required properties present — and
//!   evaluates to `{function: description}`;
//! - a **container** (`module [ … ] …`, `software [ … ] …`) checks its settings and each list
//!   item, and evaluates to `{module: {settings, children}}`.
//!
//! A description is checked wherever it came from: a chain, a record literal or a binding.
//! Unknown keys never slip through. Every member and container remembers the node it was written
//! at (under [`AT`]), so the checks that need the whole program ([`crate::model`]) can report at
//! the word that broke them.

use graffiticode_l0000::{Diagnostic, Evaluator, Key, NodeId, Record, Value};

use crate::vocab::{self, ValueType};

/// Where a member or container was written: its node id, kept beside its description and
/// removed before output.
pub const AT: &str = "_at";
pub const SETTINGS: &str = "settings";
pub const CHILDREN: &str = "children";

pub fn key(word: &str) -> Key {
    Key::str(word)
}

/// A source diagnostic breaking rule `code`, positioned at `at`.
pub fn report(cx: &mut Evaluator<'_>, at: NodeId, code: &str, message: impl Into<String>) {
    let span = cx.ast().span(at);
    cx.report_diagnostic(Diagnostic::at(message, span).with_code(code));
}

/// A value as an error message writes it.
pub fn show(value: &Value) -> String {
    match value {
        Value::Undefined => "nothing".to_owned(),
        Value::Null => "null".to_owned(),
        Value::Bool(b) => b.to_string(),
        Value::Num(n) => format!("the number {}", n.display()),
        Value::Str(s) => format!("the string {s:?}"),
        Value::Tag(t) => format!("the tag {t}"),
        Value::List(_) => "a list".to_owned(),
        Value::Record(_) => "a record".to_owned(),
        Value::Lambda(_) => "a function".to_owned(),
    }
}

fn is_id(s: &str) -> bool {
    let mut chars = s.chars();
    matches!(chars.next(), Some(c) if c.is_ascii_alphanumeric())
        && s.len() <= 120
        && chars.all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.' | ':'))
}

fn is_path(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 400
        && !s.starts_with('/')
        && !s.contains('\\')
        && !s.contains("://")
        && s.split('/').all(|part| !part.is_empty() && part != "..")
}

/// `YYYY-MM-DDTHH:MM[:SS[.fff]](Z|±HH:MM)`.
fn is_time(s: &str) -> bool {
    let b = s.as_bytes();
    let digits = |r: std::ops::Range<usize>| r.clone().all(|i| b.get(i).is_some_and(u8::is_ascii_digit));
    if b.len() < 17 || !digits(0..4) || b[4] != b'-' || !digits(5..7) || b[7] != b'-' || !digits(8..10) {
        return false;
    }
    if b[10] != b'T' || !digits(11..13) || b[13] != b':' || !digits(14..16) {
        return false;
    }
    let mut i = 16;
    if b.get(i) == Some(&b':') {
        if !digits(i + 1..i + 3) {
            return false;
        }
        i += 3;
        if b.get(i) == Some(&b'.') {
            i += 1;
            let start = i;
            while b.get(i).is_some_and(u8::is_ascii_digit) {
                i += 1;
            }
            if i == start {
                return false;
            }
        }
    }
    match &b[i..] {
        [b'Z'] => true,
        [b'+' | b'-', h1, h2, b':', m1, m2] => [h1, h2, m1, m2].iter().all(|c| c.is_ascii_digit()),
        _ => false,
    }
}

fn tag_names(set: &str) -> String {
    vocab::tags(set).iter().map(|(t, _)| *t).collect::<Vec<_>>().join(", ")
}

/// Checks one property's value. `Err` is the message.
pub fn check_value(property: &vocab::Property, value: &Value) -> Result<(), String> {
    let word = property.word;
    let ok = match (property.value, value) {
        (ValueType::Id, Value::Str(s)) => is_id(s),
        (ValueType::Text, Value::Str(s)) => !s.trim().is_empty() && s.chars().count() <= 400,
        (ValueType::Path, Value::Str(s)) => is_path(s),
        (ValueType::Line, Value::Num(n)) => {
            let f = n.to_f64();
            f.fract() == 0.0 && (1.0..=10_000_000.0).contains(&f)
        }
        (ValueType::Time, Value::Str(s)) => is_time(s),
        (ValueType::Tag(set), Value::Tag(t)) => vocab::tags(set).iter().any(|(name, _)| name == t),
        (ValueType::IdList, Value::List(items)) => items.iter().all(|v| matches!(v, Value::Str(s) if is_id(s))),
        (ValueType::TagList(set), Value::List(items)) => {
            items.iter().all(|v| matches!(v, Value::Tag(t) if vocab::tags(set).iter().any(|(name, _)| name == t)))
        }
        (ValueType::Bool, Value::Bool(_)) => true,
        _ => false,
    };
    if ok {
        return Ok(());
    }
    let expected = match property.value {
        ValueType::Id => "an id: letters, digits, `-`, `_`, `.` or `:`, starting with a letter or digit".to_owned(),
        ValueType::Text => "non-empty text".to_owned(),
        ValueType::Path => {
            "a repository-relative path such as \"packages/api/src/task.ts\" (no leading `/`, no `..`)".to_owned()
        }
        ValueType::Line => "a whole number of at least 1".to_owned(),
        ValueType::Time => "an ISO-8601 time with a zone, such as \"2026-12-29T10:00:00Z\"".to_owned(),
        ValueType::Tag(set) => format!("one of the tags {}", tag_names(set)),
        ValueType::IdList => "a list of ids, such as [\"api\" \"store\"]".to_owned(),
        ValueType::TagList(set) => format!("a list of the tags {}", tag_names(set)),
        ValueType::Bool => "true or false".to_owned(),
    };
    Err(format!("{word}: expecting {expected}. Got {}.", show(value)))
}

/// How an object is named in an error: `function "save"`, or `function (item 2)` before it has
/// an id.
pub fn label(word: &str, rec: &Record, index: Option<usize>) -> String {
    match rec.get(&key("id")) {
        Some(Value::Str(id)) if !id.trim().is_empty() => format!("{word} {id:?}"),
        _ => match index {
            Some(i) => format!("{word} (item {})", i + 1),
            None => word.to_owned(),
        },
    }
}

/// Checks a description against the properties it may have and the ones it needs. Returns the
/// good entries and one `(code, message)` per problem.
fn check_description(
    owner: &str,
    allowed: &[&str],
    required: &[&str],
    example: &str,
    rec: &Record,
    at: &str,
) -> (Record, Vec<(&'static str, String)>) {
    let mut clean = Record::new();
    let mut problems = Vec::new();
    for (k, value) in rec.iter() {
        let name = k.name();
        if name == AT {
            continue;
        }
        match allowed.iter().find(|w| **w == name).and_then(|w| vocab::property(w)) {
            Some(property) => match check_value(property, value) {
                Ok(()) => clean.insert(key(property.word), value.clone()),
                Err(message) => problems.push(("invalid-value", format!("{at}: {message}"))),
            },
            None => {
                let what = if name.is_empty() { "an empty key".to_owned() } else { format!("`{name}`") };
                problems.push((
                    "unknown-property",
                    format!("{at}: {what} is not a property of {owner}. It takes: {}.", allowed.join(", ")),
                ));
            }
        }
    }
    if problems.is_empty() {
        for w in required.iter().filter(|w| rec.get(&key(w)).is_none()) {
            problems.push(("missing-property", format!("{at}: needs `{w}`, e.g. {example}.")));
        }
    }
    (clean, problems)
}

/// A property: its value, then the rest of the chain.
pub fn property(cx: &mut Evaluator<'_>, at: NodeId, word: &str, given: Value, rest: Value) -> Value {
    let property = vocab::property(word).expect("a property word");
    if let Err(message) = check_value(property, &given) {
        report(cx, at, "invalid-value", message);
    }
    let mut rec = match rest {
        Value::Record(rec) => rec,
        rest => {
            report(
                cx,
                at,
                "unterminated-description",
                format!(
                    "{word}: a description must end in `{{}}` after its last property. Got {} where the rest of the description was expected.",
                    show(&rest)
                ),
            );
            return Value::Record(Record::new());
        }
    };
    if rec.get(&key(word)).is_some() {
        report(cx, at, "repeated-property", format!("{word}: is given twice. Each property appears once."));
        return Value::Record(rec);
    }
    // Keep the chain in source order: this property first.
    let mut out = Record::new();
    out.insert(key(word), given);
    for (k, v) in rec.iter() {
        out.insert(k.clone(), v.clone());
    }
    rec = out;
    Value::Record(rec)
}

fn at_value(at: NodeId) -> Value {
    Value::from(f64::from(at.0))
}

/// The node a member or container was written at.
pub fn at_of(rec: &Record) -> Option<NodeId> {
    match rec.get(&key(AT)) {
        Some(Value::Num(n)) => Some(NodeId(n.to_f64() as u32)),
        _ => None,
    }
}

/// Checks a member's description: `{function: description}`, or nothing when it is broken.
fn checked_member(
    cx: &mut Evaluator<'_>,
    at: NodeId,
    word: &str,
    desc: &Value,
    index: Option<usize>,
) -> Option<Record> {
    let member = vocab::member(word).expect("a member word");
    let Value::Record(rec) = desc else {
        report(
            cx,
            at,
            "invalid-description",
            format!("{word}: expecting a description ending in `{{}}`, e.g. {}. Got {}.", member.example, show(desc)),
        );
        return None;
    };
    let name = label(word, rec, index);
    let (mut clean, problems) = check_description(word, member.properties, member.required, member.example, rec, &name);
    if !problems.is_empty() {
        for (code, message) in problems {
            report(cx, at, code, message);
        }
        return None;
    }
    clean.insert(key(AT), at_value(at_of(rec).unwrap_or(at)));
    Some(clean)
}

pub fn member(cx: &mut Evaluator<'_>, at: NodeId, word: &str, desc: Value) -> Value {
    match checked_member(cx, at, word, &desc, None) {
        Some(rec) => Value::Record([(key(word), Value::Record(rec))].into_iter().collect()),
        None => Value::Record(Record::new()),
    }
}

/// The word and description of a list item: `{function: {…}}` → `("function", {…})`.
fn item_word(item: &Value) -> Option<(String, &Value)> {
    match item {
        Value::Record(r) if r.len() == 1 => r.iter().next().map(|(k, v)| (k.name().into_owned(), v)),
        _ => None,
    }
}

pub fn container(
    cx: &mut Evaluator<'_>,
    at: NodeId,
    word: &str,
    items: Value,
    settings: Value,
    args_failed: bool,
) -> Value {
    let container = vocab::container(word).expect("a container word");
    if args_failed {
        return Value::Record(Record::new());
    }
    let settings = match &settings {
        Value::Record(rec) => {
            let name = label(word, rec, None);
            let (mut clean, problems) =
                check_description(word, container.settings, container.required, container.example, rec, &name);
            for (code, message) in problems {
                report(cx, at, code, message);
            }
            clean.insert(key(AT), at_value(at));
            clean
        }
        other => {
            report(
                cx,
                at,
                "invalid-description",
                format!(
                    "{word}: expecting its list, then a description ending in `{{}}`, e.g. {}. Got {} for the description.",
                    container.example,
                    show(other)
                ),
            );
            Record::new()
        }
    };
    let items = match items {
        Value::List(items) => items,
        other => {
            report(
                cx,
                at,
                "invalid-children",
                format!(
                    "{word}: expecting a list `[ … ]` of its contents first, e.g. {}. Got {}.",
                    container.example,
                    show(&other)
                ),
            );
            Vec::new()
        }
    };
    let mut children = Vec::with_capacity(items.len());
    for (i, item) in items.iter().enumerate() {
        match item_word(item) {
            Some((child, desc)) if container.children.contains(&child.as_str()) => {
                if vocab::container(&child).is_some() {
                    // A nested container was checked by its own handler.
                    children.push(item.clone());
                } else if let Some(rec) = checked_member(cx, at, &child, desc, Some(i)) {
                    children.push(Value::Record([(key(&child), Value::Record(rec))].into_iter().collect()));
                }
            }
            Some((child, _)) if vocab::member(&child).is_some() || vocab::container(&child).is_some() => {
                report(
                    cx,
                    at,
                    "misplaced-item",
                    format!(
                        "{word}: item {} is a {child}, which a {word} cannot hold. A {word} holds: {}.",
                        i + 1,
                        container.children.join(", ")
                    ),
                );
            }
            _ => report(
                cx,
                at,
                "misplaced-item",
                format!("{word}: item {} is {}, not one of: {}.", i + 1, show(item), container.children.join(", ")),
            ),
        }
    }
    let mut body = Record::new();
    body.insert(key(SETTINGS), Value::Record(settings));
    body.insert(key(CHILDREN), Value::List(children));
    Value::Record([(key(word), Value::Record(body))].into_iter().collect())
}
