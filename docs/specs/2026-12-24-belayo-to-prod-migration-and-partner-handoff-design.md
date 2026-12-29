# Belayo 迁移至杭州 Prod & Betly 一次性登录链接（Partner Login Handoff）设计 Spec

- **Date**: 2026-12-24
- **Status**: Draft（方向已拍板，待评审进入实施）
- **Scope**:
  1. **Partner Login Handoff**：在 Betly Admin Portal 生成短时效一次性登录链接，点击唤起或粘贴进官方 TeamClu 邀请输入框直接登录；新组织采用 **管理员首次点击自动开通（JIT Provisioning）**。
  2. **Belayo → Hangzhou Prod 存量迁移**：~20 个活跃组织完整保留并无损迁移（DB + OSS + Apps + 客户端换装），最终统一使用官方 TeamClu 客户端与 `api.teamclu.cn`，退役 Belayo 独立库与 Dokploy 环境。
- **Builds on**:
  - `docs/specs/2026-11-26-enterprise-im-sso.md`（现有 `amux.sso_*` 架构与 `sso_mint_session`）
  - `docs/plans/2026-10-08-staff-only-identity-model.md`（员工身份模型与 `admin_type` 语义）
  - `docs/release/hangzhou-production.md`（杭州 Prod 发布与 ACK `db-migrations` 规范）
  - `services/fc/src/lib/app-platform/infra.ts`（多云账号 `APPS_INFRA_PROFILES`）

---

## 0. 已拍板决策

| # | 问题 | 决定 |
|---|---|---|
| D1 | 目标环境与客户端 | 全面收口到杭州 Prod（`api.teamclu.cn` / ACK + `teamclu_platform` RDS）与**官方 TeamClu 客户端**（桌面 + iOS），不再维护 `brands/betly` 白标端、Dokploy 独立栈和人工 DB migration。 |
| D2 | 与 Betly 的登录解耦方式 | **Partner Login Handoff**：用户登录 Betly Admin Portal（复用 Betly 现有的微信/手机号/密码登录）→ 签发一次性登录链接 → 点击唤起或粘贴进 TeamClu 邀请输入框 → 直接登录 Prod。官方登录页不暴露任何 Betly 按钮，彻底解除双库/共用 GoTrue 耦合。 |
| D3 | Betly 新组织首次使用策略 | **管理员首次自动开通（JIT Provisioning）**：Betly 的组织管理员（`owner` / `admin`）首次点击链接时，Prod 自动创建 `public.orgs`、写入 `amux.sso_org_bindings`、创建管理员身份并引导建出默认 public 团队；普通员工在组织尚未开通时点击被明确拒绝并提示联系管理员开启。 |
| D4 | 存量迁移范围 | ~20 个 Belayo 活跃组织**完整保留与迁移**，保留全部 UUID；仅抽取 TeamClu 相关子集，严禁导入 `saas-mono` 的 `admin_type = 1` 会员数据。 |
| D5 | 存量 Apps 处理 | 迁移日**不搬迁云资源**，利用 Prod 现成的 `APPS_INFRA_PROFILES["belayo"]` 与 `amux.apps.infra_profile = 'belayo'` 零停机接管原阿里云账号上的 FC / OSS / App DB。 |

---

## 1. Partner Login Handoff 协议设计

### 1.1 端到端时序

```mermaid
sequenceDiagram
    actor User as 用户（Betly 商家员工）
    participant Portal as Betly Admin Portal<br/>(saas-mono)
    participant FC as TeamClu Prod Cloud API<br/>(api.teamclu.cn)
    participant DB as Prod RDS<br/>(amux.sso_*)
    participant App as TeamClu 官方客户端<br/>(Desktop / iOS)

    User->>Portal: 微信/手机登录 Betly，点击「打开 TeamClu」
    Portal->>Portal: 校验会话（必须 admin_type >= 2）<br/>确定 tenantId, subject, role(owner/admin/member)
    Portal->>FC: POST /v1/auth/sso/betly/handoff<br/>Authorization: Bearer <partner_secret>
    FC->>DB: 检查 sso_org_bindings(betly, tenantId)
    alt 组织未绑定 且 role == member
        FC-->>Portal: 403 org_not_connected
        Portal-->>User: 提示「请联系管理员首次开启 TeamClu」
    else 已绑定 或 role ∈ {owner, admin}
        FC->>DB: 写入 amux.sso_flows(kind='handoff', code_hash, ttl=180s)
        FC-->>Portal: { code, deeplink, webUrl, expiresAt, willProvisionOrg }
        Portal-->>User: 一键唤起按钮 + 复制链接 + 二维码
    end

    alt 方式 A：点击链接 / 扫码（OS deep link 唤起）
        User->>App: 打开 teamclu://login?code=<code>
        App->>FC: GET /v1/auth/sso/handoff/preview?code=<code>
        FC-->>App: { provider, orgName, displayName, role, willProvisionOrg, expiresAt }
        App-->>User: 聚焦后弹窗确认（防 Login CSRF / 误切账号）
        User->>App: 点击确认登录
    else 方式 B：手动复制粘贴到引导页输入框
        User->>App: 粘贴 teamclu://login?code=... 或 https://api.teamclu.cn/login/...
        Note over App: 用户主动粘贴视为显式意图；<br/>若已登录其他账号仍弹切换确认
    end

    App->>FC: POST /v1/auth/sso/handoff/redeem { code }
    FC->>DB: 原子消费 sso_flows (consumed_at = now())
    FC->>DB: RPC amux.ensure_handoff_identity(...)<br/>(未绑定且管理员 → JIT 建 org + binding；<br/>老用户命中 sso_identities；新员工新建身份)
    FC->>DB: RPC amux.sso_mint_session(user_id) → refresh_token
    FC->>FC: 换取 Prod GoTrue 完整 session
    FC-->>App: GoTrue Session (access_token, refresh_token, user)
    App->>App: 写入 session → AuthGate bootstrap → 自动建/入默认团队
```

### 1.2 链接形态

为了同时兼顾 **一键唤起**、**粘贴进邀请输入框** 和 **浏览器拦截 / 未安装客户端 / 移动端扫码**，签发接口同时返回两种等价形态：

1. **原生 Deep Link**：
   `teamclu://login?code=<base64url_32bytes>`
   （非官方默认环境时附带 `&cloud_api_url=<encoded_origin>`，与现有 `invite` / `join` 链接参数名完全一致。）
2. **网页落地页（兼容微信内打开 / 浏览器兜底 / 二维码）**：
   `https://api.teamclu.cn/login/<code_token>`
   - 页面为轻 HTML（复用 [join-link-page.ts](file:///Volumes/openbeta/workspace/teamclaw-worktrees/task/belayo-prod-belayo-betly-saas-mono/services/fc/src/lib/join-link-page.ts) 的 Editorial Calm 样式）：
     - 自动尝试跳转 `teamclu://login?code=...`；
     - 展示「在 TeamClu 中打开」按钮、「复制登录链接」按钮（粘贴进 TeamClu 引导页输入框即可登录）、以及「下载官方 TeamClu」入口；
     - **页面本身绝不消费 `code`**，只做引导与展示，确保用户复制后再粘贴依然有效。

### 1.3 API 契约（先更新 `docs/openapi/teamclu-api.v1.yaml`）

#### 1) S2S 签发：`POST /v1/auth/sso/:provider/handoff`
- **鉴权**：Partner S2S Bearer Token（`Authorization: Bearer <secret>`），从 `SSO_HANDOFF_PARTNER_SECRETS` JSON 映射校验（支持每 provider 配置多密钥数组以便无缝轮换，使用 `crypto.timingSafeEqual` 比对）。
- **请求体**：
  ```json
  {
    "tenantId": "<betly-org-uuid>",
    "tenantName": "XX 攀岩馆",
    "subject": "<betly-user-uuid>",
    "role": "owner | admin | member",
    "displayName": "张三",
    "mobile": "13800138000",
    "email": "optional@example.com"
  }
  ```
- **前置校验（Fail Fast）**：
  - `provider` 必须在服务端已配置的 handoff provider 白名单中（首期 `'betly'`）；
  - `tenantId`、`subject` 非空；`role` 必须为 `'owner' | 'admin' | 'member'`；
  - 查 `amux.sso_org_bindings(provider, tenantId)`：
    - 若未绑定且 `role === "member"` → 直接返回 `403 { error: { code: "org_not_connected", message: "..." } }`，不签发无效链接；
    - 若未绑定且 `role ∈ {"owner", "admin"}` → 要求 `tenantName` 非空（用于新建 org 名称），标记 `willProvisionOrg = true`。
- **限流**：按 `(provider, tenantId, subject)` 限流（如 5 次 / 分钟），防止脚本刷爆 `sso_flows`。
- **响应（200）**：
  ```json
  {
    "code": "<opaque-43-char-base64url>",
    "deeplink": "teamclu://login?code=<opaque>",
    "webUrl": "https://api.teamclu.cn/login/<opaque>",
    "expiresAt": "2026-12-24T09:10:00.000Z",
    "willProvisionOrg": false
  }
  ```

#### 2) 只读预览：`GET /v1/auth/sso/handoff/preview?code=<opaque>`
- **鉴权**：`auth: "none"`，`Cache-Control: no-store`，按 IP 限流。
- **语义**：仅按 `sha256(code)` 查询未过期且未消费的 `amux.sso_flows(kind='handoff')`，**绝不修改 `consumed_at`**。
- **响应（200）**：
  ```json
  {
    "provider": "betly",
    "orgName": "XX 攀岩馆",
    "displayName": "张三",
    "role": "owner",
    "willProvisionOrg": false,
    "expiresAt": "2026-12-24T09:10:00.000Z"
  }
  ```
- **错误**：不存在返回 `404 handoff_invalid`；已过期或已使用返回 `410 handoff_expired` / `410 handoff_used`。

#### 3) 原子兑换：`POST /v1/auth/sso/handoff/redeem`
- **鉴权**：`auth: "none"`，`Cache-Control: no-store`，按 IP 限流。
- **请求体**：`{ "code": "<opaque>" }`
- **执行步骤**：
  1. 原子消费：`UPDATE amux.sso_flows SET consumed_at = now() WHERE exchange_code_hash = sha256(code) AND kind = 'handoff' AND consumed_at IS NULL AND expires_at > now() RETURNING *`。
     - 0 行返回则区分已消费（410 `handoff_used`）、已过期（410 `handoff_expired`）或无效（404 `handoff_invalid`）。
  2. 调用 `amux.ensure_handoff_identity(...)`（见 §1.4）得到 `userId`、`orgId`、`provisionedOrg`。
  3. 调用 `amux.sso_mint_session(userId)` 拿 `refresh_token`，向 Prod GoTrue `/auth/v1/token?grant_type=refresh_token` 换取完整 session。
  4. 返回完整 GoTrue Session（与 `/v1/auth/sso/exchange` 和 `/v1/auth/oauth/exchange` 结构完全一致）。

#### 4) 公开落地页：`GET /login/:code`
- 注册在非 `/v1` 路由（参考 `app.ts` 中 `/join/:token` 的注册方式），`Cache-Control: no-store`。
- 内部走只读预览逻辑，渲染轻 HTML：尝试自动唤起 `teamclu://login?code=...`、提供复制按钮与官方客户端下载链接；若过期/已用直接展示友好提示。

---

### 1.4 数据库扩展与 JIT 状态机

复用 [20261126120000_enterprise_sso.sql](file:///Volumes/openbeta/workspace/teamclaw-worktrees/task/belayo-prod-belayo-betly-saas-mono/services/supabase/migrations/20261126120000_enterprise_sso.sql) 已建好的表结构，只需一个增量 migration：

1. **表结构变更**：
   - `amux.sso_org_bindings`：更新 `provider` check 约束为 `('wecom', 'dingtalk', 'feishu', 'betly')`。
   - `amux.sso_flows`：
     - 更新 `kind` check 约束为 `('login', 'install', 'directory', 'handoff')`；
     - 新增 `payload jsonb` 列（仅 `kind = 'handoff'` 使用，存储 `{ tenant_id, tenant_name, subject, nickname, mobile, email, role }`）。
   - 权限保持不变：**全部 `service_role` only**，`anon` / `authenticated` 无任何权限。

2. **新增 RPC：`amux.ensure_handoff_identity(...)`**（`SECURITY DEFINER`，仅授 `service_role`）：
   - **Step 1：解析或 JIT 创建组织**
     - 查 `amux.sso_org_bindings` (`provider`, `tenant_id`)；
     - 若未命中：
       - 若 `p_role NOT IN ('owner', 'admin')` → `RAISE EXCEPTION ... USING ERRCODE = 'P0002'`（映射为 `org_not_connected`）；
       - 加事务级咨询锁 `pg_advisory_xact_lock(hashtextextended('sso-org:' || p_provider || ':' || p_tenant_id, 0))` 后重查一次（防并发双建）；
       - 仍未命中 → `INSERT INTO public.orgs (id, name, ...)`（`gen_random_uuid()`，由既有 trigger 自动执行 `amux.ensure_org_system_roles(org_id)` 创建 `owner`/`admin`/`member` 角色）；
       - `INSERT INTO amux.sso_org_bindings (provider, tenant_id, org_id, tenant_name)`；
       - 标记 `v_provisioned_org := true`。
   - **Step 2：解析或创建用户身份**
     - 加事务级咨询锁 `pg_advisory_xact_lock(hashtextextended('sso:' || p_provider || ':' || p_tenant_id || ':' || p_subject || ':' || v_org::text, 0))`；
     - 查 `amux.sso_identities JOIN public.users (deleted_at IS NULL)`：
       - **命中（包括 20 个老组织的存量员工）**：更新 `last_login_at`；若原 `public.users.mobile` 为空且 `p_mobile` 非空则补填（不覆盖已有值）；若 `p_role = 'owner'` 且尚无协作角色则可按需补齐；直接返回 `(user_id, org_id, false)`。
       - **未命中（首次登录的新员工或新 org 首个管理员）**：
         - `v_id := gen_random_uuid()`；
         - `v_admin_type := CASE WHEN v_provisioned_org OR p_role = 'owner' THEN 3 ELSE 2 END`；
         - 写 `auth.users`（`email = v_id::text || '@teamclu.' || p_provider`，`raw_app_meta_data = {"org_id": v_org, "sso_provider": p_provider}`）；
         - 写 `public.users`（`id = v_id, auth_user_id = v_id, org_id = v_org, admin_type = v_admin_type, nickname = p_nickname, mobile = coalesce(p_mobile, ''), email = coalesce(p_email, '')`）；
         - 若 `p_email` 非空，写 `public.email_users_links` 以便未来邮箱登录认回；
         - 写 `amux.sso_identities`；
         - 写 `amux.org_roles_users`（对应 `public.roles` 中本 org 的系统角色：`v_provisioned_org` 或 `p_role = 'owner'` → `'owner'`，`p_role = 'admin'` → `'admin'`，否则 `'member'`）。
         - 返回 `(v_id, v_org, v_provisioned_org)`。
   - **Step 3：客户端首次进入团队（零新增逻辑）**
     - 客户端拿到 GoTrue session 后走现有 `AuthGate` bootstrap：
       - 新开通 org 尚无团队 → 自动调用 `amux.ensure_org_public_team` 建出与 org 同名的默认 public 团队并进入；
       - 已有团队（含 20 个迁入的老 org 与新 org 的第 2 位员工）→ 直接进入已有团队或展示团队选择器。

### 1.5 安全边界与防坑清单

1. **短码零泄露**：32 字节 `crypto.randomBytes(32).toString("base64url")`，库中仅存 SHA-256 hash；TTL 固定 180 秒；日志与 Sentry 严禁打印 `code`。
2. **原子防重放**：`redeem` 用单条 `UPDATE ... WHERE consumed_at IS NULL AND expires_at > now() RETURNING *` 保证并发请求只有 1 次成功。
3. **防 Login CSRF（遵守 SEC-3）**：
   - OS deep link（`teamclu://login?code=...`）到达时**不自动兑换**，等待窗口聚焦后先调 `preview` 弹出确认框：*“确认以「{displayName}（{orgName}）」登录 TeamClu？”*；
   - 若客户端**已登录其他账号**，无论是 deep link 还是粘贴，均弹明确切换确认：*“当前已登录 {currentUser}，是否退出并切换为「{displayName}（{orgName}）」？”*；
   - 若客户端**未登录且用户手动粘贴**进引导页输入框，视为显式意图直接兑换。
4. **越权兜底**：Betly 侧签发前必须验证当前登录会话有效且 `admin_type >= 2`（拒绝会员卡 `admin_type = 1`），且 `tenantId` 必须取自服务端会话而非前端入参。
5. **非绑定老账号隔离**：`amux.sso_mint_session` 仅允许为 `amux.sso_identities` 中登记的账号签发会话，且拒绝 `support` 账号，保持现有最小权限不变式。

---

## 2. 客户端集成设计

### 2.1 桌面端（`packages/app/`）

1. **链接解析模块 `packages/app/src/lib/auth/login-link.ts`**：
   - `parseLoginLink(raw: string): { code: string; cloudApiUrl: string | null } | null`
   - 支持：
     - `teamclu://login?code=<code>[&cloud_api_url=<url>]`（OS deep link 仅认 `appScheme`；粘贴场景与 `join-link.ts` 一致）
     - `https://<host>/login/<code>`（取 `origin` 作为 `cloudApiUrl`）
2. **引导页输入框（[DesktopOnboarding.tsx](file:///Volumes/openbeta/workspace/teamclaw-worktrees/task/belayo-prod-belayo-betly-saas-mono/packages/app/src/components/auth/DesktopOnboarding.tsx) `InviteStep`）**：
   - 调整占位符文案，让用户知道既可粘贴邀请链接也可粘贴登录链接；
   - `submit()` 中在 `parseJoinLink` 之前增加 `parseLoginLink(raw)` 分支：
     - 若带 `cloudApiUrl` 且与当前配置不同 → 复用 `probe.verifyAndApply(cloudApiUrl)`；
     - 调用 `authStore.signInWithHandoffCode(code)` → 调 `POST /v1/auth/sso/handoff/redeem` → 写入 session → `AuthGate` 自动接管进入团队；
     - 失败时展示清晰内联错误（链接已过期 / 已被使用 / 组织未开通）。
3. **Deep Link 监听与确认框（[App.tsx](file:///Volumes/openbeta/workspace/teamclaw-worktrees/task/belayo-prod-belayo-betly-saas-mono/packages/app/src/App.tsx)）**：
   - 在现有 `getCurrent` / `onOpenUrl` 监听中优先识别 `parseLoginLink(raw)`；
   - 遵循 SEC-3：调用 `whenDocumentFocused(() => requestLoginLinkConfirmation(link))`；
   - 新增 `LoginLinkConfirmDialog`（挂载在根部，与 `InviteLinkConfirmDialog` 并列）：打开时拉取 `GET /v1/auth/sso/handoff/preview`，展示组织名、用户昵称、以及（若已登录）当前账号切换警告；用户点确认后调用 `signInWithHandoffCode(code)`（若已登录先清旧会话与当前团队状态，再写入新会话并刷新 daemon 绑定）。

### 2.2 iOS（`apps/ios/`）

- `AMUXCore`：新增 `LoginLinkURL.parse(_ raw: String)` + `AuthHTTP` 的 `previewLoginHandoff` / `redeemLoginHandoff`；
- [InviteJoinSheet.swift](file:///Volumes/openbeta/workspace/teamclaw-worktrees/task/belayo-prod-belayo-betly-saas-mono/apps/ios/AMUXApp/InviteJoinSheet.swift)：粘贴提交时优先识别 `LoginLinkURL.parse(raw)` 直接兑换登录；
- `AMUXApp.swift`：处理 `teamclu://login?code=...` deep link（与 Universal Link `https://api.teamclu.cn/login/<code>` 若已配置 AASA），弹确认 Sheet 后兑换。

---

## 3. 20 个存量 Belayo 组织完整迁移设计

### 3.1 总体原则

- **精准白名单抽取**：以人工确认的 ~20 个 `target_org_ids` 为根，按外键闭环导出所有 TeamClu 数据，**绝对不导入 `saas-mono` 的业务表和 `admin_type = 1` 会员卡**。
- **100% 保留 UUID**：保留 `org.id`、`team.id`、`auth.users.id`、`public.users.id`、`actor.id`、`session.id`、`app.id` 等全部主键，确保所有跨表引用、OSS 路径和历史关系零断裂。
- **预填 SSO 映射实现老用户无感承接**：迁移脚本自动为这 20 个 org 写入 `amux.sso_org_bindings`（`tenant_id = org.id, org_id = org.id`）以及为所有存量真人员工写入 `amux.sso_identities`（`tenant_id = org.id, subject = user.id, org_id = org.id, user_id = user.id`）。老员工切流后在 Betly Portal 点链接即回到自己原账号。
- **Apps 零停机接管**：所有迁入的 `amux.apps` 写入 `infra_profile = 'belayo'`，Prod 配置 `APPS_INFRA_PROFILES["belayo"]` 与兼容的 `APPS_FC_ORIGIN_KEYRING`，原阿里云账号里的运行态 App 迁移日零停机。

### 3.2 数据库迁移表清单（按 FK 拓扑顺序）

| 分组 | 表清单 | 筛选规则 / 特殊处理 |
|---|---|---|
| **G0 租户与账号底座** | `public.orgs`<br>`auth.users`<br>`public.users`<br>`public.email_users_links`<br>`public.roles`<br>`amux.org_roles_users` | • `public.orgs`: `id = ANY(target_org_ids)`<br>• `public.users`: `org_id = ANY(target_org_ids)` **AND**（`admin_type >= 2` OR `id IN (目标 org 的 amux.actors.user_id)`），过滤 `admin_type = 1` 会员卡<br>• `auth.users`: 仅上述 `public.users.auth_user_id` ∪ 目标 org 的 `amux.actors.user_id`（含 agent daemon 账号）∪ `amux.apps.created_by_user_id`<br>• `public.roles`: 仅 `org_id = ANY(target_org_ids)`（如 Prod 侧 trigger 为新插 org 自动生成系统角色，需禁用/避让或先插 org 后按 `(org_id, code)` 对齐 `role_id`！）<br>• `amux.org_roles_users`: `org_id = ANY(target_org_ids)` |
| **G1 SSO 预绑定** | `amux.sso_org_bindings`<br>`amux.sso_identities` | • 脚本按 G0 数据生成：`provider = 'betly'`，20 条 org binding + 所有存量真人员工的 identity 映射 |
| **G2 团队与成员** | `amux.teams`<br>`amux.team_roles`<br>`amux.team_workspace_config`<br>`amux.actors`<br>`amux.members`<br>`amux.agents`<br>`amux.agent_runtimes`<br>`amux.team_members`<br>`amux.team_member_roles`<br>`amux.agent_member_access`<br>`amux.workspaces` | • 全部按 `team_id IN (SELECT id FROM amux.teams WHERE oid = ANY(target_org_ids))` 过滤 |
| **G3 协作与会话** | `amux.ideas`<br>`amux.idea_activities`<br>`amux.idea_likes`<br>`amux.sessions`<br>`amux.session_participants`<br>`amux.session_read_markers`<br>`amux.session_mutes`<br>`amux.messages`<br>`amux.shortcuts`<br>`amux.notification_prefs`<br>`amux.team_invites`<br>`amux.team_join_links` | • 按目标 `team_id` / `session_id` / `idea_id` / `actor_id` 过滤 |
| **G4 知识库与 Wiki** | `amux.amuxc_blobs`<br>`amux.amuxc_files`<br>`amux.amuxc_file_versions`<br>`amux.amuxc_path_acl`<br>`amux.amuxc_path_acl_grants`<br>`amux.amuxc_path_acl_role_grants`<br>`amux.wiki_maintainer_configs`<br>`amux.wiki_maintainer_checkpoints`<br>`amux.wiki_maintainer_state`<br>`amux.wiki_maintainer_uploads` | • 按目标 `team_id` 过滤；`amuxc_blobs` 按目标 `amuxc_file_versions` 引用过滤 |
| **G5 Skills / MCP / 额度** | `amux.team_skills`<br>`amux.team_skill_versions`<br>`amux.team_skill_installs`<br>`amux.team_mcp_servers`<br>`amux.team_mcp_installs`<br>`amux.team_env_secrets`<br>`amux.team_capability_packs`<br>`amux.team_capability_pack_skills`<br>`amux.team_capability_pack_connectors`<br>`amux.team_capability_pack_installs`<br>`amux.team_credit_balance`<br>`amux.team_credit_settings`<br>`amux.member_credit_quota`<br>`amux.credit_ledger`<br>`amux.ai_usage_logs` | • **⚠️ `amux.team_env_secrets` 含加密密文**：若 Belayo 与 Prod 的 `APP_SECRETS_ENCRYPTION_KEY` 不同，抽数导入阶段必须解密并用 Prod 密钥重加密！ |
| **G6 Apps 平台** | `amux.apps`<br>`amux.app_member_access`<br>`amux.app_links`<br>`amux.app_grants`<br>`amux.app_delegations`<br>`amux.app_forge_repos`<br>`amux.app_env_vars`<br>`amux.app_secrets`<br>`amux.app_cron_jobs`<br>`amux.app_cron_runs`<br>`amux.app_agent_sessions`<br>`amux.app_actions`<br>`amux.app_lifecycle_operations` | • **`amux.apps.infra_profile` 置为 `'belayo'`**<br>• **⚠️ `amux.app_secrets`（及加密的 `app_env_vars`）须检查 `APP_SECRETS_ENCRYPTION_KEY` 并重加密**<br>• `amux.app_lifecycle_operations.snapshot` 若无 `infraProfile` 补写 `"belayo"` |
| **明确不迁（跳过）** | `client_presence`、`device_push_tokens`、`live_activity_tokens`、`push_idempotency`、`amuxc_upload_sessions`、`credit_reservation`、`deployment_settings`、`sso_flows`、`sso_suite_tickets`、`support_*`、`actor_client_versions`、`amuxc_access_log`、`guest_device_teams` | 运行态/瞬态或环境级数据，切流后自动重建。 |

> **关键坑点检查清单（迁移前必须逐项验证）**：
> 1. **`public.orgs` insert trigger**：Prod 上插 `public.orgs` 会触发 `ensure_org_system_roles` 自动生成新的 `public.roles` 行。迁移脚本必须在插入 `public.orgs` 前设置 `session_replication_role = 'replica'`（或在同事务内处理角色 ID 映射），避免新生成的 `role_id` 与导入的 `public.roles` / `amux.org_roles_users` / `amux.amuxc_path_acl_role_grants` 冲突！
> 2. **唯一约束冲突预检**：迁移前在 Belayo vs Prod 交叉比对：
>    - `auth.users.email`（特别是同手机号/同邮箱用户是否已在 Prod 注册过）；
>    - `amux.teams.slug`；
>    - `amux.apps.slug`、`amux.apps.app_code`、`amux.apps.custom_domain`。
> 3. **加密密钥差异**：
>    - `APP_SECRETS_ENCRYPTION_KEY`：校验 Belayo 与 Prod 是否一致；不同则对 `amux.app_secrets`、`amux.app_env_vars`、`amux.team_env_secrets` 执行离线重加密。
>    - `APPS_FC_ORIGIN_KEYRING`：将 Belayo 当前活跃的 origin key 版本以历史版本形式加入 Prod keyring，保证存量已部署的 FC 函数无需重新部署即可继续通过网关鉴权。
> 4. **OSS 对象同步**：使用 `ossutil sync` 将 Belayo 的附件、知识库 blobs、team skills、`team-blobs` 桶中属于目标 20 个 `team_id`/`org_id` 前缀的对象同步到 Prod 对应桶（先全量同步，切流窗口做一次增量同步）。
> 5. **Gitea（如目标组织仍有依赖）**：按 `app-platform-p3-retire-legacy` 现状核实 20 个组织是否有仍在用 Belayo Gitea 仓库的 App，若有则一并同步或切到无 Gitea 的本地构建部署模式。
> 6. **域名与入口切流**：
>    - `*.apps.mx5.cn` 通配域名与存量 App 自定义域名：在杭州 Prod 网关侧补齐对应证书/Ingress（或保留过渡反代指向 Prod Cloud API），切流后客户终端访问旧 App URL 零中断。
>    - `teamclaw-api.ucar.cc`：全量迁移完成后先切至静态/轻响应迁移提示（引导下载官方 TeamClu 并从 Betly 后台登录），观察期结束后彻底下线。

### 3.3 本地客户端换装 & `amuxd` 迁移方案

旧白标客户端（`betly` / `teamclaw`）本地状态在 `~/.amuxd-<brand>` 和 `~/.<brand>`，官方 TeamClu 使用 `~/.amuxd` 和 `~/.teamclu`（[storage_namespace.rs](file:///Volumes/openbeta/workspace/teamclaw-worktrees/task/belayo-prod-belayo-betly-saas-mono/crates/teamclu-runtime-env/src/storage_namespace.rs#L1-L8)）。且换库后旧 `amuxd` 持有的 Belayo `refresh_token` 会失效。

针对 ~20 个组织的务实方案：
1. **准备一键迁移脚本（macOS / Windows）**（给跑了本地 Agent / 飞书微信通道 / Cron 的客户）：
   - 停止旧白标 `amuxd` 服务；
   - 将 `~/.amuxd-<old>/teams/<teamId>/` 下的工作区映射、channel 配置（飞书/企微/微信机器人等）、cron 定义、`mcp.json` 拷贝到 `~/.amuxd/`（备份原目录，不覆盖已有官方配置）；
   - 将服务器地址改写为 `https://api.teamclu.cn` / `wss://mqtt.teamclu.cn/mqtt`。
2. **Agent 重新认证**：
   - 客户端换装官方 TeamClu 并通过 Betly 登录链接进入原团队后，若本机有已绑定的 Agent，引导执行一次 `amuxd` 重连（或在团队设置中重新认领/刷新 Agent 凭证）；
   - **可选优化（预演时验证）**：若确认 Belayo 与 Prod 的 GoTrue schema 与 `auth.sessions`/`auth.refresh_tokens` 兼容，可评估仅对 Agent 账号一并迁移有效 session，减少人工重绑；若不兼容或有风险，统一走重连脚本更稳妥。

---

## 4. 非目标（本期不做）

- 不在官方 TeamClu 登录页添加 “Betly 登录” 按钮或 WebSSO 弹窗；
- 不在本期搬迁 Belayo 存量 Apps 所在的阿里云账号（保留在 `infra_profile = 'belayo'`，后续按需单独迁移）；
- 不实现反向免登 Betly Admin Portal（`admin-sso-inject` / `web-handoff` 随白标端退役，若后续有需求另走 Betly OAuth 票据）；
- 不在 Prod 强行同步开通个人微信开放平台登录或短信登录（可作为独立产品需求后续推进）。

---

## 5. 风险登记

| 风险 | 级别 | 缓解措施 |
|---|---|---|
| 迁移漏表或 trigger 改写 `role_id` 导致文档 ACL / 权限丢失 | 🔴 高 | 预检脚本逐表盘点行数；导入阶段使用 `session_replication_role = 'replica'` + 事后外键与权限冒烟核验 |
| `APP_SECRETS_ENCRYPTION_KEY` 不一致导致迁入的 App secrets / team env secrets 解密失败 | 🔴 高 | 预检脚本实测解密样本；密钥不同则强制执行离线重加密并抽样验证 |
| 存量 `auth.users.email` 与 Prod 现有账号碰撞 | 🟡 中 | 预检脚本全量比对；碰撞账号单独制定合并映射表（重映射 `user_id` 或保留独立 SSO 身份） |
| 恶意网页利用 `teamclu://login?code=...` 做 Login CSRF | 🟡 中 | OS deep link 强制聚焦弹窗确认（展示 orgName + displayName），不静默登录 |
| 客户换装官方端后本地 Agent / Channel 失联 | 🟡 中 | 20 个组织分批白手套迁移，先拿 1–2 个试点组织跑通本地迁移脚本与重连流程 |
