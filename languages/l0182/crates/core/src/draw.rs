// SPDX-License-Identifier: MIT

//! Which version compile and ordinary plan interpretation serve for a `survey` occurrence (`docs/c4-identity-alternative.md`
//! I1). A pure function of the identity: no memory, no store, the same on every instance and
//! after every restart.
//!
//! - **A named version** (`civic-priorities-7`) is that file, served as the id as written.
//! - **A survey id with a session** is served `candidates[session_pick(ref, session, n)]`, the
//!   candidates sorted by instance name. The session is the item's, folded into every program
//!   it produces, so every revision of a response is checked against the version its
//!   respondent saw.
//! - **A survey id without a session** takes the stateless pick
//!   ([`assigned::pick`](crate::assigned::pick)): the program's digest, the ref and the
//!   occurrence's ordinal among that ref's sessionless occurrences.
//!
//! Balancing is uniform at random, not exact: the per-process draw without replacement this
//! replaced lost its marks on every restart and between instances anyway.

use graffiticode_l0000::{Diagnostic, Evaluator};
use sha2::{Digest, Sha256};

use crate::assigned::{self, Resolved};
use crate::js::{Js, js_string};
use crate::source::{Loaded, SurveySource, parse};
use crate::survey::Asked;

/// The pick for an identity with a session: SHA-256 over the UTF-8 text `"<ref>\n<session>"`, its
/// first eight bytes read as a big-endian `u64`, modulo `n`.
pub fn session_pick(survey: &str, session: &str, n: usize) -> usize {
    let hash = Sha256::digest(format!("{survey}\n{session}").as_bytes());
    let mut first = [0u8; 8];
    first.copy_from_slice(&hash[..8]);
    (u64::from_be_bytes(first) % n as u64) as usize
}

/// Resolves one occurrence for compile or ordinary plan interpretation.
pub fn resolve(cx: &mut Evaluator<'_>, source: &dyn SurveySource, asked: &Asked) -> Resolved {
    let mut candidates = match source.candidates(&asked.id) {
        Ok(candidates) => candidates,
        Err(message) => return Resolved::Refused(Diagnostic::new(message)),
    };
    let survey = js_string(&asked.id);
    if source.named(&asked.id) {
        return match candidates.first() {
            Some(chosen) => match parse(&chosen.instance, &chosen.text) {
                Ok(data) => Resolved::Loaded(Loaded { instance: asked.id.clone(), data }),
                Err(message) => Resolved::Refused(Diagnostic::new(message)),
            },
            None => Resolved::Refused(Diagnostic::new(source.missing(&asked.id))),
        };
    }
    let Some(session) = asked.session.as_deref() else {
        return assigned::sessionless(cx, source, asked, &survey, candidates);
    };
    if candidates.is_empty() {
        return Resolved::Refused(Diagnostic::new(source.missing(&asked.id)));
    }
    candidates.sort_by(|a, b| a.instance.cmp(&b.instance));
    let chosen = &candidates[session_pick(&survey, session, candidates.len())];
    match parse(&chosen.instance, &chosen.text) {
        Ok(data) => Resolved::Loaded(Loaded { instance: Js::Str(chosen.instance.clone()), data }),
        Err(message) => Resolved::Refused(Diagnostic::new(message)),
    }
}
