// SPDX-License-Identifier: MIT

//! A deterministic layered layout of the resolved view (Rust only; the TypeScript mirror stops
//! before it). Whole pixels, frame-relative, origin at the frame's top left.
//!
//! - Top-level modules are placed in columns. A module's column is the length of the longest
//!   chain of drawn calls leading into it, lifted to top-level modules; calls that would close a
//!   cycle are ignored for ranking, in declaration order. Within a column, modules keep their
//!   declaration order.
//! - A module box is its header, then, when open, its visible children stacked inside it
//!   (functions as rows, nested modules indented); a closed module shows one summary row.
//! - A call is drawn as orthogonal legs: from the right side of its caller to the left side of a
//!   callee further right, or round a lane right of both when the callee is in the same column
//!   or to the left.

use std::collections::HashMap;

use serde::Serialize;

use crate::model::{Kind, Resolved};

pub const MARGIN: i64 = 40;
pub const HEADER: i64 = 104;
pub const COLUMN: i64 = 300;
pub const COLUMN_GAP: i64 = 140;
pub const MODULE_GAP: i64 = 32;
pub const MODULE_HEAD: i64 = 56;
pub const ROW: i64 = 40;
pub const ROW_GAP: i64 = 6;
pub const SUMMARY: i64 = 28;
pub const PAD: i64 = 12;
pub const INDENT: i64 = 16;
pub const LANE: i64 = 24;
pub const LANE_STEP: i64 = 10;

#[derive(Clone, Debug, Serialize, PartialEq)]
pub struct Box {
    pub id: String,
    pub x: i64,
    pub y: i64,
    pub w: i64,
    pub h: i64,
    /// Whether a module shows its children; a function is never open.
    pub open: bool,
}

#[derive(Clone, Debug, Serialize, PartialEq)]
pub struct Route {
    pub edge: String,
    pub points: Vec<[i64; 2]>,
}

#[derive(Clone, Debug, Serialize, PartialEq)]
pub struct Layout {
    pub width: i64,
    pub height: i64,
    pub boxes: Vec<Box>,
    pub routes: Vec<Route>,
}

struct Tree<'a> {
    children: HashMap<&'a str, Vec<&'a str>>,
    kind: HashMap<&'a str, &'a Kind>,
    visible: std::collections::HashSet<&'a str>,
    open: std::collections::HashSet<&'a str>,
}

impl<'a> Tree<'a> {
    fn new(resolved: &'a Resolved) -> Self {
        let mut children: HashMap<&str, Vec<&str>> = HashMap::new();
        for n in &resolved.nodes {
            if let Some(p) = n.parent.as_deref() {
                children.entry(p).or_default().push(n.id.as_str());
            }
        }
        Tree {
            children,
            kind: resolved.nodes.iter().map(|n| (n.id.as_str(), &n.kind)).collect(),
            visible: resolved.view.visible.iter().map(String::as_str).collect(),
            open: resolved.view.open.iter().map(String::as_str).collect(),
        }
    }

    fn shown_children(&self, id: &str) -> Vec<&'a str> {
        self.children
            .get(id)
            .map(|c| c.iter().copied().filter(|c| self.visible.contains(c)).collect())
            .unwrap_or_default()
    }

    fn is_open(&self, id: &str) -> bool {
        self.open.contains(id) && !self.shown_children(id).is_empty()
    }

    fn height(&self, id: &str) -> i64 {
        if matches!(self.kind.get(id), Some(Kind::Function)) {
            return ROW;
        }
        if !self.is_open(id) {
            return MODULE_HEAD + SUMMARY + PAD;
        }
        let kids = self.shown_children(id);
        let inner: i64 = kids.iter().map(|k| self.height(k)).sum::<i64>() + ROW_GAP * (kids.len() as i64 - 1);
        MODULE_HEAD + inner + PAD
    }

    fn place(&self, id: &str, x: i64, y: i64, w: i64, out: &mut Vec<Box>) {
        let h = self.height(id);
        let open = self.is_open(id);
        out.push(Box { id: id.to_owned(), x, y, w, h, open });
        if !open {
            return;
        }
        let mut cy = y + MODULE_HEAD;
        for kid in self.shown_children(id) {
            let (kx, kw) = match self.kind.get(kid) {
                Some(Kind::Module) => (x + INDENT, w - 2 * INDENT),
                _ => (x + PAD, w - 2 * PAD),
            };
            self.place(kid, kx, cy, kw, out);
            cy += self.height(kid) + ROW_GAP;
        }
    }
}

pub fn layout<'a>(resolved: &'a Resolved) -> Layout {
    let tree = Tree::new(resolved);
    let parent: HashMap<&str, Option<&str>> =
        resolved.nodes.iter().map(|n| (n.id.as_str(), n.parent.as_deref())).collect();
    let top = |id: &'a str| top_of(&parent, id);
    let tops: Vec<&str> = resolved.nodes.iter().filter(|n| n.parent.is_none()).map(|n| n.id.as_str()).collect();
    let index: HashMap<&str, usize> = tops.iter().enumerate().map(|(i, t)| (*t, i)).collect();

    // Rank by longest path over the drawn calls lifted to top-level modules, keeping an edge
    // only if it does not close a cycle with those kept before it.
    let mut succ: Vec<Vec<usize>> = vec![Vec::new(); tops.len()];
    let reaches = |succ: &Vec<Vec<usize>>, from: usize, to: usize| {
        let mut stack = vec![from];
        let mut seen = vec![false; succ.len()];
        while let Some(n) = stack.pop() {
            if n == to {
                return true;
            }
            if !std::mem::replace(&mut seen[n], true) {
                stack.extend(succ[n].iter().copied());
            }
        }
        false
    };
    for edge in &resolved.view.edges {
        let (a, b) = (index[top(&edge.from)], index[top(&edge.to)]);
        if a != b && !succ[a].contains(&b) && !reaches(&succ, b, a) {
            succ[a].push(b);
        }
    }
    let mut rank = vec![0usize; tops.len()];
    // A DAG over at most MAX_NODES vertices: relax until stable.
    let mut changed = true;
    while changed {
        changed = false;
        for a in 0..tops.len() {
            for &b in &succ[a] {
                if rank[b] < rank[a] + 1 {
                    rank[b] = rank[a] + 1;
                    changed = true;
                }
            }
        }
    }
    let columns = rank.iter().copied().max().map_or(0, |m| m + 1);
    let mut boxes = Vec::new();
    let mut column_bottom = vec![HEADER; columns.max(1)];
    for (i, t) in tops.iter().enumerate() {
        let c = rank[i];
        let x = MARGIN + c as i64 * (COLUMN + COLUMN_GAP);
        let y = column_bottom[c];
        tree.place(t, x, y, COLUMN, &mut boxes);
        column_bottom[c] = y + tree.height(t) + MODULE_GAP;
    }
    let by_id: HashMap<&str, &Box> = boxes.iter().map(|b| (b.id.as_str(), b)).collect();
    let mut routes = Vec::new();
    let mut lanes: HashMap<i64, i64> = HashMap::new();
    for edge in &resolved.view.edges {
        let (s, t) = (by_id[edge.from.as_str()], by_id[edge.to.as_str()]);
        let (sy, ty) = (s.y + header_mid(&tree, s), t.y + header_mid(&tree, t));
        let points = if t.x > s.x + s.w {
            let gap_left = s.x + s.w;
            let k = lanes.entry(gap_left).or_insert(0);
            let mid = (gap_left + t.x) / 2 + (*k % 5 - 2) * LANE_STEP;
            *k += 1;
            vec![[s.x + s.w, sy], [mid, sy], [mid, ty], [t.x, ty]]
        } else {
            let right = (s.x + s.w).max(t.x + t.w);
            let column_right = MARGIN + ((right - MARGIN) / (COLUMN + COLUMN_GAP)) * (COLUMN + COLUMN_GAP) + COLUMN;
            let k = lanes.entry(-column_right).or_insert(0);
            let lane = column_right + LANE + *k % 8 * LANE_STEP;
            *k += 1;
            vec![[s.x + s.w, sy], [lane, sy], [lane, ty], [t.x + t.w, ty]]
        };
        let points = if points[0][1] == points[3][1] && t.x > s.x + s.w { vec![points[0], points[3]] } else { points };
        routes.push(Route { edge: edge.id.clone(), points });
    }
    let width = MARGIN * 2 + columns.max(1) as i64 * COLUMN + (columns.max(1) as i64 - 1) * COLUMN_GAP + COLUMN_GAP / 2;
    let height = column_bottom.iter().copied().max().unwrap_or(HEADER) - MODULE_GAP + MARGIN;
    Layout { width, height: height.max(HEADER + MARGIN), boxes, routes }
}

/// Where a call attaches to a box, from its top: the middle of a function row, or of a
/// module's header.
fn header_mid(tree: &Tree<'_>, b: &Box) -> i64 {
    match tree.kind.get(b.id.as_str()) {
        Some(Kind::Function) => ROW / 2,
        _ => MODULE_HEAD / 2,
    }
}

/// The top-level module that holds `id`, or `id` itself.
fn top_of<'a>(parent: &HashMap<&'a str, Option<&'a str>>, mut id: &'a str) -> &'a str {
    while let Some(Some(p)) = parent.get(id) {
        id = p;
    }
    id
}
