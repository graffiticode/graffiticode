// SPDX-License-Identifier: MIT

//! Composition: from a program's superset of tagged content to finished assessment items.
//!
//! A program authors more than any one item uses — candidate claims, evidence sources, and for
//! each question (an `outcome`) which claim is correct. For each outcome this selects the
//! content that fits best and assembles the item. It is deterministic: no model, and the same
//! program always yields the same items with the same option labels.
//!
//! Two kinds of finding come out of it. A [`Problem`] is a mistake in the program — a value
//! outside its vocabulary, a required field missing, a reference to nothing — and fails the
//! compile. A warning is a compromise composition had to make (a thin pool of distractors, a
//! stem that gives the answer away); it rides on the item, for an author or the generator's
//! repair loop to act on.
//!
//! The items, their field order and every message are held to the TypeScript compiler's.

use std::collections::{HashMap, HashSet, VecDeque};

use graffiticode_l0000::{NodeId, Number, Value};
use indexmap::IndexSet;
use serde_json::{Map, Value as Json, json};

use crate::authored::{Claim, Meaning, Outcome, Program, Source, Stimulus, Word};
use crate::targets::{AnswerKind, DEFAULT, Target, targets};
use crate::text::{self, norm};

/// A mistake in the program, at the element it concerns when that is known.
#[derive(Debug, PartialEq)]
pub struct Problem {
    pub at: Option<NodeId>,
    pub message: String,
}

// Hand-tuned thresholds, kept together for later calibration against response data.

/// Fewer distinct distractors than this bound to a question, and selection has no real choice.
const MIN_VIABLE_DISTRACTORS: usize = 5;
/// Fewer Part B foil sources than this, and the best three cannot be chosen.
const MIN_VIABLE_PART_B: usize = 5;
/// Foils chosen per item.
const DISTRACTOR_SLOTS: usize = 3;
/// Options per part of an EBSR item, and in a Multiple Choice item.
const PART_OPTIONS: usize = 4;
/// Options in a Multi-Select item: the correct set and its distractors.
const MULTI_SELECT_OPTIONS: usize = 6;
/// The most sentences a Hot Text item asks for.
const HOT_TEXT_SELECT_MAX: usize = 3;
/// A constructed response wants at least this many passage paragraphs.
const SHORT_TEXT_MIN_LINES: usize = 3;
/// A correct option this many times the mean distractor length gives itself away.
const LENGTH_BALANCE_RATIO: f64 = 1.35;
/// How many grades above its target a passage may read before it is flagged.
const GRADE_LEVEL_TOLERANCE: f64 = 1.5;
/// A stem sharing this fraction of the correct option's content words gives it away …
const STEM_GIVEAWAY_RATIO: f64 = 0.5;
/// … if it shares at least this many.
const STEM_GIVEAWAY_MIN: usize = 4;

const LABELS: [&str; 6] = ["A", "B", "C", "D", "E", "F"];
const LEAD_IN: &str = "This question has two parts. First, answer Part A. Then, answer Part B.";
const HOT_TEXT_PART_B: &str = "Click the sentence(s) from the passage that support your answer in Part A.";

/// How tempting each kind of error is, before anything is known about the distractor.
fn error_type_prior(error_type: &str) -> f64 {
    match error_type {
        "faulty-reasoning" | "too-narrow" => 0.1,
        "erroneous-inference" | "erroneous-analysis" => 0.08,
        "too-broad" => 0.07,
        "misreads-detail" | "insignificant" => 0.05,
        _ => 0.0,
    }
}

fn scoring(kind: &str) -> &'static str {
    match kind {
        "short-text" => "0–2 points; hand-scored against the rubric.",
        "multiple-choice" => "Correct option = 1 point; otherwise 0.",
        "multi-select" => "All correct selections (and no others) = 1 point; otherwise 0.",
        _ => "Both parts correct = 1 point; otherwise 0.",
    }
}

/// A number as JSON: an integer without a fraction, and nothing for a value JSON cannot hold.
fn num(n: f64) -> Json {
    if n.fract() == 0.0 && n.abs() < 9e15 {
        Json::from(n as i64)
    } else {
        serde_json::Number::from_f64(n).map_or(Json::Null, Json::Number)
    }
}

/// A passage, or one text of a dual-text set.
#[derive(Clone)]
struct Passage {
    id: String,
    /// The id the program gave a text of a dual-text set.
    alias: Option<String>,
    heading: String,
    kind: String,
    lines: Vec<String>,
    /// The line numbers that are section headings.
    headings: HashSet<usize>,
}

impl Passage {
    /// The text of a numbered line, lines being numbered from one.
    fn line(&self, number: &Value) -> Option<&str> {
        let Value::Num(number) = number else { return None };
        let number = number.to_f64();
        (number.fract() == 0.0 && number >= 1.0)
            .then(|| self.lines.get(number as usize - 1))
            .flatten()
            .map(String::as_str)
    }

    fn is_heading(&self, number: usize) -> bool {
        self.headings.contains(&number)
    }

    fn to_json(&self) -> Json {
        let lines: Vec<Json> = self
            .lines
            .iter()
            .enumerate()
            .map(|(i, text)| {
                // Only a heading says what kind of line it is, so a passage without headings
                // composes as it always has.
                if self.is_heading(i + 1) {
                    json!({ "id": i + 1, "text": text, "kind": "heading" })
                } else {
                    json!({ "id": i + 1, "text": text })
                }
            })
            .collect();
        let mut passage = Map::new();
        passage.insert("id".into(), json!(self.id));
        if let Some(alias) = &self.alias {
            passage.insert("alias".into(), json!(alias));
        }
        passage.insert("heading".into(), json!(self.heading));
        passage.insert("type".into(), json!(self.kind));
        passage.insert("lines".into(), Json::Array(lines));
        Json::Object(passage)
    }
}

/// A program's content, indexed for composition.
struct Context<'a> {
    /// The passage, or text 1 of a dual-text set.
    passage: Passage,
    /// A dual-text set's texts; empty for one passage.
    stimuli: Vec<Passage>,
    dual: bool,
    /// What item ids and seeds are keyed on: the passage's id, or a dual-text set's pair id.
    key: String,
    pair_id: String,
    /// The texts each outcome is written on, by outcome, in a dual-text set.
    from_by_outcome: Vec<Vec<String>>,
    target: &'static Target,
    claims: &'a [Claim],
    sources: &'a [Source],
    words: &'a [Word],
    outcomes: &'a [Outcome],
    claim_by_id: HashMap<&'a str, &'a Claim>,
    source_by_id: HashMap<&'a str, &'a Source>,
    word_by_id: HashMap<&'a str, &'a Word>,
    outcome_ids: HashSet<&'a str>,
}

/// Composes a program: its item, or its items when it asks more than one question, and the
/// problems that fail it. The value is only meaningful when there are no problems.
pub fn compose(mut program: Program) -> (Json, Vec<Problem>) {
    let mut problems = Vec::new();
    let all = targets();
    // The target shapes validation and the standards. A missing or unknown one falls back, so
    // the rest of the program is still checked.
    let known = all.get(&program.target);
    let target = known.unwrap_or(all.default_target());
    let grade = if program.grade > 0.0 { program.grade } else { target.grade };
    let every_target = || all.ids().collect::<Vec<_>>();
    // A dual-text set authors `stimuli` (two texts) in place of the one passage.
    let dual = program.stimuli.is_some();

    let fail = |problems: &mut Vec<Problem>, message: String| problems.push(Problem { at: None, message });
    if !program.target.is_empty() && known.is_none() {
        fail(
            &mut problems,
            format!("unknown target '{}'. Expected one of: {}.", program.target, every_target().join(", ")),
        );
    }
    let (passage, stimuli) = if dual {
        let stimuli = read_stimuli(&program, target, &mut problems);
        let passage = stimuli.first().cloned().unwrap_or_else(|| Passage {
            id: "p".to_owned(),
            alias: None,
            heading: String::new(),
            kind: String::new(),
            lines: Vec::new(),
            headings: HashSet::new(),
        });
        (passage, stimuli)
    } else {
        let passage_type = program.passage_type.clone().unwrap_or_else(|| target.text_type.clone());
        if !passage_type.is_empty() && !matches!(passage_type.as_str(), "literary" | "informational") {
            fail(
                &mut problems,
                format!("Unknown passage type '{passage_type}'. Expected one of: literary, informational."),
            );
        }
        if program.lines.is_empty() {
            fail(&mut problems, "Passage has no `lines`.".to_owned());
        }
        let headings = read_headings(&program.headings, program.lines.len(), "passage", target, &mut problems, None);
        let passage = Passage {
            id: text::slug(&program.heading),
            alias: None,
            heading: program.heading.clone(),
            kind: passage_type,
            lines: program.lines.clone(),
            headings,
        };
        (passage, Vec::new())
    };
    for claim in &program.claims {
        check_claim(claim, target, &mut problems);
    }
    for source in &program.sources {
        check_source(source, &mut problems);
    }
    for word in &program.words {
        check_word(word, target, &mut problems);
    }
    for outcome in &mut program.outcomes {
        check_outcome(outcome, target, &mut problems);
    }
    // `from` names a text, so it only means something in a dual-text set.
    if !dual {
        let sources = program.sources.iter().map(|source| ("source", &source.id.text, &source.from, source.node));
        let outcomes =
            program.outcomes.iter().map(|outcome| ("outcome", &outcome.id.text, &outcome.from, outcome.node));
        for (kind, id, from, at) in sources.chain(outcomes) {
            if !matches!(from, Value::Undefined) {
                let whom = if id.is_empty() { format!("a {kind}") } else { format!("{kind} '{id}'") };
                let message =
                    format!("{whom}: `from` names a text of a dual-text set (stimuli); this program has one passage.");
                problems.push(Problem { at, message });
            }
        }
    }

    // A dual set's items are keyed on both texts' content, so two unrelated sets that reuse the
    // ids t1/t2 and q1 never collide; a single passage keeps its heading's slug.
    let pair_id = if dual { pair_id_of(&stimuli) } else { String::new() };
    let key = if dual { pair_id.clone() } else { passage.id.clone() };
    fn index<'a, T>(items: &'a [T], id: impl Fn(&'a T) -> &'a crate::authored::Id) -> HashMap<&'a str, &'a T> {
        items.iter().filter(|item| id(item).given).map(|item| (id(item).text.as_str(), item)).collect()
    }
    let mut cx = Context {
        passage,
        stimuli,
        dual,
        key,
        pair_id,
        from_by_outcome: Vec::new(),
        target,
        claims: &program.claims,
        sources: &program.sources,
        words: &program.words,
        outcomes: &program.outcomes,
        claim_by_id: index(&program.claims, |claim| &claim.id),
        source_by_id: index(&program.sources, |source| &source.id),
        word_by_id: index(&program.words, |word| &word.id),
        outcome_ids: program
            .outcomes
            .iter()
            .filter(|outcome| outcome.id.given)
            .map(|outcome| outcome.id.text.as_str())
            .collect(),
    };

    // Warnings about the program as a whole lead every item's own.
    let mut shared = Vec::new();
    if program.target.is_empty() {
        shared.push(format!(
            "No target declared; defaulting to {DEFAULT}. Author a top-level 'target' ({}).",
            every_target().join(" | ")
        ));
    }
    if cx.dual {
        for (i, stimulus) in cx.stimuli.iter().enumerate() {
            check_readability(stimulus, grade, &format!("Text {} (\"{}\")", i + 1, stimulus.heading), &mut shared);
        }
    } else {
        check_readability(&cx.passage, grade, "Passage", &mut shared);
    }
    check_references(&cx, &mut problems, &mut shared);
    if cx.dual {
        let (warnings, scopes) = check_dual(&cx, &mut problems);
        shared.extend(warnings);
        cx.from_by_outcome = scopes;
    }

    let mut items: Vec<Map<String, Json>> = program
        .outcomes
        .iter()
        .enumerate()
        .map(|(index, outcome)| compose_outcome(outcome, index, &cx, &shared))
        .collect();
    let mut result = if items.len() == 1 {
        items.remove(0)
    } else {
        let mut result = Map::new();
        result.insert("kind".into(), json!("items"));
        result.insert("items".into(), Json::Array(items.into_iter().map(Json::Object).collect()));
        result
    };
    result.insert("grade".into(), num(grade));
    // `title` is no longer in the lexicon, but a program that already carries one keeps it.
    if !program.title.is_empty() {
        result.insert("title".into(), json!(program.title));
    }
    (Json::Object(result), problems)
}

// --- validation ------------------------------------------------------------------------------

/// Collects problems about one element, each prefixed with which element it is.
struct Checking<'a> {
    problems: &'a mut Vec<Problem>,
    at: Option<NodeId>,
    whom: String,
}

impl Checking<'_> {
    fn fail(&mut self, what: impl AsRef<str>) {
        self.problems.push(Problem { at: self.at, message: format!("{}: {}", self.whom, what.as_ref()) });
    }
}

fn named(kind: &str, article: &str, id: &str) -> String {
    if id.is_empty() { format!("{article} {kind}") } else { format!("{kind} '{id}'") }
}

fn check_claim(claim: &Claim, target: &Target, problems: &mut Vec<Problem>) {
    let mut check = Checking { problems, at: claim.node, whom: named("claim", "a", &claim.id.text) };
    if !matches!(claim.status.as_str(), "supported" | "distractor") {
        check.fail(format!("invalid status '{}'. Expected supported or distractor.", claim.status));
    }
    // A supported claim needs its dimension, to match its outcome. A distractor is bound to
    // its questions by `targets`, so its dimension is optional, but checked if given.
    if !claim.dimension.is_empty() {
        if !target.dimensions.contains(&claim.dimension) {
            check.fail(format!("invalid dimension '{}' for target {}.", claim.dimension, target.id));
        }
    } else if claim.status == "supported" {
        check.fail("supported claim needs a dimension.");
    }
    if claim.text.is_empty() {
        check.fail("missing text.");
    }
    if claim.status == "distractor" {
        if !target.error_types.contains(&claim.error_type) {
            check.fail(format!(
                "distractor needs a valid error-type for target {} ({}).",
                target.id,
                target.error_types.join(", ")
            ));
        }
        if claim.rationale.is_empty() {
            check.fail("distractor needs a rationale (the justification for the foil).");
        }
        if claim.targets.as_ref().is_none_or(Vec::is_empty) {
            check.fail("distractor needs targets (the outcome id(s) of the question(s) it foils).");
        }
    }
    let in_range = |value: &Value| matches!(value, Value::Num(n) if (0.0..=1.0).contains(&n.to_f64()));
    if !matches!(claim.plausibility, Value::Undefined) && !in_range(&claim.plausibility) {
        check.fail("plausibility must be a number between 0 and 1.");
    }
    // A focus claim's standard stands in for its outcome's when the outcome gives none, so a
    // target that holds its standards to the guideline's set checks the claim's too.
    if target.validate_claim_standards && claim.has_standard && !target.standards.contains(&claim.standard) {
        check.fail(format!("invalid standard '{}' for target {}.", claim.standard, target.id));
    }
}

fn check_source(source: &Source, problems: &mut Vec<Problem>) {
    let mut check = Checking { problems, at: source.node, whom: named("source", "a", &source.id.text) };
    if source.id.text.is_empty() {
        check.fail("missing id.");
    }
    if !matches!(source.status.as_str(), "directly-supports" | "supports-wrong-claim" | "irrelevant") {
        check.fail(format!(
            "invalid status '{}'. Expected directly-supports, supports-wrong-claim, or irrelevant.",
            source.status
        ));
    }
    if matches!(source.line, Value::Undefined) && source.quote.is_empty() {
        check.fail("needs a line number or a quote.");
    }
}

/// A targeted word. With meanings it is a Multiple Choice or Multi-Select question's word and
/// needs a correct meaning and a distractor; without, it is a click-the-word candidate.
fn check_word(word: &Word, target: &Target, problems: &mut Vec<Problem>) {
    let whom = named("word", "a", &word.id.text);
    let mut check = Checking { problems, at: word.node, whom: whom.clone() };
    if word.id.text.is_empty() {
        check.fail("missing id.");
    }
    if word.text.is_empty() {
        check.fail("missing text (the targeted word/phrase).");
    }
    if word.meanings.is_empty() {
        return;
    }
    for meaning in &word.meanings {
        let id = if meaning.id.text.is_empty() { "?" } else { &meaning.id.text };
        check.whom = format!("{whom} meaning '{id}'");
        if !matches!(meaning.status.as_str(), "correct" | "distractor") {
            check.fail(format!("invalid status '{}'. Expected correct or distractor.", meaning.status));
        }
        if meaning.text.is_empty() {
            check.fail("missing text (the meaning).");
        }
        if meaning.status == "distractor" {
            if !target.error_types.contains(&meaning.error_type) {
                check.fail(format!(
                    "distractor meaning needs a valid error-type for target {} ({}).",
                    target.id,
                    target.error_types.join(", ")
                ));
            }
            if meaning.rationale.is_empty() {
                check.fail("distractor meaning needs a rationale.");
            }
        }
    }
    check.whom = whom;
    let correct = word.meanings.iter().filter(|meaning| meaning.status == "correct").count();
    if correct == 0 {
        check.fail("needs at least one meaning with status correct.");
    }
    if correct == word.meanings.len() {
        check.fail("needs at least one distractor meaning.");
    }
}

/// Checks a question, and settles its item type: a task model alone implies one.
fn check_outcome(outcome: &mut Outcome, target: &Target, problems: &mut Vec<Problem>) {
    let mut check = Checking { problems, at: outcome.node, whom: named("outcome", "an", &outcome.id.text) };
    if outcome.id.text.is_empty() {
        check.fail("missing id (each question needs a unique id so distractors can target it).");
    }
    // A task model is resolved against this target's table, and must agree with an authored
    // type. This takes the number-to-type step off the generator and makes it a hard check.
    if !outcome.task_model.is_empty() {
        match target.task_models.get(&outcome.task_model) {
            None => {
                let allowed: Vec<String> =
                    target.task_models.iter().map(|(model, kind)| format!("{model}→{kind}")).collect();
                check.fail(format!(
                    "task model '{}' is not available for target {} (allowed: {}).",
                    outcome.task_model,
                    target.id,
                    allowed.join(", ")
                ));
            }
            Some(resolved) if outcome.kind.is_empty() => outcome.kind = resolved.clone(),
            Some(resolved) if outcome.kind != *resolved => check.fail(format!(
                "task model '{}' is {resolved} for target {}, but type is '{}'.",
                outcome.task_model, target.id, outcome.kind
            )),
            Some(_) => {}
        }
    }
    let kind = outcome.kind.as_str();
    let offered = target.item_types();
    if !targets().item_types().contains(kind) {
        let every: Vec<&str> = targets().item_types().into_iter().collect();
        check.fail(format!("invalid type '{kind}'. Expected {}.", every.join(", ")));
    } else if !offered.contains(kind) {
        let offered: Vec<&str> = offered.into_iter().collect();
        check.fail(format!(
            "item type '{kind}' is not available for target {} (allowed: {}).",
            target.id,
            offered.join(", ")
        ));
    }
    if !target.dimensions.contains(&outcome.dimension) {
        check.fail(format!("invalid dimension '{}' for target {}.", outcome.dimension, target.id));
    }
    if let Some(standard) = &outcome.standard
        && !target.standards.contains(standard)
    {
        check.fail(format!("invalid standard '{standard}' for target {}.", target.id));
    }
    // The question owns its correct answer. Only a multi-select over statements takes several:
    // where the options are evidence, `focus` is the one given inference.
    let over_statements = kind == "multi-select" && target.answer_kind == AnswerKind::Statement;
    // A target that enforces its guideline's multi-select shape takes exactly its correct count.
    let exact = if over_statements { target.multi_select } else { None };
    if outcome.focus.is_empty() {
        check.fail("missing focus (the id of the supported claim this question is built around).");
    } else if let Some(shape) = exact
        && outcome.focus.len() != shape.correct
    {
        check.fail(format!(
            "multi-select for target {} takes exactly {} focus claims (the correct set).",
            target.id, shape.correct
        ));
    } else if over_statements && outcome.focus.len() < 2 {
        check.fail("multi-select needs at least 2 focus claims (the correct set).");
    } else if !over_statements && outcome.focus.len() > 1 {
        check.fail(format!("{kind} takes a single focus claim; only statement multi-select takes a list."));
    }
    if exact.is_some() {
        let mut seen = HashSet::new();
        for focus in &outcome.focus {
            if !seen.insert(focus) {
                check.fail(format!("focus names '{focus}' twice."));
            }
        }
    }
    if outcome.stem.is_empty() {
        check.fail("missing stem (author it from the guideline's Appropriate-Stem catalog).");
    }
    if kind == "ebsr" && outcome.stem_b.is_empty() {
        check.fail("EBSR needs a Part B stem (stem-b).");
    }
}

/// How many distinct distractors are bound to a question.
fn distractors_bound_to(outcome: &str, cx: &Context<'_>) -> usize {
    distinct_foils(outcome, cx, &HashSet::new())
}

/// How many distractors bound to a question read differently, from each other and from the
/// texts given (normalised).
fn distinct_foils(outcome: &str, cx: &Context<'_>, except: &HashSet<String>) -> usize {
    let bound = |claim: &&Claim| {
        claim.status == "distractor" && claim.targets.as_ref().is_some_and(|ids| ids.iter().any(|id| id == outcome))
    };
    cx.claims
        .iter()
        .filter(bound)
        .map(|claim| norm(&claim.text))
        .filter(|text| !except.contains(text))
        .collect::<HashSet<_>>()
        .len()
}

/// How many foils an item needs at least and takes at most, for a target that holds its
/// multiple-choice and multi-select items to the guideline's option counts.
#[derive(Clone, Copy)]
struct Shape {
    min_foils: usize,
    max_foils: usize,
}

fn strict_shape(target: &Target, kind: &str) -> Option<Shape> {
    if target.answer_kind != AnswerKind::Statement {
        return None;
    }
    match kind {
        "multi-select" => target
            .multi_select
            .map(|ms| Shape { min_foils: ms.min_options - ms.correct, max_foils: ms.max_options - ms.correct }),
        "multiple-choice" => {
            target.multiple_choice.map(|mc| Shape { min_foils: mc.options - 1, max_foils: mc.options - 1 })
        }
        _ => None,
    }
}

/// Checks the program's references. A duplicate id, a distractor aimed at no question, a focus
/// that is not a supported claim and too few foils fail the compile; a dangling citation or a
/// line outside the passage is a warning.
fn check_references(cx: &Context<'_>, problems: &mut Vec<Problem>, warnings: &mut Vec<String>) {
    let target = cx.target;
    // Each target is tied to a text type. A mismatch is allowed, but said.
    // A dual-text set's types are checked with its texts.
    if !cx.dual && !cx.passage.kind.is_empty() && cx.passage.kind != target.text_type {
        warnings.push(format!(
            "Target {} expects an {} passage, but this passage is {}.",
            target.id, target.text_type, cx.passage.kind
        ));
    }
    let mut duplicates = |kind: &str, ids: &mut dyn Iterator<Item = (&str, Option<NodeId>)>| {
        let mut seen = HashSet::new();
        for (id, at) in ids {
            if !id.is_empty() && !seen.insert(id) {
                problems.push(Problem { at, message: format!("Duplicate {kind} id '{id}'.") });
            }
        }
    };
    duplicates("claim", &mut cx.claims.iter().map(|claim| (claim.id.text.as_str(), claim.node)));
    duplicates("source", &mut cx.sources.iter().map(|source| (source.id.text.as_str(), source.node)));
    duplicates("outcome", &mut cx.outcomes.iter().map(|outcome| (outcome.id.text.as_str(), outcome.node)));

    for claim in cx.claims {
        for cited in &claim.cites {
            if !cx.source_by_id.contains_key(cited.as_str()) {
                warnings.push(format!("claim '{}' cites unknown evidence id '{cited}'.", claim.id.text));
            }
        }
        if claim.status == "distractor" {
            for aimed in claim.targets.iter().flatten() {
                if !cx.outcome_ids.contains(aimed.as_str()) {
                    let message = format!("distractor '{}' targets unknown outcome id '{aimed}'.", claim.id.text);
                    problems.push(Problem { at: claim.node, message });
                }
            }
        }
    }
    for word in cx.words {
        for aimed in &word.targets {
            if !cx.outcome_ids.contains(aimed.as_str()) {
                warnings.push(format!("word '{}' targets unknown outcome id '{aimed}'.", word.id.text));
            }
        }
    }
    for outcome in cx.outcomes {
        let id = &outcome.id.text;
        let mut fail = |message: String| problems.push(Problem { at: outcome.node, message });
        for focus in &outcome.focus {
            if target.answer_kind == AnswerKind::Meaning {
                if !cx.word_by_id.contains_key(focus.as_str()) {
                    fail(format!("outcome '{id}' focus '{focus}' is not a known word id."));
                }
            } else {
                match cx.claim_by_id.get(focus.as_str()) {
                    None => fail(format!("outcome '{id}' focus '{focus}' is not a known claim id.")),
                    Some(claim) if claim.status != "supported" => fail(format!(
                        "outcome '{id}' focus '{focus}' must be a supported claim, not a {}.",
                        claim.status
                    )),
                    Some(_) => {}
                }
            }
        }
        // An item whose options are distractor claims cannot be composed without enough of
        // them. Items whose foils are sources are judged when they are composed.
        let kind = outcome.kind.as_str();
        let foils_are_sources =
            target.answer_kind != AnswerKind::Statement || (kind == "hot-text" && target.single_part_hot_text);
        // A target that enforces its option counts counts what the student would see: distinct
        // foil texts that differ from every correct answer's too.
        let shape = strict_shape(target, kind);
        let needed = match kind {
            _ if foils_are_sources => 0,
            _ if shape.is_some() => shape.map_or(0, |shape| shape.min_foils),
            "ebsr" | "hot-text" | "multiple-choice" => DISTRACTOR_SLOTS,
            "multi-select" => 2,
            _ => 0,
        };
        let correct: Vec<&Claim> =
            outcome.focus.iter().filter_map(|focus| cx.claim_by_id.get(focus.as_str()).copied()).collect();
        let correct_texts: HashSet<String> = correct.iter().map(|claim| norm(&claim.text)).collect();
        if shape.is_some() && correct_texts.len() < correct.len() {
            fail(format!("outcome '{id}': two correct answers have the same text; each choice must read differently."));
        }
        if !id.is_empty() && needed > 0 {
            let bound =
                if shape.is_some() { distinct_foils(id, cx, &correct_texts) } else { distractors_bound_to(id, cx) };
            if bound < needed {
                fail(format!(
                    "outcome '{id}': only {bound} distractor(s) target it; a {kind} item needs at least {needed}."
                ));
            }
        }
    }
    let lines = cx.passage.lines.len();
    for source in cx.sources {
        for backed in &source.supports {
            if !cx.claim_by_id.contains_key(backed.as_str()) {
                warnings.push(format!("source '{}' supports unknown claim id '{backed}'.", source.id.text));
            }
        }
        // A dual-text set places each source in its own text.
        if !cx.dual && !matches!(source.line, Value::Undefined) && source.quote.is_empty() {
            let line = crate::authored::number(&source.line);
            if !line.is_finite() || line < 1.0 || line > lines as f64 {
                let written = crate::authored::text(&source.line);
                warnings
                    .push(format!("source '{}' line {written} is outside the passage (1..{lines}).", source.id.text));
            }
        }
    }
}

/// Warns when a passage reads well above its grade, so the prose can be simplified. Section
/// headings are labels, not prose, so they are left out.
fn check_readability(passage: &Passage, grade: f64, label: &str, warnings: &mut Vec<String>) {
    let prose: Vec<&str> = passage
        .lines
        .iter()
        .enumerate()
        .filter(|(i, _)| !passage.is_heading(i + 1))
        .map(|(_, line)| line.as_str())
        .collect();
    let Some(level) = text::grade_level(&prose.join(" ")) else { return };
    if level > grade + GRADE_LEVEL_TOLERANCE {
        warnings.push(format!(
            "{label} reads above grade {} (est. grade {}); shorten sentences and use simpler, more concrete vocabulary to match the target reading level.",
            Number::Float(grade).display(),
            text::one_decimal(level)
        ));
    }
}

// --- headings and dual-text sets -------------------------------------------------------------

impl Context<'_> {
    /// The texts of a dual-text set an outcome is written on.
    fn texts_of(&self, outcome: &Outcome) -> &[String] {
        self.outcomes
            .iter()
            .position(|other| std::ptr::eq(other, outcome))
            .and_then(|index| self.from_by_outcome.get(index))
            .map_or(&[], Vec::as_slice)
    }
}

/// `headings [n …]`: the line numbers that are section headings. Only a target with headings
/// takes them, and each must be a line of its passage, listed once.
fn read_headings(
    value: &Value,
    lines: usize,
    whom: &str,
    target: &Target,
    problems: &mut Vec<Problem>,
    at: Option<NodeId>,
) -> HashSet<usize> {
    let mut headings = HashSet::new();
    if matches!(value, Value::Undefined) {
        return headings;
    }
    let mut fail = |message: String| problems.push(Problem { at, message: format!("{whom}: {message}") });
    if !target.headings {
        fail(format!("headings are not available for target {}.", target.id));
        return headings;
    }
    let values = match value {
        Value::List(items) => items.iter().collect(),
        one => vec![one],
    };
    for value in values {
        let number = match value {
            Value::Num(number) => number.to_f64(),
            _ => f64::NAN,
        };
        let written = crate::authored::text(value);
        if !(number.is_finite() && number.fract() == 0.0 && number >= 1.0 && number <= lines as f64) {
            fail(format!("heading {written} is not a line of the passage (1..{lines})."));
        } else if !headings.insert(number as usize) {
            fail(format!("heading {written} is listed twice."));
        }
    }
    headings
}

/// A dual-text set's two texts. Text 1 is the primary and must be informational (the
/// guideline makes the informational text the focus); text 2 is informational or literary
/// background. Each needs an id, a title (stems name the texts by title, so the two differ)
/// and some text.
fn read_stimuli(program: &Program, target: &Target, problems: &mut Vec<Problem>) -> Vec<Passage> {
    let raw: &[Stimulus] = program.stimuli.as_deref().unwrap_or_default();
    let fail = |problems: &mut Vec<Problem>, message: String| problems.push(Problem { at: None, message });
    if !target.dual_text {
        let all = targets();
        let dual: Vec<&str> = all.ids().filter(|id| all.get(id).is_some_and(|t| t.dual_text)).collect();
        fail(
            problems,
            format!(
                "stimuli (two texts) are not available for target {}; it takes one passage. Dual-text targets: {}.",
                target.id,
                dual.join(", ")
            ),
        );
    }
    if program.has_passage
        || program.has_lines
        || program.passage_type.is_some()
        || !matches!(program.headings, Value::Undefined)
    {
        fail(problems, "Author either one passage (passage, type, lines, headings) or stimuli, not both.".to_owned());
    }
    if raw.len() != 2 {
        fail(problems, format!("stimuli: a dual-text set has exactly 2 texts; found {}.", raw.len()));
    }
    let mut aliases = HashSet::new();
    let mut titles = HashSet::new();
    let mut texts = Vec::new();
    for (i, stimulus) in raw.iter().enumerate() {
        let alias = &stimulus.alias;
        let whom =
            if text::trim(alias).is_empty() { format!("stimulus {}", i + 1) } else { format!("stimulus '{alias}'") };
        let mut check = Checking { problems: &mut *problems, at: stimulus.node, whom: whom.clone() };
        let repeated = !aliases.insert(alias.clone());
        if text::trim(alias).is_empty() {
            check.fail("missing id.");
        } else if repeated {
            check.fail("duplicate stimulus id.");
        }
        let title = &stimulus.title;
        let title_key = text::collapse_whitespace(title).to_lowercase();
        let repeated = !titles.insert(title_key.clone());
        if title_key.is_empty() {
            check.fail("missing title (stems name each text by its title).");
        } else if repeated {
            check.fail("has the same title as the other text; stems name each text by its title.");
        }
        if !stimulus.lines.iter().any(|line| !text::trim(line).is_empty()) {
            check.fail("has no lines.");
        }
        let kind = stimulus.kind.clone().unwrap_or_default();
        if i == 0 {
            if kind != "informational" {
                let not = if kind.is_empty() { String::new() } else { format!(", not {kind}") };
                check.fail(format!("text 1 must be informational (the primary text of a dual-text set){not}."));
            }
        } else if !matches!(kind.as_str(), "informational" | "literary") {
            let not = if kind.is_empty() { String::new() } else { format!(", not '{kind}'") };
            check.fail(format!("type must be informational or literary{not}."));
        }
        let headings = read_headings(&stimulus.headings, stimulus.lines.len(), &whom, target, problems, stimulus.node);
        texts.push(Passage {
            id: text::slug(title),
            alias: Some(alias.clone()),
            heading: title.clone(),
            kind,
            lines: stimulus.lines.clone(),
            headings,
        });
    }
    texts
}

/// The identity of a dual-text set: both titles, then a hash of both texts' whole content in
/// order (title, type, line count, and each line's text and whether it is a heading). Every
/// field is length-prefixed, so no two different pairs encode alike, whatever their text holds.
fn pair_id_of(texts: &[Passage]) -> String {
    let field = |value: &str| format!("{}:{value}", text::length(value));
    let encoded: String = texts
        .iter()
        .map(|passage| {
            let lines: String = passage
                .lines
                .iter()
                .enumerate()
                .map(|(i, line)| field(line) + &field(if passage.is_heading(i + 1) { "h" } else { "p" }))
                .collect();
            field(&passage.heading) + &field(&passage.kind) + &field(&passage.lines.len().to_string()) + &lines
        })
        .collect();
    let titles: Vec<String> = texts.iter().map(|passage| text::slug(&passage.heading)).collect();
    format!("{}-{:08x}", titles.join("--"), text::hash(&encoded))
}

/// A dual-text set's own rules, from the guideline's "Dual-Text Stimuli". Problems unless noted:
///
/// - `from` names a text: on a source the one its `line` is in, on an outcome the text or texts
///   the item is written on. Omitted, it is text 1.
/// - Every source has a line of its own text, and a quote, if any, is an excerpt of that line.
/// - Items are multiple choice or multi-select, and none is written on a literary text 2 alone.
/// - Each correct answer has evidence that counts (a directly supporting source with a valid
///   line whose `supports` names it); then a one-text item's evidence is all in its text, and a
///   cross-text item's is in both.
/// - Warnings, about the set: 25–40% of its items are written across both texts, and it has
///   items on text 1 alone as well as across both.
///
/// Gives the warnings, and the texts each outcome is written on.
fn check_dual(cx: &Context<'_>, problems: &mut Vec<Problem>) -> (Vec<String>, Vec<Vec<String>>) {
    let mut warnings = Vec::new();
    let Some(first) = cx.stimuli.first().and_then(|text| text.alias.clone()) else {
        return (warnings, Vec::new());
    };
    let aliases: Vec<&str> = cx.stimuli.iter().filter_map(|text| text.alias.as_deref()).collect();
    let by_alias: HashMap<&str, &Passage> =
        cx.stimuli.iter().filter_map(|text| Some((text.alias.as_deref()?, text))).collect();

    // Where each source is, and whether its line (and quote) hold up.
    let mut placed: HashMap<*const Source, (String, bool)> = HashMap::new();
    for source in cx.sources {
        let mut check =
            Checking { problems: &mut *problems, at: source.node, whom: named("source", "a", &source.id.text) };
        let mut alias = first.clone();
        let mut ok = true;
        match &source.from {
            Value::List(_) => {
                check.fail("from names the one text it is in (a stimulus id), not a list.");
                ok = false;
            }
            Value::Undefined => {}
            from => {
                alias = crate::authored::text(from);
                if !by_alias.contains_key(alias.as_str()) {
                    check.fail(format!("from '{alias}' is not a stimulus id ({}).", aliases.join(", ")));
                    ok = false;
                }
            }
        }
        let text = if ok { by_alias.get(alias.as_str()).copied() } else { None };
        let mut line_text = None;
        match &source.line {
            Value::Undefined => {
                check.fail("in a dual-text set a source needs a line (a quote alone can't be placed in a text).");
                ok = false;
            }
            Value::Num(number) if number.to_f64().is_finite() && number.to_f64().fract() == 0.0 => {
                if let Some(text) = text {
                    match text.line(&source.line) {
                        Some(line) => line_text = Some(line),
                        None => {
                            check.fail(format!(
                                "line {} is outside text '{alias}' (1..{}).",
                                crate::authored::text(&source.line),
                                text.lines.len()
                            ));
                            ok = false;
                        }
                    }
                }
            }
            line => {
                check.fail(format!("line {} is not a line number.", crate::authored::text(line)));
                ok = false;
            }
        }
        if source.has_quote {
            let quote = text::collapse_whitespace(&source.quote);
            if quote.is_empty() || !quote.chars().any(|c| c.is_alphabetic() || c.is_numeric()) {
                check.fail("quote has no words; quote an excerpt of the line, or leave the quote out.");
                ok = false;
            } else if let Some(line) = line_text
                && !text::collapse_whitespace(line).contains(&quote)
            {
                check.fail(format!("quote is not in line {} of text '{alias}'.", crate::authored::text(&source.line)));
                ok = false;
            }
        }
        placed.insert(std::ptr::from_ref(source), (alias, ok));
    }

    // Each outcome's texts, its item type, and the evidence behind its correct answer(s).
    let mut scopes = Vec::new();
    for outcome in cx.outcomes {
        let mut check =
            Checking { problems: &mut *problems, at: outcome.node, whom: named("outcome", "an", &outcome.id.text) };
        let named_texts: Vec<String> = match &outcome.from {
            Value::Undefined => vec![first.clone()],
            Value::List(items) => items.iter().map(crate::authored::text).collect(),
            one => vec![crate::authored::text(one)],
        };
        let mut scope: Vec<String> = Vec::new();
        if named_texts.is_empty() {
            check.fail("from is empty; name the text(s) the item draws on.");
        }
        for alias in named_texts {
            if !by_alias.contains_key(alias.as_str()) {
                check.fail(format!("from '{alias}' is not a stimulus id ({}).", aliases.join(", ")));
            } else if scope.contains(&alias) {
                check.fail(format!("from names '{alias}' twice."));
            } else {
                scope.push(alias);
            }
        }
        let kind = outcome.kind.as_str();
        if targets().item_types().contains(kind) && !matches!(kind, "multiple-choice" | "multi-select") {
            check.fail(format!("a dual-text set takes multiple-choice and multi-select items only, not {kind}."));
        }
        if let [only] = scope.as_slice()
            && *only != first
            && by_alias.get(only.as_str()).is_some_and(|text| text.kind == "literary")
        {
            check.fail(format!(
                "text '{only}' is literary background; write items from text 1 or across both texts, never from the literary text alone."
            ));
        }
        let correct: Vec<&Claim> = outcome
            .focus
            .iter()
            .filter_map(|focus| cx.claim_by_id.get(focus.as_str()).copied())
            .filter(|claim| claim.status == "supported")
            .collect();
        let mut cited: IndexSet<String> = IndexSet::new();
        let mut every_claim_counts = !correct.is_empty();
        for claim in correct {
            let counting: Vec<&Source> = claim
                .cites
                .iter()
                .filter_map(|id| cx.source_by_id.get(id.as_str()).copied())
                .filter(|source| {
                    source.status == "directly-supports"
                        && placed.get(&std::ptr::from_ref(*source)).is_some_and(|(_, ok)| *ok)
                        && source.supports.contains(&claim.id.text)
                })
                .collect();
            if counting.is_empty() {
                check.fail(format!(
                    "correct claim '{}' has no evidence that counts (a directly-supports source with a valid line whose supports names it).",
                    claim.id.text
                ));
                every_claim_counts = false;
            }
            for source in counting {
                if let Some((alias, _)) = placed.get(&std::ptr::from_ref(source)) {
                    cited.insert(alias.clone());
                }
            }
        }
        if every_claim_counts && !scope.is_empty() {
            if let [only] = scope.as_slice() {
                let other: Vec<&str> = cited.iter().filter(|alias| *alias != only).map(String::as_str).collect();
                if !other.is_empty() {
                    check.fail(format!(
                        "it draws on text '{only}' only, but its correct answer cites text '{}'.",
                        other.join("', '")
                    ));
                }
            } else {
                let missing: Vec<&str> =
                    scope.iter().filter(|alias| !cited.contains(*alias)).map(String::as_str).collect();
                if !missing.is_empty() {
                    check.fail(format!(
                        "it is written across both texts, but its correct answer cites no evidence in text '{}'.",
                        missing.join("', '")
                    ));
                }
            }
        }
        scopes.push(scope);
    }

    // The set's shape.
    let total = cx.outcomes.len();
    if total > 0 {
        let cross = scopes.iter().filter(|scope| scope.len() == 2).count();
        let share = cross as f64 / total as f64;
        if !(0.25..=0.4).contains(&share) {
            let reachable = (0..=total).any(|k| (0.25..=0.4).contains(&(k as f64 / total as f64)));
            let advice = if reachable {
                String::new()
            } else {
                format!(" No count of {total} item(s) reaches that band; add items.")
            };
            warnings.push(format!(
                "Dual-text set: {cross} of {total} item(s) ({}%) are written across both texts; the guideline wants 25–40%.{advice}",
                text::round(share * 100.0)
            ));
        }
        if !scopes.iter().any(|scope| scope.len() == 1 && scope[0] == first) {
            warnings.push(format!(
                "Dual-text set: no item is written from text 1 (\"{}\") alone; the set should include items from the primary text.",
                cx.stimuli[0].heading
            ));
        }
        if cross == 0 {
            warnings.push("Dual-text set: no item is written across both texts.".to_owned());
        }
    }
    (warnings, scopes)
}

// --- options ---------------------------------------------------------------------------------

/// One answer option: a claim, a piece of evidence or a meaning.
#[derive(Clone, Debug, Default)]
struct Choice<'a> {
    key: Option<&'static str>,
    /// The passage line of an EBSR Part B option, as authored.
    line: Option<Json>,
    text: String,
    correct: bool,
    /// What the option is made from: the field it is reported under, and the id.
    made_from: (&'static str, String),
    error_type: Option<String>,
    status: Option<String>,
    ties_to: Option<String>,
    claim: Option<&'a Claim>,
}

impl<'a> Choice<'a> {
    fn claim(claim: &'a Claim, correct: bool) -> Self {
        Choice {
            text: claim.text.clone(),
            correct,
            made_from: ("claimId", claim.id.text.clone()),
            error_type: (!correct).then(|| claim.error_type.clone()),
            claim: Some(claim),
            ..Choice::default()
        }
    }

    /// A piece of evidence: the correct one, or a foil to the claim it does not support.
    fn source(source: &Source, passage: &Passage, foil_to: Option<&Claim>) -> Self {
        Choice {
            text: source_text(source, passage),
            correct: foil_to.is_none(),
            made_from: ("sourceId", source.id.text.clone()),
            status: foil_to.map(|_| source.status.clone()),
            ties_to: foil_to.map(|correct| first_other_claim(source, correct)),
            ..Choice::default()
        }
    }

    fn meaning(meaning: &Meaning, correct: bool) -> Self {
        Choice {
            text: meaning.text.clone(),
            correct,
            made_from: ("meaningId", meaning.id.text.clone()),
            error_type: (!meaning.error_type.is_empty()).then(|| meaning.error_type.clone()),
            ..Choice::default()
        }
    }

    fn to_json(&self) -> Json {
        let mut option = Map::new();
        let mut set = |name: &str, value: Option<Json>| {
            if let Some(value) = value {
                option.insert(name.to_owned(), value);
            }
        };
        set("key", self.key.map(Json::from));
        set("line", self.line.clone());
        set("text", Some(json!(self.text)));
        set("correct", Some(json!(self.correct)));
        set(self.made_from.0, Some(json!(self.made_from.1)));
        set("errorType", self.error_type.clone().map(Json::from));
        set("status", self.status.clone().map(Json::from));
        set("tiesTo", self.ties_to.clone().map(Json::from));
        Json::Object(option)
    }
}

fn options_json(options: &[Choice<'_>]) -> Json {
    json!({ "options": options.iter().map(Choice::to_json).collect::<Vec<_>>() })
}

fn labelled(mut options: Vec<Choice<'_>>) -> Vec<Choice<'_>> {
    for (option, label) in options.iter_mut().zip(LABELS) {
        option.key = Some(label);
    }
    options
}

/// The label of the correct option.
fn correct_key(options: &[Choice<'_>]) -> Option<&'static str> {
    options.iter().find(|option| option.correct).and_then(|option| option.key)
}

/// The labels of every correct option.
fn correct_keys(options: &[Choice<'_>]) -> Vec<Option<&'static str>> {
    options.iter().filter(|option| option.correct).map(|option| option.key).collect()
}

/// Labels the options with the correct one at a balanced position.
///
/// A shuffle alone is uniform in expectation, but over the few items of one program it can
/// put the answer first every time, which authors noticed. So the distractors are shuffled
/// among themselves and the correct option takes a position that advances with each outcome,
/// offset per program and part: the key neither always starts at A nor repeats.
fn place_correct<'a>(
    correct: Choice<'a>,
    distractors: Vec<Choice<'a>>,
    seed: &str,
    passage: &str,
    part: &str,
    index: usize,
) -> Vec<Choice<'a>> {
    let mut options = text::shuffle(distractors, &format!("{seed}:{part}"));
    let count = options.len() + 1;
    let slot = (index + text::hash(&format!("{passage}:{part}")) as usize % count) % count;
    options.insert(slot, correct);
    labelled(options)
}

fn source_text(source: &Source, passage: &Passage) -> String {
    if source.quote.is_empty() {
        passage.line(&source.line).unwrap_or_default().to_owned()
    } else {
        source.quote.clone()
    }
}

/// The first claim a source backs other than the correct one.
fn first_other_claim(source: &Source, correct: &Claim) -> String {
    source.supports.iter().find(|id| **id != correct.id.text).cloned().unwrap_or_default()
}

fn source_rationale(source: Option<&Source>, status: &str) -> String {
    match source {
        Some(source) if !source.rationale.is_empty() => source.rationale.clone(),
        _ if status == "supports-wrong-claim" => {
            "Real evidence, but it supports a different (erroneous) inference, not the correct one.".to_owned()
        }
        _ => "Does not directly support the inference.".to_owned(),
    }
}

/// How tempting a distractor is to a student who half understands, from 0 to 1. An author's
/// `plausibility` settles it. Otherwise it is read off the program: evidence that also backs
/// the correct claim (which a confused student would cite), the same dimension as the correct
/// answer, a similar length, and how tempting its kind of error tends to be.
pub fn plausibility(distractor: &Claim, correct: &Claim, sources: &HashMap<&str, &Source>) -> f64 {
    if let Value::Num(pinned) = &distractor.plausibility {
        return pinned.to_f64().clamp(0.0, 1.0);
    }
    let mut score = 0.4;
    let overlaps = distractor
        .cites
        .iter()
        .filter_map(|id| sources.get(id.as_str()))
        .any(|source| source.status == "supports-wrong-claim" && source.supports.contains(&correct.id.text));
    if overlaps {
        score += 0.3;
    }
    if !distractor.dimension.is_empty() && distractor.dimension == correct.dimension {
        score += 0.15;
    }
    let (a, b) = (text::length(&distractor.text) as f64, text::length(&correct.text) as f64);
    if a > 0.0 && b > 0.0 {
        score += 0.1 * (1.0 - (a - b).abs() / a.max(b));
    }
    score += error_type_prior(&distractor.error_type);
    score.clamp(0.0, 1.0)
}

/// Chooses an item's foils from the distractors bound to its question: first the most
/// tempting of each kind of error, in the taxonomy's order, then the most tempting left.
///
/// `want` is how many the item needs before a shortfall is worth a warning (a Target 13
/// multi-select takes four foils but is whole with three), and no foil may read like one of
/// `correct_texts`.
fn select_distractors<'a>(
    outcome: &Outcome,
    correct: &Claim,
    cx: &Context<'a>,
    (slots, want): (usize, usize),
    correct_texts: &[&str],
    warnings: &mut Vec<String>,
) -> Vec<&'a Claim> {
    let error_types = &cx.target.error_types;
    // A correct claim is never its own foil.
    let pool: Vec<&Claim> = cx
        .claims
        .iter()
        .filter(|claim| {
            claim.status == "distractor"
                && !outcome.focus.contains(&claim.id.text)
                && claim.targets.as_ref().is_some_and(|ids| ids.contains(&outcome.id.text))
        })
        .collect();
    let score = |claim: &Claim| plausibility(claim, correct, &cx.source_by_id);
    let most_tempting_first =
        |a: &&Claim, b: &&Claim| score(b).total_cmp(&score(a)).then_with(|| text::collate(&a.id.text, &b.id.text));

    let mut seen: HashSet<String> = correct_texts.iter().map(|text| norm(text)).collect();
    let mut chosen: Vec<&Claim> = Vec::new();
    let mut take = |claim: &'a Claim, chosen: &mut Vec<&'a Claim>| {
        if seen.insert(norm(&claim.text)) {
            chosen.push(claim);
        } else {
            warnings.push(format!("Dropped near-duplicate distractor '{}'.", claim.id.text));
        }
    };
    for error_type in error_types {
        if chosen.len() < slots {
            let mut of_type: Vec<&Claim> =
                pool.iter().copied().filter(|claim| claim.error_type == *error_type).collect();
            of_type.sort_by(most_tempting_first);
            if let Some(&claim) = of_type.first() {
                take(claim, &mut chosen);
            }
        }
    }
    let mut rest: VecDeque<&Claim> = {
        let mut rest: Vec<&Claim> =
            pool.iter().copied().filter(|claim| !chosen.iter().any(|taken| std::ptr::eq(*taken, *claim))).collect();
        rest.sort_by(most_tempting_first);
        rest.into()
    };
    while chosen.len() < slots
        && let Some(claim) = rest.pop_front()
    {
        take(claim, &mut chosen);
    }
    if chosen.len() < want {
        warnings
            .push(format!("Only {} distractor claim(s) target this outcome; this item wants {want}.", chosen.len()));
    }
    // Every kind of error can only be represented when the taxonomy fits the slots.
    if error_types.len() <= slots {
        let missing: Vec<&str> = error_types
            .iter()
            .filter(|kind| !chosen.iter().any(|claim| claim.error_type == **kind))
            .map(String::as_str)
            .collect();
        if !missing.is_empty() {
            warnings.push(format!("Distractor error types not represented: {}.", missing.join(", ")));
        }
    }
    chosen.truncate(slots);
    chosen
}

/// The sources that do not support the correct claim, the most tempting first: one that backs
/// a chosen distractor and the correct claim too looks right for more than one option, and an
/// irrelevant line is the least tempting. Gives how many candidates there were, and the best.
fn select_foil_sources<'a>(
    correct: &Claim,
    distractors: &[&Claim],
    cx: &Context<'a>,
    slots: usize,
) -> (usize, Vec<&'a Source>) {
    let mut candidates: Vec<&Source> = cx
        .sources
        .iter()
        .filter(|source| matches!(source.status.as_str(), "supports-wrong-claim" | "irrelevant"))
        .collect();
    let pool = candidates.len();
    let score = |source: &Source| -> f64 {
        if source.status != "supports-wrong-claim" {
            return 0.0;
        }
        let backs_a_distractor = source.supports.iter().any(|id| distractors.iter().any(|claim| claim.id.text == *id));
        0.5 + if backs_a_distractor { 2.0 } else { 0.0 }
            + if source.supports.contains(&correct.id.text) { 1.0 } else { 0.0 }
    };
    candidates.sort_by(|a, b| score(b).total_cmp(&score(a)).then_with(|| text::collate(&a.id.text, &b.id.text)));
    candidates.truncate(slots);
    (pool, candidates)
}

/// Options made of evidence, where the inference is given and the student finds its support:
/// the directly supporting source (or all of them, for Multi-Select) among the most tempting
/// sources that do not support it.
fn evidence_options<'a>(
    correct: &Claim,
    direct: &[&Source],
    cx: &Context<'a>,
    seed: &str,
    index: usize,
    many: bool,
) -> (Vec<Choice<'a>>, usize) {
    let correct_sources = if many { direct } else { &direct[..direct.len().min(1)] };
    let slots = (if many { MULTI_SELECT_OPTIONS } else { PART_OPTIONS }).saturating_sub(correct_sources.len()).max(1);
    let (pool, foils) = select_foil_sources(correct, &[], cx, slots);
    let mut right: Vec<Choice> =
        correct_sources.iter().map(|source| Choice::source(source, &cx.passage, None)).collect();
    let foils: Vec<Choice> = foils.iter().map(|source| Choice::source(source, &cx.passage, Some(correct))).collect();
    let options = if many {
        right.extend(foils);
        labelled(text::shuffle(right, &format!("{seed}:ev")))
    } else if right.is_empty() {
        labelled(text::shuffle(foils, &format!("{seed}:MC")))
    } else {
        place_correct(right.remove(0), foils, seed, &cx.key, "MC", index)
    };
    (options, pool)
}

/// The passage as selectable sentences, with the ones the direct sources support marked: a
/// source with a quote marks the matching sentence, one without marks its whole paragraph.
/// Also how many the student is asked for: one fewer than are valid, so that the expected
/// answer is a subset of the valid ones.
fn selectable_sentences(
    direct: &[&Source],
    cx: &Context<'_>,
    warnings: &mut Vec<String>,
) -> (Vec<Json>, Vec<String>, usize) {
    let whole_lines: Vec<f64> =
        direct.iter().filter(|source| source.quote.is_empty()).filter_map(|source| source.line_number()).collect();
    let quotes: Vec<String> =
        direct.iter().filter(|source| !source.quote.is_empty()).map(|source| norm(&source.quote)).collect();
    let mut selectable = Vec::new();
    let mut correct_ids = Vec::new();
    for (line, paragraph) in cx.passage.lines.iter().enumerate().map(|(i, paragraph)| (i + 1, paragraph)) {
        for (sentence, text) in text::sentences(paragraph).into_iter().enumerate().map(|(i, text)| (i + 1, text)) {
            let normal = norm(&text);
            let correct = whole_lines.contains(&(line as f64))
                || quotes
                    .iter()
                    .any(|quote| *quote == normal || quote.contains(&normal) || normal.contains(quote.as_str()));
            let id = format!("{line}.{sentence}");
            if correct {
                correct_ids.push(id.clone());
            }
            selectable
                .push(json!({ "id": id, "lineId": line, "sentence": sentence, "text": text, "correct": correct }));
        }
    }
    match correct_ids.len() {
        0 => warnings.push("No directly-supporting evidence; Part B has no correct selection.".to_owned()),
        1 => warnings.push("Only 1 valid supporting sentence; author a superset (2+ directly-supporting sentences) so the expected answer is a subset of the valid responses.".to_owned()),
        _ => {}
    }
    let count = if correct_ids.len() <= 1 { 1 } else { HOT_TEXT_SELECT_MAX.min(correct_ids.len() - 1) };
    (selectable, correct_ids, count)
}

// --- warnings about options ------------------------------------------------------------------

/// Warns when the correct option stands out as the longest: a student can pick it on heft.
fn check_length_balance(options: &[Choice<'_>], label: &str, warnings: &mut Vec<String>) {
    let Some(correct) = options.iter().find(|option| option.correct) else { return };
    let foils: Vec<usize> =
        options.iter().filter(|option| !option.correct).map(|option| text::length(&option.text)).collect();
    if foils.is_empty() {
        return;
    }
    let correct = text::length(&correct.text);
    let mean = foils.iter().sum::<usize>() as f64 / foils.len() as f64;
    if mean == 0.0 {
        return;
    }
    let ratio = correct as f64 / mean;
    if foils.iter().all(|foil| *foil <= correct) && ratio >= LENGTH_BALANCE_RATIO {
        warnings.push(format!(
            "{label}: the correct option ({correct} chars) is {}% longer than the average distractor ({} chars) — possible length giveaway. Balance the options' length/detail.",
            text::round((ratio - 1.0) * 100.0),
            text::round(mean)
        ));
    }
}

/// Function words and stem boilerplate, which say nothing about whether a stem echoes its answer.
const STEM_STOPWORDS: &[&str] = &[
    "the",
    "a",
    "an",
    "of",
    "to",
    "in",
    "on",
    "at",
    "for",
    "and",
    "or",
    "but",
    "that",
    "this",
    "these",
    "those",
    "is",
    "are",
    "was",
    "were",
    "be",
    "been",
    "being",
    "it",
    "its",
    "as",
    "by",
    "with",
    "from",
    "into",
    "about",
    "which",
    "what",
    "how",
    "who",
    "whose",
    "why",
    "where",
    "when",
    "your",
    "their",
    "them",
    "they",
    "had",
    "has",
    "have",
    "do",
    "does",
    "did",
    "will",
    "would",
    "can",
    "could",
    "more",
    "than",
    "then",
    "so",
    "such",
    "best",
    "most",
    "two",
    "three",
    "passage",
    "sentence",
    "sentences",
    "inference",
    "inferences",
    "conclusion",
    "conclusions",
    "click",
    "statement",
    "statements",
    "supported",
    "support",
    "supports",
    "answer",
    "part",
    "show",
    "shows",
    "select",
    "provides",
    "author",
    "most",
    "likely",
];

/// The distinctive words of a stem or an answer: not function words, and not the subject.
fn content_words(text: &str, subject: &str) -> IndexSet<String> {
    let subject = norm(subject);
    let subject: HashSet<&str> = subject.split(' ').collect();
    norm(text)
        .split(' ')
        .filter(|word| word.len() > 2 && !STEM_STOPWORDS.contains(word) && !subject.contains(word))
        .map(str::to_owned)
        .collect()
}

/// Warns when a stem reuses most of the correct option's distinctive words, which makes the
/// answer obvious without reading the options. Naming the subject is not a giveaway.
fn check_stem_giveaway(stem: &str, correct: &str, subject: &str, warnings: &mut Vec<String>) {
    let stem = content_words(stem, subject);
    let answer = content_words(correct, subject);
    if answer.len() < STEM_GIVEAWAY_MIN {
        return;
    }
    let shared: Vec<&str> = answer.iter().filter(|word| stem.contains(*word)).map(String::as_str).collect();
    if shared.len() >= STEM_GIVEAWAY_MIN && shared.len() as f64 / answer.len() as f64 >= STEM_GIVEAWAY_RATIO {
        warnings.push(format!(
            "Part A: the stem reuses much of the correct option's wording (shared: {}) — reword the stem into a neutral question so it doesn't echo the answer.",
            shared[..shared.len().min(8)].join(", ")
        ));
    }
}

// --- items -----------------------------------------------------------------------------------

/// The correct answer an item is built around: a claim, or a word's correct meaning.
struct Correct<'a> {
    id: &'a str,
    text: &'a str,
    subject: &'a str,
    standard: &'a str,
}

impl<'a> From<&'a Claim> for Correct<'a> {
    fn from(claim: &'a Claim) -> Self {
        Correct { id: &claim.id.text, text: &claim.text, subject: &claim.subject, standard: &claim.standard }
    }
}

/// An item under construction. Fields keep the order they are first set in.
struct Item(Map<String, Json>);

impl Item {
    fn set(&mut self, name: &str, value: Json) {
        self.0.insert(name.to_owned(), value);
    }

    fn review(&mut self, name: &str, value: Json) {
        self.0["review"][name] = value;
    }

    /// What every item has, whatever its type.
    fn new(kind: &str, outcome: &Outcome, cx: &Context<'_>, dok: &str, correct: Option<Correct<'_>>) -> Self {
        let target = cx.target;
        let dimension = &outcome.dimension;
        // The cite-evidence standard, and a companion: authored, the claim's, or the dimension's.
        let companion =
            [outcome.standard.as_deref().unwrap_or_default(), correct.as_ref().map_or("", |correct| correct.standard)]
                .into_iter()
                .find(|standard| !standard.is_empty())
                .or(target.dim_standard.get(dimension).map(String::as_str));
        let mut standards = vec![target.base_standard.as_str()];
        standards.extend(companion.filter(|standard| !standard.is_empty() && *standard != target.base_standard));

        let mut stem = Map::new();
        stem.insert("partA".into(), json!(outcome.stem));
        // Only the two-part models carry the lead-in.
        match kind {
            "ebsr" => {
                stem.insert("leadIn".into(), json!(LEAD_IN));
                stem.insert("partB".into(), json!(outcome.stem_b));
            }
            "hot-text" => {
                stem.insert("leadIn".into(), json!(LEAD_IN));
                stem.insert("partB".into(), json!(HOT_TEXT_PART_B));
            }
            _ => {}
        }

        let mut item = Item(Map::new());
        item.set("kind", json!("item"));
        let suffix = if outcome.id.text.is_empty() { format!("{kind}-{dimension}") } else { outcome.id.text.clone() };
        item.set("id", json!(format!("{}-{suffix}", cx.key)));
        item.set("type", json!(kind));
        item.set("target", json!(target.id));
        // The task model as authored. It is not derived from the type: several can share one.
        let model = &outcome.task_model;
        let model = if model.len() >= 2 && model[..2].eq_ignore_ascii_case("tm") { &model[2..] } else { model };
        if !model.is_empty() {
            item.set("taskModel", json!(model));
        }
        item.set("standards", json!(standards));
        item.set("dok", json!(dok));
        item.set("dimension", json!(dimension));
        // A dual-text set's items carry both texts; `passage` stays text 1, so a reader that only
        // knows `passage` sees what it always did.
        item.set("passage", cx.passage.to_json());
        if cx.dual {
            let mut passages = Map::new();
            passages.insert("id".into(), json!(cx.pair_id));
            passages.extend(cx.stimuli.first().map(|text| ("primary".to_owned(), text.to_json())));
            passages.insert("secondary".into(), cx.stimuli.get(1).map_or(Json::Null, Passage::to_json));
            item.set("passages", Json::Object(passages));
            item.set("from", json!(cx.texts_of(outcome)));
        } else {
            item.set("passages", Json::Null);
        }
        item.set("stem", Json::Object(stem));
        item.set("distractorAnalysis", json!([]));
        item.set("answerKey", json!({}));
        let correct_claim = correct.map_or(Json::Null, |correct| {
            let mut claim = json!({ "id": correct.id, "text": correct.text });
            if !correct.subject.is_empty() {
                claim["subject"] = json!(correct.subject);
            }
            claim
        });
        item.set(
            "review",
            json!({
                "target": target.id, "standards": standards, "dok": dok, "dimension": dimension,
                "scoring": scoring(kind), "correctClaim": correct_claim, "alternativeClaims": 0,
            }),
        );
        item.set("warnings", json!([]));
        item
    }
}

fn compose_outcome(outcome: &Outcome, index: usize, cx: &Context<'_>, shared: &[String]) -> Map<String, Json> {
    let mut warnings = shared.to_vec();
    let mut item = compose_item(outcome, index, cx, &mut warnings);
    item.set("warnings", json!(warnings));
    item.0
}

fn compose_item(outcome: &Outcome, index: usize, cx: &Context<'_>, warnings: &mut Vec<String>) -> Item {
    let kind = outcome.kind.as_str();
    let id = &outcome.id.text;
    // A written summary is strategic reasoning, whatever its target's usual depth.
    let dok = match (outcome.dok.as_str(), kind) {
        ("", "short-text") => "r-dok3",
        ("", _) => &cx.target.default_dok,
        (authored, _) => authored,
    };
    let seed = format!("{}:{id}:{kind}", cx.key);
    let passage = cx.key.as_str();

    // Optional, but it makes the item's task model explicit and checkable.
    if outcome.task_model.is_empty() {
        warnings.push(format!(
            "Outcome '{id}' does not specify a task-model; add one (e.g. `task-model tm3`) so the item's task model is explicit."
        ));
    }
    // An item written across both texts names each by its title in the stem.
    if cx.dual && cx.texts_of(outcome).len() == 2 {
        let stem = text::collapse_whitespace(&outcome.stem).to_lowercase();
        let missing: Vec<String> = cx
            .stimuli
            .iter()
            .filter(|text| !stem.contains(&text::collapse_whitespace(&text.heading).to_lowercase()))
            .map(|text| format!("\"{}\"", text.heading))
            .collect();
        if !missing.is_empty() {
            warnings.push(format!(
                "Outcome '{id}' is written across both texts; name each text's title in the stem (missing: {}).",
                missing.join(", ")
            ));
        }
    }
    if cx.target.answer_kind == AnswerKind::Meaning {
        return compose_word_meaning(outcome, index, cx, dok, &seed, warnings);
    }

    // The question's correct answer: one claim, or the whole correct set of a multi-select.
    let correct_claims: Vec<&Claim> =
        outcome.focus.iter().filter_map(|id| cx.claim_by_id.get(id.as_str()).copied()).collect();
    let Some(&correct) = correct_claims.first() else {
        warnings.push(format!("Outcome '{id}' focus '{}' not found; cannot compose.", outcome.focus.join(", ")));
        return Item::new(kind, outcome, cx, dok, None);
    };
    let mut item = Item::new(kind, outcome, cx, dok, Some(correct.into()));
    let alternatives =
        cx.claims.iter().filter(|claim| claim.status == "supported" && claim.dimension == outcome.dimension).count();
    item.review("alternativeClaims", json!(alternatives.saturating_sub(1)));

    let direct: Vec<&Source> = correct
        .cites
        .iter()
        .filter_map(|id| cx.source_by_id.get(id.as_str()).copied())
        .filter(|source| source.status == "directly-supports")
        .collect();
    let stem_giveaway = |answer: &str, warnings: &mut Vec<String>| {
        check_stem_giveaway(&outcome.stem, answer, &outcome.subject, warnings)
    };
    let key = |key: Option<&str>| key.map(Json::from);
    let answer_key = |entries: Vec<(&str, Option<Json>)>| {
        let mut answer = Map::new();
        for (name, value) in entries {
            if let Some(value) = value {
                answer.insert(name.to_owned(), value);
            }
        }
        answer.insert("rationale".into(), json!(correct.rationale));
        Json::Object(answer)
    };

    match kind {
        "short-text" => {
            item.set("prompt", json!(outcome.stem));
            let rubric = if outcome.rubric.is_empty() {
                json!([
                    { "score": 2, "descriptor": "Makes a valid inference and supports it with specific, relevant details from the passage." },
                    { "score": 1, "descriptor": "Makes a partially valid inference, or supports it with limited or only partially relevant details." },
                    { "score": 0, "descriptor": "Does not make a valid inference, or provides no relevant textual support." },
                ])
            } else {
                outcome
                    .rubric
                    .iter()
                    .map(|(score, descriptor)| json!({ "score": num(*score), "descriptor": descriptor }))
                    .collect()
            };
            item.set("rubric", rubric);
            item.set("distractorAnalysis", json!([]));
            item.set("answerKey", answer_key(vec![]));
            if cx.passage.lines.len() < SHORT_TEXT_MIN_LINES {
                warnings.push("Short Text items should use a long literary passage; this passage is short.".to_owned());
            }
            return item;
        }
        "multiple-choice" | "multi-select" if cx.target.answer_kind == AnswerKind::Evidence => {
            // The inference is given in the stem; the options are passage evidence.
            let many = kind == "multi-select";
            if many && direct.len() < 2 {
                warnings.push(
                    "Multi-select (evidence) needs at least 2 directly-supporting sources as the correct set."
                        .to_owned(),
                );
            } else if !many && direct.is_empty() {
                warnings.push(
                    "No directly-supporting evidence for the given inference; this item has no correct option."
                        .to_owned(),
                );
            }
            let (options, pool) = evidence_options(correct, &direct, cx, &seed, index, many);
            if pool < MIN_VIABLE_PART_B {
                let advice = if many { "" } else { " so the best foils can be chosen" };
                warnings.push(format!(
                    "Only {pool} non-supporting evidence source(s) available; author at least {MIN_VIABLE_PART_B}{advice}."
                ));
            }
            check_length_balance(&options, "Options", warnings);
            if !many {
                stem_giveaway(options.iter().find(|option| option.correct).map_or("", |option| &option.text), warnings);
            }
            item.set("choice", options_json(&options));
            if many {
                item.set("selectCount", json!(correct_keys(&options).len()));
            }
            let analysis: Vec<Json> = options
                .iter()
                .filter(|option| !option.correct)
                .map(|option| source_analysis(option, "A", cx))
                .collect();
            item.set("distractorAnalysis", json!(analysis));
            item.set(
                "answerKey",
                if many {
                    answer_key(vec![("choices", Some(json!(correct_keys(&options))))])
                } else {
                    answer_key(vec![("choice", key(correct_key(&options)))])
                },
            );
            return item;
        }
        "multiple-choice" => {
            let distractors = select_distractors(
                outcome,
                correct,
                cx,
                (DISTRACTOR_SLOTS, DISTRACTOR_SLOTS),
                &[&correct.text],
                warnings,
            );
            let options = statement_options(correct, &distractors, &seed, passage, index);
            check_length_balance(&options, "Options", warnings);
            stem_giveaway(&correct.text, warnings);
            item.set("choice", options_json(&options));
            item.set("distractorAnalysis", claim_analysis(&options, correct, cx));
            item.set("answerKey", answer_key(vec![("choice", key(correct_key(&options)))]));
            return item;
        }
        "multi-select" => {
            // The correct set is `focus`; the rest of the options are distractors.
            // A target that enforces its option counts takes as many foils as it may show, is
            // whole with as many as it must, and never repeats any correct answer.
            let distractors = match strict_shape(cx.target, kind) {
                Some(shape) => {
                    let texts: Vec<&str> = correct_claims.iter().map(|claim| claim.text.as_str()).collect();
                    select_distractors(outcome, correct, cx, (shape.max_foils, shape.min_foils), &texts, warnings)
                }
                None => {
                    let slots = MULTI_SELECT_OPTIONS.saturating_sub(correct_claims.len()).max(1);
                    select_distractors(outcome, correct, cx, (slots, slots), &[&correct.text], warnings)
                }
            };
            let all = correct_claims
                .iter()
                .map(|claim| Choice::claim(claim, true))
                .chain(distractors.iter().map(|claim| Choice::claim(claim, false)));
            let options = labelled(text::shuffle(all.collect(), &format!("{seed}:MS")));
            check_length_balance(&options, "Options", warnings);
            stem_giveaway(&correct.text, warnings);
            item.set("choice", options_json(&options));
            item.set("selectCount", json!(correct_claims.len()));
            item.set("distractorAnalysis", claim_analysis(&options, correct, cx));
            item.set("answerKey", answer_key(vec![("choices", Some(json!(correct_keys(&options))))]));
            return item;
        }
        "hot-text" if cx.target.single_part_hot_text => {
            // The stem is the whole instruction; the student clicks the supporting sentences.
            let (selectable, correct_ids, count) = selectable_sentences(&direct, cx, warnings);
            item.set("selectable", json!(selectable));
            item.set("selectCount", json!(count));
            item.set("stem", json!({ "partA": outcome.stem }));
            item.set("distractorAnalysis", json!([]));
            item.set("answerKey", answer_key(vec![("partB", Some(json!(correct_ids.join(", "))))]));
            return item;
        }
        _ => {}
    }

    // EBSR and two-part Hot Text share a Part A of statements. Fewer than three foils failed
    // the compile earlier; fewer than five leaves selection little to choose from.
    let bound = distractors_bound_to(id, cx);
    if bound < MIN_VIABLE_DISTRACTORS {
        warnings.push(format!(
            "Only {bound} viable distractor(s) target outcome '{id}'; author at least 5 for stronger selection."
        ));
    }
    let distractors =
        select_distractors(outcome, correct, cx, (DISTRACTOR_SLOTS, DISTRACTOR_SLOTS), &[&correct.text], warnings);
    let part_a = statement_options(correct, &distractors, &seed, passage, index);
    item.set("partA", options_json(&part_a));
    check_length_balance(&part_a, "Part A", warnings);
    stem_giveaway(&correct.text, warnings);
    let Json::Array(mut analysis) = claim_analysis(&part_a, correct, cx) else { unreachable!("an analysis is a list") };

    if kind == "hot-text" {
        // Part A asks for a statement. Selecting sentences is Part B, which is fixed here.
        if mentions_sentences(&outcome.stem) {
            warnings.push(
                "Hot Text Part A must ask for the best STATEMENT (an inference), not passage sentences — selecting sentences is Part B (fixed by the compiler). Use a \"Click on the statement that best…\" stem from stems.md Task Model 2."
                    .to_owned(),
            );
        }
        let (selectable, correct_ids, count) = selectable_sentences(&direct, cx, warnings);
        item.set("selectable", json!(selectable));
        item.set("selectCount", json!(count));
        item.0["stem"]["partB"] = json!(if count <= 1 {
            "Click 1 sentence from the passage that supports your answer in Part A.".to_owned()
        } else {
            format!("Click {count} sentences from the passage that support your answer in Part A.")
        });
        item.set("distractorAnalysis", json!(analysis));
        item.set(
            "answerKey",
            answer_key(vec![("partA", key(correct_key(&part_a))), ("partB", Some(json!(correct_ids.join(", "))))]),
        );
        return item;
    }

    // EBSR Part B: the supporting line among three that do not support it.
    let correct_source = direct.first().copied();
    let (pool, foils) = select_foil_sources(correct, &distractors, cx, DISTRACTOR_SLOTS);
    if pool < MIN_VIABLE_PART_B {
        warnings.push(format!(
            "Only {pool} Part B foil source(s) available; author at least {MIN_VIABLE_PART_B} non-supporting evidence lines (supports-wrong-claim + irrelevant) so the best 3 can be chosen."
        ));
    }
    let with_line = |source: &Source, correct: Option<&Claim>| Choice {
        line: source.line.to_json(),
        ..Choice::source(source, &cx.passage, correct)
    };
    let foil_options: Vec<Choice> = foils.iter().map(|source| with_line(source, Some(correct))).collect();
    let available = usize::from(correct_source.is_some()) + foil_options.len();
    if correct_source.is_none() {
        warnings.push(
            "No directly-supporting evidence for the correct claim; EBSR Part B has no correct option.".to_owned(),
        );
    }
    if available < PART_OPTIONS {
        warnings.push(format!(
            "Only {available} Part B option(s) available; EBSR wants 4. Add irrelevant or supports-wrong-claim evidence sources."
        ));
    }
    let part_b = match correct_source {
        Some(source) => place_correct(with_line(source, None), foil_options, &seed, passage, "B", index),
        None => labelled(text::shuffle(foil_options, &format!("{seed}:B"))),
    };
    item.set("partB", options_json(&part_b));
    check_length_balance(&part_b, "Part B", warnings);
    // If no Part B foil also ties to the correct claim, Part B points back at Part A's answer.
    if !foils.is_empty() && !foils.iter().any(|source| source.supports.contains(&correct.id.text)) {
        warnings.push("Part B options do not overlap the correct Part A option — possible A↔B giveaway.".to_owned());
    }
    analysis.extend(part_b.iter().filter(|option| !option.correct).map(|option| source_analysis(option, "B", cx)));
    item.set("distractorAnalysis", json!(analysis));
    item.set("answerKey", answer_key(vec![("partA", key(correct_key(&part_a))), ("partB", key(correct_key(&part_b)))]));
    item
}

/// Whether a stem asks about a "sentence" or "sentences", as a whole word.
fn mentions_sentences(stem: &str) -> bool {
    let lower = stem.to_ascii_lowercase();
    let word = |c: char| c.is_ascii_alphanumeric() || c == '_';
    lower.match_indices("sentence").any(|(at, found)| {
        let rest = &lower[at + found.len()..];
        let rest = rest.strip_prefix('s').unwrap_or(rest);
        !lower[..at].chars().next_back().is_some_and(word) && !rest.chars().next().is_some_and(word)
    })
}

fn statement_options<'a>(
    correct: &'a Claim,
    distractors: &[&'a Claim],
    seed: &str,
    passage: &str,
    index: usize,
) -> Vec<Choice<'a>> {
    let distractors = distractors.iter().map(|claim| Choice::claim(claim, false)).collect();
    place_correct(Choice::claim(correct, true), distractors, seed, passage, "A", index)
}

/// Why each wrong statement is wrong, and how tempting it is.
fn claim_analysis(options: &[Choice<'_>], correct: &Claim, cx: &Context<'_>) -> Json {
    let analysis = options.iter().filter(|option| !option.correct).map(|option| {
        let id = &option.made_from.1;
        // By id, as readers of the item will find it; the chosen claim itself if it has none.
        let claim = cx.claim_by_id.get(id.as_str()).copied().or(option.claim);
        let tempting = claim.map_or(0.0, |claim| plausibility(claim, correct, &cx.source_by_id));
        let mut entry = Map::new();
        entry.insert("part".into(), json!("A"));
        entry.extend(option.key.map(|key| ("key".to_owned(), json!(key))));
        entry.insert("claimId".into(), json!(id));
        entry.extend(option.error_type.as_ref().map(|kind| ("errorType".to_owned(), json!(kind))));
        entry.insert("tiesTo".into(), json!([id]));
        entry.insert("plausibility".into(), num(text::round(tempting * 100.0) / 100.0));
        entry.insert("rationale".into(), json!(claim.map_or("", |claim| &claim.rationale)));
        Json::Object(entry)
    });
    analysis.collect()
}

/// Why a wrong piece of evidence is wrong.
fn source_analysis(option: &Choice<'_>, part: &str, cx: &Context<'_>) -> Json {
    let id = &option.made_from.1;
    let status = option.status.as_deref().unwrap_or_default();
    let mut entry = Map::new();
    entry.insert("part".into(), json!(part));
    entry.extend(option.key.map(|key| ("key".to_owned(), json!(key))));
    entry.insert("sourceId".into(), json!(id));
    entry.insert("status".into(), json!(status));
    entry.insert("tiesTo".into(), json!(option.ties_to));
    entry.insert("rationale".into(), json!(source_rationale(cx.source_by_id.get(id.as_str()).copied(), status)));
    Json::Object(entry)
}

/// Function words, which are never the answer to a click-the-word item.
const CLICK_STOPWORDS: &[&str] = &[
    "the", "and", "are", "was", "were", "for", "but", "with", "this", "that", "these", "those", "its", "into", "their",
    "they", "them", "from", "has", "have", "had", "not", "you", "your",
];

/// Word Meanings: an item about the meaning of a targeted word. Its options are the word's
/// candidate meanings, or, for the click-the-word model, the words of its paragraph.
fn compose_word_meaning(
    outcome: &Outcome,
    index: usize,
    cx: &Context<'_>,
    dok: &str,
    seed: &str,
    warnings: &mut Vec<String>,
) -> Item {
    let kind = outcome.kind.as_str();
    let id = &outcome.id.text;
    let focus = outcome.focus.first();
    let word = focus.and_then(|id| cx.word_by_id.get(id.as_str()).copied());
    let meanings: &[Meaning] = word.map_or(&[], |word| &word.meanings);
    let right: Vec<&Meaning> = meanings.iter().filter(|meaning| meaning.status == "correct").collect();
    let wrong: Vec<&Meaning> = meanings.iter().filter(|meaning| meaning.status == "distractor").collect();
    let key = right.first().copied();
    let rationale = key.map_or("", |meaning| &meaning.rationale);
    let correct = key.map(|meaning| Correct {
        id: &meaning.id.text,
        text: &meaning.text,
        subject: "",
        standard: &meaning.standard,
    });
    let mut item = Item::new(kind, outcome, cx, dok, correct);
    let Some(word) = word else {
        let focus = focus.map_or("undefined", String::as_str);
        warnings.push(format!("Outcome '{id}' focus '{focus}' is not a known word; cannot compose."));
        return item;
    };
    let mut shown = Map::new();
    shown.insert("text".into(), json!(word.text));
    shown.extend(word.line.to_json().map(|line| ("line".to_owned(), line)));
    if !word.quote.is_empty() {
        shown.insert("quote".into(), json!(word.quote));
    }
    item.set("word", Json::Object(shown));

    let meaning_analysis = |options: &[Choice<'_>]| -> Json {
        let by_id: HashMap<&str, &Meaning> = meanings
            .iter()
            .filter(|meaning| meaning.id.given)
            .map(|meaning| (meaning.id.text.as_str(), meaning))
            .collect();
        let analysis = options.iter().filter(|option| !option.correct).map(|option| {
            let id = &option.made_from.1;
            let mut entry = Map::new();
            entry.insert("part".into(), json!("A"));
            entry.extend(option.key.map(|key| ("key".to_owned(), json!(key))));
            entry.insert("meaningId".into(), json!(id));
            entry.extend(option.error_type.as_ref().map(|kind| ("errorType".to_owned(), json!(kind))));
            entry.insert("rationale".into(), json!(by_id.get(id.as_str()).map_or("", |meaning| &meaning.rationale)));
            Json::Object(entry)
        });
        analysis.collect()
    };

    match kind {
        // Click the word: the paragraph containing the word is shown, and the student clicks
        // the word that matches the definition in the stem.
        "hot-text" => {
            let correct_norm = norm(&word.text);
            let by_line = cx.passage.line(&word.line).unwrap_or_default();
            let by_containing = cx
                .passage
                .lines
                .iter()
                .find(|line| norm(line).split(' ').any(|word| word == correct_norm))
                .map_or("", String::as_str);
            let excerpt =
                [by_line, by_containing, &word.quote].into_iter().find(|text| !text.is_empty()).unwrap_or_default();
            if excerpt.is_empty() {
                let focus = &word.id.text;
                warnings.push(format!(
                    "Outcome '{id}': word '{focus}' needs a 'line' (the paragraph it appears in) or a 'quote' so there is an excerpt to select from."
                ));
            }
            let excerpt_norm = norm(excerpt);
            let in_excerpt: HashSet<&str> = excerpt_norm.split(' ').filter(|word| !word.is_empty()).collect();
            // The choices are curated when the author gave any: other words in this paragraph,
            // or the word's own one-word distractor meanings (the generator often authors the
            // candidates that way). Otherwise every content word is a choice.
            let others: Vec<&Word> = cx.words.iter().filter(|other| other.id.text != word.id.text).collect();
            let one_word = |text: &str| !text::trim(text).contains(text::is_space);
            let candidates: HashSet<String> = others
                .iter()
                .map(|other| norm(&other.text))
                .chain(wrong.iter().filter(|meaning| one_word(&meaning.text)).map(|meaning| norm(&meaning.text)))
                .filter(|candidate| in_excerpt.contains(candidate.as_str()))
                .collect();
            let curated = !candidates.is_empty();
            let mut any_correct = false;
            let mut selectable_count = 0;
            let tokens: Vec<Json> = text::words(excerpt)
                .enumerate()
                .map(|(idx, raw)| {
                    let outside = |c: char| !c.is_ascii_alphanumeric();
                    let core = raw.trim_matches(outside);
                    let before = &raw[..raw.len() - raw.trim_start_matches(outside).len()];
                    let after = &raw[raw.trim_end_matches(outside).len()..];
                    let normal = norm(core);
                    let selectable = if curated {
                        normal == correct_norm || candidates.contains(&normal)
                    } else {
                        text::length(core) > 2 && !CLICK_STOPWORDS.contains(&normal.as_str())
                    };
                    let correct = selectable && normal == correct_norm;
                    any_correct |= correct;
                    selectable_count += usize::from(selectable);
                    let shown = if core.is_empty() { raw } else { core };
                    json!({ "idx": idx, "pre": before, "text": shown, "post": after, "selectable": selectable, "correct": correct })
                })
                .collect();
            // A candidate outside the paragraph cannot be a choice. Words that belong to
            // another item — another outcome's focus, or a word with meanings — are not candidates.
            let focused: HashSet<&str> =
                cx.outcomes.iter().flat_map(|outcome| &outcome.focus).map(String::as_str).collect();
            for other in others {
                if focused.contains(other.id.text.as_str()) || other.has_meanings {
                    continue;
                }
                if !in_excerpt.contains(norm(&other.text).as_str()) {
                    warnings.push(format!(
                        "word '{}' (\"{}\") is not in the correct word's paragraph, so it cannot be a click-the-word choice — keep all candidates in that paragraph.",
                        other.id.text, other.text
                    ));
                }
            }
            if !any_correct {
                warnings.push(format!(
                    "Outcome '{id}': the correct word \"{}\" is not a selectable word in the excerpt.",
                    word.text
                ));
            }
            if selectable_count < 3 {
                warnings.push(format!(
                    "Click-the-word: only {selectable_count} selectable word(s) — author a few distractor candidate words in the correct word's paragraph (or use a fuller paragraph)."
                ));
            }
            if !excerpt.is_empty() && norm(&outcome.stem).contains(&excerpt_norm) {
                warnings.push(
                    "Click-the-word stem should be just the instruction and the definition — the paragraph is shown separately; do not paste it into the stem."
                        .to_owned(),
                );
            }
            item.set("wordSelect", json!({ "excerpt": excerpt, "tokens": tokens }));
            item.set("selectCount", json!(1));
            item.set("stem", json!({ "partA": outcome.stem }));
            item.review("correctClaim", json!({ "id": word.id.text, "text": word.text }));
            item.set("distractorAnalysis", json!([]));
            item.set("answerKey", json!({ "word": word.text, "rationale": rationale }));
        }
        "multi-select" => {
            if right.len() < 2 {
                warnings.push("Multi-select (word meaning) needs at least 2 correct meanings.".to_owned());
            }
            let slots = MULTI_SELECT_OPTIONS.saturating_sub(right.len()).max(1);
            let all = right
                .iter()
                .map(|meaning| Choice::meaning(meaning, true))
                .chain(wrong.iter().take(slots).map(|meaning| Choice::meaning(meaning, false)));
            let options = labelled(text::shuffle(all.collect(), &format!("{seed}:WM")));
            check_length_balance(&options, "Options", warnings);
            item.set("choice", options_json(&options));
            item.set("selectCount", json!(correct_keys(&options).len()));
            item.set("distractorAnalysis", meaning_analysis(&options));
            item.set("answerKey", json!({ "choices": correct_keys(&options), "rationale": rationale }));
        }
        // Multiple Choice: the correct meaning among up to three others.
        _ => {
            let foils: Vec<Choice> =
                wrong.iter().take(PART_OPTIONS - 1).map(|meaning| Choice::meaning(meaning, false)).collect();
            let options = match key {
                Some(meaning) => place_correct(Choice::meaning(meaning, true), foils, seed, &cx.key, "MC", index),
                None => {
                    warnings
                        .push("No correct meaning for the targeted word; this item has no correct option.".to_owned());
                    labelled(text::shuffle(foils, &format!("{seed}:MC")))
                }
            };
            check_length_balance(&options, "Options", warnings);
            check_stem_giveaway(&outcome.stem, key.map_or("", |meaning| &meaning.text), &outcome.subject, warnings);
            item.set("choice", options_json(&options));
            item.set("distractorAnalysis", meaning_analysis(&options));
            let mut answer = Map::new();
            answer.extend(correct_key(&options).map(|key| ("choice".to_owned(), json!(key))));
            answer.insert("rationale".into(), json!(rationale));
            item.set("answerKey", Json::Object(answer));
        }
    }
    item
}
