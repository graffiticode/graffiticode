# The measurement, as the conformance fixture writes it

A data contract shared by the Rust and the TypeScript mirror (docs/l0187-typescript-mirror-plan.md,
phase 4): the JSON shape of what stages R (resource limits) and M (measurement and sizing) make of
a program that passes stage S. It fixes field names, types and when a field is present. It says
nothing about the values: the font, wrapping, coverage, box and content-box rules are the
language's (`spec/spec.md`, `docs/l0187-language-design.md`, the profile in `profile.json` and the
calibration evidence in `docs/evidence/l0187-calibration/`).

Numbers are JSON numbers, in pixels unless noted; they are compared to within 1e-9 (summation
order), never rounded.

## Measurement

`{ "marks": {id: Measured}, "labels": {id: Measured}, "titles": {id: number} }`

- `marks`: every sticky, shape and textbox on the board, by its id.
- `labels`: every connector with a `label`, by the connector's id.
- `titles`: every section, by its id: the width the section needs for its title.

## Measured

| Field | Type | |
|---|---|---|
| `width`, `height` | number | the box |
| `content` | `{x, y, w, h}` | the area the text is laid out in, relative to the box |
| `fontSize` | number | pixels |
| `lineHeight` | number | a multiple of `fontSize` |
| `lines` | Line[] | in order; re-joined with their breaks they are exactly the text |

## Line

`{ "text": string, "break": Break, "width": number }`: the line's text, what ended it, and its
measured advance.

Break is one of `{"kind": "hard", "text": "\n" | "\r\n"}` (a newline in the text),
`{"kind": "soft", "text": ws}` (a wrap at a break opportunity, and the white space consumed there),
`{"kind": "cluster"}` (a word too long for the line, broken between grapheme clusters), or
`{"kind": "end", "text": ws}` (the end of the text, and the white space it ends with).
