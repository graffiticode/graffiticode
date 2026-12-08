// SPDX-License-Identifier: MIT

//! Admission of protected functions: the early half of delegated API permissions. A protected
//! function is one whose evaluation exercises an external API through a connection. The broker
//! enforces authority at the call; this pass rejects early, so a program is never begun that
//! would have to be abandoned halfway, after earlier external calls had already happened.
//!
//! Coverage for EXPLICIT calls comes from scanning every node in the pool by tag, not from
//! walking the tree. The parser lowers every call of a lexicon function — top level,
//! parenthesized, under a branch, inside a lambda, bound by `let` — to a node carrying that
//! function's tag, so no dialect can skip one. It is conservative: a protected call in dead
//! code is still admitted or refused.
//!
//! The scan does NOT cover protected behavior a dialect performs without a protected node in
//! the source: implicit operations (signing every render, say) and any call constructed at run
//! time. A dialect must declare those as implicit protected functions, which are admitted for
//! every compile of that language.

use std::collections::HashSet;
use std::sync::Arc;

use async_trait::async_trait;
use serde_json::Value as Json;

use crate::ast::Ast;
use crate::dialect::Dialect;
use crate::error::Diagnostic;
use crate::exec::{ExecContext, Grant};
use crate::preflight::{StageManifest, binding_problems};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ProtectedKind {
    Read,
    Write,
    Sign,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ProtectedFunction {
    /// The permission key: the stable function name a grant names.
    pub name: String,
    pub kind: ProtectedKind,
}

impl ProtectedFunction {
    pub fn new(name: impl Into<String>, kind: ProtectedKind) -> Self {
        Self { name: name.into(), kind }
    }
}

/// What a dialect asks the broker to do for one protected call.
#[derive(Clone, Debug, PartialEq)]
pub struct ProtectedCall {
    pub function: String,
    pub op: String,
    pub payload: Json,
    /// Stable within the invocation for the same node and ordinal (see
    /// [`ExecContext::next_occurrence`]), so a retried save reproduces the same operation ids.
    pub occurrence_id: String,
}

/// A protected call that did not return an outcome.
#[derive(Debug, thiserror::Error)]
pub enum ProtectedCallError {
    #[error("{0} was not admitted for this invocation")]
    NotAdmitted(String),
    #[error("no protected-operation client is configured")]
    NoClient,
    #[error("no policy session for this invocation")]
    NoSession,
    /// Policy or the broker answered with a refusal. `reason` and `category` are theirs (an
    /// older service sends no category).
    #[error("{path} failed ({status})")]
    Rejected { path: String, status: u16, reason: Option<String>, category: Option<String>, effect_unknown: bool },
    /// No answer at all.
    #[error("{path} unreachable")]
    Unreachable { path: String, effect_unknown: bool },
    #[error("the session from policy did not verify")]
    BadSession,
    #[error("{0}")]
    Unavailable(String),
    /// Replay (B6): this occurrence has no recorded result, so nothing can answer it.
    #[error("occurrence {0} has no recorded result")]
    NotRecorded(String),
    /// Replay (B6): the call's arguments aren't the ones the occurrence was recorded with.
    #[error("occurrence {0} was recorded with other arguments")]
    ArgsMismatch(String),
    /// A repair (B6): this occurrence is recorded but neither completed nor selected, so the
    /// stage stops before it.
    #[error("occurrence {0} is not selected by this repair")]
    NotSelected(String),
}

impl ProtectedCallError {
    pub fn reason(&self) -> Option<&str> {
        match self {
            Self::Rejected { reason, .. } => reason.as_deref(),
            Self::NoSession => Some("no-session"),
            Self::BadSession => Some("bad-session"),
            Self::Unavailable(_) => Some("unavailable"),
            Self::NotRecorded(_) => Some("not-recorded"),
            Self::ArgsMismatch(_) => Some("args-mismatch"),
            Self::NotSelected(_) => Some("not-selected"),
            Self::NotAdmitted(_) | Self::NoClient | Self::Unreachable { .. } => None,
        }
    }

    pub fn category(&self) -> Option<&str> {
        match self {
            Self::Rejected { category, .. } => category.as_deref(),
            _ => None,
        }
    }

    /// Whether this refusal is temporary (C5): policy or the broker couldn't decide now (429 or
    /// 503, or an `unavailable` category), or no answer came before anything could act. A later
    /// attempt may succeed, so a command stage that meets one resumes later rather than failing
    /// ([`crate::ExecContext::resume_later`]). Never a refusal whose effect is unknown.
    pub fn is_temporary(&self) -> bool {
        match self {
            Self::Rejected { status, category, effect_unknown: false, .. } => {
                matches!(status, 429 | 503) || category.as_deref() == Some("unavailable")
            }
            Self::Unreachable { effect_unknown: false, .. } | Self::Unavailable(_) => true,
            _ => false,
        }
    }

    /// Whether the broker was asked to act and its answer was lost, so the provider may have
    /// changed: an uncertain write, not a refusal.
    pub fn effect_unknown(&self) -> bool {
        matches!(self, Self::Rejected { effect_unknown: true, .. } | Self::Unreachable { effect_unknown: true, .. })
    }
}

/// The function names an invocation may call through its connection, and the session that
/// later mints execution tokens for them.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct PolicySnapshot {
    pub allowed: Vec<String>,
    pub session_token: Option<String>,
    /// Under a plan: the stage binding policy signed into the session.
    pub bind: Option<Json>,
}

impl PolicySnapshot {
    /// Reads the `allowed` list of a policy response. It is accepted only if it is exactly
    /// well-formed: a malformed list allows nothing, because partially honoring it would let a
    /// corrupted or mismatched response grant whatever valid-looking strings it happens to hold.
    pub fn parse_allowed(response: &Json) -> Option<Vec<String>> {
        response
            .as_object()?
            .get("allowed")?
            .as_array()?
            .iter()
            .map(|name| name.as_str().filter(|name| !name.is_empty()).map(str::to_owned))
            .collect()
    }
}

pub struct SnapshotRequest<'a> {
    pub exec: &'a ExecContext,
    pub lang_id: &'a str,
    pub functions: &'a [String],
    /// Under a plan: this stage's own manifest, which policy compares with what the plan pins.
    pub manifest: Option<&'a StageManifest>,
}

/// A system session from policy: one a compile with no connection of its own runs under, on a
/// Graffiticode-owned connection whose credential only the broker holds.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct PreviewSession {
    /// What policy says the session may do. A malformed list is empty.
    pub allowed: Vec<String>,
    pub session_token: Option<String>,
}

/// The policy authority and credential broker, as the kernel sees them.
#[async_trait]
pub trait PolicyClient: Send + Sync {
    /// Fetched once per compile, covering every protected function the program contains.
    async fn snapshot(&self, request: SnapshotRequest<'_>) -> Result<PolicySnapshot, ProtectedCallError>;

    /// Performs one admitted protected call. A client that only admits leaves this alone.
    async fn invoke(&self, _session_token: &str, _call: &ProtectedCall) -> Result<Json, ProtectedCallError> {
        Err(ProtectedCallError::NoClient)
    }

    /// A system session for previews in `lang_id`, for a compile that selected no connection.
    /// It carries no user: policy issues it to this compiler's own identity, on the connection
    /// it has configured for the language, if any. See [`ExecContext::open_system_session`].
    /// `preview_context`: the gateway's preview context (I3p), forwarded unread, if it sent one.
    async fn preview_session(
        &self,
        _lang_id: &str,
        _preview_context: Option<&str>,
    ) -> Result<PreviewSession, ProtectedCallError> {
        Err(ProtectedCallError::NoClient)
    }

    /// A command stage's session, as the gateway obtained it from policy (B5): its functions and
    /// the stage binding policy signed into it, once its signature checks out. The compiler asks
    /// policy for nothing here; policy re-checks everything at mint.
    async fn command_session(&self, _session_token: &str) -> Result<PolicySnapshot, ProtectedCallError> {
        Err(ProtectedCallError::NoClient)
    }

    /// Binds one occurrence of a command's intent under its session, before it is minted
    /// (`POST /v1/command-occurrences`, B5 §4).
    async fn bind_occurrence(
        &self,
        _session_token: &str,
        _binding: &OccurrenceBinding,
    ) -> Result<(), ProtectedCallError> {
        Err(ProtectedCallError::NoClient)
    }

    /// A capture's reservation under its command session (`POST /v1/command-reservations`, C5
    /// decision 9): the item's next capture sequence, once per occurrence, and the staged digest
    /// once there is one. `item` is the item the program names (a bound scope's comes only from
    /// here).
    async fn reserve(
        &self,
        _session_token: &str,
        _request: &ReserveRequest,
    ) -> Result<Reservation, ProtectedCallError> {
        Err(ProtectedCallError::NoClient)
    }

    /// A capture's rendered PNG, staged once for its reserved occurrence
    /// (`POST /v1/command-stagings`, C5 decision 9). What was staged first stands.
    async fn stage(
        &self,
        _session_token: &str,
        _occurrence_id: &str,
        _png: &[u8],
    ) -> Result<Staged, ProtectedCallError> {
        Err(ProtectedCallError::NoClient)
    }

    /// A command's observation under its session (`POST /v1/command-observations`, B5 §5): with
    /// no `text`, the recorded one if there is one; with `text`, records it once and returns
    /// whichever was recorded first.
    async fn observe(
        &self,
        _session_token: &str,
        _key: &str,
        _text: Option<&str>,
    ) -> Result<Option<String>, ProtectedCallError> {
        Err(ProtectedCallError::NoClient)
    }
}

/// A capture occurrence to reserve (C5 decision 9).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ReserveRequest {
    pub occurrence_id: String,
    pub intent_id: String,
    pub expansion_key: Option<String>,
    pub item: String,
}

/// What policy recorded for a capture: its item and sequence, whether it was counted under the
/// public-capture exception, and the staged digest once staged.
/// A Policy render grant (C5): lets the camera render exactly one private item's pinned task for
/// this capture, as the command's subject, for five minutes at most. Its token is a credential:
/// it is never printed, and travels only in the `Graffiticode-Render-Grant` header.
#[derive(Clone, PartialEq, Eq)]
pub struct RenderGrant {
    token: String,
    /// When it expires, in epoch milliseconds.
    pub expires_at: u64,
}

impl RenderGrant {
    pub fn new(token: String, expires_at: u64) -> Self {
        Self { token, expires_at }
    }

    /// The grant itself, to send in its header and nowhere else.
    pub fn token(&self) -> &str {
        &self.token
    }
}

impl std::fmt::Debug for RenderGrant {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("RenderGrant").field("token", &"[redacted]").field("expires_at", &self.expires_at).finish()
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Reservation {
    pub item: String,
    pub capture_sequence: u64,
    pub public_capture: bool,
    pub staged: Option<StagedDigest>,
    /// A private item's render grant, while it is still to be rendered (C5). None for a public
    /// item, and once staged.
    pub render_grant: Option<RenderGrant>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct StagedDigest {
    pub sha256: String,
    pub size: u64,
}

/// A staged capture, as policy recorded it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Staged {
    pub item: String,
    pub capture_sequence: u64,
    pub sha256: String,
    pub size: u64,
}

/// One occurrence of a command's intent, as policy binds it before any token is minted for it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct OccurrenceBinding {
    pub occurrence_id: String,
    pub intent_id: String,
    pub expansion_key: Option<String>,
    /// The payload's exact JSON text.
    pub args: String,
    /// The broker's digest of the payload, which the execution token carries.
    pub argd: String,
}

/// Decides every protected function before the program runs: one missing from the policy
/// snapshot is an error, so evaluation never begins. A granted function (a write included)
/// then runs whenever the program calls it. The snapshot is fetched once, only when protected
/// functions are present, and fails closed: no policy client, a failed fetch, or a malformed
/// response means nothing is allowed.
pub(crate) async fn admit(
    ast: &Ast,
    dialect: &dyn Dialect,
    policy: Option<&Arc<dyn PolicyClient>>,
    exec: &mut ExecContext,
) -> Vec<Diagnostic> {
    let protected = dialect.protected_functions();
    // Implicit operations have no node; they are required by every compile.
    let implicit = dialect.implicit_protected_functions().iter().map(|function| (None, function));
    let explicit = ast.nodes().filter_map(|(id, node)| match node {
        crate::ast::Node::Form { op, .. } => {
            protected.iter().find(|(tag, _)| tag == op.tag()).map(|(_, function)| (Some(id), function))
        }
        _ => None,
    });
    let found: Vec<_> = implicit.chain(explicit).collect();
    if found.is_empty() {
        return Vec::new();
    }
    // Nothing is granted, and the language's own fallback answers each protected call.
    if exec.connection_id().is_none() && dialect.degrades_without_connection() {
        return Vec::new();
    }
    // A write must be visible in the program: an implicit one would run on every compile
    // without the program ever asking for it.
    if let Some((_, function)) =
        found.iter().find(|(id, function)| id.is_none() && function.kind == ProtectedKind::Write)
    {
        return vec![Diagnostic::new(format!("Implicit protected function {} cannot be a write.", function.name))];
    }

    let writes = found.iter().filter(|(_, f)| f.kind == ProtectedKind::Write).map(|(_, f)| f.name.clone()).collect();
    let mut grant = Grant { allowed: HashSet::new(), writes, session_token: None, policy: None };
    // A view of a published item has no user: it carries the publication's invocation token
    // instead, and policy confines it to view-safe functions.
    let has_principal = exec.uid().is_some() || exec.invocation_token().is_some();
    if let Some(policy) = policy
        && exec.connection_id().is_some()
        && has_principal
    {
        let mut functions: Vec<String> = Vec::new();
        for (_, function) in &found {
            if !functions.contains(&function.name) {
                functions.push(function.name.clone());
            }
        }
        let request = SnapshotRequest { exec, lang_id: dialect.lang_id(), functions: &functions, manifest: None };
        match policy.snapshot(request).await {
            Ok(snapshot) => {
                grant.allowed = snapshot.allowed.into_iter().collect();
                grant.session_token = snapshot.session_token;
                grant.policy = Some(Arc::clone(policy));
            }
            Err(err) => {
                tracing::warn!(error = %err, "policy snapshot failed");
                return vec![Diagnostic::new("Permission check is unavailable; protected functions cannot run.")];
            }
        }
    }

    let errors = found
        .iter()
        .filter(|(_, function)| !grant.allowed.contains(&function.name))
        .map(|(id, function)| {
            let message = if exec.connection_id().is_some() {
                format!("{} is not permitted through the selected connection.", function.name)
            } else {
                format!("{} requires a connection that permits it.", function.name)
            };
            Diagnostic::at(message, id.and_then(|id| ast.span(id)))
        })
        .collect();
    exec.set_grant(grant);
    errors
}

/// Admission for a stage of an admitted plan. Every stage of a planned chain is bound,
/// including one whose language has no protected functions: the compiler asks policy for the
/// stage's session with its own manifest, and executes only if the binding policy signed
/// agrees with what it is about to run (revision, image, program, source and options digests,
/// language, functions). Any failure refuses the compile before the program starts.
pub(crate) async fn admit_planned(
    dialect: &dyn Dialect,
    policy: Option<&Arc<dyn PolicyClient>>,
    exec: &mut ExecContext,
    manifest: &StageManifest,
) -> Vec<Diagnostic> {
    let Some(policy) = policy else {
        return vec![Diagnostic::new("This compiler can't run an admitted plan: no permission service is configured.")];
    };
    let request = SnapshotRequest {
        exec,
        lang_id: dialect.lang_id(),
        functions: &manifest.required_functions,
        manifest: Some(manifest),
    };
    let snapshot = match policy.snapshot(request).await {
        Ok(snapshot) => snapshot,
        Err(err) => {
            tracing::warn!(error = %err, "policy snapshot failed for a planned stage");
            let reason = err.reason().map(|reason| format!(" ({reason})")).unwrap_or_default();
            return vec![Diagnostic::new(format!("Permission check is unavailable; this stage cannot run{reason}."))];
        }
    };
    let problems = binding_problems(snapshot.bind.as_ref(), manifest);
    if !problems.is_empty() {
        return vec![Diagnostic::new(format!(
            "This compiler is not the one the admitted plan pins ({}).",
            problems.join(", ")
        ))];
    }
    let writes = dialect
        .protected_functions()
        .iter()
        .filter(|(_, f)| f.kind == ProtectedKind::Write && manifest.required_functions.contains(&f.name))
        .map(|(_, f)| f.name.clone())
        .collect();
    exec.set_grant(Grant {
        allowed: snapshot.allowed.into_iter().collect(),
        writes,
        session_token: snapshot.session_token,
        policy: Some(Arc::clone(policy)),
    });
    Vec::new()
}

/// Admission for a command stage (B5 §6 step 3): the session the gateway obtained from policy for
/// this stage, checked as for a planned stage — this compiler must be the one the plan pins — and
/// the model's intents, which are all a `start` may execute.
pub(crate) async fn admit_command(
    dialect: &dyn Dialect,
    policy: Option<&Arc<dyn PolicyClient>>,
    exec: &mut ExecContext,
    manifest: &StageManifest,
    session_token: &str,
    intents: Vec<crate::model::Intent>,
) -> Vec<Diagnostic> {
    let Some(policy) = policy else {
        return vec![Diagnostic::new("This compiler can't run a command: no permission service is configured.")];
    };
    let snapshot = match policy.command_session(session_token).await {
        Ok(snapshot) => snapshot,
        Err(err) => {
            tracing::warn!(error = %err, "command session refused");
            return vec![
                Diagnostic::new("This command's session isn't valid for this compiler.")
                    .with_code("bad-session")
                    .with_public_fields(&crate::public_error::RecoveryContext::default()),
            ];
        }
    };
    let problems = binding_problems(snapshot.bind.as_ref(), manifest);
    if !problems.is_empty() {
        return vec![Diagnostic::new(format!(
            "This compiler is not the one the admitted plan pins ({}).",
            problems.join(", ")
        ))];
    }
    let writes = dialect
        .protected_functions()
        .iter()
        .filter(|(_, f)| f.kind == ProtectedKind::Write && manifest.required_functions.contains(&f.name))
        .map(|(_, f)| f.name.clone())
        .collect();
    exec.set_grant(Grant {
        allowed: snapshot.allowed.into_iter().collect(),
        writes,
        session_token: Some(session_token.to_owned()),
        policy: Some(Arc::clone(policy)),
    });
    exec.set_command(intents);
    Vec::new()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn a_snapshot_is_all_or_nothing() {
        assert_eq!(
            PolicySnapshot::parse_allowed(&json!({ "allowed": ["a", "b"] })),
            Some(vec!["a".into(), "b".into()])
        );
        assert_eq!(PolicySnapshot::parse_allowed(&json!({ "allowed": [] })), Some(vec![]));
        for malformed in [
            json!(null),
            json!([]),
            json!({}),
            json!({ "allowed": "a" }),
            json!({ "allowed": ["a", 1] }),
            json!({ "allowed": ["a", ""] }),
        ] {
            assert_eq!(PolicySnapshot::parse_allowed(&malformed), None, "{malformed}");
        }
    }
}
