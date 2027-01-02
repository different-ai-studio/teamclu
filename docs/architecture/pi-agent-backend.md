# pi Agent 后端：与 opencode 对等的集成设计

> 状态：已实装（2026-07-22 设计；2026-08 多会话 host 落地，见 #991）。
> **2026-09-04 起 pi 是唯一的本地运行时**（ADR-0014），没有 `localAgent` /
> `agents.local_agent` 选择；Node 与 pi 由 amuxd 托管安装（ADR-0015，#1250）：
> `<amuxd cache>/node/<ver>/` + `<amuxd cache>/pi/`（`npm ci` 树，package root
> 是常量 `node_modules/@earendil-works/pi-coding-agent`）。下文提到的
> `~/.pi/bin/pi`、PATH 查找、Bun 单二进制回退都已不适用；host 与 legacy rpc 两种
> 模式仍如 §1 所述，只是都跑在托管 Node 上。

## 1. 进程 / 会话模型

pi 子进程有两种模式（`pi_rpc/process.rs`）：

- **Host（默认）**：`node <cache>/pi/host/host.mjs` —— TeamClu 自带的
  **多会话 host**，随 amuxd 分发（`include_str!` 物化），进程内跑 N 个并发
  `AgentSession`（pi npm 包的 SDK 入口）。协议仍是 stdio JSONL，但每条命令
  和每条事件都带 `sessionId`，同 worktree 的多个会话并发 prompt / 流式 /
  cancel 互不影响。extension、MCP 桥、model registry 进程内共享——会话数
  增长不重复付 MCP 冷启动和基础内存。
- **LegacyRpc（回退）**：`node <pi>/dist/cli.js --mode rpc`，单活动会话协议
  （命令/事件不带 session 标识，`switch_session` 会销毁在跑的 turn，因此有
  mid-turn 守卫，第二个会话发消息会被拒绝重试）。只在 `daemon.toml` 里
  `[agents.pi] session_host = "rpc"`（一键回退开关）时走这条路，不会被自动选中。

进程池键 = **(isolation domain, process-env revision, canonical worktree)**
（对齐 opencode 的 host pool 维度；此前只按 worktree 分、env 池全局
first-wins，workspace A 的 env 会粘进 B 的进程）。会话文件仍只按 worktree
散列到 `<state>/pi-sessions/<hash>/`——resume 不受 env 变更影响。

| | opencode | pi（Host 模式） |
|---|---|---|
| 进程模型 | 全局 `opencode serve`（HTTP + SSE），域键池 | 每 (domain, env, worktree) 一个 `host.mjs` 进程（stdio JSONL） |
| 会话 | serve 内多会话，`?directory=` 定界 | host 内多 `AgentSession`，命令/事件带 `sessionId`；`--session-dir` 持久化（append-only JSONL） |
| 流式事件 | SSE：`message.part.delta` 等 | stdout 事件：`message_update`（text/thinking delta）、`tool_execution_start/update/end`、`agent_end`，全部带 `sessionId` |
| 权限审批 | 内建 `permission.asked` / reply 端点 | **无内建**——TeamClu pi extension 拦截工具执行，经 `extension_ui_request(confirm)` ↔ `extension_ui_response` 与宿主交互；host 模式下 uiContext 按会话闭包，请求天然归属正确会话 |
| question 工具 | 内建 | extension 注册 `question` 工具，经带 `teamclu.question=` 标记的 `select` dialog 走同一 UI 通道，amuxd 译成 `question_asked` |
| MCP | 内建（workspace `opencode.json` 的 `mcp` 表，已删除） | **无内建**——extension 用官方 `@modelcontextprotocol/sdk` 做客户端，桥接同一张 `mcp` 表（local stdio + remote streamable HTTP/SSE），host 进程内共享一份 |
| 模型 | `/config/providers` 目录 | `get_available_models`（host 级）/ `set_model`（会话级）；自定义 provider 用 `registerProvider` |
| 取消 | per-session abort 端点 | `abort {sessionId}`，只中断该会话 |
| slash 命令 | 静态表（`builtin_commands.rs`） | 运行时 `get_commands` 真实列表，attach 时以 `AvailableCommands` 事件上报 |
| 断线补发 | SSE reconnect reconcile + replay | 子进程崩溃后按 route 记录的 leaf id `get_entries since` 回补未见尾部（`events::backfill_and_close`） |
| 安装分发 | 官方渠道 + `opencode.lock.json` | npm 包（`pi.lock.json` 最低版本锁 = host 依赖的 SDK 版本）；Bun 单二进制自动降级 LegacyRpc |

## 2. 架构：后端 trait 化（现状）

`RuntimeManager` 通过 [`AgentBackend`](../../apps/daemon/src/runtime/backend.rs)
trait 与 [`PiRpcBackend`](../../apps/daemon/src/runtime/pi_rpc/mod.rs) 通信。
`create_backend()` 始终返回 pi 实现；`agents.local_agent` 与 opencode HTTP
host pool 已移除（ADR-0014）。事件出口统一为 `amux.AcpEvent`——gateway、MQTT、
前端、iOS 全部零改动。

~~`OpencodeHttpBackend` / `AcpHostPool`~~ 已删除；下文 §3 起的 opencode 对等
描述仅作 pi 模块设计的对照参考。

## 3. `runtime/pi_rpc/` 模块设计（对等 opencode_http 四组件）

| 组件 | 职责 |
|---|---|
| `process.rs` | 进程池（键 = domain + env revision + worktree），Host/LegacyRpc 模式解析（npm 包根目录探测 + `[agents.pi] session_host` 配置），host.mjs / extension 物化，env 注入，kill_on_drop，崩溃后惰性重启。每 host 软上限 8 个常开会话，超出按 LRU close_session（route 保留，下次 prompt 重开） |
| `client.rs` | JSONL 命令写入 stdin（带 `id` 关联 response）：`open_session`/`new_session`/`close_session`、`prompt`（含 `streamingBehavior`）、`abort`、`set_model`、`get_available_models`、`get_state`、`get_entries since`、`get_commands`（Host 模式下命令带 `sessionId`） |
| `events.rs` | stdout 逐行解析（仅按 `\n` 切分），按事件 `sessionId` 路由（Legacy 回退到 active session）；未知 sessionId 丢弃不影响他会话；EOF 时结算该进程全部在跑 turn 并尝试 `get_entries since` 回补；`extension_ui_request` 的 confirm→权限、带标记的 select→question |
| `translate.rs` | `message_update.assistantMessageEvent`: `text_delta`→Output、`thinking_delta`→Thinking；`tool_execution_start`→ToolUse、`_end`→ToolResult（isError 映射）；`agent_end`→回合完成 StatusChange；`extension_error`→AcpError；`replay_entries`（崩溃回补去重重放）；question 标记解析 |

host 侧（`assets/pi-host/host.mjs`）只实现 daemon 真正用到的命令面，协议在
文件头注释里；契约测试在 `tests/pi_host.rs`（stub SDK：
`tests/fixtures/pi-host-stub/`，无网络无真 pi，验证并发、事件归属、
per-session abort、UI 归属）。

### 权限审批（关键差异点）

pi 无内建权限。方案：随 daemon 分发一个 **TeamClu pi extension**（TS 单文件，
安装到 `--extensions` 路径）：

1. extension 钩住全部工具执行（bash/edit/write 等）；
2. 按 TeamClu workspace 权限规则（daemon 通过 env/配置文件传入）决定放行或询问；
3. 需询问时调 `confirm` dialog → pi 发 `extension_ui_request{method:"confirm"}`
   到 stdout → `pi_rpc/events.rs` 翻译为 `AcpPermissionRequest`（request_id =
   ui request id）→ 走既有 UI 审批 → `ResolvePermission` → 写回
   `extension_ui_response{confirmed}`；
4. gateway 会话（is_gateway）由 daemon 直接自动应答 confirmed=true。

“始终允许”语义在 extension 内记忆（per session/workspace 规则文件）。

### MCP / remote-tools

pi 官方明确不做 MCP（README：「**No MCP.** … or build an extension that adds
MCP support」），所以 **TeamClu extension 本身就是 MCP 客户端**，基于官方
`@modelcontextprotocol/sdk`：

- **服务器清单同源**：daemon 把 device（`~/.amuxd/mcp.json`）+ 团队 + workspace
  三层合并（`team_mcp::load_merged_mcp`，与设置页同一份），`pi_server_spec`
  （`pi_rpc/mod.rs`）归一成两种形状塞进 `TEAMCLU_MCP_SERVERS`：
  `{type:"local", command, environment}` / `{type:"remote", url, headers}`。
  同一张表同时写进 `~/.amuxd/teams/<id>/state/workspaces/<key>/mcp.effective.json`，
  `TEAMCLU_MCP_CONFIG_PATH` 指向它；任何一层变化 daemon 都会重写，extension 监听它热更新。
  （以前监听的是 workspace `opencode.json`——只是三层中的一层，任何写入都会把
  device/团队 server（包括 teamclu-introspect）当成已删除关掉。）
  `amuxd-remote-tools` 走自己的 `TEAMCLU_REMOTE_TOOLS_CMD`（要带 socket 参数）。
- **两种 transport 都支持**：local 走 `StdioClientTransport`，remote 先试
  streamable HTTP，被拒再退 SSE——与 opencode 原生加载的集合对齐。
  （SDK 之前是手写的 stdio JSON-RPC，remote 服务器整个丢弃。）
- **SDK 带来的能力**：`tools/list` 翻页、`notifications/tools/list_changed`
  运行时增量注册、`AbortSignal` 透传取消、image 结果按 `ImageContent` 原样
  回传（pi 的 `normalizeToolResultImages` 明确把 MCP bridge 列为来源）。
- **进程内共享**：bridge 注册表挂在 `globalThis`，按 (label, spec 签名) 复用；
  `tools/list` 结果落盘缓存（`TEAMCLU_MCP_TOOL_CACHE_DIR`），冷启动不必等最慢
  的那个 npx server。config 文件有 watcher，改 `mcp` 表无需重启 pi。
- **工具名**：默认原样注册（`browser_click` 还是 `browser_click`），只有真撞名
  才给后来者加 `<server>_` 前缀，先到先得，与注册顺序无关。
- **远程 OAuth**（`mcp-oauth.mjs`）：令牌和签发它的 `client_id` 成对存在
  `~/.amuxd/mcp-oauth/`，多个 host 通过文件锁串行刷新。后台连接只静默刷新，
  刷新不了就注册 `<server>_sign_in` 工具；只有用户在对话里用到该 server 的工具时
  才打开浏览器授权，同一 server 跨进程只跑一个授权流程，定时任务里不发起授权（#2818）。

**安装**：SDK 不是可选项——没有它就没有 remote-tools、没有任何团队工具。
`pi_install::mcp_sdk` 把 `@modelcontextprotocol/sdk` 装进 extension 物化目录
（`<cache>/pi/extensions/node_modules`，pi 会从 extension 同级目录解析裸导入），
版本与 pi 一起锁在 `apps/daemon/pi.lock.json` 的 `mcpSdkVersion`，并计入
`doctor().satisfied`。官方 registry 不通时退到 OSS 镜像
（`https://teamclaw.ucar.cc/mcp-sdk`，`.github/workflows/mirror-pi-oss.yml`
的 `mirror-mcp-sdk` job 发布依赖内联的 tarball，`npm --offline` 装），与 pi
自己的镜像回退同一套机制。extension 里的 import 是**动态且带 try/catch** 的：
SDK 缺失只损失 MCP 工具，权限门与 question 工具照常工作。

### 模型 / LiteLLM

pi 配置文件（`~/.pi/agent/` 或 `--config`）里 `registerProvider` 指向
LiteLLM 网关（`openai-completions` API）。已知坑（调研已证实）：
需设 `compat.supportsDeveloperRole=false` 与 tool schema 清洗
（`onOpenAICompletionsCompat`），否则严格网关会拒绝请求。
`get_available_models` → `AcpStartupMetadata.available_models`。

### Provider 认证（`pi /login`）

pi 的凭证在 `~/.pi/agent/auth.json`、自定义 provider 在同目录的
`models.json`，两者都只能经 pi SDK 的 `ModelRuntime` 访问。设置页的
provider 面板因此不是自己实现一套登录，而是**把 pi 的
`AuthInteraction` 接口投影到线上**：

```
设置页 ──HTTP──> amuxd ──JSONL──> host.mjs ──> ModelRuntime.login()
  /v1/pi/*        pi_auth.rs      auth_* 命令      （pi 自己的实现）
```

- **host.mjs** 新增 `auth_list` / `auth_login_start` / `auth_login_cancel` /
  `auth_logout` / `auth_refresh` / `auth_models_{get,put,delete}`，并把
  pi 的 `prompt(AuthPrompt)` 与 `notify(AuthEvent)` 发成
  `auth_prompt` / `auth_event` 事件，答案经 `auth_prompt_response` 回灌。
- **登录是「先 ack 再事件」**：浏览器往返远超 `PiClient` 的 30s 请求超时，
  一问一答的形状会把 pi 还在跑的流程丢掉。`auth_login_start` 立刻 ack，
  流程用 `loginId` 关联，结束时发 `auth_login_end`。
- **`runtime/pi_rpc/auth.rs`** 是进程级 login 注册表，存着该流程所在子进程的
  `PiClient`：应答提示词直接写那个子进程的 stdin，不必去抢 backend 锁
  （抢了会和「只有回答提示词才能释放的登录」互相死锁）。
- **`auth_*` 事件不带 `sessionId`**，必须在 `events.rs` 的 session 归属逻辑
  *之前*截获，否则会被算到「当前活跃会话」头上，把登录提示投进聊天里。
- **provider 列表、认证方式、提示词文案全部来自 pi**：这边没有任何 provider
  分支，pi 以后加的 provider 与流程自动可用。ambient-only 的 api-key
  provider（AWS profile、Vertex ADC）没有 `login`，host 直接拒绝而不是给一个
  永远不结束的流程。
- **`models.json` 是整篇读改写**：只替换目标 provider，其余 provider 和
  UI 没有字段的键（`modelOverrides`、`compat`…）原样保留；写完调
  `ModelRuntime.refresh()`，同一个子进程内即时生效，不重启、不打断会话。
- **HTTP 状态区分**：子进程答复并拒绝（未知 provider、不支持的 authType）
  是 422，取不到 host（不是 pi、二进制缺失、子进程死了）是 503。

## 4. `localAgent` 参数落点与数据流（已废弃）

> 以下 §4–§5 是 2026-07 的落地计划，留作历史。ADR-0014 之后没有 `localAgent` /
> `agents.local_agent` 选择，opencode 后端已删除。

1. **build config**（`build.config.*.json`）：顶层新增
   `"localAgent": "opencode" | "pi"`（缺省 `opencode`）。vite 注入
   `import.meta.env.VITE_LOCAL_AGENT` → `packages/app/src/lib/config/build-config.ts`
   暴露 `getLocalAgent()`。
2. **app → daemon**：桌面端 setup/onboarding 与 daemon 注册时，把
   `localAgent` 写入 daemon 配置（既有 daemon settings API），落到
   `~/.amuxd/config` 的 `agents.local_agent`。
3. **daemon**：启动时按 `agents.local_agent` 构造对应 backend；`doctor` /
   onboarding 检查相应二进制（opencode：现有逻辑；pi：`pi --version` 对照
   `pi.lock.json`，缺失/过旧给安装/升级动作，走 npm 或直下二进制）。
4. **UI**：设置页“运行时”只读行显示 opencode 或 pi；模型目录、权限卡片等
   全部走 `AcpEvent`，无感知。

## 5. 实施步骤

1. `AgentBackend` trait 抽取 + `opencode_http` 适配（无行为变化，回归即证）。
2. build config 参数 + app 透传 + daemon 配置位（本 PR 已含参数与透传骨架）。
3. `pi_rpc` 四组件 + JSONL 协议层 + 单测（用文档 JSON 样例喂 translate）。
4. TeamClu pi extension（权限门 + remote-tools MCP 桥）。
5. `pi_install`（对等 `opencode_install`：版本锁、doctor、安装/升级）。
6. tauri-mcp 桌面实测（对等本次 opencode 验收项）+ 文档。

## 6. 风险

- **pi 破坏性变更频繁**（两月 31 版、npm scope 迁移、v0.80 API 重构）：
  必须版本锁 + CI 里用锁定版本跑 translate 契约测试。
- **权限/MCP 全靠自带 extension**：extension API 本身也可能变；把 extension
  随 daemon 版本捆绑发布，不追 pi 上游 extension 生态。
- **单维护者上游**：issue 响应风格强硬，问题多半要自己修——必要时轻量 fork
  （只做 compat 修补，不像 opencode fork 那样背协议实现）。
