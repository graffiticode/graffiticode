// SPDX-License-Identifier: MIT

//! The program's input (design §10): the view to show, shared overrides, pins and a baseline,
//! passed by a frame's display as upstream `data`. An absent input, or an object with no fields,
//! is no input. Every shape is checked; the first problem is the one reported.

use std::collections::BTreeMap;

use serde_json::Value as Json;

use crate::model::{Call, Kind, Node, Snapshot, SourceRef};

/// The one view a program has.
pub const DEFAULT_VIEW: &str = "default";

#[derive(Clone, Debug, Default, PartialEq)]
pub struct Overrides {
    pub level: Option<String>,
    pub expand: Option<Vec<String>>,
    pub collapse: Option<Vec<String>>,
    pub show: Option<Vec<String>>,
}

#[derive(Clone, Debug, PartialEq)]
pub struct Baseline {
    pub task_id: String,
    pub snapshot: Snapshot,
    pub nodes: Vec<Node>,
    pub edges: Vec<Call>,
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct Input {
    /// Whether there is an input at all (an object with at least one field).
    pub given: bool,
    pub view: Option<String>,
    pub overrides: Option<Overrides>,
    /// Ids to whole-pixel positions, as given; the layout drops the ones that name no visible
    /// top-level module.
    pub pins: BTreeMap<String, [i64; 2]>,
    pub baseline: Option<Baseline>,
}

/// A problem with the input: `bad-input`, or `bad-baseline` for the baseline field.
pub struct InputError {
    pub code: &'static str,
    pub message: String,
}

fn bad(message: impl Into<String>) -> InputError {
    InputError { code: "bad-input", message: message.into() }
}

fn bad_baseline(message: impl Into<String>) -> InputError {
    InputError { code: "bad-baseline", message: message.into() }
}

fn strings(v: &Json, what: &str) -> Result<Vec<String>, InputError> {
    let Json::Array(items) = v else { return Err(bad(format!("input: `{what}` is a list of strings."))) };
    items
        .iter()
        .map(|i| i.as_str().map(str::to_owned).ok_or_else(|| bad(format!("input: `{what}` is a list of strings."))))
        .collect()
}

/// Rounds halves away from zero, and counts a coordinate below the routes' clearance as the
/// clearance, so a pinned box's routes stay inside the frame.
fn pixel(n: f64) -> i64 {
    (n.round() as i64).max(crate::layout::CLEAR)
}

pub fn parse(data: &Json) -> Result<Input, InputError> {
    let fields = match data {
        Json::Null => return Ok(Input::default()),
        Json::Object(fields) => fields,
        _ => return Err(bad("input: the input is an object with `view`, `overrides`, `pins` or `baseline`.")),
    };
    let mut input = Input { given: !fields.is_empty(), ..Input::default() };
    // Checked in a fixed order (design §10): unknown fields, then view, overrides, pins, baseline.
    if let Some(other) = fields.keys().find(|k| !["view", "overrides", "pins", "baseline"].contains(&k.as_str())) {
        return Err(bad(format!(
            "input: {other:?} is not an input field; the fields are `view`, `overrides`, `pins` and `baseline`."
        )));
    }
    if let Some(value) = fields.get("view") {
        let Some(id) = value.as_str() else { return Err(bad("input: `view` is a view id, a string.")) };
        if id != DEFAULT_VIEW {
            return Err(bad(format!(
                "input: the view {id:?} does not exist; a program has one view, {DEFAULT_VIEW:?}."
            )));
        }
        input.view = Some(id.to_owned());
    }
    if let Some(value) = fields.get("overrides") {
        input.overrides = Some(overrides(value)?);
    }
    if let Some(value) = fields.get("pins") {
        let Json::Object(pins) = value else {
            return Err(bad("input: `pins` maps module ids to [x, y]."));
        };
        for (id, at) in pins {
            let xy = match at {
                Json::Array(xy) if xy.len() == 2 => xy,
                _ => return Err(bad(format!("input: the pin of {id:?} is [x, y], two numbers."))),
            };
            let (Some(x), Some(y)) = (xy[0].as_f64(), xy[1].as_f64()) else {
                return Err(bad(format!("input: the pin of {id:?} is [x, y], two numbers.")));
            };
            input.pins.insert(id.clone(), [pixel(x), pixel(y)]);
        }
    }
    if let Some(value) = fields.get("baseline") {
        input.baseline = Some(baseline(value)?);
    }
    Ok(input)
}

fn overrides(value: &Json) -> Result<Overrides, InputError> {
    let Json::Object(fields) = value else {
        return Err(bad("input: `overrides` is an object with `level`, `expand`, `collapse` or `show`."));
    };
    let mut o = Overrides::default();
    for (key, v) in fields {
        match key.as_str() {
            "level" => match v.as_str() {
                Some(l @ ("MODULE" | "FUNCTION")) => o.level = Some(l.to_owned()),
                _ => return Err(bad("input: `overrides.level` is \"MODULE\" or \"FUNCTION\".")),
            },
            "expand" => o.expand = Some(strings(v, "overrides.expand")?),
            "collapse" => o.collapse = Some(strings(v, "overrides.collapse")?),
            "show" => {
                let show = strings(v, "overrides.show")?;
                if let Some(other) = show.iter().find(|s| s.as_str() != "CALLS") {
                    return Err(bad(format!(
                        "input: `overrides.show` lists relationships; {other:?} is not one (CALLS)."
                    )));
                }
                o.show = Some(show);
            }
            other => {
                return Err(bad(format!(
                    "input: {other:?} is not an override; they are `level`, `expand`, `collapse` and `show`."
                )));
            }
        }
    }
    Ok(o)
}

fn text(v: &Json, field: &str, what: &str) -> Result<String, InputError> {
    v.get(field)
        .and_then(Json::as_str)
        .map(str::to_owned)
        .ok_or_else(|| bad_baseline(format!("input: the baseline's {what} needs `{field}`, a string.")))
}

fn baseline(value: &Json) -> Result<Baseline, InputError> {
    if !value.is_object() {
        return Err(bad_baseline("input: `baseline` is {taskId, snapshot, nodes, edges}."));
    }
    let task_id = text(value, "taskId", "record")?;
    let snap = value
        .get("snapshot")
        .filter(|s| s.is_object())
        .ok_or_else(|| bad_baseline("input: the baseline needs `snapshot`, {repo, revision, time}."))?;
    let snapshot = Snapshot {
        repo: text(snap, "repo", "snapshot")?,
        revision: text(snap, "revision", "snapshot")?,
        time: text(snap, "time", "snapshot")?,
    };
    let Some(Json::Array(nodes)) = value.get("nodes") else {
        return Err(bad_baseline("input: the baseline needs `nodes`, a list."));
    };
    let Some(Json::Array(edges)) = value.get("edges") else {
        return Err(bad_baseline("input: the baseline needs `edges`, a list."));
    };
    let nodes = nodes
        .iter()
        .map(|n| {
            let kind = match n.get("kind").and_then(Json::as_str) {
                Some("module") => Kind::Module,
                Some("function") => Kind::Function,
                _ => return Err(bad_baseline("input: a baseline node's `kind` is \"module\" or \"function\".")),
            };
            let parent = match n.get("parent") {
                None | Some(Json::Null) => None,
                Some(Json::String(p)) => Some(p.clone()),
                _ => return Err(bad_baseline("input: a baseline node's `parent` is a string or null.")),
            };
            let source = match n.get("source") {
                None | Some(Json::Null) => None,
                Some(s) => Some(SourceRef {
                    path: text(s, "path", "node source")?,
                    line: match s.get("line") {
                        None | Some(Json::Null) => None,
                        Some(l) => Some(l.as_u64().and_then(|l| u32::try_from(l).ok()).ok_or_else(|| {
                            bad_baseline("input: a baseline node's `source.line` is a whole number.")
                        })?),
                    },
                }),
            };
            Ok(Node {
                id: text(n, "id", "node")?,
                kind,
                name: text(n, "name", "node")?,
                parent,
                role: n.get("role").and_then(Json::as_str).map(str::to_owned),
                source,
            })
        })
        .collect::<Result<Vec<_>, _>>()?;
    let edges = edges
        .iter()
        .map(|e| {
            Ok(Call {
                id: text(e, "id", "call")?,
                from: text(e, "from", "call")?,
                to: text(e, "to", "call")?,
                inferred: match e.get("inferred") {
                    Some(Json::Bool(b)) => *b,
                    _ => return Err(bad_baseline("input: a baseline call's `inferred` is true or false.")),
                },
            })
        })
        .collect::<Result<Vec<_>, _>>()?;
    Ok(Baseline { task_id, snapshot, nodes, edges })
}
