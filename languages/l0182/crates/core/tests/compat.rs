// SPDX-License-Identifier: MIT

//! The compatibility report (`compat`) on fixtures: synthetic identities (`s-…` sessions,
//! `task-…` ids) and saved outputs written by hand, never anything read from a store. The pick is
//! checked against the golden vectors `tests/dialect.rs` pins with Python's hashlib.

use std::io::Write;
use std::process::{Command, Stdio};

use graffiticode_l0182::compat::{Record, pick, report};
use graffiticode_l0182::source::Files;
use serde_json::{Value as Json, json};

mod common;
use common::Prog;

/// A program asking `survey` for `session`, answered or not.
fn program(survey: &str, session: &str, answered: bool) -> Json {
    let mut p = Prog::default();
    let s = p.str(session);
    let extra = if answered {
        let choice = p.str("parks");
        let list = p.form("LIST", &[choice]);
        let choices = p.form("CHOICES", &[list]);
        let attrs = p.form("LIST", &[choices]);
        vec![p.form("RESPONSE", &[attrs])]
    } else {
        vec![]
    };
    let survey = p.survey(survey, Some(s), &extra);
    p.program(&[survey])
}

/// A saved output showing `instance` for the identity, with or without the response.
fn shown(survey: &str, session: &str, instance: &str, answered: bool) -> Json {
    let mut record = json!({ "survey": { "id": survey, "instance": instance, "sessionId": session } });
    if answered {
        record["response"] = json!({ "choices": ["parks"] });
    }
    record
}

fn record(task: &str, survey: &str, session: &str, answered: bool, saved: Option<&str>) -> Record {
    Record {
        task: task.to_owned(),
        program: program(survey, session, answered),
        output: saved.map(|instance| shown(survey, session, instance, answered)),
        errors: false,
    }
}

/// The candidates sorted by instance name: `civic-priorities-1`, `-10`, `-11`, `-12`, `-2`, … `-9`.
const CIVIC_SORTED: [&str; 12] = ["1", "10", "11", "12", "2", "3", "4", "5", "6", "7", "8", "9"];

#[test]
fn the_pick_matches_the_golden_vectors() {
    let files = Files::installed();
    // tests/dialect.rs PINNED, computed with Python's hashlib: indexes 8, 3 and 0.
    assert_eq!(pick(&files, "civic-priorities", "s-1"), Ok(format!("civic-priorities-{}", CIVIC_SORTED[8])));
    assert_eq!(pick(&files, "civic-priorities", "s-2"), Ok(format!("civic-priorities-{}", CIVIC_SORTED[3])));
    assert_eq!(pick(&files, "workplace-pulse", "s-1"), Ok("workplace-pulse-1".to_owned()));
    // One candidate: always it. A named version: served as itself. No candidates: no pick.
    assert_eq!(pick(&files, "app-usability", "s-1"), Ok("app-usability-1".to_owned()));
    assert_eq!(pick(&files, "civic-priorities-7", "s-1"), Err("named"));
    assert_eq!(pick(&files, "no-such-survey", "s-1"), Err("not-installed"));
}

fn by_session(report: &Json) -> std::collections::BTreeMap<String, Json> {
    report["identities"]
        .as_array()
        .unwrap()
        .iter()
        .map(|i| (format!("{}/{}", i["survey"].as_str().unwrap(), i["session"].as_str().unwrap()), i.clone()))
        .collect()
}

#[test]
fn each_identity_gets_its_status_and_the_evidence_behind_it() {
    let files = Files::installed();
    let s5 = pick(&files, "civic-priorities", "s-5").unwrap();
    let r = report(
        vec![
            // Answered, saved the pick.
            record("task-1", "civic-priorities", "s-1", true, Some("civic-priorities-6")),
            // Answered, saved another version.
            record("task-2", "civic-priorities", "s-2", true, Some("civic-priorities-3")),
            // Shown, unanswered, in two tasks whose saved compiles disagree.
            record("task-3", "civic-priorities", "s-3", false, Some("civic-priorities-1")),
            record("task-4", "civic-priorities", "s-3", false, Some("civic-priorities-2")),
            // Never compiled.
            record("task-5", "workplace-pulse", "s-9", false, None),
            // Saved the pick in one task; another task has no saved compile.
            record("task-6", "civic-priorities", "s-5", true, Some(&s5)),
            record("task-7", "civic-priorities", "s-5", true, None),
            // A named version.
            record("task-8", "civic-priorities-7", "s-1", true, Some("civic-priorities-7")),
        ],
        true,
    );
    let i = by_session(&r);
    let row = |k: &str| &i[k];
    assert_eq!(row("civic-priorities/s-1")["status"], "unchanged");
    assert_eq!(row("civic-priorities/s-1")["saved"], json!({ "answered": ["civic-priorities-6"], "shown": [] }));
    assert_eq!(row("civic-priorities/s-2")["status"], "differs");
    assert_eq!(row("civic-priorities/s-2")["pick"], "civic-priorities-12");
    assert_eq!(row("civic-priorities/s-2")["saved"]["answered"], json!(["civic-priorities-3"]));
    // Conflicting evidence: both versions listed, no "original" chosen, but the pick still shown.
    assert_eq!(row("civic-priorities/s-3")["status"], "conflict");
    assert_eq!(
        row("civic-priorities/s-3")["saved"],
        json!({ "answered": [], "shown": ["civic-priorities-1", "civic-priorities-2"] })
    );
    assert_eq!(row("civic-priorities/s-3")["tasks"], json!(["task-3", "task-4"]));
    assert_eq!(row("workplace-pulse/s-9")["status"], "no-evidence");
    assert_eq!(row("workplace-pulse/s-9")["missing"], json!({ "no-saved-compile": 1 }));
    // Partial evidence stays visible beside its status.
    assert_eq!(row("civic-priorities/s-5")["status"], "unchanged");
    assert_eq!(row("civic-priorities/s-5")["missing"], json!({ "no-saved-compile": 1 }));
    assert_eq!(row("civic-priorities-7/s-1")["status"], "named");
    assert_eq!(row("civic-priorities-7/s-1")["pick"], Json::Null);
    assert_eq!(
        r["summary"],
        json!({
            "tasks": 8, "tasksWithoutSavedCompile": 2, "identities": 6, "answered": 4, "shownUnanswered": 1,
            "byStatus": { "conflict": 1, "differs": 1, "named": 1, "no-evidence": 1, "unchanged": 2 },
            "quarantinedTasks": {}, "tasksWithSessionless": 0,
        })
    );
}

#[test]
fn unresolved_evidence_is_missing_never_a_version() {
    // A saved compile that shows a version that isn't one of the id's.
    let r = report(vec![record("task-1", "civic-priorities", "s-1", true, Some("workplace-pulse-1"))], true);
    let row = &r["identities"][0];
    assert_eq!(row["status"], "no-evidence");
    assert_eq!(row["missing"], json!({ "instance-not-a-version": 1 }));
    assert_eq!(row["saved"], json!({ "answered": [], "shown": [] }));
    // What it showed is kept as an observation, never as a version saved for it.
    assert_eq!(row["observed"], json!(["workplace-pulse-1"]));
}

#[test]
fn identifiers_are_redacted_by_default_and_survey_content_never_appears() {
    let records = || vec![record("task-secret-1", "civic-priorities", "s-secret", true, Some("civic-priorities-6"))];
    let redacted = report(records(), false).to_string();
    assert!(!redacted.contains("s-secret") && !redacted.contains("task-secret-1"), "{redacted}");
    assert_eq!(report(records(), false)["redacted"], json!(true));
    // The redaction is stable, so two reports can be compared.
    assert_eq!(report(records(), false), report(records(), false));
    let raw = report(records(), true).to_string();
    assert!(raw.contains("s-secret") && raw.contains("task-secret-1"));
    // No survey file's text: not even its title.
    let (_, text) = Files::installed().files().find(|(name, _)| *name == "civic-priorities-6").expect("installed");
    let title = serde_json::from_str::<Json>(text).unwrap()["title"].as_str().unwrap().to_owned();
    assert!(!raw.contains(&title) && !redacted.contains(&title));
}

#[test]
fn the_cli_reads_records_and_writes_the_report() {
    let lines = [
        json!({ "task": "task-1", "program": program("civic-priorities", "s-2", true), "output": shown("civic-priorities", "s-2", "civic-priorities-3", true) }),
        json!({ "task": "task-2", "program": program("workplace-pulse", "s-9", false), "output": null }),
    ];
    let run = |args: &[&str]| -> Json {
        let mut child = Command::new(env!("CARGO_BIN_EXE_l0182-compat"))
            .args(args)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()
            .unwrap();
        let mut stdin = child.stdin.take().unwrap();
        for line in &lines {
            writeln!(stdin, "{line}").unwrap();
        }
        drop(stdin);
        let out = child.wait_with_output().unwrap();
        assert!(out.status.success());
        serde_json::from_slice(&out.stdout).unwrap()
    };
    let redacted = run(&[]);
    assert_eq!(redacted["summary"]["byStatus"], json!({ "differs": 1, "no-evidence": 1 }));
    assert!(!redacted.to_string().contains("s-2"));
    assert_eq!(run(&["--raw"])["identities"][0]["session"], "s-2");
}

// --- review regressions (1d52c973) -------------------------------------------------------

#[test]
fn a_named_version_that_is_not_installed_is_not_installed() {
    let files = Files::installed();
    // `-1` reads as a named version; no file of it, and no version of its base, is installed.
    assert_eq!(pick(&files, "you-can-choose-1", "s-1"), Err("not-installed"));
    let r = report(vec![record("task-1", "you-can-choose-1", "s-1", true, Some("you-can-choose-1"))], true);
    assert_eq!(r["identities"][0]["status"], "not-installed");
    assert_eq!(r["identities"][0]["pick"], Json::Null);
    // An installed named version is still named.
    assert_eq!(pick(&files, "civic-priorities-7", "s-1"), Err("named"));
}

#[test]
fn conflicting_observations_are_kept_and_make_the_conflict_explicit() {
    let files = Files::installed();
    let p = pick(&files, "civic-priorities", "s-7").unwrap();
    // One task's saved output shows two versions for its one occurrence (unresolved:
    // conflicting instances); another task's shows the pick cleanly.
    let both = json!([
        shown("civic-priorities", "s-7", "civic-priorities-1", true),
        shown("civic-priorities", "s-7", "civic-priorities-2", true)
    ]);
    let records = vec![
        Record {
            task: "task-1".into(),
            program: program("civic-priorities", "s-7", true),
            output: Some(both),
            errors: false,
        },
        record("task-2", "civic-priorities", "s-7", true, Some(&p)),
    ];
    let r = report(records, true);
    let row = &r["identities"][0];
    assert_eq!(row["status"], "conflict");
    // The clean record is the only demonstrated version; the others are observations, kept.
    assert_eq!(row["saved"], json!({ "answered": [p], "shown": [] }));
    assert_eq!(row["observed"], json!(["civic-priorities-1", "civic-priorities-2"]));
    assert_eq!(row["missing"], json!({ "conflicting-instances": 1 }));
    // On its own, the unresolved task is still a conflict: two versions seen, none demonstrated.
    let alone = report(
        vec![Record {
            task: "task-1".into(),
            program: program("civic-priorities", "s-7", true),
            output: Some(json!([
                shown("civic-priorities", "s-7", "civic-priorities-1", true),
                shown("civic-priorities", "s-7", "civic-priorities-2", true)
            ])),
            errors: false,
        }],
        true,
    );
    assert_eq!(alone["identities"][0]["status"], "conflict");
    assert_eq!(alone["identities"][0]["saved"], json!({ "answered": [], "shown": [] }));
}

#[test]
fn an_observation_that_agrees_with_the_saved_version_is_no_conflict() {
    let files = Files::installed();
    let p = pick(&files, "civic-priorities", "s-8").unwrap();
    // Two records of one version for one occurrence: unresolved (ambiguous), but the same version.
    let twice = json!([shown("civic-priorities", "s-8", &p, true), shown("civic-priorities", "s-8", &p, true)]);
    let records = vec![
        Record {
            task: "task-1".into(),
            program: program("civic-priorities", "s-8", true),
            output: Some(twice),
            errors: false,
        },
        record("task-2", "civic-priorities", "s-8", true, Some(&p)),
    ];
    let row = report(records, true)["identities"][0].clone();
    assert_eq!(row["status"], "unchanged");
    assert_eq!(row["observed"], json!([p]));
    assert_eq!(row["missing"], json!({ "ambiguous-match": 1 }));
}
