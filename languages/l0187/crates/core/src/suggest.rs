// SPDX-License-Identifier: MIT

//! Suggestions for a word or tag the parser did not know (design §11: name the likely correct
//! word). The parser reports only the unknown spelling, so the candidates are L0187's own words
//! and tags, and a suggestion is made only when a few of them are clearly close:
//!
//! 1. the same spelling up to case and `-`/`_` (`row` → `ROW`, `Sticky` → `sticky`);
//! 2. a tag the spelling begins, as a whole part (`ARROW` → `ARROW_LINES`, `ARROW_EQUILATERAL`);
//! 3. the nearest by edit distance (transpositions count once), within 1 for a spelling of up to
//!    four characters and 2 beyond.
//!
//! The first rule that finds anything decides. More than [`MAX`] candidates, or none, suggest
//! nothing.

use crate::vocab::{CONTAINERS, MEMBERS, PROPERTIES, SAVE_TO_FIGJAM, TAG_SETS};

/// The most candidates one suggestion names.
pub const MAX: usize = 3;

/// Every word and tag a program can use.
fn vocabulary() -> Vec<&'static str> {
    let mut all: Vec<&'static str> = PROPERTIES.iter().map(|p| p.word).collect();
    all.extend(MEMBERS.iter().map(|m| m.word));
    all.extend(CONTAINERS.iter().map(|c| c.word));
    all.push(SAVE_TO_FIGJAM);
    for set in TAG_SETS {
        all.extend(set.names());
    }
    all
}

fn folded(s: &str) -> String {
    s.chars().map(|c| if c == '_' { '-' } else { c.to_ascii_lowercase() }).collect()
}

/// Optimal string alignment distance: insertions, deletions, substitutions and adjacent
/// transpositions each cost one.
fn distance(a: &str, b: &str) -> usize {
    let (a, b): (Vec<char>, Vec<char>) = (a.chars().collect(), b.chars().collect());
    let mut d = vec![vec![0usize; b.len() + 1]; a.len() + 1];
    for (i, row) in d.iter_mut().enumerate() {
        row[0] = i;
    }
    for (j, cell) in d[0].iter_mut().enumerate() {
        *cell = j;
    }
    for i in 1..=a.len() {
        for j in 1..=b.len() {
            let cost = usize::from(a[i - 1] != b[j - 1]);
            d[i][j] = (d[i - 1][j] + 1).min(d[i][j - 1] + 1).min(d[i - 1][j - 1] + cost);
            if i > 1 && j > 1 && a[i - 1] == b[j - 2] && a[i - 2] == b[j - 1] {
                d[i][j] = d[i][j].min(d[i - 2][j - 2] + 1);
            }
        }
    }
    d[a.len()][b.len()]
}

/// The words or tags `unknown` most likely meant, in vocabulary order; empty when none is close.
pub fn suggestions(unknown: &str) -> Vec<&'static str> {
    let all = vocabulary();
    let key = folded(unknown);
    let pick = |found: Vec<&'static str>| if found.len() <= MAX { found } else { Vec::new() };

    let same: Vec<_> = all.iter().copied().filter(|w| folded(w) == key).collect();
    if !same.is_empty() {
        return pick(same);
    }
    let prefix = format!("{key}-");
    let begun: Vec<_> = all.iter().copied().filter(|w| w.contains('_') && folded(w).starts_with(&prefix)).collect();
    if !begun.is_empty() {
        return pick(begun);
    }
    let limit = if key.chars().count() <= 4 { 1 } else { 2 };
    let scored: Vec<(usize, &'static str)> =
        all.iter().map(|w| (distance(&key, &folded(w)), *w)).filter(|(d, _)| *d <= limit).collect();
    let Some(best) = scored.iter().map(|(d, _)| *d).min() else { return Vec::new() };
    pick(scored.into_iter().filter(|(d, _)| *d == best).map(|(_, w)| w).collect())
}

/// " Did you mean `a`?", " Did you mean `a` or `b`?", or "" when there is nothing to suggest.
pub fn did_you_mean(unknown: &str) -> String {
    let found = suggestions(unknown);
    let quoted: Vec<String> = found.iter().map(|w| format!("`{w}`")).collect();
    match quoted.as_slice() {
        [] => String::new(),
        [one] => format!(" Did you mean {one}?"),
        [rest @ .., last] => format!(" Did you mean {} or {last}?", rest.join(", ")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn case_and_separators_are_ignored() {
        assert_eq!(suggestions("row"), ["ROW"]);
        assert_eq!(suggestions("Sticky"), ["sticky"]);
        assert_eq!(suggestions("FONT_SIZE"), ["font-size"]);
        assert_eq!(suggestions("figjam-v2"), ["FIGJAM_V2"]);
    }

    #[test]
    fn a_tag_begun_as_a_whole_part() {
        assert_eq!(suggestions("ARROW"), ["ARROW_LINES", "ARROW_EQUILATERAL"]);
        assert_eq!(suggestions("CIRCLE"), ["CIRCLE_FILLED"]);
        assert!(suggestions("ARR").is_empty(), "only whole parts");
    }

    #[test]
    fn near_misspellings_within_the_limit() {
        assert_eq!(suggestions("stikcy"), ["sticky"]);
        assert_eq!(suggestions("conector"), ["connector"]);
        assert_eq!(suggestions("DASHD"), ["DASHED"]);
        assert_eq!(suggestions("colour"), ["color"]);
        assert!(suggestions("italic").is_empty(), "no word is close to italic");
        assert!(suggestions("bold").is_empty(), "board is two edits from bold, over the limit of 1");
    }

    #[test]
    fn the_message() {
        assert_eq!(did_you_mean("stikcy"), " Did you mean `sticky`?");
        assert_eq!(did_you_mean("ARROW"), " Did you mean `ARROW_LINES` or `ARROW_EQUILATERAL`?");
        assert_eq!(did_you_mean("colour"), " Did you mean `color`?");
        assert_eq!(did_you_mean("italic"), "");
    }
}
