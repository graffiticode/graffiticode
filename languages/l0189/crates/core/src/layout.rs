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
//! - A call leaves the right side of its caller and enters the left side of a callee further
//!   right, or the right side of one in the same column or to the left. The calls on one side of
//!   one box get their own ports, spread across its row (or a module's header) in the order of
//!   their other ends' heights. A call to a box further right takes one height at both ends where
//!   it can (`PORT_GAP`), so it runs straight.
//! - Between its ports a call runs on a grid of orthogonal lines that keep a clearance (`CLEAR`)
//!   from every top-level module box: the lines round each box, lanes across each column gap and
//!   right of the last column, and lanes below everything. It never passes through a module it
//!   doesn't start or end in. Calls are routed shortest first (declaration order on ties), each
//!   along its cheapest path: length, plus `BEND` per bend, `SHARE` per pixel per earlier route
//!   on the same segment, `CROSS` per earlier route crossed, `TOUCH` per earlier route met at one
//!   of its ends or corners, and, for a vertical run in a gap, its length times its distance from
//!   the gap's middle over `CENTER_DIV`.

use std::collections::{BTreeMap, HashMap};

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
pub const LANE_STEP: i64 = 10;
/// The clearance a route keeps from every top-level module box.
pub const CLEAR: i64 = 10;
/// How far a box's first and last port sit inside its band's ends.
pub const PORT_INSET: i64 = 8;
/// Lanes below the lowest box, for routes that go round underneath.
pub const BOTTOM_LANES: i64 = 3;
/// Route costs, in pixels: a bend, each pixel run on a segment an earlier route uses (per
/// route already there), and crossing an earlier route.
pub const BEND: i64 = 30;
pub const SHARE: i64 = 6;
pub const CROSS: i64 = 24;
/// Meeting an earlier route at one of its ends or corners, where the two would read as one
/// line: dearer than crossing it.
pub const TOUCH: i64 = 60;
/// A vertical run in a gap costs its length times its distance from the gap's middle, over
/// this: enough to settle ties, so runs gather mid-gap and crossings fall away from arrowheads.
pub const CENTER_DIV: i64 = 1000;
/// The least distance between two ports on one side of a box, when a port moves so that a
/// call can run straight.
pub const PORT_GAP: i64 = 6;

#[derive(Clone, Debug, Serialize, PartialEq)]
pub struct Box {
    pub id: String,
    pub x: i64,
    pub y: i64,
    pub w: i64,
    pub h: i64,
    /// Whether a module shows its children; a function is never open.
    pub open: bool,
    /// Whether a top-level module sits where the input pinned it (design §9, §10).
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub pinned: bool,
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
        out.push(Box { id: id.to_owned(), x, y, w, h, open, pinned: false });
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

/// Two rectangles `[x, y, w, h]` overlap, or come within `gap` of each other.
fn near(a: [i64; 4], b: [i64; 4], gap: i64) -> bool {
    a[0] < b[0] + b[2] + gap && b[0] < a[0] + a[2] + gap && a[1] < b[1] + b[3] + gap && b[1] < a[1] + a[3] + gap
}

pub fn layout<'a>(resolved: &'a Resolved, pins: &BTreeMap<String, [i64; 2]>) -> Layout {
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
    // Pinned top-level modules first, where the input put them, contents and all; overlapping
    // pins keep both positions (the later module drawn over the earlier).
    let mut pinned: Vec<[i64; 4]> = Vec::new();
    for t in &tops {
        if let Some(&[x, y]) = pins.get(*t) {
            let first = boxes.len();
            tree.place(t, x, y, COLUMN, &mut boxes);
            boxes[first].pinned = true;
            pinned.push([x, y, COLUMN, tree.height(t)]);
        }
    }
    // Then the others in their columns, each moved down past any pinned box it would overlap.
    let mut column_bottom = vec![HEADER; columns.max(1)];
    for (i, t) in tops.iter().enumerate() {
        if pins.contains_key(*t) {
            continue;
        }
        let c = rank[i];
        let x = MARGIN + c as i64 * (COLUMN + COLUMN_GAP);
        let h = tree.height(t);
        let mut y = column_bottom[c];
        while let Some(p) =
            pinned.iter().filter(|p| near([x, y, COLUMN, h], **p, MODULE_GAP)).map(|p| p[1] + p[3]).max()
        {
            y = p + MODULE_GAP;
        }
        tree.place(t, x, y, COLUMN, &mut boxes);
        column_bottom[c] = y + h + MODULE_GAP;
    }
    // Boxes in declaration order, as without pins.
    let order: HashMap<&str, usize> = resolved.nodes.iter().enumerate().map(|(i, n)| (n.id.as_str(), i)).collect();
    boxes.sort_by_key(|b| order[b.id.as_str()]);
    let by_id: HashMap<&str, &Box> = boxes.iter().map(|b| (b.id.as_str(), b)).collect();
    let top_boxes: Vec<&Box> = tops.iter().map(|t| by_id[t]).collect();
    let routes = route_calls(resolved, &tree, &by_id, &top_boxes, &top, columns.max(1));
    let width = MARGIN * 2 + columns.max(1) as i64 * COLUMN + (columns.max(1) as i64 - 1) * COLUMN_GAP + COLUMN_GAP / 2;
    let height = column_bottom.iter().copied().max().unwrap_or(HEADER) - MODULE_GAP + MARGIN;
    let lowest = routes.iter().flat_map(|r| r.points.iter().map(|p| p[1])).max().unwrap_or(0);
    let height = height.max(lowest + MARGIN / 2);
    // Pinned boxes, and routes round them, can lie anywhere: the frame covers them all.
    let right = pinned.iter().map(|p| p[0] + p[2] + MARGIN).max().unwrap_or(0);
    let rightmost = routes.iter().flat_map(|r| r.points.iter().map(|p| p[0])).max().unwrap_or(0);
    let width = width.max(right).max(rightmost + MARGIN / 2);
    let height = height.max(pinned.iter().map(|p| p[1] + p[3] + MARGIN).max().unwrap_or(0));
    Layout { width, height: height.max(HEADER + MARGIN), boxes, routes }
}

#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Debug)]
enum Dir {
    East,
    West,
    North,
    South,
}

/// The side of a box a call attaches to.
#[derive(Clone, Copy, PartialEq, Eq, Hash)]
enum Side {
    Left,
    Right,
}

/// Routes every drawn call round the top-level module boxes (see the module comment).
fn route_calls<'a>(
    resolved: &'a Resolved,
    tree: &Tree<'a>,
    by_id: &HashMap<&str, &Box>,
    top_boxes: &[&Box],
    top: &dyn Fn(&'a str) -> &'a str,
    columns: usize,
) -> Vec<Route> {
    let edges = &resolved.view.edges;
    // Which side of its callee each call enters: the left when the callee is further right,
    // otherwise the right.
    let rightward: Vec<bool> = edges
        .iter()
        .map(|e| {
            let (s, t) = (by_id[e.from.as_str()], by_id[e.to.as_str()]);
            t.x > s.x + s.w
        })
        .collect();

    // Ports: the calls on one side of one box share its band, spread in the order of the
    // other end's height, so calls leave and arrive apart and cross as little as they can.
    // (box, side) -> (the other end's y, the call, whether this end is its caller).
    type Ends<'e> = HashMap<(&'e str, Side), Vec<(i64, usize, bool)>>;
    let mut ends: Ends = HashMap::new();
    for (i, e) in edges.iter().enumerate() {
        let (s, t) = (by_id[e.from.as_str()], by_id[e.to.as_str()]);
        ends.entry((e.from.as_str(), Side::Right)).or_default().push((t.y, i, true));
        let side = if rightward[i] { Side::Left } else { Side::Right };
        ends.entry((e.to.as_str(), side)).or_default().push((s.y, i, false));
    }
    let mut port: HashMap<(usize, bool), i64> = HashMap::new();
    for ((id, _), list) in &mut ends {
        list.sort();
        let b = by_id[id];
        let (lo, hi) = band(tree, b);
        let n = list.len() as i64;
        for (k, &(_, i, from)) in list.iter().enumerate() {
            port.insert((i, from), lo + (hi - lo) * (k as i64 + 1) / (n + 1));
        }
    }
    // A call to a box further right can often run straight: then both its ends take one height.
    // The end on the side with fewer ports moves to the other's height (the callee's on ties),
    // if that height is inside its band, keeps the side's order and stays `PORT_GAP` from the
    // side's other ports. In declaration order.
    for (i, e) in edges.iter().enumerate() {
        if !rightward[i] {
            continue;
        }
        let (sy, ty) = (port[&(i, true)], port[&(i, false)]);
        if sy == ty {
            continue;
        }
        let from_side = (e.from.as_str(), Side::Right);
        let to_side = (e.to.as_str(), Side::Left);
        let (mv, keep, side) = if ends[&from_side].len() < ends[&to_side].len() {
            ((i, true), ty, from_side)
        } else {
            ((i, false), sy, to_side)
        };
        let (lo, hi) = band(tree, by_id[side.0]);
        if keep < lo || keep > hi {
            continue;
        }
        let ok = ends[&side].iter().all(|&(_, j, from)| {
            if (j, from) == mv {
                return true;
            }
            let other = port[&(j, from)];
            let before = other < port[&mv];
            (other - keep).abs() >= PORT_GAP && before == (other < keep)
        });
        if ok {
            port.insert(mv, keep);
        }
    }

    // The grid the routes run on: the lines at a clearance round every top-level box, lanes
    // across each column gap and right of the last column, and lanes below everything.
    let obstacles: Vec<[i64; 4]> =
        top_boxes.iter().map(|b| [b.x - CLEAR, b.y - CLEAR, b.x + b.w + CLEAR, b.y + b.h + CLEAR]).collect();
    let mut xs: Vec<i64> = Vec::new();
    let mut ys: Vec<i64> = Vec::new();
    for o in &obstacles {
        xs.extend([o[0], o[2]]);
        ys.extend([o[1], o[3]]);
    }
    for c in 0..columns {
        let right = MARGIN + c as i64 * (COLUMN + COLUMN_GAP) + COLUMN;
        let limit = if c + 1 < columns { right + COLUMN_GAP - CLEAR } else { right + COLUMN_GAP / 2 + MARGIN / 2 };
        let mut x = right + CLEAR;
        while x <= limit {
            xs.push(x);
            x += LANE_STEP;
        }
    }
    let bottom = obstacles.iter().map(|o| o[3]).max().unwrap_or(HEADER);
    for k in 0..BOTTOM_LANES {
        ys.push(bottom + k * LANE_STEP);
    }
    xs.sort_unstable();
    xs.dedup();
    // Each lane's distance from the middle of its gap (the gap right of the last column runs to
    // the lanes' end); none inside a column.
    let bias: Vec<i64> = xs
        .iter()
        .map(|&x| {
            (0..columns)
                .find_map(|c| {
                    let right = MARGIN + c as i64 * (COLUMN + COLUMN_GAP) + COLUMN;
                    let end = if c + 1 < columns { right + COLUMN_GAP } else { right + COLUMN_GAP / 2 + MARGIN / 2 };
                    (x >= right && x <= end).then(|| (x - (right + end) / 2).abs())
                })
                .unwrap_or(0)
        })
        .collect();

    let mut used = Usage::default();
    let mut routes: Vec<Option<Route>> = vec![None; edges.len()];
    // Shorter calls first, so the long ones go round them; ties in declaration order.
    let mut order: Vec<usize> = (0..edges.len()).collect();
    let span = |i: usize| {
        let (s, t) = (by_id[edges[i].from.as_str()], by_id[edges[i].to.as_str()]);
        (s.x - t.x).abs() + (s.y - t.y).abs()
    };
    order.sort_by_key(|&i| (span(i), i));
    for i in order {
        let e = &edges[i];
        let (s, t) = (by_id[e.from.as_str()], by_id[e.to.as_str()]);
        let (st, tt) = (by_id[top(&e.from)], by_id[top(&e.to)]);
        let (sy, ty) = (port[&(i, true)], port[&(i, false)]);
        let start = [st.x + st.w + CLEAR, sy];
        let (goal, arrive, enter) = if rightward[i] {
            ([tt.x - CLEAR, ty], Dir::East, [t.x, ty])
        } else {
            ([tt.x + tt.w + CLEAR, ty], Dir::West, [t.x + t.w, ty])
        };
        let mut yl = ys.clone();
        yl.extend([sy, ty]);
        yl.sort_unstable();
        yl.dedup();
        let path = shortest(&xs, &bias, &yl, &obstacles, &used, start, goal, arrive)
            .unwrap_or_else(|| vec![start, [start[0], goal[1]], goal]);
        used.add(&path);
        let mut points = vec![[s.x + s.w, sy]];
        points.extend(path);
        points.push(enter);
        routes[i] = Some(Route { edge: e.id.clone(), points: corners(points) });
    }
    routes.into_iter().map(|r| r.expect("every call is routed")).collect()
}

/// The band of a box's side that calls attach to: the middle of a function row, or of a
/// module's header.
fn band(tree: &Tree<'_>, b: &Box) -> (i64, i64) {
    match tree.kind.get(b.id.as_str()) {
        Some(Kind::Function) => (b.y + PORT_INSET, b.y + ROW - PORT_INSET),
        _ => (b.y + PORT_INSET, b.y + MODULE_HEAD - PORT_INSET),
    }
}

/// The segments earlier routes use, by line, so a later one runs beside them rather than on
/// them, and crosses as few as it can.
#[derive(Default)]
struct Usage {
    /// y -> the x intervals routed along it.
    horizontal: HashMap<i64, Vec<(i64, i64)>>,
    /// x -> the y intervals routed along it.
    vertical: HashMap<i64, Vec<(i64, i64)>>,
}

impl Usage {
    /// Records a route by its straight runs, so a crossing anywhere along a run counts, and the
    /// runs' ends are the route's real ends and corners.
    fn add(&mut self, path: &[[i64; 2]]) {
        let path = corners(path.to_vec());
        for w in path.windows(2) {
            let ([x0, y0], [x1, y1]) = (w[0], w[1]);
            if y0 == y1 {
                self.horizontal.entry(y0).or_default().push((x0.min(x1), x0.max(x1)));
            } else {
                self.vertical.entry(x0).or_default().push((y0.min(y1), y0.max(y1)));
            }
        }
    }

    /// How many pixels of the leg a to b earlier routes already run on, counted per route.
    fn shared(&self, a: [i64; 2], b: [i64; 2]) -> i64 {
        let (line, lo, hi) = if a[1] == b[1] {
            (self.horizontal.get(&a[1]), a[0].min(b[0]), a[0].max(b[0]))
        } else {
            (self.vertical.get(&a[0]), a[1].min(b[1]), a[1].max(b[1]))
        };
        line.map_or(0, |v| v.iter().map(|&(s, e)| (e.min(hi) - s.max(lo)).max(0)).sum())
    }

    /// How many earlier routes run across point p perpendicular to a leg in this direction.
    fn crossing(&self, p: [i64; 2], horizontal: bool) -> i64 {
        let (line, at) = if horizontal { (self.vertical.get(&p[0]), p[1]) } else { (self.horizontal.get(&p[1]), p[0]) };
        line.map_or(0, |v| v.iter().filter(|&&(s, e)| at > s && at < e).count() as i64)
    }

    /// How many earlier runs end at point p (a route's end or corner), on either line through it.
    fn touching(&self, p: [i64; 2]) -> i64 {
        let ends = |line: Option<&Vec<(i64, i64)>>, at: i64| {
            line.map_or(0, |v| v.iter().filter(|&&(s, e)| s == at || e == at).count() as i64)
        };
        ends(self.horizontal.get(&p[1]), p[0]) + ends(self.vertical.get(&p[0]), p[1])
    }
}

/// The cheapest orthogonal path on the grid from `start` (leaving eastward) to `goal`
/// (arriving moving `arrive`), never through an obstacle's interior: length, plus a cost for
/// each bend, for running on a segment an earlier route uses, and for crossing one.
/// Deterministic: ties go to the lower grid index.
#[allow(clippy::too_many_arguments)]
fn shortest(
    xs: &[i64],
    bias: &[i64],
    ys: &[i64],
    obstacles: &[[i64; 4]],
    used: &Usage,
    start: [i64; 2],
    goal: [i64; 2],
    arrive: Dir,
) -> Option<Vec<[i64; 2]>> {
    use std::cmp::Reverse;
    use std::collections::BinaryHeap;
    let ix = |x: i64| xs.binary_search(&x).ok();
    let iy = |y: i64| ys.binary_search(&y).ok();
    let (sx, sy) = (ix(start[0])?, iy(start[1])?);
    let (gx, gy) = (ix(goal[0])?, iy(goal[1])?);
    let inside = |x: i64, y: i64| obstacles.iter().any(|o| x > o[0] && x < o[2] && y > o[1] && y < o[3]);
    let (w, h) = (xs.len(), ys.len());
    // Which grid points, and which legs east and south of each, lie inside an obstacle,
    // decided once per route rather than on every step.
    // So are the earlier routes each leg runs on and each point crosses.
    let mut node_in = vec![false; w * h];
    let mut east_in = vec![false; w * h];
    let mut south_in = vec![false; w * h];
    let mut east_shared = vec![0i64; w * h];
    let mut south_shared = vec![0i64; w * h];
    let mut across_h = vec![0i64; w * h];
    let mut across_v = vec![0i64; w * h];
    let mut touch = vec![0i64; w * h];
    for y in 0..h {
        for x in 0..w {
            let c = y * w + x;
            let p = [xs[x], ys[y]];
            node_in[c] = inside(p[0], p[1]);
            across_h[c] = used.crossing(p, true);
            across_v[c] = used.crossing(p, false);
            touch[c] = used.touching(p);
            if x + 1 < w {
                east_in[c] = inside((xs[x] + xs[x + 1]) / 2, ys[y]);
                east_shared[c] = used.shared(p, [xs[x + 1], ys[y]]);
            }
            if y + 1 < h {
                south_in[c] = inside(xs[x], (ys[y] + ys[y + 1]) / 2);
                south_shared[c] = used.shared(p, [xs[x], ys[y + 1]]);
            }
        }
    }
    let dirs = [Dir::East, Dir::West, Dir::North, Dir::South];
    let di = |d: Dir| d as usize;
    let state = |x: usize, y: usize, d: Dir| (y * w + x) * 4 + di(d);
    let mut best = vec![i64::MAX; w * h * 4];
    let mut prev: Vec<Option<usize>> = vec![None; w * h * 4];
    // A*: the distance left is a lower bound on the cost left, since every leg costs at
    // least its length.
    let remaining = |x: usize, y: usize| (xs[x] - goal[0]).abs() + (ys[y] - goal[1]).abs();
    let mut heap = BinaryHeap::new();
    let s0 = state(sx, sy, Dir::East);
    best[s0] = 0;
    heap.push(Reverse((remaining(sx, sy), s0)));
    let mut found: Option<(i64, usize)> = None;
    while let Some(Reverse((priority, s))) = heap.pop() {
        if let Some((f, _)) = found
            && priority >= f
        {
            break;
        }
        let cost = best[s];
        if priority > cost + remaining((s / 4) % w, (s / 4) / w) {
            continue;
        }
        let (cell, d) = (s / 4, dirs[s % 4]);
        let (x, y) = (cell % w, cell / w);
        if (x, y) == (gx, gy) {
            let total = cost + if d == arrive { 0 } else { BEND };
            if found.is_none_or(|(f, _)| total < f) {
                found = Some((total, s));
            }
        }
        for nd in dirs {
            let (nx, ny) = match nd {
                Dir::East if x + 1 < w => (x + 1, y),
                Dir::West if x > 0 => (x - 1, y),
                Dir::South if y + 1 < h => (x, y + 1),
                Dir::North if y > 0 => (x, y - 1),
                _ => continue,
            };
            let (leg_in, shared) = match nd {
                Dir::East => (east_in[y * w + x], east_shared[y * w + x]),
                Dir::West => (east_in[ny * w + nx], east_shared[ny * w + nx]),
                Dir::South => (south_in[y * w + x], south_shared[y * w + x]),
                Dir::North => (south_in[ny * w + nx], south_shared[ny * w + nx]),
            };
            if leg_in || node_in[ny * w + nx] {
                continue;
            }
            let (a, b) = ([xs[x], ys[y]], [xs[nx], ys[ny]]);
            let len = (b[0] - a[0]).abs() + (b[1] - a[1]).abs();
            let horizontal = matches!(nd, Dir::East | Dir::West);
            let across = if horizontal { across_h[ny * w + nx] } else { across_v[ny * w + nx] };
            let mut step = len + SHARE * shared + CROSS * across + TOUCH * touch[ny * w + nx];
            if !horizontal {
                step += len * bias[x] / CENTER_DIV;
            }
            if nd != d {
                step += BEND;
            }
            let ns = state(nx, ny, nd);
            if cost + step < best[ns] {
                best[ns] = cost + step;
                prev[ns] = Some(s);
                heap.push(Reverse((cost + step + remaining(nx, ny), ns)));
            }
        }
    }
    let (_, mut s) = found?;
    let mut path = vec![[xs[(s / 4) % w], ys[(s / 4) / w]]];
    while let Some(p) = prev[s] {
        s = p;
        path.push([xs[(s / 4) % w], ys[(s / 4) / w]]);
    }
    path.reverse();
    Some(path)
}

/// The polyline's corners only: repeated points and points along a straight run are dropped.
fn corners(points: Vec<[i64; 2]>) -> Vec<[i64; 2]> {
    let mut out: Vec<[i64; 2]> = Vec::new();
    for p in points {
        if out.last() == Some(&p) {
            continue;
        }
        if out.len() >= 2 {
            let (a, b) = (out[out.len() - 2], out[out.len() - 1]);
            if (a[0] == b[0] && b[0] == p[0]) || (a[1] == b[1] && b[1] == p[1]) {
                out.pop();
            }
        }
        out.push(p);
    }
    out
}

/// The top-level module that holds `id`, or `id` itself.
fn top_of<'a>(parent: &HashMap<&'a str, Option<&'a str>>, mut id: &'a str) -> &'a str {
    while let Some(Some(p)) = parent.get(id) {
        id = p;
    }
    id
}
