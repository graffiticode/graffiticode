// SPDX-License-Identifier: MIT

//! The public shape of a failure (error handling proposal, step 2; PR 2c): the
//! Rust counterpart of `@graffiticode/common`'s `failures.ts` and
//! `public-error.ts`, which this crate can't import.
//!
//! The data (every reason's category, status, message, allowed details and
//! recovery rule; aliases, wrappers, recorded-state rules and category messages)
//! is common's, generated into `failures.json` by `scripts/export-failure-table.js`.
//! The logic is ported here and checked against common's shared fixtures
//! (`tests/fixtures/public-errors.json`, a byte-for-byte copy). A root script test
//! fails when either copy differs from common's.

use std::collections::{BTreeMap, HashMap};
use std::sync::OnceLock;

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};

/// What a caller may safely do next, and the operation it is for (`null` when unknown).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Recovery {
    pub action: String,
    pub operation: Option<String>,
}

#[derive(Deserialize)]
#[serde(untagged)]
enum Rule {
    One(String),
    ByOperation { read: String, write: String },
}

#[derive(Deserialize)]
struct Spec {
    category: String,
    #[allow(dead_code)]
    status: u16,
    message: Option<String>,
    details: Option<BTreeMap<String, String>>,
    recovery: Option<Rule>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Table {
    version: u64,
    categories: Vec<String>,
    message_limit: usize,
    category_messages: HashMap<String, String>,
    wrappers: Vec<String>,
    aliases: HashMap<String, String>,
    recorded_state_recovery: HashMap<String, String>,
    specs: HashMap<String, Spec>,
}

fn table() -> &'static Table {
    static TABLE: OnceLock<Table> = OnceLock::new();
    TABLE.get_or_init(|| serde_json::from_str(include_str!("failures.json")).expect("failures.json is common's table"))
}

/// The contract version of the public shape.
pub fn version() -> u64 {
    table().version
}

fn is_category(value: &str) -> bool {
    table().categories.iter().any(|c| c == value)
}

/// A reason with Broker's wrapping (`authorization-denied:<reason>`) removed.
pub fn underlying_reason(reason: &str) -> &str {
    for prefix in &table().wrappers {
        if let Some(rest) = reason.strip_prefix(prefix.as_str()) {
            return underlying_reason(rest);
        }
    }
    reason
}

/// A legacy spelling's registered reason; any other reason as it is.
pub fn canonical_reason(reason: &str) -> &str {
    table().aliases.get(reason).map_or(reason, String::as_str)
}

fn spec_of(reason: &str) -> Option<&'static Spec> {
    table().specs.get(canonical_reason(underlying_reason(reason)))
}

/// A reason's category, and whether it is registered. An unknown reason is `unavailable`.
pub fn classify(reason: Option<&str>) -> (&'static str, bool) {
    match reason.and_then(|r| table().specs.get(underlying_reason(r))) {
        Some(spec) => (static_category(&spec.category), true),
        None => ("unavailable", false),
    }
}

fn static_category(category: &str) -> &'static str {
    table().categories.iter().find(|c| *c == category).map_or("unavailable", String::as_str)
}

/// The category an HTTP status implies, when no reason decides it.
pub fn category_for_status(status: f64) -> &'static str {
    if status == 401.0 {
        "authentication"
    } else if status == 403.0 {
        "permission"
    } else if status == 409.0 {
        "conflict"
    } else if (400.0..500.0).contains(&status) && status != 429.0 {
        "malformed"
    } else {
        "unavailable"
    }
}

/// What a recovery is decided from beside the reason.
#[derive(Clone, Debug, Default)]
pub struct RecoveryContext<'a> {
    /// "read" (no effects) or "write"; anything else, or none, is taken as a write.
    pub operation: Option<&'a str>,
    /// The operation's recorded state. Anything but `failed` decides before the reason;
    /// `failed` turns a same-key retry into none.
    pub recorded_state: Option<&'a str>,
    /// The thrower established that nothing ran and the refusal ends.
    pub temporary: bool,
}

/// The recovery for a reason (common's `recoveryFor`).
pub fn recovery_for(reason: Option<&str>, context: &RecoveryContext<'_>) -> Recovery {
    let operation = context.operation.map(str::to_owned);
    if let Some(state) = context.recorded_state.filter(|state| *state != "failed") {
        let action = table().recorded_state_recovery.get(state).map_or("read-existing", String::as_str);
        return Recovery { action: action.to_owned(), operation };
    }
    let action = match reason.and_then(spec_of).and_then(|spec| spec.recovery.as_ref()) {
        None if context.temporary => "retry-same-key",
        None => "none",
        Some(Rule::One(action)) => action,
        Some(Rule::ByOperation { read, write }) => {
            if context.operation == Some("read") {
                read
            } else {
                write
            }
        }
    };
    // A failed record is terminal: its key names it, so the same key is never
    // sent again (common's recoveryFor, review of #518).
    let action = if context.recorded_state == Some("failed") && action == "retry-same-key" { "none" } else { action };
    Recovery { action: action.to_owned(), operation }
}

/// A diagnostic's public fields for its `code`: the registered reason and its recovery, or
/// `None` when the code isn't registered (common's `diagnosticFields`, which reports `null`).
pub fn diagnostic_fields(code: &str, context: &RecoveryContext<'_>) -> Option<(String, Recovery)> {
    spec_of(code)?;
    let reason = canonical_reason(code).to_owned();
    let recovery = recovery_for(Some(&reason), context);
    Some((reason, recovery))
}

fn detail_fits(kind: &str, value: &Value) -> bool {
    match kind {
        // Whole seconds, at most a week.
        "seconds" => value.as_f64().is_some_and(|v| v.fract() == 0.0 && (0.0..=604_800.0).contains(&v)),
        // Lowercase words joined by hyphens, at most 64 characters.
        "token" => value.as_str().is_some_and(|v| {
            v.len() <= 64
                && !v.is_empty()
                && v.split('-')
                    .all(|word| !word.is_empty() && word.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit()))
        }),
        // A Broker operation name: lowercase words joined by hyphens or dots,
        // at most 128 characters.
        "operation" => value.as_str().is_some_and(|v| {
            v.len() <= 128
                && !v.is_empty()
                && v.split(['-', '.'])
                    .all(|word| !word.is_empty() && word.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit()))
        }),
        "flag" => value.is_boolean(),
        _ => false,
    }
}

const CONTEXT_FIELDS: [&str; 4] = ["lang", "stage", "fn", "step"];

fn context_of(value: &Value) -> Option<Map<String, Value>> {
    let object = value.as_object()?;
    let out: Map<String, Value> = CONTEXT_FIELDS
        .iter()
        .filter_map(|field| match object.get(*field) {
            Some(Value::String(text)) if !text.is_empty() => Some((field.to_string(), Value::String(text.clone()))),
            _ => None,
        })
        .collect();
    (!out.is_empty()).then_some(out)
}

/// At most `limit` UTF-16 code units, as JavaScript's `slice` counts them (never splitting a
/// character).
fn utf16_prefix(text: &str, limit: usize) -> &str {
    let mut units = 0;
    for (at, ch) in text.char_indices() {
        units += ch.len_utf16();
        if units > limit {
            return &text[..at];
        }
    }
    text
}

/// What a public error is decided from beside the error.
#[derive(Clone, Debug, Default)]
pub struct PublicErrorOptions<'a> {
    pub recovery: RecoveryContext<'a>,
    /// The request's id, for support and correlation.
    pub request_ref: Option<&'a str>,
}

/// The public shape of any error value (common's `toPublicError`): every field chosen here,
/// nothing copied through.
pub fn to_public_error(error: &Value, options: &PublicErrorOptions<'_>) -> Value {
    let empty = Map::new();
    let err = error.as_object().unwrap_or(&empty);
    let text = |field: &str| err.get(field).and_then(Value::as_str).filter(|s| !s.is_empty());
    let given = text("reason").or_else(|| text("code"));
    let spec = given.and_then(spec_of);
    let reason = spec.and(given).map(canonical_reason);
    let status = err.get("statusCode").and_then(Value::as_f64).or_else(|| err.get("status").and_then(Value::as_f64));
    let category = match err.get("category").and_then(Value::as_str) {
        Some(category) if is_category(category) => static_category(category),
        _ => match (given, status) {
            (Some(given), _) => classify(Some(given)).0,
            (None, Some(status)) if status != 0.0 => category_for_status(status),
            _ => "unavailable",
        },
    };
    let public_message = text("publicMessage").map(|m| utf16_prefix(m, table().message_limit));
    let message = spec
        .and_then(|spec| spec.message.as_deref())
        .or(public_message)
        .unwrap_or_else(|| table().category_messages[category].as_str());
    let raw_details = match err.get("details") {
        None | Some(Value::Null) => err.get("detail"),
        details => details,
    };
    let mut details = Map::new();
    if let (Some(allowed), Some(Value::Object(raw))) = (spec.and_then(|spec| spec.details.as_ref()), raw_details) {
        for (field, kind) in allowed {
            if let Some(value) = raw.get(field).filter(|value| detail_fits(kind, value)) {
                details.insert(field.clone(), value.clone());
            }
        }
    }
    let context = match err.get("context") {
        None | Some(Value::Null) => context_of(error),
        Some(context) => context_of(context),
    };
    let recovery = recovery_for(reason, &options.recovery);
    let mut out = Map::new();
    out.insert("version".into(), json!(version()));
    out.insert("reason".into(), json!(reason));
    out.insert("category".into(), json!(category));
    out.insert("message".into(), json!(message));
    if !details.is_empty() {
        out.insert("details".into(), Value::Object(details));
    }
    if let Some(context) = context {
        out.insert("context".into(), Value::Object(context));
    }
    let retryable = recovery.action == "retry-same-key";
    out.insert("recovery".into(), json!(recovery));
    if let Some(request_ref) = options.request_ref.filter(|r| !r.is_empty()) {
        out.insert("requestRef".into(), json!(request_ref));
    }
    out.insert("retryable".into(), json!(retryable));
    Value::Object(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_table_is_common_s() {
        assert_eq!(version(), 1);
        assert_eq!(classify(Some("not-granted")), ("permission", true));
        assert_eq!(classify(Some("authorization-denied:token-expired")), ("authentication", true));
        assert_eq!(classify(Some("constructor")), ("unavailable", false));
        assert_eq!(classify(None), ("unavailable", false));
    }

    #[test]
    fn recovery_takes_the_recorded_state_first_then_the_rule_then_temporary() {
        let write = |state| {
            recovery_for(
                Some("policy-unavailable"),
                &RecoveryContext { operation: Some("write"), recorded_state: state, temporary: false },
            )
            .action
        };
        assert_eq!(write(Some("uncertain")), "reconcile");
        assert_eq!(write(Some("partial")), "read-existing");
        assert_eq!(write(Some("something-new")), "read-existing");
        // A failed record is terminal: its key is never sent again (review of #518).
        assert_eq!(write(Some("failed")), "none");
        let failed = RecoveryContext { operation: Some("write"), recorded_state: Some("failed"), temporary: false };
        assert_eq!(recovery_for(Some("not-granted"), &failed).action, "change-connection");
        assert_eq!(recovery_for(Some("compile-not-sent"), &failed).action, "none");
        assert_eq!(write(None), "retry-same-key");
        let temporary = RecoveryContext { temporary: true, ..RecoveryContext::default() };
        assert_eq!(recovery_for(Some("item-authority-unavailable"), &temporary).action, "retry-same-key");
        assert_eq!(recovery_for(Some("item-authority-unavailable"), &RecoveryContext::default()).action, "none");
        assert_eq!(recovery_for(Some("compile-refused"), &temporary).action, "reconcile");
    }

    #[test]
    fn a_public_message_is_cut_by_utf16_units() {
        assert_eq!(utf16_prefix("abc", 2), "ab");
        // An astral character is two units, and is never split.
        assert_eq!(utf16_prefix("a😀b", 2), "a");
        assert_eq!(utf16_prefix("a😀b", 3), "a😀");
    }
}
