# Belayo 迁移至杭州 Prod & Partner Login Handoff 实施计划

- **Date**: 2026-12-24
- **Design Spec**: [2026-12-24-belayo-to-prod-migration-and-partner-handoff-design.md](../specs/2026-12-24-belayo-to-prod-migration-and-partner-handoff-design.md)
- **分支策略**：在任务分支开发，按 Phase 拆 PR 合入 `dev` → 发布 PR 进 `main`；杭州 Prod 数据库变更严格走 `teamclu-k8s` ACK `db-migrations` Job（preflight → apply）。

---

## 总体阶段与里程碑

```
Phase 1 (Prod 服务端: DB + OpenAPI + FC)
   │
   ├──▶ Phase 2 (客户端: Desktop + iOS)
   │
   └──▶ Phase 3 (Betly Portal 接入, saas-mono 仓库)
             │
             ▼
Phase 4 (20 组织迁移工具 + 预检 + 试点演练)
             │
             ▼
Phase 5 (分批正式切流 + 观测 + 下线 Belayo)
```

---

## Phase 1：Partner Login Handoff 服务端（DB + OpenAPI + Cloud API）

### 1.1 OpenAPI 契约（先改文档，遵循 `AGENTS.md §7`）
- **文件**：`docs/openapi/teamclu-api.v1.yaml`
- **新增端点**：
  - `POST /v1/auth/sso/{provider}/handoff`（S2S 签发）
  - `GET /v1/auth/sso/handoff/preview`（只读预览）
  - `POST /v1/auth/sso/handoff/redeem`（原子兑换，返回 GoTrue Session）

### 1.2 数据库迁移与 pgTAP 测试
- **新增 Migration**：`services/supabase/migrations/<timestamp>_partner_login_handoff.sql`
  1. 更新 `amux.sso_org_bindings` 的 `provider` CHECK 约束，新增 `'betly'`。
  2. 更新 `amux.sso_flows` 的 `kind` CHECK 约束，新增 `'handoff'`；新增 `payload jsonb` 列。
  3. 新增 `amux.ensure_handoff_identity(p_provider text, p_tenant_id text, p_tenant_name text, p_subject text, p_role text, p_nickname text, p_mobile text default null, p_email text default null) returns table(user_id uuid, org_id uuid, provisioned_org boolean)`（`SECURITY DEFINER`，仅授 `service_role`）：
     - 未绑定 + `member` → `P0002`；
     - 未绑定 + `owner`/`admin` → 咨询锁 + 建 `public.orgs` + 写 `amux.sso_org_bindings` + 建账号（`admin_type = 3`）+ 授 `owner` 系统协作角色；
     - 已绑定 + 已有 `sso_identities` → 更新 `last_login_at`（补空 `mobile`）直接返回原账号；
     - 已绑定 + 新成员 → 建账号（`admin_type = 2` 或 `owner` 对应 `3`）+ 写 `sso_identities` + 授对应协作角色（`amux.org_roles_users`）。
- **新增 pgTAP 测试**：`services/supabase/tests/065_partner_login_handoff.sql`
  - 覆盖用例：
    1. 未绑定 org，普通 `member` 调用抛 `P0002`；
    2. 未绑定 org，`owner`/`admin` 首次调用自动建 `public.orgs`、`sso_org_bindings`、`auth.users`、`public.users(admin_type=3)`、`amux.org_roles_users(owner)` 并返回 `provisioned_org = true`；
    3. 同一 org 第二个 `member` 调用命中已有 binding，建 `admin_type = 2` 账号并授 `member` 角色；
    4. 老用户（已预填 `sso_org_bindings` + `sso_identities`）调用返回原 `user_id`，不新建重复账号；
    5. `amux.sso_mint_session` 可为上述账号签发 refresh token，且拒绝未登记账号；
    6. `anon`/`authenticated` 无法访问新增 RPC 与列。

### 1.3 Cloud API（`services/fc/`）
- **新增/修改文件**：
  - `services/fc/src/lib/sso/from-env.ts`：解析 `SSO_HANDOFF_PARTNER_SECRETS`（JSON 格式 `{"betly": ["secret_v2", "secret_v1"]}`）；即使 `WECOM_SUITE_ID` 未设置，只要配置了 handoff secrets 也要初始化 `SsoService`。
  - `services/fc/src/lib/sso/supabase-store.ts`：新增 `createHandoffFlow`、`previewHandoffFlow`、`consumeHandoffCode`、`ensureHandoffIdentity`。
  - `services/fc/src/lib/sso/sso-service.ts`：实现 `createHandoff`（S2S 验密 + 限流 + 未绑定 member Fail Fast）、`previewHandoff`、`redeemHandoff`（原子消费 + 调 `ensureHandoffIdentity` + `mintSession` + GoTrue refresh）。
  - `services/fc/src/lib/routes/sso.ts`：注册 3 个 `/v1/auth/sso/...` 路由。
  - `services/fc/src/lib/login-handoff-page.ts` & `services/fc/src/app.ts`：注册公开落地页 `GET /login/:code`（`Cache-Control: no-store`，展示唤起/复制/下载，不消费 `code`）。
  - 环境变量清单同步：`deploy/belayo/cloud-api.env.keys` 与 `deploy/self-host/` allowlist 同步加入 `SSO_HANDOFF_PARTNER_SECRETS`（满足 env-parity CI 守卫）。
- **单元测试 & 契约测试**：`services/fc/test/sso-handoff.test.ts`
  - 覆盖：S2S 鉴权失败（401）、密钥轮换双密钥均通过、未绑定 member 签发即 403、并发两次 redeem 仅一次成功、过期/已用返回 410、preview 不消费 code、`/login/:code` HTML 转义与 `no-store`。

### Phase 1 验收门禁
- `pnpm --filter fc typecheck` + FC 单测全绿；
- pgTAP `065_partner_login_handoff.sql` 全绿；
- 本地/self-host 实测：curl 模拟 Betly 签发 → preview → redeem → 拿到有效 GoTrue JWT 并调 `/v1/teams/bootstrap` 成功建出与 org 同名的默认团队。

---

## Phase 2：TeamClu 官方客户端支持（Desktop + iOS）

### 2.1 Desktop（`packages/app/`）
- **新增**：
  - `packages/app/src/lib/auth/login-link.ts`：`parseLoginLink`、`previewLoginHandoff`、`redeemLoginHandoff`（走 `getBackend().auth` Cloud API 边界，不直连 Supabase）；
  - `packages/app/src/lib/auth/login-link-confirmation.ts`：确认弹窗状态机（对齐 `invite-link-confirmation.ts`）；
  - `packages/app/src/components/auth/LoginLinkConfirmDialog.tsx`：Editorial Calm 风格弹窗，拉取 `preview` 展示组织名、用户昵称、首次开通提示、以及已登录态的账号切换警告。
- **修改**：
  - `packages/app/src/lib/backend/types.ts` & `packages/app/src/lib/backend/cloud-api/auth.ts`：补齐 `previewLoginHandoff` / `redeemLoginHandoff`；
  - `packages/app/src/stores/auth-store.ts`：新增 `signInWithHandoffCode(code, { switchAccount })`（切号时先安全清理旧会话与 `currentTeam`）；
  - `packages/app/src/components/auth/DesktopOnboarding.tsx`：`InviteStep` 支持直接粘贴登录链接（`teamclu://login?code=...` 或 `https://.../login/...`），携带 `cloud_api_url` 时先 probe；
  - `packages/app/src/App.tsx`：在 deep link 监听中优先分发 `parseLoginLink` → `whenDocumentFocused(() => requestLoginLinkConfirmation(link))`，并挂载 `LoginLinkConfirmDialog`；
  - 多语言文案补齐（满足 `i18n-parity` 测试）。
- **测试**：`login-link.test.ts`、`DesktopOnboarding.test.tsx`、`LoginLinkConfirmDialog.test.tsx`。

### 2.2 iOS（`apps/ios/`）
- `AMUXCore`：新增 `LoginLinkURL` 解析 + `AuthHTTP` 预览/兑换方法 + `AppOnboardingCoordinator.redeemLoginHandoff(code:cloudAPIURL:)`；
- `apps/ios/AMUXApp/InviteJoinSheet.swift`：粘贴输入框支持登录链接，兑换成功后直接进入 `.ready`；
- `apps/ios/AMUXApp/AMUXApp.swift`：监听 `teamclu://login?code=...` 弹确认 Sheet；
- 补充 `AMUXCoreTests` 单元测试。

### Phase 2 验收门禁
- `pnpm typecheck`、`pnpm test:unit`、`pnpm lint` 全绿；
- iOS `swift test` + `xcodebuild` 通过；
- 桌面端实测：
  1. 未登录状态点击 `teamclu://login?code=...` → 弹窗确认 → 登录进入原组织/新开通组织；
  2. 未登录状态在引导页输入框粘贴链接 → 直接登录；
  3. 已登录账号 A 点击账号 B 的登录链接 → 弹窗明确提示切换 → 确认后干净切到 B。

---

## Phase 3：Betly Admin Portal 集成（`saas-mono` 仓库）

1. **后端配置与签发接口**：
   - 在 `saas-mono` 后端配置 `TEAMCLU_CLOUD_API_URL=https://api.teamclu.cn` 与 `TEAMCLU_HANDOFF_SECRET`（与 Prod `SSO_HANDOFF_PARTNER_SECRETS.betly` 一致）；
   - 新增登录态接口（如 `POST /api/admin/teamclu/login-link`）：
     - 校验当前用户会话有效且 `admin_type >= 2`；
     - 从服务端会话读取 `org_id`、`org_name`、`user_id`、`nickname`、`mobile`、`email` 及组织角色映射（Betly 老板/超管 → `owner`，管理员 → `admin`，普通员工 → `member`）；
     - 调 Prod `POST /v1/auth/sso/betly/handoff` 并原样透传友好错误（`org_not_connected` → 前端提示“请由组织管理员首次开启”）。
2. **前端入口 UI**：
   - 在 Betly Portal 侧边栏 / 顶部工具栏放「打开 TeamClu」入口：
     - 点击后请求签发接口，展示轻弹窗：
       - 主按钮「立即打开 TeamClu」（触发 `deeplink`）；
       - 次按钮「复制登录链接」（复制 `webUrl` 或 `deeplink`，提示可粘贴到 TeamClu 引导页输入框）；
       - 附带二维码（编码 `webUrl` / `deeplink` 供手机扫码）与 3 分钟倒计时提示 + **“此链接代表您的个人登录凭证，请勿转发他人”** 安全警示；
       - 过期后可一键「重新生成」。

---

## Phase 4：20 个组织迁移工具、预检与试点演练

### 4.1 迁移脚本套件（存放在受控运维目录 / 私有脚本，不入库生产数据）
1. **预检脚本 `01-precheck.sql` / `precheck.ts`**：
   - 核对 Belayo 与 Prod 两库 `_selfhost.schema_migrations` 与所有目标表列定义差集；
   - 统计 20 个 `target_org_ids` 在各分组（G0–G6）的精确行数，确认无 `admin_type = 1` 会员混入；
   - 唯一键冲突扫描：`auth.users.email`、`amux.teams.slug`、`amux.apps.slug`、`amux.apps.app_code`、`amux.apps.custom_domain`；
   - 密钥检查：对比 Belayo 与 Prod 的 `APP_SECRETS_ENCRYPTION_KEY`、`APPS_FC_ORIGIN_KEYRING`，盘点需要重加密的 `app_secrets` / `app_env_vars` / `team_env_secrets` 行数；
   - 检查是否存在未迁移完的 Belayo Gitea 仓库依赖或待处理 `app_lifecycle_operations`。
2. **抽数与转换脚本 `02-export-and-transform.ts`**：
   - 按 `target_org_ids` 只读导出 G0–G6 数据（保留全部 UUID）；
   - 自动转换：
     - 若加密密钥不同，离线解密并用 Prod `APP_SECRETS_ENCRYPTION_KEY` 重加密密文字段；
     - 为所有迁入的 `amux.apps` 写入 `infra_profile = 'belayo'`；
     - 自动生成 G1 数据：`amux.sso_org_bindings`（20 条）与 `amux.sso_identities`（所有存量真人员工）。
3. **导入与核验脚本 `03-import-and-verify.sql`**：
   - 单事务执行（或按组原子导入），导入期间 `SET LOCAL session_replication_role = 'replica'` 防止 `public.orgs` trigger 重复生成冲突角色；
   - 事后校验：逐表行数对账、关键外键完整性检查、抽样测试 `amux.ensure_handoff_identity` 返回老 `user_id` 而非新建、抽样校验密文可正常解密。
4. **OSS 同步脚本 `04-sync-oss.sh`**：
   - 按目标 20 个 `team_id`/`org_id` 前缀用 `ossutil sync` 将附件、知识库 blobs、team skills、`team-blobs` 同步至 Prod OSS（支持切流前预同步 + 停机窗口增量追平）。
5. **本地 `amuxd` 换装迁移脚本 `05-migrate-local-amuxd.{sh,ps1}`**：
   - 停旧白标 `amuxd` → 备份并迁移 `~/.amuxd-<old>/teams/<teamId>/`（工作区配置、飞书/企微/微信通道配置、Cron、`mcp.json`）至 `~/.amuxd/` → 改写云端地址为 `https://api.teamclu.cn` / `wss://mqtt.teamclu.cn/mqtt`。

### 4.2 杭州 Prod 前置基建准备（走 `teamclu-k8s` GitOps）
1. 按 [hangzhou-production.md](../release/hangzhou-production.md) 执行 Phase 1 migration（preflight Job → apply Job → DBA 核验 ledger）；
2. 在 Hangzhou Prod Cloud API Secret 中配置：
   - `SSO_HANDOFF_PARTNER_SECRETS`（配置 `betly` 密钥）；
   - `APPS_INFRA_PROFILES`（新增 `"belayo"` profile，指向原阿里云账号的 FC / OSS / SLS / App DB）；
   - `APPS_FC_ORIGIN_KEYRING`（追加 Belayo 当前活跃 key 版本，兼容存量 FC 函数无感鉴权）；
3. 发布带 Phase 1 代码的 Prod Cloud API 镜像并确认 `Synced` + `Healthy`；
4. 发布带 Phase 2 代码的官方 TeamClu 桌面端与 iOS 版本。

### 4.3 试点演练（1–2 个内部 / 种子组织）
- 选 1–2 个测试/内部组织走完 **完整闭环**：
  1. 跑通预检 + 抽数 + 密文重加密 + 导入 + OSS 同步；
  2. 在 Betly Portal 点「打开 TeamClu」→ 唤起官方 TeamClu（及粘贴输入框）→ 验证**老账号直接回到原团队**，历史会话、知识库、Skills、已部署 App 全部正常；
  3. 找一个**未用过 TeamClu 的 Betly 测试 org**：先用普通员工点（验证被拒并提示联系管理员）→ 再用管理员点（验证自动建 org + 默认团队）→ 再用普通员工点（验证自动加入同一团队）；
  4. 实测本地 `amuxd` 迁移脚本与 Agent 重连、以及通过 Prod 触发一次 `infra_profile='belayo'` App 的只读/重部署/日志查询。

---

## Phase 5：分批正式切流与 Belayo 退役

### 5.1 分批切流窗口（每批 30 分钟内完成）
- **Batch 1（试点：2–3 个真实客户组织）** → 观测 24–48 小时无客诉；
- **Batch 2（剩余 ~17 个组织，可拆 1–2 批）**。

每批标准动作（Runbook）：
1. **T-24h**：跑预检脚本 + OSS 预同步 + 提前通知本批客户切流时间窗口及官方 TeamClu 下载链接；
2. **T-0（窗口开始）**：
   - 冻结本批组织在 Belayo 侧写入（或短停 Belayo Cloud API 入口针对目标 org 的写操作 / 统一维护窗口）；
   - 执行增量 OSS 同步 + 最终抽数与导入 + 自动校验脚本；
   - Betly Portal 对本批 org 打开指向 `api.teamclu.cn` 的「打开 TeamClu」入口；
3. **T+15m（验收）**：
   - 抽样验证团队列表、历史会话、知识库下载、Apps 网页访问与自定义域名；
   - 协助有本地 `amuxd` 的客户跑迁移脚本并确认 Agent 重新上线。

### 5.2 域名切流与 Belayo 下线
1. **App 域名切流**：将 `*.apps.mx5.cn` 通配域名与存量 App 自定义域名入口切至杭州 Prod 网关（验证 HTTPS 证书与登录墙正常）；
2. **旧 API 入口软退役**：所有 20 个组织切完后，`teamclaw-api.ucar.cc` 不再提供业务写服务，保留清晰的迁移公告提示（引导升级官方 TeamClu）；
3. **静默观察期（7–14 天）**：监控 Prod 错误率、App 网关日志、旧 `teamclaw-api.ucar.cc` 残余流量归零；
4. **彻底下线与清理**：
   - 对 Belayo `amux.*` 做最终冷备份归档；
   - 下线 Belayo Dokploy 的 Cloud API / AI Gateway / Cron / EMQX / Registry / Gitea；
   - 清理 `.github/workflows/belayo-*.yml` 与 `deploy/belayo/`（或在确认无回滚需求后归档）。

---

## 回滚策略

- **Phase 1–3（功能上线）**：纯增量代码与表结构，回滚只需回退 Cloud API 镜像或关闭 Betly Portal 入口按钮，不影响现有线上业务。
- **Phase 4–5（单批组织切流）**：迁移为**只读抽取、原库不删数据**；若某批切流后 30 分钟内发现阻断问题，只需将 Betly Portal 入口切回旧状态并引导客户暂用旧端，修复后重新增量同步即可，零数据丢失风险。
