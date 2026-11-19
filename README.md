# 演示工作室 · Showcase

桌面 Forsion 插件：用同一份演示数据排概念卡和原生组件，不使用真实笔记、会话或表格作素材。安装不创建示例稿。

## 演示稿 v1

工作文件夹由 Forsion 配置。稿件存 `decks/<id>.showcase.json`，导出存 `exports/`。文件为 UTF-8 JSON，不含脚本、HTML、任意 CSS 或资源路径。参考 [`src/shared/deck.mjs`](src/shared/deck.mjs) 的完整校验，示例如下（不自动安装）：

```json
{
  "version": 1,
  "id": "markdown-intro",
  "title": { "zh": "Markdown 演示", "en": "Markdown demo" },
  "data": { "note": { "kind": "markdown", "zh": "# 项目简报\n- 明确目标", "en": "# Project brief\n- Define the goal" } },
  "pages": [{
    "id": "editor", "format": "3:4", "theme": "light", "locale": "zh",
    "blocks": [
      { "id": "bg", "kind": "background", "box": [0, 0, 1080, 1440], "style": "paper" },
      { "id": "headline", "kind": "text", "box": [72, 110, 936, 120], "style": "headline", "text": { "zh": "从源码到排版", "en": "From source to layout" } },
      { "id": "source", "kind": "concept", "box": [72, 320, 320, 820], "style": "dark-code", "data": "note" },
      { "id": "native", "kind": "native", "box": [424, 320, 584, 820], "component": "markdown-editor", "data": "note" }
    ]
  }]
}
```

- 画幅 `3:4`、`16:9`、`1:1` 分别为 1080 × 1440、1920 × 1080、1080 × 1080；`box` 是画幅内的整数 `[x, y, width, height]`。数组先绘先铺、后绘在上。
- ID 为 1–64 个小写 ASCII 字母、数字或连字符，首字符为字母或数字；一稿最多 30 页，每页最多 32 块，每稿最多 1 MiB。
- `background.style` 为 `paper | mist | ink`；`text.style` 为 `headline | eyebrow | body | caption`，另可指定 `size`（16–144）、`align`（`left | center | right`）；`concept.style` 为 `dark-code | plain`。概念卡和原生块可选 `label`。
- `markdown-editor` 和 `markdown` 共用 `{kind: "markdown", zh, en}`；不要写双链、附件、链接或 HTML。`chat-box` 使用 `{kind: "prompt", zh, en}`，只展示草稿。`table` 用 `{kind: "table", columns:[{id,title,width?}], rows:[{id,cells:{列ID:值}}]}`；文本可用 `{zh,en}`。
- `board` 用 `{kind: "board", elements:[{id,type,x,y,width,height,stroke,fill?}], viewport?}`。`type` 为 `rectangle | ellipse | diamond`，颜色为 `#RRGGBB`；视口为 `{scrollX,scrollY,zoom}`。白板只预览；完整对话与记录卡不支持内联演示。

## 引擎接口

`showcase_components` 查能力，`showcase_list_decks` 列稿件，`showcase_read_deck` 按 `id` 取稿与版本，`showcase_save_deck` 用 `deck` 和 `expectedRevision` 保存（新建传 `null`），`showcase_render_png` 用 `id`、`pageId` 及可选 `theme`、`locale` 导出。桌面必须有本地活动库；引擎不会用对话工作目录猜库位置。

`node check.mjs` 运行回归。隔离 Tangu 台架见 [`tests/isolated-host.md`](tests/isolated-host.md)。
