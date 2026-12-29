// SPDX-License-Identifier: MIT

//! The whole-program checks and the resolved view (design §4, §5).
//!
//! [`build`] turns the evaluated `software` container into the source graph — modules and
//! functions in containment order, and calls — and checks what needs the whole program: ids
//! unique across modules and functions, every call between two declared functions, no call
//! declared twice, `expand` naming declared modules, and the size limits.
//!
//! [`resolve`] decides what is visible. A top-level module is always visible. A module is
//! *open* at level FUNCTION, or at level MODULE when `expand` names it; the children of an open,
//! visible module are visible. Each call is drawn between the nearest visible owners of its two
//! functions (the function itself when visible). Calls whose ends meet in one visible node are
//! not drawn; calls that land on the same pair are drawn as one edge listing them all, inferred
//! only when every one of them is.

use std::collections::{BTreeSet, HashMap};

use graffiticode_l0000::{NodeId, Record, Value};
use serde::Serialize;

use crate::vocab::{MAX_CALLS, MAX_NODES};
use crate::words::{CHILDREN, SETTINGS, at_of, key};

#[derive(Clone, Debug, Serialize, PartialEq)]
pub struct Snapshot {
    pub repo: String,
    pub revision: String,
    pub time: String,
}

#[derive(Clone, Debug, Serialize, PartialEq)]
#[serde(rename_all = "lowercase")]
pub enum Kind {
    Module,
    Function,
}

#[derive(Clone, Debug, Serialize, PartialEq)]
pub struct SourceRef {
    pub path: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub line: Option<u32>,
}

#[derive(Clone, Debug, Serialize, PartialEq)]
pub struct Node {
    pub id: String,
    pub kind: Kind,
    pub name: String,
    pub parent: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub role: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source: Option<SourceRef>,
}

#[derive(Clone, Debug, Serialize, PartialEq)]
pub struct Call {
    pub id: String,
    pub from: String,
    pub to: String,
    pub inferred: bool,
}

#[derive(Clone, Debug, Serialize, PartialEq)]
pub struct VisibleEdge {
    pub id: String,
    pub from: String,
    pub to: String,
    pub calls: Vec<String>,
    pub inferred: bool,
}

#[derive(Clone, Debug, Serialize, PartialEq)]
pub struct View {
    pub level: String,
    pub expand: Vec<String>,
    pub show: Vec<String>,
    pub visible: Vec<String>,
    pub open: Vec<String>,
    pub edges: Vec<VisibleEdge>,
}

/// The source graph and the view, before layout: what the TypeScript mirror is compared on.
#[derive(Clone, Debug, Serialize, PartialEq)]
pub struct Resolved {
    #[serde(rename = "type")]
    pub kind: &'static str,
    pub version: u32,
    pub snapshot: Snapshot,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub scope: Option<String>,
    pub nodes: Vec<Node>,
    pub edges: Vec<Call>,
    pub view: View,
}

/// A problem found by the whole-program checks, at the word it concerns.
pub struct Problem {
    pub code: &'static str,
    pub message: String,
    pub at: Option<NodeId>,
}

fn problem(code: &'static str, message: String, at: Option<NodeId>) -> Problem {
    Problem { code, message, at }
}

fn text(rec: &Record, word: &str) -> Option<String> {
    match rec.get(&key(word)) {
        Some(Value::Str(s)) => Some(s.clone()),
        _ => None,
    }
}

fn strings(rec: &Record, word: &str) -> Option<Vec<String>> {
    match rec.get(&key(word)) {
        Some(Value::List(items)) => Some(
            items
                .iter()
                .filter_map(|v| match v {
                    Value::Str(s) | Value::Tag(s) => Some(s.clone()),
                    _ => None,
                })
                .collect(),
        ),
        _ => None,
    }
}

fn record<'a>(value: &'a Value, word: &str) -> Option<&'a Record> {
    match value {
        Value::Record(r) => match r.get(&key(word)) {
            Some(Value::Record(inner)) => Some(inner),
            _ => None,
        },
        _ => None,
    }
}

struct Builder {
    nodes: Vec<Node>,
    seen: HashMap<String, Option<NodeId>>,
    problems: Vec<Problem>,
}

impl Builder {
    fn declare(&mut self, id: &str, at: Option<NodeId>) -> bool {
        if self.seen.contains_key(id) {
            self.problems.push(problem(
                "duplicate-id",
                format!("The id {id:?} is declared twice. Every module and function needs its own id."),
                at,
            ));
            return false;
        }
        self.seen.insert(id.to_owned(), at);
        true
    }

    fn module(&mut self, body: &Record, parent: Option<&str>) {
        let Some(Value::Record(settings)) = body.get(&key(SETTINGS)) else { return };
        let at = at_of(settings);
        let (Some(id), Some(name)) = (text(settings, "id"), text(settings, "name")) else { return };
        if !self.declare(&id, at) {
            return;
        }
        self.nodes.push(Node {
            id: id.clone(),
            kind: Kind::Module,
            name,
            parent: parent.map(str::to_owned),
            role: text(settings, "role"),
            source: text(settings, "path").map(|path| SourceRef { path, line: None }),
        });
        let Some(Value::List(children)) = body.get(&key(CHILDREN)) else { return };
        for child in children {
            if let Some(module) = record(child, "module") {
                self.module(module, Some(&id));
            } else if let Some(f) = record(child, "function") {
                let at = at_of(f);
                let (Some(fid), Some(name), Some(path)) = (text(f, "id"), text(f, "name"), text(f, "path")) else {
                    continue;
                };
                if !self.declare(&fid, at) {
                    continue;
                }
                let line = match f.get(&key("line")) {
                    Some(Value::Num(n)) => Some(n.to_f64() as u32),
                    _ => None,
                };
                self.nodes.push(Node {
                    id: fid,
                    kind: Kind::Function,
                    name,
                    parent: Some(id.clone()),
                    role: None,
                    source: Some(SourceRef { path, line }),
                });
            }
        }
    }
}

/// The source graph and view settings of an evaluated `software` container.
pub struct Program {
    pub snapshot: Snapshot,
    pub scope: Option<String>,
    pub level: String,
    pub expand: Vec<String>,
    pub show: Vec<String>,
    pub nodes: Vec<Node>,
    pub calls: Vec<Call>,
}

pub fn build(software: &Record) -> Result<Program, Vec<Problem>> {
    let Some(Value::Record(settings)) = software.get(&key(SETTINGS)) else {
        return Err(vec![problem("internal", "software has no settings".to_owned(), None)]);
    };
    let software_at = at_of(settings);
    let mut b = Builder { nodes: Vec::new(), seen: HashMap::new(), problems: Vec::new() };
    let mut call_items = Vec::new();
    if let Some(Value::List(children)) = software.get(&key(CHILDREN)) {
        for child in children {
            if let Some(module) = record(child, "module") {
                b.module(module, None);
            } else if let Some(call) = record(child, "calls") {
                call_items.push(call);
            }
        }
    }
    if !b.nodes.iter().any(|n| n.kind == Kind::Module) {
        b.problems.push(problem(
            "empty-software",
            "software: needs at least one module, e.g. software [ module [ … ] id \"api\" name \"Task API\" {} ] … {}."
                .to_owned(),
            software_at,
        ));
    }
    let kinds: HashMap<&str, &Kind> = b.nodes.iter().map(|n| (n.id.as_str(), &n.kind)).collect();
    let mut pairs = BTreeSet::new();
    let mut calls = Vec::new();
    for call in call_items {
        let at = at_of(call);
        let (Some(from), Some(to)) = (text(call, "from"), text(call, "to")) else { continue };
        let inferred = matches!(call.get(&key("inferred")), Some(Value::Bool(true)));
        let mut ok = true;
        for (end, id) in [("from", &from), ("to", &to)] {
            match kinds.get(id.as_str()) {
                Some(Kind::Function) => {}
                Some(Kind::Module) => {
                    ok = false;
                    b.problems.push(problem(
                        "call-to-module",
                        format!("calls: `{end}` names the module {id:?}. A call connects two functions; name the function inside it."),
                        at,
                    ));
                }
                None => {
                    ok = false;
                    b.problems.push(problem(
                        "unknown-target",
                        format!("calls: `{end}` names {id:?}, which no function declares. Declare it with `function id {id:?} …`, or fix the id."),
                        at,
                    ));
                }
            }
        }
        if !ok {
            continue;
        }
        if from == to {
            b.problems.push(problem(
                "self-call",
                format!("calls: {from:?} calls itself. L0189 does not draw recursion yet; leave the call out."),
                at,
            ));
            continue;
        }
        let id = format!("{from}->{to}");
        if !pairs.insert(id.clone()) {
            b.problems.push(problem(
                "duplicate-call",
                format!("calls: the call from {from:?} to {to:?} is declared twice. Declare each call once."),
                at,
            ));
            continue;
        }
        calls.push(Call { id, from, to, inferred });
    }
    let expand = strings(settings, "expand").unwrap_or_default();
    for id in &expand {
        if !matches!(kinds.get(id.as_str()), Some(Kind::Module)) {
            b.problems.push(problem(
                "unknown-expand",
                format!("software: `expand` names {id:?}, which no module declares. It lists module ids."),
                software_at,
            ));
        }
    }
    if b.nodes.len() > MAX_NODES || calls.len() > MAX_CALLS {
        b.problems.push(problem(
            "too-large",
            format!(
                "software: declares {} modules and functions and {} calls. L0189 shows at most {MAX_NODES} modules and functions and {MAX_CALLS} calls; narrow the scope to the part of the system the question is about.",
                b.nodes.len(),
                calls.len()
            ),
            software_at,
        ));
    }
    if !b.problems.is_empty() {
        return Err(b.problems);
    }
    Ok(Program {
        snapshot: Snapshot {
            repo: text(settings, "repo").unwrap_or_default(),
            revision: text(settings, "revision").unwrap_or_default(),
            time: text(settings, "time").unwrap_or_default(),
        },
        scope: text(settings, "scope"),
        level: match settings.get(&key("level")) {
            Some(Value::Tag(t)) => t.clone(),
            _ => "MODULE".to_owned(),
        },
        expand,
        show: strings(settings, "show").unwrap_or_else(|| vec!["CALLS".to_owned()]),
        nodes: b.nodes,
        calls,
    })
}

pub fn resolve<'a>(program: &'a Program) -> Resolved {
    let parent: HashMap<&str, Option<&str>> =
        program.nodes.iter().map(|n| (n.id.as_str(), n.parent.as_deref())).collect();
    let open_at_level = program.level == "FUNCTION";
    let open: BTreeSet<&str> = program
        .nodes
        .iter()
        .filter(|n| n.kind == Kind::Module && (open_at_level || program.expand.contains(&n.id)))
        .map(|n| n.id.as_str())
        .collect();
    // Nodes come in containment order, so a parent is decided before its children.
    let mut visible: BTreeSet<&str> = BTreeSet::new();
    let mut visible_order = Vec::new();
    for n in &program.nodes {
        let shown = match n.parent.as_deref() {
            None => true,
            Some(p) => visible.contains(p) && open.contains(p),
        };
        if shown {
            visible.insert(n.id.as_str());
            visible_order.push(n.id.clone());
        }
    }
    let owner = |id: &'a str| owner_of(&parent, &visible, id);
    let mut edges: Vec<VisibleEdge> = Vec::new();
    if program.show.iter().any(|s| s == "CALLS") {
        for call in &program.calls {
            let (from, to) = (owner(&call.from), owner(&call.to));
            if from == to {
                continue;
            }
            let id = format!("{from}->{to}");
            match edges.iter_mut().find(|e| e.id == id) {
                Some(edge) => {
                    edge.calls.push(call.id.clone());
                    edge.inferred &= call.inferred;
                }
                None => edges.push(VisibleEdge { id, from, to, calls: vec![call.id.clone()], inferred: call.inferred }),
            }
        }
    }
    Resolved {
        kind: "software-view",
        version: 1,
        snapshot: program.snapshot.clone(),
        scope: program.scope.clone(),
        nodes: program.nodes.clone(),
        edges: program.calls.clone(),
        view: View {
            level: program.level.clone(),
            expand: program.expand.clone(),
            show: program.show.clone(),
            visible: visible_order,
            open: program.nodes.iter().filter(|n| open.contains(n.id.as_str())).map(|n| n.id.clone()).collect(),
            edges,
        },
    }
}

/// The nearest visible node holding `id`: `id` itself when it is visible.
fn owner_of<'a>(parent: &HashMap<&'a str, Option<&'a str>>, visible: &BTreeSet<&'a str>, mut id: &'a str) -> String {
    while !visible.contains(id) {
        match parent.get(id).copied().flatten() {
            Some(p) => id = p,
            None => break,
        }
    }
    id.to_owned()
}
