// SPDX-License-Identifier: MIT

//! The Rust against the TypeScript mirror's stages R and M (docs/l0187-typescript-mirror-plan.md,
//! phase 4).
//!
//! `conformance/measure.json` is written by the mirror (`npm run rust:fixtures`), never by the Rust:
//! for every test program and documented program, in the order of `conformance/cases.json`, either
//! `{"stage": "S"}` (stage S stopped it), the `errors` of a resource or content limit, or its
//! `measurement` (`conformance/measurement.md`). Compared with the Rust's `semantic(code)` and
//! `measured(code)`: the same stage, the same errors, or the same measurement field for field,
//! numbers to within 1e-9 (the order a sum of advances is taken in), strings exactly.
//!
//! `conformance/allowlist.json` is reviewed by hand (the owner decides each entry; the mirror
//! policy's "narrow case/path allowlist"): a program and the marks whose measurement may differ
//! because the two implementations' Unicode data differ, with both versions and the rule. Only
//! those marks are left out; each must still differ, so a stale entry fails.
//!
//! Runs only under the differential test (`scripts/lang-differential.sh l0187`, which sets
//! `LANG_DIFFERENTIAL=1`), like `tests/conformance.rs`: a plain `cargo test`, the deploy's
//! included, skips it and never reads the fixture.

use graffiticode_l0187::{measured, semantic};
use serde::Deserialize;
use serde_json::{Value as Json, json};

#[derive(Deserialize)]
struct Case {
    name: String,
    ast: Json,
}

#[derive(Deserialize)]
struct Mirrored {
    name: String,
    #[serde(default)]
    stage: Option<String>,
    #[serde(default)]
    errors: Option<Json>,
    #[serde(default)]
    measurement: Option<Json>,
}

/// Where two values differ, as a path, or `None` when they agree (numbers to within 1e-9).
fn difference(rust: &Json, mirror: &Json, path: &str) -> Option<String> {
    match (rust, mirror) {
        (Json::Number(a), Json::Number(b)) => {
            let (a, b) = (a.as_f64().unwrap(), b.as_f64().unwrap());
            ((a - b).abs() > 1e-9).then(|| format!("{path}: rust {a}, mirror {b}"))
        }
        (Json::Array(a), Json::Array(b)) => {
            if a.len() != b.len() {
                return Some(format!("{path}: rust has {} items, mirror {}", a.len(), b.len()));
            }
            a.iter().zip(b).enumerate().find_map(|(i, (x, y))| difference(x, y, &format!("{path}[{i}]")))
        }
        (Json::Object(a), Json::Object(b)) => {
            // Maps by id are compared as sets of keys: their order carries no meaning.
            let keys = |m: &serde_json::Map<String, Json>| m.keys().cloned().collect::<std::collections::BTreeSet<_>>();
            if keys(a) != keys(b) {
                return Some(format!("{path}: rust has fields {:?}, mirror {:?}", keys(a), keys(b)));
            }
            a.iter().find_map(|(k, x)| difference(x, &b[k], &format!("{path}.{k}")))
        }
        _ => (rust != mirror).then(|| format!("{path}: rust {rust}, mirror {mirror}")),
    }
}

#[derive(Deserialize)]
struct Allowed {
    program: String,
    marks: Vec<String>,
    #[allow(dead_code)]
    rule: String,
    #[allow(dead_code)]
    rust: String,
    #[allow(dead_code)]
    mirror: String,
}

/// Takes an allowlisted mark out of both measurements, saying whether they differed there.
fn set_aside(rust: &mut Json, mirror: &mut Json, mark: &str) -> bool {
    let take = |v: &mut Json| v.pointer_mut("/measurement/marks").and_then(|m| m.as_object_mut()?.remove(mark));
    let (r, m) = (take(rust), take(mirror));
    match (r, m) {
        (Some(r), Some(m)) => difference(&r, &m, "").is_some(),
        _ => false,
    }
}

#[tokio::test]
async fn stages_r_and_m_match_the_mirror() {
    if std::env::var_os("LANG_DIFFERENTIAL").is_none() {
        eprintln!("skipped: compares with the mirror's fixture; run scripts/lang-differential.sh l0187");
        return;
    }
    let mut cases: Vec<Case> = serde_json::from_str(include_str!("cases.json")).unwrap();
    cases.extend(serde_json::from_str::<Vec<Case>>(include_str!("doc-cases.json")).unwrap());
    let fixture = concat!(env!("CARGO_MANIFEST_DIR"), "/tests/conformance/measure.json");
    let text = std::fs::read_to_string(fixture).expect("conformance/measure.json; run `npm run rust:fixtures`");
    let mirrored: Vec<Mirrored> = serde_json::from_str(&text).unwrap();
    assert_eq!(
        mirrored.iter().map(|m| m.name.as_str()).collect::<Vec<_>>(),
        cases.iter().map(|c| c.name.as_str()).collect::<Vec<_>>(),
        "conformance/measure.json covers every program, in order: run `npm run rust:fixtures`"
    );
    let allowlist: Vec<Allowed> = serde_json::from_str(
        &std::fs::read_to_string(concat!(env!("CARGO_MANIFEST_DIR"), "/tests/conformance/allowlist.json")).unwrap(),
    )
    .unwrap();
    let mut failures = Vec::new();
    for (case, mirror) in cases.iter().zip(&mirrored) {
        let rust = if semantic(&case.ast).await.is_err() {
            json!({ "stage": "S" })
        } else {
            match measured(&case.ast).await {
                Ok(measurement) => json!({ "measurement": measurement }),
                Err(errors) => json!({ "errors": serde_json::to_value(errors).unwrap() }),
            }
        };
        let mut rust = rust;
        let mut mirror = match (&mirror.stage, &mirror.errors, &mirror.measurement) {
            (Some(stage), None, None) => json!({ "stage": stage }),
            (None, Some(errors), None) if errors.as_array().is_some_and(|e| !e.is_empty()) => {
                json!({ "errors": errors })
            }
            (None, None, Some(measurement)) => json!({ "measurement": measurement }),
            _ => json!({ "malformed": "expected one of `stage`, nonempty `errors` or `measurement`" }),
        };
        for allowed in allowlist.iter().filter(|a| a.program == case.name) {
            for mark in &allowed.marks {
                if !set_aside(&mut rust, &mut mirror, mark) {
                    failures.push(format!("{}: allowlisted mark {mark:?} no longer differs; remove it", case.name));
                }
            }
        }
        if let Some(at) = difference(&rust, &mirror, "") {
            failures.push(format!("{}: {at}", case.name));
        }
    }
    assert!(failures.is_empty(), "{} of {} programs differ:\n{}", failures.len(), cases.len(), failures.join("\n"));
}
