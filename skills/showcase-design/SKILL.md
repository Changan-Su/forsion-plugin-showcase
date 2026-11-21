---
name: showcase-design
description: Author multi-page Showcase v1 demo decks and render 2× PNGs with native Forsion components. Use for product screenshots, source-to-preview layouts, and feature explainers built only from demo data.
---

# Showcase Design

## Workflow

1. Establish one feature, the audience, the format, and the language. Use fictional demo data written for this graphic. Never inspect a real vault or conversation for material.
2. Call `showcase_components`. If no desktop workspace is active, ask the user to open Showcase with the intended local vault and keep it open. Do not fall back to a hand-built native interface.
3. Call `showcase_list_decks` if revising an existing project. Read it with `showcase_read_deck({id})` to obtain its current `revision`. Save with `showcase_save_deck({deck, expectedRevision})`; use `null` only to create a new ID. If a revision has changed, read and merge or ask rather than overwrite.
4. Call `showcase_render_png({id, pageId, theme?, locale?})` once per requested page. The app writes directly to its work folder; do not supply paths. On success report the returned vault-relative path and dimensions. Use `overlap`, `text-outside-page` and `text-clipped` warnings with block IDs to revise unintended layout problems. If a native block is clipped, enlarge it or shorten the demo content before retrying; no PNG is written. On failure describe the failing block or prerequisite; do not claim an export. The result card is a preview for the user; do not claim to have seen the pixels unless you have.

## v1 data contract

UTF-8 JSON. Top-level keys are `version: 1`, lowercase slug `id`, `title`, named `data`, and `pages`. IDs contain 1–64 lowercase ASCII letters, digits or hyphens, beginning with a letter or digit. IDs are unique within each collection. Except data payloads, a localized field accepts a plain string or `{ "zh": "…", "en": "…" }`. `pages` holds 1–30 entries with `id`, optional `title`, `format`, `theme: light|dark`, `locale: zh|en`, and `blocks` (1–32). Work within 1 MiB per deck.

| Format | Stage in CSS px | PNG |
| --- | --- | --- |
| `3:4` | 1080 × 1440 | 2160 × 2880 |
| `16:9` | 1920 × 1080 | 3840 × 2160 |
| `1:1` | 1080 × 1080 | 2160 × 2160 |

Each block has `id`, `kind` and `box: [x, y, width, height]` in whole stage pixels. It must fit in the stage. Later blocks paint over earlier ones.

- `background`: `style: paper|mist|ink`.
- `text`: `text`; optional `style: headline|eyebrow|body|caption`, integer `size` 16–144 and `align: left|center|right`.
- `concept`: `data` (reference to `markdown` or `prompt`), `style: dark-code|plain`, optional `label`.
- `native`: `component` and matching `data` reference, optional `label`. Check `showcase_components` first.

| Native component | Data | Export |
| --- | --- | --- |
| `markdown-editor` | `{kind:"markdown",zh,en}` | DOM |
| `markdown` | same | DOM |
| `chat-box` | `{kind:"prompt",zh,en}` | DOM; a composer, not a conversation |
| `table` | `{kind:"table", columns:[{id,title,width?}], rows:[{id,cells:{columnId:value}}]}` | DOM; up to 12 columns and 40 rows; values are strings, localized text, numbers or booleans |
| `board` | `{kind:"board", elements:[{id,type,x,y,width,height,stroke,fill?}], viewport?}` | Preview only; do not use on a PNG page. Types: `rectangle`, `ellipse`, `diamond`; colors `#RRGGBB`; viewport `{scrollX,scrollY,zoom}`. |

Do not use full chat or records: they require real sessions or a database. Markdown may demonstrate headings, lists, quotes, inline styles, tables and inert code. No HTML, scripts, URLs, wikilinks or attachments. No arbitrary properties, CSS or resource paths. Language and appearance overrides affect the poster, not the host's native controls.

## Compact valid recipe

```json
{
  "version": 1,
  "id": "source-to-preview",
  "title": {"zh":"从写法到效果","en":"From syntax to preview"},
  "data": {"note":{"kind":"markdown","zh":"# 产品简报\n- 确认发布时间","en":"# Launch brief\n- Confirm release date"}},
  "pages": [{"id":"editor","format":"3:4","theme":"light","locale":"zh","blocks":[
    {"id":"paper","kind":"background","style":"mist","box":[0,0,1080,1440]},
    {"id":"title","kind":"text","style":"headline","box":[72,110,936,125],"text":{"zh":"从写法到效果","en":"From syntax to preview"}},
    {"id":"source","kind":"concept","style":"dark-code","data":"note","box":[72,320,332,800]},
    {"id":"editor","kind":"native","component":"markdown-editor","data":"note","box":[428,320,580,800]}
  ]}]
}
```

One feature per page. Use one short headline, clear margins and strong contrast. Give the native interface the wider frame; show just enough code to explain what changed. Reuse the same data reference for the source and native view. Keep demos short enough to fit without scrolling. Inspect a phone-sized preview for clipped lines, tiny text, and blank native content before recommending publication. Even when export reports success, this final visual review is separate.

## Full-window PNGs

Use `kind: "window"` when the actual app layout matters (calendar, workspace navigation, or a conversation with a real shell). For a single inline editor, table or prompt, prefer a `native` block. The demo stage reads only shipped fixtures, never the user's notes or calendar. No video. On an old desktop only `window` needs an upgrade.

Use a bare packaged fixture name (`workspace`), not a filesystem path, and name installed plugin IDs (for Store installs, the effective `market-…` ID). Keep steps short: at most 20. Allowed shapes are `{action:"space",id}`, `{action:"command",id}`, `{action:"click",target}`, `{action:"type",text,target?,append?}`, `{action:"press",key}`, `{action:"scroll",dy,target?}`; a target is visible text or `css:<selector>` (use stable selectors). For a full window omit `capture`; `{capture:{selector}}` takes a crop and fills the block in proportion. Choose an exact integer CSS aspect ratio within 640–3840 × 480–2400. Capture is 2× and inherits the page theme and locale. With only a preview, do not assume a stage has opened: click Take a shot, or call `showcase_render_png` to fill missing captures. Only cached shots are allowed by the view's Export PNG button.

**Personal calendar.** Use `engine: "scripted"`; `none` cannot read it. Put a real, readable `human/CALENDAR.db` inside the fixture, not in `vault/`. It is a classic DbFile JSON (`version`, `name`, `columns`, `rows`, no `source`; max 8 MB). Every column needs `id`, `name`, `type`; every row needs `id`, `cells`. Use `name` (`text`), `date` (`calendarDate`), optionally `done` (`checkbox`); a checkbox column makes every row look like a to-do. Example date: `"2026-11-20T14:00/2026-11-20T15:00"`. `engine.json` is required; `{ "runs": [] }` is enough for calendar alone. A link at `human/` or `CALENDAR.db`, an unreadable file, or invalid data returns `fixture-invalid`. GET/PUT use that stage's in-memory calendar only. Set the clock to a week with fixture events.

Independent sample blocks for English 16:9 pages (one per page, with other blocks in the remaining space). Navigation text may vary with locale; verify it on stage.

```json
[
  {"id":"calendar","kind":"window","box":[704,216,1152,768],"stage":{"fixture":"workspace","plugins":["forsion-calendar"],"engine":"scripted","clock":"2026-11-20T10:00"},"steps":[{"action":"space","id":"Calendar"}]},
  {"id":"notes","kind":"window","box":[704,216,1152,768],"stage":{"fixture":"workspace","plugins":[],"engine":"none"},"steps":[{"action":"space","id":"amadeus"},{"action":"press","key":"Mod+P"},{"action":"type","text":"Launch brief"},{"action":"press","key":"Enter"}]},
  {"id":"conversation","kind":"window","box":[704,216,1152,768],"stage":{"fixture":"workspace","plugins":[],"engine":"scripted"},"steps":[{"action":"space","id":"tangu"},{"action":"type","target":"css:textarea","text":"What should we finish this week?"},{"action":"press","key":"Enter"}]}
]
```

If the tool returns a stage error, point to its `blockId`. Ask before retrying `denied`; do not replace a failed screenshot with an imitation. Keep pages short enough for serial capture; an export has at most five minutes.
