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
3. **不跟着 workspace 走的设置不再挂在 workspace 上。**
   - 系统提示词是 daemon 全局的：本机 agent 在任何 workspace 里都用同一份，存在
     `<amuxd home>/system-prompt.md`，接口是 `GET/PUT /v1/system-prompt`
     （`{ prompt }`，读要 `workspace:read`，写要 `workspace:write`）。runtime 启动时
     读它（去首尾空白、追加技能创建策略），受管的 `CLAUDE.md` 块照旧由这一份同步。
     放在 home 根而不是某个团队的 state 目录，因为它是用户对自己这台机器上
     agent 的要求，和界面语言一样，切团队不该悄悄换掉。旧的 workspace
     `systemPrompt` 只在升级时被采纳一次：全局文件不存在时，daemon 启动时按
     「agent 默认 workspace 优先，再其余本机 workspace」取第一个非空值写入；
     runtime 启动时若文件仍不存在，也会从它所在的 workspace 采纳一次。文件一旦
     存在（包括保存成空串）就不再被覆盖，workspace 里的旧键原样保留。
   - 快捷方式是个人/团队数据，真相在云端（shortcuts RPC），客户端缓存自己的；
     它与 workspace 无关，daemon 不提供 workspace 级的快捷方式接口。
   - provider 只有设备级视图（`GET /v1/providers`，读前同样先刷新团队托管的
     `provider.team`）。
   桌面端的 `load_system_prompt` / `save_system_prompt` 只做转发，不带 workspace
   参数。第一版曾有的 `/v1/workspaces/:id/instructions`、`/shortcuts` 已删除。
4. **窗口没有自己的 workspace。** `useWorkspaceStore.workspacePath` 只表示「当前打开
   的会话里，本机 agent 的座位所在的文件夹」；没有打开会话、会话里没有本机 agent、
   或座位没有文件夹时就是空的——不取 daemon 默认值，不沿用上一个会话的，没有
   `~/<产品名>` 兜底。不写 localStorage，不 `mkdir`，不再有 Rust 侧的「窗口 ↔
   workspace」注册表。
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
  能读写系统提示词。
- 以前「每个 workspace 一份系统提示词」的用户，升级后只保留被采纳的那一份；
  其余 workspace 里不同的提示词不再生效（旧键还在文件里，可手动找回）。
- 仍未解决：daemon 侧的「归档 workspace」（`apply_remove_workspace` 仍是空操作）。
  它不影响本决定，但桌面端也不能再自行绕过 daemon 去「删除」一个 workspace。
