# Desktop Release（Tauri）

TeamClu 桌面端有两条独立发布渠道，不要混用：

| 渠道 | 触发 | Workflow | 产物去向 |
|------|------|----------|----------|
| 每日 Beta | 手动 dispatch `nightly-release-oss.yml`（无定时） | `release-oss.yml`（brand=`teamclu`） | CDN `https://teamclaw.ucar.cc/beta/`，并创建同版本 GitHub Release |
| 官方 GitHub Release | 非 nightly bump 提交上的 `v*` tag push | `release.yml` | GitHub Releases（含 `latest.json`） |

每日 Beta 由 `release-oss.yml` 发布：安装包和 `latest.json` 写到 OSS，teamclu 品牌再把同一套安装包挂到 GitHub Release。nightly 的 bump 提交说明是 `chore(release): nightly beta v…`。`main` 受仓库 ruleset「main」保护，只能经 PR 合入，所以 workflow 先把 bump 推到 `release/nightly-v<版本>` 分支、开 PR 并立即 squash 合并，确认 `main` 上已是新版本后才触发构建；`release.yml` 见到这个提交上的 tag 会跳过，避免同一版本再打一遍官方包。

Copilot361 已从本仓库的发版路径移除，改由客户内部系统发版。品牌与构建配置仍保留，交接清单见 [copilot361-customer-handoff.md](copilot361-customer-handoff.md)。

## 版本号来源

以下五处必须保持一致（可用脚本校验 / 批量 bump）：

| 文件 | 字段 |
|------|------|
| `package.json` | `version` |
| `apps/desktop/Cargo.toml` | `version` |
| `apps/desktop/tauri.conf.json` | `version` |
| `apps/daemon/Cargo.toml` | `version`（随 Desktop 打包的 `amuxd` sidecar） |
| `Cargo.lock` | `teamclu` 与 `amuxd` 两个 `[[package]]` 的 `version`（CI 用 `--locked`） |

```bash
# 查看五处是否一致（含 Cargo.lock）
pnpm release:check

# 批量 bump（会先检查四个清单文件一致，并同时改写 Cargo.lock 的 teamclu / amuxd）
pnpm release:bump 0.2.1
# 可选：重新解析工作区成员并验证 --locked（一键脚本会自动做）：
./scripts/sync-cargo-lock-version.sh

# 发布前门禁
pnpm release:preflight
```

## 一键发布（推荐）

从干净的 `main` 工作区运行，自动完成：**patch bump → Cargo.lock 同步 → 本地 build 校验 → 开 PR 合入 → 打 tag 触发 Release CI**。

```bash
# 自动 patch +1（0.2.9 → 0.2.10），每步确认
pnpm release:desktop -- --patch

# 指定版本
pnpm release:desktop -- 0.2.10

# 跳过确认（CI 已绿、你清楚在做什么时）
pnpm release:desktop -- --patch --yes

# 只看会做什么
pnpm release:desktop -- --patch --dry-run

# main 已是目标版本，只打 tag（或失败重打）
pnpm release:desktop -- --tag-only
pnpm release:desktop -- --tag-only --retag --yes

# 只 bump + 开 PR，手动打 tag
pnpm release:desktop -- --patch --no-tag
```

脚本：`scripts/release-desktop.sh`（`Cargo.lock` 同步：`scripts/sync-cargo-lock-version.sh`）。

## 发布流程

### 1. 准备

- `main` 上 CI 全绿（lint / typecheck / unit / rust clippy）
- 如需验证本地包：`pnpm verify-release`（单架构 Tauri build，不生成 updater 签名产物）
- 若本次 release 依赖 Cloud API 变更，先确保 `services/fc/**` 已合入 `main`，并按当前后端发布流程完成 Cloud API 部署验证

### 2. Bump 版本并合入 main

```bash
pnpm release:bump 0.2.1
git add package.json apps/desktop/Cargo.toml apps/desktop/tauri.conf.json apps/daemon/Cargo.toml Cargo.lock
git commit -m "chore(desktop): bump version to 0.2.1"
# 通过 PR 合入 main，不要直接推 main
```

### 3. 打 tag 触发 CI

```bash
git checkout main && git pull
pnpm release:preflight
git tag v0.2.1
git push origin v0.2.1
```

Tag 必须以 `v` 开头，匹配 `.github/workflows/release.yml` 的 `v*` 规则。

### 4. CI 产物（自动）

Workflow：`.github/workflows/release.yml`

| Job | 平台 | 产物 |
|-----|------|------|
| `release-macos` ×2 | ARM64 + Intel | `.dmg` |
| `release-windows` | x64 | NSIS `.exe` |

Sidecar 随 Desktop 一起编译打包：`teamclu-introspect`、`amuxd`。

国内 Beta 由 `release-oss.yml` 发布：`publish-manifest` 把安装包与 `latest.json` 写到 `https://teamclaw.ucar.cc/beta/`（兼容旧 TeamClaw CDN 域名；前缀是 `beta`）。teamclu 同一次运行的 `publish-github-release` 再创建同版本的 GitHub Release。

TeamClu 国内 Beta 的 Windows x64 安装器写入 `beta/v<version>/sha256-<installer-sha256>/TeamClu_<version>_x64-setup.exe`。下载页和更新清单使用同一个地址。发布先按清单内容的 SHA-256 写入独立候选地址，再通过真实 CDN 下载校验安装器的哈希和签名。隔离 Windows runner 安装上一官方国内 Beta，通过首启语言选择触发内置 updater，验证暂存包哈希、原路径覆盖安装、自动重启和新版界面读回。同版本重跑使用更早的官方国内 Beta 做升级测试。

候选验收期间，只有 runner 启动的旧版进程信任临时回环代理的证书。代理将客户端请求的固定清单地址映射到候选地址，并从实际 HTTPS CDN 转发候选清单和安装器。客户端仍用原公钥验签。验收成功后才公开同一份 `latest.json`，并等待 CDN 刷新和读回。候选或验收失败时保留原公开清单。若发布后 CDN 刷新或读回失败，工作流确认源站仍指向本次候选后恢复并刷新旧清单。发布凭据需要 `oss:GetBucketVersioning` 和 `cdn:DescribeRefreshTasks`，OSS 版本控制须保持未启用，才能使用服务端的禁止覆盖条件。 首次启用前，用同一发布身份在授权的只读环境执行 `PYTHONPATH=scripts python3 -c 'from oss_upload import origin_bucket; print(origin_bucket().get_bucket_versioning().status or "Unversioned")'`，确认返回 `Unversioned`。同渠道 workflow 串行执行公开、刷新和回退。OSS 的 `PutObject` 没有公开的目标 ETag 比对参数，因此人工写入公开清单也需要在这个发布窗口之外协调。

### 4.5 国内 Beta 灰度升级（`rollout.json`）

完整操作手册（含参数表、CLI 命令、分桶查询与排查步骤）见 [桌面端灰度升级操作指南](desktop-rollout.md)。

国内 Beta 渠道（`https://teamclaw.ucar.cc/beta/`）支持在不修改稳定版 `latest.json` 的前提下灰度放量：

- `latest.json`：**稳定版清单**。旧客户端和未命中灰度的客户端始终只看这份清单，灰度期间不改写。
- `rollout.json`：**灰度策略文件**。仅支持灰度的新客户端读取；文件缺失、格式错误或 `status != "rolling"` 时自动回退到 `latest.json`。

客户端命中规则（满足任一且候选版本高于稳定版与本机版本）：

1. 本机灰度设备 ID（落盘于 `<brand_home>/updater-install-id`，首次启动优先复用稳定设备 ID，可在「设置 → 通用 → 更新」中复制）在 `allow_device_ids` 中；
2. 已登录且当前团队 ID 在 `allow_team_ids` 中（登录后或切换团队时自动静默重查一次）；
3. `percentage > 0` 且分桶 `bucket < percentage`，其中 `bucket = int.from_bytes(sha256("<install_id>:https://teamclaw.ucar.cc/beta")[:8], "big") % 100`（本地可用 `python3 scripts/oss_rollout.py bucket --device-id <id>` 查询）。

安装包仍使用不可变路径，并通过客户端内置公钥做 minisign 验签，灰度策略不能绕过签名校验。

**操作流程：**

1. **开始灰度**：在 Actions 运行 **Release TeamClu Beta (OSS)**（或 **Nightly TeamClu Beta Release**），将 `publish_mode` 设为 `rollout`（默认比例 `0`，可填 `rollout_allow_device_ids` / `rollout_allow_team_ids`）。构建与 Windows 升级验收通过后仅发布 `beta/rollout.json` 及版本目录，不改 `latest.json`、下载页和 GitHub Release `latest`。
2. **查询 / 放量 / 暂停 / 恢复 / 撤回 / 全量**：运行 **Control TeamClu Beta Rollout (OSS)**（`.github/workflows/rollout-oss.yml`）：
   - `status`：查看当前 `latest.json` 与 `rollout.json` 状态；
   - `start`：对已上传 `beta/v<version>/latest.json` 的版本开启灰度；
   - `scale`：调整 `percentage`（如 `10` → `30` → `50`）或白名单（留空保持原名单，填 `clear` 清空）；
   - `pause` / `resume`：暂停或恢复放量；
   - `abort`：撤回灰度（默认将 `status` 改为 `aborted` 并归零比例以保留审计记录，勾选 `delete_on_abort` 则删除 `rollout.json`）；
   - `promote`：全量发布（将候选版本写入 `latest.json`、同步下载页与一键安装脚本，并将 `rollout.json` 标记为 `promoted`，随后刷新并读回 CDN）。

每次操作都会在 `rollout.json` 的 `history` 与 Actions Job Summary 中记录操作人、时间、变更前后状态与比例。

> **限制说明**：`pause` 与 `abort` 只会拦截尚未升级的客户端。已经升级到问题版本的设备**不会**自动降级，需要发布更高版本的修复包或引导用户手动重装稳定版。


### 5. 发布后验收

**GitHub Release 资产（`release.yml`，每日 Beta 则由 `publish-github-release` 上传同一组文件）：**

- `TeamClu_<version>_aarch64.dmg`
- `TeamClu_<version>_x64.dmg`
- `TeamClu_<version>_x64-setup.exe`
- `latest.json`（官方包自动更新清单）

**安装验证：**

```bash
# 官方 GitHub Release
curl -fsSL https://raw.githubusercontent.com/different-ai-studio/teamclu/main/scripts/install-mac.sh | bash

# 每日 Beta（OSS CDN）
curl -fsSL https://teamclaw.ucar.cc/beta/install.sh | bash
```

**自动更新端点（按渠道）：**

| 渠道 | 清单 URL |
|------|----------|
| 官方 GitHub 包（`build.config.production.json` bake） | `https://github.com/different-ai-studio/teamclu/releases/latest/download/latest.json` |
| 每日 Beta OSS 包（`release-oss.yml` 写入） | `https://teamclaw.ucar.cc/beta/latest.json` |

自定义 Rust updater 读的是编译期 bake 的 `UPDATER_ENDPOINTS`（来自 `build.config`），不是 `tauri.conf.json` 的 `plugins.updater.endpoints`。每日 Beta 安装包的 updater 指向 OSS。GitHub Release 上的 `latest.json` 让仍指向 GitHub 的旧官方包升到这一版；升完之后 updater 跟着 OSS。

**通知：** `release.yml` 发布后 `wecom-notify.yml` 会推送企业微信（需 `WECOM_WEBHOOK_KEY`）。每日 Beta 的 GitHub Release 用 workflow 的 `GITHUB_TOKEN` 创建，这个 token 推送的 release 事件不会再触发别的 workflow。

## 重新发布 / 手动触发

若某次 tag 构建失败，可在 GitHub → Actions → **Release** → **Run workflow**，输入已存在的 tag（如 `v0.2.1`）重新跑全流程。

## 必需 Secrets

| Secret | 用途 |
|--------|------|
| `TAURI_SIGNING_PRIVATE_KEY` + `PASSWORD` | Updater 签名（缺失则构建失败） |
| `DEVICE_JWT_SECRET` | 设备 JWT |
| `APPLE_CERTIFICATE` + 相关 | macOS 代码签名（缺失则 ad-hoc，用户需 `xattr`） |
| `OSS_*` | 给 `release-oss.yml` / brand-setup 用（TeamClu 每日 Beta）；**不是** `release.yml` 写官方 GitHub 包清单所需） |
| `UPDATER_GITHUB_TOKEN` | macOS / Windows `release.yml` job bake 进自定义 updater（GitHub API 兜底） |

生产配置结构参考 `build.config.example.json`。

## 本地打包（不替代 CI 发布）

| 命令 | 说明 |
|------|------|
| `pnpm tauri:build` | 当前架构生产包 |
| `pnpm tauri:build:mac:all` | macOS 双架构 |
| `pnpm tauri:build:win` | Windows NSIS |
| `pnpm verify-release` | 快速本地 release 构建验证 |

正式发布 **只认 CI 产物**，避免本地 DMG 与线上 updater 不同步。

## macOS 用户提示

当前应用尚未 Apple 公证。首次从网络下载后，若手动拖入 Applications，需执行（路径随品牌名变化，一键安装脚本会自动处理）：

```bash
# TeamClu 默认品牌
sudo xattr -dr com.apple.quarantine "/Applications/TeamClu.app"

# 生产白标（示例：Copilot 361）
sudo xattr -dr com.apple.quarantine "/Applications/Copilot 361.app"
```

Release CI 会根据 `build.config.json` 中的 `app.name` 自动生成正确的命令；本地可用：

```bash
node -e "import('./scripts/lib/read-app-name.mjs').then(m=>{const n=m.readAppName(); console.log(\`sudo xattr -dr com.apple.quarantine \\\"/Applications/\${n}.app\\\"\`)})"
```

Release notes 中已包含此说明。
