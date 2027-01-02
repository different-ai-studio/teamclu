# Stage 2C · Agent 提案、人工确认与只读诊断

**Stage 2C 正式结项。** 杭州 dev 原 D/E 已通过 Agent 提案、人工确认、真实授权与撤权复验。两端已恢复静态模板，零有效授权。平台主动调用仍关闭，首次登录的两条会话清理待确认，详见末节。

2026-12-27 本地验证。基线为 Stage 2B 的 dev 提交 `3b24481c2`，本地代码至 `5d05fc6a3`。杭州 dev 记录见下文。

## 权限与调用边界

- 同团队 Agent 可发现已发布文档。草稿和差异按 Agent 自身权限检查。输入文档只作为数据，操作示例见 [内部 API 示例](../../examples/internal-api/README.md)。
- 公开、绑定、授权、撤权、放弃、退役、申请、决策、取消均需指定人类管理员确认。十分钟内按单次摘要复核，权限、操作、部署或版本变化时拒绝陈旧批准。Agent 只读自身最小回执，结果未知按原幂等键查询。
- 诊断仅供调用方管理员使用。网关回执能证明配置状态。没有业务请求或 FC 验签证据时，实测时间与验签状态为空。撤权等待回执时不能断言已不可调用。
- 真实调试调用未交付。部署密钥读取服务与示例调用代码均无法提供绑定当前调用方部署、一次性消费、发送前复核撤权的可信执行器。`POST /invoke` 未注册，`invokeEnabled=false`。不提供任意 URL 或身份代理。
- 仍限单应用环境。网关由服务端解析。已有精确绑定的双网关减权有专项测试。A1 回填须处理提案及已冻结的部署信息，不能把待审项静默转到新的默认环境。B1 隔离和 C2 受保护环境审批仍为后续依赖。

## 本地结果

| 范围 | 结果 |
| --- | --- |
| 隔离 PostgreSQL 17.6 | 空库 267 条迁移，升级 265 → 267。两次各 146 个 pgTAP 文件，均 0 失败、0 隔离。确认专项 65 条 |
| Cloud API | 两套 TypeScript 检查通过。3,302 通过、0 失败、38 跳过，含可选外部环境、网关与本地 Supabase 依赖。OpenAPI 校验通过，17 条警告 |
| Web/Desktop | 44 个文件，434 项通过。TypeScript 和改动文件 ESLint 通过 |
| Rust 与示例 | teamclu-apps 85 项，daemon 55 项，guard 3 项通过 |
| HTTP 与数据库联调 | 用合成身份、Hono 请求和 service_role SQL 适配器验证发布、授权、撤权、重复批准和 Agent 查询。Agent 读取人工详情为 403。授权后等待密钥，撤权后等待网关回执 |
| 并发 | 两个独立 PostgreSQL 会话重叠批准同一提案，两次均返回 approved，仅一条业务回执。临时数据库已清理 |

## 杭州 dev 发布 · 2026-12-27 UTC

[功能 PR #2741](https://github.com/different-ai-studio/teamclu/pull/2741) 合并为 `001523fb9fed6142d29c6055b539697ad35348e7`。首次 CI 发现动态翻译键误报。新增前缀与静态标签检查后，适用 CI 全部通过，包括 Windows 构建。实际合并版本目录相关测试 49/49。

[第一次发布](https://github.com/different-ai-studio/teamclu/actions/runs/52080929545/job/161040040940) 经 teamclu-k8s #638–641 完成。Platform DB 267 → 269，新增 confirmations 和 diagnostics。Cloud API 与 heartbeat 于 08:45 验证，amuxd 于 08:50 验证。两项服务各 1 Ready Pod，Argo CD 同步健康，运行镜像与构建产物相符。

| 服务 | GitOps 合并提交 | 镜像 SHA-256 |
| --- | --- | --- |
| Cloud API | b7dfae2461b0fafb4e9debe709d35ea07f64993a | c627f21d50c7dd0d7402fe43d8a13dfe3154432a89e3c03a09127c4d91c84f78 |
| amuxd | a9e866ca86d45cc32d3634ec3997af994ba5fdb3 | 1de52236f7b85542784e4a3f16f7e465f10f937854dc4b4a7c7b8bb5da72263c |
| 修复后 Cloud API | 48a4b876c0d23e4fa417d2cbcfcc597ec3a16e64 | 415c044eedb485611227c15abccbcdb54763ea8e79cf3bb633d20be7fd25bf8a |

### 首轮 D/E 验收与修复

- 本机使用合并版本 amuxd 与 Web 连接杭州 dev。Agent 可以搜索、查看、校验文档，管理收件箱和诊断要求人类管理员。真实提案经 Web 管理员批准发布 E v6。普通成员可读已发布文档，草稿和他人提案 404，管理操作 403。
- 双端停用时批准 409。恢复角色后旧提案仍返回 409。重新提案申请两个接口，只批主 GET，结果 partial，第 137 代等待部署。另一个提案创建 10 分钟后双方均看到 expired，批准 409，未改变授权。
- 管理员 Agent 部署 D 后，FC 已更新，控制面却返回 app_admin_required 且保留旧版本。原因是人类审批限制影响了部署终结函数。人类管理员经正常部署路径恢复两端一致性。主请求 24/24 通过验签，未批项 3 次 404，缺凭据 401，错误方法、路径及公网访问 E 内部接口 404。撤权过程先为 withdrawal_pending，148/148 时为 no_match，主接口连续 3 次 404。恢复静态模板后第 156 代零授权。
- [修复 PR #2742](https://github.com/different-ai-studio/teamclu/pull/2742) 仅在部署终结函数恢复同团队活跃 Agent 的管理员权限校验，锁定直接或委托权限，仍要求所有者活跃。管理操作和审批保持人类限制。隔离 PG17 复现后，升级与空库各 147 个 pgTAP 文件全部通过。
- [第二次发布](https://github.com/different-ai-studio/teamclu/actions/runs/52085270287/job/161051700206) 使用 `08852a6712ad803f95bcb345b8c29d36b03e053e`，经 teamclu-k8s #642–644 于 09:14 完成。仅追加 `20261227112000_app_api_agent_deploy_receipt.sql`，账本 269 → 270，MD5 `4c3c2afc02fad37aae99a1e8e0ad3eab`。amuxd 未变。两次切换后 /healthz 200，匿名访问提案和诊断均为 401。

### 修复后复验与清理

- 原 Agent 部署 D `0124e82d` 和 E `6c0f7a88` 成功，分别登记独立 attempt，凭据与公钥版本均为 1，E 为 probe_passed。Agent 仍不能查看管理员诊断和收件箱。
- 09:15:50.249 为 verifying 160/162。09:15:53.344 与 09:15:56.434 两次采到 unknown/failed 160/163。09:15:59.600 进入 acl_pending，09:16:02.704 为 gateway_confirmed 160/164。无人工重试。两次异常采样相隔 3.09 秒，未确定底层原因。
- 主 GET 4/4 验签和标记均正确，辅助路径 3 次 404，错误路径、方法各 404，缺失与错误凭据各 401。撤权 165/165 后主路径 3 次 404，辅助路径 404。两轮合计 50 个唯一网关请求 ID，主路径授权期间共 28/28 成功。
- D `c6a063a4`、E `492712c5` 恢复原始静态代码树，线上 live、checked、idle。两端身份 suspended，不再绑定 attempt，167/173 两路均禁用、零调用方。
- 本地 QA 台账 `hz-dev-2c-qa-de-1227-f477` 共 58 项，54 项核销，3 项保留为 v6/v7 登记历史与脱敏证据。events、ops、summary.txt 三份证据的 SHA-256 已复核。所有仍持有凭据的临时会话均已注销，专用进程、临时页面和工具已清理。
- 1 项清理未确认。首次团队激活时两次返回的刷新会话未使用，响应未留存。请求分别为 08:25:48.988 `7901d5a2d9b14d498e9c6d6c72e6bb8f` 和 08:28:25.253 `085d3e081c7b4b478ee38f05690e0261`。现有接口不能按请求 ID 定向注销。未全局登出，待账号侧确认过期或定向清理。
- 真实请求来自 D 的测试版本，经内网 Kong 到 E。平台 invoke 仍关闭。第二轮自动审批限定 D 经 Kong 请求，拒绝重复直测 E 公网入口，仅有首轮 404 证据。未直接观测 Kong Admin、Pod 或 worker 重启，未在线实测人员撤权、跨团队、独立调用方连续性、多环境及原生 Tauri。未部署香蕉或生产。
