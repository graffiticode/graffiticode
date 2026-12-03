// SPDX-License-Identifier: MIT

//! Static preservation: versions an owner has decided to keep serving for particular programs or
//! identities, consulted by the ordinary draw ([`crate::draw::resolve`]) before it picks. It is
//! a fixed input to compile and model construction, the same on every instance: no store, no
//! exchange, no memory, and nothing in a survey result or a model says it was consulted.
//!
//! **Keys.**
//! - The **program key** is the lower-case hex SHA-256 of the stored program's canonical JSON
//!   ([`program_key`]): object keys sorted by UTF-16 code units, no whitespace, numbers and
//!   strings as ECMAScript's `JSON.stringify` writes them. It is the kernel's
//!   [`args_digest`](graffiticode_l0000::canonical::args_digest), the same bytes as
//!   `@graffiticode/common/canonical`'s `canonicalDigest`. Shared vectors
//!   (`tests/preservation-vectors.json`) pin both sides.
//! - The **identity key** is the hex SHA-256 of `"<survey ref>\n<session>"` ([`identity_key`]),
//!   the text [`session_pick`](crate::draw::session_pick) already hashes.
//!
//! **Entries** (schema 1):
//!
//! ```json
//! { "schema": 1, "entries": [
//!   { "program": "<program key>", "identity": "<identity key>", "survey": "workplace-pulse", "version": "workplace-pulse-2" },
//!   { "identity": "<identity key>", "survey": "civic-priorities", "version": "civic-priorities-6" }
//! ] }
//! ```
//!
//! An entry with `program` applies to that survey identity in that one program, so a program with
//! several surveys has an entry per identity. An entry without it applies to the identity in any
//! program. Precedence at an occurrence:
//!
//! 1. a version the program names is served as itself (no entry may name a named ref);
//! 2. the program-and-identity entry;
//! 3. the identity entry;
//! 4. the ordinary draw.
//!
//! Two entries for one key are refused when the manifest loads, whether or not their versions
//! agree: conflicting evidence is reported to whoever builds the manifest, and never becomes a
//! runtime behaviour by itself. So are two entries that label one identity key with different
//! surveys. An identity key is a hash, so a label can't be checked against it when the manifest
//! loads; at an occurrence, a matched entry whose survey isn't the occurrence's is refused with a
//! diagnostic, never skipped for the draw. A program entry that disagrees with its identity's entry is
//! allowed (the program entry wins) and is listed by [`Preservation::conflicts`].
//!
//! **The manifest is a private build input.** `build.rs` embeds the file named by
//! `L0182_PRESERVATION_MANIFEST` and verifies its full SHA-256 against
//! `preservation.lock.json`, which is committed with the generation label the manifest ships
//! under. Without the variable the lock must name no manifest, and nothing is preserved.

use std::collections::{BTreeMap, HashMap};

use serde_json::Value as Json;
use sha2::{Digest, Sha256};

use crate::js::Js;
use crate::source::SurveySource;

/// The manifest schema this build reads.
pub const SCHEMA: u64 = 1;

/// The program key: hex SHA-256 of the program's canonical JSON.
pub fn program_key(program: &Json) -> String {
    graffiticode_l0000::canonical::args_digest(program)
}

/// The identity key: hex SHA-256 of `"<survey ref>\n<session>"`.
pub fn identity_key(survey: &str, session: &str) -> String {
    hex::encode(Sha256::digest(format!("{survey}\n{session}").as_bytes()))
}

/// One preserved version.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Entry {
    /// The program key, or `None` for an entry that applies to the identity in any program.
    pub program: Option<String>,
    pub identity: String,
    pub survey: String,
    pub version: String,
}

/// A program entry whose version differs from its identity's entry (reported, not refused).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Conflict {
    pub identity: String,
    pub program: String,
    pub program_version: String,
    pub identity_version: String,
}

/// The loaded manifest. [`Preservation::none`] preserves nothing.
#[derive(Clone, Debug, Default)]
pub struct Preservation {
    digest: Option<String>,
    by_program: HashMap<(String, String), Entry>,
    by_identity: HashMap<String, Entry>,
}

fn is_key(s: &str) -> bool {
    s.len() == 64 && s.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

fn is_ref(s: &str) -> bool {
    let mut bytes = s.bytes();
    matches!(bytes.next(), Some(b) if b.is_ascii_lowercase() || b.is_ascii_digit())
        && bytes.all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
}

/// The hex SHA-256 of a manifest's exact bytes.
pub fn manifest_digest(bytes: &[u8]) -> String {
    hex::encode(Sha256::digest(bytes))
}

impl Preservation {
    /// Preserves nothing: every occurrence takes the ordinary draw.
    pub fn none() -> Self {
        Preservation::default()
    }

    /// Whether this manifest preserves anything.
    pub fn is_empty(&self) -> bool {
        self.by_program.is_empty() && self.by_identity.is_empty()
    }

    /// The full SHA-256 of the manifest's bytes, or `None` for no manifest.
    pub fn digest(&self) -> Option<&str> {
        self.digest.as_deref()
    }

    /// How many entries it holds.
    pub fn len(&self) -> usize {
        self.by_program.len() + self.by_identity.len()
    }

    /// Reads a manifest. Errors are fixed text with entry positions, never an entry's keys.
    pub fn parse(bytes: &[u8]) -> Result<Self, String> {
        let json: Json =
            serde_json::from_slice(bytes).map_err(|_| "preservation: the manifest isn't JSON".to_owned())?;
        let top = json.as_object().ok_or("preservation: the manifest must be an object")?;
        if top.keys().any(|k| k != "schema" && k != "entries") {
            return Err("preservation: the manifest has a field other than schema and entries".to_owned());
        }
        if top.get("schema").and_then(Json::as_u64) != Some(SCHEMA) {
            return Err(format!("preservation: the manifest's schema must be {SCHEMA}"));
        }
        let entries = top.get("entries").and_then(Json::as_array).ok_or("preservation: entries must be a list")?;
        let mut by_program: HashMap<(String, String), (usize, Entry)> = HashMap::new();
        let mut by_identity: HashMap<String, (usize, Entry)> = HashMap::new();
        let mut problems: Vec<String> = Vec::new();
        // The survey each identity key is labelled with, and the first entry that said so: every
        // entry for one identity (program-scoped or not) must name the same survey.
        let mut labels: HashMap<String, (usize, String)> = HashMap::new();
        for (n, raw) in entries.iter().enumerate() {
            let entry = match Self::entry(n, raw) {
                Ok(entry) => entry,
                Err(problem) => {
                    problems.push(problem);
                    continue;
                }
            };
            match labels.get(&entry.identity) {
                Some((at, label)) if *label != entry.survey => {
                    problems
                        .push(format!("preservation: entries {at} and {n} label one identity with different surveys"));
                    continue;
                }
                Some(_) => {}
                None => {
                    labels.insert(entry.identity.clone(), (n, entry.survey.clone()));
                }
            }
            let earlier = match &entry.program {
                Some(program) => {
                    by_program.get(&(program.clone(), entry.identity.clone())).map(|(at, e)| (*at, e.clone()))
                }
                None => by_identity.get(&entry.identity).map(|(at, e)| (*at, e.clone())),
            };
            if let Some((at, previous)) = earlier {
                problems.push(if previous.version == entry.version {
                    format!("preservation: entries {at} and {n} repeat one key")
                } else {
                    format!("preservation: entries {at} and {n} give one key different versions (conflicting evidence)")
                });
                continue;
            }
            match &entry.program {
                Some(program) => {
                    by_program.insert((program.clone(), entry.identity.clone()), (n, entry));
                }
                None => {
                    by_identity.insert(entry.identity.clone(), (n, entry));
                }
            }
        }
        if !problems.is_empty() {
            return Err(problems.join("; "));
        }
        Ok(Preservation {
            digest: Some(manifest_digest(bytes)),
            by_program: by_program.into_iter().map(|(k, (_, e))| (k, e)).collect(),
            by_identity: by_identity.into_iter().map(|(k, (_, e))| (k, e)).collect(),
        })
    }

    fn entry(n: usize, raw: &Json) -> Result<Entry, String> {
        let bad = |what: &str| format!("preservation: entry {n} {what}");
        let obj = raw.as_object().ok_or_else(|| bad("isn't an object"))?;
        if obj.keys().any(|k| !matches!(k.as_str(), "program" | "identity" | "survey" | "version")) {
            return Err(bad("has an unknown field"));
        }
        let text = |field: &str| obj.get(field).and_then(Json::as_str).map(str::to_owned);
        let program = match obj.get("program") {
            None => None,
            Some(Json::String(p)) if is_key(p) => Some(p.clone()),
            Some(_) => return Err(bad("has a program key that isn't 64 lower-case hex digits")),
        };
        let identity = text("identity")
            .filter(|s| is_key(s))
            .ok_or_else(|| bad("needs an identity key of 64 lower-case hex digits"))?;
        let survey = text("survey").filter(|s| is_ref(s)).ok_or_else(|| bad("needs a survey ref"))?;
        let version = text("version").filter(|s| is_ref(s)).ok_or_else(|| bad("needs a version"))?;
        let numbered = version
            .strip_prefix(&survey)
            .and_then(|rest| rest.strip_prefix('-'))
            .is_some_and(|n| !n.is_empty() && n.bytes().all(|b| b.is_ascii_digit()));
        if !numbered {
            return Err(bad("names a version that isn't one of its survey's (<survey>-<n>)"));
        }
        Ok(Entry { program, identity, survey, version })
    }

    /// Checks every entry against the installed surveys: its survey is a survey with versions
    /// (not a named version), and its version is installed. Problems name entries by survey and
    /// version, never by key.
    pub fn validate(&self, source: &dyn SurveySource) -> Result<(), Vec<String>> {
        let mut problems = Vec::new();
        let mut entries: Vec<&Entry> = self.by_program.values().chain(self.by_identity.values()).collect();
        entries.sort_by(|a, b| (&a.survey, &a.version).cmp(&(&b.survey, &b.version)));
        for entry in entries {
            let id = Js::Str(entry.survey.clone());
            if source.named(&id) {
                problems.push(format!(
                    "preservation: {} names one version; only a survey with versions has entries",
                    entry.survey
                ));
                continue;
            }
            match source.candidates(&id) {
                Ok(candidates) if candidates.iter().any(|c| c.instance == entry.version) => {}
                _ => problems
                    .push(format!("preservation: {} isn't an installed version of {}", entry.version, entry.survey)),
            }
        }
        problems.dedup();
        if problems.is_empty() { Ok(()) } else { Err(problems) }
    }

    /// Program entries whose version differs from their identity's entry. Allowed (the program
    /// entry wins), and listed so a manifest's builder sees them.
    pub fn conflicts(&self) -> Vec<Conflict> {
        let mut out: Vec<Conflict> = self
            .by_program
            .iter()
            .filter_map(|((program, identity), entry)| {
                let general = self.by_identity.get(identity)?;
                (general.version != entry.version).then(|| Conflict {
                    identity: identity.clone(),
                    program: program.clone(),
                    program_version: entry.version.clone(),
                    identity_version: general.version.clone(),
                })
            })
            .collect();
        out.sort_by(|a, b| (&a.identity, &a.program).cmp(&(&b.identity, &b.program)));
        out
    }

    /// The entry for an occurrence: the program's entry for this identity, else the identity's.
    pub fn lookup(&self, program: Option<&str>, identity: &str) -> Option<&Entry> {
        program
            .and_then(|p| self.by_program.get(&(p.to_owned(), identity.to_owned())))
            .or_else(|| self.by_identity.get(identity))
    }

    /// The manifest this build embeds (`build.rs`), its digest checked again against the lock.
    pub fn embedded() -> Result<Self, String> {
        let lock = Lock::embedded()?;
        match (embedded::MANIFEST, &lock.manifest) {
            (None, None) => Ok(Preservation::none()),
            (Some(bytes), Some(expected)) if manifest_digest(bytes) == *expected => Preservation::parse(bytes),
            _ => Err("preservation: the embedded manifest doesn't match preservation.lock.json".to_owned()),
        }
    }
}

/// `preservation.lock.json`: the committed record of the manifest a build must embed.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Lock {
    /// The compile generation the manifest ships under (with a manifest, the API's
    /// `COMPILE_GENERATION_L0182` must equal it). A label: the full digest is what's verified.
    pub generation: String,
    /// The manifest's full SHA-256, or `None` for no manifest.
    pub manifest: Option<String>,
}

impl Lock {
    pub fn parse(text: &str) -> Result<Self, String> {
        let json: Json = serde_json::from_str(text).map_err(|_| "preservation.lock.json isn't JSON".to_owned())?;
        let obj: BTreeMap<&str, &Json> = json
            .as_object()
            .ok_or("preservation.lock.json must be an object")?
            .iter()
            .map(|(k, v)| (k.as_str(), v))
            .collect();
        if obj.keys().any(|k| !matches!(*k, "schema" | "generation" | "manifest")) {
            return Err("preservation.lock.json has an unknown field".to_owned());
        }
        if obj.get("schema").and_then(|v| v.as_u64()) != Some(SCHEMA) {
            return Err(format!("preservation.lock.json's schema must be {SCHEMA}"));
        }
        let generation = obj
            .get("generation")
            .and_then(|v| v.as_str())
            .filter(|g| !g.is_empty())
            .ok_or("preservation.lock.json needs a generation")?
            .to_owned();
        let manifest = match obj.get("manifest") {
            Some(Json::Null) => None,
            Some(Json::String(d)) if is_key(d) => Some(d.clone()),
            _ => return Err("preservation.lock.json's manifest is null or a full SHA-256".to_owned()),
        };
        Ok(Lock { generation, manifest })
    }

    pub fn embedded() -> Result<Self, String> {
        Lock::parse(embedded::LOCK)
    }

    /// The label rule: a manifest ships under a generation whose label ends `-p<first 8 hex
    /// digits of its digest>`; no manifest, a label without such a suffix. The label only names
    /// the manifest. The build verifies the full digest.
    pub fn label_problem(&self) -> Option<String> {
        let suffix = |label: &str| {
            label.rsplit_once("-p").is_some_and(|(_, hex)| {
                hex.len() == 8 && hex.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
            })
        };
        match &self.manifest {
            Some(digest) if !self.generation.ends_with(&format!("-p{}", &digest[..8])) => {
                Some(format!("generation {} must end -p{} for this manifest", self.generation, &digest[..8]))
            }
            None if suffix(&self.generation) => {
                Some(format!("generation {} names a manifest, but the lock has none", self.generation))
            }
            _ => None,
        }
    }
}

mod embedded {
    include!(concat!(env!("OUT_DIR"), "/preservation.rs"));
}
