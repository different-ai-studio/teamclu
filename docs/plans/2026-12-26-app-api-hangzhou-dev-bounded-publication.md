# 杭州 dev App API 一次性自动发布实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**目标。** 在杭州 dev 用 TeamClu 管理 API 修改授权，让有期限的发布任务自动把授权及撤权收敛到同一实例的真实内网 Kong，并分别留下数据库发布回执和 App 调用证据。

**架构。** 在杭州 ACK 运行一次性 Job，使用隔离的控制面验收数据库、真实 Cloud API 管理路由与发布服务、Postgres 模式 Kong、现有 publisher 的单批处理逻辑，以及原两只同团队 QA App。共享 dev 控制面、发布队列和长期发布开关保持原状。GitOps 负责启动及清理 Job。

**技术栈。** Hono、Node app-api-runtime、TeamClu PostgreSQL 发布 RPC、Kong OSS 3.9.4 兼容镜像、杭州 ACK 和真实 FC。

**设计依据。** [Stage 1 实施计划](2026-12-05-app-api-stage-one.md) · [双 Kong 和 FC 入口设计](../specs/2026-11-02-app-gateway-fc-authorization-paths.md) · [发布器本地验收](../verification/2026-12-23-app-api-stage-one-publisher.md) · [杭州 dev 手动验收 Job](https://github.com/different-ai-studio/teamclu-k8s/pull/550) · [杭州 dev 清理](https://github.com/different-ai-studio/teamclu-k8s/pull/551)

## 结项判定

现有代码、本地自动发布、杭州 dev 管理权限、真实 Kong 手动授权和撤权以及 FC 两层验签均有通过证据。建议关闭「Stage 1 开发与隔离验收」里程碑，保留「杭州 dev 自动发布验收」作为 Stage 1 发布结项条件。常驻网关、上线开关及香蕉部署不在本轮实施范围。接口目录、审批及 Agent 产品功能沿用各自计划。

## 全局约束

- 仅杭州 dev，使用最近一次验收的同团队 QA A 和 QA B。实例仍只允许这两个 App 身份，不创建新 FC App，不引入第三个 App 或团队。
- 共享 dev Cloud API 继续保持 `APP_API_STAGE_ONE_PUBLISHER_ENABLED=false`，保留 A/B 白名单。没有常驻发布进程、定时任务、共享 Kong 配置变更或香蕉部署。
- 一次性 Job 使用独立的逻辑环境 ID、数据库和专属 Kong PostgreSQL。真实 QA FC 的部署和身份仍使用正常产品流程。隔离控制面使用同一版有效迁移和生产应用代码，只准备 A/B 所需最小记录。禁止把共享环境发布任务复制给临时 Kong，禁止给共享环境写成功回执或修改其 publisher 归属。
- 隔离测试只用一次性服务令牌、调用凭据及签名材料。使用正常的密钥投影和部署回执契约。测试代码不伪造 checked 状态，不直接插入成功发布回执，不输出 Basic 密码、JWT 或私钥。
- 只测试 B 下 `GET /internal/api/v1/stage-one-qa` 对 A 的授权。使用新路由 ID 和独立环境 ID，不覆盖上次保留的共享 dev 禁用路由。Admin API 只绑定 Pod 回环，代理不暴露公网。
- 验收范围是同代码、同迁移、杭州 dev 真实基础设施上的独立验证实例。共享 dev Cloud API 到常驻 Kong 的上线验收单独进行。

## 评审重点

| 条件 | 预期 | 任务 |
| --- | --- | --- |
| 共享发布关着，且管理 API 配了 A/B 白名单 | 共享发布入口仍不可访问。临时 runner 有独立边界 | 1、2 |
| 重复提交同一个幂等键或租约已经失效 | 不重复推进 generation，不写入虚假成功回执 | 2、4 |
| B 公钥与私钥投影不匹配，或可用部署回执缺失 | 授权不开放，发布失败可定位 | 2、3 |
| Kong Admin 读回成功但代理仍有短时缓存 | 分别记录回执及代理达到预期的时间，只有两者通过才算验收成功 | 4 |
| Job 超时或 Admin 写入结果未知 | 停止新领取，保留现有 fence 语义，按边界退出和回收工具资源 | 2、5 |

## 实施任务

### 1. 确认隔离环境和起始证据

**参考文件。** `services/fc/src/lib/app-api/publisher-control-plane.ts`、`services/supabase/migrations/20261223091000_app_api_stage_one_fencing.sql`、`docs/release/hangzhou-dev.md`。

- [ ] 记录 dev 发布镜像、迁移状态、A/B 同团队关系、B FC 私网触发器、A/B 当前部署版本和正常恢复方案。确认共享发布 flag 关闭、A/B 白名单有效以及共享队列基线。
- [ ] 确认隔离测试可以使用同一套迁移和真实 RPC，并通过正常契约准备 A 凭据与 B 部署、签名材料。授权使用真实管理员身份，普通成员的拒绝路径也从正式 API 进入。若真实身份接入需要独立 QA 会话服务，可将其限制在该实例；固定模拟身份的结果只能作为本地集成证据。
- [ ] 验证对共享状态的隔离。在首次 claim 前检查隔离环境 ID、数据库实例、备份/恢复方式及专属 Kong 数据库。证明不存在共享 namespace 的 publisher service token 或 Kong Admin 地址被误用的路径。任何一项不明则继续本地验证，暂停实际杭州 Job。

### 2. 复用正式发布链，加入有界执行入口

**主要文件。** `services/app-api-runtime/src/stage-one-publisher.ts`、`services/app-api-runtime/src/main.ts`、`services/fc/src/lib/app-api/publisher-control-plane.ts`。优先扩展 `services/app-api-runtime/test/stage-one-publisher.test.mjs` 和 `services/fc/test/app-api/publisher-kong-live.test.ts`。

- [ ] 先写失败用例，验证默认入口关闭、QA Job 到期停止领取、普通进程不能打开验收入口、过期或非预期 generation 不能写 Kong、Admin 写结果不确定时不交接锁也不生成成功回执。
- [ ] 提取可复用的领取与发布步骤。验收入口在临时进程中通过显式参数和独立且有期限的服务身份启用，复用 `claim → snapshot → prepare/renew → Kong 写入与读回 → finish`，保留现有快照、部署、私钥投影和租约检查。feed 只对临时实例的私有地址开放。
- [ ] Job 在同一实例内等待并处理授权和撤权两个预期 generation。验收进程上限先设 12 分钟，Job 上限先设 15 分钟，二者都使用本轮签发的绝对截止时间。作业完成后通过 TTL 回收。处理中先撤回受影响路由再开放下一版。进程启动、领取、成功回执及拒绝原因只记安全字段。共享 Cloud API 的默认分支和 allowlist 判断保持可回归验证。
- [ ] 先运行 runtime 全量测试、FC 定向测试及真实 Kong 本地测试。验证原有持续模式回归不退化。若无法复用生产逻辑，停止将替代流程称为自动发布验收。

### 3. 复用临时 Job 与真实 FC 的验收拓扑

**GitOps 参考。** `teamclu-service/cloud-api/dev/` 下 PR #550 的单次验收清单。由 Kubernetes 专职 agent 执行环境部分；数据库和 QA 各自负责对应验收。

- [ ] 在杭州 dev 的临时 Job 中运行真实 Postgres 模式 Kong、隔离控制面和有界 worker，固定已审核的镜像。准备两个独立数据库或等效的硬隔离访问边界，避免 Kong 自身数据库与业务验收数据混用。依赖用受限网络策略，短期秘密只供对应容器使用，配置完成后验证无长期 workload。
- [ ] 正常准备 A 的专用调用凭据和 B 的临时公钥、受保护接口及部署回执。核对数据库使用的 B 私网 HTTPS upstream 与当前 `fc_endpoint` 精确相符。验收后恢复原源码和配置。A 的身份由运行器使用本次受限凭据发请求，若另测 A 的 FC 主动调用，单独记录其网络路径。
- [ ] 解决测试请求在现有 FC JWT-only 入口所需的原生 HS256。最小复用上次做法，由受信验收驱动只对这条 B 源站签发并注入原生头；A App、客户端和工件不接触 HS256 签名材料。由 Kong 正常签 RS256，B 正常验证。该做法验证本轮发布链，生产接入还需要验证受信入口如何提供 HS256。缺原生 JWT 对照仍应在 FC 侧被拒并可归因。
- [ ] 部署前逐项评审独立身份、临时生命周期、两库隔离、健康检查、撤回和清理。仅经杭州 dev 常规流程部署，经本轮授权之后推送和激活。共享发布器开关不变。

### 4. 从管理 API 到真实调用跑授权和撤权

- [ ] 初始路由禁用或不存在。用相同 A 凭据和相同请求打 Kong，确认 `404`、无上游。校验普通成员写入被拒，且不生成新的 generation。无须对第三个 App 发请求。
- [ ] B 管理员经正常 `PUT /v1/apps/{appId}/internal-api/routes/{routeId}` 提交 `GET`、精确路径及 `callerAppIds:[A]`，使用正确的 `expectedVersion` 和新幂等键，记录授权 generation G1。重放同一请求，确认版本及 generation 不变。
- [ ] 有界 worker 自行领取 G1，执行正式 Admin 路径并记录真实 `app_api_gateway_releases` 的 generation 和 snapshot hash。等待代理独立通过。A 请求获得 B 的 `200` 及 RS256 身份证明，错误口令 `401`，不匹配的方法或路径 `404`。
- [ ] B 管理员用当前版本、另一幂等键撤销唯一 A，保存 `enabled:false, callerAppIds:[]` 并记录 G2 > G1。当前 API 对启用路由要求至少一个 caller，因此此路径预期是 `404`。已有本地测试覆盖保留其他调用方时拒绝被撤方的 `403`；本轮杭州 dev 不为此新加 App。
- [ ] 有界 worker 自行处理 G2。确认同一个 Kong 读回到禁止匹配状态，产生独立撤权回执。同一个 A 请求连续取得 `404`，无 B 上游调用，记录管理写入、ACK、实际生效三个时间点。以连续 3 次相同结果作为本轮收敛检查，不把实测秒数写成产品 SLA。
- [ ] 管理读接口目前可能始终显示 `pending` 且 `appliedGeneration:null`。汇总时用隔离环境的 release ledger、Kong 读回及实际请求作验收，保留该用户界面缺口。后续应按路由和 generation 做可验证的关联，避免把环境级成功直接当成每条路由都已生效。

### 5. 验收、清理与进入下一迭代

- [ ] 在硬截止前停止领取并关闭临时运行器；若写入结果不确定，先封停临时代理，保留锁及脱敏证据，禁止用另一 worker 接管。恢复 B 的正常部署，若 A 的部署或密钥也做了临时更改，按原基线恢复 A。
- [ ] 核对共享 dev publisher 继续关闭，QA 白名单保持原样，共享环境无本轮 claim 或 release 变化。验收数据库回执先导出脱敏证据，再删除隔离资源。验证 Job、Pod、配置、临时秘密及两套数据库资源按设计收回。
- [ ] 在报告中记录 G1/G2、独立回执、正反向请求、清理结果以及隔离测试范围。全部通过后可关闭 Stage 1 的杭州 dev 自动发布验收项。常驻 Kong 接入、真实运维身份和入口签发、单写者恢复、面向用户的发布状态和灰度开关仍是后续上线决策。

## 实施前核查记录

- 当前部署正式 RPC 只在真实 FC 回读匹配时确认 A 的调用凭据。B 的部署回执保存公钥投影和指纹，独立的 RS256 验签就绪位仍由发布准入检查。旧的本地 Kong 夹具只证明历史 ACK 路径，新测试应覆盖当前部署回执迁移。
- 当前部署状态接口暴露发布版本和运行信息，缺少可用于重新确认凭据安装的完整部署证明。`TEAMCLU_INTERNAL_API_*` 是产品保留的环境变量，由可信部署服务设置。临时 Job 无法通过普通 App 环境变量 API 安装隔离凭据。
- 单次 Job 如需准备真实回执，优先验证是否已有受信的 A/B 部署能力可在职权限定的边界内工作。阿里云 `GetFunction` 的 RAM 资源范围为 `*`，响应包含函数环境变量，因此不能把现有共享部署角色移交给验收 Job。若没有现成能力，需单独批准受信部署服务侧的限定证明，绑定本次 run、两个 App、部署 attempt 和提供商证据，只导出脱敏事实。同一次部署的输入、产物、原生入口和 B 正反向验证应一致。[FC GetFunction 授权信息](https://www.alibabacloud.com/help/en/functioncompute/api-fc-2023-03-30-getfunction)

## 本轮本地验收与杭州 dev 前置项

- 私有有界 publisher 与共享入口分开。测试从正常管理 API PUT 写入授权及撤权，由真实 PostgreSQL 模式 Kong 收敛。隔离控制面复用当前 SQL 最终确认事务，FC 提供商回读部分使用本地夹具。真实 Kong 通过两项测试，分别覆盖持续模式基线和一次性模式。一次性运行得到 G1=7、G2=8 的两条持久发布回执，同一个 A 请求依次返回 `404 → 200 → 404`，中间由 App 夹具验证 RS256。重复授权写入未推进 generation，普通成员未能写入。共享入口在本地对照中返回 404。
- 杭州 dev 只做了只读核查。本轮没有部署验收 Job，没有重部署 A/B，也没有产生共享授权或发布回执。独立部署服务尚不能以限定原 A/B 的权限完成真实 provider 回读并把结果交给隔离控制面。下一动作是确认或批准适用于此验收的受信部署端证明交接，在现有凭据边界内验证后，再启动临时 Job。

本地已加上独立监听器和原生 PostgreSQL 的 scope/claim 适配层。Job 必须在非共享、全新数据库完成 bootstrap，接受仅本次截止前可用的专用数据库角色。官方迁移不包含这个 bootstrap。临时运行器不接收共享的部署身份。部署证明交接还须覆盖 A 实际凭据投影及 B 当前签名验签就绪，任何未核对的 provider 证据都不能填充为正式验收回执。

## 受信部署回执交接

杭州 dev 的受信 Cloud API 保留提供商权限。默认不开启临时监听器。运行时仅绑定回环，经独立私网 TLS 通路交接。每份 Ed25519 回执绑定完整的 run scope、隔离环境、原 A/B、两个 deployment attempt、精确私网 FC 入口和截止时间。签发前比对已提交的正常部署回执和当前 FC 写入标记、制品、A 的一次性调用凭据投影及 B 的公钥，然后重新核对当前部署。临时 Job 只有公钥和本轮专用凭据。

真实 A/B 的准备及恢复走正常 App 管理员部署。正常部署可使原 QA App 的共享准备状态失效。共享环境上的授权写入、发布任务领取和发布回执仍保持停用或不执行。A 的新凭据仅安装到本次 QA 环境变量，B 使用本轮公钥。隔离导入器验证签名、独立密文和公钥绑定后调用正式的事务。B 的签名就绪由受保护路径的正反向调用另行确认，并绑定同一份最新回执。

B 的原生令牌由现有受信服务签发，有效期不超过 60 秒。FC 在原生入口按 B 函数验证令牌。验收程序将调用限制为 `GET /internal/api/v1/stage-one-qa`，可信服务先确认 B 的私网入口及无旁路。保持 B 的部署及入口配置稳定直至最后一枚已签发的原生令牌过期。成功结果记录最后过期时间，失败时按完整 run cutoff 度过安全等待期后恢复。

`services/fc/src/qa-handoff-job.ts` 是隔离 Job 入口。按顺序在全新的本地验收 PG 应用正式迁移及 `services/fc/sql/` 下的三个 Job bootstrap，准备限定的 importer、publisher 和 operator 用户，分别使用不同的 SCRAM 密码和本轮过期时间。Job 通过标准管理 PUT 执行授权与撤权，以正式 release ledger 和真实 Kong 请求双重验证。bootstrap 文件在标准 Cloud API 镜像发行层之外，须随本轮审核工件提供。受信服务的任何 provider、共享数据库、FC 源站 keyring 凭据均留在原信任域。

### 本地实证

- 本轮 40 项 handoff、原生 PostgreSQL 及真实回环 HTTP 测试全部通过。另有提供商请求边界、ACL 和 Node HTTP 条件测试通过。
- 使用同一版本代码在全新的 PostgreSQL 模式真实 Kong 上复验既有发布器，2 项通过。一次性 G1/G2 回执和请求均通过，涵盖正确调用方的 RS256 验签和撤权后的路由失效。回执交接与真实 Kong 的证据为不同的本地运行。
- 杭州 ACK 只读确认现有操作者可在 teamclu-dev 创建/删除临时 Secret，具备 Pod exec 权限。现有 Cloud API 的相关入站规则仅允许 9000，独立 9443 交接规则仍需在渲染后核对。权限检查未创建或读取 Secret。

隔离 Job 的 receipt LOGIN 只交给主进程中的签名验收与导入代码。它不投影给 Kong、发布子进程和 TLS sidecar。SQL 包装器绑定同一 run、App、attempt 和截止时间；Ed25519 验签和 B 的不透明探测见证由该主进程完成。每次失败后销毁本次数据库和回环代理，保留脱敏证据，不重用运行 ID、凭据、已确认回执或残留锁。
