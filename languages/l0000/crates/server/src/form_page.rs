// SPDX-License-Identifier: MIT
//! Headers for the `/form` page, and its CSP report endpoint.
//!
//! - `Referrer-Policy: no-referrer` on every `/form` answer: the page's address is never sent on
//!   in a `Referer`.
//! - `Content-Security-Policy-Report-Only` on a `/form` whose query names no credential, to
//!   inventory what each View loads before any policy is enforced. A report carries the page's
//!   URL, so a page whose query names `token` in any form (`access_token`, `token`,
//!   percent-encoded, inside the `url` parameter) gets no report-only policy at all.
//! - `POST /csp-report` takes the browser's report (`application/csp-report`) and logs one line
//!   of it: the directive, the blocked resource's origin or keyword, and the page's path. Never
//!   a query, a sample, or the policy text. At most [`REPORT_LIMIT`] bytes, and at most
//!   [`LOGGED_PER_MINUTE`] lines a minute per instance; past that the count of dropped reports
//!   is logged once a minute.

use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

use axum::body::Bytes;
use axum::extract::Request;
use axum::http::header::{CACHE_CONTROL, REFERRER_POLICY};
use axum::http::{HeaderName, HeaderValue, StatusCode};
use axum::middleware::Next;
use axum::response::{IntoResponse, Response};
use serde_json::Value;

/// Where reports go: this server's own [`report`].
pub const REPORT_PATH: &str = "/csp-report";

/// The policy, report-only: an inventory of what each View loads before anything is enforced.
pub const REPORT_ONLY_POLICY: &str = "default-src 'self'; script-src 'self'; \
style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: https:; font-src 'self' data:; \
connect-src 'self' https://*.graffiticode.org; frame-src 'self' https://*.graffiticode.org; \
object-src 'none'; base-uri 'none'; form-action 'self'; report-uri /csp-report";

/// The largest report taken.
pub const REPORT_LIMIT: usize = 16 * 1024;

/// Report lines logged per minute per instance.
pub const LOGGED_PER_MINUTE: u64 = 60;

/// Whether a query may carry a credential: it names `token` anywhere, in any case or encoding.
pub fn names_a_credential(query: &str) -> bool {
    query.to_ascii_lowercase().contains("token")
}

/// Adds the `/form` page's headers to a successful `/form` answer.
pub async fn form_page_headers(request: Request, next: Next) -> Response {
    let is_form = request.uri().path() == "/form";
    let credential = request.uri().query().is_some_and(names_a_credential);
    let mut response = next.run(request).await;
    if is_form && response.status().is_success() {
        let headers = response.headers_mut();
        headers.insert(REFERRER_POLICY, HeaderValue::from_static("no-referrer"));
        if !credential {
            headers.insert(
                HeaderName::from_static("content-security-policy-report-only"),
                HeaderValue::from_static(REPORT_ONLY_POLICY),
            );
        }
    }
    response
}

/// `POST /csp-report`: always 204, so a report is never retried.
pub async fn report(body: Bytes) -> Response {
    if let Ok(value) = serde_json::from_slice::<Value>(&body)
        && let Some(line) = summarize(&value)
        && admit(now_minute())
    {
        tracing::info!(target: "csp", "{line}");
    }
    (StatusCode::NO_CONTENT, [(CACHE_CONTROL, "no-store")]).into_response()
}

/// One report as a log line, or `None` if it isn't a CSP report.
pub fn summarize(value: &Value) -> Option<String> {
    let report = value.get("csp-report")?;
    let text = |name: &str| report.get(name).and_then(Value::as_str).unwrap_or_default();
    let directive = first_word(if text("effective-directive").is_empty() {
        text("violated-directive")
    } else {
        text("effective-directive")
    });
    let disposition = match text("disposition") {
        "enforce" => "enforce",
        _ => "report",
    };
    Some(format!(
        "csp {disposition} directive={} blocked={} page={}",
        clean(directive, 40),
        resource(text("blocked-uri")),
        path_of(text("document-uri")),
    ))
}

/// A blocked resource: its origin for a URL, its keyword otherwise (`inline`, `eval`, `data`…).
fn resource(uri: &str) -> String {
    match uri.split_once("://") {
        Some((scheme, rest)) => {
            let authority = rest.split(['/', '?', '#']).next().unwrap_or_default();
            let host = authority.rsplit('@').next().unwrap_or_default();
            format!("{}://{}", clean(scheme, 10), clean(host, 80))
        }
        // `data:…`, `blob:…`: the scheme alone.
        None => clean(uri.split(':').next().unwrap_or_default(), 20),
    }
}

/// A page's path: no origin, query or fragment.
fn path_of(uri: &str) -> String {
    let rest = uri.split_once("://").map_or(uri, |(_, rest)| rest.find('/').map_or("", |at| &rest[at..]));
    clean(rest.split(['?', '#']).next().unwrap_or_default(), 80)
}

fn first_word(text: &str) -> &str {
    text.split_whitespace().next().unwrap_or_default()
}

/// Only characters that can't hide anything, at most `max` of them.
fn clean(text: &str, max: usize) -> String {
    let kept: String = text
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '.' | '_' | '/' | ':' | '*'))
        .take(max)
        .collect();
    if kept.is_empty() { "-".to_owned() } else { kept }
}

static WINDOW: AtomicU64 = AtomicU64::new(0);
static IN_WINDOW: AtomicU64 = AtomicU64::new(0);

/// Whether a report line may be logged in `minute`; once a minute, the count dropped in the last.
fn admit(minute: u64) -> bool {
    if WINDOW.swap(minute, Ordering::Relaxed) != minute {
        let seen = IN_WINDOW.swap(0, Ordering::Relaxed);
        if seen > LOGGED_PER_MINUTE {
            tracing::info!(target: "csp", "csp reports dropped={} (over {LOGGED_PER_MINUTE} a minute)", seen - LOGGED_PER_MINUTE);
        }
    }
    IN_WINDOW.fetch_add(1, Ordering::Relaxed) < LOGGED_PER_MINUTE
}

fn now_minute() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| d.as_secs() / 60)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn a_query_naming_a_token_in_any_form_carries_a_credential() {
        for query in [
            "id=a&access_token=x",
            "ACCESS_TOKEN=x",
            "token=x",
            "id=a&url=https%3A%2F%2Fapi.graffiticode.org%2Fdata%3Fid%3Da%26access_token%3Dx",
            "access%5Ftoken=x",
        ] {
            assert!(names_a_credential(query), "{query}");
        }
        for query in ["id=a", "id=a&origin=https%3A%2F%2Fconsole.graffiticode.org", ""] {
            assert!(!names_a_credential(query), "{query}");
        }
    }

    #[test]
    fn a_report_is_logged_without_its_query_sample_or_policy() {
        let line = summarize(&json!({ "csp-report": {
            "document-uri": "https://l0184.graffiticode.org/form?id=abc&origin=x#frag",
            "effective-directive": "connect-src",
            "violated-directive": "connect-src 'self'",
            "blocked-uri": "https://user:pass@evil.example:8443/collect?t=secret",
            "original-policy": REPORT_ONLY_POLICY,
            "script-sample": "fetch('secret')",
            "disposition": "report",
        }}))
        .unwrap();
        assert_eq!(line, "csp report directive=connect-src blocked=https://evil.example:8443 page=/form");
        for keyword in [("inline", "inline"), ("eval", "eval"), ("data:image/png;base64,AAAA", "data")] {
            let line = summarize(
                &json!({ "csp-report": { "violated-directive": "script-src 'self'", "blocked-uri": keyword.0 } }),
            );
            assert_eq!(line.unwrap(), format!("csp report directive=script-src blocked={} page=-", keyword.1));
        }
        assert!(summarize(&json!({ "not": "a report" })).is_none());
    }

    #[test]
    fn logging_is_bounded_per_minute() {
        let minute = u64::MAX - 1;
        let admitted = (0..LOGGED_PER_MINUTE + 25).filter(|_| admit(minute)).count() as u64;
        assert_eq!(admitted, LOGGED_PER_MINUTE);
        assert!(admit(minute + 1));
    }
}
