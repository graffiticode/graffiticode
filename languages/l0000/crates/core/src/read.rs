// SPDX-License-Identifier: MIT

//! JSON text to a [`Value`], or to the `serde_json::Value` a request is, within a limit on what
//! is allocated. Text can take a hundredth of the memory its value does (`[0,0,…]`), so the limit
//! is kept as it is read, not after.

use std::fmt;

use serde::de::{DeserializeSeed, Error, MapAccess, SeqAccess, Visitor};

use serde_json::Value as Json;

use crate::memory::{Allowance, Short};
use crate::value::{CELL, ENTRY, Key, Record, Value};

pub(crate) enum ReadError {
    /// The value needs more than its allowance.
    Short(Short),
    Syntax(serde_json::Error),
}

/// What `Value::from_json(&serde_json::from_str(text)?)` gives, if it fits in `room`.
///
/// Nothing is allocated before it is counted ([`decoding_room`]).
pub(crate) fn read_json(text: &str, room: &Allowance) -> Result<Value, ReadError> {
    let reader = Reader(room);
    let short = |err| room.short().map_or(ReadError::Syntax(err), ReadError::Short);
    reader.take(decoding_room(text.as_bytes()), 0).map_err(short)?;
    let mut document = serde_json::Deserializer::from_str(text);
    reader.deserialize(&mut document).and_then(|value| document.end().map(|()| value)).map_err(short)
}

/// What the JSON reader allocates for itself. A string with escapes in it is decoded into one
/// buffer before it is seen; the buffer is kept for the next such string, and grows by doubling,
/// its old allocation there while it moves to the new one. So it takes up to three times the
/// longest such string (a decoded string is never longer than its text), and a string without
/// escapes takes nothing: it is read where it is.
fn decoding_room(text: &[u8]) -> usize {
    let mut longest = 0;
    let mut at = 0;
    while at < text.len() {
        if text[at] != b'"' {
            at += 1;
            continue;
        }
        let start = at + 1;
        let mut end = start;
        let mut escaped = false;
        while end < text.len() && text[end] != b'"' {
            escaped |= text[end] == b'\\';
            end += if text[end] == b'\\' { 2 } else { 1 };
        }
        let end = end.min(text.len());
        if escaped {
            longest = longest.max(end - start);
        }
        at = end + 1;
    }
    if longest == 0 { 0 } else { 3 * longest.max(8) }
}

/// Why a request's JSON wasn't read.
#[derive(Debug)]
pub enum RequestError {
    /// Its value needs more than its allowance.
    TooLarge,
    /// Its instance's pool hasn't the memory now.
    Busy,
    /// It isn't JSON, as `serde_json::from_slice` says.
    Syntax(serde_json::Error),
}

/// What `serde_json::from_slice::<serde_json::Value>(text)` gives, exactly, if what it allocates
/// fits in `room`. Nothing is allocated before it is counted. What it leaves in `room` is there
/// for what is made of the value.
pub fn read_request(text: &[u8], room: &Allowance) -> Result<Json, RequestError> {
    let json = read_document(text, Reader(room)).map_err(|err| match room.short() {
        Some(Short::TooLarge) => RequestError::TooLarge,
        Some(Short::Busy) => RequestError::Busy,
        None => RequestError::Syntax(err),
    })?;
    // The decoding buffer is gone: only what the value takes is still used.
    room.give(decoding_room(text));
    Ok(json)
}

/// One JSON document, in what is left of `reader`'s room.
fn read_document(text: &[u8], reader: Reader<'_>) -> Result<Json, serde_json::Error> {
    reader.take(decoding_room(text), 0)?;
    let mut document = serde_json::Deserializer::from_slice(text);
    let json = JsonReader(reader).deserialize(&mut document)?;
    document.end()?;
    Ok(json)
}

/// What `json` takes in memory, counted as [`read_request`] counts it: no more than a copy of it,
/// the [`Value`] it reads as (`Value::from_json`), or the [`Ast`](crate::Ast) it is the pool of,
/// each takes.
pub fn json_weight(json: &Json) -> usize {
    JSON_CELL.saturating_add(match json {
        Json::String(s) => s.len(),
        Json::Array(items) => items.iter().map(json_weight).fold(0, usize::saturating_add),
        Json::Object(fields) if fields.is_empty() => 0,
        Json::Object(fields) => fields
            .iter()
            .map(|(key, value)| JSON_ENTRY.saturating_add(key.len()).saturating_add(json_weight(value)))
            .fold(JSON_OBJECT, usize::saturating_add),
        _ => 0,
    })
}

/// What a `serde_json::Value` takes where it is kept.
pub(crate) const JSON_CELL: usize = size_of::<Json>();
/// One field of an object while it is read, and once it is in the object (with its hash and the
/// slots of the index).
const JSON_PAIR: usize = size_of::<(String, Json)>();
pub(crate) const JSON_ENTRY: usize = JSON_PAIR + 4 * size_of::<usize>();
/// What any object with fields takes beside them: its index's smallest table.
pub(crate) const JSON_OBJECT: usize = 128;

/// What `serde_json::Value`'s own `Deserialize` gives, counted. That includes its one special
/// case: an object whose first key is serde_json's raw-value token is the JSON its string holds.
#[derive(Clone, Copy)]
struct JsonReader<'a>(Reader<'a>);

impl<'de> DeserializeSeed<'de> for JsonReader<'_> {
    type Value = Json;

    fn deserialize<D: serde::Deserializer<'de>>(self, deserializer: D) -> Result<Json, D::Error> {
        deserializer.deserialize_any(self)
    }
}

impl<'de> Visitor<'de> for JsonReader<'_> {
    type Value = Json;

    fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("any valid JSON value")
    }

    fn visit_unit<E: Error>(self) -> Result<Json, E> {
        Ok(Json::Null)
    }

    fn visit_bool<E: Error>(self, b: bool) -> Result<Json, E> {
        Ok(Json::Bool(b))
    }

    fn visit_i64<E: Error>(self, n: i64) -> Result<Json, E> {
        Ok(Json::Number(n.into()))
    }

    fn visit_u64<E: Error>(self, n: u64) -> Result<Json, E> {
        Ok(Json::Number(n.into()))
    }

    fn visit_f64<E: Error>(self, n: f64) -> Result<Json, E> {
        Ok(serde_json::Number::from_f64(n).map_or(Json::Null, Json::Number))
    }

    fn visit_str<E: Error>(self, s: &str) -> Result<Json, E> {
        self.0.take(s.len(), 0)?;
        Ok(Json::String(s.to_owned()))
    }

    fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Json, A::Error> {
        let mut items = Vec::new();
        while let Some(item) = seq.next_element_seed(self)? {
            items.reserve_exact(self.0.grow(items.len(), items.capacity(), JSON_CELL)?);
            items.push(item);
        }
        Ok(Json::Array(items))
    }

    fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Json, A::Error> {
        let mut fields: Vec<(String, Json)> = Vec::new();
        let mut first = true;
        while let Some(key) = map.next_key_seed(JsonKey(self.0))? {
            if first && key == JsonKey::RAW {
                let raw = map.next_value_seed(RawText(self.0))?;
                return read_document(raw.as_bytes(), self.0).map_err(A::Error::custom);
            }
            let key = key.into_owned();
            first = false;
            let value = map.next_value_seed(self)?;
            fields.reserve_exact(self.0.grow(fields.len(), fields.capacity(), JSON_PAIR)?);
            fields.push((key, value));
        }
        // The object, made while the fields it is made from are still there.
        let object = if fields.is_empty() { 0 } else { JSON_OBJECT };
        self.0.take(object + fields.len() * JSON_ENTRY, fields.capacity() * JSON_PAIR)?;
        Ok(Json::Object(fields.into_iter().collect()))
    }
}

/// An object's key, counted before it is copied. It is handed on as it was read, so the
/// raw-value token can be told apart.
struct JsonKey<'a>(Reader<'a>);

impl JsonKey<'_> {
    const RAW: &'static str = "$serde_json::private::RawValue";
}

impl<'de> DeserializeSeed<'de> for JsonKey<'_> {
    type Value = std::borrow::Cow<'de, str>;

    fn deserialize<D: serde::Deserializer<'de>>(self, deserializer: D) -> Result<Self::Value, D::Error> {
        deserializer.deserialize_str(self)
    }
}

impl<'de> Visitor<'de> for JsonKey<'_> {
    type Value = std::borrow::Cow<'de, str>;

    fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("a string key")
    }

    fn visit_borrowed_str<E: Error>(self, key: &'de str) -> Result<Self::Value, E> {
        // Copied by the caller, once it is known not to be the token.
        if key != JsonKey::RAW {
            self.0.take(key.len(), 0)?;
        }
        Ok(std::borrow::Cow::Borrowed(key))
    }

    fn visit_str<E: Error>(self, key: &str) -> Result<Self::Value, E> {
        self.0.take(key.len(), 0)?;
        Ok(std::borrow::Cow::Owned(key.to_owned()))
    }
}

/// The string a raw value is written as, counted before it is copied.
struct RawText<'a>(Reader<'a>);

impl<'de> DeserializeSeed<'de> for RawText<'_> {
    type Value = String;

    fn deserialize<D: serde::Deserializer<'de>>(self, deserializer: D) -> Result<String, D::Error> {
        deserializer.deserialize_str(self)
    }
}

impl<'de> Visitor<'de> for RawText<'_> {
    type Value = String;

    fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("raw value")
    }

    fn visit_str<E: Error>(self, text: &str) -> Result<String, E> {
        self.0.take(text.len(), 0)?;
        Ok(text.to_owned())
    }
}

#[derive(Clone, Copy)]
struct Reader<'a>(&'a Allowance);

impl Reader<'_> {
    /// Takes `bytes` of the room, of which there must be `spare` besides.
    fn take<E: Error>(self, bytes: usize, spare: usize) -> Result<(), E> {
        self.0.take(bytes, spare).map_err(|_| E::custom("too large"))
    }

    /// Makes room for one more where `len` of `capacity` places of `size` bytes are used, and
    /// says how many places to add. The old places are there until they are moved.
    fn grow<E: Error>(self, len: usize, capacity: usize, size: usize) -> Result<usize, E> {
        if len < capacity {
            return Ok(0);
        }
        let more = capacity.max(4);
        self.take(more * size, capacity * size)?;
        Ok(more)
    }
}

impl<'de> DeserializeSeed<'de> for Reader<'_> {
    type Value = Value;

    fn deserialize<D: serde::Deserializer<'de>>(self, deserializer: D) -> Result<Value, D::Error> {
        deserializer.deserialize_any(self)
    }
}

impl<'de> Visitor<'de> for Reader<'_> {
    type Value = Value;

    fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("any valid JSON value")
    }

    fn visit_unit<E: Error>(self) -> Result<Value, E> {
        Ok(Value::Null)
    }

    fn visit_bool<E: Error>(self, b: bool) -> Result<Value, E> {
        Ok(Value::Bool(b))
    }

    fn visit_i64<E: Error>(self, n: i64) -> Result<Value, E> {
        Ok(Value::from(n as f64))
    }

    fn visit_u64<E: Error>(self, n: u64) -> Result<Value, E> {
        Ok(Value::from(n as f64))
    }

    fn visit_f64<E: Error>(self, n: f64) -> Result<Value, E> {
        Ok(Value::from(n))
    }

    fn visit_str<E: Error>(self, s: &str) -> Result<Value, E> {
        self.take(s.len(), 0)?;
        Ok(Value::Str(s.to_owned()))
    }

    fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Value, A::Error> {
        let mut items = Vec::new();
        while let Some(item) = seq.next_element_seed(self)? {
            items.reserve_exact(self.grow(items.len(), items.capacity(), CELL)?);
            items.push(item);
        }
        Ok(Value::List(items))
    }

    fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Value, A::Error> {
        let mut record = Record::new();
        while let Some(key) = map.next_key_seed(KeyReader(self))? {
            let value = map.next_value_seed(self)?;
            record.reserve_exact(self.grow(record.len(), record.capacity(), ENTRY)?);
            record.insert(key, value);
        }
        // `{"tag": "red"}` is how a tag is written. The name is moved, not copied.
        if record.len() == 1 && matches!(record.get(&Key::tag("tag")), Some(Value::Str(_))) {
            let Some(Value::Str(name)) = record.remove(&Key::tag("tag")) else { unreachable!() };
            return Ok(Value::Tag(name));
        }
        Ok(Value::Record(record))
    }
}

/// An object's key, counted before it is copied.
struct KeyReader<'a>(Reader<'a>);

impl<'de> DeserializeSeed<'de> for KeyReader<'_> {
    type Value = Key;

    fn deserialize<D: serde::Deserializer<'de>>(self, deserializer: D) -> Result<Key, D::Error> {
        deserializer.deserialize_str(self)
    }
}

impl<'de> Visitor<'de> for KeyReader<'_> {
    type Value = Key;

    fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("a string key")
    }

    fn visit_str<E: Error>(self, key: &str) -> Result<Key, E> {
        self.0.take(key.len(), 0)?;
        Ok(Key::Tag(key.to_owned()))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::memory::Memory;

    /// An allowance of `limit` bytes, with no pool.
    fn allowing(limit: usize) -> Allowance {
        Allowance::new(&Memory::default(), limit)
    }

    #[test]
    fn reads_what_parsing_then_converting_reads() {
        for text in [
            "null",
            "true",
            "-7",
            "1e3",
            "1.5",
            "18446744073709551615",
            "\"a\\u00e9\\n\"",
            "[]",
            "[1,[2,[]],\"x\"]",
            "{}",
            r#"{"a":1,"b":{"c":[null]},"a":2}"#,
            r#"{"tag":"red"}"#,
            r#"{"tag":"red","x":1}"#,
            r#"{"tag":1}"#,
            r#"{"tag":1,"tag":"red"}"#,
            " [ 1 , 2 ] ",
            // And what isn't JSON, down to the message.
            "",
            "[1,",
            "[1] 2",
            "{\"a\"}",
            "nul",
            "1e999",
            "\"\\ud800\"",
            &"[".repeat(200),
        ] {
            let parsed = serde_json::from_str(text).map(|json| Value::from_json(&json));
            match (read_json(text, &allowing(usize::MAX)), parsed) {
                (Ok(read), Ok(parsed)) => assert_eq!(read, parsed, "{text}"),
                (Err(ReadError::Syntax(read)), Err(parsed)) => {
                    assert_eq!(read.to_string(), parsed.to_string(), "{text}")
                }
                _ => panic!("{text}"),
            }
        }
    }

    /// One long string with an escape, and as much room as its text and its value: the decoding
    /// buffer, grown by doubling, takes more than the text while it moves.
    fn just_enough() -> Vec<(String, usize)> {
        [16_380, 20_000, 33_000]
            .into_iter()
            .map(|len| {
                let text = format!("\"{}\\n\"", "a".repeat(len));
                let Ok(value) = read_json(&text, &allowing(usize::MAX)) else { unreachable!() };
                let room = text.len() + value.weigh(0).unwrap() + 64;
                (text, room)
            })
            .collect()
    }

    /// What the reader allocates, measured by the allocator: never more than its room, whether
    /// it reads the value or refuses it.
    #[test]
    fn allocates_no_more_than_its_room() {
        let long = "x".repeat(64 * 1024);
        let escaped = "\\n".repeat(32 * 1024);
        for (text, room) in [
            (format!("{{\"field\":\"{long}\"}}"), 72 * 1024),
            (format!("{{\"field\":\"{long}\"}}"), 200 * 1024),
            (format!("{{\"tag\":\"{long}\"}}"), 72 * 1024),
            (format!("{{\"tag\":\"{long}\"}}"), 200 * 1024),
            (format!("{{\"{long}\":1}}"), 8 * 1024),
            (format!("{{\"{long}\":1}}"), 200 * 1024),
            (format!("{{\"{escaped}\":1}}"), 8 * 1024),
            (format!("{{\"{escaped}\":1}}"), 400 * 1024),
            (format!("[\"{escaped}\",\"{long}\"]"), 200 * 1024),
            // Escapes of every length, and the longest last: the buffer grows each time.
            (
                format!(
                    "[{}]",
                    (0..12).map(|i| format!("\"{}\\n\"", "y".repeat(1 << i))).collect::<Vec<_>>().join(",")
                ),
                16_901,
            ),
            (format!("[\"a\\n\",\"{escaped}\",\"b\\u00e9\"]"), 300 * 1024),
            (format!("[{}0]", "0,".repeat(10_000)), 64 * 1024),
            (format!("[{}0]", "0,".repeat(10_000)), 4 * 1024 * 1024),
            (format!("{{{}\"z\":0}}", (0..2_000).map(|i| format!("\"k{i}\":[],")).collect::<String>()), 64 * 1024),
        ]
        .into_iter()
        .chain(just_enough())
        {
            let (read, peak) = crate::testing::peak(|| read_json(&text, &allowing(room)));
            let read = match read {
                Ok(value) => format!("read, {} bytes", value.weigh(usize::MAX).unwrap()),
                Err(ReadError::Short(Short::TooLarge)) => "too large".to_owned(),
                Err(ReadError::Short(Short::Busy)) => unreachable!("no pool"),
                Err(ReadError::Syntax(err)) => panic!("{err}"),
            };
            // Beside what is counted, the reader's state: a few small allocations.
            assert!(peak <= room + 1024, "{} bytes of text in {room}: {read}, peaked at {peak}", text.len());
        }
    }

    /// Requests as `serde_json` reads them, compared by their text so the order of fields counts.
    #[test]
    fn reads_a_request_as_serde_json_does() {
        let raw = JsonKey::RAW;
        let texts = [
            "null",
            "true",
            "0",
            "-0",
            "-1",
            "18446744073709551615",
            "18446744073709551616",
            "-9223372036854775808",
            "-9223372036854775809",
            "1.0",
            "1e300",
            "1e-400",
            "0.1",
            "123456789012345678901234567890.5",
            "2.2250738585072014e-308",
            "\"a\\u00e9\\ud83d\\ude00\\n\"",
            "[]",
            "{}",
            "[1,[2,[]],\"x\"]",
            r#"{"b":1,"a":{"c":[null]},"b":2}"#,
            r#"{"tag":"red"}"#,
            r#"{"tag":"red","x":1}"#,
            r#"{"root":3,"1":{"tag":"NUM","elts":["7"]}}"#,
            " [ 1 , 2 ] ",
            "\u{feff}{}",
            &format!(r#"{{"{raw}":"[1,{{\"a\":2}}]"}}"#),
            &format!(r#"{{"x":1,"{raw}":"[1]"}}"#),
            &format!(r#"{{"{raw}":"[1]","x":1}}"#),
            &format!(r#"{{"{raw}":7}}"#),
            &format!(r#"{{"{raw}":"[1"}}"#),
            &format!(r#"[{{"{raw}":"{{\"{raw}\":\"2\"}}"}}]"#),
            "",
            "[1,",
            "[1] 2",
            "{\"a\"}",
            "nul",
            "1e999",
            "\"\\ud800\"",
            &"[".repeat(200),
            "{1:2}",
        ];
        let mut cases: Vec<Vec<u8>> = texts.iter().map(|text| text.as_bytes().to_vec()).collect();
        cases.push(b"\"\xff\"".to_vec());
        for text in cases {
            let shown = String::from_utf8_lossy(&text).into_owned();
            match (read_request(&text, &allowing(usize::MAX)), serde_json::from_slice::<Json>(&text)) {
                (Ok(read), Ok(parsed)) => assert_eq!(read.to_string(), parsed.to_string(), "{shown}"),
                (Err(RequestError::Syntax(read)), Err(parsed)) => {
                    assert_eq!(read.to_string(), parsed.to_string(), "{shown}")
                }
                (read, parsed) => panic!("{shown}: {read:?} {parsed:?}"),
            }
        }
    }

    #[test]
    fn a_request_allocates_no_more_than_its_room() {
        let raw = JsonKey::RAW;
        let long = "x".repeat(64 * 1024);
        let escaped = "\\n".repeat(32 * 1024);
        let fields = (0..2_000).map(|i| format!("\"k{i}\":[],")).collect::<String>();
        let texts = [
            format!(r#"{{"code":{{"1":{{"tag":"STR","elts":["{long}"]}}}},"data":{{}}}}"#),
            format!(r#"{{"{long}":1}}"#),
            format!(r#"{{"{escaped}":1}}"#),
            format!(r#"["{escaped}","{long}"]"#),
            format!("[{}0]", "0,".repeat(10_000)),
            format!("{{{fields}\"z\":0}}"),
            format!("[{}{{}}]", r#"{"a":{"b":1}},"#.repeat(5_000)),
            format!(r#"{{"{raw}":"[{}0]"}}"#, "0,".repeat(10_000)),
            format!(r#"{{"{raw}":"{{\"{raw}\":\"[\\\"{long}\\\"]\"}}"}}"#),
        ];
        for text in texts {
            let read = |room| crate::testing::peak(|| read_request(text.as_bytes(), &allowing(room)));
            let check = |room| {
                let (outcome, peak) = read(room);
                let outcome = match outcome {
                    Ok(_) => true,
                    Err(RequestError::TooLarge) => false,
                    Err(RequestError::Busy) => unreachable!("no pool"),
                    Err(RequestError::Syntax(err)) => panic!("{err}"),
                };
                assert!(
                    peak <= room + 1024,
                    "{} bytes of text in {room}: read {outcome}, peaked at {peak}",
                    text.len()
                );
                outcome
            };
            // The least room it is read in, found by halving: what is counted is what is taken,
            // wherever it is refused, and an undercount shows as a read that takes more.
            let (mut low, mut high) = (0, 1 << 26);
            assert!(check(high), "{}", &text[..40]);
            while high - low > 64 {
                let mid = low + (high - low) / 2;
                if check(mid) { high = mid } else { low = mid }
            }
            // Counted in full, but not by much more than it takes.
            let needs = read(usize::MAX).1;
            assert!(high <= 4 * needs + 4096, "{}: read in {high}, takes {needs}", &text[..40]);
        }
    }

    /// The kernel's conversions of a request's parts take no more than [`json_weight`] says, and
    /// writing one as text no more than three times its length (a string grows by doubling),
    /// with, for canonical text, each object's sorted keys on the way down.
    #[test]
    fn a_requests_conversions_take_no_more_than_its_weight() {
        use crate::value::{json_text, json_text_len};
        use serde_json::json;
        let pool = |nodes: usize| {
            let mut pool = serde_json::Map::new();
            for i in 1..nodes {
                let node = match i % 5 {
                    0 => json!({ "tag": "STR", "elts": ["text"], "coord": { "from": 1, "to": 2 } }),
                    1 => {
                        let lexeme = ["12.5", "1e999999999", "-9.9e-999999999"][i % 3];
                        json!({ "tag": "NUM", "elts": [lexeme] })
                    }
                    2 => json!({ "tag": "IDENT", "elts": ["x"] }),
                    3 => json!({ "tag": "LIST", "elts": [i - 1, i.saturating_sub(2).max(1)] }),
                    _ => json!({ "tag": "ADD", "elts": [i - 1, i - 1] }),
                };
                pool.insert(i.to_string(), node);
            }
            pool.insert(nodes.to_string(), json!({ "tag": "NUM", "elts": ["9".repeat(10_000)] }));
            pool.insert("root".to_owned(), json!(nodes));
            Json::Object(pool)
        };
        let samples = [
            read_request(format!("[{}0]", "0,".repeat(100_000)).as_bytes(), &allowing(usize::MAX)).unwrap(),
            json!(["x".repeat(100_000), "\u{1}".repeat(10_000), 1e300, -0.0, 18_446_744_073_709_551_615_u64]),
            json!({ "tag": "red" }),
            Json::Object((0..10_000).map(|i| (format!("k{i}"), json!({ "tag": i.to_string() }))).collect()),
            json!({ "data": [[[{ "a": [] }]]], "errors": [] }),
            pool(20_000),
            pool(1),
        ];
        for json in samples {
            let (weight, text) = (json_weight(&json), json_text_len(&json));
            let shown = json_text(&json).chars().take(30).collect::<String>();
            assert_eq!(text, json_text(&json).len());
            let conversions: [(&str, usize, &dyn Fn()); 5] = [
                ("a copy", weight, &|| drop(json.clone())),
                ("a value", weight, &|| drop(Value::from_json(&json))),
                // Beside one number's parse, which it frees.
                ("an AST", weight + crate::ast::PARSE_ROOM, &|| drop(crate::Ast::from_json(&json))),
                ("text", 3 * text, &|| drop(json_text(&json))),
                ("canonical text", 3 * text + weight, &|| drop(crate::canonical::canonical_json(&json))),
            ];
            for (what, bound, convert) in conversions {
                let ((), peak) = crate::testing::peak(convert);
                assert!(peak <= bound, "{shown}: {what} took {peak}, more than {bound}");
            }
        }
    }

    #[test]
    fn stops_at_its_limit() {
        for text in [
            format!("[{}0]", "0,".repeat(10_000)),
            format!("[{}[]]", "[0],".repeat(1_000)),
            format!("{:?}", "x".repeat(100_000)),
        ] {
            assert!(matches!(read_json(&text, &allowing(50_000)), Err(ReadError::Short(Short::TooLarge))));
            let value = read_json(&text, &allowing(10_000_000)).ok().unwrap();
            // Whatever it takes is within the room it needed.
            let weight = value.weigh(9).unwrap();
            assert!(matches!(read_json(&text, &allowing(weight - CELL - 1)), Err(ReadError::Short(Short::TooLarge))));
        }
    }
}
