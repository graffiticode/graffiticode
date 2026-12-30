// SPDX-License-Identifier: MIT

//! How a program's source graph differs from a baseline's (design §11). It compares source
//! graphs, never what is visible, so a collapsed module or a hidden call never shows as removed.

use std::collections::{BTreeSet, HashMap};

use serde::Serialize;
use serde_json::{Value as Json, json};

use crate::input::Baseline;
use crate::model::{Kind, Node, Program, Resolved};

#[derive(Clone, Debug, Serialize, PartialEq)]
pub struct Change {
    pub kind: &'static str,
    pub entity: &'static str,
    pub id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub from: Option<Json>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub to: Option<Json>,
    /// Where the change shows in the current view (§11), or null.
    pub at: Option<String>,
}

fn entity(kind: &Kind) -> &'static str {
    match kind {
        Kind::Module => "module",
        Kind::Function => "function",
    }
}

fn source(n: &Node) -> Json {
    serde_json::to_value(&n.source).expect("a source serializes")
}

pub fn changes(program: &Program, resolved: &Resolved, baseline: &Baseline) -> Vec<Change> {
    let same_source =
        baseline.snapshot.repo == program.snapshot.repo && baseline.snapshot.revision == program.snapshot.revision;
    let (added, removed) = if same_source { ("in-scope", "out-of-scope") } else { ("added", "removed") };
    let visible: BTreeSet<&str> = resolved.view.visible.iter().map(String::as_str).collect();
    let parent: HashMap<&str, Option<&str>> =
        program.nodes.iter().map(|n| (n.id.as_str(), n.parent.as_deref())).collect();
    // The visible owner of a node the program declares.
    let owner = |id: &str| -> Option<String> {
        let mut id = id.to_owned();
        loop {
            if visible.contains(id.as_str()) {
                return Some(id);
            }
            id = parent.get(id.as_str()).copied().flatten()?.to_owned();
        }
    };
    // When baseline ids repeat, the first node or call with that id counts (design §10).
    let mut old: HashMap<&str, &Node> = HashMap::new();
    for n in &baseline.nodes {
        old.entry(n.id.as_str()).or_insert(n);
    }
    let old_parent: HashMap<&str, Option<&str>> = old.iter().map(|(id, n)| (*id, n.parent.as_deref())).collect();
    let matched = |n: &Node| old.get(n.id.as_str()).filter(|o| o.kind == n.kind).copied();
    let change = |kind, entity, id: &str, from: Option<Json>, to: Option<Json>, at: Option<String>| Change {
        kind,
        entity,
        id: id.to_owned(),
        from,
        to,
        at,
    };
    let mut out = Vec::new();

    // 1. The program's nodes, in declaration order.
    for n in &program.nodes {
        let at = owner(&n.id);
        let Some(o) = matched(n) else {
            out.push(change(added, entity(&n.kind), &n.id, None, None, at));
            continue;
        };
        if o.parent != n.parent {
            out.push(change("moved", entity(&n.kind), &n.id, Some(json!(o.parent)), Some(json!(n.parent)), at.clone()));
        }
        if o.name != n.name {
            out.push(change("renamed", entity(&n.kind), &n.id, Some(json!(o.name)), Some(json!(n.name)), at.clone()));
        }
        if o.source != n.source {
            out.push(change("relocated", entity(&n.kind), &n.id, Some(source(o)), Some(source(n)), at));
        }
    }
    // 2. Baseline nodes the program has not (or has with another kind), in the baseline's order.
    let current: HashMap<&str, &Kind> = program.nodes.iter().map(|n| (n.id.as_str(), &n.kind)).collect();
    let mut seen = BTreeSet::new();
    for o in &baseline.nodes {
        if !seen.insert(o.id.as_str()) || current.get(o.id.as_str()) == Some(&&o.kind) {
            continue;
        }
        // Shown at the visible owner of its nearest baseline ancestor the program still declares.
        let mut at = None;
        let mut p = o.parent.as_deref();
        while let Some(id) = p {
            if current.contains_key(id) {
                at = owner(id);
                break;
            }
            p = old_parent.get(id).copied().flatten();
        }
        out.push(change(removed, entity(&o.kind), &o.id, None, None, at));
    }
    // 3. The program's calls, in order.
    let mut old_calls: HashMap<&str, bool> = HashMap::new();
    for c in &baseline.edges {
        old_calls.entry(c.id.as_str()).or_insert(c.inferred);
    }
    let drawn =
        |call: &str| resolved.view.edges.iter().find(|e| e.calls.iter().any(|c| c == call)).map(|e| e.id.clone());
    for c in &program.calls {
        match old_calls.get(c.id.as_str()) {
            None => out.push(change(added, "call", &c.id, None, None, drawn(&c.id))),
            Some(&was) if was != c.inferred => {
                out.push(change("reclassified", "call", &c.id, Some(json!(was)), Some(json!(c.inferred)), drawn(&c.id)))
            }
            Some(_) => {}
        }
    }
    // 4. Baseline calls the program has not, in the baseline's order.
    let now: BTreeSet<&str> = program.calls.iter().map(|c| c.id.as_str()).collect();
    let mut seen = BTreeSet::new();
    for c in &baseline.edges {
        if seen.insert(c.id.as_str()) && !now.contains(c.id.as_str()) {
            out.push(change(removed, "call", &c.id, None, None, None));
        }
    }
    out
}
