# Showcase 隔离引擎验收

台架直接运行真实 Tangu standalone，不启动日常 Forsion，也不占用标准 `plugin_sandbox`。只有模型应答和桌面渲染 worker 是台架夹具，不使用真实账号、在线模型或日常笔记库。

## 运行

在 Showcase 项目根目录执行。需要 macOS 的 `/usr/bin/sandbox-exec`、Node.js 22+，以及已有的 `Forsion-Genesis/tangu-agent/dist/standalone/main.js` 构建和依赖；台架不会安装依赖或构建宿主。

```sh
node tests/isolated-host.mjs --preflight
node tests/isolated-host.mjs
```

- `--preflight` 用空插件目录验证操作系统隔离、真引擎启动、本地认证以及一次真实工具调用。不验收 Showcase。
- 不带参数验收实际 `showcase` 包。若清单还是模板或产物缺失，直接失败，不改用模板。Genesis 不在默认相对位置时，传 `--genesis /path/to/Forsion-Genesis`；也可以用 `--engine /path/to/dist/standalone/main.js` 指定现有引擎入口。
- 每轮创建临时 `HOME`、引擎数据目录、库和插件目录，只从仓库复制实际 Showcase 发行所需文件。`sandbox-exec` 拒绝宿主访问日常用户数据、拒绝向临时目录外写入，网络仅放行本轮指定的本地端口。启动前用临时探针实测隔离规则；守卫不通过时没有降级执行。正常退出或收到中断都会停止引擎、移除本轮目录。

## 验收范围

正式用例检查引擎发现 `showcase-engine`、注册五个工具、播种 `showcase-director`、发现并由 Agent 运行 `showcase-design`，以及带认证的 `/poll` 与 `/finish`。用例检查错误安装目录、远程请求和无权调用不被受理，并用真实引擎执行读写、修订冲突与导出任务。

导出用例由台架 worker 轮询、写入一张合成 PNG，再向真实引擎提交完成回执。此用例只验证队列、单次领取、租约和产物回执，**不验证**桌面实际轮询、原生组件栅格化或对话结果卡。独立 dev Electron 的隔离启动未能建立可用渲染窗口，未改用日常 Forsion 继续测试。
