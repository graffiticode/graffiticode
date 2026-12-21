// SPDX-License-Identifier: MIT

//! JSON text to a [`Value`], within a limit on what is allocated. Text can take a hundredth of
//! the memory its value does (`[0,0,…]`), so the limit is kept as it is read, not after.

use std::cell::Cell;
use std::fmt;

use serde::de::{DeserializeSeed, Error, MapAccess, SeqAccess, Visitor};

use crate::value::{CELL, ENTRY, Key, Record, Value};

pub(crate) enum ReadError {
    /// The value needs more than `room`.
    TooLarge,
    Syntax(serde_json::Error),
}

/// What `Value::from_json(&serde_json::from_str(text)?)` gives, if it takes at most `room` bytes.
///
/// Nothing is allocated before it is counted ([`decoding_room`]).
pub(crate) fn read_json(text: &str, room: usize) -> Result<Value, ReadError> {
    let Some(room) = room.checked_sub(decoding_room(text.as_bytes())) else { return Err(ReadError::TooLarge) };
    let (left, over) = (Cell::new(room), Cell::new(false));
    let mut reader = serde_json::Deserializer::from_str(text);
    Reader { left: &left, over: &over }
        .deserialize(&mut reader)
        .and_then(|value| reader.end().map(|()| value))
        .map_err(|err| if over.get() { ReadError::TooLarge } else { ReadError::Syntax(err) })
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

#[derive(Clone, Copy)]
struct Reader<'a> {
    left: &'a Cell<usize>,
    over: &'a Cell<bool>,
}

impl Reader<'_> {
    /// Takes `bytes` of the room, of which there must be `spare` besides.
    fn take<E: Error>(self, bytes: usize, spare: usize) -> Result<(), E> {
        if self.left.get() < bytes.saturating_add(spare) {
            self.over.set(true);
            return Err(E::custom("too large"));
        }
        self.left.set(self.left.get() - bytes);
        Ok(())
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
            match (read_json(text, usize::MAX), parsed) {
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
                let Ok(value) = read_json(&text, usize::MAX) else { unreachable!() };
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
            let (read, peak) = crate::testing::peak(|| read_json(&text, room));
            let read = match read {
                Ok(value) => format!("read, {} bytes", value.weigh(usize::MAX).unwrap()),
                Err(ReadError::TooLarge) => "too large".to_owned(),
                Err(ReadError::Syntax(err)) => panic!("{err}"),
            };
            // Beside what is counted, the reader's state: a few small allocations.
            assert!(peak <= room + 1024, "{} bytes of text in {room}: {read}, peaked at {peak}", text.len());
        }
    }

    #[test]
    fn stops_at_its_limit() {
        for text in [
            format!("[{}0]", "0,".repeat(10_000)),
            format!("[{}[]]", "[0],".repeat(1_000)),
            format!("{:?}", "x".repeat(100_000)),
        ] {
            assert!(matches!(read_json(&text, 50_000), Err(ReadError::TooLarge)));
            let value = read_json(&text, 10_000_000).ok().unwrap();
            // Whatever it takes is within the room it needed.
            let weight = value.weigh(9).unwrap();
            assert!(matches!(read_json(&text, weight - CELL - 1), Err(ReadError::TooLarge)));
        }
    }
}
