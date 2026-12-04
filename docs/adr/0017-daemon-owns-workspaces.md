---
status: accepted
---

# workspace 只归 daemon，桌面端不再有 workspace 概念

「哪些文件夹是 workspace、默认用哪一个、workspace 里的配置怎么写」全部由 amuxd
决定。桌面端（Tauri 进程和 webview）不再持有、选择、创建或登记 workspace，
也不再读写 workspace 里的元数据文件。

本 ADR 推翻 [ADR-0006](0006-daemon-state-is-team-scoped.md)「后续影响」里
「`~/.{brand}` 与 workspace 元数据仍归桌面端」中关于 workspace 元数据的那半句。

## 为什么

workspace 同时被两边拥有，出过的问题都出在两份真相对不上：

- 桌面端把「当前文件夹」存在 localStorage，换机器、换账号后这个路径依旧被恢复，
  每个新会话都被 daemon 以 `WORKSPACE_PATH_UNAVAILABLE` 拒绝，看起来像「agent
  离线」（#1579）。
- 首次登录时由桌面端挑 `~/<产品名>` 再推给 daemon 登记，和 agent 绑定、daemon
  云端鉴权互相竞速，侧边栏长时间是空的。
- 系统提示词、快捷方式由桌面端直接写 `<ws>/.teamclu/teamclu.json`，而真正读它们
  的是 daemon 起的 agent；env、团队密钥又各自从「窗口绑定的 workspace」里找
  `teamclu.json` / `teamclu-team`，没有打开文件夹时整块设置失效。

daemon 本来就拥有 workspace 的身份（云端 `amux.workspaces` + 解析器）、每个
workspace 的 provider / MCP / skills / roles / runtime、cron 作用域和团队软链。
剩下归桌面端的这一小块，正是两边对不上的来源。

## 决定

1. **列表与默认值只来自 daemon。** `GET /v1/workspaces` 是桌面端能展示、能打开
   的唯一列表；`POST /v1/workspaces/ensure-default` 由 daemon 保证 agent 在本机
   有一个默认 workspace（全新安装时由 daemon 创建并登记 `~/<产品名>`），桌面端
   不再自己挑路径。
2. **登记由 daemon 完成。** `POST /v1/workspaces` 时目录不存在由 daemon 创建；
   首次登记时的初始化（近乎空目录里种 `AGENTS.md` / `CLAUDE.md`、`.gitignore`
   加元数据目录、导入旧桌面调度器留下的 `cron-jobs.json`）都在 daemon 的
   `apply_add_workspace` 里做，只补缺、不覆盖。
3. **workspace 配置走 daemon 接口。** 系统提示词（连同受管的 `CLAUDE.md` 块）
   和快捷方式分别是 `/v1/workspaces/:id/instructions`、`/v1/workspaces/:id/shortcuts`；
   桌面端同名 Tauri 命令只做转发。
4. **窗口的 workspace 只是「这个窗口正在看哪个 daemon workspace」。** 它是一个
   不持久化的视图状态：启动时取 daemon 默认值，之后只会切到 daemon 认识的路径
   （会话座位上的 workspace，或设置页列表里的一项）。不写 localStorage，没有
   `~/<产品名>` 兜底，不 `mkdir`，不再有 Rust 侧的「窗口 ↔ workspace」注册表。
5. **文件仍由 Tauri 读，路径由 daemon 定。** 文件树、预览、Quick Look、文件监听
   留在 Tauri（ADR-0009 的权限收口不变），但根路径必须是 daemon 列出的 workspace，
   或 amuxd home 下的团队共享目录；不认识的根直接拒绝。

## 后果

- 桌面端删掉 `WindowRegistry` / `register_window_workspace`、按窗口解析 workspace
  的所有回退，以及 env / 团队密钥对 workspace `teamclu.json` / `teamclu-team`
  的读取。
- cron 的一次性旧文件导入（ADR-0010）从桌面端搬到 daemon：daemon 启动时扫全局
  文件和本机所有 workspace，新登记的 workspace 在登记时导入。
- 无头 daemon 与有桌面的 daemon 行为一致：没有桌面也能有默认 workspace、
  能读写这些配置。
- 仍未解决：daemon 侧的「归档 workspace」（`apply_remove_workspace` 仍是空操作）。
  它不影响本决定，但桌面端也不能再自行绕过 daemon 去「删除」一个 workspace。
