// SPDX-License-Identifier: MIT

//! The compatibility report's CLI (`compat::report`). Reads the reader's records from standard
//! input, one JSON object per line (`{ "task", "program", "output"?, "errors"? }`), which must end
//! with the reader's end marker, `{ "end": true, "records": <n> }`: input that ends without it, or
//! whose count disagrees, is an incomplete read, and nothing is written. A reader that failed
//! part way therefore never looks like a finished one.
//!
//! - `--out <file>` and `--raw-out <file>` write the redacted and the raw report, both from the
//!   same records, each to a new file with mode 0600 (an existing file is refused, never
//!   overwritten). Without them, the redacted report (or, with `--raw`, the raw one) goes to
//!   standard output.
//! - Errors are fixed messages with a line number: never a record's content.
//!
//! Exit status: 0 written; 2 the input is incomplete or malformed; 3 an output couldn't be written.
//! Pure: apart from the files it is told to create, it opens no file, store or network connection.

use std::fs::OpenOptions;
use std::io::{BufRead, Write};
use std::os::unix::fs::OpenOptionsExt;
use std::path::{Path, PathBuf};
use std::process::ExitCode;

use graffiticode_l0182::compat::{Record, report};
use serde_json::Value as Json;

struct Args {
    raw: bool,
    out: Option<PathBuf>,
    raw_out: Option<PathBuf>,
}

fn args() -> Result<Args, String> {
    let mut a = Args { raw: false, out: None, raw_out: None };
    let mut it = std::env::args().skip(1);
    while let Some(arg) = it.next() {
        match arg.as_str() {
            "--raw" => a.raw = true,
            "--out" => a.out = Some(it.next().ok_or("--out needs a file")?.into()),
            "--raw-out" => a.raw_out = Some(it.next().ok_or("--raw-out needs a file")?.into()),
            other => return Err(format!("unknown argument {other:?}")),
        }
    }
    Ok(a)
}

/// The records, once the end marker has shown the input is whole.
fn read_records() -> Result<Vec<Record>, String> {
    let mut records = Vec::new();
    let mut ended = false;
    for (n, line) in std::io::stdin().lock().lines().enumerate() {
        let line = line.map_err(|_| format!("line {}: unreadable", n + 1))?;
        if line.trim().is_empty() {
            continue;
        }
        if ended {
            return Err(format!("line {}: input after the end marker", n + 1));
        }
        let value: Json = serde_json::from_str(&line).map_err(|_| format!("line {}: not valid JSON", n + 1))?;
        if value.get("end") == Some(&Json::Bool(true)) {
            if value.get("records").and_then(Json::as_u64) != Some(records.len() as u64) {
                return Err(format!("line {}: the end marker's count isn't the number of records read", n + 1));
            }
            ended = true;
            continue;
        }
        records.push(Record::from_json(&value).ok_or_else(|| format!("line {}: not a record", n + 1))?);
    }
    if !ended {
        return Err("the input ended without the reader's end marker: the read is incomplete".to_owned());
    }
    Ok(records)
}

/// A new file, mode 0600; an existing one is refused.
fn create(path: &Path, text: &str) -> Result<(), String> {
    let mut file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(path)
        .map_err(|e| format!("{}: can't create ({})", path.display(), e.kind()))?;
    file.write_all(text.as_bytes())
        .and_then(|()| file.sync_all())
        .map_err(|e| format!("{}: can't write ({})", path.display(), e.kind()))
}

fn main() -> ExitCode {
    let a = match args() {
        Ok(a) => a,
        Err(e) => {
            eprintln!("l0182-compat: {e}");
            return ExitCode::from(2);
        }
    };
    let records = match read_records() {
        Ok(records) => records,
        Err(e) => {
            eprintln!("l0182-compat: {e}; nothing was written");
            return ExitCode::from(2);
        }
    };
    let pretty =
        |raw: bool| serde_json::to_string_pretty(&report(records.clone(), raw)).expect("a report serializes") + "\n";
    if a.out.is_none() && a.raw_out.is_none() {
        print!("{}", pretty(a.raw));
        return ExitCode::SUCCESS;
    }
    let mut written: Vec<&PathBuf> = Vec::new();
    for (path, raw) in [(&a.out, false), (&a.raw_out, true)] {
        let Some(path) = path else { continue };
        if let Err(e) = create(path, &pretty(raw)) {
            eprintln!("l0182-compat: {e}");
            // Nothing half-written survives: what this run created is removed.
            for done in written {
                let _ = std::fs::remove_file(done);
            }
            return ExitCode::from(3);
        }
        written.push(path);
    }
    ExitCode::SUCCESS
}
