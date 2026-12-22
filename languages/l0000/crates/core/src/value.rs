// SPDX-License-Identifier: MIT

//! Runtime values.
//!
//! A record's keys keep the kind they were written with (`{x: 1}`, `{"x": 1}` and `{0: 1}` are
//! three different keys), which is why a record is not simply a JSON object. JSON objects
//! arriving from upstream become records with tag keys; the kind is dropped again on output.

use std::fmt;

use indexmap::IndexMap;
use serde_json::Value as Json;

use crate::error::Excerpt;
use crate::number::Number;

#[derive(Clone, Debug, PartialEq)]
pub enum Value {
    /// The result of a lookup that found nothing. It is omitted from records on output and is
    /// `null` inside a list.
    Undefined,
    Null,
    Bool(bool),
    Num(Number),
    Str(String),
    /// A symbolic constant, `tag red`.
    Tag(String),
    List(Vec<Value>),
    Record(Record),
    /// A function that has not been applied to all of its arguments. It names the parameters
    /// still unbound; functions are applied where they are written, so it carries no body.
    Lambda(Lambda),
}

/// What a value takes where it is kept: its place in a list.
pub(crate) const CELL: usize = size_of::<Value>();
/// A record's place for one field: the key, the value, the hash, and the slots of the index.
pub(crate) const ENTRY: usize = size_of::<Key>() + CELL + 4 * size_of::<usize>();

#[derive(Clone, Debug, PartialEq)]
pub struct Lambda {
    pub params: Vec<String>,
}

/// A record key and the kind it was written with.
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub enum Key {
    Tag(String),
    Str(String),
    Num(NumKey),
}

/// A number usable as a map key: compared by value, with `-0` and `0` the same key.
#[derive(Clone, Debug)]
pub struct NumKey(Number);

impl NumKey {
    pub fn new(n: Number) -> Self {
        // `-0` and `0` are equal, and are one key.
        Self(if n == Number::Float(0.0) { Number::Float(0.0) } else { n })
    }

    pub fn get(&self) -> &Number {
        &self.0
    }
}

impl PartialEq for NumKey {
    fn eq(&self, other: &Self) -> bool {
        match (&self.0, &other.0) {
            // By bits, so that a NaN key is equal to itself.
            (Number::Float(a), Number::Float(b)) => a.to_bits() == b.to_bits(),
            (a, b) => a == b,
        }
    }
}

impl Eq for NumKey {}

impl std::hash::Hash for NumKey {
    fn hash<H: std::hash::Hasher>(&self, state: &mut H) {
        match &self.0 {
            Number::Float(n) => n.to_bits().hash(state),
            Number::Exact(d) => d.hash(state),
        }
    }
}

impl Key {
    pub fn tag(name: impl Into<String>) -> Self {
        Key::Tag(name.into())
    }

    pub fn str(name: impl Into<String>) -> Self {
        Key::Str(name.into())
    }

    pub fn num(n: impl Into<Number>) -> Self {
        Key::Num(NumKey::new(n.into()))
    }

    /// The key a runtime value denotes: a tag, string or number is a key of its own kind, and
    /// anything else is a tag key named by its display text.
    pub fn of(value: &Value) -> Self {
        match value {
            Value::Tag(name) => Key::tag(name),
            Value::Str(s) => Key::str(s),
            Value::Num(n) => Key::num(n.clone()),
            other => Key::tag(other.display()),
        }
    }

    /// The key as it appears in JSON output, where the kind is not kept.
    pub fn name(&self) -> std::borrow::Cow<'_, str> {
        match self {
            Key::Tag(name) | Key::Str(name) => name.into(),
            Key::Num(n) => n.get().display().into(),
        }
    }
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct Record {
    entries: IndexMap<Key, Value>,
}

impl Record {
    pub fn new() -> Self {
        Self::default()
    }

    pub(crate) fn with_capacity(len: usize) -> Self {
        Self { entries: IndexMap::with_capacity(len) }
    }

    pub(crate) fn capacity(&self) -> usize {
        self.entries.capacity()
    }

    /// Room for `more` fields, and no more than that.
    pub(crate) fn reserve_exact(&mut self, more: usize) {
        self.entries.reserve_exact(more);
    }

    pub(crate) fn shrink_to_fit(&mut self) {
        self.entries.shrink_to_fit();
    }

    /// Looks a key up by its exact kind first. A tag key then falls back to the string key of
    /// the same name, and a string key to the tag; a number key never falls back.
    pub fn get(&self, key: &Key) -> Option<&Value> {
        self.entries.get(key).or_else(|| match key {
            Key::Tag(name) => self.entries.get(&Key::str(name.as_str())),
            Key::Str(name) => self.entries.get(&Key::tag(name.as_str())),
            Key::Num(_) => None,
        })
    }

    /// Sets a key, keeping its position if it is already present.
    pub fn insert(&mut self, key: Key, value: Value) {
        self.entries.insert(key, value);
    }

    /// Removes a key of exactly this kind, keeping the order of the rest.
    pub fn remove(&mut self, key: &Key) -> Option<Value> {
        self.entries.shift_remove(key)
    }

    pub fn len(&self) -> usize {
        self.entries.len()
    }

    pub fn is_empty(&self) -> bool {
        self.entries.is_empty()
    }

    pub fn iter(&self) -> impl Iterator<Item = (&Key, &Value)> {
        self.entries.iter()
    }
}

impl FromIterator<(Key, Value)> for Record {
    fn from_iter<I: IntoIterator<Item = (Key, Value)>>(iter: I) -> Self {
        Self { entries: iter.into_iter().collect() }
    }
}

impl Extend<(Key, Value)> for Record {
    fn extend<I: IntoIterator<Item = (Key, Value)>>(&mut self, iter: I) {
        self.entries.extend(iter);
    }
}

impl IntoIterator for Record {
    type Item = (Key, Value);
    type IntoIter = indexmap::map::IntoIter<Key, Value>;

    fn into_iter(self) -> Self::IntoIter {
        self.entries.into_iter()
    }
}

impl Value {
    /// Whether the value counts as true in `if`, `filter`, `and`, `or` and `not`: everything
    /// except `false`, `0`, `NaN`, `""`, `null` and a missing value.
    pub fn is_truthy(&self) -> bool {
        match self {
            Value::Undefined | Value::Null => false,
            Value::Bool(b) => *b,
            Value::Num(Number::Float(n)) => *n != 0.0 && !n.is_nan(),
            Value::Num(Number::Exact(_)) => true,
            Value::Str(s) => !s.is_empty(),
            Value::Tag(_) | Value::List(_) | Value::Record(_) | Value::Lambda(_) => true,
        }
    }

    /// About how many bytes the value takes, or `None` if it nests deeper than `depth`. What
    /// counts is what is allocated, not what is in use: a list cut short keeps the room it had.
    /// What it takes in memory, as an evaluation counts it.
    pub fn weight(&self) -> Option<usize> {
        self.weigh(usize::MAX)
    }

    pub(crate) fn weigh(&self, depth: usize) -> Option<usize> {
        Some(CELL + self.heap(depth)?)
    }

    /// What a value has allocated beyond its own [`CELL`].
    fn heap(&self, depth: usize) -> Option<usize> {
        Some(match self {
            Value::Undefined | Value::Null | Value::Bool(_) => 0,
            Value::Num(n) => n.weigh(),
            Value::Str(s) | Value::Tag(s) => s.capacity(),
            Value::Lambda(Lambda { params }) => {
                params.capacity() * size_of::<String>() + params.iter().map(String::capacity).sum::<usize>()
            }
            Value::List(items) => {
                let depth = depth.checked_sub(1)?;
                items.capacity() * CELL + items.iter().map(|item| item.heap(depth)).sum::<Option<usize>>()?
            }
            Value::Record(record) => {
                let depth = depth.checked_sub(1)?;
                let entry = |(key, value): (&Key, &Value)| {
                    let key = match key {
                        Key::Tag(name) | Key::Str(name) => name.capacity(),
                        Key::Num(n) => n.get().weigh(),
                    };
                    Some(key + value.heap(depth)?)
                };
                record.capacity() * ENTRY + record.iter().map(entry).sum::<Option<usize>>()?
            }
        })
    }

    /// The kind of value, phrased for an error message ("expected a list, got a number").
    pub fn kind(&self) -> &'static str {
        match self {
            Value::Undefined => "undefined",
            Value::Null => "null",
            Value::Bool(_) => "a boolean",
            Value::Num(_) => "a number",
            Value::Str(_) => "a string",
            Value::Tag(_) => "a tag",
            Value::List(_) => "a list",
            Value::Record(_) => "a record",
            Value::Lambda(_) => "a function",
        }
    }

    /// The display text of a value (`str`). At the top level a string is itself and a tag is
    /// its name, so text reads naturally in templates. Inside a list or record every value
    /// renders as Graffiticode source — strings quoted, tags as `tag red` — so the aggregate
    /// reads as code.
    pub fn display(&self) -> String {
        self.display_sized(false, 0)
    }

    /// The value as Graffiticode source: a string quoted, a tag as `tag red`.
    pub fn display_source(&self) -> String {
        self.display_sized(true, 0)
    }

    /// Either display text, in a string allocated for `len` bytes ([`Value::display_len`]).
    pub(crate) fn display_sized(&self, source: bool, len: usize) -> String {
        let mut out = String::with_capacity(len);
        self.write_display(&mut out, source).expect("a string takes any text");
        out
    }

    /// The length of either display text, found without writing it.
    pub(crate) fn display_len(&self, source: bool) -> usize {
        struct Length(usize);
        impl fmt::Write for Length {
            fn write_str(&mut self, text: &str) -> fmt::Result {
                self.0 += text.len();
                Ok(())
            }
        }
        let mut length = Length(0);
        self.write_display(&mut length, source).expect("a length takes any text");
        length.0
    }

    /// As much of `display_source` as a message keeps.
    pub(crate) fn display_excerpt(&self) -> String {
        let mut out = Excerpt(String::new());
        // Fails only once there is more than a message keeps.
        let _ = self.write_display(&mut out, true);
        out.0
    }

    fn write_display(&self, out: &mut impl fmt::Write, nested: bool) -> fmt::Result {
        match self {
            Value::Undefined | Value::Null => out.write_str("null"),
            Value::Bool(b) => out.write_str(if *b { "true" } else { "false" }),
            Value::Num(n) => out.write_str(&n.display()),
            Value::Str(s) if nested => quote(out, s),
            Value::Str(s) => out.write_str(s),
            Value::Tag(name) => {
                if nested {
                    out.write_str("tag ")?;
                }
                out.write_str(name)
            }
            Value::List(items) => {
                out.write_char('[')?;
                for (i, item) in items.iter().enumerate() {
                    if i > 0 {
                        out.write_char(' ')?;
                    }
                    item.write_display(out, true)?;
                }
                out.write_char(']')
            }
            Value::Record(record) => {
                out.write_char('{')?;
                for (i, (key, value)) in record.iter().enumerate() {
                    if i > 0 {
                        out.write_char(' ')?;
                    }
                    match key {
                        Key::Tag(name) if is_identifier(name) => out.write_str(name)?,
                        Key::Tag(name) | Key::Str(name) => quote(out, name)?,
                        Key::Num(n) => out.write_str(&n.get().display())?,
                    }
                    out.write_str(": ")?;
                    value.write_display(out, true)?;
                }
                out.write_char('}')
            }
            Value::Lambda(lambda) => {
                out.write_char('<')?;
                for (i, param) in lambda.params.iter().enumerate() {
                    if i > 0 {
                        out.write_char(' ')?;
                    }
                    out.write_str(param)?;
                }
                out.write_char('>')
            }
        }
    }

    /// The JSON form of a value, or `None` for a missing value. Records lose their key kinds;
    /// when two keys share a name, the later one wins.
    pub fn to_json(&self) -> Option<Json> {
        Some(match self {
            Value::Undefined => return None,
            Value::Null => Json::Null,
            Value::Bool(b) => Json::Bool(*b),
            Value::Num(n) => number_to_json(n.to_f64()),
            Value::Str(s) => Json::String(s.clone()),
            Value::Tag(name) => serde_json::json!({ "tag": name }),
            Value::List(items) => Json::Array(items.iter().map(|item| item.to_json().unwrap_or(Json::Null)).collect()),
            Value::Record(record) => {
                let mut object = serde_json::Map::new();
                for (key, value) in record.iter() {
                    if let Some(value) = value.to_json() {
                        object.insert(key.name().into_owned(), value);
                    }
                }
                Json::Object(object)
            }
            Value::Lambda(lambda) => serde_json::json!({ "lambda": { "params": lambda.params } }),
        })
    }

    /// What [`Self::to_json`] of it takes, as [`json_weight`](crate::json_weight) counts it, found
    /// without making it: at least what it takes, and exactly that unless two keys share a name.
    /// `None` for a missing value.
    pub fn json_size(&self) -> Option<usize> {
        use crate::read::{JSON_CELL, JSON_ENTRY, JSON_OBJECT};
        // An object of one field.
        let field = |name: &str, value: usize| JSON_CELL + JSON_OBJECT + JSON_ENTRY + name.len() + value;
        Some(match self {
            Value::Undefined => return None,
            Value::Null | Value::Bool(_) | Value::Num(_) => JSON_CELL,
            Value::Str(s) => JSON_CELL.saturating_add(s.len()),
            Value::Tag(name) => field("tag", JSON_CELL + name.len()),
            Value::List(items) => {
                items.iter().map(|item| item.json_size().unwrap_or(JSON_CELL)).fold(JSON_CELL, usize::saturating_add)
            }
            Value::Record(record) => {
                let fields = record
                    .iter()
                    .filter_map(|(key, value)| Some(JSON_ENTRY + key.name().len() + value.json_size()?))
                    .fold(0, usize::saturating_add);
                JSON_CELL.saturating_add(if fields == 0 { 0 } else { JSON_OBJECT.saturating_add(fields) })
            }
            Value::Lambda(lambda) => {
                let params = lambda.params.iter().map(|p| JSON_CELL + p.len()).fold(JSON_CELL, usize::saturating_add);
                field("lambda", field("params", params))
            }
        })
    }

    /// Reads a JSON value. An object becomes a record with tag keys, except `{"tag": "red"}`,
    /// which is how a tag is written on the wire and reads back as one.
    pub fn from_json(json: &Json) -> Self {
        match json {
            Json::Null => Value::Null,
            Json::Bool(b) => Value::Bool(*b),
            Json::Number(n) => Value::from(n.as_f64().unwrap_or(f64::NAN)),
            Json::String(s) => Value::Str(s.clone()),
            Json::Array(items) => Value::List(items.iter().map(Value::from_json).collect()),
            Json::Object(object) => match (object.len(), object.get("tag")) {
                (1, Some(Json::String(name))) => Value::Tag(name.clone()),
                _ => Value::Record(
                    object.iter().map(|(key, value)| (Key::tag(key.as_str()), Value::from_json(value))).collect(),
                ),
            },
        }
    }
}

impl From<f64> for Value {
    fn from(n: f64) -> Self {
        Value::Num(Number::Float(n))
    }
}

impl From<Number> for Value {
    fn from(n: Number) -> Self {
        Value::Num(n)
    }
}

impl From<bool> for Value {
    fn from(b: bool) -> Self {
        Value::Bool(b)
    }
}

impl From<&str> for Value {
    fn from(s: &str) -> Self {
        Value::Str(s.to_owned())
    }
}

impl From<String> for Value {
    fn from(s: String) -> Self {
        Value::Str(s)
    }
}

impl From<Vec<Value>> for Value {
    fn from(items: Vec<Value>) -> Self {
        Value::List(items)
    }
}

impl From<Record> for Value {
    fn from(record: Record) -> Self {
        Value::Record(record)
    }
}

fn is_identifier(name: &str) -> bool {
    let mut chars = name.chars();
    chars.next().is_some_and(|c| c.is_ascii_alphabetic() || c == '_')
        && chars.all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
}

fn quote(out: &mut impl fmt::Write, s: &str) -> fmt::Result {
    /// The JSON writer gives bytes, a whole piece of the text or an escape at a time.
    struct Bytes<'a, W>(&'a mut W);
    impl<W: fmt::Write> std::io::Write for Bytes<'_, W> {
        fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
            let text = std::str::from_utf8(bytes).map_err(std::io::Error::other)?;
            self.0.write_str(text).map_err(std::io::Error::other)?;
            Ok(bytes.len())
        }

        fn flush(&mut self) -> std::io::Result<()> {
            Ok(())
        }
    }
    serde_json::to_writer(Bytes(out), s).map_err(|_| fmt::Error)
}

/// Formats a number the way every other Graffiticode component does (the ECMAScript
/// `Number::toString`): shortest digits that round-trip, positional between `1e-6` and `1e21`,
/// exponential outside.
pub fn format_number(n: f64) -> String {
    if n.is_nan() {
        return "NaN".to_owned();
    }
    if n.is_infinite() {
        return if n > 0.0 { "Infinity" } else { "-Infinity" }.to_owned();
    }
    if n == 0.0 {
        return "0".to_owned();
    }
    if (1e-6..1e21).contains(&n.abs()) {
        return n.to_string();
    }
    let exponential = format!("{n:e}");
    match exponential.split_once('e') {
        Some((mantissa, exponent)) if !exponent.starts_with('-') => format!("{mantissa}e+{exponent}"),
        _ => exponential,
    }
}

/// A number as a JSON value: an integer when it is one that an `f64` holds exactly, so it is
/// written without a fraction; otherwise the `f64`. A non-finite number has no JSON form and
/// becomes `null`. How it is written as text is [`json_text`]'s business.
fn number_to_json(n: f64) -> Json {
    const MAX_SAFE_INTEGER: f64 = 9_007_199_254_740_991.0;
    if n.fract() == 0.0 && n.abs() <= MAX_SAFE_INTEGER {
        Json::from(n as i64)
    } else {
        serde_json::Number::from_f64(n).map_or(Json::Null, Json::Number)
    }
}

/// Writes floating-point numbers as `JSON.stringify` does, through [`format_number`]:
/// `12345678901234567000` and `100000000000000000000`, not `1.2345678901234567e19` and `1e20`;
/// `1e+21` and `1e-7` beyond the positional range. Integers and everything else are written as
/// `serde_json` writes them.
struct JsNumbers;

impl serde_json::ser::Formatter for JsNumbers {
    fn write_f64<W: ?Sized + std::io::Write>(&mut self, writer: &mut W, value: f64) -> std::io::Result<()> {
        writer.write_all(format_number(value).as_bytes())
    }

    fn write_f32<W: ?Sized + std::io::Write>(&mut self, writer: &mut W, value: f32) -> std::io::Result<()> {
        self.write_f64(writer, f64::from(value))
    }
}

/// JSON as text, written the way every other Graffiticode component writes it: like
/// `serde_json::to_string`, except that every number is written as `JSON.stringify` writes it.
/// The language servers answer with this, and the conformance tests compare it.
///
/// The kernel does not turn on `serde_json`'s `arbitrary_precision` to get the same result: the
/// feature reaches every crate in a language's build, and it breaks `chromiumoxide`'s reading
/// of Chrome's replies (`languages/l0013`'s capture hangs).
/// How long [`json_text`] of `json` is, found without writing it.
pub fn json_text_len(json: &Json) -> usize {
    struct Count(usize);
    impl std::io::Write for Count {
        fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
            self.0 += bytes.len();
            Ok(bytes.len())
        }
        fn flush(&mut self) -> std::io::Result<()> {
            Ok(())
        }
    }
    let mut count = Count(0);
    let mut serializer = serde_json::Serializer::with_formatter(&mut count, JsNumbers);
    serde::Serialize::serialize(json, &mut serializer).expect("JSON serializes");
    count.0
}

/// [`json_text`], into a buffer of exactly `len` bytes, its [`json_text_len`]: nothing is
/// allocated but the text.
pub fn json_text_sized(json: &Json, len: usize) -> String {
    let mut out = Vec::with_capacity(len);
    let mut serializer = serde_json::Serializer::with_formatter(&mut out, JsNumbers);
    serde::Serialize::serialize(json, &mut serializer).expect("JSON serializes to memory");
    String::from_utf8(out).expect("JSON text is UTF-8")
}

pub fn json_text(json: &Json) -> String {
    let mut out = Vec::new();
    let mut serializer = serde_json::Serializer::with_formatter(&mut out, JsNumbers);
    serde::Serialize::serialize(json, &mut serializer).expect("JSON serializes to memory");
    String::from_utf8(out).expect("JSON text is UTF-8")
}

#[cfg(test)]
mod tests {
    use super::*;

    /// What a value's JSON takes is known before it is made.
    #[test]
    fn a_values_json_size_is_its_jsons_weight() {
        use crate::json_weight;
        let mut record = Record::new();
        record.insert(Key::tag("a"), Value::List(vec![Value::Undefined, Value::from(1.5), Value::Null]));
        record.insert(Key::tag("gone"), Value::Undefined);
        record.insert(Key::Str("text".into()), Value::Str("é".repeat(100)));
        record.insert(Key::num(Number::Float(2.0)), Value::Tag("red".into()));
        let nested = Value::List(
            (0..50)
                .map(|i| {
                    let mut record = record.clone();
                    record.insert(Key::tag("i"), Value::from(f64::from(i)));
                    Value::Record(record)
                })
                .collect(),
        );
        let values = [
            Value::Null,
            Value::Bool(true),
            Value::Str(String::new()),
            Value::List(Vec::new()),
            Value::Record(Record::new()),
            Value::Record(record.clone()),
            nested,
            Value::Lambda(Lambda { params: vec!["x".into(), "yy".into()] }),
        ];
        for value in values {
            assert_eq!(value.json_size(), value.to_json().map(|json| json_weight(&json)), "{value:?}");
        }
        assert_eq!(Value::Undefined.json_size(), None);
    }

    /// Room a value keeps but doesn't use counts: it is allocated all the same.
    #[test]
    fn a_value_weighs_what_it_has_allocated() {
        let mut items = vec![Value::Null; 1_024];
        items.truncate(1);
        assert_eq!(Value::List(items).weigh(1), Some(CELL + 1_024 * CELL));

        let mut text = String::with_capacity(5_000);
        text.push('x');
        assert_eq!(Value::Str(text).weigh(0), Some(CELL + 5_000));

        let mut record = Record::with_capacity(500);
        record.insert(Key::tag("a"), Value::Null);
        assert_eq!(Value::Record(record).weigh(1), Some(CELL + 500 * ENTRY + 1));

        let params = Vec::with_capacity(100);
        assert_eq!(Value::Lambda(Lambda { params }).weigh(0), Some(CELL + 100 * size_of::<String>()));
    }

    #[test]
    fn a_display_text_is_as_long_as_it_says() {
        let record: Record = [
            (Key::tag("a"), Value::from("q\"\u{1}é\n")),
            (Key::str("b c"), Value::List(vec![Value::Tag("t".into()), Value::Undefined, Value::from(1.5)])),
            (Key::num(2.0), Value::Lambda(Lambda { params: vec!["x".into(), "y".into()] })),
        ]
        .into_iter()
        .collect();
        let value = Value::Record(record);
        assert_eq!(value.display(), r#"{a: "q\"\u0001é\n" "b c": [tag t null 1.5] 2: <x y>}"#);
        for value in [value, Value::from("q\"é"), Value::Tag("t".into())] {
            assert_eq!(value.display_len(false), value.display().len());
            assert_eq!(value.display_len(true), value.display_source().len());
        }
    }

    #[test]
    fn numbers_are_written_as_json_stringify_writes_them() {
        let text = |n: f64| json_text(&number_to_json(n));
        for (n, js) in [
            (3.0, "3"),
            (-0.0, "0"),
            (0.1 + 0.2, "0.30000000000000004"),
            (9_007_199_254_740_992.0, "9007199254740992"),
            (12_345_678_901_234_567_890.0, "12345678901234567000"),
            (1e20, "100000000000000000000"),
            (1e21, "1e+21"),
            (1.2345678901234568e21, "1.2345678901234568e+21"),
            (1e-7, "1e-7"),
            (-2.5e-7, "-2.5e-7"),
            (123.456, "123.456"),
        ] {
            assert_eq!(text(n), js, "{n:e}");
        }
        assert_eq!(number_to_json(f64::NAN), Json::Null);
        assert_eq!(number_to_json(f64::INFINITY), Json::Null);
        // Inside a document, and a float written as an integer.
        let doc = serde_json::json!({ "a": [1e20, 2.0, "x"], "b": { "c": 0.5 } });
        assert_eq!(json_text(&doc), r#"{"a":[100000000000000000000,2,"x"],"b":{"c":0.5}}"#);
    }

    #[test]
    fn numbers_format_like_ecmascript() {
        for (n, text) in [
            (3.0, "3"),
            (-0.5, "-0.5"),
            (0.1 + 0.2, "0.30000000000000004"),
            (1e21, "1e+21"),
            (1.5e-7, "1.5e-7"),
            (1e-7, "1e-7"),
            (0.000001, "0.000001"),
            (123456789012345680000.0, "123456789012345680000"),
            (-0.0, "0"),
            (f64::NAN, "NaN"),
            (f64::NEG_INFINITY, "-Infinity"),
        ] {
            assert_eq!(format_number(n), text);
        }
    }

    #[test]
    fn record_lookup_falls_back_across_tag_and_string_only() {
        let record: Record =
            [(Key::tag("x"), Value::from(2.0)), (Key::str("y"), Value::from(3.0)), (Key::num(0.0), Value::from(4.0))]
                .into_iter()
                .collect();
        assert_eq!(record.get(&Key::str("x")), Some(&Value::from(2.0)));
        assert_eq!(record.get(&Key::tag("y")), Some(&Value::from(3.0)));
        assert_eq!(record.get(&Key::num(0.0)), Some(&Value::from(4.0)));
        assert_eq!(record.get(&Key::str("0")), None);
    }

    #[test]
    fn json_round_trip_keeps_tags_and_drops_missing_values() {
        let json = serde_json::json!({ "kind": { "tag": "circle" }, "r": 3, "pts": [1.5, null] });
        let value = Value::from_json(&json);
        assert_eq!(value.to_json(), Some(json));

        let record: Record = [(Key::tag("a"), Value::Undefined), (Key::tag("b"), Value::List(vec![Value::Undefined]))]
            .into_iter()
            .collect();
        assert_eq!(Value::Record(record).to_json(), Some(serde_json::json!({ "b": [null] })));
        assert_eq!(Value::from(f64::INFINITY).to_json(), Some(Json::Null));
    }
}
