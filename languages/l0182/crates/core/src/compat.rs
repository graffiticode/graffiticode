// SPDX-License-Identifier: MIT

//! The pre-release compatibility report for the pure draw (`docs/c4-identity-alternative.md`
//! §3.3, §6.2). For every identity (a survey id and a session) that stored programs name, it
//! sets what saved compiles **demonstrate** (the extractor, [`crate::backfill::extract`]) beside
//! what `/compile` will serve it under I1 ([`crate::draw::session_pick`] over the installed
//! candidates, sorted by instance name). A pure function of its records: it reads nothing else,
//! draws nothing at random and decides nothing. The owner decides per identity.
//!
//! - **answered** identities: a saved compile shows a version with the response;
//!   **shown, unanswered**: a saved compile shows a version, with no response.
//! - **status** per identity:
//!   - `unchanged`: every version saved for it is the pick;
//!   - `differs`: one version is saved for it, and the pick is another (the documented fix is to
//!     name the saved version, after review);
//!   - `conflict`: different versions were shown for it, whether in records that demonstrate a
//!     version or in records the extractor couldn't attribute uniquely (`observed`). The report
//!     lists them all and doesn't choose an "original";
//!   - `no-evidence`: no saved compile demonstrates a version for it (never compiled, or every
//!     compile unresolved: see `missing`);
//!   - `named`: the program names a version, which is served as itself, before and after;
//!   - `not-installed`: no installed candidates for the id, including a named version whose file
//!     was removed.
//! - **observed** lists the versions unresolved records showed for an identity (an ambiguous
//!   match, conflicting instances): kept, never counted as demonstrated.
//! - **missing** lists, per identity, the evidence that was unavailable (a task with no saved
//!   compile, an extractor `unresolved` reason), even beside a status, so a `differs` resting on
//!   partial evidence is visible as such.
//! - **Quarantined** and **sessionless** occurrences are counted per task: they name no identity.
//!
//! Identifiers in the report are redacted by default (`session` and `tasks` become the first 12
//! hex digits of their SHA-256), so a report can be kept as evidence without raw identifiers;
//! survey content is never in it. `raw` keeps them, for the operator who acts on it.

use std::collections::{BTreeMap, BTreeSet};

use serde_json::{Value as Json, json};
use sha2::{Digest, Sha256};

use crate::backfill::extract;
use crate::draw::session_pick;
use crate::js::Js;
use crate::source::{Files, SurveySource};

/// One stored program and, when there is one, a compile saved for it.
#[derive(Debug, Clone)]
pub struct Record {
    pub task: String,
    pub program: Json,
    /// The saved compile's output; `None` when the task has no saved compile.
    pub output: Option<Json>,
    pub errors: bool,
}

impl Record {
    /// From one line of the reader's output: `{ task, program, output?, errors? }`.
    pub fn from_json(line: &Json) -> Option<Record> {
        Some(Record {
            task: line.get("task")?.as_str()?.to_owned(),
            program: line.get("program")?.clone(),
            output: line.get("output").filter(|o| !o.is_null()).cloned(),
            errors: line.get("errors").and_then(Json::as_bool).unwrap_or(false),
        })
    }
}

/// What I1 serves an identity: the instance, or why it has no pick.
pub fn pick(source: &dyn SurveySource, survey: &str, session: &str) -> Result<String, &'static str> {
    let id = Js::Str(survey.to_owned());
    // Availability first: a named version whose file was removed is still "named" to the
    // source, but `/compile` can't serve it.
    let mut candidates = source.candidates(&id).map_err(|_| "not-installed")?;
    if candidates.is_empty() {
        return Err("not-installed");
    }
    if source.named(&id) {
        return Err("named");
    }
    candidates.sort_by(|a, b| a.instance.cmp(&b.instance));
    Ok(candidates[session_pick(survey, session, candidates.len())].instance.clone())
}

fn redact(value: &str) -> String {
    let hash = Sha256::digest(value.as_bytes());
    hash[..6].iter().map(|b| format!("{b:02x}")).collect()
}

#[derive(Default)]
struct Identity {
    tasks: BTreeSet<String>,
    answered: BTreeSet<String>,
    shown: BTreeSet<String>,
    // Versions records showed for it where the extractor couldn't attribute them uniquely
    // (an unresolved identity's `shown`): never a demonstrated version, but never dropped.
    observed: BTreeSet<String>,
    missing: BTreeMap<String, usize>,
}

/// The report over every record, against the installed surveys.
pub fn report(records: impl IntoIterator<Item = Record>, raw: bool) -> Json {
    report_with(&Files::installed(), records, raw)
}

pub fn report_with(source: &dyn SurveySource, records: impl IntoIterator<Item = Record>, raw: bool) -> Json {
    let id = |v: &str| if raw { v.to_owned() } else { redact(v) };
    let mut identities: BTreeMap<(String, String), Identity> = BTreeMap::new();
    let mut tasks = BTreeSet::new();
    let mut uncompiled = BTreeSet::new();
    let mut quarantined: BTreeMap<String, BTreeSet<String>> = BTreeMap::new();
    let mut sessionless: BTreeSet<String> = BTreeSet::new();
    for record in records {
        tasks.insert(record.task.clone());
        let compiled = record.output.is_some();
        if !compiled {
            uncompiled.insert(record.task.clone());
        }
        let found = extract(&record.program, record.output.as_ref(), record.errors);
        let entry = |identities: &mut BTreeMap<(String, String), Identity>, e: &Json| -> Option<(String, String)> {
            let k = (e.get("survey")?.as_str()?.to_owned(), e.get("session")?.as_str()?.to_owned());
            identities.entry(k.clone()).or_default().tasks.insert(record.task.clone());
            Some(k)
        };
        for e in found["identities"].as_array().into_iter().flatten() {
            if let Some(k) = entry(&mut identities, e) {
                let instance = e["instance"].as_str().unwrap_or_default().to_owned();
                let i = identities.get_mut(&k).expect("entered");
                if e["response"].as_bool() == Some(true) {
                    i.answered.insert(instance)
                } else {
                    i.shown.insert(instance)
                };
            }
        }
        for e in found["unresolved"].as_array().into_iter().flatten() {
            if let Some(k) = entry(&mut identities, e) {
                // With no saved compile, every identity is "absent from output": say why.
                let reason = if compiled {
                    e["reason"].as_str().unwrap_or("unresolved").to_owned()
                } else {
                    "no-saved-compile".to_owned()
                };
                let i = identities.get_mut(&k).expect("entered");
                *i.missing.entry(reason).or_default() += 1;
                for shown in e["shown"].as_array().into_iter().flatten() {
                    if let Some(instance) = shown.as_str() {
                        i.observed.insert(instance.to_owned());
                    }
                }
            }
        }
        for q in found["quarantine"].as_array().into_iter().flatten() {
            let reason = q["reason"].as_str().unwrap_or("quarantined").to_owned();
            quarantined.entry(reason).or_default().insert(record.task.clone());
        }
        if found["sessionless"].as_array().is_some_and(|s| !s.is_empty()) {
            sessionless.insert(record.task.clone());
        }
    }

    let mut by_status: BTreeMap<&'static str, usize> = BTreeMap::new();
    let (mut answered, mut shown_only) = (0, 0);
    let rows: Vec<Json> = identities
        .iter()
        .map(|((survey, session), i)| {
            let saved: BTreeSet<&String> = i.answered.iter().chain(i.shown.iter()).collect();
            // Every version anything showed for it, demonstrated or only observed.
            let seen: BTreeSet<&String> = saved.iter().copied().chain(i.observed.iter()).collect();
            let picked = pick(source, survey, session);
            let status = match &picked {
                Err(why) => *why,
                // Different versions were shown for it, wherever they were recorded: explicit,
                // and no "original" is chosen among them.
                Ok(_) if seen.len() > 1 => "conflict",
                Ok(_) if saved.is_empty() => "no-evidence",
                Ok(p) if saved.iter().all(|s| *s == p) => "unchanged",
                Ok(_) => "differs",
            };
            *by_status.entry(status).or_default() += 1;
            if !i.answered.is_empty() {
                answered += 1;
            } else if !i.shown.is_empty() {
                shown_only += 1;
            }
            json!({
                "survey": survey,
                "session": id(session),
                "status": status,
                "pick": picked.ok(),
                "saved": { "answered": i.answered, "shown": i.shown },
                "observed": i.observed,
                "tasks": i.tasks.iter().map(|t| id(t)).collect::<Vec<_>>(),
                "missing": i.missing,
            })
        })
        .collect();

    json!({
        "pick": "candidates sorted by instance name, indexed by SHA-256(\"<ref>\\n<session>\")[0..8] as big-endian u64 mod n (draw::session_pick)",
        "redacted": !raw,
        "summary": {
            "tasks": tasks.len(),
            "tasksWithoutSavedCompile": uncompiled.len(),
            "identities": identities.len(),
            "answered": answered,
            "shownUnanswered": shown_only,
            "byStatus": by_status,
            "quarantinedTasks": quarantined.iter().map(|(r, t)| (r.clone(), json!(t.len()))).collect::<serde_json::Map<_, _>>(),
            "tasksWithSessionless": sessionless.len(),
        },
        "identities": rows,
    })
}
