# 演示工作室 · Showcase

桌面 Forsion 插件：用同一份演示数据排概念卡和原生组件，不使用真实笔记、会话或表格作素材。安装不创建示例稿。

## 演示稿 v1

稿件、导出和缓存都存在插件数据文件夹（`ctx.storage`，桌面上是 `~/.forsion/tangu/plugin-data/showcase/`），不进智库：稿件存 `decks/<id>.showcase.json`，导出存 `exports/`，窗口截图、试走截图和手机宽度预览存 `cache/`（插件页的「清除缓存」会清掉）。要留下的图在对话结果卡上点「存到智库」，复制进智库的工作文件夹（缺省 `Plugins/showcase/`）。0.1 写进智库 `Plugins/showcase/decks/` 的旧稿件，每个库第一次打开时复制一次，原件留在智库里，可以自己删掉。文件为 UTF-8 JSON，不含脚本、HTML、任意 CSS 或资源路径。参考 [`src/shared/deck.mjs`](src/shared/deck.mjs) 的完整校验，示例如下（不自动安装）：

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

`window` 块适合展示整扇原生窗口，例如日历、笔记库和对话。打开预览不会启动舞台；没缓存时，先点块上的「拍一张」，否则视图的「导出 PNG」会指明缺图的块并停止。`showcase_render_png` 会串行拍摄缺图的块，逐块关闭舞台，首拍由宿主询问许可。截图缓存按块、页面主题和语言写在工作文件夹的 `.window-cache/`。只出 PNG，不录屏。旧版 Forsion 仍可使用其他块，`window` 会提示升级。

[`fixtures/workspace/`](fixtures/workspace/) 随包提供现编的笔记、日历和对话回放；安装不会把它们写入用户库或工作文件夹。拍个人日历必须用 `engine: "scripted"`；`engine: "none"` 读不到个人日历。只拍日历时，fixture 的 `engine.json` 可写 `{ "runs": [] }`。`human/CALENDAR.db` 放在 fixture 内，与 `vault/` 并列，是普通 DbFile JSON（`version`、`name`、`columns`、`rows`，无 `source`），最大 8 MB；列有 `id` / `name` / `type`，行有 `id` / `cells`。`human/` 或文件是软链、不可读、格式有错时，舞台返回 `fixture-invalid`。舞台里改日历只改本次回放的内存。示例使用 `name`、`date` 列，试用不带 `done` 的纯日程样式；`date` 的值如 `2026-11-20T14:00/2026-11-20T15:00`。含勾选列时，每一行都会画成带勾选框的待办。块格式及日历、笔记、对话的短步骤见[导演技能](skills/showcase-design/SKILL.md#full-window-pngs)。

`showcase_components` 查能力，`showcase_list_decks` 列稿件，`showcase_read_deck` 按 `id` 取稿与版本，`showcase_save_deck` 用 `deck` 和 `expectedRevision` 保存（新建传 `null`），`showcase_render_png` 用 `id`、`pageId` 及可选 `theme`、`locale` 导出。桌面必须有本地活动库；引擎不会用对话工作目录猜库位置。

`node check.mjs` 运行回归。隔离 Tangu 台架见 [`tests/isolated-host.md`](tests/isolated-host.md)。
连录视频：`node tests/video-repeat-live.mjs --genesis <构建好的 Genesis worktree> --engine <dist/standalone/main.js> --out <新目录> [--takes 6] [--minimize | --hide] [--idle-minutes 6] [--interleave]`，须在 Electron 锁下跑。`--hide` 要求页面真报 `hidden`，否则判「不确定」退出 2：Playwright 启动的窗口最小化、`hide()`、被盖住都还报 `visible`，所以台架复现不了后台节流。

后台计时（11-28 锁屏后第二条录像超时）：页面进后台后 Chromium 会拖慢页面自己的定时器，桌面这半边的等待、期限和心跳都走 [`src/ui/clock.mjs`](src/ui/clock.mjs) 的 Worker 时钟。仪器：`<Electron> tests/hidden-timers-probe` 量隐藏窗口里三种计时（`HIDDEN_WAIT_MS` 设隐藏多久）；真桌面里在开发者工具设 `localStorage['showcase.trace'] = '1'` 并重载，worker 把每次等待的实际耗时写进插件数据 `cache/trace.json`；`TANGU_LOCAL_TOKEN=… node tests/dev-hidden-run.mjs --port … --session … --data …` 等几分钟（期间锁屏）后让导演连录并打出计时。

### 真舞台验收（macOS，持锁运行）

从 Showcase 仓库根目录运行。需要现成的 Genesis `desktop/out/`、对应 worktree 的 Electron/Playwright 依赖、已构建的 standalone Tangu，以及可用的 Swift 工具链（用系统 Vision 识别真实出图中的日程）。默认路径指向同级 Genesis 的 `genesis-plugin-stage` worktree 和 `Forsion-Genesis` 的 standalone 产物；若不同，可用 `--genesis`、`--engine` 指定。

```sh
node tests/stage-live.mjs --output "$(mktemp -d)/showcase-calendar.png"
```

脚本不构建、不改 Genesis；在临时 HOME、userData 和本地引擎里安装实际 Showcase 包。由真实 `showcase_render_png` 生成 3840 × 2160 PNG（左概念卡，右原生日历）。除了核尺寸，还从右栏 PNG 像素辨认至少一条具名演示日程；识别失败会报错并保留已输出的 PNG，便于看图。输出路径必须是新文件。该测试需在 Genesis 的 Electron 台架锁下由维护者运行。
