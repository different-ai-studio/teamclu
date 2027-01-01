# Belayo → Hangzhou Prod 迁移工具套件（~20 个组织）

配合 [设计 Spec](../../docs/specs/2026-12-24-belayo-to-prod-migration-and-partner-handoff-design.md) 与 [实施计划](../../docs/plans/2026-12-24-belayo-to-prod-migration-and-partner-handoff-plan.md) 使用。

> **安全铁律**
> - **绝不提交生产数据或 `orgs.txt` 到 Git**：所有 org UUID 列表与导出 bundle 均放在仓库外的受控目录（如 `/tmp/belayo-migration/`）。
> - 所有导入与 OSS 同步脚本默认走 **`--dry-run`**，确认输出零 blocker 后再显式传 `--apply`。

---

## 前置条件

1. 杭州 Prod 已通过 `teamclu-k8s` ACK `db-migrations` Job 应用 `20261224120000_partner_login_handoff.sql`（以及 `20261206100000_app_infra_profile.sql`）。
2. 杭州 Prod Cloud API Secret 已配置：
   - `SSO_HANDOFF_PARTNER_SECRETS`（包含 `"betly"` 密钥）；
   - `APPS_INFRA_PROFILES`（新增 `"belayo"` profile 指向原阿里云账号）；
   - `APPS_FC_ORIGIN_KEYRING`（保留 Belayo 活跃 origin key 版本，保证存量 FC 函数零停机验签）。
3. 运维机已安装：`node >= 20`、`psql`、`ossutil`（如同步 OSS）。
4. 准备一个本地白名单文件（仓库外），每行一个目标 `org_id`（支持 `#` 注释）：
   ```text
   # Batch 1 pilot orgs
   00000000-0000-4000-8000-000000000001
   ```

---

## 标准执行步骤（每批 ≤ 30 分钟）

### Step 1：只读预检（不改任何库）

**1a. 仅连接 Belayo 摸底并自动生成目标组织白名单（无需私网 Prod 隧道）：**

```bash
BELAYO_DATABASE_URL="postgres://..." \
BELAYO_APP_SECRETS_KEY="<optional-belayo-base64-key>" \
node scripts/belayo-to-prod/01-precheck.mjs \
  --belayo-only \
  --discover-orgs \
  --write-orgs-file /tmp/belayo-orgs.txt
```

**1b. 切流前双库完整预检（含 Prod schema 与跨库唯一键冲突扫描）：**

```bash
BELAYO_DATABASE_URL="postgres://..." \
PROD_DATABASE_URL="postgres://..." \
BELAYO_APP_SECRETS_KEY="<belayo-base64-key>" \
node scripts/belayo-to-prod/01-precheck.mjs \
  --orgs-file /tmp/belayo-orgs.txt \
  --show-conflicts
```

确认退出码为 `0`（0 blockers）：
- 所有 Belayo `amux.*` 表均在 `MIGRATION_TABLES` 或 `SKIPPED_AMUX_TABLES` 中；
- 唯一键（`orgs.id`、`auth.users.email`、`teams.slug`、`apps.slug`、`apps.app_code`、`apps.custom_domain`）零冲突；
- 所有 `amux.app_secrets` 和 `amux.app_env_vars (is_secret=true)` 均可用 `BELAYO_APP_SECRETS_KEY` 正常解密。

### Step 2：只读抽数 + 密文重加密 + 生成 SSO 预绑定

```bash
BELAYO_DATABASE_URL="postgres://..." \
BELAYO_APP_SECRETS_KEY="<belayo-base64-key>" \
PROD_APP_SECRETS_KEY="<prod-base64-key>" \
node scripts/belayo-to-prod/02-export-and-transform.mjs \
  --orgs-file /tmp/batch1-orgs.txt \
  --out-dir /tmp/belayo-bundle-batch1 \
  --infra-profile belayo
```

自动完成：
- 按 FK 拓扑序抽取 G0–G6，**100% 保留 UUID**，自动过滤 `saas-mono` 的 `admin_type = 1` 会员卡；
- 自动将 `amux.apps.infra_profile` 设为 `'belayo'`（并回填 `app_lifecycle_operations.snapshot.infraProfile`）；
- 若两环境 `APP_SECRETS_ENCRYPTION_KEY` 不同，自动重加密 `app_secrets`（AAD=`kind`）和 `app_env_vars`（AAD=`env:<key>`）；
- 合成 G1：`amux.sso_org_bindings` 与 `amux.sso_identities`（仅真人员工 `admin_type >= 2`，排除 agent 账号），保证老员工用 Betly 登录链接 100% 认回原 UUID；
- **老 Betly Skill 自动退场**（默认扫描 `dynamic-query,feedback-summary,coach-commission,id-number-lookup,create-ticket`，可用 `--partner-skill-slugs` / `--legacy-skill-hashes-file` 覆盖，或 `--no-retire-legacy-skills` 关闭）：
  - 未被客户魔改的官方旧版（`origin='marketplace' AND upstream_subscribed=true`，或最新 `content_hash` 命中 Belayo `marketplace_skill_versions` 历史官方哈希）自动标记 `status='deprecated'`、`upstream_subscribed=false` 并清理过期 `team_skill_installs`，迁入杭州 Prod 后由 Betly Partner Capability Pack 投影的新版 Skill 无缝接管；
  - 被客户手工修改/自建的同名副本原样保留并在预检、导出、导入报告中输出告警清单，不覆盖客户改动；
- 输出 `manifest.json`（含 SHA-256 校验和与 `legacySkills` 退场/保留清单）与 `oss-prefixes.json`。

### Step 3：先 Dry-Run 校验，再原子导入 Prod

```bash
# 3a. Dry-run（全量导入 + 事后断言 + ensure_handoff_identity 冒烟测试，最后自动 ROLLBACK）
PROD_DATABASE_URL="postgres://..." \
node scripts/belayo-to-prod/03-import-and-verify.mjs \
  --bundle-dir /tmp/belayo-bundle-batch1 \
  --dry-run

# 3b. 窗口期正式导入（仅所有断言与冒烟全部通过才 COMMIT）
PROD_DATABASE_URL="postgres://..." \
node scripts/belayo-to-prod/03-import-and-verify.mjs \
  --bundle-dir /tmp/belayo-bundle-batch1 \
  --apply
```

### Step 4：OSS 对象同步（切流前预同步 + 窗口期增量追平）

```bash
SRC_OSS_CONFIG=~/.ossutil-belayo \
DST_OSS_CONFIG=~/.ossutil-prod \
SRC_BLOBS_BUCKET=oss://<belayo-blobs-bucket> \
DST_BLOBS_BUCKET=oss://<prod-blobs-bucket> \
SRC_SKILLS_BUCKET=oss://<belayo-skills-bucket> \
DST_SKILLS_BUCKET=oss://<prod-skills-bucket> \
./scripts/belayo-to-prod/04-sync-oss.sh \
  --bundle-dir /tmp/belayo-bundle-batch1 \
  --dry-run   # 确认后改 --apply
```

### Step 5：客户本机 `amuxd` 换装迁移（仅跑了本地 Agent / Channel / Cron 的机器需要）

- **macOS / Linux**：
  ```bash
  ./scripts/belayo-to-prod/05-migrate-local-amuxd.sh --dry-run
  ./scripts/belayo-to-prod/05-migrate-local-amuxd.sh
  ```
- **Windows (PowerShell)**：
  ```powershell
  pwsh -File scripts/belayo-to-prod/05-migrate-local-amuxd.ps1 -DryRun
  pwsh -File scripts/belayo-to-prod/05-migrate-local-amuxd.ps1
  ```

脚本自动备份旧目录、保留 `secret.key` / `secrets.enc` / 飞书微信通道 / Cron / `mcp.json`、将 `backend.toml` 重定向至 `https://api.teamclu.cn` 并清空失效的 Belayo token。客户随后打开官方 TeamClu，点击 Betly 后台的登录链接即可无缝登录。

---

## 本地单测

```bash
node --test scripts/belayo-to-prod/test/migration-kit.test.mjs
```
