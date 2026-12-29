# Copilot 361 客户发版交接

本仓库不再从 GitHub Actions 构建或发布 Copilot 361。后续由客户内部系统发版。
品牌与构建配置仍保留，客户可用交付代码自行打包。

本文所有路径、命令、桶名、域名和密钥**名称**均摘自当前仓库与私有品牌仓
`different-ai-studio/teamclu-enterprise-branding` 的 `brands/copilot361/`、
`branding/copilot361/`。不含任何 secret 值。

## 1. 当前会发出去的产物

Copilot 361 走的是与 TeamClu 每日 Beta 相同的 OSS 流水线
（`.github/workflows/release-oss.yml`），外加 Chrome 扩展流水线
（`.github/workflows/release-extension.yml`）。本仓库没有 Copilot 361 的
Linux 桌面安装包、iOS、Android 或独立 Cloud API 发版 workflow。

| 产物 | 平台 | 来源 |
| --- | --- | --- |
| 桌面安装包 | macOS Apple Silicon `.dmg`、macOS Intel `.dmg`、Windows x64 NSIS `.exe` | `release-oss.yml` 的 `build-macos` / `build-windows` |
| 桌面自动更新包 | 上述三端的 updater 产物 + `.sig` | `apps/desktop/tauri.conf.json` 的 `createUpdaterArtifacts: true` |
| 随桌面打包的 sidecar | `amuxd`、`teamclu-introspect`；macOS 另有 FunASR sidecar | `apps/desktop/tauri.conf.json` `bundle.externalBin`；macOS job 调用 `scripts/ensure-funasr-sidecar.js` |
| 独立 `amuxd` | macOS arm64/x64、Windows x64、Linux x86_64/aarch64 | `build-macos` / `build-windows` / `build-amuxd-linux` |
| 发布页与清单 | `latest.json`、`index.html`、`install.sh`、`install.ps1`、`downloads.json`、`privacy.html`、`amuxd/latest.json`、`install-amuxd.sh`、`install-amuxd.ps1` | `scripts/publish-oss-release.py` |
| Chrome 扩展 | `extension.zip` + `listing-kit.zip` | `release-extension.yml` |

Cloud API / MQTT 不是这条桌面流水线的产物。当前品牌配置指向客户侧已有后端
（见 §3）。后端发版按客户自己的 Cloud API 流程执行，并保持
`APP_FEATURES_PROFILE=copilot361`（`services/fc/src/lib/feature-profiles.ts`、
`docs/deployment/full-backend-stack.md`）。

## 2. 构建前置

与本仓库桌面构建一致：

- Node.js `>= 24`（根 `package.json` `engines`）
- pnpm `11.22.0`（`packageManager`）
- Rust `1.97.1`（`rust-toolchain.toml`）
- `protoc`（`prost_build`）
- macOS：Xcode / Apple 命令行工具；Windows：MSVC + NSIS
- Linux `amuxd`：在 Ubuntu 22.04 上构建，glibc 上限 2.35；aarch64 需要
  `gcc-aarch64-linux-gnu`

不要设置 `BUILD_ENV=production`。该变量会把本仓库的
`build.config.production.json` 深合并到品牌配置之上，把 `app.name` 改回
`TeamClu` 并改写后端地址。品牌自己的 `build.config.json` 是唯一来源。

## 3. 品牌与构建配置（客户必须拿到的文件）

这些文件目前不在本仓库，而在私有品牌仓
`different-ai-studio/teamclu-enterprise-branding`：

```
brands/copilot361/build.config.json
brands/copilot361/brand.json
brands/copilot361/extension/listing.json
brands/copilot361/extension/privacy.json
brands/copilot361/extension/icons/icon-{16,48,128}.png
branding/copilot361/logo.png
branding/copilot361/theme.json
```

构建前把它们放到本仓库对应路径：

- `brands/copilot361/build.config.json` → 仓库根 `build.config.json`
- `branding/copilot361/` → 仓库根 `branding/copilot361/`
- `brands/copilot361/extension/` → 仓库根 `branding/extension/`

`.github/actions/brand-setup` 就是做这件事的，客户内部 CI 可以继续调用，
或按上面手工落地。本仓库的 `release-oss.yml` / `release-extension.yml`
已不再接受 `copilot361` 作为发布目标。

当前 `build.config.json` 中的身份与后端（公开值）：

| 键 | 当前值 |
| --- | --- |
| `cloudApiUrl` | `https://copilot.accounting.i.test.shopee.io` |
| `mqttWsUrl` | `wss://copilot.accounting.i.test.shopee.io/mqtt` |
| `app.name` | `Copilot 361` |
| `app.shortName` | `copilot361` |
| `app.identifier` | `com.copilot361.app` |
| `app.scheme` | `copilot361` |
| `app.logo` | `branding/copilot361/logo.png` |
| `app.palette` | `copilot361` |
| `features.updater` | `true` |
| `extension.hosts` | `https://*.shopee.io/*` |

当前 `brand.json` 分发配置：

| 键 | 当前值 |
| --- | --- |
| `oss.bucket` | `copilot361-public` |
| `oss.endpoint` | `https://oss-cn-hongkong.aliyuncs.com` |
| `oss.prefix` | `releases` |
| `oss.cdnBase` | `https://download.copilot361.com` |
| `oss.cdnRefreshRegion` | `null`（桶前无阿里云 CDN，发布时不刷新 CDN） |
| `page.lang` | `en` |
| `page.privacyContact` | `matt.chow@monee.com` |

`brand.json` 目前**没有** `chromeWebStore.extensionId`。本仓库扩展流水线在
缺少该字段时拒绝自动上架。

## 4. 客户内部 CI 需要跑的构建命令

版本五处必须一致：`package.json`、`apps/desktop/Cargo.toml`、
`apps/desktop/tauri.conf.json`、`apps/daemon/Cargo.toml`、`Cargo.lock`。

```bash
pnpm install
pnpm release:check
# 需要升版本时：
pnpm release:bump <version>
./scripts/sync-cargo-lock-version.sh
```

落地品牌文件后：

```bash
# 把 OSS 读地址导出给 update-tauri-config（替换 __OSS_BASE_URL__）
export OSS_BASE_URL="https://<bucket>.<oss-endpoint-host>"
node scripts/update-tauri-config.js

# 不要设置 BUILD_ENV
pnpm --filter @teamclu/app build

# sidecar（按目标 triple）
cargo build --release --locked -p amuxd -p teamclu-introspect --target <triple>
# 拷到 apps/desktop/binaries/<name>-<triple>[.exe]

# macOS 还要准备 FunASR sidecar
node scripts/ensure-funasr-sidecar.js --target <darwin-triple>

# 把版本钉到 tag，并把 updater 指到客户自己的清单
# 需要环境变量 TAG、CDN_BASE、OSS_PREFIX
python3 scripts/finalize-oss-release-conf.py

# 桌面打包（示例）
pnpm tauri:build:mac:all
pnpm tauri:build:win
```

扩展：

```bash
node scripts/update-extension-manifest.js
pnpm --filter @teamclu/extension build
node scripts/build-extension-listing-kit.js
```

发布清单与安装页可继续用：

```bash
python3 scripts/publish-oss-release.py
python3 scripts/publish-amuxd-fragment.py
```

上传实现见 `scripts/oss_upload.py`。`copilot361-public` 目前只接受单次
`PutObject`，分片上传会 403，因此该桶必须 `OSS_MULTIPART=0`（品牌未声明
`oss.multipart: true` 时，非默认桶本来就会关掉分片）。

## 5. 密钥、证书与环境变量（只列名称与用途）

客户内部系统需要自行保管这些值。本仓库 GitHub Secrets 里的现用值不会随代码交付。

### 桌面 / updater

| 名称 | 用途 |
| --- | --- |
| `TAURI_SIGNING_PRIVATE_KEY` | Tauri updater 签名私钥。已安装客户端用 `build.config.json` 里的 `app.updater.pubkey` 验签。当前品牌配置里的 pubkey 与 TeamClu 官方包相同。客户若更换密钥，必须同步改 pubkey，且旧安装无法验证新签名，需要一次人工重装。 |
| `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` | 上述私钥的密码 |
| `DEVICE_JWT_SECRET` | 当前 `release-oss.yml` / `release.yml` 在 `tauri-action` 步骤注入。交付代码的桌面源码未再引用该名字；客户应核对自己拿到的修订是否仍读取它。 |
| `APPLE_CERTIFICATE` | macOS Developer ID 证书（base64 p12）。缺失时 CI 走 ad-hoc 签名，用户需手动去掉 quarantine。 |
| `APPLE_CERTIFICATE_PASSWORD` | 上述 p12 密码 |
| `KEYCHAIN_PASSWORD` | CI 临时 keychain 密码 |
| `APPLE_ID` / `APPLE_PASSWORD` / `APPLE_TEAM_ID` | 证书导入成功后写入环境，供公证使用。`docs/release/desktop.md` 写明当前应用尚未 Apple 公证。 |
| `SENTRY_AUTH_TOKEN` | 可选。有值时上传前端 sourcemap 与桌面 debug 符号。 |

Windows 流水线当前没有 Authenticode / `signtool` 步骤。

### 产物存储

| 名称 | 用途 |
| --- | --- |
| `OSS_ACCESS_KEY_ID` / `OSS_ACCESS_KEY_SECRET` | 向品牌桶上传安装包、清单、发布页 |
| `OSS_BUCKET` / `OSS_ENDPOINT` | 仅当品牌 `brand.json` 省略对应字段时作为回退。Copilot 361 的 `brand.json` 已写明自己的桶和 endpoint。 |
| `OSS_UPLOAD_ENDPOINT` | 可选写入加速 endpoint。只在品牌使用默认桶时继承。 |
| `OSS_CDN_BASE` | 仅当品牌省略 `oss.cdnBase` 时回退。Copilot 361 已声明 `https://download.copilot361.com`。 |

### 扩展上架（可选）

| 名称 | 用途 |
| --- | --- |
| `CHROME_CLIENT_ID` / `CHROME_CLIENT_SECRET` / `CHROME_REFRESH_TOKEN` | Chrome Web Store API。scope 为 `https://www.googleapis.com/auth/chromewebstore`。 |
| `brand.json` → `chromeWebStore.extensionId` | 该品牌自己的商店 item ID。当前 Copilot 361 品牌文件未声明。 |

### 品牌仓（若客户继续用 brand-setup 拉私有仓）

| 名称 | 用途 |
| --- | --- |
| `BRANDING_REPO` | 品牌仓 `owner/repo` |
| `ENTERPRISE_BRANDING_REPO_PAT` | 只读拉取品牌仓 |

客户若把品牌文件直接放进自己的构建上下文，这两项可以不用。

### 后端（桌面安装包会连上的服务，不是安装包签名）

Cloud API 部署需继续提供该品牌现网已在用的变量，例如
`APP_FEATURES_PROFILE=copilot361`。具体后端密钥以客户现网部署清单为准，
不在本桌面发版流水线内。

## 6. 托管、CDN 与自动更新：必须替换或接管的地址

已安装的 Copilot 361 客户端按编译期写入的地址检查更新
（`apps/desktop/src/commands/updater.rs` 读 `UPDATER_ENDPOINTS`，来源是
`build.config.json` → `app.updater.endpoints`；OSS 发版时由
`scripts/finalize-oss-release-conf.py` 改写成
`<cdnBase>/<prefix>/latest.json`）。独立 `amuxd` 的更新通道由构建环境变量
`AMUXD_UPDATE_BASE_URL=<cdnBase>/<prefix>` 写入
（`apps/daemon/build.rs`）。

当前指向、客户必须接管或改写的地址：

| 用途 | 当前地址 |
| --- | --- |
| 桌面 updater 清单 | `https://download.copilot361.com/releases/latest.json` |
| 发布页 | `https://download.copilot361.com/releases/index.html` |
| 一键安装 | `https://download.copilot361.com/releases/install.sh`、`install.ps1` |
| 隐私政策（扩展 listing 引用） | `https://download.copilot361.com/releases/privacy.html` |
| 独立 amuxd 清单 | `https://download.copilot361.com/releases/amuxd/latest.json` |
| OSS 桶 | `oss://copilot361-public/releases/` @ `oss-cn-hongkong.aliyuncs.com` |
| 品牌后端 | `https://copilot.accounting.i.test.shopee.io` |
| 品牌 MQTT | `wss://copilot.accounting.i.test.shopee.io/mqtt` |

客户需要提供：

1. 自己的对象存储或 CDN，能公开读取上述清单和安装包。
2. 若继续使用 `download.copilot361.com` / `copilot361-public`，把该域名和桶的
   写权限转到客户账号；我们这边的 CI key 将不再上传。
3. 若改用新域名或新桶：先改 `brand.json` 的 `oss.*`，再发一版把新
   `latest.json` 地址 bake 进客户端。旧客户端仍会请求旧清单地址，因此旧地址
   需要继续提供更新，或安排一次人工换装。
4. 清单里的 updater `signature` 必须能被客户端内置 pubkey 验证。
5. `latest.json` 形状：`{ version, notes, pub_date, platforms }`，
   `platforms` 的键为 `darwin-aarch64`、`darwin-x86_64`、`windows-x86_64`。

TeamClu 自己的地址不要写进 Copilot 361 包：

- `https://teamclaw.ucar.cc/beta/latest.json`
- `https://github.com/different-ai-studio/teamclu/releases/latest/download/latest.json`
- 默认桶 / `OSS_BUCKET` 回退

`finalize-oss-release-conf.py` 会整表替换 updater endpoints，前提是客户构建时
传入了自己的 `CDN_BASE` 和 `OSS_PREFIX`。

## 7. 版本、发版步骤、发布后检查

1. 确认 Cloud API 已按客户流程发布，且
   `GET https://copilot.accounting.i.test.shopee.io/v1/config/public` 返回
   copilot361 profile（SeaTalk 开、capability packs 关等，见
   `FEATURE_PROFILES.copilot361`）。
2. `pnpm release:bump <version>`，五处版本一致，`pnpm release:check` 通过。
3. 用客户自己的签名密钥构建 macOS 双架构 + Windows x64，并构建五份独立
   `amuxd`。
4. 上传到 `<prefix>/v<version>/`（空格会从文件名去掉，例如
   `Copilot_361_<version>_aarch64.dmg`）。
5. 生成并上传 `latest.json`、安装脚本、发布页、`privacy.html`。
   **先传安装包，最后改 `latest.json`。** 同一前缀不要并行发两版。
6. 若前面有 CDN，刷新 `latest.json`、`index.html`、`install.*` 和该版本目录。
   当前 Copilot 361 配置 `cdnRefreshRegion: null`，表示当时是 OSS 直出。

发布后检查：

```bash
curl -fsSL https://download.copilot361.com/releases/latest.json
curl -fsSL https://download.copilot361.com/releases/amuxd/latest.json
curl -fsSL https://download.copilot361.com/releases/install.sh | bash
```

然后：

- 安装包文件名中的版本与 `latest.json` 的 `version` 一致
- 用客户持有的 updater 公钥验证 `.sig`
- 打开 `/Applications/Copilot 361.app`（Windows 为对应 NSIS 安装）
- 确认应用连的是客户后端，而不是 TeamClu 生产地址
- 从上一版客户端走一遍自动更新
- 扩展：`extension.zip` 的 host 仅为 `https://*.shopee.io/*`；隐私政策 URL
  指向客户自己的 `privacy.html`

macOS 若仍未公证，首次手动安装后需要：

```bash
sudo xattr -dr com.apple.quarantine "/Applications/Copilot 361.app"
```

## 8. 本仓库刻意保留、供客户构建使用的内容

保留：品牌解析与白标运行时（`com.copilot361.app`、`copilot361://`、
`~/.amuxd-copilot361`、`.copilot361/`）、Cloud API `copilot361` feature
profile、`scripts/lib/resolve-brand-profiles.mjs`、通用
`.github/actions/brand-setup`、OSS 发布脚本、扩展品牌注入脚本。

移除：`nightly-release-oss.yml` 对 Copilot 361 的自动 dispatch、
`release-oss.yml` 的 `copilot361` 选项、`release-extension.yml` 把
Copilot 361 当作默认品牌（tag 推送曾因此打出 Copilot 361 包）。
