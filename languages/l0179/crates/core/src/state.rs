// SPDX-License-Identifier: MIT

//! Instance state (docs/form-state-and-instances.md §3.3–§3.5): what a user did to one copy of a
//! spreadsheet, kept apart from the program.
//!
//! A state is
//!
//! ```text
//! { "v": 1, "sheets": { "<id>": { "cells": { "A1": { "text": "10" } } } }, "derived": … }
//! ```
//!
//! `sheets` holds the cells whose text differs from the program's own (its *baseline*): an empty
//! `text` is a clear, kept only where the baseline cell had text. `derived` is the form's
//! display-only cache of computed values, `{ "sheets": { "<id>": { "A1": { "formattedValue":
//! "…" } } } }`, for readers that don't run the sheet engine; it is never read back as input.
//!
//! [`apply`] folds a save's `set-cell` changes into a state; [`overlay`] lays a state over the
//! program's output, touching only `text` and `formattedValue` on `interaction.cells` and
//! `interaction.sheets[].cells`. Which cells may be edited follows the form exactly
//! (packages/view: `gridExtent`, `spansOf` and `getCell`): a cell inside the grid's extent, not
//! covered by a merge, and not protected by itself, its column, its row or its sheet, nor a link.
//!
//! Mirrored in `packages/core/src/state.ts`; `tests/conformance/state.json` holds the two to the
//! same text.

use std::collections::HashSet;

use graffiticode_l0000::Diagnostic;
use serde_json::{Map, Value as Json, json};

use crate::js::{is_space, string_to_number};

/// The most a cell's `text` or `formattedValue` may hold, in UTF-8 bytes.
pub const MAX_TEXT: usize = 8 * 1024;
/// The most cells a state may override, over all its sheets.
pub const MAX_CELLS: usize = 20_000;
/// The most a folded state may hold, as JSON text in UTF-8 bytes.
pub const MAX_STATE: usize = 512 * 1024;

/// The only change L0179 declares.
pub const SET_CELL: &str = "set-cell";

/// The id the form gives the one sheet of a program without `interaction.sheets`.
const SOLE_SHEET: &str = "s1";

/// A sheet of the baseline, as the form lays it out.
struct Sheet<'a> {
    id: String,
    cells: Option<&'a Map<String, Json>>,
    columns: Option<&'a Map<String, Json>>,
    rows: Option<&'a Map<String, Json>>,
    protected: bool,
    /// The last column index (A is 1) and row the grid reaches.
    width: f64,
    height: f64,
    covered: HashSet<String>,
}

fn object(json: Option<&Json>) -> Option<&Map<String, Json>> {
    json.and_then(Json::as_object)
}

/// JavaScript truthiness, for a JSON value.
fn truthy(json: &Json) -> bool {
    match json {
        Json::Null => false,
        Json::Bool(b) => *b,
        Json::Number(n) => n.as_f64().is_some_and(|n| n != 0.0 && !n.is_nan()),
        Json::String(s) => !s.is_empty(),
        Json::Array(_) | Json::Object(_) => true,
    }
}

/// `/^([A-Z])([1-9][0-9]*)$/`: the column index (A is 1) and the row.
fn address(name: &str) -> Option<(f64, f64)> {
    let mut chars = name.chars();
    let column = chars.next().filter(char::is_ascii_uppercase)?;
    let row = chars.as_str();
    let digits = row.bytes().all(|b| b.is_ascii_digit());
    if row.is_empty() || !digits || row.starts_with('0') {
        return None;
    }
    Some((f64::from(column as u8 - b'A' + 1), row.parse::<f64>().ok()?))
}

fn letter(index: f64) -> String {
    char::from(b'A' - 1 + index as u8).to_string()
}

/// `Number.isInteger(v) && v >= 1 ? v : 1`.
fn count(json: Option<&Json>) -> f64 {
    match json.and_then(Json::as_f64) {
        Some(n) if n.fract() == 0.0 && n >= 1.0 => n,
        _ => 1.0,
    }
}

/// `/^https?:\/\/[^\s]+$/i`.
fn is_web_address(json: Option<&Json>) -> bool {
    let Some(s) = json.and_then(Json::as_str) else { return false };
    let lower = s.to_ascii_lowercase();
    let rest = lower.strip_prefix("https://").or_else(|| lower.strip_prefix("http://"));
    rest.is_some_and(|rest| !rest.is_empty() && !rest.chars().any(is_space))
}

impl<'a> Sheet<'a> {
    fn new(id: String, entry: &'a Map<String, Json>) -> Self {
        let cells = object(entry.get("cells"));
        let (mut width, mut height) = (0.0_f64, 0.0_f64);
        let mut covered = HashSet::new();
        for (name, cell) in cells.into_iter().flatten() {
            // gridExtent: a leading A–Z names a column, and the rest, as a number, the row.
            let mut chars = name.chars();
            if let Some(first) = chars.next().filter(char::is_ascii_uppercase) {
                width = width.max(f64::from(first as u8 - b'A' + 1));
            }
            let row = string_to_number(chars.as_str());
            if row.is_finite() && row > height {
                height = row;
            }
            // spansOf: a merge anchored here covers the rest of its rectangle.
            let Some((c1, r1)) = address(name) else { continue };
            let attrs = object(cell.get("attrs"));
            let cs = count(cell.get("colspan").filter(|v| !v.is_null()).or_else(|| attrs?.get("colspan")));
            let rs = count(cell.get("rowspan").filter(|v| !v.is_null()).or_else(|| attrs?.get("rowspan")));
            if cs == 1.0 && rs == 1.0 {
                continue;
            }
            let (c2, r2) = ((c1 + cs - 1.0).min(26.0), r1 + rs - 1.0);
            width = width.max(c2);
            height = height.max(r2);
            let mut r = r1;
            while r <= r2 {
                let mut c = c1;
                while c <= c2 {
                    if r != r1 || c != c1 {
                        covered.insert(format!("{}{r}", letter(c)));
                    }
                    c += 1.0;
                }
                r += 1.0;
            }
        }
        Self {
            id,
            cells,
            columns: object(entry.get("columns")),
            rows: object(entry.get("rows")),
            protected: entry.get("protected") == Some(&Json::Bool(true)),
            width,
            height,
            covered,
        }
    }

    fn cell(&self, name: &str) -> Option<&'a Map<String, Json>> {
        object(self.cells?.get(name))
    }

    /// Why the form wouldn't let `name` be edited, if it wouldn't.
    fn refuses(&self, name: &str) -> Option<&'static str> {
        let Some((column, row)) = address(name) else { return Some("is not a cell address") };
        if column > self.width || row > self.height {
            return Some("is outside the sheet's grid");
        }
        if self.covered.contains(name) {
            return Some("is covered by a merged cell");
        }
        // getCell: cell beats column beats row, and the sheet is the default beneath them all.
        let row_attrs = object(self.rows.and_then(|rows| rows.get(&row.to_string())));
        let column_attrs = object(self.columns.and_then(|columns| columns.get(&letter(column))));
        let cell = self.cell(name);
        let layers = [row_attrs, column_attrs, cell, cell.and_then(|cell| object(cell.get("attrs")))];
        let merged = |key: &str| layers.iter().rev().flatten().find_map(|layer| layer.get(key));
        let protected = match merged("protected") {
            None | Some(Json::Null) => self.protected,
            Some(value) => truthy(value),
        };
        if protected || is_web_address(merged("link")) {
            return Some("is protected");
        }
        None
    }

    /// The cell's text in the program, as the form shows it for editing.
    fn baseline_text(&self, name: &str) -> &'a str {
        self.cell(name).and_then(|cell| cell.get("text")).and_then(Json::as_str).unwrap_or("")
    }
}

/// The baseline's sheets, as the form reads them: `interaction.sheets`, or the flat fields as
/// sheet `s1`.
fn sheets(baseline: &Json) -> Vec<Sheet<'_>> {
    let Some(interaction) = object(baseline.get("interaction")) else { return Vec::new() };
    match interaction.get("sheets").and_then(Json::as_array).filter(|sheets| !sheets.is_empty()) {
        Some(listed) => listed
            .iter()
            .filter_map(|entry| {
                let entry = entry.as_object()?;
                Some(Sheet::new(entry.get("id")?.as_str()?.to_owned(), entry))
            })
            .collect(),
        None => vec![Sheet::new(SOLE_SHEET.to_owned(), interaction)],
    }
}

fn refusal(code: &str, message: String) -> Vec<Diagnostic> {
    vec![Diagnostic::new(message).with_code(code)]
}

fn text_fits(text: &str) -> bool {
    text.len() <= MAX_TEXT
}

/// The prior state's overrides, by sheet, if it is a state of this program.
fn prior(state: Option<&Json>, sheets: &[Sheet<'_>]) -> Result<Map<String, Json>, Vec<Diagnostic>> {
    let mismatch = || refusal("state-program-mismatch", "Error: the instance state doesn't fit this program.".into());
    let Some(state) = state else { return Ok(Map::new()) };
    let state = state.as_object().ok_or_else(mismatch)?;
    if state.get("v") != Some(&json!(1)) {
        return Err(mismatch());
    }
    let listed = object(state.get("sheets")).ok_or_else(mismatch)?;
    for (id, entry) in listed {
        let sheet = sheets.iter().find(|sheet| sheet.id == *id).ok_or_else(mismatch)?;
        let cells = object(entry.get("cells")).ok_or_else(mismatch)?;
        for (name, cell) in cells {
            let text = cell.get("text").and_then(Json::as_str);
            if address(name).is_none() || sheet.covered.contains(name) || text.is_none() {
                return Err(mismatch());
            }
        }
    }
    Ok(listed.clone())
}

/// The form's computed values, checked: only known sheets and editable-grid addresses, each a
/// `{ formattedValue }` string.
fn checked_derived(derived: &Json, sheets: &[Sheet<'_>]) -> Result<Json, Vec<Diagnostic>> {
    let refuse = |why: String| refusal("derived-refused", format!("Error: derived values: {why}."));
    let top = derived.as_object().ok_or_else(|| refuse("expected an object".into()))?;
    if top.keys().any(|key| key != "sheets") {
        return Err(refuse("only `sheets` is allowed".into()));
    }
    let listed = object(top.get("sheets")).ok_or_else(|| refuse("`sheets` must be an object".into()))?;
    for (id, values) in listed {
        let sheet = sheets.iter().find(|sheet| sheet.id == *id).ok_or_else(|| refuse(format!("no sheet \"{id}\"")))?;
        let values = values.as_object().ok_or_else(|| refuse(format!("sheet \"{id}\" must be an object")))?;
        for (name, value) in values {
            let Some((column, row)) = address(name) else {
                return Err(refuse(format!("\"{name}\" is not a cell address")));
            };
            if column > sheet.width || row > sheet.height || sheet.covered.contains(name) {
                return Err(refuse(format!("{id}!{name} is not in the sheet's grid")));
            }
            let value = value.as_object();
            let formatted = value.and_then(|value| value.get("formattedValue")).and_then(Json::as_str);
            match (value.map(Map::len), formatted) {
                (Some(1), Some(text)) if text_fits(text) => {}
                (Some(1), Some(_)) => return Err(refuse(format!("{id}!{name} is too long"))),
                _ => return Err(refuse(format!("{id}!{name} must be {{ formattedValue: string }}"))),
            }
        }
    }
    Ok(derived.clone())
}

/// Folds `changes` into `state` against the program's `baseline` (its result with no input and no
/// state). Each change is `{ type: "set-cell", sheet, cell, text }`, applied in order; a cell
/// whose text comes back to the baseline's is dropped. `derived`, when given, replaces the
/// state's whole; when `null`, the new state has none, so no stale value outlives an edit.
pub fn apply(
    baseline: &Json,
    state: Option<&Json>,
    changes: &[Json],
    derived: Option<&Json>,
) -> Result<Json, Vec<Diagnostic>> {
    let sheets = sheets(baseline);
    let mut overrides = prior(state, &sheets)?;
    for (index, change) in changes.iter().enumerate() {
        let refuse = |why: String| refusal("change-refused", format!("Error: change {}: {why}.", index + 1));
        let fields = change.as_object().ok_or_else(|| refuse("expected an object".into()))?;
        let kind = fields.get("type").and_then(Json::as_str).unwrap_or("");
        if kind != SET_CELL {
            return Err(refuse(format!("L0179 has no change \"{kind}\"")));
        }
        if let Some(extra) = fields.keys().find(|key| !matches!(key.as_str(), "type" | "sheet" | "cell" | "text")) {
            return Err(refuse(format!("set-cell takes no \"{extra}\"")));
        }
        let (Some(id), Some(name), Some(text)) = (
            fields.get("sheet").and_then(Json::as_str),
            fields.get("cell").and_then(Json::as_str),
            fields.get("text").and_then(Json::as_str),
        ) else {
            return Err(refuse("set-cell needs a sheet, a cell and a text, each a string".into()));
        };
        let sheet = sheets.iter().find(|sheet| sheet.id == id).ok_or_else(|| refuse(format!("no sheet \"{id}\"")))?;
        if let Some(why) = sheet.refuses(name) {
            return Err(refuse(format!("{id}!{name} {why}")));
        }
        if !text_fits(text) {
            return Err(refuse(format!("{id}!{name}'s text is too long")));
        }
        let entry = overrides.entry(id.to_owned()).or_insert_with(|| json!({ "cells": {} }));
        let cells = entry["cells"].as_object_mut().expect("a sheet's overrides hold cells");
        if text == sheet.baseline_text(name) {
            cells.shift_remove(name);
        } else {
            cells.insert(name.to_owned(), json!({ "text": text }));
        }
    }
    overrides.retain(|_, entry| entry["cells"].as_object().is_some_and(|cells| !cells.is_empty()));
    let mut folded = Map::new();
    folded.insert("v".into(), json!(1));
    let total: usize = overrides.values().map(|entry| entry["cells"].as_object().map_or(0, Map::len)).sum();
    folded.insert("sheets".into(), Json::Object(overrides));
    if let Some(derived) = derived {
        folded.insert("derived".into(), checked_derived(derived, &sheets)?);
    }
    let folded = Json::Object(folded);
    let size = serde_json::to_vec(&folded).map_or(usize::MAX, |bytes| bytes.len());
    if total > MAX_CELLS || size > MAX_STATE {
        return Err(refusal("state-too-large", "Error: the instance state is too large to save.".into()));
    }
    Ok(folded)
}

/// One sheet's cells with its overrides and computed values laid over them: an override sets
/// `text` (making the cell if the program has none there), a computed value sets
/// `formattedValue` on a cell that exists. Nothing else changes.
fn overlay_cells(
    cells: Option<&Json>,
    edits: Option<&Map<String, Json>>,
    values: Option<&Map<String, Json>>,
) -> Option<Json> {
    if edits.is_none_or(Map::is_empty) && values.is_none_or(Map::is_empty) {
        return None;
    }
    let mut out = object(cells).cloned().unwrap_or_default();
    for (name, edit) in edits.into_iter().flatten() {
        let Some(text) = edit.get("text").filter(|text| text.is_string()) else { continue };
        let mut cell = object(out.get(name)).cloned().unwrap_or_default();
        cell.insert("text".into(), text.clone());
        out.insert(name.clone(), Json::Object(cell));
    }
    for (name, value) in values.into_iter().flatten() {
        let Some(formatted) = value.get("formattedValue").filter(|text| text.is_string()) else { continue };
        let Some(Json::Object(cell)) = out.get_mut(name) else { continue };
        cell.insert("formattedValue".into(), formatted.clone());
    }
    Some(Json::Object(out))
}

/// Lays `state` over a program's output (form-state §3.5): after the upstream composition, so the
/// state is on top. The flat `interaction.cells` mirrors the first sheet, so it gets that sheet's.
pub fn overlay(output: &mut Json, state: &Json) {
    let edits = |id: &str| object(object(state.get("sheets")).and_then(|sheets| sheets.get(id))?.get("cells"));
    let derived = object(state.get("derived")).and_then(|derived| object(derived.get("sheets")));
    let values = |id: &str| object(derived?.get(id));
    let Some(interaction) = output.get_mut("interaction").and_then(Json::as_object_mut) else { return };
    let listed = interaction.get("sheets").and_then(Json::as_array).filter(|sheets| !sheets.is_empty());
    let flat_id = match listed {
        Some(listed) => listed.first().and_then(|first| first.get("id")).and_then(Json::as_str).map(str::to_owned),
        None => Some(SOLE_SHEET.to_owned()),
    };
    if let Some(Json::Array(listed)) = interaction.get_mut("sheets") {
        for entry in listed.iter_mut() {
            let Some(id) = entry.get("id").and_then(Json::as_str).map(str::to_owned) else { continue };
            let Some(entry) = entry.as_object_mut() else { continue };
            if let Some(cells) = overlay_cells(entry.get("cells"), edits(&id), values(&id)) {
                entry.insert("cells".into(), cells);
            }
        }
    }
    if let Some(id) = flat_id
        && let Some(cells) = overlay_cells(interaction.get("cells"), edits(&id), values(&id))
    {
        interaction.insert("cells".into(), cells);
    }
}
