// SPDX-License-Identifier: MIT

//! Compiles each case in `inputs.json`, a test program with an input (design §10–§11), and
//! compares the result with the reviewed snapshot in `expected-inputs.json`. A case names its
//! program, its input, and optionally a `baseline` program, whose compiled source graph becomes
//! the input's `baseline` (as the app passes it: task id, snapshot, nodes and calls, before view
//! filtering).
//!
//! ```text
//! UPDATE_EXPECT=1 cargo test --test inputs
//! ```

use std::collections::BTreeMap;
use std::path::Path;

use graffiticode_l0000::{Compiler, Identity};
use graffiticode_l0189::L0189;
use serde::Deserialize;
use serde_json::{Value as Json, json};

#[derive(Deserialize)]
struct Program {
    name: String,
    ast: Json,
}

#[derive(Deserialize)]
pub struct InputCase {
    pub name: String,
    pub program: String,
    #[serde(default)]
    pub input: Option<Json>,
    #[serde(default)]
    pub baseline: Option<String>,
}

fn programs() -> BTreeMap<String, Json> {
    let list: Vec<Program> = serde_json::from_str(include_str!("cases.json")).unwrap();
    list.into_iter().map(|p| (p.name, p.ast)).collect()
}

async fn compile(ast: &Json, data: &Json) -> Json {
    let compiled = Compiler::new(L0189).compile(ast, data, &json!({}), Identity::default()).await;
    match compiled.result {
        Ok(value) => json!({ "data": value.to_json() }),
        Err(errors) => json!({ "errors": errors }),
    }
}

/// The input a case describes, with its baseline program's source graph filled in.
async fn input_of(case: &InputCase, programs: &BTreeMap<String, Json>) -> Json {
    let mut input = case.input.clone().unwrap_or_else(|| json!({}));
    if let Some(name) = &case.baseline {
        let data = compile(&programs[name], &json!({})).await["data"].clone();
        input["baseline"] = json!({
            "taskId": format!("task:{name}"),
            "snapshot": data["snapshot"],
            "nodes": data["nodes"],
            "edges": data["edges"],
        });
    }
    input
}

#[tokio::test]
async fn every_input_compiles_as_reviewed() {
    let path = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/expected-inputs.json");
    let programs = programs();
    let cases: Vec<InputCase> = serde_json::from_str(include_str!("inputs.json")).unwrap();
    let mut actual = BTreeMap::new();
    for case in &cases {
        let input = input_of(case, &programs).await;
        let result = compile(&programs[&case.program], &input).await;
        let failed = result.get("errors").is_some();
        let invalid = case.name.starts_with("bad-");
        assert_eq!(failed, invalid, "{}: {}", case.name, serde_json::to_string_pretty(&result).unwrap());
        actual.insert(case.name.clone(), result);
    }
    let text = serde_json::to_string_pretty(&actual).unwrap() + "\n";
    if std::env::var_os("UPDATE_EXPECT").is_some() {
        std::fs::write(&path, &text).unwrap();
        return;
    }
    let expected: BTreeMap<String, Json> = serde_json::from_str(
        &std::fs::read_to_string(&path).expect("tests/expected-inputs.json; run with UPDATE_EXPECT=1"),
    )
    .unwrap();
    assert_eq!(expected.len(), actual.len(), "cases added or removed (UPDATE_EXPECT=1 to accept)");
    for (name, result) in &actual {
        assert_eq!(expected.get(name), Some(result), "{name} differs (UPDATE_EXPECT=1 to accept)");
    }
}

/// The rules of §10–§11 that hold for every case, checked directly rather than only through the
/// snapshot.
#[tokio::test]
async fn input_rules_hold() {
    let programs = programs();
    let cases: Vec<InputCase> = serde_json::from_str(include_str!("inputs.json")).unwrap();
    for case in cases.iter().filter(|c| !c.name.starts_with("bad-")) {
        let input = input_of(case, &programs).await;
        let data = compile(&programs[&case.program], &input).await["data"].clone();
        let alone = compile(&programs[&case.program], &json!({})).await["data"].clone();
        // The source graph and snapshot never change with the input.
        for field in ["snapshot", "nodes", "edges", "scope"] {
            assert_eq!(data[field], alone[field], "{}: {field}", case.name);
        }
        if case.input.as_ref().is_some_and(|i| i.as_object().is_some_and(|o| o.is_empty())) && case.baseline.is_none() {
            // An empty input is no input: the R0 output, with no new fields.
            assert_eq!(data, alone, "{}", case.name);
            continue;
        }
        assert_eq!(data["view"]["id"], json!("default"), "{}", case.name);
        // A view filter never shows as a removal: comparing a program with itself gives none.
        if case.baseline.as_deref() == Some(case.program.as_str()) {
            assert_eq!(data["changes"], json!([]), "{}", case.name);
        }
        assert_eq!(data["changes"].is_array(), input.get("baseline").is_some(), "{}", case.name);
    }
}

fn rect(b: &Json) -> [i64; 4] {
    [b["x"].as_i64().unwrap(), b["y"].as_i64().unwrap(), b["w"].as_i64().unwrap(), b["h"].as_i64().unwrap()]
}

fn overlap(a: [i64; 4], b: [i64; 4]) -> bool {
    a[0] < b[0] + b[2] && b[0] < a[0] + a[2] && a[1] < b[1] + b[3] && b[1] < a[1] + a[3]
}

/// With pins (design §9–§10): a pinned module sits at its pin with its contents; the others land
/// clear of every pinned box; routes leave and enter their final boxes and go round unrelated
/// ones; the frame covers everything.
#[tokio::test]
async fn pinned_layouts_hold() {
    let programs = programs();
    let cases: Vec<InputCase> = serde_json::from_str(include_str!("inputs.json")).unwrap();
    let mut checked = 0;
    for case in cases.iter().filter(|c| !c.name.starts_with("bad-")) {
        let input = input_of(case, &programs).await;
        let Some(pins) = input.get("pins").and_then(Json::as_object).cloned() else { continue };
        let data = compile(&programs[&case.program], &input).await["data"].clone();
        let mut unpinned_input = input.clone();
        unpinned_input.as_object_mut().unwrap().remove("pins");
        let free = compile(&programs[&case.program], &unpinned_input).await["data"].clone();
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
        let boxes: BTreeMap<String, Json> = data["layout"]["boxes"]
            .as_array()
            .unwrap()
            .iter()
            .map(|b| (b["id"].as_str().unwrap().to_owned(), b.clone()))
            .collect();
        let free_boxes: BTreeMap<String, Json> = free["layout"]["boxes"]
            .as_array()
            .unwrap()
            .iter()
            .map(|b| (b["id"].as_str().unwrap().to_owned(), b.clone()))
            .collect();
        // Same boxes, in declaration order.
        let ids =
            |d: &Json| d["layout"]["boxes"].as_array().unwrap().iter().map(|b| b["id"].clone()).collect::<Vec<_>>();
        assert_eq!(ids(&data), ids(&free), "{}", case.name);
        let tops: Vec<String> = parent.iter().filter(|(_, p)| p.is_none()).map(|(id, _)| id.clone()).collect();
        let pinned: Vec<&String> = tops.iter().filter(|t| pins.contains_key(*t)).collect();
        for t in &tops {
            let b = &boxes[t];
            assert_eq!(b["pinned"].as_bool().unwrap_or(false), pins.contains_key(t), "{} {t}", case.name);
        }
        for t in &pinned {
            let pin = &pins[*t];
            let want = |i: usize| (pin[i].as_f64().unwrap().round() as i64).max(10);
            let b = rect(&boxes[*t]);
            assert_eq!([b[0], b[1]], [want(0), want(1)], "{}: {t} not at its pin", case.name);
            // Its contents move with it: every descendant keeps its offset from the module.
            let f = rect(&free_boxes[*t]);
            for (id, nb) in &boxes {
                if id != *t && top(id.clone()) == **t {
                    let (n, fnb) = (rect(nb), rect(&free_boxes[id]));
                    assert_eq!(
                        [n[0] - b[0], n[1] - b[1], n[2], n[3]],
                        [fnb[0] - f[0], fnb[1] - f[1], fnb[2], fnb[3]],
                        "{} {id}",
                        case.name
                    );
                }
            }
        }
        // The other top-level modules land at least 32 pixels clear of every pinned box.
        for t in tops.iter().filter(|t| !pins.contains_key(*t)) {
            let b = rect(&boxes[t]);
            for p in &pinned {
                let r = rect(&boxes[*p]);
                let grown = [r[0] - 32, r[1] - 32, r[2] + 64, r[3] + 64];
                assert!(!overlap(b, grown), "{}: {t} within 32px of pinned {p}", case.name);
            }
        }
        // Routes follow the final boxes and go round the top-level boxes they don't start or end
        // in (a box that overlaps a route's own endpoint box excepted).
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
        let (w, h) = (data["layout"]["width"].as_i64().unwrap(), data["layout"]["height"].as_i64().unwrap());
        for b in boxes.values() {
            let r = rect(b);
            assert!(
                r[0] >= 0 && r[1] >= 0 && r[0] + r[2] <= w && r[1] + r[3] <= h,
                "{}: box outside the frame",
                case.name
            );
        }
        for route in data["layout"]["routes"].as_array().unwrap() {
            let id = route["edge"].as_str().unwrap();
            let pts: Vec<[i64; 2]> = route["points"]
                .as_array()
                .unwrap()
                .iter()
                .map(|p| [p[0].as_i64().unwrap(), p[1].as_i64().unwrap()])
                .collect();
            let (from, to) = &edges[id];
            let on_side =
                |p: [i64; 2], b: [i64; 4]| (p[0] == b[0] || p[0] == b[0] + b[2]) && p[1] > b[1] && p[1] < b[1] + b[3];
            assert!(on_side(pts[0], rect(&boxes[from])), "{} {id}: starts off its caller", case.name);
            assert!(on_side(*pts.last().unwrap(), rect(&boxes[to])), "{} {id}: ends off its callee", case.name);
            let ends = [top(from.clone()), top(to.clone())];
            for p in &pts {
                assert!(
                    p[0] >= 0 && p[1] >= 0 && p[0] <= w && p[1] <= h,
                    "{} {id}: {p:?} outside the frame",
                    case.name
                );
            }
            for seg in pts.windows(2) {
                let (a, b) = (seg[0], seg[1]);
                assert!(a[0] == b[0] || a[1] == b[1], "{} {id}: diagonal leg", case.name);
                for m in tops.iter().filter(|m| !ends.contains(m)) {
                    let r = rect(&boxes[m]);
                    if ends.iter().any(|e| overlap(rect(&boxes[e]), r)) {
                        continue;
                    }
                    let (x0, x1, y0, y1) = (a[0].min(b[0]), a[0].max(b[0]), a[1].min(b[1]), a[1].max(b[1]));
                    let crosses = x1 > r[0] && x0 < r[0] + r[2] && y1 > r[1] && y0 < r[1] + r[3];
                    assert!(!crosses, "{} {id}: leg {a:?} {b:?} passes through {m}", case.name);
                }
            }
        }
        checked += 1;
    }
    assert!(checked >= 6, "pinned cases checked: {checked}");
}
