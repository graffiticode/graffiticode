// SPDX-License-Identifier: MIT

//! L0000 — the root Graffiticode language, and the kernel its dialects build on.
//!
//! A Graffiticode language server receives a program as the parser's AST and compiles it to a
//! JSON data model. [`Compiler`] does that for one language:
//!
//! ```
//! use graffiticode_l0000::{Compiler, Identity, L0000, Value};
//! use serde_json::json;
//!
//! # tokio::runtime::Builder::new_current_thread().build().unwrap().block_on(async {
//! // `add 1 2..`
//! let code = json!({
//!     "1": { "tag": "NUM", "elts": ["1"] },
//!     "2": { "tag": "NUM", "elts": ["2"] },
//!     "3": { "tag": "ADD", "elts": [1, 2] },
//!     "4": { "tag": "EXPRS", "elts": [3] },
//!     "5": { "tag": "PROG", "elts": [4] },
//!     "root": 5,
//! });
//! let compiled = Compiler::new(L0000).compile(&code, &json!({}), &json!({}), Identity::default()).await;
//! assert_eq!(compiled.result, Ok(Value::from(3.0)));
//! # });
//! ```
//!
//! A child language implements [`Dialect`] for the words it adds and hands that to
//! [`Compiler::new`] instead; see the [`dialect`] module.

pub mod ast;
pub mod canonical;
pub mod check;
mod compiler;
pub mod dialect;
#[cfg(feature = "http")]
pub mod egress;
mod error;
mod eval;
pub mod exec;
pub mod format;
pub mod lexicon;
pub mod memory;
pub mod model;
pub mod number;
#[cfg(feature = "http")]
pub mod policy_client;
pub mod preflight;
pub mod protected;
pub mod public_error;
mod read;
pub mod schema;
pub mod secret;
pub mod value;

#[cfg(test)]
mod testing;

pub use ast::{Ast, AstError, Node, NodeId, Op, Span};
pub use compiler::{Compilation, Compiler};
pub use dialect::{Dialect, L0000};
pub use error::{Diagnostic, Findings, MAX_DIAGNOSTICS, Report, excerpt};
pub use eval::{Eval, Evaluator};
pub use exec::{CacheClass, Restriction};
pub use exec::{
    CommandClaims, EffectStatus, ExecContext, Identity, ProtectedEffect, Recorded, RecordedOccurrence,
    SystemSessionRefusal, runtime_occurrence_id,
};
pub use lexicon::{Lexicon, LexiconEntry, LexiconError};
pub use model::{Intent, IntentScope, Mode, Model, ModelKind};
pub use number::Number;
pub use preflight::{RevisionIdentity, StageManifest};
pub use protected::{
    OccurrenceBinding, PolicyClient, PolicySnapshot, PreviewSession, ProtectedCall, ProtectedCallError,
    ProtectedFunction, ProtectedKind, RenderGrant, Reservation, ReserveRequest, SnapshotRequest, Staged, StagedDigest,
};
pub use read::{RequestError, json_weight, read_request};
pub use schema::{LanguageSchema, NoSchemas, SchemaError, SchemaSource};
pub use secret::Keyring;
pub use value::{Key, Lambda, Record, Value, json_text, json_text_len, json_text_sized};
