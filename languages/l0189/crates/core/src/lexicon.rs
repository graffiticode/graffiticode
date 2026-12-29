// SPDX-License-Identifier: MIT

//! The lexicon the parser reads, derived from [`crate::vocab`]: L0189's words merged over
//! L0000's, shadowing none of them.

use std::sync::LazyLock;

use graffiticode_l0000::{Lexicon, LexiconEntry};
use indexmap::IndexMap;

use crate::vocab::{CONTAINERS, MEMBERS, PROPERTIES, TAG_SETS, node_tag};

/// The parser's token kind for a function word and for a tag.
const TK_FUNCTION: u32 = 1;
const TK_TAG: u32 = 22;

fn function(word: &str, arity: u32, signature: String, description: &str) -> (String, LexiconEntry) {
    let entry = LexiconEntry {
        tk: TK_FUNCTION,
        name: node_tag(word),
        cls: "function".to_owned(),
        arity,
        signature: Some(signature),
        description: Some(description.to_owned()),
        extra: IndexMap::new(),
    };
    (word.to_owned(), entry)
}

/// The words L0189 adds: containers, members, properties, then every tag.
pub fn additions() -> Lexicon {
    let containers = CONTAINERS.iter().map(|c| function(c.word, 2, "<list record: record>".to_owned(), c.description));
    let members = MEMBERS.iter().map(|m| function(m.word, 1, "<record: record>".to_owned(), m.description));
    let properties = PROPERTIES
        .iter()
        .map(|p| function(p.word, 2, format!("<{} record: record>", p.value.signature()), p.description));
    let tags = TAG_SETS.iter().flat_map(|set| set.tags.iter()).map(|(tag, description)| {
        let entry = LexiconEntry {
            tk: TK_TAG,
            name: "TAG".to_owned(),
            cls: "val".to_owned(),
            arity: 0,
            signature: Some("<: tag>".to_owned()),
            description: Some((*description).to_owned()),
            extra: IndexMap::new(),
        };
        ((*tag).to_owned(), entry)
    });
    containers.chain(members).chain(properties).chain(tags).collect()
}

static LEXICON: LazyLock<Lexicon> =
    LazyLock::new(|| Lexicon::base().merge(additions(), &[], Some("L0189")).expect("L0189 redefines no base word"));

/// L0189's vocabulary: the base lexicon with L0189's words laid over it, as served at
/// `/lexicon.json`.
pub fn lexicon() -> &'static Lexicon {
    &LEXICON
}

/// The lexicon as the JSON document `generated/lexicon.json` holds.
pub fn lexicon_json() -> String {
    serde_json::to_string_pretty(lexicon()).expect("a lexicon serializes") + "\n"
}
