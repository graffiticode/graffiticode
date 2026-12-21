// SPDX-License-Identifier: MIT

use serde::{Deserialize, Serialize};

use crate::ast::Span;
use crate::public_error::{self, Recovery, RecoveryContext};

/// A compile error as it appears on the wire: `from`/`to` are source offsets, `-1` when the
/// error has no position.
///
/// **The unit** (error handling proposal, PR 2d): offsets into the program's source text in
/// **UTF-16 code units**, `from` inclusive and `to` exclusive, as JavaScript indexes a string.
/// They come from the AST `@graffiticode/parser` produced, and the kernel never recomputes
/// them: an astral character (an emoji) counts two, a BMP character (`é`, `中`) one, a
/// combining mark one of its own, and a line break one per character (`\r\n` is two). A
/// client mapping them onto UTF-8 or onto characters must convert. `tests/positions.rs` checks
/// them against the TypeScript kernel, including the two differences it pins: Rust positions a
/// runtime error at the raising function's name where TypeScript gives `-1` (kept; TypeScript's
/// `-1` is legacy), and the parser places a list element that is neither first nor last one
/// unit right of where it starts (to be fixed in the parser).
///
/// An error may carry structured fields beside its message: a refusal's reason as `code`, its
/// category, the stage, and the protected function and step that failed. Its public fields
/// (error handling proposal, PR 2c) are optional too: `severity`, the registered `reason` and
/// what may be done next (`recovery`). Every optional field is left out when it is absent, so
/// an envelope that sets none is unchanged.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct Diagnostic {
    pub message: String,
    pub from: i64,
    pub to: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub code: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub category: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stage: Option<String>,
    #[serde(default, rename = "fn", skip_serializing_if = "Option::is_none")]
    pub function: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub step: Option<String>,
    /// How the error blocks: for example "error", "warning" or "incomplete".
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub severity: Option<String>,
    /// The registered reason (`code`, when common's table knows it).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub recovery: Option<Recovery>,
}

/// The most diagnostics one compile reports before it stops looking for more.
pub const MAX_DIAGNOSTICS: usize = 1_000;
/// The most of a message that is kept, in bytes. Some quote the program, or a value.
const MAX_MESSAGE: usize = 10_000;

/// As much of `text` as a message would keep, to quote in one.
pub fn excerpt(text: &str) -> &str {
    &text[..text.floor_char_boundary(MAX_MESSAGE)]
}

/// Collects text up to [`MAX_MESSAGE`], then stops whoever is writing it.
pub(crate) struct Excerpt(pub String);

impl std::fmt::Write for Excerpt {
    fn write_str(&mut self, text: &str) -> std::fmt::Result {
        let kept = &text[..text.floor_char_boundary((MAX_MESSAGE + 1).saturating_sub(self.0.len()))];
        self.0.push_str(kept);
        if kept.len() < text.len() { Err(std::fmt::Error) } else { Ok(()) }
    }
}

impl Diagnostic {
    /// Cuts a message too long to keep.
    pub(crate) fn trim(&mut self) {
        if self.message.len() > MAX_MESSAGE {
            let mut kept = String::with_capacity(MAX_MESSAGE + '…'.len_utf8());
            kept.push_str(excerpt(&self.message));
            kept.push('…');
            self.message = kept;
        }
    }

    /// Adds this to a check's findings, or not once there are [`MAX_DIAGNOSTICS`]: the last then
    /// says so. False when the check should stop. A program can hold the same long text, or the
    /// same mistake, any number of times, so a check reports through this and never by `push`.
    #[must_use]
    pub fn report_to(mut self, found: &mut Vec<Self>) -> bool {
        if found.len() < MAX_DIAGNOSTICS {
            self.trim();
            found.push(self);
            if found.len() == MAX_DIAGNOSTICS {
                found.push(Self::new("The program has too many errors to report the rest."));
            }
        }
        found.len() < MAX_DIAGNOSTICS
    }

    pub fn new(message: impl Into<String>) -> Self {
        Self::spanning(message, -1, -1)
    }

    pub fn spanning(message: impl Into<String>, from: i64, to: i64) -> Self {
        Self { message: message.into(), from, to, ..Self::default() }
    }

    pub fn at(message: impl Into<String>, span: Option<Span>) -> Self {
        match span {
            Some(Span { from, to }) => Self::spanning(message, from.into(), to.into()),
            None => Self::new(message),
        }
    }

    pub fn with_code(mut self, code: impl Into<String>) -> Self {
        self.code = Some(code.into());
        self
    }

    /// Sets `reason` and `recovery` from `code` when common's table registers it; any other
    /// code (a language's own rule) leaves both absent. Opt-in, so a dialect's diagnostics
    /// change only where it asks.
    pub fn with_public_fields(mut self, context: &RecoveryContext<'_>) -> Self {
        if let Some((reason, recovery)) =
            self.code.as_deref().and_then(|code| public_error::diagnostic_fields(code, context))
        {
            self.reason = Some(reason);
            self.recovery = Some(recovery);
        }
        self
    }
}

impl std::fmt::Display for Diagnostic {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.message)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn findings_are_bounded_in_number_and_length() {
        let mut found = Vec::new();
        let reported = (0..5_000).take_while(|_| Diagnostic::new("é".repeat(20_000)).report_to(&mut found)).count();
        assert_eq!((reported, found.len()), (MAX_DIAGNOSTICS - 1, MAX_DIAGNOSTICS + 1));
        assert!(found.iter().all(|d| d.message.len() <= MAX_MESSAGE + 3 && d.message.capacity() <= MAX_MESSAGE + 3));
        assert!(found[MAX_DIAGNOSTICS].message.contains("too many errors"));
        let mut one = Vec::new();
        assert!(Diagnostic::new("short").report_to(&mut one));
        assert_eq!(one, [Diagnostic::new("short")]);
    }

    #[test]
    fn structured_fields_appear_only_when_set() {
        let plain = Diagnostic::spanning("Too few arguments", 0, 3);
        assert_eq!(
            serde_json::to_value(&plain).unwrap(),
            serde_json::json!({ "message": "Too few arguments", "from": 0, "to": 3 })
        );

        let refusal = Diagnostic {
            code: Some("authorization-denied:not-granted".into()),
            category: Some("permission".into()),
            stage: Some("s0".into()),
            function: Some("save-it".into()),
            step: Some("items".into()),
            ..Diagnostic::new("Item bank save partial")
        };
        assert_eq!(
            serde_json::to_value(&refusal).unwrap(),
            serde_json::json!({
                "message": "Item bank save partial", "from": -1, "to": -1,
                "code": "authorization-denied:not-granted", "category": "permission",
                "stage": "s0", "fn": "save-it", "step": "items",
            })
        );
    }

    #[test]
    fn public_fields_come_only_from_a_registered_code() {
        let registered = Diagnostic::new("This command's session isn't valid for this compiler.")
            .with_code("bad-session")
            .with_public_fields(&RecoveryContext::default());
        assert_eq!(
            serde_json::to_value(&registered).unwrap(),
            serde_json::json!({
                "message": "This command's session isn't valid for this compiler.", "from": -1, "to": -1,
                "code": "bad-session", "reason": "bad-session",
                "recovery": { "action": "reauthenticate", "operation": null },
            })
        );
        // A language's own rule, and no code at all: nothing added.
        for diagnostic in [Diagnostic::new("x").with_code("overlap"), Diagnostic::new("x")] {
            let plain = diagnostic.clone().with_public_fields(&RecoveryContext::default());
            assert_eq!(plain, diagnostic);
        }
        let severe = Diagnostic { severity: Some("warning".into()), ..Diagnostic::new("w") };
        assert_eq!(
            serde_json::to_value(&severe).unwrap(),
            serde_json::json!({ "message": "w", "from": -1, "to": -1, "severity": "warning" })
        );
    }
}
