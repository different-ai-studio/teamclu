# Stage 4B.3 Implementation Plan · 内网 Kong 环境隔离与撤出确认

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal** 让同团队 A.Test 仅能通过唯一共同内网网关调用 B.Prod 的指定方法和精确路径。用真实代理和应用验证授权、撤权、热加钥及下线重发。

**Architecture** 复用 Cloud API 直管的数据库模式 Kong、每网关串行租约及现有密钥写入器。将 4B.2 的意图、部署证明与真实代理读回按版本关联。配置写入、网关确认和实际请求分别留证。

**Tech Stack** TypeScript、PostgreSQL 17、pgTAP、Kong、Basic Auth、ACL、RS256、Node.js 测试。插件由现有 fork 的维护任务交付。

**Spec** [4B.2 基线](../../verification/app-api-stage-4b2.md)、[凭据生命周期](2026-12-28-app-api-stage-4b2-retirement.md)、[原入口设计](../../specs/2026-11-02-app-gateway-fc-authorization-paths.md)。多环境工作树 app-env-design 的 A2/B1 v1 以及 2026-12-24-application-environments-design.md §8.1 的 API2/API3 验收口径摘录如下，执行时以联合确认的新版本为准。

## 2026-12-29 本地实施更新

4B.2 已合并并完成杭州 dev 验收。Task 9–14 的本地证据、跨 owner 权限窗口和剩余依赖见[运行时记录](../../verification/app-api-stage-4b3-runtime.md)。保留 B1 现有限制。Task 8 仍未启动，平台 invoke 关闭。

## 立项时的进度和分工

2026-12-28 的计划基于 [#2770](https://github.com/different-ai-studio/teamclu/pull/2770) 的 cdc77d4cc。4B.2 仅本地通过。B1 [#2769](https://github.com/different-ai-studio/teamclu/pull/2769) 已合入 dev。D1 在成员权限 403 处受阻，分离 owner 的修复见 [#2771](https://github.com/different-ai-studio/teamclu/pull/2771)。权限修复在两种 owner 布局下通过本地专项，远端数据库测试已过，D1 仍需部署复验。本次未看到 D2、D3 或 API2/API3 通过记录。API2/API3 是联合验收项，不能等另一个任务独自交付。

| 责任 | 交付与依赖 |
| --- | --- |
| 多环境 B1 | 明确应用环境、权限、有效私网源站和在服 deployment/attempt。D1 权限复验、D2 双环境独立部署与 D3 回收分别支撑对应在线场景。提供真实回滚能力的状态 |
| 内部 API 4B.3 | 身份、路由、密钥交付、控制器、实际撤出观察器及本地矩阵。配合 B1 验 API2、API3 |
| 插件维护方 | 双读兼容的 schema、签发逻辑、失效策略、镜像摘要与契约测试。在兼容镜像可用前仅做本地模拟，真实代理不能标通过 |
| 4B.4、C2 | 用户和 Agent 的显式双端管理、申请和提案迁移，受保护目标的变更审批。4B.3 只验证旧接口拒绝及受信事务，不宣称新管理入口已交付 |

可以从 4B.2 固定 SHA 做隔离本地开发。合并后从最新 origin/dev 建任务分支，先比对 squash 后实际文件与最新迁移顺序。#2771 的迁移时间早于 4B.2，联合升级前核对实际账本、补迁顺序及不同函数 owner 的执行权限。不得重写已应用迁移。

## Global Constraints

- 平台 invoke 全程关闭。无独立 Publisher，不动公网入口、客户域名、生产和香蕉。FC 到内网 Kong 使用私网 HTTP，Admin 仅 Cloud API 可达，Kong 到 FC 沿用受信 HTTPS、证书校验和已有入口保护。测试不经平台 invoke。
- 每个授权显式指定两个 App 和两个不可变应用环境 ID，目标环境 Admin 决定。同团队、唯一共同网关、有效发布操作、精确 method/path、非冻结，受保护目标 C2 前拒绝。禁止按同名或当前默认环境补齐。默认零授权，不恢复 App 白名单。
- 以下 v2 格式、开关和内部接口均为实施提案。新增 APP_API_SCOPED_KONG_ENABLED 默认 false，只控制新投影准入；停止新授权时撤权、撤出、清理仍可运行。旧 v1 保持原 ID、凭据、禁用状态与原始初始环境。未完成联合验收前不解除 B1 旧关联双向拦截。
- 不在数据库事务内访问 Kong、FC 或密钥服务。仅服务端可信观察器提交回执，禁止客户端提供快照、源站、网关集合或凭据。日志、审计和报告不含密文、明文、JWT、私钥或完整请求头。

## Review Focus

1. 同 App 双环境同方法同路径仍会串路由，任务 1、4、7 检查 Host、ACL 和源站三者。
2. 新密钥已写入但代理未加载，任务 2、3、7 验证流量不提前开放、旧调用不间断。
3. 在服指针恢复为旧值或切换默认环境，任务 5、7 检查新旧回执及空授权。
4. 网关读回失败、租约丢失、两份 ACK 并发和旧任务晚到，任务 5、6 检查拒绝误报和恢复。
5. 共享 Consumer 或提供方密钥仍有其他授权，任务 4、6、7 验证选择性撤权和未受影响的保留流量。

## 状态和重试

| 条件 | 允许的操作 | 必须保留的证据 |
| --- | --- | --- |
| 身份或部署缺失 | 仅准备，等待各自确认部署 | 授权意图与两端版本 |
| 部署证据齐备，首次 gateway ACK 尚无 | 在租约内写入并核验，不报告就绪 | 请求、投影代次、部署及路由绑定 |
| 当前 ACK 和代理证据一致 | 报告已确认，继续观察漂移 | 读回摘要和时间 |
| 撤权或下线已提交 | 立即废止旧回执，优先执行撤出 | 意图失效时间、实际拒绝时间分开记录 |
| 部分确认或外部结果未知 | 阻止释放，重新读取或人工核验 | 逐身份回执与未完成操作 |

## 文件与执行约定

下文 F 指 services/fc/src/lib/app-api，T 指 services/fc/test/app-api，M 指 services/supabase/migrations，P 指 services/supabase/tests，W 指 services/app-api-key-writer。新增迁移按任务顺序使用仓库最新版本之后未占用的 14 位时间戳，文件后缀如下。SQL 函数均在 amux，表启用 RLS，撤销直接读写，按用途授予指定服务执行权。

每个任务按下列顺序执行。先写所列断言，运行同一命令确认因目标行为缺失而失败。完成实现后重复命令，要求相关断言全部通过且无意外跳过。SQL 在独立迁移库从 services/supabase/tests 执行 `bash run.sh 文件名`，FC 从 services/fc 执行 `node --import tsx --test test/app-api/文件名`。提交限定任务文件，按规格与质量独立审查后再依赖其接口。任务 1 后可并行开展 2、3，4 依赖 1–3，5、6 共享同一代次协议，7、8 顺序执行。

服务接口约定使用 services/fc/src/lib/app-environments/snapshot.ts 的 SnapshotTransaction 与 F/environment-scope.ts 的 ApiEdgeInput。F/scoped-bindings.ts 导出 ScopedPlacement 与 ScopedBinding，F/scoped-projection.ts 导出 ScopedAttempt 和 KongObservation。提案中所有 UUID 均使用规范小写形式，版本比较采用数据库原精度。开发顺序先让缺失行为的测试失败，再实现并运行列出的命令，审查通过后提交。

[Task 1–3 本地验证记录](../../verification/app-api-stage-4b3.md) · [Kong v2 联调契约](../../specs/2026-12-28-app-api-kong-v2-contract.md)

勾选仅表示本地子项通过。Task 2 已取得本地 arm64 插件镜像与验证记录。Task 3 的常驻热加载仍需验收。Task 6 须处理已领取但尚未登记的外部写入。确认无引用并完成撤出前，保留原任务与键标识，禁止报告外部释放。

### Task 1 · 固定身份、放置和目标地址

- [x] 新增 P/app_api_scoped_bindings.sql 与 T/scoped-bindings.test.ts。A.Test、A.Prod 各有独立 Caller，B.Test、B.Prod 在同一网关提供 GET /internal/api/v1/items。断言两条目标 Host 不同、调用用户名不同、同一身份重试稳定，改名与切默认不变。空交集、多交集、源站不属该环境、外团队和未发布操作均拒绝。
- [x] 新增 M/*_app_api_scoped_bindings.sql、F/scoped-bindings.ts。定义 ScopedBinding 含 gatewayEnvironmentId、teamId、appId、appEnvironmentId、reservationId、role、revision。数据库为每个目标持久分配随机 hostId，唯一键为网关和目标环境，完整 Host 唯一。新来源取自 B1 已验证部署绑定，缺少独占函数、触发器、部署 ID 或允许的私网地址时禁止开放。未部署时只保存意图。
- [x] 实现 resolveScopedPlacement(tx: SnapshotTransaction, input: ApiEdgeInput): Promise<ScopedPlacement>，ScopedPlacement 含 caller、target 各自 appId、appEnvironmentId、gatewayEnvironmentIds。由平台放置记录供给完整集合，衔接 prepareApiGrantInTransaction。禁止从 B1 ready 反推候选。Host 提议为 `e-<hostId去连字符>.<平台私网后缀>`，示例仅用 .test。确认私网解析或固定私网代理和受信 Host 注入方案；缺少映射直接失败。
- [x] 补测多 owner 安装及历史两网关、三条禁用路由，确认重放不重签。提交 `feat(app-api): persist scoped Kong bindings`。

### Task 2 · 先交付兼容读端与签发插件

- [x] 修改 examples/internal-api/{guard,guard.test,caller}.mjs，新增 T/scoped-jwt.test.ts。固定 v1 样本仍能用于原绑定。v2 断言错误受众、其他环境、错误签发方或公钥、过期、缺少身份、伪造身份头、错误方法路径、v1 降级均拒绝。执行 `node --test examples/internal-api/guard.test.mjs` 和 FC 专项。
- [x] 与插件方冻结 v2 测试向量。沿用 X-TeamClu-Origin-Token、RS256、issuer teamclu-app-internal-kong、最长 60 秒和唯一 jti。aud 为目标应用环境 UUID，签名声明包含 ver=2、callerAppId、callerAppEnvironmentId、targetAppId、targetAppEnvironmentId、gatewayEnvironmentId、callerReservationId、method、path。插件由已认证 Consumer 和受信服务配置得到双端信息，拒绝无映射和非唯一映射。清除入站伪造身份头及 Basic 凭据，保留独立登录语义。
- [x] v2 guard 从部署配置读取目标 App、环境、网关与对应 kid 和 JWKS，校验原始请求和签名声明一致。调用方按平台给出的目标绑定选择该网关凭据，不允许自由指定 URL 或重定向。插件仓库需提供 schema、handler、密钥加载及缓存失效测试和可复现实验镜像摘要。能力探测缺失时 v2 不发布。提交 `feat(app-api): verify scoped gateway assertions`。

### Task 3 · 按环境生成和热加载凭据

- [x] 新增 T/scoped-deploy.test.ts，修改 W/test/store.test.ts。覆盖同 App 不同环境、单环境两个网关、并发重试、写成功回执丢失、错误指纹、挂载延迟、撤出重发。执行 FC 专项与 W 下 `pnpm typecheck && pnpm test`。
- [x] 修改 F/{runtime-types,caller-credentials,deploy-receipt,provider-readiness}.ts、W/src/{main,store}.ts。新增 M/*_app_api_scoped_key_jobs.sql。在新增 F/scoped-key-jobs.ts 导出 ScopedKeyJob 并实现 reserveScopedKey(tx: SnapshotTransaction, binding: ScopedBinding): Promise<ScopedKeyJob>。沿用 environment-issuance.ts 现有发行接口。预留输入增加 expectedGeneration 与 expectedBindingRevision 两个十进制字符串。返回绑定、jobId、generation 和 keyId，只有写入器领取任务时取得 lease。在 M 的密钥任务表先保留 reservationId 及随机 keyId，定义仅服务可调用的完成函数 app_api_finish_scoped_key(job_id uuid, lease uuid, thumbprint text) returns uuid，原子写入同一 reservationId 的 provider 并核对是否已撤出。写入器 CAS 按同一 job 恢复已写入的键并核对指纹，最后登记 provider。避免需要先登记指纹才能创建密钥的循环。
- [ ] v2 文件名只接受 `v2-<随机UUID>`，位于 /run/secrets/app-jwt 下，旧 appId-v1 不改。调用方沿用 issueEnvironmentCaller，用户名取独立登记 ID，部署认证材料按网关分组。由各自部署策略确认注入。先核对密钥挂载、插件可签发、App 公钥与部署 attempt，再允许开路。普通加钥不重启 Kong，首次升级插件单独测。提交 `feat(app-api): project isolated runtime credentials`。

[Task 4–5 本地验证记录](../../verification/app-api-stage-4b3-projection.md)。真实观察器传输、FC 入口令牌周期刷新、ACK 准入和在服代理均须在联调前接入验证。当前服务器缺少可信适配器时拒绝启用 v2。标记结果不明的写入仍遵守既有持久围栏，只有确认旧写入已停止后才能恢复。

### Task 4 · 编译隔离路由并保留旧流量

- [x] 新增 T/scoped-kong.test.ts，修改 T/{kong-snapshot,kong-registry,direct-kong-admin}.test.ts。先证明按 App ID 分组会合并 A.Test 和 A.Prod。断言相同路径不同 Host 保留两条路由，未授权的调用身份不能进入另一环境。执行 FC 专项和 `node --import tsx --test test/app-api/{kong-snapshot,kong-registry,direct-kong-admin}.test.ts`。
- [x] 修改 F/{kong-route-spec,kong-registry,kong-snapshot,kong-admin,kong-publication}.ts。新增判别类型 ScopedRoute，version=2，持有目标 ScopedBinding、gatewayHost、upstreamOrigin、attemptId、routeId、bindingVersion、method、path、keyId、获准 Caller 绑定列表。实现 compileScopedKongRoute(input: ScopedRoute): KongRouteSpec。以 Host、方法和字面路径共同匹配，禁止路径别名、转发凭据、用户自报源站和省略环境的降级。
- [x] Consumer 用户名与 ACL 组分别用 `<reservationId>` 和 `env-<reservationId>`。校验 v1/v2 名称及标签全局无碰撞。按 gateway、team、target environment、route、bindingVersion 派生服务名，包含完整签名和入口配置的非秘密快照摘要。共享网关同代合并 v1/v2 完整清单，禁止一个版本的差集删除另一版本或不属于平台的对象。任何缺项阻止新开路，独立撤权仍执行。
- [x] 修改 services/fc/src/lib/app-environments/{api,kong}.ts 和 test/app-environments/api.test.ts，环境证据按完整绑定读回，不能只查 providerAppId。读回逐项检查路由表达式、ACL、认证、签名插件、目标源站、入口保护和凭据版本。提交 `feat(app-api): reconcile versioned Kong routes without cross-environment collisions`。

### Task 5 · Cloud API 直管和独立证据

- [x] 新增 P/app_api_scoped_projection.sql、T/scoped-projection.test.ts。给定两个已验证部署和零网关 ACK，必须可以生成首次发布任务；缺任一部署证据时不得开放。有 Admin 写成功但缺读回、回执乱序、相同制品新 attempt、租约超时、丢失响应、先撤后到时不得错误就绪。执行对应 SQL 和 FC 专项。
- [x] 新增 M/*_app_api_scoped_projection.sql 与 F/scoped-projection.ts。ScopedAttempt 绑定 edgeId、requestId、两端部署 ID 和代次、身份修订与指纹、routeId、bindingVersion、gatewayEnvironmentId、gatewayGeneration、projectionGeneration 和 snapshotHash。实现 buildScopedProjection(tx: SnapshotTransaction, gatewayEnvironmentId: string, generation: string): Promise<ScopedAttempt[]>。用十进制字符串跨进程传递 bigint，旧 number 边界必须先验证安全整数。
- [x] 授权、撤权、身份变化、部署成功切换、环境冻结和下线在同一事务标记该网关待协调。先推进网关期望代，再据 app_api_begin_environment_edge 采集当代挑战；重试复用同一请求，代次变化重取挑战。按 B1 双端锁序复核，网关排队与租约领取不得反向持锁。保持按网关单写，投影代次与 B1 generation 分离。
- [x] 可信部署观察器分别核对 Caller 已部署凭据、Provider 公钥指纹及 readiness、当前 deployment/attempt、制品和源站。仅两端观察通过的意图可以进入待发布集合。禁止以 gatewaysReady 或 app_api_environment_edge_ready 作为第一次发布的必要条件。禁止仅回显数据库挑战作为外部证据。
- [x] 修改 F/{direct-kong-controller,direct-kong-runtime,direct-kong-admin}.ts 和 services/fc/src/lib/supabase-repo/app-api-kong-controller.ts。控制器租约内执行差异写入，每次变更前复核代次，写后全量读回并记录观测时间和摘要。实现 confirmScopedProjection(attempt: ScopedAttempt, observation: KongObservation): Promise<boolean>，KongObservation 记录网关、代次、观察到的配置摘要、代理结果与观测时间。网关实际配置和独立受信探针都匹配才提交 gateway ACK。探针使用仅隔离测试代理可达的固定 GET /internal/api/v1/teamclu-readiness，保留现有未签名 nonce 探测语义，不为普通调用者添加通用路由。真实业务方法仅在隔离 QA 样例执行。禁止为验证而重放写请求。
- [x] 写结果不明时先重读，租约失效后停止写入，下一持有者重新对账。失败发布保留原在服指针，已撤销内容不得因失败补偿恢复。每次重复 ACK 都检查现行意图。提交 `feat(app-api): observe scoped deployment and gateway evidence`。

### Task 6 · 选择性撤权、撤出及失败恢复

- [x] 新增 P/app_api_scoped_withdrawal.sql 与 T/scoped-withdrawal.test.ts。验证一个 Caller 两个目标、一条路由多个 Caller、两个网关的部分 ACK、重试后任务再入队、退役后重新发行。模拟清理过程中权限或绑定变化、Admin 断联、请求丢失及并发提交。执行对应 SQL 和 FC 专项。
- [x] 新增 M/*_app_api_scoped_withdrawal.sql，提供仅服务可读的待撤出操作发现函数 app_api_pending_withdrawals(gateway uuid, max_rows integer) returns setof uuid，限定 1–100，按首次待处理时间及 operationId 公平轮询并对失败项退避。4B.2 用 infinity 暂停 B1 清理，禁止依赖 B1 list 发现未确认操作。由现有 Cloud API 控制器拉取，保持单一写入者。
- [x] 新增 F/scoped-withdrawal.ts，定义 reconcileWithdrawal(operationId: string, gatewayEnvironmentId: string): Promise<number>。按 app_api_withdrawal_challenges 返回的逐身份范围确认。普通撤权只收窄对应 ACL 或删除空路由，保留其余引用。下线先阻断相关授权，再撤路由、无引用 Consumer、凭据和签名绑定。核验不存在其他依赖、所有在役代理均已收敛、旧 key 不再签发；与写入器协调精确删除已撤出的版本并验证挂载消失。不得按 App 批量删除。
- [x] 撤出证明关联操作、网关、请求、身份、Secret ID、generation、bindingRevision 和当代观测。超时、未知状态、部分撤出只记待处理。最后 ACK 才放行 B1 claim。40001 或锁冲突在新事务重新取证，最多 3 次，本轮耗尽保留待处理。监测最老待确认时间、失败阶段和未完成计数，日志仅写脱敏 ID。旧 JWT 自然剩余有效期与新请求已拒绝分开报告。
- [x] 测试关掉新投影准入后依然可以撤权。写入器若仅允许追加，先由其维护方提供按 reservationId、指纹和 resourceVersion 条件删除的受控路径；未交付前不得报告撤出成功或扩大共享 Secret 权限。提交 `feat(app-api): verify scoped withdrawal before releasing B1 cleanup`。

[Task 6 本地记录](../../verification/app-api-stage-4b3-withdrawal.md)涵盖模拟代理和 Secret 存储。真实代理及集群撤出尚未验收。

### Task 7 · 隔离真实 Kong 和联合矩阵

**本地部分已由用户确认结项。** 联合部分按[API3 双方分工与准入条件](../../verification/app-api-stage-4b3.md#api3-联合验收)继续。保留下面未完成的跨环境实测和全量升级验证，不据此开启平台 invoke。

[本地结果](../../verification/app-api-stage-4b3.md)已覆盖真实代理、回执联调和并发。API3 真实回滚未交付，升级全量仍有 48 个与 A2 对照相同的失败文件。以下未勾选项保留联合验收缺口。

- [x] 新增 T/scoped-kong-live.test.ts、T/scoped-kong-fixture.ts。一次性数据库模式 Kong，固定版本及插件摘要、本地 HTTPS 上游、合成 A/B 各两个环境和外团队拒绝夹具。旧 v1 保留流量与 v2 共存，禁止使用真实用户凭据。先在仅 v1 的代理运行并确认拒绝 v2，再安装兼容插件重跑。执行 `APP_API_SCOPED_LIVE=1 node --import tsx --test test/app-api/scoped-kong-live.test.ts`。显式启用后缺镜像、无插件、不可达或用例跳过均失败。
- [ ] API2 使用下表逐条断言 HTTP 和上游命中计数。拒绝项必须没有业务处理。旧管理接口验证覆盖多环境任一端缺 ID。API3 记录每次变更的期望代、应用代、attempt、请求 ID、首次拒绝时间和回执，区分最终一致窗口与稳定失败。

| 用例 | 验收 |
| --- | --- |
| 零授权 → A.Test → B.Prod GET /internal/api/v1/items | 前拒绝，后 200，应用验签读到精确两端 ID |
| A.Prod、B.Test、错误团队、其他网关 | 控制面拒绝无效组合，已有代理上拒绝非授权组合。无匹配 404，已认证无 ACL 403，错误凭据 401 |
| 同 Host 错方法、错路径、附加段 | 不命中。另建 B.Test 相同路径并授权独立 Caller，两个上游命中互不混淆 |
| 改名、默认切换、旧请求缺环境、旧令牌 | 前两者保留授权，后两者拒绝，v1 初始绑定继续可用 |
| 并发发版、相同制品重发、失败、回滚、下线重发 | 仅目标环境改变，过期任务无效，旧回执和旧身份不能恢复权限。真实回滚若未交付，标 API3 未完成 |
| 热加钥、撤销一方、全部撤销 | 连续保留流量无失败、Kong 进程标识与启动时间不变。收敛后被撤方拒绝，剩余方成功，最终空路由关闭 |

- [ ] 从 services/fc 执行 `pnpm typecheck && pnpm test`，W 执行 `pnpm typecheck && pnpm test`，根目录执行 `node --test examples/internal-api/*.test.mjs`。在空库、已切换 A2 的 4B.2 升级库及分离 owner 夹具运行完整 pgTAP，独立临时库各跑 P/app_api_environment_{edge,retirement,withdrawal}_race.sh，设置 A1_DISPOSABLE_DATABASE=1 和 PGDATABASE。只报告实际结果与跳过项。
- [x] 新增 docs/verification/app-api-stage-4b3.md。记录版本摘要、矩阵证据、测试计数、失败恢复、脱敏输出与清理记录。提交 `test(app-api): verify API2 and API3 through isolated Kong`。

### Task 8 · 杭州 dev 联合验收与回退预案（另行授权）

- [ ] 确认 4B.2 已合并、迁移账本及 owner 权限正常，B1 目标场景已通过，插件、密钥写入器、私网 Host、环境级 FC 入口和凭据交付已就绪。以前述联合拦截为准，先在隔离夹具证明候选版本，再由两任务审查同一受控切换。禁止直接删旧判断或用已有真实授权应用创建第二环境。
- [ ] 获得发布和 QA 范围授权后再执行。先部署兼容读端与插件，核验 v1 基线，再部署关闭状态的 v2 控制器及写入器，最后在隔离 QA 上验证。若涉及杭州 ACK、GitOps、镜像或数据库操作，分别交给对应负责人，按 dev 手册核验。仅使用获准的同团队样例，不自行扩展 B1 试点或复用客户入口。
- [ ] QA 从应用运行时发起请求，复跑任务 7 矩阵，核对业务响应、控制面回执、网关配置和撤出审计。确认新身份无继承、既有授权无中断、无遗留活动授权、租约或测试密钥。撤权后按实际收敛记录时延，不能把平台写入成功作为生效时间。
- [ ] 失败时冻结新增投影，保留撤权和撤出能力，按本次对象标签清理 v2，读回 v1 与冻结前基线比对。未确认的清理继续保留引用，禁止强行完成、恢复旧密钥、恢复已撤销授权或回退 A2 数据。证据齐备后再回退软件，最后移除兼容插件。提交 `docs(app-api): record Hangzhou API2 and API3 acceptance`，按项列出实测与未测，任一必测缺证不得结项。

### Task 9 · Task 8 前置，跨 owner 升级演练

仅本地，禁止线上变更。基于 4B.2 已授权的双 owner 布局，先失败再验证。提供可复跑的只读最小权限预检 SQL 和隔离升级测试，覆盖 4B.3 五条迁移、旧 DEFINER / 依赖视图与新 owner、实际 scoped 投影/撤出等 pgTAP，缺权限需指明对象。不可给新 owner 自授或宽泛授权。区分本地与真实环境，保留失败证据。

### Task 10 · Task 8 前置，Cloud API 运行时接线

仅本地。通过实际 server 启动路径为 startDirectKongRuntime 接入 ScopedObserverDependencies 和 WithdrawalProbes。利用既有可用的受信来源。若实际代理/签发/在服状态提供者尚未交付，用有明确合同的固定私网受信适配器作为边界，禁止把期望当实测，不能假装对端已部署。仅允许专用探针和固定目的地，校验范围、响应、时限、取消、重定向，禁止泄漏秘密、任意 URL 或开放业务 invoke。默认关闭，配置缺失或证据不全 fail closed。测试驱动，包含启动接线和真实本地传输正反例，覆盖成功、失配、撤出未知和禁用路径。

### Task 11 · Task 8 前置，部署准备

仅本地 Kubernetes 部署准备。按现有 Cloud API、Kong、写入器架构给出可复用的离线检查工具、测试和部署前检查说明，覆盖旧写入器退出、限定 Secret 和网关、准入保护、v1 不变、v2 挂载与证明、探针覆盖、部署顺序和回退。无真实集群操作，无 GitOps 提交或发布，无权限扩容。区分静态配置检查和仍需现场验证的证据。

### Task 12 · 本地证据接收端与 FC 部署读回

为 Task 10 提供可运行的回环接收端模块及双方实测，不能只在测试里伪造协议。仅绑定 127.0.0.1，认证并限制请求大小、范围、允许操作、并发与超时，拒绝重放，不代理任意请求。通过依赖注入复用可信来源，部署观测从独立受信的在服绑定与 FC GetFunction、受保护触发器读回交叉检查，核对环境、部署标识、制品和凭据字段，只交付必要字段。外部生产信号未提供时拒绝，不能生成虚假证明。使用本地合成夹具，不连云端。

### Task 13 · v2 源站令牌续期

为 v2 授权上游提供源站令牌准备与周期刷新，复用现有签发、FC 触发器归属核验和固定 Kong Admin 传输。可信在服绑定必须与目标环境、部署 attempt、源站匹配，按当前有效投影复核，撤权或未知状态停止续签，不依赖进程内历史。新配置缺失时关闭，v1 继续正常。测试使用模拟时间和隔离服务，禁止发真实业务请求。

### Task 14 · B1 受信部署凭据交接

仅本地，沿用 B1 已确认部署边界和 buildScopedDeployment。为环境级 finalizeDeploy 提供由服务端注入的受信材料读取依赖，不能从客户端参数或普通用户变量接收调用密钥和签名信息。验证应用、环境、团队、attempt、制品和凭据归属，临写前复读，缺失、漂移、混用旧凭据时拒绝，验收原 v1 和普通 B1 行为不变。通过真实部署函数与隔离 FC 适配器测试。未获联合切换授权，禁止移除原网关拦截、启动真实部署或自动注入共享环境。
