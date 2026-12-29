// SPDX-License-Identifier: MIT

//! L0189's vocabulary as data, the source of truth for every word. The lexicon
//! ([`crate::lexicon`]), the handlers ([`crate::words`]) and `spec/spec.md`'s tables (compared
//! by `tests/vocabulary.rs`) all follow it.
//!
//! A program is one `software` container. It holds `module` containers and `calls` members; a
//! module holds functions and nested modules. Each container and member is described by a chain
//! of properties ending in `{}`:
//!
//! ```text
//! software [
//!   module [
//!     function id "run-task" name "runTask" path "src/api.ts" line 12 {}
//!   ] id "api" name "Task API" {}
//!   calls from "run-task" to "save-state" {}
//! ] repo "acme/backend" revision "4f1c2e9" time "2026-12-29T10:00:00Z" {}..
//! ```

/// What a property's value must be.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ValueType {
    /// A logical id: letters, digits, `-`, `_`, `.` and `:`, starting with a letter or digit.
    Id,
    /// Non-empty text.
    Text,
    /// A repository-relative path: no leading `/`, no `..` part, no backslash.
    Path,
    /// A whole number of at least 1.
    Line,
    /// An ISO-8601 date and time with a zone, e.g. `2026-12-29T10:00:00Z`.
    Time,
    /// One of the tags of a tag set.
    Tag(&'static str),
    /// A list of logical ids.
    IdList,
    /// A list of the tags of a tag set.
    TagList(&'static str),
    /// `true` or `false`.
    Bool,
}

impl ValueType {
    /// The value's type as the lexicon's signature writes it.
    pub fn signature(self) -> &'static str {
        match self {
            ValueType::Id | ValueType::Text | ValueType::Path | ValueType::Time => "string",
            ValueType::Line => "number",
            ValueType::Tag(_) => "tag",
            ValueType::IdList | ValueType::TagList(_) => "list",
            ValueType::Bool => "bool",
        }
    }
}

pub struct Property {
    pub word: &'static str,
    pub value: ValueType,
    pub description: &'static str,
}

pub const PROPERTIES: &[Property] = &[
    Property { word: "id", value: ValueType::Id, description: "A stable logical id, unique in the program." },
    Property { word: "name", value: ValueType::Text, description: "The name shown on the canvas." },
    Property { word: "role", value: ValueType::Text, description: "A module's responsibility, in a few words." },
    Property { word: "path", value: ValueType::Path, description: "A repository-relative source path." },
    Property { word: "line", value: ValueType::Line, description: "The line a function is defined on." },
    Property { word: "from", value: ValueType::Id, description: "The calling function's id." },
    Property { word: "to", value: ValueType::Id, description: "The called function's id." },
    Property {
        word: "inferred",
        value: ValueType::Bool,
        description: "Whether the call was inferred rather than resolved from source.",
    },
    Property { word: "repo", value: ValueType::Text, description: "The repository the snapshot was read from." },
    Property {
        word: "revision",
        value: ValueType::Text,
        description: "The source revision: a commit SHA, or a working-tree snapshot id.",
    },
    Property { word: "time", value: ValueType::Time, description: "When the agent read the source (ISO-8601)." },
    Property { word: "scope", value: ValueType::Text, description: "What part of the system the snapshot covers." },
    Property {
        word: "level",
        value: ValueType::Tag("level"),
        description: "The default level of detail: MODULE or FUNCTION.",
    },
    Property { word: "expand", value: ValueType::IdList, description: "Modules opened at module level." },
    Property { word: "show", value: ValueType::TagList("relationship"), description: "The relationships drawn." },
];

pub struct Member {
    pub word: &'static str,
    pub properties: &'static [&'static str],
    pub required: &'static [&'static str],
    pub example: &'static str,
    pub description: &'static str,
}

pub const MEMBERS: &[Member] = &[
    Member {
        word: "function",
        properties: &["id", "name", "path", "line"],
        required: &["id", "name", "path", "line"],
        example: "function id \"save\" name \"saveState\" path \"src/store.ts\" line 42 {}",
        description: "A function, method or handler in a module.",
    },
    Member {
        word: "calls",
        properties: &["from", "to", "inferred"],
        required: &["from", "to"],
        example: "calls from \"run\" to \"save\" {}",
        description: "One function calling another.",
    },
];

pub struct Container {
    pub word: &'static str,
    pub settings: &'static [&'static str],
    pub required: &'static [&'static str],
    pub children: &'static [&'static str],
    pub example: &'static str,
    pub description: &'static str,
}

pub const CONTAINERS: &[Container] = &[
    Container {
        word: "software",
        settings: &["repo", "revision", "time", "scope", "level", "expand", "show"],
        required: &["repo", "revision", "time"],
        children: &["module", "calls"],
        example: "software [ … ] repo \"acme/backend\" revision \"4f1c2e9\" time \"2026-12-29T10:00:00Z\" {}",
        description: "A snapshot of a codebase: its modules, the calls between them, and how to show them.",
    },
    Container {
        word: "module",
        settings: &["id", "name", "role", "path"],
        required: &["id", "name"],
        children: &["module", "function"],
        example: "module [ … ] id \"api\" name \"Task API\" {}",
        description: "A module, package or component, holding functions and nested modules.",
    },
];

pub struct TagSet {
    pub name: &'static str,
    pub tags: &'static [(&'static str, &'static str)],
}

pub const TAG_SETS: &[TagSet] = &[
    TagSet {
        name: "level",
        tags: &[
            ("MODULE", "Show modules, opening only those listed in `expand`."),
            ("FUNCTION", "Show every module open, with its functions."),
        ],
    },
    TagSet { name: "relationship", tags: &[("CALLS", "Calls between functions.")] },
];

/// The most modules and functions a program may declare, and the most calls.
pub const MAX_NODES: usize = 150;
pub const MAX_CALLS: usize = 300;

pub fn property(word: &str) -> Option<&'static Property> {
    PROPERTIES.iter().find(|p| p.word == word)
}

pub fn member(word: &str) -> Option<&'static Member> {
    MEMBERS.iter().find(|m| m.word == word)
}

pub fn container(word: &str) -> Option<&'static Container> {
    CONTAINERS.iter().find(|c| c.word == word)
}

pub fn tags(set: &str) -> &'static [(&'static str, &'static str)] {
    TAG_SETS.iter().find(|s| s.name == set).map(|s| s.tags).unwrap_or(&[])
}

/// A word's node tag: `software` → `SOFTWARE`.
pub fn node_tag(word: &str) -> String {
    word.to_ascii_uppercase().replace('-', "_")
}

/// The word a node tag names, if it is one of L0189's.
pub fn word_for_tag(tag: &str) -> Option<&'static str> {
    PROPERTIES
        .iter()
        .map(|p| p.word)
        .chain(MEMBERS.iter().map(|m| m.word))
        .chain(CONTAINERS.iter().map(|c| c.word))
        .find(|w| node_tag(w) == tag)
}
