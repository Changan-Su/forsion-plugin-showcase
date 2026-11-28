# 更新记录 · Changelog

## 0.2.0

- 稿件、导出和截图缓存搬出智库，存进插件数据文件夹；要留的图在结果卡上点「存到智库」。0.1 写在智库里的旧稿件每个库复制一次，原件不删。需要 Forsion 2.14.3-beta.3 或更新。
- 出图结果多给一张 390 像素宽的手机预览（`phoneFile`），导演能核对手机上看不看得清。
- 导演把稿件当成一段 JSON 文字传过来时照样能存。
- 导演的工具名单去掉 `display_file`：它打不开插件数据文件夹，结果卡本身就会展示成图。
- 录像、试走过了期限就当场收手，舞台最多再等 10 秒关掉：宿主那头的停止录像卡住时，不再拖着后面的任务。忙着干活时的心跳改成每次回应后再排下一次，窗口被挡住几分钟也不会被引擎当成离开。超时提示写明是哪种任务（出图、录像或试走），不再一律写「PNG export」。
- Decks, exports and screenshot caches move from the vault to the plugin data folder; keep an image with "Save to vault" on its card. Old decks in the vault are copied once per library and the originals stay. Needs Forsion 2.14.3-beta.3 or newer.
- Image results add `phoneFile`, a copy 390 px wide, so the director can check legibility on phones.
- A deck sent as a JSON string is saved like an object.
- The director's allowlist drops `display_file`, which cannot open the plugin data folder; result cards show the output.
- A recording or try run stops at its deadline and closes the stage within 10 s more, so a stop that hangs in the host no longer holds up the jobs after it. The busy heartbeat is armed after each reply, so a window covered for minutes is no longer dropped by the engine. A timeout names the job (PNG export, video recording or try run) instead of always saying "PNG export".

## 0.1.0

- 定义 v1 多页演示稿与本机引擎工具协议。
