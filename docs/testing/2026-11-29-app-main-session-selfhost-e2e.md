# App 主会话 · self-host 端到端联调手册

分支 `feat/app-main-session`，设计见 `docs/specs/2026-11-29-app-agent-session-design.md`。
本文是联调的步骤和判据，结果另起一节记录。

## 0. 前提（2026-11-29 21:34 只读核对过）

| 项 | 状态 |
|---|---|
| `ssh teamclu-selfhost` | 通 |
| 磁盘 | 40G 用了 73%，余 11G |
| 盒子 checkout | main `c3b1b2b38`（#2075），迁移账本停在 `20261128080000` |
| 本分支迁移 | `20261129100000_app_main_session.sql`、`20261129110000_app_server_actions.sql` 都**没上** |
| `api.teamclu-dev` / `api.teamclu-test` | 都解析到 47.112.210.217，所以 `APPS_CLOUD_API_URL=https://api.teamclu-dev.ucar.cc` 仍打到 self-host |
| `APP_SECRETS_ENCRYPTION_KEY` | 已配置（服务端动作 token 要用） |
| `LOGIN_DOMAIN` | `login.apps.teamclu-dev.ucar.cc`（页面动作的按需登录要用） |
| 夜间部署 | 每天 00:00（北京时间）用 main 重建 FC，会**覆盖**换上去的测试镜像 |

**切 DNS 之前做完。** `api.teamclu-dev` 计划改指杭州生产；切了以后 App 会把服务端动作投到生产。届时要先把盒子的 `APPS_CLOUD_API_URL` 改成 `api.teamclu-test`。

## 1. 会改动什么（需要批准）

1. **self-host 数据库上两条迁移。** 都是加法：新表 `app_agent_sessions` / `app_actions`、`messages_kind_check` 多一个 `app_action`、几个函数。手工执行并写进 `_selfhost.schema_migrations`，以后分支合进 main，夜间 migrate 会跳过它们。
   - **风险**：合并前如果再改这两个文件，账本按文件名跳过，改动不会自动生效，要手工补。
   - **回滚**：各文件头部写了回滚步骤（先删 `app_action` 消息，再删函数、表，恢复 kind 约束）。
2. **换 FC 镜像。** 照 `reference_app_platform_selfhost_e2e` 的做法：把 `services/fc` 打包传到盒子，`docker build -t teamclu-fc:main-session`；`teamclu-fc:self-host` 先另存为 `pre-main-session`；再把新镜像打上 `self-host` 标签，执行 `up -d --no-deps --no-build --pull never --force-recreate fc`。**不动 `/opt/teamclaw` 的 git 树。**
   - **回滚**：把备份镜像打回 `self-host` 标签，再 up 一次。0 点的夜间部署也会自动还原。
3. **在 self-host 的阿里云 FC 上部署一个测试 App**（数据类型，名字 `e2e-hiring-<时间>`），测完 undeploy 并删除。
4. **AI 额度**：agent 的每一轮都从测试团队扣额度，预计十几轮。

不改动的：盒子上的 `amuxd` 容器、compose 文件、`.env`、Caddy。

## 2. 本机

- **amuxd**：用分支编译的二进制（`$CARGO_TARGET_DIR/debug/amuxd`）。隔离运行：`AMUXD_HOME=~/.teamclu-ios-e2e/amuxd`，`HOME` 用一个临时目录，否则会覆盖本机 `~/.agents/skills`。在前台 `amuxd start`，测完停掉。
- **模型**：RuntimeStart 固定 `model_id = "team/default"`，否则 pi 会用本机 `~/.pi` 里过期的 OAuth。
- **mcp.json**：联调期间关掉 introspect，测完恢复。
- **成员 token**：用 `~/.config/teamclu/ios-e2e.env` 里的测试账号走 GoTrue password grant。anon key 从盒子的 `.env` 读，不写进任何文件。

## 3. 用例

### A. 服务端动作：招聘场景（§11.8 的退出标准）

1. agent 在测试团队建数据 App，在普通 checkout（不是主会话）里改：
   - `migrations/0001_applications.sql`：`applications(id, name, file_key, status, score, summary, created_at)`；
   - 公开页面 `/apply`：填名字、传文件 → 服务端函数把文件存进 App 存储（`resumes/<id>.txt`），写一行 `applications`，再调用 `postServerAction({ name: 'resume.evaluate', clientId: 'application-<id>', data: { applicationId, fileKey }, subject: { ref: id, label: name } })`；
   - `/staff`：列出申请和评估结果。
   - 部署。
2. 成员建一个会话，把 agent 拉进来；agent 执行 `amuxd app agent enable --session <id>`（会建 `.teamclu-main/<slug>` worktree），再执行 `amuxd app agent server-actions on`。
3. **匿名**提交一份简历（文本文件即可）。

**判据**
- 10 秒内主会话里出现 `kind=app_action` 的消息：`metadata.app_action.origin = "server"`，`subject.label` 是名字。
- agent 依次执行了 `ack --progress`、`files get resumes/<id>.txt`、`data update applications`、`ack --say`（从 `teams/<team>/state/pi-sessions/*/*.jsonl` 里读它实际跑了什么）。
- `/staff` 看到评分和评语；`GET $TEAMCLU_ACTION_URL/<id>` 返回 `status = done`。

### B. 幂等、开关、限额

- 同一个 `clientId` 再投一次：返回同一个 id，会话里没有第二条消息。
- `amuxd app agent server-actions off` 后再投：`403 server_actions_off`。
- 用错误的 token 直接调 `POST /v1/apps/<id>/server-actions`：`401`，返回内容和不存在的 App 一样。

### C. 主会话不能部署，也不能自己打开入口

在主会话里让 agent 执行 `amuxd app deploy` 和 `amuxd app agent server-actions on`：两个都退出码 4，`main_session_cannot_deploy`，agent 随后在会话里 @主人。

### D. 找不到座位的提示

在一个 agent 没有座位的会话里 @agent：会话里出现一条 `system` 消息，`metadata.undelivered.reason = no_seat`，只有一条。

### E. 页面动作（平台登录，可选）

App 页面引入 `/__teamclu/sdk.js`，调用 `teamclu.action('ping', {})`：
- 未登录时返回 `401` 并带 `loginUrl`；
- 用测试账号走中心登录（GoTrue `generate_link` 换 magic link，在 playwright 里打开）回到页面，再调一次：`202`，主会话出现卡片，`userEmail` 是测试账号；
- agent ack 以后 `handle.wait()` 拿到 `reply`。

### F. 离线排队

停掉本机 amuxd，匿名再提交一份；30 秒后再启动：动作被补拉并处理（inbox 上线后对账）。

## 4. 不在这次范围

- 桌面端界面（动作卡片、面板开关）：SDLC 不允许在 worktree 里跑 `tauri:dev`，等合进 integration 后验收。
- iOS / Expo 真机。
- belayo。

## 5. 收尾

1. 测试 App：`amuxd app undeploy --id <id>`，轮询到 `uninstalled` 后再 `amuxd app delete --id <id>`。
2. `amuxd app agent disable`；测试会话保留，作为证据。
3. FC：把 `pre-main-session` 打回 `self-host` 标签后 up 一次（或等 0 点夜间部署）。
4. 迁移：默认保留（加法，main 合并后账本一致）。如果决定不合，按文件头部回滚。
5. 停掉本机 amuxd，恢复 `mcp.json`，删掉临时 `HOME`。
