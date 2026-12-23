// SPDX-License-Identifier: MIT

//! The profile constants the TypeScript mirror shares, as JSON (docs/l0187-typescript-mirror-plan.md,
//! "Independence rules": the profile's constants are shared declaratively). Built here, on the
//! test path, so a mirror fixture can never fail a release: `examples/profile.rs` prints it, the
//! mirror's `npm run rust:fixtures` writes it to `tests/conformance/profile.json`, and the
//! differential test (`scripts/lang-differential.sh`) checks the committed file is current; no
//! `cargo test` does, since the deploy runs `cargo test --locked`. `emit` and `generated/` are not
//! involved.
//!
//! Constants and the preset tables only. The per-kind content-box rules (`profile::shape::
//! text_width`/`text_height`) are functions, not constants: the mirror implements them from the
//! design and the calibration evidence (plan phase 4).

use graffiticode_l0187::profile::{self, Profile};
use serde_json::{Value, json};

const FONT_SIZES: [&str; 5] = ["SMALL", "MEDIUM", "LARGE", "EXTRA_LARGE", "HUGE"];
const STROKE_WIDTHS: [&str; 2] = ["THIN", "THICK"];

pub fn profile_json() -> Value {
    let font_sizes: serde_json::Map<String, Value> =
        FONT_SIZES.iter().map(|t| (t.to_string(), json!(profile::font_size(t)))).collect();
    let text_lines: serde_json::Map<String, Value> = FONT_SIZES
        .iter()
        .map(|t| (t.to_string(), json!(profile::text_line(profile::font_size(t)))))
        .chain([("section-title".to_string(), json!(profile::text_line(profile::section::TITLE_SIZE)))])
        .collect();
    let stroke_widths: serde_json::Map<String, Value> =
        STROKE_WIDTHS.iter().map(|t| (t.to_string(), json!(profile::stroke_width(t)))).collect();
    let profiles: serde_json::Map<String, Value> = [Profile::V1, Profile::V2]
        .into_iter()
        .map(|p| (p.name().to_string(), json!({ "measuresCjk": p.measures_cjk() })))
        .collect();
    json!({
        "profiles": profiles,
        "default": Profile::from_tag("").name(),
        "font": { "file": "crates/core/fonts/Inter-Medium.otf", "revision": profile::FONT_REVISION },
        "fontSizes": font_sizes,
        "strokeWidths": stroke_widths,
        "lineHeight": { "note": profile::line_height::NOTE },
        "textLine": text_lines,
        "sticky": {
            "size": profile::sticky::SIZE,
            "wide": profile::sticky::WIDE,
            "padX": profile::sticky::PAD_X,
            "padY": profile::sticky::PAD_Y,
            "tailEms": profile::sticky::TAIL_EMS,
        },
        "shape": {
            "min": profile::shape::MIN,
            "max": profile::shape::MAX,
            "step": profile::shape::STEP,
            "maxAspect": profile::shape::MAX_ASPECT,
        },
        "textbox": { "maxEms": profile::textbox::MAX_EMS },
        "label": {
            "lineHeight": profile::label::LINE_HEIGHT,
            "padXEms": profile::label::PAD_X_EMS,
            "padY": profile::label::PAD_Y,
        },
        "section": {
            "padding": profile::section::PADDING,
            "titleSize": profile::section::TITLE_SIZE,
            "titleBand": profile::section::TITLE_BAND,
            "titleGap": profile::section::TITLE_GAP,
            "titlePad": profile::section::TITLE_PAD,
            "empty": profile::section::EMPTY,
        },
        "spacing": {
            "gutter": profile::spacing::GUTTER,
            "regionGutter": profile::spacing::REGION_GUTTER,
            "emptyGroup": profile::spacing::EMPTY_GROUP,
            "repairStep": profile::spacing::REPAIR_STEP,
        },
        "emojiAdvanceEms": profile::EMOJI_ADVANCE_EMS,
        "cjkAdvanceEms": profile::CJK_ADVANCE_EMS,
        "limits": {
            "crossingSweeps": profile::limits::CROSSING_SWEEPS,
            "repairRounds": profile::limits::REPAIR_ROUNDS,
            "routeEvaluations": profile::limits::ROUTE_EVALUATIONS,
            "objects": profile::limits::OBJECTS,
            "textChars": profile::limits::TEXT_CHARS,
        },
    })
}

/// The file's text: pretty JSON and a final newline.
pub fn profile_text() -> String {
    serde_json::to_string_pretty(&profile_json()).unwrap() + "\n"
}
