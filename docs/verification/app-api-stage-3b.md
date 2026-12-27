# Stage 3B · 调用方自行验证与平台代调评审

## 决策

**Stage 3B 已正式结项。** 本次验收范围为调用方单次验证示例、Agent 操作指引及平台代调关闭检查。开放平台代调须另行评审。

保留管理员只读诊断和 [调用方单次验证示例](../../examples/internal-api/README.md#由调用方人工验证一次杭州-dev)。[路由注册](../../services/fc/src/lib/routes/app-api-diagnostics.ts) 不注册 POST /invoke。诊断继续报告 invokeEnabled=false。没有新增凭据接收端、业务请求代理、审批表或后台消费任务。

## 为什么不能证明当前部署

[隔离测试](../../services/fc/test/app-api/catalog-invoke-boundary.test.ts) 用同一合成登记记录、两个版本、两个部署 attempt 和模拟数据库回执执行真实的[凭据注入](../../services/fc/src/lib/app-api/deploy-receipt.ts)与[路由编译](../../services/fc/src/lib/app-api/kong-route-spec.ts)。两个部署的版本不同，但用户名和密码相同。ACL 按调用方 App 判断，源站插件中的 attempt 属于提供方。部署完成时的制品回读不能证明哪一个进程发送了后续请求。测试不假设旧部署仍在线，也不证明其网络可达性。

| 方案 | 能证明什么 | 未解决的问题 |
| --- | --- | --- |
| 调用方部署内组件 | 可复用实际内网路径和原有凭据 | 同一业务进程可以读到凭据。尚无独立于业务代码、绑定当前 attempt 的不可导出身份，也无 ZIP 和自定义镜像统一的受信执行环境 |
| 独立私网执行服务 | 可集中调度和审计 | 复制调用方 Basic 只能证明持有凭据，服务本身会取得代调能力。拒绝托管或转交凭据 |

## 允许的验证

人工复核提供方许可、当前部署和有效授权，调用方管理员每次单独确认。仅在调用方执行固定无参数 GET。示例每次运行最多发一次请求，不跟随跳转，不打印业务内容。断连或超时按未知处理，先查业务计数和网关记录。人工重复启动不受平台防重保护。Agent 只提建议，不获取凭据或发请求。撤权以实际网关拒绝另验，不能从配置回读推断。

## 重新评审的条件

1. 隔离证明业务代码无法冒用发送组件。将单次挑战、调用方当前部署和实际发送绑定。旧实例、同制品重部署、跨网关和私网代发均不得发送业务请求。
2. 服务端冻结团队、双方 App 和不可变应用环境 ID、平台解析的 gatewayEnvironmentId、双方部署、操作、契约与授权版本、发起人和确认人。不得用网关 ID 代替应用环境 ID。无唯一上下文时拒绝。
3. 提供方明确允许无副作用的固定 GET，调用方管理员逐次确认。任务短时有效，发送前重新校验绑定、授权和权限。过期、撤权、换版、失权应产生零次发送。并发原子领取最多一次。发送后崩溃记未知，禁止自动重发。
4. 单独审查、默认关闭。用业务计数、Kong 请求 ID、审计和当前 FC 身份交叉验证。未满足条件前不启用平台 invoke，也不以公开调试入口代替。

## 本地验证

基线 dev `33738cd3f`。7 种预留 invoke 请求均为 404，测试未观察到特权客户端、RPC 或全局 fetch 调用。回环 HTTP 使用合成凭据，覆盖固定 GET、未配置、拒绝外部输入、跳转、协议升级、断连和超时。没有调用实际 FC，也未给平台添加业务执行器。

| 范围 | 结果 |
| --- | --- |
| Cloud API | 类型检查通过，3311 通过、38 跳过 |
| 隔离 PostgreSQL 17.6 | 空库 270 条本地迁移，147 个 pgTAP 文件全部通过，临时容器已清理 |
| Web | 内部 API 和双语专项 38 项通过 |
| Rust | daemon 提示词 11 项、teamclu-apps 85 项通过 |
| Node 示例 | 9 项通过，超时为 unknown，服务端仅收到一次请求 |

本阶段未增加数据库迁移。未验证受信执行器、实际业务端计数、跨部署抢占或故障恢复。上述结果不能作为开放平台代调的依据。

## 杭州 dev 发布核对

[Stage 3B PR #2748](https://github.com/different-ai-studio/teamclu/pull/2748) 的 11 项 CI 检查通过，iOS 构建按变更范围跳过。测试提交 `0a33be935` 与合并提交 `757d8c02f` 文件树一致。只部署杭州 dev。

| 实际组件 | 证据 |
| --- | --- |
| amuxd | [3B 发布](https://github.com/different-ai-studio/teamclu/actions/runs/52107689455/job/161135196547) 更新 [GitOps #654](https://github.com/different-ai-studio/teamclu-k8s/pull/654)，源 `757d8c02f`，镜像摘要前缀 `d4003c0fc394` |
| Cloud API 和 heartbeat | [A1 发布](https://github.com/different-ai-studio/teamclu/actions/runs/52110024196/job/161131656047) 先完成 [GitOps #653](https://github.com/different-ai-studio/teamclu-k8s/pull/653)，源 `1353a73b8` 包含 3B，镜像摘要前缀 `05be434038b4`。3B 流程识别到较新版本并保留它 |
| 数据库 | A1 预检及执行将账本从 272 更新至 286。3B 未执行迁移 |

两个服务各 1 个 Ready Pod，实际镜像匹配，Argo CD 同步及健康检查通过。健康检查 200，匿名访问提案确认列表和诊断均为 401。按实际 Cloud API 源码复核，POST /invoke 未注册。在同一提交补跑诊断、调用边界、接口契约和 Kong 运行时测试，17 项通过。

### 原 D/E 只读验收

- 2026-12-27 12:59:57 UTC，管理员诊断请求 `9cbec2f2b0864af69fa049380cfc3518` 返回 200。目标代 184、回执代 190，desired 和 effective 均为 false，no_match、publicationState=confirmed、dataPlaneState=unknown、invokeEnabled=false，业务观察字段为空。
- 原同团队 D/E 未启用多环境。代码仍为 `e9b22425` 和 `46e51e47`，身份 v22 和 v32 均停用，未绑定部署。D 无路由，E 两条路由均禁用且零调用方。测试提交本地构建的 Web 和 dev API 均读到 E v7。
- QA 独立复核本地示例 9 项、FC 边界 2 项、daemon 提示词专项 1 项。未访问真实 invoke 或业务路径，未部署或变更 D/E，未验证平台代调或实际业务请求。未部署香蕉或生产。
- 两条 QA 会话均定向注销，刷新复查 401。临时页面、服务和文件已清理。台账 hz-dev-3b-readback-f477 共 7 项，6 项核销，保留 1 份已校验脱敏证据，夹具退役或 2027-01-27 复核。
