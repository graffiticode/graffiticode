// SPDX-License-Identifier: MIT

//! The extension point child languages build on.
//!
//! L0000 is the root of a tree of Graffiticode dialects. A child adds words to the lexicon
//! (see [`Lexicon::merge`](crate::Lexicon::merge)); each word's `name` is a node tag, and the
//! child's [`Dialect`] says what a node with that tag evaluates to. Everything the child does
//! not define is L0000.
//!
//! ```
//! use async_trait::async_trait;
//! use graffiticode_l0000::{Dialect, Evaluator, NodeId, Op, Value};
//!
//! struct Hello;
//!
//! #[async_trait]
//! impl Dialect for Hello {
//!     fn lang_id(&self) -> &str {
//!         "0001"
//!     }
//!
//!     async fn eval(&self, cx: &mut Evaluator<'_>, id: NodeId, op: &Op, elts: &[NodeId]) -> Option<Value> {
//!         match op.tag() {
//!             "HELLO" => {
//!                 let name = cx.eval_arg(id, elts, 0).await;
//!                 Some(Value::from(format!("hello, {}!", name.display())))
//!             }
//!             _ => None,
//!         }
//!     }
//! }
//! ```

use std::borrow::Cow;

use async_trait::async_trait;
use serde_json::Value as Json;

use crate::ast::{Ast, NodeId, Op};
use crate::error::Diagnostic;
use crate::eval::Evaluator;
use crate::model::{Intent, Mode, Model};
use crate::protected::ProtectedFunction;
use crate::value::Value;

#[async_trait]
pub trait Dialect: Send + Sync {
    /// The language id, e.g. `"0000"`.
    fn lang_id(&self) -> &str;

    /// Evaluates a node the kernel offers this dialect: every node whose tag the kernel does
    /// not define, and every kernel node whose operator [`overrides`](Self::overrides) claims.
    ///
    /// `None` declines. For a kernel operator that falls back to L0000's meaning; for any other
    /// tag it is a compile error, since nothing defines the node. Report errors through
    /// [`Evaluator::report`] and evaluate children with [`Evaluator::eval`].
    async fn eval(&self, _cx: &mut Evaluator<'_>, _id: NodeId, _op: &Op, _elts: &[NodeId]) -> Option<Value> {
        None
    }

    /// Whether this dialect redefines a kernel operator. Only claimed operators are offered to
    /// [`eval`](Self::eval), so the common case — a dialect that only adds words — costs the
    /// kernel's own nodes nothing.
    fn overrides(&self, _op: &Op) -> bool {
        false
    }

    /// Static checks beyond the kernel's, run before evaluation.
    fn check(&self, _ast: &Ast, _errors: &mut crate::Findings) {}

    /// The protected functions this language's words invoke, each with the node tag that
    /// invokes it. See [`crate::protected`].
    fn protected_functions(&self) -> &[(String, ProtectedFunction)] {
        &[]
    }

    /// Protected functions every compile of this language performs without a node in the
    /// source. None of them may be a write.
    fn implicit_protected_functions(&self) -> &[ProtectedFunction] {
        &[]
    }

    /// Turns a stored program into the one that executes (a language that lowers a legacy
    /// form does it here). Compile and preflight both apply it, so they agree on what runs.
    fn normalize<'a>(&self, code: &'a Json) -> Result<Cow<'a, Json>, String> {
        Ok(Cow::Borrowed(code))
    }

    /// The registry version this language's protected declarations were written for. A
    /// language with protected functions must say; one with none is version 0.
    fn registry_version(&self) -> Option<u32> {
        None
    }

    /// Whether this language's protected behaviour cannot be found by scanning a program. Such
    /// a language can never run in an admitted plan.
    fn undeclarable_protected(&self) -> bool {
        false
    }

    /// Whether this language's protected functions have a behaviour of their own for a compile
    /// that selects no connection (a preview left unsigned, a save reported as skipped), rather
    /// than being refused. Such a compile is not admitted: nothing is granted, so every
    /// protected call it attempts is refused at [`ExecContext::invoke`](crate::ExecContext::invoke)
    /// and the language falls back. A compile that selects a connection is admitted as usual.
    fn degrades_without_connection(&self) -> bool {
        false
    }

    /// Whether a compile may open a system session
    /// ([`ExecContext::open_system_session`](crate::ExecContext::open_system_session)) only when
    /// it comes from a verified gateway: the server then grants
    /// [`Identity::system_session_permitted`](crate::Identity::system_session_permitted) only to
    /// a request whose `X-Caller-Identity` verifies as a `PREFLIGHT_GATEWAYS` account (or with
    /// `SYSTEM_PREVIEW_DIRECT=1`). `false`, the default, lets any compile with no connection
    /// ask, and the server verifies nothing for it.
    fn system_sessions_gateway_only(&self) -> bool {
        false
    }

    /// The memory the language's server takes outside what its requests lease
    /// ([`crate::memory`]), at most: a browser it runs, say. The server's pool is that much
    /// smaller. None by default.
    fn untracked_memory(&self) -> usize {
        0
    }

    /// What this language reports about its own configuration on the server's `/egress`, for
    /// an operator or an evidence run to check before relying on it (L0013 names the bucket its
    /// captures go to). `None`, the default, reports nothing.
    fn status(&self) -> Option<Json> {
        None
    }

    /// Whether a compile's output may be stored and served again. A language whose output
    /// carries something that expires (a signature, say) answers `false`, and its server says
    /// so in the response, so that nothing upstream caches it.
    fn cacheable(&self) -> bool {
        true
    }

    /// Whether a result in `mode` may be cached; by default [`cacheable`](Self::cacheable).
    /// L0176 signs only in `present`, so only its `present` results (and `/compile`'s, which are
    /// `present`) expire. When false, the answer is `cache: false` whatever it holds: a value, a
    /// compile error, anything.
    fn cacheable_in(&self, _mode: Mode) -> bool {
        self.cacheable()
    }

    /// Whether this program's value is the same for every input, so it compiles to a value
    /// model that is interpreted by identity (docs/graffiticode-interpreter-plan.md, C1). Decided
    /// per program, never per language: a program that reads `data`, or goes through a word that
    /// merges input, is not. A program with protected functions never is, whatever this says.
    /// The default is `false`: every program is a plan.
    fn input_independent(&self, _ast: &Ast) -> bool {
        false
    }

    /// Whether this language's protected functions are admitted outside a command (C5). `false`
    /// for a language whose protected functions only ever run as commands (L0013's `snap`, a
    /// service-credential write that no connection reaches): a compile that isn't a command's
    /// `start` admits nothing and asks policy nothing, whatever connection the caller sent, and
    /// the dialect performs its own unprotected path. Its preflight still reports the functions,
    /// so a command's admission sees them. The default is `true`: admission as always.
    fn admits_outside_commands(&self) -> bool {
        true
    }

    /// The effect intents a `start` of this program may execute (B5, docs/b5-commands-plan.md
    /// §4), each a protected write with the occurrence ids it runs as. They are carried in the
    /// model and bound by admission, so a command can only perform what its model declares. The
    /// default is none: the model can't be started.
    fn intents(&self, _ast: &Ast) -> Vec<Intent> {
        Vec::new()
    }

    /// Interprets a plan model this language produced, for a language whose interpretation
    /// differs from evaluating the program against its input (signing in `present` mode,
    /// fetching). `None` declines, and the kernel evaluates the plan, exactly as `/compile` does
    /// today. A value model is never offered: it is interpreted by identity.
    /// `state` is the instance state of an instance read (docs/form-state-and-instances.md
    /// §3.5), offered only to the head stage; the kernel's own evaluation reads it through
    /// [`Evaluator::state`](crate::Evaluator::state).
    async fn interpret(
        &self,
        _model: &Model,
        _input: &Json,
        _state: Option<&Json>,
        _mode: Mode,
    ) -> Option<Result<Json, Vec<Diagnostic>>> {
        None
    }

    /// Folds an instance's `changes` into its `state` (docs/form-state-and-instances.md §3.4),
    /// for a language that declares changes. `baseline` is what the program produces with no
    /// state, which edits and clears are validated against; `state` is the instance's current
    /// state (`None` for a first save); `derived` is the form's display-only cache of computed
    /// values, which replaces the state's whole. Returns the new state, or the refusals of the
    /// first change it can't apply. Pure: nothing is read or written. `None` declines, and the
    /// server answers `changes-not-understood`.
    async fn apply(
        &self,
        _model: &Model,
        _baseline: &Json,
        _state: Option<&Json>,
        _changes: &[Json],
        _derived: Option<&Json>,
    ) -> Option<Result<Json, Vec<Diagnostic>>> {
        None
    }

    /// Whether a command stage of this language can be rebuilt from its records (B6,
    /// docs/b6-command-repair-plan.md decision 6): its model replayed on its pinned input in
    /// [`Mode::Replay`], each effect answered from its recorded result
    /// ([`crate::Compiler::materialize`]), and a repair's `start` answering completed
    /// occurrences the same way (decision 7a). A language opts in only when every effect it
    /// performs goes through [`crate::ExecContext::invoke`] (so the kernel answers or refuses
    /// it), its command branch runs in `Replay`, and it makes no network call of its own in
    /// `Replay` (the kernel can refuse only what goes through the context, and refuses every
    /// `use` itself: a replay loads no schema). The preflight
    /// manifest says so (`replay: 1`), and admission records it per stage (decision 11). The
    /// default is `false`: nothing is materialized or repaired.
    fn materializes(&self) -> bool {
        false
    }
}

/// L0000 itself: the kernel with nothing added.
#[derive(Clone, Copy, Debug, Default)]
pub struct L0000;

impl Dialect for L0000 {
    fn lang_id(&self) -> &str {
        "0000"
    }
}
