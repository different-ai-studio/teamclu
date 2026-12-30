# C2 第一批 · 上线申请与真人审批

本地基于 dev 的 d3c05184e。验收边界止于「待上线」。不派发 Agent，不合并业务 PR，不变更 FC、数据库业务内容或流量。

## 本地验证

| 场景 | 验证入口 | 预期 |
|---|---|---|
| 提交与冻结 | services/supabase/tests/app_promotion_requests.test.sql | 只接受仍在服的源 Release。固定目标部署、策略、分支、树、制品和迁移摘要。同键异内容拒绝。后续开发不能替换候选 |
| 真人与审批目标 | services/supabase/tests/app_promotion_policy.test.sql | 无环境读取权的指定审批人只发现授权的目标。撤权后消失。禁止自批与重复决定。批准有效期 168 小时 |
| 源码评审 | services/fc/test/app-environments/c2-forge.test.ts | 托管 Gitea 使用固定快照，已包含则免建 PR。校验仓库、作者、源和目标。CI 和分支保护在合并时独立复核。合并工具不对客户端开放 |
| 终态对账 | services/fc/test/app-environments/c2-requests.test.ts | 拒绝或撤回与创建 PR 并发时只关闭本申请专建的 PR。确认失败可按原决定重试。无法证明已撤回则不关闭 |
| Desktop | packages/app/src/components/apps/__tests__/PromotionRequests.test.tsx | 选择在服来源，查看说明、版本和原生仓库差异入口。审批不会发起执行。无源码权限时 Gitea 仍须独立鉴权 |

运行 Cloud API 测试时进入 services/fc，执行 `node_modules/.bin/tsc -p tsconfig.test.json` 和 `node --import tsx --test test/app-environments/*.test.ts test/repository-contract.test.ts test/routes-apps.test.ts`。数据库用断网的一次性 PostgreSQL 全量迁移后运行三组 C2 pgTAP，另测分离 owner。Desktop 用 Vitest 和 tsc。

## C2 会话验证 MVP

1. 审批人选择本机 Agent 和新建的专用会话。调用方通过 Desktop 的 `bindPromotionSession` 交给本机 amuxd 解析。会话需关联该应用，且仅含委派人与 Agent，首次绑定限创建后十分钟。工作会话和主会话不可用。
2. Cloud API 的 `requests/{requestId}/session/issue` 复核申请、目标、真人权限及 Agent 共享范围。复用现有 Agent 签名配置，独立 audience，最长 60 秒，同时受审批有效期限制。授权仅经可信 Desktop 传入 amuxd 内存，禁止进入聊天、日志或持久化存储。
3. 本机进程通过 Unix socket 请求 `POST /v1/promotion-session/verify`。amuxd 依靠内核提供的进程身份和当前宿主注册记录判定唯一会话。Cloud 用 Agent 登录身份和授权复核数据库中的当前委派。信任边界包括本机 Desktop 与 amuxd，Cloud 不独立证明 PID。回执只用于身份预检，未来的上线操作仍需在写入时复核。
4. 安装失败时尝试撤销，原委派人也可用 `revokePromotionSession` 撤销。取消申请同步关闭身份记录。真实执行仍受恢复流程限制。

本地验证覆盖 Cloud 路由与授权隔离、真实 Unix socket 对模拟 Cloud、Desktop 绑定服务及隔离 PostgreSQL。各层分别验证，未串联真实 Dev。运行时目前仅 Pi 注册必要的 PID 和工作树，其他后端、远程 Agent、Windows 或会话归属不明确时拒绝。Desktop 尚未接入选择和派发界面。

## 未开放与待验证

- 现有环境保持原策略。新策略写入口和编辑按钮关闭。人工审批在隔离库预设策略下验证。默认自由发布可由双端管理员提交免审晋升；单环境沿用现有发布。
- Git 使用模拟 Gitea 响应。上线前应在真实私有样本核对分支、PR 归属、Diff 语义、CI、重试和并发撤回。GitHub 暂不支持自动建单。真实 Desktop、线上角色和 Dev 迁移未验。
- Dev 联验前核对既有 AGENT_MANAGEMENT_GRANT_SECRET 配置及迁移角色在 app_agent_sessions、action_session_scopes、app_environment_work_sessions 上的 TRIGGER 权限。两个会话共用一个 Agent 时，错误会话、过期设备代次、撤销共享后均须拒绝。单凭 bearer 和客户端传入的 Session ID 不得授权。
- 实际上线、配置及下线申请的执行、通知与到期自动收尾、网关联验另行验收。未打通恢复前不能以新保护策略阻断现有用户的正常操作。
