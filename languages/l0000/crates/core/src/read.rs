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
pub(crate) fn read_json(text: &str, room: usize) -> Result<Value, ReadError> {
    let (left, over) = (Cell::new(room), Cell::new(false));
    let mut reader = serde_json::Deserializer::from_str(text);
    Reader { left: &left, over: &over }
        .deserialize(&mut reader)
        .and_then(|value| reader.end().map(|()| value))
        .map_err(|err| if over.get() { ReadError::TooLarge } else { ReadError::Syntax(err) })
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
        while let Some(key) = map.next_key::<String>()? {
            self.take(key.capacity(), 0)?;
            let value = map.next_value_seed(self)?;
            record.reserve_exact(self.grow(record.len(), record.capacity(), ENTRY)?);
            record.insert(Key::Tag(key), value);
        }
        // `{"tag": "red"}` is how a tag is written.
        if record.len() == 1
            && let Some(Value::Str(name)) = record.get(&Key::tag("tag"))
        {
            return Ok(Value::Tag(name.clone()));
        }
        Ok(Value::Record(record))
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
