# The semantic board, as the conformance fixture writes it

A data contract shared by the Rust and the TypeScript mirror (docs/l0187-typescript-mirror-plan.md,
phase 3): the JSON shape of the board a program declares after stage S (evaluation and
resolution), before any measurement or geometry. It fixes field names, types and when a field is
omitted. It says nothing about which values a program produces: defaults, order and resolution
rules are the language's, in `spec/spec.md` and `docs/l0187-language-design.md`.

Every object is exactly the fields listed; a field marked *optional* is omitted, not `null`, when
it has no value. Numbers are JSON numbers (`100` and `100.0` are equal). Tags are their uppercase
spellings (`"MEDIUM"`, `"ARROW_LINES"`), colours as the compiled board has them.

## Board

| Field | Type | |
|---|---|---|
| `profile` | string | the layout profile tag |
| `title` | string | optional |
| `showPageTabs` | boolean | |
| `showPageMenu` | boolean | |
| `fileKey` | string | optional: the FigJam file key from `save-to-figjam`, never a link |
| `pages` | Page[] | in written order |

## Page

| Field | Type | |
|---|---|---|
| `id`, `name` | string | |
| `background` | string | optional |
| `region` | Region | the page's own arrangement |
| `connectors` | Connector[] | every connector on the page |

## Region

`{ "layout": Layout, "children": Child[] }`: a page's, section's or group's direct placeable
children, in written order.

Layout is one of `{"mode": "AUTO"}`, `{"mode": "ROW"}`, `{"mode": "COLUMN"}`,
`{"mode": "GRID", "columns": n}`, `{"mode": "FLOW", "direction": "RIGHT" | "LEFT" | "DOWN" | "UP"}`.

## Child

An object with `"type"` first among its fields: `"sticky"`, `"shape"` or `"textbox"` (a Mark),
`"section"` (a Section) or `"group"` (a Group), and that object's fields beside it.

**Mark:** `id`, `text` (strings); `kind` (string, optional: shapes only); `fill`, `stroke`,
`color` (strings, optional); `strokeWidth` (string, optional: shapes only); `opacity` (number);
`fontSize` (string); `before` (string[], optional: omitted when empty).

**Section:** `id`, `name` (strings); `fill` (string, optional); `opacity` (number); `region`
(Region); `before` (string[], optional: omitted when empty).

**Group:** `id` (string); `region` (Region); `before` (string[], optional: omitted when empty).

## Connector

`id`, `from`, `to` (strings); `label`, `stroke` (strings, optional); `strokeWidth`, `fontSize`,
`lineStyle`, `fromCap`, `toCap` (strings); `opacity` (number).
