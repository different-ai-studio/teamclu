# Stage 3A · 发布时保护内部接口与诊断回执

[PR #2745](https://github.com/different-ai-studio/teamclu/pull/2745) 合入 dev 的提交为 `f316b03a2`，与测试提交 `b296afa5a` 的文件树一致。[杭州 dev 发布记录](https://github.com/different-ai-studio/teamclu/actions/runs/52097238754)。范围限杭州 dev，未部署香蕉或生产。

**已正式结项。** 已接受网关配置最终一致性。撤权以配置回读和实际拒绝分别记录，不承诺立即阻断。

## 判定依据

- [公网保留条件](../../services/supabase/migrations/20261227113000_app_api_published_namespace.sql) 同时覆盖历史发布、提供方登记和签名密钥。首次发布事务提交即保留整个 `/internal/api/v1/` 前缀，停用、撤权和退役不释放。既有发布者即使从未授权也会受影响。升级前 Ops MCP 要求重新登录，未取得全量历史发布和原有路径冲突清单，后续推广前需单独盘点。
- [诊断函数](../../services/supabase/migrations/20261227114000_app_api_diagnostic_evidence.sql) 只在当前目标与可信生效回执一致时显示确认时间。提供方防护依据当前部署证据判断。两者都不能证明调用已经成功。业务结果以实际 D → Kong → E 请求为准。
- 本地模拟了 160 至 165 代之间的空回执、重试和撤权。历史第 163 代缺少可核实的分阶段日志，原因未知。新增控制器错误日志仅供后续排查。

## 本地与 CI

| 范围 | 结果 |
| --- | --- |
| 隔离 PostgreSQL 17.6 | 空库 270 条迁移，存量 268 → 270，各跑 147 个 pgTAP 文件，均无失败或隔离。两个临时容器已清理 |
| 首次发布 | Hono 与 PostgreSQL 联调使用无提供方登记的新夹具，草稿路径 200，发布后、首次授权前 404。数据库测试覆盖回滚、存量升级与零新增身份、任务和权限 |
| 入口与权限 | 模拟后端覆盖默认域名、旧别名、自定义域名、范围查询异常 503 和普通路径。覆盖审批后失权、部署变更后回执拒绝及管理员重新部署恢复 |
| Cloud API | 两套类型检查通过，3309 通过、38 跳过。OpenAPI 校验通过，17 条警告 |
| Web 与 daemon | Web 5674 通过、9 跳过，类型和改动文件 lint 通过。Rust 提示词 10 项、teamclu-apps 85 项、示例 guard 3 项通过 |
| PR CI | 适用检查全部通过，含 Windows、Linux 和数据库。iOS 构建按变更范围跳过 |

## 杭州 dev

仅用原同团队 D/E。两者有历史登记，首次发布前后的差异仅由本地新夹具证明。

### 发布核对

- [发布任务](https://github.com/different-ai-studio/teamclu/actions/runs/52097238754/job/161092277485) 成功。[预检 #645](https://github.com/different-ai-studio/teamclu-k8s/pull/645) 与 [执行 #646](https://github.com/different-ai-studio/teamclu-k8s/pull/646) 对应同一迁移计划，账本 270 → 272，迁移镜像 `ec0b650bfc8a`。执行配置启用 `DB_VERIFY_DEV_FINAL_LEDGER=1`。依据为完成的 Job 和发布清单，Actions 未单独打印最终账本验证行，未直接查库。
- [Cloud API #647](https://github.com/different-ai-studio/teamclu-k8s/pull/647) 及 heartbeat 使用 `d6cb302de3ae`，[amuxd #648](https://github.com/different-ai-studio/teamclu-k8s/pull/648) 使用 `4806d634cfbf`，均与构建产物一致。Argo CD 同步与健康检查通过，两项服务各 1 个 Ready Pod。复测健康检查 200，匿名访问提案确认列表和诊断均为 401。

### D/E 实测

- 管理员通过 Web 查看 E v7。普通成员读取已发布文档 200，管理预览与诊断均 403。D 无活动聊天会话，未额外创建会话来进入控制面板，诊断数据通过正式 API 核验。
- D `31c4a035` 授权前经 Kong 返回 404。E `7fedd09a` 部署后，目标代 177、回执代 181，授权操作 4/4 通过验签，辅助路径 3 次 404，错误方法及路径 404，缺失或错误凭据 401，E 公网内部路径 404。E v7 只发布一个操作，未在线新增第二个操作来测试部分批准。
- 第 182 代撤权，以下为同轮 UTC 时间。未在两组实测间重试配置、停用身份或更换应用版本。

| 时间 | 观察 |
| --- | --- |
| 11:22:44.619 | withdrawal_pending |
| 11:22:44.9958 | 配置回执时间，11:22:47.573 读回 182/182、confirmed、effective=false |
| 11:22:47.815 / 47.904 / 48.014 | 仍收到 3 次业务 200，验签通过 |
| 11:23:23.747 / 23.809 / 23.868 | 连续 3 次 Kong 404 noRoute |

最后一次成功距配置回执约 3.018 秒，首次采到拒绝距回执约 38.751 秒。中间没有样本，无法确定切换时刻。配置回读当即阻断的假设已被实测推翻，最终拒绝通过。

[Admin 适配器](../../services/fc/src/lib/app-api/kong-admin.ts#L128) 将表达式置为不匹配并读回配置。杭州 dev 单副本单 worker，镜像基于 Kong 3.9.4，未覆盖[默认异步刷新参数](https://github.com/Kong/kong/blob/3.9.4/kong/templates/kong_defaults.lua#L186-L187)。现象与[定时重建路由](https://github.com/Kong/kong/blob/3.9.4/kong/runloop/handler.lua#L987-L1016) 相符，缺少代理逐请求日志，不能认定具体根因或承诺固定生效时限。

恢复后 D `e9b22425`、E `46e51e47` 与原静态代码树一致，首页 200 且逐字节相同，无活动部署。D v22 和 E v32 均 suspended，无绑定 attempt，E 文档仍为 v7。两路禁用、调用方为空，目标代 184、回执代 190。5 个临时 Git key 均删除成功。

第 180 代已显示提供方 probe_passed，但授权配置仍 pending，observedAt 为空。第 181 代才显示 confirmed。业务观察字段均未模拟成功。部分批准由 [pgTAP](../../services/supabase/tests/app_api_requests.sql#L73) 检验。

首轮 4 个 QA 会话均定向退出 200，刷新 401。QA 私有登录材料已清除。专用 QA daemon 软链和 D/E Git helper 依据该 QA home 的历史启动记录恢复到可执行的 beta.142，缺少本轮启动前的逐字节元数据快照。脱敏证据 hz-dev-3a-de-1227-f477 校验通过。

### 回执语义修正

[补丁 #2746](https://github.com/different-ai-studio/teamclu/pull/2746) 的测试提交 `e1a674f62` 与 dev `33738cd3f` 文件树一致。[发布流水线](https://github.com/different-ai-studio/teamclu/actions/runs/52102612297)。仅调整诊断与解释，保留原字段含义，未调整 Kong 配置、刷新间隔或授权传播机制。新响应明确 dataPlaneState 为 unknown，旧响应缺字段同样按未知处理。调用方、提供方和 Agent 不能仅凭回执宣称已阻断。

本地 Cloud API 3309 通过、38 跳过，类型和 OpenAPI 校验通过。Web 专项 38 项、TypeScript、ESLint、daemon 提示词 10 项、示例 3 项均通过，适用 PR CI 全部通过。

[杭州 dev 补丁发布成功](https://github.com/different-ai-studio/teamclu/actions/runs/52102612297/job/161108922947)。[Cloud API #649](https://github.com/different-ai-studio/teamclu-k8s/pull/649) 与 heartbeat 对应镜像 `11ef30201198`，[amuxd #650](https://github.com/different-ai-studio/teamclu-k8s/pull/650) 对应 `35a9eb55f787`，Argo CD 同步和健康检查通过。账本 272 → 272，健康与匿名检查 200/401/401。

11:51:51.757 UTC，管理员只读复验请求 `58e1af317b1d4db58b54a231120925f7` 返回 200。目标代 184、回执代 190，desired=false、effective=false、publicationState=confirmed 与 dataPlaneState=unknown 同时成立，guardVerified 和 lastProbeAt 均为空，invokeEnabled=false。D/E 仍停用、无部署绑定，两路调用方均为空。补丁未修改权限执行逻辑，未重新部署样例或重复授权。

## 验收边界

杭州 dev 已验证配置回读、真实授权、最终撤权和清理。未证明撤权即时阻断。Web 采用同提交本地构建访问 dev，可读取 E v7。D 无活动会话，实际诊断面板仅由组件测试覆盖。未做桌面安装包端到端、额外团队实测、独立调用对连续性、两轮 60 秒续签、180 秒密钥投射或 Kong worker 重启观测。未验证未经 TeamClu 公网代理的所有历史入口。未开启业务代调。

补丁复验 2 个会话已定向注销，刷新 401。两轮共 6 个会话均已清理。复验证据 hz-dev-3a-2746-readback-f477 校验通过。两轮各保留一份脱敏证据，计划于夹具退役或 2027-01-27 复核。
