# Partner Capability Packs（合作方能力包协议）设计文档

- **Date**: 2027-01-01
- **Status**: Approved Decisions（§7 三项边界已拍板，待文档 PR 合并后进入 Phase A1 实施）
- **Related Docs**:
  - [Belayo → Hangzhou Prod 迁移与 Partner Login Handoff 设计](./2026-12-24-belayo-to-prod-migration-and-partner-handoff-design.md)
  - [内置 Skills 市场设计](../architecture/skills-marketplace.md)
  - [团队 Skills 注册表设计](../architecture/team-skills-registry.md)
  - Betly 侧跟踪 Issue：[betlysaas/betly#18018](https://github.com/betlysaas/betly/issues/18018)

---

## 1. 背景与战略定位

TeamClu 的核心 ToB 战略之一是 **给传统垂直 SaaS 系统赋能 AI 能力**（以 Betly 为首个合作方，后续可扩展至健身、餐饮、零售、ERP、CRM 等任意 SaaS）。

在 Belayo 迁移至杭州 Prod 的过程中，暴露出一个结构性问题：

- 过去 Belayo 与 Betly（`saas-mono`）共用同一套 Supabase GoTrue 与 `JWT_SECRET`，TeamClu 的 `dynamic-query`、`feedback-summary`、`create-ticket` 等 Skill 直接复用本机 `amuxd` 的 `cloud-token` 去调 Betly 接口（`https://api.mx5.cn/api/reports/duckdb/query` 等）。
- 迁入杭州 Prod 后，TeamClu 与 Betly **彻底解耦**（独立 GoTrue、独立密钥，**禁止**任何一方信任对方的登录 JWT 密钥）。原有复用 `cloud-token` 的链路将全部失效。

与此同时，传统 SaaS 客户对 AI 赋能的体验要求非常明确——不能要求终端门店员工自己找包、装 CLI、再登录一次。因此需要一套 **平台无关、协议驱动的 Partner Capability Pack 机制**：TeamClu 平台不写死任何 Betly 业务逻辑，只提供通用的合作方能力包协议，Betly 作为 Partner #1 接入。

---

## 2. 目标与非目标

### 2.1 核心目标（已确认）

1. **可见性隔离**：合作方能力包（如 Betly）**不出现在 TeamClu 公共能力包清单**（不进 `builtins.ts`，不进公共市场）；仅对绑定了该合作方（`amux.sso_org_bindings.provider = :provider`）的组织可见。
2. **开通即挂载**：合作方 SaaS 后台开通 TeamClu 组织时（及 Belayo 迁移带入的老组织），**自动为该组织开通并挂载合作方能力包**，所有合作方组织默认全部开通，无需客户管理员手动挑选。
3. **全员自动安装**：组织内**每一个成员进入团队后自动拥有该能力包**（自动拉取 Skills + 本地 `amuxd` 静默安装锁版本 CLI），无需成员手工点击安装。
4. **跳转即登录**：从合作方 SaaS 后台跳转登录 TeamClu 时（Partner Login Handoff），**自动完成合作方能力包 CLI 的登录授权**，全程无二次登录弹窗，且 TeamClu 不接触合作方密钥或长期业务 Token。
5. **合作方自主更新**：合作方 SaaS 具备**独立发布与更新能力包**（Skills + CLI 版本 + 紧急回滚）的能力，更新后下游组织自动平滑跟进。
6. **知识库与交互呈现扩展（Phase B）**：协议层面预留 **声明式 Dynamic UI 模板（`uiTemplates`，Phase B1 / `#2933`）**、**只读挂载知识（`knowledgeMounts`）** 与 **一次性模板初始化（`knowledgeSeeds`）**，使合作方能力包演进为完整的「连接器（CLI / MCP） + 行为（Skills） + 交互呈现（Dynamic UI Templates） + 知识（Knowledge）」赋能套件。

### 2.2 明确非目标

- **不做跨系统 JWT 密钥互信**：`saas-mono` 不信任 Prod GoTrue `JWT_SECRET`，TeamClu 也不替合作方签发或存储业务 OAuth Refresh Token。
- **不把任意团队自定义能力包开放为全员静默安装**：`org_required` 自动安装仅对经过平台审核注册的 Partner 能力包生效，防止供应链与任意命令执行风险。
- **Phase A 不做知识库双向同步覆盖**：不直接往客户可编辑的 `amuxc_files` 里持续覆写合作方文档（避免制造 `knowledge/.conflicts/*` 冲突）。
- **不支持合作方下发任意 React/JS 代码组件或原始 `<iframe>`**：Dynamic UI 扩展严格限定在 TeamClu 白名单声明式 `json-render` 模板（`uiTemplates`）内；真正重交互定制页面通过 TeamClu Apps 的 `AppEntryCard` + `amux.app_views` 承载。

---

## 3. 总体架构与核心链路

```mermaid
sequenceDiagram
    autonumber
    participant Staff as 员工（浏览器 / Betly Portal）
    participant Partner as 合作方后端（Betly API）
    participant FC as TeamClu Cloud API（杭州 Prod）
    participant Desktop as TeamClu Desktop + 本地 amuxd
    participant CLI as 合作方 CLI（@betly/cli）

    Note over Partner,FC: 事前：合作方 CI/CD 发布能力包（独立 Publish Secret）
    Partner->>FC: PUT /v1/partners/betly/skills/:slug/versions
    Partner->>FC: PUT /v1/partners/betly/packs/betly-core

    Note over Staff,CLI: 事中：员工在合作方后台点击「打开 TeamClu」
    Staff->>Partner: 请求打开 TeamClu
    Partner->>Partner: 签发一次性短票据 grant（3min TTL，仅限 CLI 换证）
    Partner->>FC: POST /v1/auth/sso/betly/handoff<br/>含 connectorBootstrap: [{ connectorKey, grant }]
    FC-->>Partner: deeplink（teamclu://login?code=...）
    Partner-->>Staff: 唤起 TeamClu Desktop

    Staff->>Desktop: 打开 deeplink
    Desktop->>FC: POST /v1/auth/sso/handoff/redeem { code }
    FC->>FC: ensure_handoff_identity（新建或复用 org + 绑定 provider=betly）<br/>消费并立刻抹除 connectorBootstrap
    FC-->>Desktop: { session, connectorBootstrap }

    Desktop->>FC: GET /v1/teams/:teamId/capability-packs（服务端投影出 betly-core）
    FC-->>Desktop: 含 installPolicy=org_required、skills、connectors
    Desktop->>Desktop: 自动安装订阅 Skills + 调 amuxd 安装 @betly/cli@lockedVersion
    Desktop->>CLI: amuxd 执行 betly login --from-grant-stdin（stdin 传入 grant）
    CLI->>Partner: 用 grant 换取 aud=betly-api 的 OAuth Token
    Partner-->>CLI: access_token + refresh_token
    CLI->>CLI: 存入 ~/.betly/ 本地凭据文件
    Note over Staff,CLI: 员工首条消息即可直接查询业务数据，零二次登录
```

---

## 4. 详细设计

### 4.1 合作方注册与可见性隔离（目标 1）

当前 `amux.sso_org_bindings.provider` 为写死的 `CHECK` 约束，且公共能力包硬编码在 `packages/app/src/lib/capability-packs/builtins.ts`。改造为 **数据驱动的 Partner 注册与隔离模型**：

1. **合作方配置与凭证隔离**
   - 新增平台级合作方目录（或环境变量 + DB 元数据表 `amux.partners`）：
     - `provider`（PK，如 `'betly'`，正则 `^[a-z0-9][a-z0-9-]{1,31}$`）
     - `display_name`
     - `status`（`'active' | 'disabled'`）
     - `allowed_npm_scopes`（白名单，如 `["@betly/cli"]`，防止合作方密钥被盗后下发任意恶意 npm 包）
   - **双密钥分离**：
     - `SSO_HANDOFF_PARTNER_SECRETS`（已有）：仅能签发登录 Handoff。
     - `PARTNER_CATALOG_PUBLISH_SECRETS`（新增，JSON 映射 `{"betly": ["v2", "v1"]}`，支持双密钥轮换）：仅能发布/更新/回滚自己 `provider` 命名空间下的 Skill 与能力包。
   - 取消 `amux.sso_org_bindings.provider` 的硬编码 `CHECK`，改为引用 `amux.partners(provider)`（保留现有 `'wecom' | 'dingtalk' | 'feishu' | 'betly'` 种子行）。

2. **不进入公共清单**
   - Betly **不加入** `packages/app/src/lib/capability-packs/builtins.ts`。
   - Betly 发布的 Skill 写入 `amux.marketplace_skills`（或复用同一套存储结构），新增字段：
     - `visibility text not null default 'public' check (visibility in ('public', 'partner'))`
     - `partner_provider text references amux.partners(provider)`（`visibility = 'partner'` 时必填，`public` 时为 `null`）
   - 现有 `GET /v1/marketplace/skills` 强制过滤 `visibility = 'public'`，保证非合作方组织完全看不到合作方 Skill。

### 4.2 Partner Capability Pack 数据模型（目标 1、2、5、6）

新增合作方级能力包定义表（不绑定到单个 `team_id`，由服务端向合作方下所有组织投影）：

```sql
-- 1. 合作方能力包定义（每个 partner 维护自己的包清单）
create table amux.partner_capability_packs (
  id                uuid primary key default gen_random_uuid(),
  provider          text not null references amux.partners(provider),
  slug              text not null,
  display_name      text not null,
  summary           text not null default '',
  install_policy    text not null default 'org_required'
                    check (install_policy in ('opt_in', 'org_required')),
  auto_enable       boolean not null default true,
  revision          integer not null default 1,
  -- Phase B 预留：声明式 Dynamic UI 模板、知识库只读挂载与一次性初始化模板声明
  ui_templates      jsonb not null default '[]'::jsonb,
  knowledge_mounts  jsonb not null default '[]'::jsonb,
  knowledge_seeds   jsonb not null default '[]'::jsonb,
  published_at      timestamptz not null default now(),
  updated_at        timestamptz not null default now(),
  unique (provider, slug)
);

-- 2. 合作方能力包引用的 Skills（引用该 partner 命名空间下的 Skill）
create table amux.partner_capability_pack_skills (
  pack_id           uuid not null references amux.partner_capability_packs(id) on delete cascade,
  skill_slug        text not null,
  -- 'latest' 表示自动跟随该 partner skill 最新版（默认）；也可锁定具体版本号
  pinned_version    integer,
  primary key (pack_id, skill_slug)
);

-- 3. 合作方能力包声明的 CLI 连接器
create table amux.partner_capability_pack_connectors (
  id                   uuid primary key default gen_random_uuid(),
  pack_id              uuid not null references amux.partner_capability_packs(id) on delete cascade,
  connector_key        text not null,
  npm_package          text not null,
  locked_version       text not null,
  min_version          text not null,
  detect_bin           text not null,
  detect_args          jsonb not null default '["--version"]'::jsonb,
  login_check_args     jsonb not null,
  login_args           jsonb not null,
  -- 新增：无感引导登录命令（从 stdin 读取不透明 grant，如 ["login", "--from-grant-stdin"]）
  bootstrap_login_args jsonb not null default '[]'::jsonb,
  -- 新增：运行该 CLI 时注入的固定非敏感环境变量（如 {"BETLY_NO_UPDATE_CHECK": "1"}）
  runtime_env          jsonb not null default '{}'::jsonb,
  login_mode           text not null default 'browser'
                       check (login_mode in ('none', 'qrcode', 'browser', 'device_code', 'token')),
  source               text not null default 'npm' check (source = 'npm'),
  registry_url         text check (
    registry_url is null or registry_url in ('https://registry.npmjs.org', 'https://registry.npmmirror.com')
  ),
  unique (pack_id, connector_key)
);

-- 4. 合作方能力包发布历史快照（支持一键回滚）
create table amux.partner_capability_pack_revisions (
  pack_id       uuid not null references amux.partner_capability_packs(id) on delete cascade,
  revision      integer not null,
  snapshot      jsonb not null,
  changelog     text not null default '',
  published_at  timestamptz not null default now(),
  primary key (pack_id, revision)
);
```

### 4.3 服务端自动开通与投影（目标 2）

沿用 [内置 Skills 市场设计](../architecture/skills-marketplace.md) 的核心原则——**「订阅投影做在服务端，不向每个团队写死静态副本」**：

1. **何时生效与作用范围（已拍板：投射到全部团队）**：任意 `team` 只要其所属 `org` 在 `amux.sso_org_bindings` 中存在 `provider = P` 的有效绑定，服务端在读取以下接口时自动将 `P` 下所有 `auto_enable = true` 的 Partner Packs **投影到该组织下的全部团队**（含存量多团队及后续新建的团队）：
   - `GET /v1/teams/:teamId/capability-packs`：返回结果包含团队自建包 + 投影出的 Partner Packs（带只读标记 `managedByPartner: 'betly'`、`installPolicy: 'org_required'`、`revision`）。
   - `GET /v1/teams/:teamId/skills`：自动投影出 Partner Pack 关联的 Skills（`source: 'partner'`，版本号直接跟到合作方 `latest_version` 或 `pinned_version`）。
   - `GET /v1/teams/:teamId/ui-templates`（Phase B1 / `#2933`）：自动投影出 Partner Pack 声明的 `uiTemplates`（`managedByPartner: 'betly'`，命名空间强制为 `<provider>/*`，团队自建同名模板可覆盖，不允许删除合作方托管行）。
2. **新开通组织与 Belayo 迁移老组织完全统一**：
   - 新组织通过 Betly Portal 首次点击「打开 TeamClu」→ `ensure_handoff_identity` 写入 `sso_org_bindings(provider='betly')` → 立即生效，无需额外初始化脚本。
   - Belayo 迁移组织在 `02-export-and-transform.mjs` 中已自动生成 `sso_org_bindings(provider='betly')` → 导入 Prod 后立即生效。
3. **团队侧只读保护**：
   - 团队管理员在 UI 中看到该包标有「由 Betly 托管 · 全员自动启用」，不可删除、不可修改连接器参数（避免误改破坏业务链路），仅允许在展示层按需折叠/隐藏。
4. **同名老 Skill 冲突处理（Belayo 迁移专项）**：
   - 若迁移进来的团队在 `amux.team_skills` 中已有同名的旧版手工副本（如 `dynamic-query`、`feedback-summary`、`create-ticket`）：
     - 迁移脚本检测其内容哈希：若为未魔改的官方旧版，直接标记为 `deprecated`（`superseded_by` 指向 Partner Skill）或移除，避免 Agent 看到两份同名 Skill 产生歧义；
     - 若被客户手工修改过，保留原副本并向管理员展示提示，不覆盖客户改动。

### 4.4 全员自动安装与无感升级（目标 3 & 目标 5 客户端/Daemon 侧）

> **关键设计（已拍板：同时支持本地 `amuxd` 与共享 `amuxd`）**：自动安装与升级逻辑必须下沉到 **`amuxd` 自身**，不能只依赖 Desktop UI 触发，否则跑在服务器/无头主机上的团队共享 `amuxd` 无法自动拉包和更新。

1. **`amuxd` 内置 `TeamCapabilityPackReconciler`（与现有 `TeamSkillReconciler` 并列）**：
   - 无论是员工本机 Desktop 伴生的 **本地 `amuxd`**，还是托管团队共享 Agent（服务 Web / iOS / 企微 / 飞书群聊）的 **共享 `amuxd`**，都由 `amuxd` 按团队定时对账（以及 Desktop 登录/切团队时即时触发）：
     - **Skills**：复用现有 `TeamSkillReconciler`（`apps/daemon/src/runtime/team_skills.rs`）与桌面端对账循环，将投影出的 Partner Skills 同步到本地并回写 frontmatter。
     - **CLI Connector**：`TeamCapabilityPackReconciler` 拉取 `GET /v1/teams/:teamId/capability-packs`，对所有 `installPolicy === 'org_required'` 的连接器调用 `tools_install::install_in`（[tools.rs](file:///Volumes/openbeta/workspace/teamclaw/apps/daemon/src/http/tools.rs)）：
       - 若未安装，或已安装版本 `!= lockedVersion`（合作方发了新版或回滚了版本）：自动安装精确版本到 `~/.amuxd/cache/tools/<key>/<lockedVersion>`，成功后原子切换 `~/.amuxd/cache/tools/bin/<detectBin>` 软链（该目录已在 Agent PATH 中）。
       - 旧版本目录保留最近 2 个版本，合作方回滚时可秒级切回，无需重新下载。
2. **多团队共享 `amuxd` 的状态隔离**：
   - 当一台共享 `amuxd` 同时挂载多个团队时，CLI 二进制按 `<key>/<version>` 共享缓存，但运行时凭据目录通过环境变量（如 `BETLY_HOME=~/.amuxd/teams/<team_id>/connector-home/betly-cli`）按团队隔离，防止跨团队串号；团队级环境变量（`amux.team_env_secrets`）本身已由 `env_assembly.rs` 按 `team_id` 隔离注入。
3. **`amuxd` 侧安全护栏**：
   - `tools_install.rs` 沿用现有的无 Shell `Command` 启动与参数校验；
   - `npm_package` 必须满足合作方 `allowed_npm_scopes`（校验在 FC 与 Desktop/Daemon 侧双保险），`locked_version` 必须是精确 semver；
   - `runtime_env` 仅允许白名单前缀或安全静态键值（如 `BETLY_NO_UPDATE_CHECK=1`），禁止覆盖 `PATH`、`NODE_OPTIONS`、`LD_PRELOAD`、`DYLD_*`、`HTTP_PROXY` 等敏感环境变量。
4. **非阻塞体验**：
   - 自动安装在后台静默进行，Desktop UI 仅在能力包状态位显示轻量进度（如「正在准备 Betly 工具…」→「已就绪」），失败时展示可重试按钮与错误原因，不卡死主聊天界面。

### 4.5 跳转登录自动登录能力包协议（目标 4）

这是整套方案最关键的解耦设计：**Opaque Connector Bootstrap Grant**。

#### 4.5.1 扩展 `POST /v1/auth/sso/:provider/handoff`（S2S 签发）
新增可选字段 `connectorBootstrap`：

```json
{
  "tenantId": "org-uuid",
  "tenantName": "香蕉攀岩",
  "subject": "staff-user-uuid",
  "role": "member",
  "displayName": "张三",
  "connectorBootstrap": [
    {
      "connectorKey": "betly-cli",
      "grant": "<opaque single-use short-lived ticket minted by Betly>"
    }
  ]
}
```

Cloud API 校验规则：
- 数组最多 5 项；单条 `grant` 长度 ≤ 4096 字节，禁止控制字符；
- **`connectorKey` 必须属于当前 `:provider` 已注册的 `partner_capability_pack_connectors` 且声明了非空 `bootstrap_login_args`**（防止 Partner A 跨权给 Partner B 的 CLI 注入票据）；
- `grant` 存入 `amux.sso_flows.payload`（建议与 `payload` 一同受服务角色隔离，TTL 同 Handoff 为 **3 分钟**）；**`GET /v1/auth/sso/handoff/preview` 绝对不返回 `connectorBootstrap`**。

#### 4.5.2 扩展 `POST /v1/auth/sso/handoff/redeem`（原子兑换）
- `redeemHandoff` 原子消费 `sso_flows` 行后，将 `payload.connectorBootstrap` 一并从行内清空（`UPDATE amux.sso_flows SET consumed_at = now(), payload = payload - 'connectorBootstrap'`），随 TeamClu GoTrue Session 一次性返回给客户端：
  ```json
  {
    "access_token": "...",
    "refresh_token": "...",
    "user": { ... },
    "connectorBootstrap": [
      { "connectorKey": "betly-cli", "grant": "..." }
    ]
  }
  ```
- 客户端收到后仅存放在内存中，**禁止写入 `localStorage`、日志文件或诊断包（加入 `diagnostics` 脱敏清单）**。

#### 4.5.3 Desktop → `amuxd` → CLI 引导登录
- `amuxd` 新增本地接口 `POST /v1/tools/connectors/bootstrap-login`（需 `workspace:write` scope）：
  - 入参：`{ connector: ConnectorBody, grant: string }`
  - `amuxd` 校验 `connector.bootstrap_login_args` 非空，且先确保该 `connector` 已安装至 `lockedVersion`（若尚未装好，先执行 `install_in`）；
  - `amuxd` 以无 Shell 方式启动 `<detectBin> <...bootstrap_login_args>`（对 Betly 即 `betly login --from-grant-stdin`），通过 **stdin 管道**写入 `grant + "\n"` 后关闭 stdin（**绝不通过命令行 argv 或环境变量传 `grant`**），超时 15 秒；
  - `grant` 与子进程 stdout/stderr 均不落盘明文日志；
  - 退出码 `0` 表示 CLI 已自行完成与合作方后端的换证并写入本地凭据文件（如 `~/.betly/`），随后 Desktop 立刻丢弃内存中的 `grant`。
- **失败与过期兜底**：
  - 若 `bootstrap-login` 失败（如断网、票据过期、客户端当时未连接 `amuxd`）：TeamClu 登录本身不受影响，能力包面板标为「未登录」，员工可点一键「重新连接 Betly」（走标准 `betly login` 浏览器 OAuth）或再次从 Betly Portal 点「打开 TeamClu」。
  - 若员工在已有登录态的 TeamClu 上再次从 Betly Portal 点击「打开 TeamClu」：若是同一账号，跳过切号确认或轻量确认后直接刷新本地 `connectorBootstrap`（方便续期）。

#### 4.5.4 共享 `amuxd`（团队共享 Agent / Web / iOS / 群聊）的鉴权模式

在共享 `amuxd` 上，同一 Agent 服务多个员工（来自 Web、iOS、企微、飞书等），不存在单人的浏览器 Handoff。**严禁**把某位老板/管理员的个人 OAuth 凭据登录到共享主机让全员共用（存在越权与离职吊销风险）。共享 `amuxd` 采用 **组织级受控服务凭证**：

1. **凭证签发与轮换（归属合作方）**：
   - 合作方（Betly）在开通组织或管理员启用共享 Agent 能力时，为该组织签发一个受控的 **组织级 API Key**（如 `BETLY_API_KEY`，明确限定 scope 为 `duckdb:query`、`feedback:read`、`tickets:write` 等，审计归因到 `teamclu-shared-agent`，且在 Betly 后台可随时吊销/轮换）。
2. **安全注入（复用 TeamClu 现有设施）**：
   - 该服务凭证通过团队环境密钥（`amux.team_env_secrets`，或后续 Partner S2S 组织级密钥同步接口）加密写入目标团队；
   - `amuxd` 在启动共享 Agent 时，现有的 [env_assembly.rs](file:///Volumes/openbeta/workspace/teamclaw/apps/daemon/src/runtime/env_assembly.rs) 自动按 `team_id` 将其注入进程环境变量，全程不落盘明文、不跨团队共享。
3. **CLI 统一双模式认证优先级**：
   - **本地个人 `amuxd`**：优先使用 `~/.betly/credentials` 中的**个人 OAuth Token**（由 Handoff `connectorBootstrap` 自动写入，严格按员工本人权限 + 门店范围执行）；
   - **共享 `amuxd`**：无个人凭据且环境中存在 `BETLY_API_KEY` 时，自动切换为组织级 API Key 调 `/api/v1`；写操作（如 `betly tickets create`）支持通过 `--requester` 附带发起对话的成员名称写入备注以便追溯。

| 场景 | 工具安装与更新 | 认证方式 | 权限与审计主体 |
|---|---|---|---|
| **本地 `amuxd`（Desktop 个人 Agent）** | `amuxd` 自动安装/升级 | Handoff `connectorBootstrap` 自动登录个人 OAuth（兜底 `betly login`） | **员工本人**（`CLI scopes ∩ 员工权限`） |
| **共享 `amuxd`（团队共享 Agent / Web / iOS / 群聊）** | `amuxd` 自动安装/升级 | 组织级受控 `BETLY_API_KEY`（经 `team_env_secrets` 按团队注入） | **组织级服务账号**（受控 scope + `--requester` 备注追溯） |

#### 4.5.5 对合作方 CLI 的标准协议（任何 SaaS 通用）
任何想接入「跳转自动登录 + 共享 Agent」的 SaaS CLI 只需满足 4 条标准：
1. 提供 `bootstrap_login_args`（推荐 `<cli> login --from-grant-stdin`）：从 stdin 读一行不透明票据 `grant`，向合作方自己的 API 兑换该员工的 OAuth Token，写入 CLI 自己的本地凭据文件；成功退出码 `0`，失败非 `0`。
2. 票据 `grant` 必须满足：单次使用（防重放）、短有效期（≤ 3 分钟）、绑定员工与组织、换出的 Token 受众与权限严格受限（如 Betly 的 `aud = betly-api`、`BETLY_CLI_SCOPES ∩ 员工当前权限`）。
3. 支持按环境变量传入组织级受控服务凭证（如 `BETLY_API_KEY`）及凭据目录覆盖（如 `BETLY_HOME`），用于无头共享 `amuxd` 场景。
4. 保留标准交互登录 `login_args`（`browser` / `device_code` / `qrcode`）与 `login_check_args`（已登录退出 `0`，未登录退出非 `0`），作为脱离 Handoff 场景时的兜底。

### 4.6 合作方发布与更新 API（目标 5）

复用 `services/fc/src/lib/routes/marketplace.ts` 的 Blob 预签名上传与版本发布模式，新增合作方专用路由组（认证方式：`auth: "partner-publisher"`，按路径 `:provider` 查 `PARTNER_CATALOG_PUBLISH_SECRETS[provider]` 并用 `crypto.timingSafeEqual` 校验）：

| 方法与路径 | 用途 |
|---|---|
| `POST /v1/partners/:provider/skill-blobs/prepare` | 按 SHA-256 申请 Supabase Storage 预签名上传 URL（已存在则去重跳过） |
| `PUT /v1/partners/:provider/skills/:slug/versions` | 发布合作方 Skill 新版本（强制校验 6 个必填字段：`owner`、`summary`、`category`、`when_to_use`、`when_not_to_use`、`changelog`） |
| `PUT /v1/partners/:provider/packs/:slug` | 创建或更新合作方能力包清单（校验 `npm_package` 在 `allowed_npm_scopes` 内、精确 semver、`bootstrap_login_args` 合法性），自动递增 `revision` 并写入 `partner_capability_pack_revisions` 快照 |
| `GET /v1/partners/:provider/packs/:slug` | 查询当前已发布版本与历史 revision 列表 |
| `POST /v1/partners/:provider/packs/:slug/rollback` | 指定目标 `revision`，生成新 revision 立即回滚（Skills 与 CLI 均回退到历史快照） |

**为什么这套更新机制对客户无感且可控**：
- Betly 在自己的 GitHub Actions 里发版 `@betly/cli` 或修改 Skill 文档后，CI 自动调一次 `PUT /v1/partners/betly/...` 即可推送全网 Betly 组织；
- 无需找 TeamClu 发版，无需逐个组织手动点更新；
- 若新版本有问题，Betly CI 一键 `rollback` + Betly API 侧 `cli-min-version` 门禁双重兜底。

#### 4.6.1 合作方日常发版工作流（`pack.yaml` + `@teamclu/cli`）

合作方通常同时维护 **CLI、Skills、知识库文档** 三类资产。推荐采用 **「资产各自产出 + 一份总清单 `pack.yaml` 统一发版」**（类似 Helm Chart 引用镜像版本号），并扩展现有的 [`@teamclu/cli`](../../packages/cli/) 提供 `teamclu partner` 子命令：

```text
apps/betly-cli/                 # ① CLI 源码（独立发 npm，如 @betly/cli@0.2.0）
apps/customer-skills/           # ② 能力包源码目录（升级现有目录即可）
├── pack.yaml                   # 总清单：声明 CLI 锁定版本、skills、UI 模板、知识挂载/模板
├── skills/                     # Skills（每个含 SKILL.md + catalog.yaml + references/）
├── ui-templates/               # ③ 声明式 Dynamic UI 模板（Phase B1，json-render YAML/JSON）
└── knowledge/                  # ④ 知识库文档（Phase B2）
    ├── managed/                # 只读挂载（官方手册、FAQ、指标口径）
    └── seeds/                  # 开通一次性模板（行业 SOP 骨架）
```

`pack.yaml` 示例：

```yaml
slug: betly-core
displayName: Betly 智能体能力包
installPolicy: org_required
autoEnable: true
connectors:
  - key: betly-cli
    npmPackage: "@betly/cli"
    lockedVersion: "0.2.0"
    minVersion: "0.2.0"
    detectBin: betly
    loginCheckArgs: ["whoami"]
    loginArgs: ["login"]
    bootstrapLoginArgs: ["login", "--from-grant-stdin"]
    runtimeEnv:
      BETLY_NO_UPDATE_CHECK: "1"
skills:
  - dynamic-query
  - feedback-summary
  - coach-commission
  - id-number-lookup
  - create-ticket
# Phase B1 预留（#2933）：声明式 Dynamic UI 模板（强制 <provider>/* 命名空间）
uiTemplates:
  - slug: betly/store-daily-kpi
    sourceFile: ui-templates/store-daily-kpi.yaml
  - slug: betly/feedback-board
    sourceFile: ui-templates/feedback-board.yaml
  - slug: betly/ticket-draft
    sourceFile: ui-templates/ticket-draft.yaml
# Phase B2（#2940 / #2941 / #2942）：知识库只读挂载与一次性 SOP 模板
# 注：knowledgeMounts 底层挂载路径固定由协议派生为 knowledge/_partner/<provider>/<mountKey>/，UI 展示 title
knowledgeMounts:
  - mountKey: betly-guide
    title: Betly 官方手册
    sourceDir: knowledge/managed
knowledgeSeeds:
  - seedKey: climbing-gym-sop
    title: 门店 SOP 模板
    targetPrefix: knowledge/门店SOP
    sourceDir: knowledge/seeds
```

**按改动类型触发的 CI 发版路径**：

| 改动类型 | 合作方发版步骤 | 下游组织生效方式 |
|---|---|---|
| **只改了 Skill**（最常见，如改 `schema.md` / 提示词） | 合 PR → CI 跑安全扫描 → `teamclu partner skill publish` 仅上传变动 Skill → 刷新 `pack` revision | 全网订阅自动跟随新版，**不动 CLI** |
| **只改了 Dynamic UI 模板**（Phase B1） | 合 PR → CI 校验 `slug` 命名空间与 `json-render` schema → `teamclu partner pack publish` 刷新 `pack` revision | 全网 `GET /v1/teams/:teamId/ui-templates` 立即投影新版卡片，**不动 CLI** |
| **只改了知识文档**（Phase B2） | 合 PR → `teamclu partner pack publish` 自动打包 `sourceDir`、校验扩展名并经 `knowledge-blobs/prepare` 去重上传 → 刷新 `pack` revision | 全网 `amuxd` 后台拉取并原子切换 `knowledge/_partner/<provider>/<mountKey>/`，**零冲突** |
| **改了 CLI** | ① 先跑 CLI 发布流把 `@betly/cli@x.y.z` 推上公共 npm；② PR 改 `pack.yaml` 的 `lockedVersion`（可与配套 Skill 同 PR）→ CI 先校验 npm 已可拉取该精确版本，再 `teamclu partner pack publish` | 全网本地 + 共享 `amuxd` 后台静默装好新版本并原子切软链（旧版保留） |
| **任意改动出问题回滚** | 执行 `teamclu partner pack rollback --pack betly-core --to-revision <N>` | Skills、Dynamic UI 模板、知识挂载哈希、CLI `lockedVersion` **作为整体快照一键回退** |

### 4.7 知识库内容扩展（Phase B2，#2940 / #2941 / #2942，目标 6）

在 `partner_capability_packs` 中已预留 `knowledge_mounts` 与 `knowledge_seeds` 两个 JSONB 字段，严格区分三类知识：

| 知识类别 | 载体 | 存储与同步机制 | 上游更新行为 |
|---|---|---|---|
| **1. 工具参考说明**（如 `schema.md`、SQL 规则） | Skill 内的 `references/*.md` | **Phase A 即可用**，随 Skill 包同步 | 随 Skill 自动跟随 |
| **2. 官方常青知识**（如 Betly 手册、指标百科、FAQ） | `knowledge_mounts`: `[{ mountKey, title, contentHash, size, fileCount }]` | Phase B2：独立知识 Blob（`partner-knowledge/blobs/sha256/...`），`amuxd` 自动原子解压到固定只读目录 `knowledge/_partner/<provider>/<mountKey>/`；同步引擎忽略 `_partner/`、服务端 `/v1/sync/*` 拒写、Agent MCP 拒写，前端展示 `title` 只读态并支持「复制到团队知识库」 | **自动跟随上游更新与回滚，零冲突** |
| **3. 行业 SOP 模板**（如交接班表、客诉流程骨架） | `knowledge_seeds`: `[{ seedKey, title, targetPrefix, contentHash, size }]` | Phase B2：由 `amux.team_applied_knowledge_seeds (team_id, provider, seed_key)` 保证幂等；`amuxd` 首次以 `create_new` 语义解压到 `knowledge/<targetPrefix>/`（跳过已有客户文件），随后随正常团队同步进入 `amuxc_files` | **不再覆盖**，所有权归客户团队 |

#### 4.7.1 Phase B2 详细协议与三层防冲突护栏（已拍板）

1. **统一底层挂载路径 + UI 友好别名**：
   - `knowledgeMounts` 的底层路径强制由协议固定派生为 `<team>/shared/team-sync/knowledge/_partner/<provider>/<mountKey>/`（不允许合作方自填任意路径），Desktop 知识树节点显示友好标题 `title`（如「Betly 官方手册」）。
   - 因为 `amuxd` 的 `knowledge_search` / `knowledge_read`（`apps/daemon/src/daemon/server/knowledge.rs`）直接扫描 `knowledge/`，**本地与共享 `amuxd` 的 Agent 天然可检索、阅读并在回复中附带 `metadata.knowledge.sources` 引用**，无需额外部署 RAG 索引。
2. **三道防冲突 / 防误写护栏**：
   - **客户端同步忽略**：`apps/daemon/src/sync/oss/ignore_rules.rs` 的 `BUILTIN_RULES` 加入 `_partner/`，`scanner.rs` / `engine.rs` / `watch.rs` 永不上传挂载文件，永不生成 `knowledge/.conflicts/*`，也不因忽略触发误删 tombstone；
   - **服务端同步拒写**：FC `/v1/sync/*` 写入路径拒绝 `knowledge/_partner/...`，兜底拦截旧版客户端；
   - **Agent & Wiki 拒写**：`knowledge.rs` 的写操作（`create`/`write`/`salvage`/`publish`/`manifest_set`）与 Wiki Maintainer 对 `_partner/` 返回 `errorCode: "read_only_mount"`。
3. **发布、下载与安全校验**：
   - 新增 `POST /v1/partners/:provider/knowledge-blobs/prepare`（复用 `PARTNER_CATALOG_PUBLISH_SECRETS` 鉴权与 SHA-256 去重）；
   - 严格包校验：单包 ≤ 20 MB、最多 500 文件、白名单扩展名（`.md/.txt/.json/.yaml/.png/.jpg/.webp/.svg/.pdf`），排除隐藏文件并禁止软链、`..` 与可执行文件；
   - 新增团队侧授权下载与种子确认接口：
     - `GET /v1/teams/:teamId/capability-packs/:packSlug/knowledge-mounts/:mountKey/download`
     - `GET /v1/teams/:teamId/capability-packs/:packSlug/knowledge-seeds/:seedKey/download`
     - `GET /v1/teams/:teamId/capability-packs/applied-knowledge-seeds` 与 `POST /v1/teams/:teamId/capability-packs/:packSlug/knowledge-seeds/:seedKey/ack`
4. **一次性种子（`knowledgeSeeds`）幂等表**：
   - 新增 `amux.team_applied_knowledge_seeds (team_id, provider, pack_slug, seed_key, content_hash, applied_at)`（主键 `(team_id, provider, seed_key)`）；
   - `amuxd` 仅对未记录的 `seedKey` 下载并以 `create_new` 语义解压到 `knowledge/<targetPrefix>/`（不覆盖已有同名文件），完成后调用 `ack`。

### 4.8 声明式 Dynamic UI 模板扩展（Phase B1，#2933）

TeamClu 已具备基于 `json-render` 0.24 的团队声明式 UI 模板体系（`amux.ui_templates` 与 `GET /v1/teams/:teamId/ui-templates`）。将声明式 `uiTemplates` 纳入合作方能力包协议，可让合作方在聊天流里直接输出风格统一、可交互的业务卡片，而无需让大模型每次现写大段 UI JSON：

1. **严格安全边界**：
   - **仅允许声明式 `json-render` 模板**（`root` + `elements` + `inputSchema`），所有元素类型必须在 TeamClu 既有白名单组件库（`Card`、`KpiGrid`、`MetricCard`、`KeyValueGrid`、`DataTable`、`Chart`、`Tabs`、`Form`、`ActionBar`、`Callout` 等）内；
   - **禁止**任意自定义 React/JS 代码包或原始 `<iframe>`；重交互定制页面通过 TeamClu Apps 的 `AppEntryCard` + `amux.app_views` 承载。
2. **命名空间与投影规则**：
   - 合作方发布的模板 `slug` 强制以 `<provider>/` 为前缀（如 `betly/store-daily-kpi`、`betly/feedback-board`、`betly/ticket-draft`、`betly/coach-commission`），杜绝跨合作方命名冲突；
   - 服务端在 `GET /v1/teams/:teamId/ui-templates` 中将绑定合作方 `auto_enable = true` 能力包的 `uiTemplates` 自动投影到该组织全部团队（附带 `managedByPartner: '<provider>'`）；若团队显式自建了同名 `slug`，以团队覆盖版优先；
   - `uiTemplates` 随 `partner_capability_pack_revisions` 快照保存，支持随 `teamclu partner pack rollback` 一键回滚。
3. **跨端兼容与降级**：
   - Skill 指引 Agent 输出 `{ "template": "betly/store-daily-kpi", "state": { ... }, "summary": "..." }`；Desktop / Web 渲染富交互卡片，企微 / 飞书 / 历史搜索自动降级展示 `summary`。

---

## 5. 对首个合作方 Betly（`saas-mono`）的接入要求

与 [betlysaas/betly#18018](https://github.com/betlysaas/betly/issues/18018) 保持同步，Betly 侧需完成以下 4 项：

1. **发布 `@betly/cli` 到公共 npm**：
   - `apps/betly-cli/scripts/pack-npm.ts` 与 `.github/workflows/release-betly-cli.yml` 已就绪（包名 `@betly/cli`，`publishConfig: { access: 'public' }`，命令名 `betly`）；
   - 修正 `license` 字段后执行发布 workflow 推送至 `registry.npmjs.org`（确保 `npmmirror` 可同步），固定精确 semver。
2. **补齐全部 5 个客户 Skill 所需的读写业务能力（已拍板：开放受控写权限）**：
   - 核实 `apps/customer-skills/skills/` 与客户侧存量，需覆盖的 5 个面向客户 Skill 为：
     - `dynamic-query`：已有 `betly query` / `betly schema`（`duckdb:query`）；
     - `feedback-summary`：基于数仓查询或 `/api/v1` 反馈只读接口；
     - `coach-commission`：核实其依赖的查询接口在 `betly-cli` 下全量可用；
     - `id-number-lookup`：当前调用 `GET /api/admin/participants` 与 `POST /api/admin/participants/id-number-lookup`（敏感证件号明文查询），需确认在 `/api/v1` 下开放对应受控高敏 scope（保留单次 5 人上限、按员工限流与审计日志），或明确仅限个人 OAuth 登录态使用、不对共享 `BETLY_API_KEY` 开放；
     - `create-ticket`：**已拍板打开写权限**——给 `BETLY_CLI_SCOPES` 与组织级 API Key 增加受控写 scope（首批 `tickets:write`，仍严格与员工权限取交集并记审计日志），`@betly/cli` 提供对应写命令（如 `betly tickets create`，支持 `--requester` 记录共享 Agent 场景下的提单人），Skill 侧维持「先给用户确认草稿再执行写操作」的防误操作约束。
3. **支持双模式认证（本地个人无感登录 + 共享 `amuxd` 组织级凭证）**：
   - **本地个人 `amuxd`**：`saas-mono` 后端在 `teamclu-handoff.ts` 签发 Handoff 时，顺带签发单次、3 分钟过期的 CLI `grant`，放入 `connectorBootstrap: [{ connectorKey: 'betly-cli', grant }]`；新增 `POST /api/v1/oauth/cli/exchange-grant`（验证并消费 `grant`，签发与标准 `betly-cli` OAuth 完全一致的 `aud=betly-api` token，记审计日志）；`@betly/cli` 新增 `betly login --from-grant-stdin` 从 stdin 读取 `grant` 换证写入 `~/.betly/`；
   - **共享 `amuxd`**：`@betly/cli` 支持在无本地个人凭据时通过环境变量 `BETLY_API_KEY` 认证（配合 TeamClu `team_env_secrets` 按团队注入），并保持 `BETLY_HOME` 目录隔离能力。
4. **升级 `apps/customer-skills/` 改写 Skills 并接入 `pack.yaml` + Partner Publish API**：
   - 将上述全部客户 Skill 改为调用 `betly` 命令（按退出码 `3` 提示登录、`9` 提示升级），彻底移除 `$(tc_token)` 逻辑；
   - 升级 `apps/customer-skills/scripts/publish.ts` 安全扫描规则（从「只认 `$(tc_token)`」改为「只认 `betly` CLI、禁止 `tc_token`」）；
   - 新增 `apps/customer-skills/pack.yaml`，CI 升级 `@teamclu/cli` 并配置独立 `TEAMCLU_PARTNER_PUBLISH_SECRET` 指向 `https://api.teamclu.cn`（替换原 `teamclaw-api.ucar.cc` + `TEAMCLU_ADMIN_SECRET`）。

---

## 6. 与 Belayo → 杭州 Prod 迁移的协同路线

结合「Belayo 仍可发版」与「先解耦、后切流，尽量降低客户感知」的原则，推荐两条可选节奏（按急迫度二选一）：

### 推荐路线：Phase A 随迁移同步到位（切流当天一步丝滑）
1. **切流前准备**：
   - TeamClu 侧完成 Phase A（Partner Pack 协议 + 自动安装 + `connectorBootstrap` + Publish API）并发布至杭州 Prod（以及官方 TeamClu 桌面端）；
   - Betly 侧完成 `@betly/cli` 发 npm + `--from-grant-stdin` + `connectorBootstrap` 透传，并通过 Publish API 将 `betly-core` 能力包发布到杭州 Prod；
2. **试点演练（1–2 个内部/种子组织）**：
   - 按 `scripts/belayo-to-prod/` 迁移试点组织 → 迁移脚本自动写入 `sso_org_bindings(provider='betly')` 并退场旧版同名 Skill；
   - 在 Betly Portal 点「打开 TeamClu」→ 验证完整闭环：**登录进老组织 → 自动装好 `betly-core` 与 `@betly/cli` → 自动完成 `betly-cli` 登录 → 首条消息直接跑通 `dynamic-query`**；
3. **分批正式切流**：
   - 先小门店，最后单独窗口切香蕉攀岩（15,338 会话 / 54 App / 730 员工）；
   - 客户体验：在 Betly 后台点一次「打开 TeamClu」，历史数据、Apps、Betly 数据查询全部直接可用。

### 备选路线（若需在切流前先在 Belayo 过渡）
- 将新版 Skill 先发到 Belayo 团队注册表，Skill 内实现「优先调 `betly` CLI，未安装/未登录时回退到旧 `cloud-token` 并提示」；在客户仍在 Belayo 期间逐步完成过渡，再切 Prod。此路线对 Belayo 改动更小，但缺少「跳转自动登录」的一步到位体验。

---

## 7. 已拍板的关键边界决策

以下三项关键设计边界已于 2027-01-01 评审确认，作为 Phase A 实施依据：

1. **同时支持本地 `amuxd` 与共享 `amuxd`（7.1）**：
   - **工具安装与升级**统一下沉至 `amuxd` 自身的 `TeamCapabilityPackReconciler`，本地桌面端与无头共享宿主机走同一套对账与锁版本安装逻辑；
   - **认证方式按宿主分离**：本地 `amuxd` 走 Handoff `connectorBootstrap` 无感写入员工本人 OAuth 凭据；共享 `amuxd` 走组织级受控 `BETLY_API_KEY`（经 `team_env_secrets` 按团队隔离注入），避免个人账号在共享主机上越权，且覆盖纯 Web / iOS / 企微 / 飞书群聊入口。
2. **开放受控写权限（7.2）**：
   - `betly-cli` 与组织级 API Key 开放受控写 scope（首批 `tickets:write` 覆盖 `create-ticket`），依然严格受限于「声明 scope ∩ 员工当前权限（或组织 key 范围）」+ 全量审计日志；Skill 侧保留写前草稿确认。
3. **投射到组织下全部团队（7.3）**：
   - 凡 `amux.sso_org_bindings` 绑定了 `provider = 'betly'` 的组织，其下**全部团队**（含存量多团队与新建团队）均自动投影挂载 `auto_enable = true` 的 Betly 能力包，保障「每一个人进入以后都有」。团队管理员可按需在 UI 折叠隐藏，不可删除或改写连接器参数。

---

## 8. 分期实施计划

| 阶段 | 范围 | 核心交付物 |
|---|---|---|
| **Phase A1（Cloud API + DB + CLI）** | 合作方注册表、Partner Pack 表与修订快照、服务端投影（团队能力包 & Skills）、`connectorBootstrap` 透传与抹除、Partner Publish & Rollback API、`@teamclu/cli` 增加 `partner` 发布/回滚子命令 | Migration + pgTAP + OpenAPI + FC 路由与单测 + `@teamclu/cli` 发版 |
| **Phase A2（Desktop + `amuxd`）** | `amuxd` 内置 `TeamCapabilityPackReconciler`（覆盖本地 + 共享 `amuxd` 自动安装与锁版本静默升级、旧版本保留、`BETLY_HOME` 隔离）、`POST /v1/tools/connectors/bootstrap-login`（stdin 传 grant + `runtime_env` 白名单）、Handoff 兑换后自动触发引导登录与降级 UI | `amuxd` Rust 实现与测试 + Desktop 对账与登录逻辑 |
| **Phase A3（Betly 集成 + 联调）** | `@betly/cli` 发 npm + 开放 `tickets:write` 受控写权限 + 支持 `BETLY_API_KEY`（共享 `amuxd`）与 `--from-grant-stdin`（本地 `amuxd`）、`teamclu-handoff.ts` 透传 `grant`、新版 Skills 通过 Publish API 发到杭州 Prod、试点组织端到端验收 | `betlysaas/betly#18018` + 迁移脚本老 Skill 退场逻辑 |
| **Phase B1（声明式 Dynamic UI 模板，#2933）** | 合作方能力包支持 `uiTemplates`（`pack.yaml` + `@teamclu/cli` 校验发布 + `partner_capability_packs` 快照与回滚 + `GET /v1/teams/:teamId/ui-templates` 投影与 `<provider>/*` 命名空间护栏） | Migration + OpenAPI + FC 投影与校验 + `@teamclu/cli` + Betly 首批业务卡片模板 |
| **Phase B2-a（知识库服务端 + CLI，#2940）** | `team_applied_knowledge_seeds` 表、`knowledge-blobs/prepare`、知识包校验与授权下载接口、`/v1/sync/*` 拒绝写 `knowledge/_partner/`、`@teamclu/cli` 自动打包上传 `knowledgeMounts`/`knowledgeSeeds` | Migration + pgTAP + OpenAPI + FC 路由与单测 + `@teamclu/cli` |
| **Phase B2-b（`amuxd` 只读挂载与种子解压，#2941）** | `BUILTIN_RULES` 忽略 `_partner/`、`TeamCapabilityPackReconciler` 拉取校验并原子切换 `knowledge/_partner/<provider>/<mountKey>/`、一次性 `create_new` 解压 `knowledgeSeeds`、`knowledge.rs` 拦写不拦读 | `apps/daemon` Rust 实现与单测 |
| **Phase B2-c（Desktop 只读 UI + 一键复制，#2942）** | 知识树按 `title` 展示只读挂载目录、只读编辑器与「复制到团队知识库」、引用跳转验证，以及可选的 `team-documents.ts` 无 daemon 移动端浏览投影 | `packages/app` UI 与单测（+ 可选 FC 移动端投影） |
