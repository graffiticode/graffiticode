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

/// A new, empty directory for one test's files, removed when dropped.
struct TempDir(std::path::PathBuf);
impl TempDir {
    fn new(name: &str) -> TempDir {
        let nanos = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos();
        let dir = std::env::temp_dir().join(format!("l0182-compat-{name}-{}-{nanos}", std::process::id()));
        std::fs::create_dir(&dir).unwrap();
        TempDir(dir)
    }
    fn path(&self) -> &std::path::Path {
        &self.0
    }
}
impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

/// Runs the CLI over `input` (written as is), returning its exit code, stdout and stderr.
fn cli(args: &[&str], input: &str) -> (i32, String, String) {
    let mut child = Command::new(env!("CARGO_BIN_EXE_l0182-compat"))
        .args(args)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    child.stdin.take().unwrap().write_all(input.as_bytes()).unwrap();
    let out = child.wait_with_output().unwrap();
    (out.status.code().unwrap_or(-1), String::from_utf8(out.stdout).unwrap(), String::from_utf8(out.stderr).unwrap())
}

fn cli_lines() -> Vec<Json> {
    vec![
        json!({ "task": "task-1", "program": program("civic-priorities", "s-2", true), "output": shown("civic-priorities", "s-2", "civic-priorities-3", true) }),
        json!({ "task": "task-2", "program": program("workplace-pulse", "s-9", false), "output": null }),
    ]
}

fn joined(lines: &[Json]) -> String {
    lines.iter().map(|l| format!("{l}\n")).collect()
}

fn ended(lines: &[Json]) -> String {
    format!("{}{}\n", joined(lines), json!({ "end": true, "records": lines.len() }))
}

#[test]
fn the_cli_reads_records_and_writes_the_report() {
    let (code, out, _) = cli(&[], &ended(&cli_lines()));
    assert_eq!(code, 0);
    let redacted: Json = serde_json::from_str(&out).unwrap();
    assert_eq!(redacted["summary"]["byStatus"], json!({ "differs": 1, "no-evidence": 1 }));
    assert!(!out.contains("s-2"));
    let (_, raw, _) = cli(&["--raw"], &ended(&cli_lines()));
    assert_eq!(serde_json::from_str::<Json>(&raw).unwrap()["identities"][0]["session"], "s-2");
}

// --- the bounded run (end marker, both reports, private files) -------------------------------

#[test]
fn input_without_the_end_marker_is_an_incomplete_read_and_writes_nothing() {
    let dir = TempDir::new("incomplete");
    let out = dir.path().join("report.json");
    let raw = dir.path().join("report-raw.json");
    let args = ["--out", out.to_str().unwrap(), "--raw-out", raw.to_str().unwrap()];
    let lines = cli_lines();
    let bad = [
        // The reader stopped part way: no marker.
        (joined(&lines), "without the reader's end marker"),
        (String::new(), "without the reader's end marker"),
        // A marker whose count isn't what was read.
        (format!("{}{}\n", joined(&lines), json!({ "end": true, "records": 3 })), "count isn't the number of records"),
        // Anything after the marker.
        (format!("{}{}\n", ended(&lines), lines[0]), "after the end marker"),
    ];
    for (input, why) in bad {
        let (code, stdout, stderr) = cli(&args, &input);
        assert_eq!(code, 2, "{why}");
        assert!(stderr.contains(why), "{stderr}");
        assert!(stdout.is_empty());
        assert!(!out.exists() && !raw.exists(), "{why}: nothing written");
    }
    // Without output files, nothing reaches stdout either.
    let (code, stdout, _) = cli(&[], &joined(&lines));
    assert_eq!((code, stdout.as_str()), (2, ""));
}

#[test]
fn malformed_input_is_refused_without_echoing_a_record() {
    let secret = "a private answer";
    let inputs = [
        format!("{{\"task\": \"t\", \"program\": \"{secret}\"\n"), // not valid JSON
        format!("{}\n", json!({ "program": secret })),             // not a record
        format!("{}\n", json!({ "task": 7, "program": { "x": secret } })), // not a record
    ];
    for input in inputs {
        let (code, stdout, stderr) = cli(&[], &input);
        assert_eq!(code, 2);
        assert!(stdout.is_empty());
        assert!(!stderr.contains(secret), "{stderr}");
        assert!(stderr.contains("line 1:"), "{stderr}");
    }
}

#[test]
fn both_reports_come_from_one_input_into_new_private_files() {
    use std::os::unix::fs::PermissionsExt;
    let dir = TempDir::new("both");
    let out = dir.path().join("report.json");
    let raw = dir.path().join("report-raw.json");
    let args = ["--out", out.to_str().unwrap(), "--raw-out", raw.to_str().unwrap()];
    let (code, stdout, _) = cli(&args, &ended(&cli_lines()));
    assert_eq!((code, stdout.as_str()), (0, ""));
    let redacted: Json = serde_json::from_str(&std::fs::read_to_string(&out).unwrap()).unwrap();
    let rawr: Json = serde_json::from_str(&std::fs::read_to_string(&raw).unwrap()).unwrap();
    assert_eq!(redacted["redacted"], true);
    assert_eq!(rawr["redacted"], false);
    // The same records: the same summary and statuses, only the identifiers differ.
    assert_eq!(redacted["summary"], rawr["summary"]);
    let statuses =
        |r: &Json| r["identities"].as_array().unwrap().iter().map(|i| i["status"].clone()).collect::<Vec<_>>();
    assert_eq!(statuses(&redacted), statuses(&rawr));
    for f in [&out, &raw] {
        assert_eq!(std::fs::metadata(f).unwrap().permissions().mode() & 0o777, 0o600);
    }
    // An existing report is never overwritten; what this run created is removed.
    std::fs::remove_file(&out).unwrap();
    let before = std::fs::read_to_string(&raw).unwrap();
    let (code, _, stderr) = cli(&args, &ended(&cli_lines()));
    assert_eq!(code, 3, "{stderr}");
    assert!(!out.exists(), "the redacted report this run wrote is removed");
    assert_eq!(std::fs::read_to_string(&raw).unwrap(), before);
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
