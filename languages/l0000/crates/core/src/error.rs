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
/// What a check's findings say when the program's errors are more than the pool has at all.
const TOO_MANY_FOR_MEMORY: &str = "The program's errors take too much memory.";
/// What they say when the instance hasn't the memory for them now. The server refuses the
/// request, to be retried, and this is never its answer.
const BUSY: &str = "The language server is busy.";

/// Where a check reports what it finds ([`Diagnostic::report_to`]).
pub trait Report {
    /// Adds `diagnostic`, or not once there are [`MAX_DIAGNOSTICS`]: the last then says so.
    /// False when the check should stop.
    fn report(&mut self, diagnostic: Diagnostic) -> bool;
}

impl Report for Vec<Diagnostic> {
    fn report(&mut self, mut diagnostic: Diagnostic) -> bool {
        if self.len() < MAX_DIAGNOSTICS {
            diagnostic.trim();
            self.push(diagnostic);
            if self.len() == MAX_DIAGNOSTICS {
                self.push(Diagnostic::new("The program has too many errors to report the rest."));
            }
        }
        self.len() < MAX_DIAGNOSTICS
    }
}

/// A check's findings, leased from the request's memory as each is reported: a program's errors
/// can take far more than the program (each may quote it), and are counted as they are made, not
/// after. Read, and amended in place, as a slice; added to only by [`Report`].
pub struct Findings {
    found: Vec<Diagnostic>,
    room: crate::memory::Allowance,
}

impl Findings {
    pub fn new(memory: &crate::memory::Memory) -> Self {
        Findings { found: Vec::new(), room: crate::memory::Allowance::new(memory, usize::MAX) }
    }

    /// Why a finding couldn't be leased, if one couldn't: nothing more was reported after it.
    pub fn short(&self) -> Option<crate::memory::Short> {
        self.room.short()
    }

    /// What was found: or, if the memory for it ran out, only why.
    pub fn into_result(self) -> Result<(), Vec<Diagnostic>> {
        match self.room.short() {
            Some(crate::memory::Short::Busy) => Err(vec![Diagnostic::new(BUSY)]),
            Some(crate::memory::Short::TooLarge) => Err(vec![Diagnostic::new(TOO_MANY_FOR_MEMORY)]),
            None if self.found.is_empty() => Ok(()),
            None => Err(self.found),
        }
    }
}

impl Report for Findings {
    fn report(&mut self, mut diagnostic: Diagnostic) -> bool {
        if self.room.short().is_some() || self.found.len() >= MAX_DIAGNOSTICS {
            return false;
        }
        diagnostic.trim();
        // The list's own room grows by doubling: what it may take beside this one is counted too.
        let slot = size_of::<Diagnostic>().saturating_mul(if self.found.len() == self.found.capacity() {
            self.found.capacity().max(4).saturating_mul(2)
        } else {
            0
        });
        if self.room.take(diagnostic.weight().saturating_add(slot), 0).is_err() {
            return false;
        }
        self.found.push(diagnostic);
        if self.found.len() == MAX_DIAGNOSTICS {
            let last = Diagnostic::new("The program has too many errors to report the rest.");
            if self.room.take(last.weight(), 0).is_err() {
                return false;
            }
            self.found.push(last);
        }
        self.found.len() < MAX_DIAGNOSTICS
    }
}

impl Extend<Diagnostic> for Findings {
    /// Reports each, until one is refused.
    fn extend<T: IntoIterator<Item = Diagnostic>>(&mut self, diagnostics: T) {
        for diagnostic in diagnostics {
            if !self.report(diagnostic) {
                break;
            }
        }
    }
}

impl std::ops::Deref for Findings {
    type Target = [Diagnostic];
    fn deref(&self) -> &[Diagnostic] {
        &self.found
    }
}

impl Findings {
    /// Adds `text` to the message of the finding at `index`, and gives it `code` and
    /// `category`, leasing what that takes before it is allocated. False if it couldn't: the
    /// finding is left as it was.
    pub fn amend(&mut self, index: usize, text: &str, code: &str, category: &str) -> bool {
        let Some(finding) = self.found.get(index) else { return false };
        let message = &finding.message;
        let grown = (message.len() + text.len()).saturating_sub(message.capacity());
        if self.room.short().is_some() || self.room.take(grown + code.len() + category.len(), 0).is_err() {
            return false;
        }
        let finding = &mut self.found[index];
        finding.message.reserve_exact(text.len());
        finding.message.push_str(text);
        finding.code = Some(code.to_owned());
        finding.category = Some(category.to_owned());
        true
    }
}
/// The most of a message that is kept, in bytes. Some quote the program, or a value.
const MAX_MESSAGE: usize = 10_000;

/// As much of `text` as a message would keep, to quote in one.
pub fn excerpt(text: &str) -> &str {
    &text[..text.floor_char_boundary(MAX_MESSAGE)]
}

/// Cuts `text` to `most` bytes, and says so, in place: nothing is allocated beside it, and what
/// it no longer needs is given back.
fn cut(text: &mut String, most: usize) {
    if text.len() > most {
        // It ends in '…', within its old length, so it needn't grow.
        text.truncate(text.floor_char_boundary(most.saturating_sub('…'.len_utf8())));
        text.push('…');
        text.shrink_to_fit();
    }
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
        self.cut(MAX_MESSAGE);
    }

    /// Cuts its message to `most` bytes, and each of its other texts too.
    pub(crate) fn cut(&mut self, most: usize) {
        cut(&mut self.message, most);
        for text in self.fields_mut() {
            cut(text, most);
        }
    }

    /// Adds this to a check's findings, or not once there are [`MAX_DIAGNOSTICS`]: the last then
    /// says so. False when the check should stop. A program can hold the same long text, or the
    /// same mistake, any number of times, so a check reports through this and never by `push`.
    #[must_use]
    pub fn report_to(self, found: &mut impl Report) -> bool {
        found.report(self)
    }

    /// What it takes where it is kept, at least: every text it holds.
    pub fn weight(&self) -> usize {
        let recovery = self.recovery.as_ref();
        let texts = [&self.code, &self.category, &self.stage, &self.function, &self.step, &self.severity, &self.reason];
        texts
            .into_iter()
            .flatten()
            .chain(recovery.map(|recovery| &recovery.action))
            .chain(recovery.and_then(|recovery| recovery.operation.as_ref()))
            .map(String::capacity)
            .fold(size_of::<Self>().saturating_add(self.message.capacity()), usize::saturating_add)
    }

    /// Its texts besides its message.
    fn fields_mut(&mut self) -> impl Iterator<Item = &mut String> {
        let texts = [
            &mut self.code,
            &mut self.category,
            &mut self.stage,
            &mut self.function,
            &mut self.step,
            &mut self.severity,
            &mut self.reason,
        ];
        let (action, operation) = match &mut self.recovery {
            Some(recovery) => (Some(&mut recovery.action), recovery.operation.as_mut()),
            None => (None, None),
        };
        texts.into_iter().flatten().chain(action).chain(operation)
    }

    /// Whether it carries anything besides a message and a place: a refusal's or a failure's
    /// account, such as an act's.
    pub fn is_structured(&self) -> bool {
        let Diagnostic {
            message: _,
            from: _,
            to: _,
            code,
            category,
            stage,
            function,
            step,
            severity,
            reason,
            recovery,
        } = self;
        [code, category, stage, function, step, severity, reason].iter().any(|text| text.is_some())
            || recovery.is_some()
    }

    /// Cuts it to `most` bytes of text in all: each of its other texts (nine at most) to a
    /// sixteenth of that, and its message to what they leave.
    pub fn bound(&mut self, most: usize) {
        let field = most / 16;
        let mut used = 0;
        for text in self.fields_mut() {
            cut(text, field);
            used += text.len();
        }
        cut(&mut self.message, most.saturating_sub(used));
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

    /// A lease that grants `left` bytes, then refuses.
    struct Upto(std::sync::Mutex<usize>, std::sync::atomic::AtomicBool);

    impl crate::memory::Lease for Upto {
        fn grow(&self, bytes: usize) -> crate::memory::Grant {
            let mut left = self.0.lock().unwrap();
            if bytes > *left {
                return crate::memory::Grant::Busy;
            }
            *left -= bytes;
            crate::memory::Grant::Granted
        }
        fn refuse(&self) {
            self.1.store(true, std::sync::atomic::Ordering::Relaxed);
        }
    }

    #[test]
    fn findings_are_leased_as_they_are_reported() {
        let lease = std::sync::Arc::new(Upto(std::sync::Mutex::new(1024 * 1024), Default::default()));
        let mut found = Findings::new(&crate::memory::Memory::pooled(lease.clone()));
        let reported = (0..1_000).take_while(|_| Diagnostic::new("x".repeat(10_000)).report_to(&mut found)).count();
        // A MiB holds fewer than 100 such: the rest are never kept, and the request is refused.
        assert!(reported < 100, "{reported} reported");
        assert_eq!(found.short(), Some(crate::memory::Short::Busy));
        assert!(lease.1.load(std::sync::atomic::Ordering::Relaxed));
        assert_eq!(found.into_result(), Err(vec![Diagnostic::new(BUSY)]));
        // Without a pool, as many as a check may report.
        let mut found = Findings::new(&crate::memory::Memory::default());
        found.extend((0..5_000).map(|_| Diagnostic::new("x")));
        assert_eq!(found.len(), MAX_DIAGNOSTICS + 1);
    }

    /// An amendment is leased before it is made, and without the lease the finding is as it was.
    #[test]
    fn an_amendment_is_leased_before_it_is_made() {
        let lease = std::sync::Arc::new(Upto(std::sync::Mutex::new(usize::MAX), Default::default()));
        let mut found = Findings::new(&crate::memory::Memory::pooled(lease.clone()));
        assert!(Diagnostic::new("short").report_to(&mut found));
        // Its lease is a whole step, so no amendment needs more until that is spent.
        let text = "x".repeat(crate::memory::STEP);
        *lease.0.lock().unwrap() = 0;
        assert!(!found.amend(0, &text, "code", "source"));
        assert_eq!((found[0].message.as_str(), &found[0].code), ("short", &None));
        assert_eq!(found.short(), Some(crate::memory::Short::Busy));
        let lease = std::sync::Arc::new(Upto(std::sync::Mutex::new(usize::MAX), Default::default()));
        let mut found = Findings::new(&crate::memory::Memory::pooled(lease.clone()));
        assert!(Diagnostic::new("short").report_to(&mut found));
        assert!(found.amend(0, &text, "code", "source"));
        assert_eq!(found[0].message.len(), 5 + crate::memory::STEP);
        assert_eq!(found[0].code.as_deref(), Some("code"));
    }

    /// `bound` cuts all of a diagnostic's texts together, and `weight` counts each of them.
    #[test]
    fn a_diagnostic_is_bound_and_weighed_whole() {
        let long = || Some("s".repeat(9_500));
        let mut note = Diagnostic {
            code: long(),
            category: long(),
            stage: long(),
            function: long(),
            step: long(),
            severity: long(),
            reason: long(),
            recovery: Some(crate::public_error::Recovery { action: "a".repeat(9_500), operation: long() }),
            ..Diagnostic::new("m".repeat(9_500))
        };
        assert!(note.weight() > 10 * 9_500, "every text is weighed");
        note.bound(2048);
        let texts = note.message.len() + note.fields_mut().map(|text| text.len()).sum::<usize>();
        // Each cut text gains its '…' (3 bytes).
        assert!(texts <= 2048 + 10 * 3, "{texts} bytes of text");
        assert!(note.weight() < 4096);
    }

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
