// SPDX-License-Identifier: MIT

//! Static preservation (`src/preserve.rs`), with synthetic manifests only: the keys against the
//! shared JavaScript vectors, precedence (named, program, identity, draw), multi-survey programs,
//! conflicting evidence, value models and input-dependent plans, and that a manifest separates
//! nothing but the versions it keeps (no metadata in results or models).

use graffiticode_l0000::{Compiler, Identity, Mode, ModelKind, canonical::canonical_json};
use graffiticode_l0182::L0182;
use graffiticode_l0182::preserve::{Lock, Preservation, identity_key, manifest_digest, program_key};
use graffiticode_l0182::source::Files;
use serde_json::{Value as Json, json};

mod common;
use common::Prog;

// ---- Keys: the shared vectors ----------------------------------------------------------------

#[test]
fn program_and_identity_keys_match_the_javascript_vectors() {
    let vectors: Json = serde_json::from_str(include_str!("preservation-vectors.json")).unwrap();
    let programs = vectors["programs"].as_array().unwrap();
    assert!(programs.len() >= 5);
    for v in programs {
        assert_eq!(canonical_json(&v["program"]), v["canonical"].as_str().unwrap(), "{}", v["name"]);
        assert_eq!(program_key(&v["program"]), v["programKey"].as_str().unwrap(), "{}", v["name"]);
    }
    let identities = vectors["identities"].as_array().unwrap();
    assert!(identities.len() >= 4);
    for v in identities {
        let key = identity_key(v["survey"].as_str().unwrap(), v["session"].as_str().unwrap());
        assert_eq!(key, v["identityKey"].as_str().unwrap());
    }
}

#[test]
fn a_program_key_ignores_key_order_but_not_content() {
    let a = json!({"2": {"tag": "STR", "elts": ["x"]}, "1": {"elts": [2], "tag": "PROG"}, "root": 1});
    let b = json!({"root": 1, "1": {"tag": "PROG", "elts": [2]}, "2": {"elts": ["x"], "tag": "STR"}});
    let c = json!({"root": 1, "1": {"tag": "PROG", "elts": [2]}, "2": {"elts": ["y"], "tag": "STR"}});
    assert_eq!(program_key(&a), program_key(&b));
    assert_ne!(program_key(&a), program_key(&c));
}

// ---- Programs ---------------------------------------------------------------------------------

/// `survey [id <id> session-id <session> (response [choices ["o0"]])?]`.
fn survey(p: &mut Prog, id: &str, session: Option<&str>, answered: bool) -> u32 {
    let session = session.map(|s| p.str(s));
    let response = if answered {
        let option = p.str("o0");
        let options = p.form("LIST", &[option]);
        let choices = p.form("CHOICES", &[options]);
        let attrs = p.form("LIST", &[choices]);
        vec![p.form("RESPONSE", &[attrs])]
    } else {
        Vec::new()
    };
    p.survey(id, session, &response)
}

fn one(id: &str, session: Option<&str>, answered: bool) -> Json {
    let mut p = Prog::default();
    let s = survey(&mut p, id, session, answered);
    p.program(&[s])
}

/// Every survey occurrence's served instance, in order.
fn instances(value: &Json) -> Vec<String> {
    let mut out = Vec::new();
    fn walk(v: &Json, out: &mut Vec<String>) {
        match v {
            Json::Object(o) => {
                if let Some(Json::Object(s)) = o.get("survey")
                    && let Some(Json::String(i)) = s.get("instance")
                {
                    out.push(i.clone());
                }
                o.values().for_each(|x| walk(x, out));
            }
            Json::Array(a) => a.iter().for_each(|x| walk(x, out)),
            _ => {}
        }
    }
    walk(value, &mut out);
    out
}

fn manifest(entries: Json) -> Preservation {
    let bytes = serde_json::to_vec(&json!({"schema": 1, "entries": entries})).unwrap();
    let p = Preservation::parse(&bytes).unwrap();
    p.validate(&Files::installed()).unwrap();
    p
}

fn compiler(p: Preservation) -> Compiler {
    Compiler::new(L0182::with_source(Files::installed()).with_preservation(p))
}

async fn compiled(c: &Compiler, code: &Json, input: &Json) -> Json {
    let out = c.compile(code, input, &json!({}), Identity::default()).await;
    out.result.unwrap_or_else(|e| panic!("{e:?}")).to_json().unwrap()
}

async fn value_model(c: &Compiler, code: &Json) -> Json {
    let model = c.model(code, &json!({})).await.unwrap();
    let ModelKind::Value(value) = model.kind else { panic!("a value model") };
    value
}

fn ik(survey: &str, session: &str) -> String {
    identity_key(survey, session)
}

// Pure draws, pinned elsewhere: workplace-pulse s-1 -> -1; civic-priorities s-1 -> -6, s-2 -> -12.

#[tokio::test]
async fn without_entries_the_ordinary_draw_is_unchanged() {
    for c in [compiler(Preservation::none()), compiler(manifest(json!([])))] {
        assert_eq!(
            instances(&compiled(&c, &one("workplace-pulse", Some("s-1"), false), &json!({})).await),
            ["workplace-pulse-1"]
        );
        assert_eq!(
            instances(&compiled(&c, &one("civic-priorities", Some("s-1"), false), &json!({})).await),
            ["civic-priorities-6"]
        );
    }
}

#[tokio::test]
async fn an_identity_entry_keeps_its_version_in_every_program_of_the_identity() {
    let c = compiler(manifest(json!([
        {"identity": ik("civic-priorities", "s-1"), "survey": "civic-priorities", "version": "civic-priorities-3"}
    ])));
    // Taking it, answering it (a revision is a new program), and as a value model.
    for code in [one("civic-priorities", Some("s-1"), false), one("civic-priorities", Some("s-1"), true)] {
        assert_eq!(instances(&compiled(&c, &code, &json!({})).await), ["civic-priorities-3"]);
        assert_eq!(instances(&value_model(&c, &code).await), ["civic-priorities-3"]);
    }
    // Another session of the same survey is drawn as before.
    assert_eq!(
        instances(&compiled(&c, &one("civic-priorities", Some("s-2"), false), &json!({})).await),
        ["civic-priorities-12"]
    );
}

#[tokio::test]
async fn a_program_entry_keeps_its_version_only_in_that_program() {
    let taken = one("civic-priorities", Some("s-1"), false);
    let c = compiler(manifest(json!([
        {"program": program_key(&taken), "identity": ik("civic-priorities", "s-1"), "survey": "civic-priorities", "version": "civic-priorities-3"}
    ])));
    assert_eq!(instances(&compiled(&c, &taken, &json!({})).await), ["civic-priorities-3"]);
    assert_eq!(instances(&value_model(&c, &taken).await), ["civic-priorities-3"]);
    // A revision is a different program: the pin doesn't follow it (R1's concern), so it draws.
    let revised = one("civic-priorities", Some("s-1"), true);
    assert_eq!(instances(&compiled(&c, &revised, &json!({})).await), ["civic-priorities-6"]);
}

#[tokio::test]
async fn a_program_entry_wins_over_its_identity_entry_and_is_reported() {
    let taken = one("civic-priorities", Some("s-1"), false);
    let p = manifest(json!([
        {"identity": ik("civic-priorities", "s-1"), "survey": "civic-priorities", "version": "civic-priorities-2"},
        {"program": program_key(&taken), "identity": ik("civic-priorities", "s-1"), "survey": "civic-priorities", "version": "civic-priorities-3"}
    ]));
    let conflicts = p.conflicts();
    assert_eq!(conflicts.len(), 1);
    assert_eq!(
        (conflicts[0].program_version.as_str(), conflicts[0].identity_version.as_str()),
        ("civic-priorities-3", "civic-priorities-2")
    );
    let c = compiler(p);
    assert_eq!(instances(&compiled(&c, &taken, &json!({})).await), ["civic-priorities-3"]);
    assert_eq!(
        instances(&compiled(&c, &one("civic-priorities", Some("s-1"), true), &json!({})).await),
        ["civic-priorities-2"]
    );
}

#[tokio::test]
async fn a_program_with_several_surveys_keeps_each_identity_separately() {
    let mut p = Prog::default();
    let a = survey(&mut p, "civic-priorities", Some("s-1"), false);
    let b = survey(&mut p, "civic-priorities", Some("s-2"), false);
    let w = survey(&mut p, "workplace-pulse", Some("s-1"), false);
    let list = p.form("LIST", &[a, b, w]);
    let code = p.program(&[list]);
    let pk = program_key(&code);
    let c = compiler(manifest(json!([
        {"program": pk, "identity": ik("civic-priorities", "s-2"), "survey": "civic-priorities", "version": "civic-priorities-3"},
        {"program": pk, "identity": ik("workplace-pulse", "s-1"), "survey": "workplace-pulse", "version": "workplace-pulse-3"}
    ])));
    // s-1 has no entry and draws; s-2 and workplace-pulse are kept.
    let expected = ["civic-priorities-6", "civic-priorities-3", "workplace-pulse-3"];
    assert_eq!(instances(&compiled(&c, &code, &json!({})).await), expected);
    assert_eq!(instances(&value_model(&c, &code).await), expected);
}

#[tokio::test]
async fn a_named_version_is_served_as_itself_whatever_the_manifest_holds() {
    let named = one("workplace-pulse-2", Some("s-1"), false);
    let c = compiler(manifest(json!([
        {"identity": ik("workplace-pulse", "s-1"), "survey": "workplace-pulse", "version": "workplace-pulse-3"},
        {"program": program_key(&named), "identity": ik("workplace-pulse", "s-1"), "survey": "workplace-pulse", "version": "workplace-pulse-3"}
    ])));
    assert_eq!(instances(&compiled(&c, &named, &json!({})).await), ["workplace-pulse-2"]);
    // And no entry may be keyed to a named version.
    let bytes = serde_json::to_vec(&json!({"schema": 1, "entries": [
        {"identity": ik("workplace-pulse-2", "s-1"), "survey": "workplace-pulse-2", "version": "workplace-pulse-2-1"}
    ]}))
    .unwrap();
    let problems = Preservation::parse(&bytes).unwrap().validate(&Files::installed()).unwrap_err();
    assert!(problems[0].contains("names one version"), "{problems:?}");
}

#[tokio::test]
async fn a_sessionless_occurrence_is_never_keyed() {
    let code = one("civic-priorities", None, false);
    let plain = compiled(&compiler(Preservation::none()), &code, &json!({})).await;
    let c = compiler(manifest(json!([
        {"identity": ik("civic-priorities", ""), "survey": "civic-priorities", "version": "civic-priorities-3"}
    ])));
    assert_eq!(compiled(&c, &code, &json!({})).await, plain);
}

#[tokio::test]
async fn an_input_dependent_plan_is_kept_when_interpreted() {
    // The session comes from the input, so the model is a plan and the entry applies at
    // interpretation, keyed by the plan's program.
    let mut p = Prog::default();
    let fallback = p.form("RECORD", &[]);
    let data = p.form("DATA", &[fallback]);
    let field = p.str("session");
    let session = p.form("GET", &[field, data]);
    let s = p.survey("civic-priorities", Some(session), &[]);
    let code = p.program(&[s]);
    let c = compiler(manifest(json!([
        {"program": program_key(&code), "identity": ik("civic-priorities", "s-1"), "survey": "civic-priorities", "version": "civic-priorities-3"},
        {"identity": ik("civic-priorities", "s-2"), "survey": "civic-priorities", "version": "civic-priorities-4"}
    ])));
    let model = c.model(&code, &json!({})).await.unwrap();
    assert!(matches!(model.kind, ModelKind::Plan(_)));
    for (session, kept) in [("s-1", "civic-priorities-3"), ("s-2", "civic-priorities-4"), ("s-3", "")] {
        let input = json!({"session": session});
        let compile = compiled(&c, &code, &input).await;
        for mode in [Mode::Evaluate, Mode::Present] {
            let out = c.interpret(&model, &input, &json!({}), mode, Identity::default()).await;
            let out = out.result.unwrap().to_json().unwrap();
            assert_eq!(out, compile);
            if !kept.is_empty() {
                assert_eq!(instances(&out), [kept]);
            }
        }
    }
}

#[tokio::test]
async fn a_kept_version_that_isnt_installed_is_refused_not_redrawn() {
    // Built without validation, as a test seam: a validated manifest can't hold this.
    let bytes = serde_json::to_vec(&json!({"schema": 1, "entries": [
        {"identity": ik("civic-priorities", "s-1"), "survey": "civic-priorities", "version": "civic-priorities-99"}
    ]}))
    .unwrap();
    let p = Preservation::parse(&bytes).unwrap();
    assert!(p.validate(&Files::installed()).unwrap_err()[0].contains("isn't an installed version"));
    let c = compiler(p);
    let out =
        c.compile(&one("civic-priorities", Some("s-1"), false), &json!({}), &json!({}), Identity::default()).await;
    let errors = out.result.unwrap_err();
    assert!(format!("{errors:?}").contains("civic-priorities-99"), "{errors:?}");
}

/// A manifest that is valid (installed versions, well-formed) but whose matched entry is
/// labelled with another survey: built without the combined-label check, as one entry each.
fn mislabelled(program: Option<String>) -> Preservation {
    let mut entry =
        json!({"identity": ik("civic-priorities", "s-1"), "survey": "workplace-pulse", "version": "workplace-pulse-2"});
    if let Some(program) = program {
        entry["program"] = json!(program);
    }
    manifest(json!([entry]))
}

async fn refused(c: &Compiler, code: &Json) -> String {
    let out = c.compile(code, &json!({}), &json!({}), Identity::default()).await;
    let errors = format!("{:?}", out.result.expect_err("refused, not drawn"));
    let model = c.model(code, &json!({})).await.expect_err("no model either");
    assert!(format!("{model:?}").contains("belongs to another survey"), "{model:?}");
    errors
}

#[tokio::test]
async fn a_matched_program_entry_for_another_survey_is_refused_not_drawn() {
    let code = one("civic-priorities", Some("s-1"), false);
    let c = compiler(mislabelled(Some(program_key(&code))));
    assert!(refused(&c, &code).await.contains("belongs to another survey"));
    // Another program of the identity doesn't match the program entry, so it draws as before.
    assert_eq!(
        instances(&compiled(&c, &one("civic-priorities", Some("s-1"), true), &json!({})).await),
        ["civic-priorities-6"]
    );
}

#[tokio::test]
async fn a_matched_identity_entry_for_another_survey_is_refused_not_drawn() {
    let c = compiler(mislabelled(None));
    for code in [one("civic-priorities", Some("s-1"), false), one("civic-priorities", Some("s-1"), true)] {
        assert!(refused(&c, &code).await.contains("belongs to another survey"));
    }
}

#[test]
fn entries_that_label_one_identity_with_different_surveys_never_load() {
    // The review's case: an identity entry keeping civic-priorities-3, and a program entry with
    // the same program and identity keys labelled workplace-pulse. Each is valid alone.
    let code = one("civic-priorities", Some("s-1"), false);
    let key = ik("civic-priorities", "s-1");
    for entries in [
        json!([
            {"identity": key, "survey": "civic-priorities", "version": "civic-priorities-3"},
            {"program": program_key(&code), "identity": key, "survey": "workplace-pulse", "version": "workplace-pulse-2"}
        ]),
        json!([
            {"program": program_key(&code), "identity": key, "survey": "workplace-pulse", "version": "workplace-pulse-2"},
            {"identity": key, "survey": "civic-priorities", "version": "civic-priorities-3"}
        ]),
        json!([
            {"program": "a".repeat(64), "identity": key, "survey": "civic-priorities", "version": "civic-priorities-3"},
            {"program": "b".repeat(64), "identity": key, "survey": "workplace-pulse", "version": "workplace-pulse-2"}
        ]),
    ] {
        let err =
            Preservation::parse(&serde_json::to_vec(&json!({"schema": 1, "entries": entries})).unwrap()).unwrap_err();
        assert!(err.contains("entries 0 and 1 label one identity with different surveys"), "{err}");
        assert!(!err.contains(&key), "{err}");
    }
}

// ---- The manifest: conflicting evidence and its shape ----------------------------------------

#[test]
fn conflicting_evidence_is_reported_and_never_loaded() {
    let key = ik("civic-priorities", "s-1");
    let pk = "a".repeat(64);
    for (entries, expected) in [
        (
            json!([
                {"identity": key, "survey": "civic-priorities", "version": "civic-priorities-2"},
                {"identity": key, "survey": "civic-priorities", "version": "civic-priorities-3"}
            ]),
            "entries 0 and 1 give one key different versions (conflicting evidence)",
        ),
        (
            json!([
                {"program": pk, "identity": key, "survey": "civic-priorities", "version": "civic-priorities-2"},
                {"program": pk, "identity": key, "survey": "civic-priorities", "version": "civic-priorities-3"}
            ]),
            "entries 0 and 1 give one key different versions (conflicting evidence)",
        ),
        (
            json!([
                {"identity": key, "survey": "civic-priorities", "version": "civic-priorities-2"},
                {"identity": key, "survey": "civic-priorities", "version": "civic-priorities-2"}
            ]),
            "entries 0 and 1 repeat one key",
        ),
    ] {
        let bytes = serde_json::to_vec(&json!({"schema": 1, "entries": entries})).unwrap();
        let err = Preservation::parse(&bytes).unwrap_err();
        assert!(err.contains(expected), "{err}");
        // Errors never carry keys.
        assert!(!err.contains(&key) && !err.contains(&pk), "{err}");
    }
}

#[test]
fn a_manifest_is_refused_unless_it_is_schema_1_with_well_formed_entries() {
    let key = ik("civic-priorities", "s-1");
    for (manifest, expected) in [
        (json!([]), "must be an object"),
        (json!({"schema": 2, "entries": []}), "schema must be 1"),
        (json!({"schema": 1, "entries": [], "extra": 1}), "other than schema and entries"),
        (
            json!({"schema": 1, "entries": [{"identity": key, "survey": "civic-priorities", "version": "civic-priorities-2", "why": "x"}]}),
            "unknown field",
        ),
        (
            json!({"schema": 1, "entries": [{"identity": "ABC", "survey": "civic-priorities", "version": "civic-priorities-2"}]}),
            "identity key",
        ),
        (
            json!({"schema": 1, "entries": [{"program": "x", "identity": key, "survey": "civic-priorities", "version": "civic-priorities-2"}]}),
            "program key",
        ),
        (
            json!({"schema": 1, "entries": [{"identity": key, "survey": "civic-priorities", "version": "workplace-pulse-2"}]}),
            "isn't one of its survey's",
        ),
        (
            json!({"schema": 1, "entries": [{"identity": key, "survey": "civic-priorities", "version": "civic-priorities-x"}]}),
            "isn't one of its survey's",
        ),
    ] {
        let err = Preservation::parse(&serde_json::to_vec(&manifest).unwrap()).unwrap_err();
        assert!(err.contains(expected), "{manifest}: {err}");
    }
    assert!(Preservation::parse(b"not json").unwrap_err().contains("isn't JSON"));
}

#[test]
fn a_manifests_digest_is_the_sha256_of_its_exact_bytes() {
    let bytes = br#"{"schema": 1, "entries": []}"#;
    let p = Preservation::parse(bytes).unwrap();
    assert_eq!(p.digest(), Some(manifest_digest(bytes).as_str()));
    assert_eq!(manifest_digest(bytes).len(), 64);
    // The same entries with other whitespace are another manifest.
    assert_ne!(Preservation::parse(br#"{"schema":1,"entries":[]}"#).unwrap().digest(), p.digest());
    assert_eq!(Preservation::none().digest(), None);
}

// ---- Caches: only the kept versions differ, and nothing marks a result ---------------------

#[tokio::test]
async fn a_manifest_changes_models_only_through_the_versions_it_keeps() {
    let code = one("civic-priorities", Some("s-1"), true);
    let none = compiler(Preservation::none()).model(&code, &json!({})).await.unwrap();
    let empty = compiler(manifest(json!([]))).model(&code, &json!({})).await.unwrap();
    let same = compiler(manifest(json!([
        {"identity": ik("civic-priorities", "s-1"), "survey": "civic-priorities", "version": "civic-priorities-6"}
    ])))
    .model(&code, &json!({}))
    .await
    .unwrap();
    let kept = compiler(manifest(json!([
        {"identity": ik("civic-priorities", "s-1"), "survey": "civic-priorities", "version": "civic-priorities-3"}
    ])))
    .model(&code, &json!({}))
    .await
    .unwrap();
    // No metadata: a manifest that keeps what the draw serves gives the identical model.
    assert_eq!(none.digest(), empty.digest());
    assert_eq!(none.digest(), same.digest());
    // One that keeps another version is another model (and the API keys its caches by the
    // generation, which a manifest change moves: preservation.lock.json).
    assert_ne!(none.digest(), kept.digest());
    let text = serde_json::to_string(&kept.to_json()).unwrap();
    assert!(!text.contains("preserv"), "no preservation metadata in a model");
    let out = compiled(
        &compiler(manifest(json!([
            {"identity": ik("civic-priorities", "s-1"), "survey": "civic-priorities", "version": "civic-priorities-3"}
        ]))),
        &code,
        &json!({}),
    )
    .await;
    assert!(!out.to_string().contains("preserv"), "no preservation metadata in a result");
}

// ---- The committed lock and this build -------------------------------------------------------

#[test]
fn this_build_embeds_the_manifest_the_lock_names() {
    let lock = Lock::embedded().unwrap();
    assert_eq!(lock.label_problem(), None);
    let embedded = Preservation::embedded().unwrap();
    assert_eq!(embedded.digest(), lock.manifest.as_deref());
    embedded.validate(&Files::installed()).unwrap();
    // The server reports the same, and never an entry.
    let status = graffiticode_l0000::Dialect::status(&L0182::default()).unwrap();
    assert_eq!(status["preservation"]["manifest"], json!(lock.manifest));
    assert_eq!(status["preservation"]["generation"], json!(lock.generation));
    assert_eq!(status["preservation"]["entries"], json!(embedded.len()));
}

#[test]
fn a_lock_labels_its_generation_by_the_manifest_digest() {
    let digest = "0123456789abcdef".repeat(4);
    let lock = |generation: &str, manifest: Option<&str>| Lock {
        generation: generation.into(),
        manifest: manifest.map(str::to_owned),
    };
    assert_eq!(lock("rust-1", None).label_problem(), None);
    assert_eq!(lock("rust-2-p01234567", Some(&digest)).label_problem(), None);
    assert!(lock("rust-2", Some(&digest)).label_problem().is_some());
    assert!(lock("rust-2-pdeadbeef", Some(&digest)).label_problem().is_some());
    assert!(lock("rust-2-p01234567", None).label_problem().is_some());
    for bad in [
        r#"{"schema":1,"generation":"rust-1"}"#,
        r#"{"schema":1,"generation":"","manifest":null}"#,
        r#"{"schema":1,"generation":"rust-1","manifest":"abc"}"#,
        r#"{"schema":2,"generation":"rust-1","manifest":null}"#,
        r#"{"schema":1,"generation":"rust-1","manifest":null,"x":1}"#,
    ] {
        assert!(Lock::parse(bad).is_err(), "{bad}");
    }
}
