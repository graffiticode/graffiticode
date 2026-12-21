// SPDX-License-Identifier: MIT

//! What an evaluation really allocates, measured by the allocator rather than by the kernel's own
//! accounting: whatever a small program asks for, the peak stays near the limit. Each program
//! here either is refused or gives its answer; in both cases it is the peak that is checked.
//!
//! One test, because the count is the process's.

use std::alloc::{GlobalAlloc, Layout, System};
use std::sync::atomic::{AtomicUsize, Ordering};

use graffiticode_l0000::{Compiler, Identity, L0000};
use serde_json::{Value as Json, json};

struct Counting;

static NOW: AtomicUsize = AtomicUsize::new(0);
static PEAK: AtomicUsize = AtomicUsize::new(0);

fn grew(bytes: usize) {
    let now = NOW.fetch_add(bytes, Ordering::Relaxed) + bytes;
    PEAK.fetch_max(now, Ordering::Relaxed);
}

unsafe impl GlobalAlloc for Counting {
    unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
        grew(layout.size());
        unsafe { System.alloc(layout) }
    }

    unsafe fn dealloc(&self, at: *mut u8, layout: Layout) {
        NOW.fetch_sub(layout.size(), Ordering::Relaxed);
        unsafe { System.dealloc(at, layout) }
    }

    unsafe fn realloc(&self, at: *mut u8, layout: Layout, size: usize) -> *mut u8 {
        // Both may exist while one is copied to the other.
        grew(size);
        NOW.fetch_sub(layout.size(), Ordering::Relaxed);
        unsafe { System.realloc(at, layout, size) }
    }
}

#[global_allocator]
static ALLOCATOR: Counting = Counting;

const MB: usize = 1024 * 1024;
/// The kernel's `MAX_HELD`.
const LIMIT: usize = 128 * MB;
/// What isn't a value: the state of each node being evaluated, and allocations too small to count.
const BESIDES: usize = 4 * MB;

fn node(tag: &str, elts: Json) -> Json {
    json!({ "tag": tag, "elts": elts })
}

/// A program over nodes every one of these uses: 1 is `a`, 2 is `x`, 3 is 0, 4 is 1, 5 is a
/// million, 6 is a list of a million zeros, 7 is `[a x]`, 8 is `[x]`, 9 is `range 0 1000 1`.
fn program(root: u32, nodes: &[(u32, Json)]) -> Json {
    let mut pool = json!({
        "1": node("IDENT", json!(["a"])), "2": node("IDENT", json!(["x"])),
        "3": node("NUM", json!(["0"])), "4": node("NUM", json!(["1"])), "5": node("NUM", json!(["1000000"])),
        "6": node("JSON", json!([11])), "11": node("STR", json!([format!("[{}0]", "0,".repeat(999_999))])), "7": node("LIST", json!([1, 2])), "8": node("LIST", json!([2])),
        "9": node("RANGE", json!([3, 10, 4])), "10": node("NUM", json!(["1000"])), "root": root,
    });
    for (id, node) in nodes {
        pool[id.to_string()] = node.clone();
    }
    pool
}

fn programs() -> Vec<(&'static str, Json)> {
    let mb = "x".repeat(MB);
    // Each list is made for all its elements before the first is evaluated.
    let mut nested = vec![(20, node("NULL", json!([])))];
    nested.extend((21..180).map(|id| {
        let mut elts = vec![3; 20_000];
        elts[0] = if id == 21 { 20 } else { id - 1 };
        (id, node("LIST", json!(elts)))
    }));
    let records = nested.iter().map(|(id, list)| match list["elts"].as_array() {
        // `{x: {x: …} x: 0 x: 0 …}`
        Some(elts) if *id > 20 => (*id, node("RECORD", json!(vec![1_000 + id; elts.len()]))),
        _ => (*id, list.clone()),
    });
    let mut records: Vec<_> = records.collect();
    records.extend((21..180).map(|id| (1_000 + id, node("BINDING", json!([4, id - 1])))));
    // A sum of lists, the longest left operand held while the rest is evaluated.
    let mut held = vec![(20, node("CONCAT", json!([6, 6])))];
    held.extend((21..40).map(|id| (id, node("CONCAT", json!([6, id - 1])))));
    let mut names = vec![2; 200];
    names[0] = 20;
    vec![
        ("one long range", program(20, &[(20, node("RANGE", json!([3, 5, 4])))])),
        ("one long list", program(6, &[])),
        ("lists within lists", program(179, &nested)),
        ("records within records", program(179, &records)),
        ("operands that wait", program(39, &held)),
        (
            "a function's operands",
            program(
                22,
                &[
                    (20, node("LAMBDA", json!([7, 1]))),
                    (21, node("PAREN", json!([20]))),
                    (22, node("EXPRS", json!([21, 6, 6, 6, 6, 6]))),
                ],
            ),
        ),
        // `<LONG x x x …: …>` applied within itself.
        (
            "long parameter names",
            program(
                24,
                &[
                    (20, node("IDENT", json!([mb]))),
                    (21, node("LIST", json!(vec![20; 5_000]))),
                    (22, node("LAMBDA", json!([21, 3]))),
                    (23, node("LIST", json!([]))),
                    (24, node("APPLY", json!([22, 23]))),
                ],
            ),
        ),
        (
            "a function with many parameters",
            program(
                22,
                &[
                    (20, node("LIST", json!(vec![1; 2_000_000]))),
                    (21, node("LAMBDA", json!([20, 3]))),
                    (22, node("LIST", json!(vec![21; 20]))),
                ],
            ),
        ),
        ("map to long lists", program(21, &[(20, node("LAMBDA", json!([8, 6]))), (21, node("MAP", json!([20, 9])))])),
        // Each result is one element of a list that had a thousand: 144 MB if it kept the room.
        (
            "map to lists cut short",
            program(
                28,
                &[
                    (20, node("STR", json!(["v"]))),
                    (21, node("SET_VAR", json!([20, 9]))),
                    (22, node("GET_VAR", json!([20]))),
                    (23, node("TAKE", json!([4, 22]))),
                    (24, node("LAMBDA", json!([8, 23]))),
                    (25, node("NUM", json!(["2000"]))),
                    (26, node("RANGE", json!([3, 25, 4]))),
                    (27, node("MAP", json!([24, 26]))),
                    (28, node("EXPRS", json!([21, 27]))),
                ],
            ),
        ),
        (
            "map within map",
            program(
                23,
                &[
                    (20, node("LAMBDA", json!([8, 9]))),
                    (21, node("MAP", json!([20, 9]))),
                    (22, node("LAMBDA", json!([8, 21]))),
                    (23, node("MAP", json!([22, 9]))),
                ],
            ),
        ),
        (
            "filter a list of long lists",
            program(
                23,
                &[
                    (20, node("LIST", json!([6]))),
                    (21, node("LAMBDA", json!([8, 4]))),
                    (22, node("FILTER", json!([21, 20]))),
                    (23, node("LIST", json!([22, 22]))),
                ],
            ),
        ),
        (
            "double a list",
            program(
                23,
                &[
                    (20, node("CONCAT", json!([1, 1]))),
                    (21, node("LAMBDA", json!([7, 20]))),
                    (22, node("LIST", json!([3]))),
                    (23, node("REDUCE", json!([21, 22, 9]))),
                ],
            ),
        ),
        (
            "double some text",
            program(
                23,
                &[
                    (20, node("CONCAT", json!([1, 1]))),
                    (21, node("LAMBDA", json!([7, 20]))),
                    (22, node("STR", json!(["abc"]))),
                    (23, node("REDUCE", json!([21, 22, 9]))),
                ],
            ),
        ),
        // Each turn quotes the quotes of the last.
        (
            "quote quotes",
            program(
                24,
                &[
                    (20, node("LIST", json!([1]))),
                    (21, node("STR_OF", json!([20]))),
                    (22, node("LAMBDA", json!([7, 21]))),
                    (23, node("STR", json!(["\u{1}"]))),
                    (24, node("REDUCE", json!([22, 23, 9]))),
                ],
            ),
        ),
        ("text of a long list", program(20, &[(20, node("STR_OF", json!([6])))])),
        (
            "a long list as a key",
            program(21, &[(20, node("BINDING", json!([6, 6]))), (21, node("RECORD", json!([20])))]),
        ),
        (
            "a long list as a variable's name",
            program(21, &[(20, node("SET_VAR", json!([6, 6]))), (21, node("EXPRS", json!([20, 20])))]),
        ),
        (
            "variables",
            program(20, &{
                let mut nodes = vec![(20, node("EXPRS", json!((100..400).map(|i| 1_000 + i).collect::<Vec<_>>())))];
                nodes.push((21, node("STR", json!([mb]))));
                for i in 100..400 {
                    nodes.push((i, node("STR", json!([format!("v{i}")]))));
                    nodes.push((1_000 + i, node("SET_VAR", json!([i, 21]))));
                }
                nodes
            }),
        ),
        (
            "JSON of small values",
            program(
                21,
                &[(20, node("STR", json!([format!("[{}0]", "0,".repeat(2 * MB))]))), (21, node("JSON", json!([20])))],
            ),
        ),
        (
            "JSON of small lists",
            program(
                21,
                &[(20, node("STR", json!([format!("[{}0]", "[0],".repeat(MB))]))), (21, node("JSON", json!([20])))],
            ),
        ),
        (
            "bind a value many times",
            program(
                24,
                &[
                    (20, node("BINDING", json!([25, 1]))),
                    (21, node("RECORD", json!(vec![20; 1_000]))),
                    (22, node("OF", json!([21, 3]))),
                    (25, node("TAG", json!(["k"]))),
                    (26, node("BINDING", json!([25, 27]))),
                    (23, node("RECORD", json!([26]))),
                    (24, node("CASE", json!([23, 22]))),
                    (27, node("STR", json!([mb]))),
                ],
            ),
        ),
        ("add to a long list", program(21, &[(20, node("APPEND", json!([3, 6]))), (21, node("CONS", json!([3, 20])))])),
        (
            "the rest of a long list",
            program(
                22,
                &[
                    (20, node("TL", json!([6]))),
                    (21, node("DROP", json!([4, 20]))),
                    (22, node("LIST", json!([21, 21]))),
                ],
            ),
        ),
        (
            "errors that quote long text",
            program(
                24,
                &[
                    (20, node("STR", json!([mb]))),
                    (21, node("ADD", json!([20, 20]))),
                    (22, node("SUB", json!([20, 20]))),
                    (23, node("LIST", json!([21, 22]))),
                    (24, node("LIST", json!(vec![23; 2_000]))),
                ],
            ),
        ),
    ]
}

/// The most allocated at once while this compiles, and how it ends.
async fn peak(code: &Json) -> (usize, String) {
    let before = NOW.load(Ordering::Relaxed);
    PEAK.store(before, Ordering::Relaxed);
    let compiled = Compiler::new(L0000).compile(code, &json!({}), &json!({}), Identity::default()).await;
    let outcome = match &compiled.result {
        Ok(_) => "compiled".to_owned(),
        Err(errors) => errors[errors.len() - 1].message.chars().take(60).collect(),
    };
    (PEAK.load(Ordering::Relaxed) - before, outcome)
}

#[tokio::test]
async fn the_peak_stays_near_the_limit() {
    let mut over = Vec::new();
    for (name, code) in programs() {
        let (used, outcome) = peak(&code).await;
        // The same program with nothing to evaluate: what reading it takes.
        let mut idle = code;
        idle["root"] = json!(3);
        let (own, _) = peak(&idle).await;
        println!("{name}: {} MB, its program {} MB: {outcome}", used / MB, own / MB);
        if used > LIMIT + own + BESIDES {
            over.push(format!("{name}: {} MB", used / MB));
        }
    }
    assert!(over.is_empty(), "{over:#?}");
}
