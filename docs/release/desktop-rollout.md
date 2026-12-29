# 桌面端灰度升级操作指南（国内 Beta）

本文档说明 TeamClu 桌面端国内 Beta 渠道（`https://teamclaw.ucar.cc/beta/`）的灰度发布、放量、暂停、撤回与全量操作流程。

---

## 1. 适用范围与前提

- **适用渠道**：仅限国内 Beta 渠道（`brand=teamclu`，OSS/CDN 地址 `https://teamclaw.ucar.cc/beta/`）。
- **首次启用前提**：早于灰度能力合入的旧版客户端不认识 `rollout.json`，只会读取 `latest.json`。因此**包含灰度能力的第一个版本必须先走默认 `direct` 全量发布**，待客户端升级至该版本后，后续版本即可按本文流程灰度放量。
- **不影响的渠道**：官方 GitHub Release（`release.yml`）与白标渠道（如 `copilot361`）不走灰度策略，`publish_mode=rollout` 会拒绝非 `teamclu` 品牌。

---

## 2. 工作原理速览

国内 Beta 根目录下维护两份清单文件：

| 文件 | 作用 | 读取方 | 灰度期间是否修改 |
| --- | --- | --- | --- |
| `https://teamclaw.ucar.cc/beta/latest.json` | 稳定版清单 | 所有客户端（旧版 + 新版） | **否**（保持稳定版） |
| `https://teamclaw.ucar.cc/beta/rollout.json` | 灰度策略文件 | 仅支持灰度的新版客户端 | **是** |

客户端检查更新时的决策逻辑（实现见 `apps/desktop/src/commands/updater.rs`）：

1. 先读取稳定版 `latest.json`。
2. 再读取同级 `rollout.json`。**文件不存在（404）、网络超时、JSON 损坏、`percentage > 100` 或 `status != "rolling"` 时，一律安全回退到稳定版**。
3. 满足以下任一条件即命中灰度：
   - 本机灰度设备 ID 在 `allow_device_ids` 中；
   - 已登录且当前团队 ID 在 `allow_team_ids` 中（登录后或切换团队时自动静默重查一次更新）；
   - `percentage > 0` 且确定性分桶 `bucket < percentage`。
4. 命中灰度、候选版本同时高于稳定版与本机版本、且包含当前平台完整安装包地址与签名时，客户端下载候选包。
5. 下载完成后仍使用编译期内置公钥做 minisign 验签，灰度策略不能绕过签名校验。
6. **不会自动降级**：已经升级到候选版本的设备，在灰度暂停或撤回后保持当前版本不变。

### 分桶算法

本机首次启动时生成并持久化灰度设备 ID 至 `<brand_home>/updater-install-id`（优先复用稳定设备 ID，与后端 `agents.device_id` 对齐；无硬件标识时生成随机 UUID 落盘），因此登录前检查更新也能稳定分桶。

```text
bucket = int.from_bytes(SHA-256("<install_id>:https://teamclaw.ucar.cc/beta")[:8], "big") % 100
```

- 同一台设备在同渠道上的分桶固定不变（`0..99`）。
- 放量比例从 `10%` 调到 `30%` 时，原先命中的设备仍然命中，只增量纳入新一批设备。

---

## 3. 准备工作：获取白名单 ID 与查分桶

- **查看本机灰度设备 ID**：在桌面端打开 **设置 → 通用 → 更新**，可直接查看并一键复制「灰度设备 ID」。
- **查看团队 ID**：在桌面端打开 **设置 → 通用 → 团队与组织**，复制 Team ID。
- **本地查询某设备的分桶值**：
  ```bash
  python3 scripts/oss_rollout.py bucket --device-id <设备ID>
  ```
  输出 `0~99` 的整数；只要 `percentage` 大于该值，此设备就会被比例命中。

---

## 4. 标准操作流程

日常全部通过 GitHub Actions 完成，无需手工编辑 OSS 对象。

### 第一步：构建并开启灰度（推荐 `0%` + 内部白名单）

#### 方式 A：指定 Tag 构建并一步配置白名单（推荐）

打开 GitHub → **Actions** → **Release TeamClu Beta / Copilot361 (OSS)**（`.github/workflows/release-oss.yml`）→ **Run workflow**：

| 参数 | 建议值 | 说明 |
| --- | --- | --- |
| `brand` | `teamclu` | 仅 `teamclu` 支持灰度 |
| `tag` | `v0.4.1-beta.145` | 目标版本 Tag |
| `publish_mode` | `rollout` | 关键：仅发布 `rollout.json`，不改 `latest.json` / 下载页 / GitHub Release |
| `rollout_percentage` | `0` | 首次灰度建议先设为 `0`，只放白名单 |
| `rollout_allow_device_ids` | `id1,id2` | 可选，逗号分隔的内部测试设备 ID |
| `rollout_allow_team_ids` | `team1` | 可选，逗号分隔的内部团队 ID |
| `rollout_note` | `内部灰度验证` | 可选，写入审计记录 |

也可用 CLI 触发：

```bash
gh workflow run release-oss.yml --ref main \
  -f brand=teamclu \
  -f tag=v0.4.1-beta.145 \
  -f publish_mode=rollout \
  -f rollout_percentage=0 \
  -f rollout_allow_device_ids="<device_id_1>,<device_id_2>" \
  -f rollout_note="内部灰度验证"
```

#### 方式 B：自动 Bump 版本号并进入灰度

打开 **Actions** → **Nightly TeamClu Beta / Copilot361 Release**（`.github/workflows/nightly-release-oss.yml`）→ **Run workflow**，将 `publish_mode` 设为 `rollout`（会以 `0%` 发布到 `beta/rollout.json`，完成后用第二步添加白名单或调高比例）。

> 构建完成后，流水线依然会执行完整的 Windows 候选升级实测门禁；验收通过后写入 `beta/<tag>/latest.json`、`beta/<tag>/release-bundle.json` 与 `beta/rollout.json`，自动刷新 CDN 并读回校验。若刷新或读回失败会自动回滚 `beta/rollout.json`。

---

### 第二步：查看状态与逐步放量（`0% → 10% → 30% → 50%`）

打开 **Actions** → **Control TeamClu Beta Rollout (OSS)**（`.github/workflows/rollout-oss.yml`）→ **Run workflow**：

#### 1. 查看当前状态

- `action`：`status`

运行后可在日志和 Job Summary 中查看当前 `latest.json` 稳定版、`rollout.json` 状态、比例、白名单与操作历史。

#### 2. 调整比例或白名单

- `action`：`scale`
- `percentage`：填写新比例（如 `10`、`30`、`50`）；**留空表示保持当前比例**
- `allow_device_ids` / `allow_team_ids`：
  - **留空**：保持原白名单不变（避免扩量时误清内部名单）
  - **逗号分隔 ID**：替换为新的白名单
  - **`clear`**（或 `-`）：清空该白名单
- `expected_rollout_id`：可选，填写当前 `rollout_id` 防止多人并发误改其他批次
- `note`：本次放量说明（如 `确认内部无异常，放量至 10%`）

CLI 示例：

```bash
# 仅放量到 10%，保留原有白名单
gh workflow run rollout-oss.yml --ref main \
  -f action=scale \
  -f percentage=10 \
  -f note="内部验证通过，放量至 10%"

# 追加/更新团队白名单并保持当前比例
gh workflow run rollout-oss.yml --ref main \
  -f action=scale \
  -f allow_team_ids="<team_id_1>,<team_id_2>" \
  -f note="加入种子客户团队"
```

---

### 第三步：暂停、恢复与撤回（紧急止血）

`rollout-oss.yml` 使用独立并发组 `rollout-oss-teamclu`，**不会被正在执行的 45 分钟桌面端构建阻塞**，紧急止血通常在数十秒内完成并刷新 CDN。

- **暂停放量**：`action = pause`
  - 将 `status` 改为 `paused`，保留原 `percentage` 和白名单。
  - 未升级的客户端立即停止获取候选版本。
  - 确认可继续后执行 `action = resume`（可选同时调整 `percentage`）恢复为 `rolling`。
- **撤回灰度**：`action = abort`
  - 默认将 `status` 改为 `aborted` 且 `percentage` 归零，保留 `rollout.json` 内的 `history` 便于事后复盘。
  - 如需彻底删除文件，勾选 `delete_on_abort = true`。

CLI 示例：

```bash
# 紧急暂停
gh workflow run rollout-oss.yml --ref main \
  -f action=pause \
  -f note="观察到启动报错，先暂停排查"

# 撤回灰度
gh workflow run rollout-oss.yml --ref main \
  -f action=abort \
  -f note="确认存在回归，撤回本轮灰度"
```

---

### 第四步：确认稳定后全量发布（Promote）

在 **Control TeamClu Beta Rollout (OSS)** 中执行：

- `action`：`promote`
- `note`：例如 `50% 观察 24 小时无异常，全量发布`
- （默认仅允许对 `rolling` 状态的灰度全量；若确需直接全量 `paused` 状态，勾选 `force_promote = true`）

CLI 示例：

```bash
gh workflow run rollout-oss.yml --ref main \
  -f action=promote \
  -f note="观察稳定，全量发布"
```

`promote` 会按安全顺序执行：

1. 读取 `beta/<tag>/release-bundle.json`，同步更新下载页 `index.html`、`install.sh`、`install.ps1`、`install-amuxd.*`、`downloads.json`、`latest.txt`、`amuxd/latest.json`。
2. 将候选清单写入 `beta/latest.json`（提交点）。
3. 将 `beta/rollout.json` 标记为 `status = "promoted"`、`percentage = 100`。
4. 刷新 CDN 缓存，并经 HTTPS 读回确认 `beta/latest.json` 与 `beta/rollout.json` 均已生效。

全量后，所有旧版客户端和此前未命中灰度的客户端都会通过 `latest.json` 升级到该版本。

---

### 补充：对已上传的版本重新发起灰度

如果某个版本的安装包与 `beta/<tag>/latest.json` 已在 OSS 上存在（例如撤回后想重新小范围灰度），可以直接在 `rollout-oss.yml` 中运行：

- `action`：`start`
- `tag`：例如 `v0.4.1-beta.145`
- `percentage`、`allow_device_ids`、`allow_team_ids`、`note`

脚本会校验候选版本严格高于当前 `latest.json` 稳定版，且 Windows 包路径为不可变 `sha256` 路径，校验通过后写入新的 `beta/rollout.json`。

---

## 5. `rollout.json` 结构示例

```json
{
  "schema_version": 1,
  "status": "rolling",
  "rollout_id": "20261229T090000-v0.4.1-beta.145",
  "percentage": 10,
  "allow_device_ids": ["cbeb25f1-bbf8-595d-9d0a-7f32278ddb7c"],
  "allow_team_ids": ["30b7006d-4225-4160-8c12-0a057268a914"],
  "candidate": {
    "version": "0.4.1-beta.145",
    "notes": "TeamClu v0.4.1-beta.145",
    "pub_date": "2026-12-29T09:00:00+00:00",
    "platforms": {
      "darwin-aarch64": { "signature": "...", "url": "https://teamclaw.ucar.cc/beta/v0.4.1-beta.145/..." },
      "darwin-x86_64": { "signature": "...", "url": "https://teamclaw.ucar.cc/beta/v0.4.1-beta.145/..." },
      "windows-x86_64": { "signature": "...", "url": "https://teamclaw.ucar.cc/beta/v0.4.1-beta.145/sha256-.../TeamClu_0.4.1-beta.145_x64-setup.exe" }
    }
  },
  "updated_at": "2026-12-29T10:00:00+00:00",
  "updated_by": "bertrand319",
  "history": [
    {
      "action": "start",
      "at": "2026-12-29T09:00:00+00:00",
      "by": "bertrand319",
      "from_status": null,
      "to_status": "rolling",
      "from_percentage": null,
      "to_percentage": 0,
      "note": "内部灰度验证"
    },
    {
      "action": "scale",
      "at": "2026-12-29T10:00:00+00:00",
      "by": "bertrand319",
      "from_status": "rolling",
      "to_status": "rolling",
      "from_percentage": 0,
      "to_percentage": 10,
      "note": "内部验证通过，放量至 10%"
    }
  ]
}
```

状态流转：

```text
start ──▶ rolling ──(scale)──▶ rolling ──(promote)──▶ promoted
             │  ▲
     (pause) │  │ (resume)
             ▼  │
            paused ──(abort)──▶ aborted
             ▲                     ▲
             └──────(abort)────────┘
```

---

## 6. 审计与排查

- **审计记录**：每次变更都会写入 `rollout.json` 的 `history`（含操作人、UTC 时间、动作、前后状态与比例、备注），并同步输出到对应 GitHub Actions 运行的 **Job Summary**。
- **验证 CDN 当前实际返回**：
  ```bash
  curl -fsSL https://teamclaw.ucar.cc/beta/latest.json
  curl -fsSL https://teamclaw.ucar.cc/beta/rollout.json
  ```
- **某台设备未收到灰度更新的排查顺序**：
  1. 确认设备当前运行的是包含灰度能力的新版客户端（且不是开发环境 Debug 包）。
  2. 在「设置 → 通用 → 更新」确认本机版本低于候选版本，且未处于 `manual` 手动模式（手动模式需点击「检查更新」）。
  3. 核对设备 ID 是否在 `allow_device_ids`，或当前团队 ID 是否在 `allow_team_ids`，或用 `python3 scripts/oss_rollout.py bucket --device-id <ID>` 检查分桶是否小于 `percentage`。
  4. 确认 `rollout.json` 的 `status` 为 `rolling` 且 `candidate.platforms` 包含该设备平台（`darwin-aarch64` / `darwin-x86_64` / `windows-x86_64`）。

---

## 7. 限制与应急说明

- **无法自动降级**：`pause` 和 `abort` 仅拦截尚未升级的客户端。如果已有机器升级到问题版本，更新程序不会自动回退到旧版，请采取以下任一方式处理：
  1. 修复问题后发布版本号更高的新版本（推荐，已升级机器可自动升到修复版）；
  2. 引导受影响用户从 `https://teamclaw.ucar.cc/beta/` 重新安装当前稳定版。
- **GitHub Release**：灰度期间 `release-oss.yml` 不会创建/更新 GitHub Release 的 `latest`；需要全量并同步 GitHub Release 时，可在 `promote` 后按常规发布流程补发，或后续版本走 `direct`。
