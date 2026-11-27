---
name: showcase-design
description: Author multi-page Showcase v1 demo decks, render 2× PNGs with native Forsion components and record short videos of a real Forsion window acting out a flow. Use for product screenshots, source-to-preview layouts, feature clips and explainers built only from demo data.
---

# Showcase Design

## Workflow

1. Establish one feature, the audience, the format, and the language. Use fictional demo data written for this graphic. Never inspect a real vault or conversation for material.
2. Call `showcase_components`; its `stageGuide` holds the rules for stage steps. Showcase works in the background: never open, switch or close the user's Spaces, views or windows for it, and never ask the user to keep anything in front. If any Showcase tool reports `workspace_unavailable`, stop: tell the user in one or two sentences that Showcase needs the Forsion desktop app open on this computer, and end your turn. If it reports `desktop_outdated`, tell the user to reload the Forsion window once (View > Reload) and end your turn. It is not something to debug: do not inspect processes, logs or plugin files, do not wait and retry, and do not write decks with other tools. Do not fall back to a hand-built native interface.
3. Decide per page: a still (`format` page → `showcase_render_png`) explains one state; a **shot** (`kind: "shot"` → `showcase_render_video`) shows the process. When the user asks for a demo of how a feature is used, a video, or anything "like the website", make a shot.
4. Call `showcase_list_decks` if revising an existing project. Read it with `showcase_read_deck({id})` to obtain its current `revision`. Save with `showcase_save_deck({deck, expectedRevision})`; use `null` only to create a new ID. If a revision has changed, read and merge or ask rather than overwrite.
5. For shots and window blocks, check the steps with `showcase_try_steps` first; it saves nothing and returns each step's result, the failing step and the final outline. Fix the steps there, not by saving test decks. Read the outline first; open the screenshot (a small preview) only when you need to judge the look, never after every try, because each image you view stays in the conversation and slows every later turn. After three failed tries on one recipe, tell the user what blocks it.
6. Call `showcase_render_png({id, pageId, theme?, locale?})` or `showcase_render_video({id, pageId, theme?, locale?})` once per requested page. Decks and exports live in Showcase's own data folder, outside the user's vault; do not supply paths. The user sees each result as a card in the chat, with a button to save it into the vault; do not call `display_file` (it cannot open Showcase's data folder). On success report the dimensions and that the image is in the chat. To look at it yourself, pass the returned absolute `file` to `view_image`; to judge whether text reads on a phone, view `phoneFile`, the same image 390 px wide. Use `overlap`, `text-outside-page` and `text-clipped` warnings with block IDs to revise unintended layout problems. If a native block is clipped, enlarge it or shorten the demo content before retrying; no PNG is written. On failure describe the failing block or prerequisite; do not claim an export. The result card is a preview for the user; do not claim to have seen the pixels unless you have.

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

## Shots (videos)

A shot records one real Forsion window in the demo stage while it acts out the steps, like the What's new clips on forsion.net: silent, looping, 10–20 seconds of action, starting on the action. Fields: `id`, `kind: "shot"`, `theme`, `locale`, `stage` (same as a window block), optional `title`, `window: [width, height]` in CSS px (default `[1440, 900]`, recorded at 2×, so 2880 × 1800), optional `setup` (steps before recording starts, such as opening the right note), `steps` (1–40, recorded) and `cursor` (default `true`: a pointer moves to each click). A shot step may add `hold` (ms its result stays in the video; default 900) and `cut: true` (leave that step out where the host can pause a recording). Where the host can pause (2026-11-26+), the stage's settle time after each step (about 1.5 seconds) is cut, so the clip is roughly the sum of the holds; older hosts record the settle too and linger `hold` after it. A click always shows at least 800 ms (the pointer glides over first) and other steps at least 300 ms. `{action:"wait", ms}` lingers without acting and takes neither `hold` nor `cut`. Total holds and waits stay under 60 seconds. Text appears at once, as the clips cut typing anyway.

Sample: a line in a note becomes a dated task (zh stage).

```json
{"id":"todo","kind":"shot","theme":"light","locale":"zh","stage":{"fixture":"workspace","plugins":["forsion-calendar"],"engine":"scripted","clock":"2026-11-20T10:00"},
 "setup":[{"action":"space","id":"amadeus"},{"action":"press","key":"Mod+P"},{"action":"type","text":"Launch brief"},{"action":"press","key":"Enter"}],
 "steps":[{"action":"click","target":"See Storyboard and Asset checklist."},{"action":"press","key":"End","cut":true,"hold":0},{"action":"press","key":"Enter"},
  {"action":"type","text":"Confirm the release notes before Friday.","append":true,"hold":400},
  {"action":"type","text":" /加入待办","append":true,"hold":900},{"action":"press","key":"Enter","hold":900},
  {"action":"press","key":"ArrowDown","hold":500},{"action":"press","key":"Enter","hold":1500}]}
```

Report the returned path, pixel size and duration. Watch for a step that did nothing (the outline from `showcase_try_steps` tells you); do not claim the flow worked unless the final outline or a frame shows it.

## Full-window PNGs

Use `kind: "window"` when the actual app layout matters (calendar, workspace navigation, or a conversation with a real shell). For a single inline editor, table or prompt, prefer a `native` block. The demo stage reads only shipped fixtures, never the user's notes or calendar. For a process, use a shot instead. On an old desktop only `window` needs an upgrade.

Use a bare packaged fixture name (`workspace`), not a filesystem path, and name installed plugin IDs (for Store installs, the effective `market-…` ID). Keep steps short: at most 20. Allowed shapes are `{action:"space",id}`, `{action:"command",id}`, `{action:"click",target}`, `{action:"type",text,target?,append?}`, `{action:"press",key}`, `{action:"scroll",dy,target?}`; a target is visible text, an outline reference like `e12`, or `css:<selector>` (use stable selectors). `type` replaces the focused field or note line unless `append: true`; a slash command needs whitespace before `/` (see `stageGuide`). For a full window omit `capture`; `{capture:{selector}}` takes a crop and fills the block in proportion. Choose an exact integer CSS aspect ratio within 640–3840 × 480–2400. Capture is 2× and inherits the page theme and locale. `showcase_render_png` captures missing window shots itself, in the background.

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
