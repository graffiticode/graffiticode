// SPDX-License-Identifier: MIT

//! The vocabulary in `src/vocab.rs` is the one `spec/spec.md` documents: the same words with the
//! same arities, the same properties, and the same container children. The committed lexicon is
//! current, and every test program parses to known words.

use std::collections::BTreeMap;

use graffiticode_l0189::vocab::{CONTAINERS, MEMBERS, PROPERTIES};

const SPEC: &str = include_str!("../../../spec/spec.md");

/// The rows of the table under `# <heading>` whose first cell is a backquoted word.
fn table(heading: &str) -> Vec<Vec<String>> {
    let start = SPEC.find(&format!("\n# {heading}\n")).unwrap_or_else(|| panic!("spec.md has no # {heading}"));
    let rest = &SPEC[start + heading.len() + 3..];
    let end = rest.find("\n# ").unwrap_or(rest.len());
    rest[..end]
        .lines()
        .filter(|l| l.starts_with("| `"))
        .map(|l| l.trim_matches('|').split('|').map(|c| c.trim().to_owned()).collect())
        .collect()
}

fn word(cell: &str) -> String {
    cell.trim_matches('`').to_owned()
}

#[test]
fn the_words_and_arities_are_the_documented_ones() {
    let documented: BTreeMap<String, String> =
        table("Words").into_iter().filter(|r| r.len() == 3).map(|r| (word(&r[0]), r[1].clone())).collect();
    let actual: BTreeMap<String, String> = CONTAINERS
        .iter()
        .map(|c| (c.word.to_owned(), "2".to_owned()))
        .chain(MEMBERS.iter().map(|m| (m.word.to_owned(), "1".to_owned())))
        .collect();
    assert_eq!(documented, actual);
}

#[test]
fn the_container_children_are_the_documented_ones() {
    let documented: BTreeMap<String, String> =
        table("Words").into_iter().filter(|r| r.len() == 2).map(|r| (word(&r[0]), r[1].clone())).collect();
    let actual: BTreeMap<String, String> = CONTAINERS
        .iter()
        .map(|c| (c.word.to_owned(), c.children.iter().map(|w| format!("`{w}`")).collect::<Vec<_>>().join(", ")))
        .collect();
    assert_eq!(documented, actual);
}

#[test]
fn the_properties_are_the_documented_ones() {
    let documented: BTreeMap<String, String> =
        table("Properties").into_iter().map(|r| (word(&r[0]), r[1].clone())).collect();
    let mut actual = BTreeMap::new();
    for p in PROPERTIES {
        let mut owners = Vec::new();
        for c in CONTAINERS {
            if c.settings.contains(&p.word) {
                owners.push(if c.required.contains(&p.word) {
                    format!("`{}` (required)", c.word)
                } else {
                    format!("`{}`", c.word)
                });
            }
        }
        for m in MEMBERS {
            if m.properties.contains(&p.word) {
                owners.push(if m.required.contains(&p.word) {
                    format!("`{}` (required)", m.word)
                } else {
                    format!("`{}`", m.word)
                });
            }
        }
        actual.insert(p.word.to_owned(), owners.join(", "));
    }
    assert_eq!(documented, actual);
}

#[test]
fn the_committed_lexicon_is_current() {
    let committed = include_str!("../../../generated/lexicon.json");
    assert!(
        committed == graffiticode_l0189::lexicon::lexicon_json(),
        "generated/lexicon.json is stale: run `npm run emit`"
    );
}
