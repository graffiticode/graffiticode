// SPDX-License-Identifier: MIT

//! Compiles every test program and compares the result with the reviewed snapshot in
//! `expected.json`: the output for a valid program; for an invalid one (`invalid-*`), every
//! error's message, code, category and position. Error text is a product surface, so a change to
//! any message shows up here.
//!
//! After a deliberate change, regenerate and review the diff:
//!
//! ```text
//! UPDATE_EXPECT=1 cargo test --test compile
//! ```

use std::collections::BTreeMap;
use std::path::Path;

use graffiticode_l0000::{Compiler, Identity};
use graffiticode_l0189::L0189;
use serde::Deserialize;
use serde_json::{Value as Json, json};

#[derive(Deserialize)]
struct Case {
    name: String,
    ast: Json,
}

fn cases() -> Vec<Case> {
    serde_json::from_str(include_str!("cases.json")).unwrap()
}

pub async fn compile(ast: &Json, data: &Json) -> Json {
    let compiled = Compiler::new(L0189).compile(ast, data, &json!({}), Identity::default()).await;
    match compiled.result {
        Ok(value) => json!({ "data": value.to_json() }),
        Err(errors) => json!({ "errors": errors }),
    }
}

#[tokio::test]
async fn every_program_compiles_as_reviewed() {
    let path = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/expected.json");
    let mut actual = BTreeMap::new();
    for case in cases() {
        let result = compile(&case.ast, &json!({})).await;
        let failed = result.get("errors").is_some();
        let invalid = case.name.starts_with("invalid-");
        assert_eq!(failed, invalid, "{}: {}", case.name, serde_json::to_string_pretty(&result).unwrap());
        actual.insert(case.name, result);
    }
    let text = serde_json::to_string_pretty(&actual).unwrap() + "\n";
    if std::env::var_os("UPDATE_EXPECT").is_some() {
        std::fs::write(&path, &text).unwrap();
        return;
    }
    let expected: BTreeMap<String, Json> =
        serde_json::from_str(&std::fs::read_to_string(&path).expect("tests/expected.json; run with UPDATE_EXPECT=1"))
            .unwrap();
    let mut differences = Vec::new();
    for (name, result) in &actual {
        match expected.get(name) {
            Some(want) if want == result => {}
            Some(want) => differences.push(format!(
                "{name}\n  expected {}\n  got      {}",
                serde_json::to_string(want).unwrap(),
                serde_json::to_string(result).unwrap()
            )),
            None => differences.push(format!("{name}: no snapshot")),
        }
    }
    for name in expected.keys().filter(|name| !actual.contains_key(*name)) {
        differences.push(format!("{name}: snapshot of a program that no longer exists"));
    }
    assert!(
        differences.is_empty(),
        "{} differ (UPDATE_EXPECT=1 to accept):\n\n{}",
        differences.len(),
        differences.join("\n\n")
    );
}

/// No input, an empty object and an empty upstream envelope all compile exactly as a program
/// alone (design §10); any other upstream data is checked as the view's input, never merged in.
#[tokio::test]
async fn an_empty_input_is_no_input() {
    for case in cases().iter().filter(|c| !c.name.starts_with("invalid-")) {
        let alone = compile(&case.ast, &json!({})).await;
        for input in [json!(null), json!({ "data": {}, "errors": [] })] {
            assert_eq!(alone, compile(&case.ast, &input).await, "{} with {input}", case.name);
        }
        let other = compile(&case.ast, &json!({ "data": { "x": 10, "nodes": [] }, "errors": [] })).await;
        assert_eq!(other["data"], json!(null), "{}: {other}", case.name);
        assert_eq!(other["errors"][0]["code"], json!("bad-input"), "{}: {other}", case.name);
    }
}

/// Identical input compiles to identical bytes.
#[tokio::test]
async fn compiling_is_repeatable() {
    for case in cases() {
        let first = serde_json::to_string(&compile(&case.ast, &json!({})).await).unwrap();
        let second = serde_json::to_string(&compile(&case.ast, &json!({})).await).unwrap();
        assert_eq!(first, second, "{}", case.name);
    }
}

/// The resolved stage (what the TypeScript mirror is compared on) is the compile's output
/// without its layout, and reports exactly the compile's errors.
#[tokio::test]
async fn the_resolved_stage_is_the_compile_without_layout() {
    for case in cases() {
        let full = compile(&case.ast, &json!({})).await;
        match graffiticode_l0189::resolved(&case.ast).await {
            Ok(resolved) => {
                let mut data = full["data"].clone();
                data.as_object_mut().unwrap().remove("layout");
                assert_eq!(resolved, data, "{}", case.name);
            }
            Err(errors) => assert_eq!(json!({ "errors": errors }), full, "{}", case.name),
        }
    }
}

/// A function keeps its id, and its calls their ids and endpoints, when it moves to another
/// module (the brief's change-review rule; the R0 demo's identity check).
#[tokio::test]
async fn a_moved_function_keeps_its_identity() {
    let all = cases();
    let find = |name: &str| all.iter().find(|c| c.name == name).unwrap();
    let before = compile(&find("task-path").ast, &json!({})).await["data"].clone();
    let after = compile(&find("task-path-moved").ast, &json!({})).await["data"].clone();
    let node = |d: &Json, id: &str| d["nodes"].as_array().unwrap().iter().find(|n| n["id"] == id).cloned().unwrap();
    let (b, a) = (node(&before, "save-state"), node(&after, "save-state"));
    assert_eq!(b["parent"], "storage");
    assert_eq!(a["parent"], "store");
    assert_eq!(a["source"], json!({ "path": "packages/api/src/workflow-store.js", "line": 9 }));
    let into = |d: &Json| -> Vec<Json> {
        d["edges"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|e| e["to"] == "save-state" || e["from"] == "save-state")
            .cloned()
            .collect()
    };
    assert_eq!(into(&before), into(&after));
}

/// Every route is an orthogonal polyline that starts on its caller's box and ends on its
/// callee's, and never passes through a top-level module box other than the ones it starts and
/// ends in (layout.rs: the router). Nor does it run along a segment another route uses, except
/// in a `stress-*` program: a random graph at the size cap, more calls than the column gaps
/// have lanes for, kept to hold the router to the rest and to its speed.
#[tokio::test]
async fn routes_go_round_modules_and_apart() {
    for case in cases().iter().filter(|c| !c.name.starts_with("invalid-")) {
        let data = compile(&case.ast, &json!({})).await["data"].clone();
        let layout = &data["layout"];
        let rect = |b: &Json| {
            [b["x"].as_i64().unwrap(), b["y"].as_i64().unwrap(), b["w"].as_i64().unwrap(), b["h"].as_i64().unwrap()]
        };
        let boxes: BTreeMap<String, [i64; 4]> = layout["boxes"]
            .as_array()
            .unwrap()
            .iter()
            .map(|b| (b["id"].as_str().unwrap().to_owned(), rect(b)))
            .collect();
        let parent: BTreeMap<String, Option<String>> = data["nodes"]
            .as_array()
            .unwrap()
            .iter()
            .map(|n| (n["id"].as_str().unwrap().to_owned(), n["parent"].as_str().map(str::to_owned)))
            .collect();
        let top = |mut id: String| {
            while let Some(Some(p)) = parent.get(&id) {
                id = p.clone();
            }
            id
        };
        let tops: Vec<String> = parent.iter().filter(|(_, p)| p.is_none()).map(|(id, _)| id.clone()).collect();
        let edges: BTreeMap<String, (String, String)> = data["view"]["edges"]
            .as_array()
            .unwrap()
            .iter()
            .map(|e| {
                (
                    e["id"].as_str().unwrap().to_owned(),
                    (e["from"].as_str().unwrap().to_owned(), e["to"].as_str().unwrap().to_owned()),
                )
            })
            .collect();
        let mut segments: Vec<(String, [i64; 2], [i64; 2])> = Vec::new();
        let mut ends_of: BTreeMap<String, [i64; 2]> = BTreeMap::new();
        for route in layout["routes"].as_array().unwrap() {
            let id = route["edge"].as_str().unwrap().to_owned();
            let pts: Vec<[i64; 2]> = route["points"]
                .as_array()
                .unwrap()
                .iter()
                .map(|p| [p[0].as_i64().unwrap(), p[1].as_i64().unwrap()])
                .collect();
            ends_of.insert(id.clone(), *pts.last().unwrap());
            let (from, to) = &edges[&id];
            let (s, t) = (boxes[from], boxes[to]);
            let on_side =
                |p: [i64; 2], b: [i64; 4]| (p[0] == b[0] || p[0] == b[0] + b[2]) && p[1] > b[1] && p[1] < b[1] + b[3];
            assert!(on_side(pts[0], s), "{} {id}: starts off its caller", case.name);
            assert!(on_side(*pts.last().unwrap(), t), "{} {id}: ends off its callee", case.name);
            let ends = [top(from.clone()), top(to.clone())];
            for w in pts.windows(2) {
                let (a, b) = (w[0], w[1]);
                assert!(a[0] == b[0] || a[1] == b[1], "{} {id}: diagonal leg {a:?} {b:?}", case.name);
                for m in tops.iter().filter(|m| !ends.contains(m)) {
                    let r = boxes[m];
                    let (x0, x1, y0, y1) = (a[0].min(b[0]), a[0].max(b[0]), a[1].min(b[1]), a[1].max(b[1]));
                    let crosses = x1 > r[0] && x0 < r[0] + r[2] && y1 > r[1] && y0 < r[1] + r[3];
                    assert!(!crosses, "{} {id}: leg {a:?} {b:?} passes through module {m}", case.name);
                }
                segments.push((id.clone(), a, b));
            }
        }
        if case.name.starts_with("stress-") {
            continue;
        }
        for (i, (ea, a0, a1)) in segments.iter().enumerate() {
            for (eb, b0, b1) in &segments[i + 1..] {
                if ea == eb {
                    continue;
                }
                let overlap = if a0[1] == a1[1] && b0[1] == b1[1] && a0[1] == b0[1] {
                    a0[0].max(a1[0]).min(b0[0].max(b1[0])) > a0[0].min(a1[0]).max(b0[0].min(b1[0]))
                } else if a0[0] == a1[0] && b0[0] == b1[0] && a0[0] == b0[0] {
                    a0[1].max(a1[1]).min(b0[1].max(b1[1])) > a0[1].min(a1[1]).max(b0[1].min(b1[1]))
                } else {
                    false
                };
                assert!(
                    !overlap,
                    "{}: {ea} and {eb} run on the same segment ({a0:?}-{a1:?}, {b0:?}-{b1:?})",
                    case.name
                );
                // Two routes meet only by crossing cleanly: never where one ends or turns,
                // where they would read as one line, and never just before an arrowhead.
                let span = |p: [i64; 2], q: [i64; 2], k: usize| (p[k].min(q[k]), p[k].max(q[k]));
                let (ah, bh) = (a0[1] == a1[1], b0[1] == b1[1]);
                let meet = if ah == bh {
                    let (k, line) = if ah { (0, 1) } else { (1, 0) };
                    let ((s0, e0), (s1, e1)) = (span(*a0, *a1, k), span(*b0, *b1, k));
                    (a0[line] == b0[line] && (e0 == s1 || e1 == s0)).then_some(("touch", [0, 0]))
                } else {
                    let ((h0, h1), (v0, v1)) = if ah { ((*a0, *a1), (*b0, *b1)) } else { ((*b0, *b1), (*a0, *a1)) };
                    let ((xs, xe), (ys, ye), x, y) = (span(h0, h1, 0), span(v0, v1, 1), v0[0], h0[1]);
                    if xs < x && x < xe && ys < y && y < ye {
                        Some(("cross", [x, y]))
                    } else if xs <= x && x <= xe && ys <= y && y <= ye {
                        Some(("touch", [x, y]))
                    } else {
                        None
                    }
                };
                match meet {
                    Some(("touch", _)) => {
                        panic!("{}: {ea} and {eb} meet end to end ({a0:?}-{a1:?}, {b0:?}-{b1:?})", case.name)
                    }
                    Some((_, p)) => {
                        for (e, end) in [(ea, ends_of[ea]), (eb, ends_of[eb])] {
                            let d = (end[0] - p[0]).abs() + (end[1] - p[1]).abs();
                            assert!(d >= 30, "{}: a crossing at {p:?} is {d}px before {e}'s arrowhead", case.name);
                        }
                    }
                    None => {}
                }
            }
        }
    }
}

/// A call between two boxes side by side whose headers face each other runs straight.
#[tokio::test]
async fn facing_calls_run_straight() {
    let case = cases().into_iter().find(|c| c.name == "compile-path-moved").unwrap();
    let data = compile(&case.ast, &json!({})).await["data"].clone();
    for edge in ["route->data", "data->lang"] {
        let route = data["layout"]["routes"].as_array().unwrap().iter().find(|r| r["edge"] == edge).unwrap();
        assert_eq!(route["points"].as_array().unwrap().len(), 2, "{edge}: {}", route["points"]);
    }
}
