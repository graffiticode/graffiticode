// SPDX-License-Identifier: MIT

//! The compatibility report's CLI (`compat::report`): reads the reader's records, one JSON object
//! per line (`{ "task", "program", "output"?, "errors"? }`), from standard input, and writes the
//! report to standard output. Identifiers are redacted unless `--raw` is given. Pure: it opens no
//! file, store or network connection.

use std::io::BufRead;

use graffiticode_l0182::compat::{Record, report};
use serde_json::Value as Json;

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let raw = std::env::args().skip(1).any(|a| a == "--raw");
    let mut records = Vec::new();
    for (n, line) in std::io::stdin().lock().lines().enumerate() {
        let line = line?;
        if line.trim().is_empty() {
            continue;
        }
        let value: Json = serde_json::from_str(&line)?;
        records.push(Record::from_json(&value).ok_or_else(|| format!("line {}: not a record", n + 1))?);
    }
    println!("{}", serde_json::to_string_pretty(&report(records, raw))?);
    Ok(())
}
