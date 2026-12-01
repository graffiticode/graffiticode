// SPDX-License-Identifier: MIT

//! Where a survey's data comes from (`source.ts`).
//!
//! A program says which survey is being taken and nothing about what is in it; the compiler
//! reads the survey here. A survey is one JSON file per version, `<id>-<n>.json` in
//! `packages/core/data/`, embedded in the crate at build time (see `build.rs`).
//!
//! An id naming a survey (`civic-priorities`) is served one of its versions, chosen by a pure
//! function of the identity ([`draw`](crate::draw), `docs/c4-identity-alternative.md` I1): the
//! same version for a session on every instance, after every restart and for every revision.
//! An id naming a version (`civic-priorities-7`) loads it outright. There is no memory: the
//! per-process draw this replaced lost its sessions on every restart and between instances.
//!
//! A published version is never edited or removed, and a survey id's versions never change
//! (I2): `packages/core/published-surveys.json` records every file's digest, and a test
//! fails on any difference.
//!
//! [`SurveySource`] is the seam (`setSource` in the TypeScript): the dialect holds one, and
//! nothing else in the language changes if a survey stops coming from a file.

use serde_json::Value as Json;
use sha2::{Digest, Sha256};

use crate::js::{Js, js_string, stringify};

/// A survey file, parsed. `instance` is the version taken: its file name without the
/// extension, or the id as written when the id named the version.
pub struct Loaded {
    pub instance: Js,
    pub data: Js,
}

/// One version a survey id could be assigned (C4, `docs/c4-l0182-assignment-plan.md` decision
/// 1): its instance name and the exact bytes of its file. Its digest is the SHA-256 of those
/// bytes, so the api can retain the content an answer was given against.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Candidate {
    pub instance: String,
    pub text: String,
}

impl Candidate {
    /// The lower-case hex SHA-256 of the file's exact bytes.
    pub fn digest(&self) -> String {
        digest_of(&self.text)
    }

    /// As a request carries it: `{ instance, digest, content }`.
    pub fn to_json(&self) -> Json {
        serde_json::json!({ "instance": self.instance, "digest": self.digest(), "content": self.text })
    }
}

/// The lower-case hex SHA-256 of `text`'s bytes.
pub fn digest_of(text: &str) -> String {
    hex::encode(Sha256::digest(text.as_bytes()))
}

/// Finds the survey a program names. `id` is the program's `id` as written.
pub trait SurveySource: Send + Sync {
    /// Every version `id` could be served: one for an id naming an installed version, every
    /// version in version order for a survey id, or none. Refuses an id that is not an id.
    fn candidates(&self, id: &Js) -> Result<Vec<Candidate>, String>;

    /// The message for an id with no version, given when nothing can be served for it.
    fn missing(&self, id: &Js) -> String;

    /// Whether `id` names one version (`civic-priorities-7`) rather than a survey with versions
    /// (`civic-priorities`). A named ref is served only as itself; a survey id only as
    /// `<id>-<n>`.
    fn named(&self, id: &Js) -> bool;
}

mod embedded {
    include!(concat!(env!("OUT_DIR"), "/surveys.rs"));
}

/// The file source: the installed surveys.
pub struct Files {
    /// Each file's name without `.json`, and its text.
    files: Vec<(String, &'static str)>,
}

impl Default for Files {
    fn default() -> Self {
        Files::installed()
    }
}

/// `^[a-z0-9][a-z0-9-]*$`: nothing resembling a path reaches a file lookup.
fn is_id(id: &str) -> bool {
    let mut bytes = id.bytes();
    bytes.next().is_some_and(|b| b.is_ascii_lowercase() || b.is_ascii_digit())
        && bytes.all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
}

/// The digits after a name's last dash, when that is how it ends (`^(.*)-(\d+)$`).
fn version_of(name: &str) -> Option<(&str, &str)> {
    name.rsplit_once('-').filter(|(_, n)| !n.is_empty() && n.bytes().all(|b| b.is_ascii_digit()))
}

impl Files {
    /// The surveys installed in `packages/core/data`.
    pub fn installed() -> Files {
        let files = embedded::FILES
            .iter()
            .filter_map(|(name, text)| name.strip_suffix(".json").map(|name| (name.to_owned(), *text)))
            .collect();
        Files { files }
    }

    /// Every installed file, as `(name without .json, text)`, for the published-surveys check.
    pub fn files(&self) -> impl Iterator<Item = (&str, &'static str)> {
        self.files.iter().map(|(name, text)| (name.as_str(), *text))
    }

    fn text(&self, instance: &str) -> Option<&'static str> {
        self.files.iter().find(|(name, _)| name == instance).map(|(_, text)| *text)
    }

    /// The versions of a survey, in version order.
    fn instances_of(&self, id: &str) -> Vec<String> {
        let mut found: Vec<(f64, &str)> = self
            .files
            .iter()
            .filter_map(|(name, _)| {
                let n = name.strip_prefix(id)?.strip_prefix('-')?;
                (!n.is_empty() && n.bytes().all(|b| b.is_ascii_digit()))
                    .then(|| (n.parse().unwrap_or(f64::NAN), name.as_str()))
            })
            .collect();
        found.sort_by(|a, b| a.0.total_cmp(&b.0));
        found.into_iter().map(|(_, name)| name.to_owned()).collect()
    }

    /// Every survey there is, for the "no such survey" message.
    fn survey_ids(&self) -> Vec<String> {
        let mut ids: Vec<String> = self
            .files
            .iter()
            .filter_map(|(name, _)| version_of(name).map(|(id, _)| id).filter(|id| !id.is_empty()))
            .map(str::to_owned)
            .collect();
        ids.sort();
        ids.dedup();
        ids
    }
}

/// A survey file's text, parsed; the message names the file when it is not JSON.
pub fn parse(instance: &str, text: &str) -> Result<Js, String> {
    let json: Json = serde_json::from_str(text).map_err(|e| {
        format!(
            "survey: {instance}.json is not readable JSON — {e}. The survey's data is broken; this is not something the program can fix."
        )
    })?;
    Ok(Js::from_json(&json))
}

fn not_an_id(id: &Js) -> String {
    format!(
        "survey: {} is not a survey id. An id is lower-case letters, digits and dashes, e.g. id \"civic-priorities\".",
        stringify(id)
    )
}

impl Files {
    fn no_survey(&self, id: &Js) -> String {
        let available = self.survey_ids();
        format!(
            "survey: there is no survey with id {}. {}",
            stringify(id),
            if available.is_empty() {
                "No surveys are installed on this language server.".to_owned()
            } else {
                format!("The surveys available are: {}.", available.join(", "))
            }
        )
    }
}

impl SurveySource for Files {
    fn candidates(&self, id: &Js) -> Result<Vec<Candidate>, String> {
        let text = js_string(id);
        if !is_id(&text) {
            return Err(not_an_id(id));
        }
        // As `load` decides: an id naming a version is that version alone (none, once removed).
        if self.named(id) {
            return Ok(self
                .text(&text)
                .map(|file| Candidate { instance: text.clone(), text: file.to_owned() })
                .into_iter()
                .collect());
        }
        Ok(self
            .instances_of(&text)
            .into_iter()
            .filter_map(|instance| self.text(&instance).map(|file| Candidate { instance, text: file.to_owned() }))
            .collect())
    }

    fn missing(&self, id: &Js) -> String {
        self.no_survey(id)
    }

    /// Named when it ends in `-<n>` and that file is installed. When it
    /// isn't, named still, unless versions of it (`<id>-<m>`) are installed: a named version
    /// stays named once its file is removed. No installed survey id ends in `-<n>` (a test pins
    /// that), so the two readings never compete.
    fn named(&self, id: &Js) -> bool {
        let text = js_string(id);
        version_of(&text).is_some() && (self.text(&text).is_some() || self.instances_of(&text).is_empty())
    }
}

/// One survey, served whatever id is asked for, as `{id}-1` — the shape the TypeScript suite's
/// `setSource` fixtures take, and the conformance test's.
pub struct Fixture(pub Json);

impl SurveySource for Fixture {
    fn candidates(&self, id: &Js) -> Result<Vec<Candidate>, String> {
        Ok(vec![Candidate { instance: format!("{}-1", js_string(id)), text: self.0.to_string() }])
    }

    fn missing(&self, id: &Js) -> String {
        format!("survey: there is no survey with id {}.", stringify(id))
    }

    /// A fixture is served as `<id>-1` whatever the id, so every id is a survey id.
    fn named(&self, _id: &Js) -> bool {
        false
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn str(s: &str) -> Js {
        Js::Str(s.to_owned())
    }

    #[test]
    fn the_surveys_are_embedded() {
        let files = Files::default();
        assert!(files.survey_ids().contains(&"civic-priorities".to_owned()));
        let versions = files.instances_of("civic-priorities");
        assert_eq!(versions.len(), 12);
        // In version order, not name order.
        assert_eq!(versions[1], "civic-priorities-2");
        assert_eq!(versions[11], "civic-priorities-12");
        // `civic` is not a prefix match.
        assert!(files.instances_of("civic").is_empty());
    }

    #[test]
    fn a_named_version_is_its_only_candidate() {
        let files = Files::default();
        let named = files.candidates(&str("civic-priorities-7")).unwrap();
        assert_eq!(named.len(), 1);
        assert_eq!(named[0].instance, "civic-priorities-7");
        assert_eq!(files.candidates(&str("civic-priorities")).unwrap().len(), 12);
        assert!(files.candidates(&str("civic-priorities-99")).unwrap().is_empty());
    }

    #[test]
    fn no_installed_survey_id_looks_like_a_named_version() {
        let files = Files::default();
        for id in files.survey_ids() {
            assert!(version_of(&id).is_none(), "{id} ends in -<n>, so a ref to it reads as a named version");
            assert!(!files.named(&str(&id)), "{id}");
        }
        assert!(files.named(&str("civic-priorities-3")));
        assert!(files.named(&str("civic-priorities-99"))); // removed, or never installed: still named
        assert!(!files.named(&str("civic-priorities")));
    }

    #[test]
    fn an_id_that_is_not_an_id_is_refused_before_any_lookup() {
        let files = Files::default();
        for bad in ["../spec/spec", "/etc/passwd", "civic-priorities/../..", "-leading", "Civic", ""] {
            let error = files.candidates(&str(bad)).err().unwrap();
            assert!(error.contains("is not a survey id"), "{bad}: {error}");
        }
        let error = files.missing(&str("no-such-survey"));
        assert!(error.contains("there is no survey with id \"no-such-survey\""));
        assert!(error.contains("civic-priorities"));
    }
}
