# 私网云原生 API 网关替换内网 Kong Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [x]`) syntax for tracking.

**Goal:** 在杭州 dev 通过 TeamClu 完成真实授权、调用、撤权与回滚，移除已无依赖的内网 Kong 代码和资源。

**Architecture:** Cloud API 复用 Platform DB RPC、持久任务与回执，通过阿里云 OpenAPI 管理 APIG。调用方 FC 用 API Key 访问私网网关，网关按 Consumer 和精确路由授权，通过 RAM 调用目标 FC3。公网继续经 app-external-gateway、Cloud API 和 HS256 私网 HTTP Trigger。

**Tech Stack:** TypeScript、Node test、PostgreSQL、pgTAP、阿里云 APIG、FC3、RAM、React、GitOps。

**Spec:** [当前架构基线及隔离 PoC](../../specs/2026-11-02-app-gateway-fc-authorization-paths.md#当前架构基线) · [杭州 dev 流程](../../release/hangzhou-dev.md) · [Git 工作流](../../release/git-workflow.md)

## Global Constraints

- 先本地，再杭州 dev 隔离样例，再经确认扩大到 dev 存量。平台 invoke 关闭。不部署香蕉、生产，不使用客户域名。本文不授权付费资源、发布、权限变更或删除云资源。
- 功能默认可用、默认零授权。团队可读已发布文档，申请不等于授权。目标环境管理员决定授权，Agent 沿用委托人的权限。调用方按自己的策略确认凭据部署。
- 显式 callerAppEnvironmentId 和 targetAppEnvironmentId，校验各自 App、同团队、唯一共同 gatewayEnvironmentId。允许跨环境，不按名称配对。受保护环境在审批接入前拒绝变更。
- FC 不启用入站 VPC 绑定，保留出站 vpcConfig。默认公网 URL 关闭。APIG 仅私网，FC3 后端 ServiceTls=SIMPLE。保留公网登录与 HS256，不为内网新增 HTTP Trigger 或 FC 自定义域名。
- 不增加数据库登录、直连、常驻服务、Kubernetes 私钥写入或逐 Pod 证明。不改已入账 SQL。配置最终一致，管理 API 的 202 只表示受理。
- 旧链路只为未迁移对象和显式回退保留。请求被拒或超时不得自动改走另一网关。未验证旧 RS256 依赖前不得移除 App 校验。

## Review Focus

1. 同一网关两个目标同路径不能串流量，不能由调用方指定 FC ARN（T1、T3）。
2. 创建超时、重复领取、迟到成功与撤权竞态不能恢复旧授权（T2、T4）。
3. 普通 App 不能用运行角色或伪造身份头代替网关授权（T5、T9）。
4. 单个调用方撤权或重发不能影响共享路由上的其他调用方和兄弟环境（T4、T6、T9）。
5. 回滚期间新增撤权仍有效，未知部署结果保持锁定（T6、T10）。

---

## 代码地图与执行约定

2026-12-29 本地快照为工作树 ad2724ff2 和 origin/dev f170d7b03，未刷新远端。dev 的 B1 迁移到 20261231060400。工作树另有 6B 候选、Attestor 与未提交测试，不能假设已发布。执行时从最新 dev 建独立工作树，按差异选择性移入 RPC 和测试，保留原工作树。下文路径缩写如下。

| 路径 | 责任 |
|---|---|
| F = services/fc，A = F/src/lib/app-api，L = F/src/lib，T = F/test/app-api | 网关编译、调用、任务执行及测试 |
| S = services/supabase | 追加迁移、角色回归、pgTAP |
| U = packages/app/src，E = examples/internal-api | 管理界面、调用示例 |
| K = teamclu-k8s，I = teamclu-image-mirrors | dev 工作负载、旧镜像与插件。ACK、GitOps、Argo 工作交给 k8s agent，云资源、DNS、镜像、库权限分别与对应负责人协调 |
| V = docs/verification/app-api-apig-dev.md | 新建验收记录，包含迁移清单、版本、脱敏请求 ID、状态与清理凭证 |

每个本地任务先记录失败证据，再实现并用同一命令复测。F 内运行下列命令，将参数换为任务列出的测试文件名。每项完成后检查 git diff --check，按任务独立提交，做规格和质量复核。云端步骤以实际读回和请求为准。

```sh
cd services/fc
node --import tsx --test --test-concurrency=1 test/app-api/apig-routes.test.ts
```

### Task 1: 固定路由和存量迁移契约

[Task 1–2 本地验证记录](../../verification/app-api-apig-dev.md)。清单为本地静态快照，实际网关配额、私网解析与所有存量数据在 Task 8 复核前均视为未确认。

- [x] 在 V 登记 dev 基线及本地 GitOps、镜像仓库 SHA。按网关列出旧 App 级和环境级授权、禁用项、在服版本、消费者、密钥引用、任务及旧插件依赖。只记 ID 和指纹，未核实的对象不迁移。
- [x] 新建 T/apig-routes.test.ts，先验证同路径不同目标、同目标不同方法、大小写、尾斜线、相邻子路径、查询参数以及未登记路径。运行单测确认缺少编译器。
- [x] 新建 A/apig-routes.ts，复用 stage-one.ts 和 operation-routes.ts。以网关、目标环境、方法、原始精确路径生成路由键。计划用独立私网 Host 区分目标环境，先验证 APIG 域名配额与私网解析覆盖，不为 FC 绑定域名，路径不改写。只接受已登记的 /internal/api/v1/ 下精确接口，保留 readiness 保留路径限制。请求参数不参与授权。
- [x] 从受信部署记录解析账号、地域、函数、版本或别名。归属不符、无共同网关、多共同网关、无在服目标均不得生成可放行配置。复测所有路由断言，提交路由契约。

### Task 2: 复用授权和持久任务，追加 APIG 映射

- [x] 新建 S/tests/app_api_apig.sql，测首次授权尚无身份、默认零授权、跨团队、错误环境、受保护、重复 requestId、禁用项、旧 App 同时关联两个网关。隔离 PG17 回放 dev 后执行 bash services/supabase/tests/run.sh app_api_apig.sql，确认缺少 APIG 映射。仅使用本地一次性库。
- [x] 在 S/migrations/ 按最新账本分配两个连续未占用版本，后缀 app_api_apig_bindings.sql 和 app_api_apig_reconcile.sql。复用现有环境、授权边、操作、凭据与任务表。缺失部分增量保存网关实例 ID、调用环境对应 Consumer ID、目标环境对应 Service ID、路由键对应 Route ID、授权边对应规则 ID 及意图修订号。按上述作用域唯一，凭据明文不得进入映射。
- [x] 将权限复核、授权意图、首次身份准备和任务入队放在一个 RPC 事务。凭据或部署尚未就绪时允许保存意图，禁止提前授权。APIG 单独存放任务，沿用任务租约、版本比较和回执，旧回执不能覆盖新意图。APIG 分支不要求 Kong probe、writer、nonce 或逐副本拒绝证明。
- [x] 存量按已确认初始环境和网关逐项映射，保留旧 ID、禁用和历史回执。无法唯一定位则列出差异。验证空库、存量升级、分离 owner、RLS、匿名和普通客户端拒绝、并发首发及旧 RPC 兼容。复跑 pgTAP，提交迁移与测试。

### Task 3: 实现阿里云管理客户端

- [x] 新建 T/apig-client.test.ts，用脱敏 PoC 响应模拟分页、同名异主、权限不足、限流、超时和重复创建。先跑红。
- [x] 新建 A/apig-client.ts，复用 F/package.json 现有阿里云凭据和 OpenAPI 客户端。按 PoC 固定 API 版本与字段，覆盖 Consumer、API Key、FC3 Service、路由、认证策略、授权规则的查询与按需增删改。私网网关实例、监听、域名和 RAM 由基础设施维护，Cloud API 不授予购买、释放或创建角色权限。
- [x] 仅管理本平台登记的实例和资源 ID。读回目标函数、限定版本、TLS、方法、精确匹配、认证和移除 X-Api-Key 的 HeaderModify。保留业务 Authorization。认证未就绪时路由不得对外可达，本地先验证模拟顺序。
- [ ] Task 5 在隔离入口验证实际发布顺序、认证生效和匿名拒绝。
- [x] 只对可重试错误做有界退避。写入结果未知时先按归属和配置读回，冲突停止，禁止按名称接管。复测错误分类及日志无密钥，提交客户端。

### Task 4: 接通 Cloud API 自动授权和撤权

- [x] 新建 T/apig-controller.test.ts。模拟两个实例抢任务、写成功后进程退出、旧授权晚于撤权、最后一条授权删除、两人共享一条路由。先跑红。
- [x] origin/dev 的 A/b1-runtime.ts 仍导入 postgres。对照本地 6B 的 20261231060500_app_api_b1_grant_rpc.sql 选择性移入事务逻辑至 T2 的新迁移，剥离 G1、nonce 和证明文件依赖。将环境授权改为既有 RPC 客户端调用。用无数据库连接串的测试进程证明授权、撤权、任务恢复均可完成，拒绝恢复直连回退。
- [x] 新建 A/apig-controller.ts，修改 A/controller-startup.ts、b1-runtime.ts、b1-grants.ts、L/supabase-repo/app-api-kong-controller.ts 和 F/src/server.ts。按受信网关配置选择唯一执行者，复用 RPC 领取任务。将可共用的任务仓库移至 L/supabase-repo/app-api-controller.ts。
- [x] 配置后端与默认拒绝策略，读回后才建立 Consumer 与路由的授权关系。撤权优先移除指定关系，核对其他关系未变。最后一条规则删除后仍须拒绝匿名调用。共享对象只在无引用时回收。
- [x] 写前和完成时核对意图版本。迟到写入导致云端偏离时按最新意图补偿，记录未确认状态并重试。验证 Cloud API 重启后可恢复，读回失败不得报成功。复绿并提交。

### Task 5: 验证公网和私网入口隔离

[本地验收记录](../../verification/app-api-apig-dev.md#task-5-本地入口隔离)。真实 RAM、身份头和直调限制留待 Task 9。

- [x] 新建 T/apig-ingress.test.ts，覆盖默认域名、自定义域名、已登录和匿名、公网内部路径及框架规范化后落入内部命名空间的请求。断言被拒请求没有发往 FC。先验证现状。
- [x] 核对 F/src/app.ts、L/apps-public-host.ts、apps-origin-auth.ts、app-platform/aliyun/fc.ts。仅补缺失的拒绝检查。公网页面、登录跳转、用户 JWT 和 HS256 回源保持不变。私网调用不取用公网回源令牌。
- [x] 在 E/guard.mjs 和 guard.test.mjs 区分旧 RS256 契约与 APIG 模式。保留旧校验，禁止遇到无签名请求自动降级。X-MSE-Consumer 仅用作网关提供的调用标识，不能单独证明来源。需要签名声明的 App 未改造前保留旧入口。
- [x] 执行 node --test examples/internal-api/guard.test.mjs 和入口单测。记录需由 T9 实测的 RAM、身份头覆盖及直调限制，提交入口保护。

### Task 6: 凭据、部署、撤出与重新授权

- [x] 新建 T/apig-lifecycle.test.ts，模拟新环境首次授权、密钥丢失、旧部署回执、Test 卸载、Prod 持续服务、部署中撤权和未知结果。先跑红。
- [x] 修改 A/caller-credentials.ts、deploy-receipt.ts，复用 environment-issuance.ts 和 L/provisioning/app-runtime-secrets.ts。按调用方环境与网关生成独立 API Key，用既有 App Secrets 加密交付。只交付给对应环境，记录凭据版本及指纹。生成中断且无法核对原值时禁止盲目重发。APIG 不生成提供方签名私钥。
- [x] 修改 A/scoped-finalize.ts、L/app-environments/api.ts 和对应部署与撤出 RPC。复用现有部署、删除及 B1 撤出入口。新增 L/app-environments/apig.ts 替代该模式对 kong.ts 的依赖。沿用 B2 在服 deployment、release、制品、generation、attempt 和 binding revision 校验，不能用最近一次尝试代替在服版本。
- [x] 撤出按环境和网关逐项读回，ACK 绑定原操作及身份版本。正常下线完整确认后退役，单接口撤权不退役共享 Consumer。已证实未写入的部署失败可结束，结果未知保锁。改名、默认环境切换、回滚不得迁移授权。
- [x] 重新授权只重建当前有效关系。疑似泄露先禁旧 Key，标明中断范围，调用方确认部署后验证新 Key 与旧 Key 拒绝。若供应商不支持并存，不承诺无中断。复跑生命周期测试和 S/tests/app_api_b1_*.sql，提交。

本地验收见 [Task 6 记录](../../verification/app-api-apig-dev.md#task-6-本地凭据与部署生命周期)。模拟 APIG 验证 Consumer 启停。真实 Key 调用与拒绝留给 Task 9。

### Task 7: 管理界面、Agent 和调用示例

- [x] 在 U/lib/backend/cloud-api/__tests__/internal-api.test.ts 和新建 T/apig-management.test.ts 覆盖提供方管理员、调用方管理员、普通成员、受托 Agent、跨团队及不带环境的旧请求。先跑红。
- [x] 先更新 docs/openapi/teamclu-api.v1.yaml，再改 L/repository-contract.ts、routes/app-api-environment-grants.ts、routes/app-api-diagnostics.ts、supabase-repo/app-api-diagnostics.ts。沿用 grants POST、GET、DELETE 和 202。补齐连接检查与重新授权，按原角色和环境校验。仅凭据所有方可更换自己的凭据，不能借此增加权限。多环境旧入口不得静默选择默认环境。
- [x] 更新 U/lib/backend/internal-api.ts、U/lib/backend/cloud-api/internal-api.ts、U/components/apps/AppInternalApiTab.tsx 和 U/locales/{zh-CN,en}.json。显式选择两端环境，分开显示待部署、配置处理中、配置已确认、失败和撤销状态。检查只读元数据，不展示 Key，不通过平台代发业务请求。
- [x] 更新 A/README.md、E/README.md、caller.mjs、verify-once.mjs 和 verify-once.test.mjs。提供按环境读取私网地址和 X-Api-Key 的示例。保留接口登记、团队发现、申请、变更影响提示和兼容一版的指引。Agent 不得绕过确认或输出凭据。
- [x] 复跑管理测试、node --test examples/internal-api/*.test.mjs 和 pnpm --filter @teamclu/app test:unit。核对用户 Authorization 原样传递，提交管理与示例变更。

本地验收见 [Task 7 记录](../../verification/app-api-apig-dev.md#task-7-本地管理界面agent-与调用示例)。新增只读诊断迁移 20261231061000。部署前核对旧操作表的两列读取权限和业务行可见性。

### Task 8: 本地集成与杭州 dev 发布准备

- [x] 新建 T/apig-joint.test.ts，串起真实授权路由、本地 RPC、模拟 APIG、凭据部署回执和撤权。刻意中断一次写入再重启 Cloud API，先确认缺失的恢复路径可被测出，再补齐接线。模拟通过不能替代真实 APIG 验收。
- [x] 在 T/apig-joint-rollback.test.ts 增加两种迁移状态下撤权再回滚的失败用例。在 A/apig-controller.ts 和旧任务适配层使用同一份最新授权意图核对所有仍可达入口。迁移期撤权必须覆盖旧入口，无法证明旧入口已拒绝时标为待确认，禁止仅凭新网关成功结项。
- [x] 在 F 串行执行 npm run typecheck、npm run build、npm test。用隔离端口和一次性数据库复跑完整迁移链、升级链、pgTAP、应用单测及旧 Kong 兼容测试。V 列出失败、跳过、未覆盖项和实际命令。提交本地证据。
- [ ] 按杭州 dev 指南核对账号、地域、账本、DDL owner、函数 EXECUTE、RLS 和旧入口依赖。与 DBA 确认精确差集，不默认沿用历史权限窗口。先发布兼容迁移，再发布保留旧路径的 Cloud API，默认不切换现有网关。逐项核对 CI、Job、镜像、健康和授权数量。
- [ ] 经授权在杭州 dev 准备专用私网 APIG、私网解析、FC3 服务关联角色和 Cloud API 最小管理权限。上次 PoC 资源已清理，不能引用旧 ID。记录资源归属、计费、清理负责人和回退版本。核对无公网监听、无客户域名、无平台 invoke。隔离资源未就绪则不导流。

### Task 9: 杭州 dev 真实联合验收

先执行前六行，再按 T10 前两步演练样例回退并完成最后一行。T9 签收前不执行 T10 扩大范围步骤。

- [ ] QA 先核对原 D/E 的归属和可恢复版本，仅在获准隔离环境操作。准备两个同团队调用身份、两个目标环境与两条相邻路径。缺少独立样例时先确认范围，禁止借用客户 App。管理操作经 TeamClu，业务请求从真实调用方 FC 发起。
- [ ] 逐行执行下表，在 V 记录意图版本、脱敏云端资源 ID、管理回执、调用结果、目标访问记录、首次生效时间。观察到配置确认后继续采样真实请求，超时保留失败证据。禁止手工补规则后宣称自动发布通过。

| 场景 | 必须观察到的结果 |
|---|---|
| 未授权、无 Key、错误 Key、错误方法与未发布路径 | 401/403 或无路由 404，目标未执行。认证策略安装期间也不能匿名访问 |
| 同一调用方依次只开第二条、全开、撤第二条、全撤 | 拒/通、通/通、通/拒、拒/拒。最后一条撤销后保持拒绝，其他调用方不变 |
| 同路径不同目标、跨环境、跨团队、非管理员 | 授权只命中指定环境。无权管理被拒，无云端副作用 |
| GET、POST、PUT、DELETE、中文 JSON、查询、业务令牌与响应 | 目标收到原业务内容，不含 API Key，客户端自带 Consumer 头被覆盖或拒绝，200/201/400/404/500 与响应头透传 |
| FC 回源与公网 | 私网 APIG 经 RAM 成功，普通调用方角色无权直调目标，默认公网 URL 关闭，公网内部路径拒绝，普通登录和公开页面不变 |
| 首次接入、重新授权、撤权中重试、部署失败 | 新凭据随确认部署生效，旧 Key 被拒，已撤关系不复活，兄弟链路连续，未知操作保留待核对 |
| 回滚与清理 | 执行 T10 的样例回退，再核实旧权限未恢复，样例版本和授权恢复至约定状态，无悬挂任务或遗留计费测试资源 |

- [ ] 核对运维读回、QA 结果和请求证据一致。若身份来源不可信、普通角色能直调或公网路径可达，停止扩大范围，保留原链路。提交脱敏验收记录。

### Task 10: dev 分批切换及回退

- [ ] 先用隔离样例演练。暂停该批新增授权，保留撤权，排空在途任务，导出脱敏差异。只迁移确认有效的关系。部署兼容提供方后，按调用方确认切换地址与 Key。逐批验证新链路，关闭该批旧访问并确认旧凭据不能再访问。
- [ ] 样例演练须主动执行一次回退。实际切换遇到越权、持续错误、配置漂移或兄弟链路中断，暂停该批。按最新有效意图重建旧配置，确认撤销项仍被拒绝，再切回兼容版本并撤出 APIG 关系。无法安全恢复则保持拒绝并对账。不得回灌旧权限快照、回退账本或在请求失败时自动降级。
- [ ] T9 样例回退通过后才申请扩大至 dev 存量。逐批核对可用性、旧入口零流量、无在途任务、无旧凭据引用和可恢复版本。提交切换清单，保留回退窗口至负责人确认结束。

### Task 11: 删除无依赖实现并退役专用资源

- [ ] 在 scripts/check-app-api-stage-4b3.test.mjs 补替代检查，先证明仍有旧运行依赖。对所有环境、发布流水线和共享构建目标做引用清单。未发布的 6B Attestor、签名通道与逐 Pod 证明不移入 dev，不清空他人工作树。
- [ ] 无旧用户后移除 A/direct-kong-*.ts、kong-*.ts、scoped-origin-refresh.ts、L/app-environments/kong.ts、旧专用仓库和适用的 RS256、writer、observer、probe 分支。保留共用的生命周期、凭据、审计、公网 HS256 和其他 JWT。替换旧 Kong 测试与 scripts/check-app-api-stage-4b3.mjs 中的专用检查，保留历史迁移回放覆盖。
- [ ] k8s agent 经 GitOps 先停 dev 专用 writer 和 Kong，核对调用及健康再移除 K/gateway/apps-internal-kong/dev、K/argocd-custom/app/teamclu-dev-apps-internal-kong.yaml 及专用 Secret、RBAC、策略、监听规则。保留共享 ALB、Supabase Kong、公网网关及其他环境配置。
- [ ] 依赖清零后再移除 services/app-api-key-writer、I/hardened/apps-internal-kong/plugin 及专用镜像构建。检查 .github/workflows/prod-images.yml、scripts/lib/dev-release-workflow.test.js 和其他环境引用。仍被引用则保留相应目标并登记延期原因，不触发生产发布。
- [ ] DBA 先核对备份与恢复能力，再按独立批准撤销专用权限、停用旧登录。仅对确认无引用的 Kong schema、app_api_writer 专用 RPC 和数据追加退役迁移。禁止级联删除共享对象、历史审计或平台授权。保留 APIG 正在使用的角色。
- [ ] 重跑 T8 本地回归和 T9 dev 核心矩阵。核对无旧管理请求、回源令牌刷新、专用密钥写入、异常重试和孤立计费项。提交清理 PR 与 V 最终清单，逐项标记已删除、共享保留或待退役。仍有依赖时只报告迁移完成，不宣称全部清理完成。

## 历史存档 · 原 Kong 重构计划（停止执行）

以下任务、文件名和迁移编号仅供追溯，不作为当前实施步骤。

## 结论与代码差异

**优先保留已发布的 Stage 1 和环境级数据模型。** 从当前 dev 选择性移入有用的候选代码，避免把整套 6B 合入再拆除。先解除依赖，再切换权限，最后退役旧资源。

只读检查范围为本地工作树 `feat/b1-api-task6b@ad2724ff2`（含未提交设计、联调文件）、本地 `origin/dev@b1cf40c02`、镜像仓库 `5ce6580`、GitOps 本地 `origin/main@f65b07e` 和未注册候选 `6365ed8`。未联网刷新或回读集群。下文 F 为 `services/fc`，A 为 `F/src/lib/app-api`，S 为 `services/supabase`，W 为 `services/app-api-key-writer`，U 为 `packages/app/src`。I 指 teamclu-image-mirrors 的 `hardened/apps-internal-kong/plugin`，K 指 teamclu-k8s。

| 基线 | 代码实际行为及影响 | 处理 |
| --- | --- | --- |
| Cloud API 直管 | [内置控制器](../../../services/fc/src/lib/app-api/direct-kong-controller.ts#L65)已有租约、写入标记及读回。[运行入口](../../../services/fc/src/lib/app-api/direct-kong-runtime.ts#L202)却拒绝在共享模式启动 B1 | 保留单一内置执行路径，去掉专属控制器入口 |
| 环境授权 | [授权仓库](../../../services/fc/src/lib/app-api/b1-runtime.ts#L117)提交前要求签名回环。[候选 SQL](../../../services/supabase/migrations/20261231060500_app_api_b1_grant_rpc.sql#L36)固定 G1，提交还消费 nonce | 复用事务、授权校验和幂等键，去掉 G1 及证明前置 |
| 管理回执 | [投影 SQL](../../../services/supabase/migrations/20261230150000_app_api_scoped_projection.sql#L267)要求 probe 为真。[撤权 SQL](../../../services/supabase/migrations/20261231060200_app_api_b1_status.sql#L119)依赖逐副本拒绝记录。直接关闭采集会让状态卡住 | 用配置读回确认。单条撤权和身份退役分别处理 |
| 密钥 | [现有写入器](../../../services/app-api-key-writer/src/store.ts#L58)有可复用的生成、指纹、并发控制逻辑。[数据库](../../../services/supabase/migrations/20261230140000_app_api_scoped_key_jobs.sql#L118)按 session_user 绑定 writer，不能直接搬进 Cloud API | 迁移密钥函数及任务权限，不搬数据库连接 |
| JWT 插件 | I/src/access.lua:66 调用 provider.load，I/src/provider.lua:33 还要求读取 /etc/teamclu/providers 下的文件。删除采集器后缺文件会拒绝签发 | 保留业务签名，移除对证明文件的依赖 |
| 恢复 | [身份表](../../../services/supabase/migrations/20261230100000_app_api_environment_identity.sql#L4)已有 key_id 和指纹，但每个环境、网关和角色只有一个当前身份。[界面](../../../packages/app/src/components/apps/AppInternalApiTab.tsx#L63)只传 App 上下文 | 显式选择环境，补检查、受控重发和部署确认 |
| 多副本 | [回源刷新](../../../services/fc/src/lib/app-api/scoped-origin-refresh.ts#L180)向单一地址发送 HS256 令牌。[本地测试](../../../services/fc/test/app-api/b1-kong-proxy.ts#L249)分别上传两次。K 的 origin-token.lua:75 写 Pod 内存，origin-handler.lua:15 缺值返回 503 | 1 秒轮询只处理 Kong 数据库配置。不能用双端口夹具证明单个 Service 可给所有副本送达令牌 |

## Global Constraints

- 同团队、显式两端不可变环境 ID、唯一共同网关、目标环境管理员、方法和精确路径。默认可用、默认零授权。受保护环境未接审批时拒绝变更。
- 保留公网与内网隔离、私网 Basic Auth、ACL、公网业务回源 HS256、内网独立域名 RS256 和应用验签风险提示。业务调用不查询 Cloud API。
- 不新增应用、数据库登录、Cloud API PostgreSQL 直连、逐 Pod 证明或两阶段开路。仅指定 Secret 的 get/patch。保留正常防重放、部署版本和未知写入保护。
- 本轮仅规划。实施先本地，杭州 dev 发布另行安排。平台 invoke 关闭，不部署香蕉或 Prod，不重写已入账迁移。
- 真实环境首轮按现有单副本安排。内网 Kong 不再分发 HS256。扩容前验证各副本通过独立域名使用 RS256 回源。
- 本地实验证据有边界。旧联合用例曾通过 2/2，但最后一版过期报告注入调整未复跑。并行全量测试曾有 13 项因 9791 端口冲突失败，不作为新基线通过证据。

## Review Focus

- 两个环境改名或切换默认值后，授权仍指向原 ID。多个共同网关时拒绝猜测（任务 1）。
- 发布超时后管理员撤权，旧任务不能重开路由。撤掉一个调用方不影响同路由其他调用方（任务 2）。
- Secret 写成功但数据库提交失败，重试不得覆盖已存在的密钥或产生第二份身份（任务 3）。
- Secret 尚未投射或被替换，缺钥或指纹不匹配不得使用其他环境的私钥（任务 4）。
- 重新授权等待部署时发生撤权、回滚或重复点击，只能恢复当前仍允许的关系（任务 5）。

## 实施顺序

### 旧任务 1 · 恢复简单的授权事务

**Files:** A/{b1-runtime,b1-gate,environment-issuance,environment-scope}.ts，F/src/lib/{supabase-repo/app-api-b1,routes/app-api-environment-grants}.ts，S/migrations/20261231060500_app_api_b1_grant_rpc.sql，S/tests/{app_api_b1_grants.sql,app_api_b1_grant_race.sh}，F/test/app-api/b1-runtime.test.ts。

**Interfaces:** 保留 preflight、prepare、get、revoke 四个服务端 RPC。prepare 接受服务端用户、两端输入、网关、预检版本、请求 ID、凭据 ID 与密文，移除证明专用 p_nonce。

- （旧计划）保留当前工作树，在最新 dev 的独立工作树对照移植。先保存已确认的设计及本计划，保留旧联调证据。核实 060500 是否已入账。未发布则重写候选，已入账则追加迁移。下文新增 SQL 编号为建议，执行前核实无冲突。
- （旧计划）先写失败用例。无签名通道仍可创建同团队精确授权。跨团队、普通成员、无共同网关、多个共同网关、保护环境、审批后版本变化均不得写入。旧 App 级 API 在多环境下不得静默选默认值。
- （旧计划）移除固定 G1 和报告要求。服务端从受信放置关系解析网关，核对与当前网关配置一致，提交时在同一事务重验权限、归属和版本，保存授权、缺失身份预留和任务。并发相同请求仅产生一份记录。
- （旧计划）在 F 运行 `node --import tsx --test test/app-api/b1-runtime.test.ts`；在隔离 PG17 跑上述 pgTAP 和并发脚本，确认先失败后通过。提交本任务。

### 旧任务 2 · 让管理回执脱离逐副本证明

**Files:** A/{controller-startup,gateway-profile,direct-kong-runtime,direct-kong-controller,kong-publication,scoped-observer,scoped-projection,scoped-withdrawal,b1-withdrawal,b1-serving-runtime}.ts，F/src/lib/{supabase-repo/app-api-kong-controller,repository-contract}.ts，docs/openapi/teamclu-api.v1.yaml，新增 S/migrations/20261231060600_app_api_config_receipts.sql。测试 F/test/app-api/{direct-kong-controller,scoped-controller,b1-withdrawal}.test.ts，S/tests/{app_api_b1_status,app_api_scoped_projection,app_api_b1_retire}.sql。

**Interfaces:** 沿用管理 API 的 accepted、pending_deployment、publication_confirmed、revoking。新增 revoked 表示已确认配置撤除。历史 denial_verified 只读兼容，不能用配置结果冒充实测拒绝。超时保持未确认并返回现有任务错误信息。

- （旧计划）先更新 OpenAPI 并写红测。验证无发布证明时配置读回可完成，缺少部署回执、过期任务、ACL 仍含已撤调用方、未知写入均不能报成功。
- （旧计划）沿用 Controller 自带的任务串行、稳定 ID、先撤后加和 Admin 读回。仅对支持 PUT 的资源使用 PUT，超时后按稳定标识读回，再核最新意图。未排除旧请求在途时不解锁。保留 B2 在服版本、制品和 FC 回源核对。用进程内读回替换观察器的签名挑战与回环探测。共享网关按原隔离命名合并 v1 和 v2，未识别的路由不得当成已撤销。旧 App 级依赖映射不明确时拒绝自动迁移。
- （旧计划）用当前网关、代次、任务、快照哈希及实际路由和调用方集合确认结果。同步调整 SQL、RPC 和 TypeScript，移除 probe 与 denial 强依赖，禁止伪造 true。单条撤权不删除共享密钥。环境下线仍须核对原 operation、各网关配置撤出及必要的凭据移除回执，部分失败保留引用。
- （旧计划）运行 F 的上述测试及隔离 PG17 回归，覆盖撤权抢占、旧回执重放、兄弟链路连续和撤权后重启。验证无 9791–9795 监听依赖，提交本任务。

### 旧任务 3 · 将密钥任务移入 Cloud API

**Files:** 从 W/src/{store,main}.ts 提取到新增 A/{key-management,kong-secret}.ts，接入 A/direct-kong-runtime.ts。新增 F/src/lib/supabase-repo/app-api-keys.ts、S/migrations/20261231060700_app_api_key_management.sql、F/test/app-api/key-management.test.ts、S/tests/app_api_key_management.sql。

**Interfaces:** 内置任务复用既有 v1 和环境级 v2 队列。Cloud API 通过受限 RPC 领取、核对、完成、失败及撤出任务。Secret 适配器仅接收服务端固定名称，提供 read 和带 resourceVersion 的 patch。

- （旧计划）先测重复领取、过期租约、409 并发、PATCH 超时及完成 RPC 失败。普通客户端、越界网关或失效预留不得写入。
- （旧计划）复用既有服务端身份。在 amux 增加限定用途的 RPC，检查任务所属网关、预留、版本和租约。共享受限 SQL 逻辑，保留旧 writer 的 session_user 防护供过渡。禁止将 writer 角色授给 Cloud API 或向普通客户端开放。
- （旧计划）移入 RSA 生成、指纹校验、按 key_id 追加及受控撤出。冲突重新读取，未知结果先核对原预留及指纹。私钥不进入库、日志、响应或任务。多实例通过现有队列租约互斥，未接管时内置写入保持关闭。
- （旧计划）运行 F 新单测和隔离 PG17 的新权限测试、app_api_scoped_key_jobs.sql、app_api_scoped_key_withdrawal.sql。验证旧格式原地兼容、恢复仅完成原任务，提交本任务。

### 旧任务 4 · 去掉插件及运行时的证明依赖

**Files:** I/src/{access,provider,contract,schema}.lua，I/tests/{contract.lua,offline.sh}，A/{scoped-jwt-contract,kong-route-spec,scoped-origin-refresh}.ts，F/test/app-api/{scoped-jwt-contract,b1-kong-isolation}.test.ts、b1-kong-proxy.ts。

**Interfaces:** v2 签名配置沿用 target_app_environment_id、gateway_environment_id、key_id 和调用方集合，从已确认提供方身份带入期望公钥指纹。v1 继续兼容，不依赖 providers 文件或证明端口。

- （旧计划）先测只挂密钥卷且没有 Attestor 的真实 Kong。正确密钥签发可验 JWT，缺钥或错钥 503，错误调用方、方法和路径不触达模拟 FC。
- （旧计划）为每个 App 配置独立内网 CNAME 和仅匹配内部路径的 FC 自定义域名，绑定指定 VPC，核对域名 JWKS 与部署公钥。确认 Cloud API 与 Kong 的来源 VPC，验证公网直连携有效 RS256 仍为 403、私网请求成功、两入口拒绝对方令牌、公网业务入口拒绝内部路径。重新授权时同步更新域名公钥。
- （旧计划）仅从受信路由配置与对应 Secret 文件取得业务签名材料，验证目标绑定和指纹。移除证明探测端点及独立 provider 文件要求。保留 v1 路径、RS256 声明和伪造头清理。新内网路由只签 RS256，完成旧路由迁移后退出内网 HS256 刷新。先兼容旧配置，再由控制器输出新配置。同步更新 A/kong-admin.ts 的配置读回和等价比较，避免指纹被丢弃。
- （旧计划）使用临时 PG17 和隔离 Kong 复验首次缺钥到自动恢复、重发、已有请求不中断及撤权最终生效。单独记录两副本手动上传与单 Service 的差别。运行 I/tests/run.sh 和 offline.sh，核对无重启，分别提交两仓变更。

### 旧任务 5 · 提供检查连接和重新授权

**Files:** docs/openapi/teamclu-api.v1.yaml，F/src/lib/{repository-contract,routes/app-api-environment-grants,supabase-repo/app-api-keys}.ts，新增 S/migrations/20261231060800_app_api_provider_reissue.sql、S/tests/app_api_provider_reissue.sql、F/test/app-api/provider-reissue.test.ts。U/lib/backend/{types,cloud-api/internal-api}.ts，U/components/apps/{AppInternalApiTab,AppTabShell}.tsx，U/locales/{zh-CN,en}.json，U/components/apps/__tests__/AppInternalApiTab.test.tsx。

**Interfaces:** 在现有目标环境 internal-api 路径下，建议增加 POST check 和 POST reauthorize。传受校验的 gatewayEnvironmentId，重发另传 requestId 与预期旧 keyId。响应只含状态、公开标识、检查时间和部署进度。

- （旧计划）先写 OpenAPI 及权限、并发和 UI 红测。覆盖整对象缺失、单键缺失、指纹不匹配、读取失败、账号无权、环境切换后旧请求迟到。
- （旧计划）目标环境管理员按需检查，明确只检查管理记录与 Secret。整对象丢失提示运维恢复，403、超时不触发重发。页面不回传 Secret 内容，不调用业务接口。
- （旧计划）同一恢复请求只生成一个新 Key ID。沿用任务保存待部署的替代密钥，不插入第二条当前身份。按现有策略确认部署新公钥后，复核当前版本、预留、有效边及变更权限再更新关联与签名配置。更新所有绑定校验，拒绝旧回执。重发不承诺无中断，失败可重试，不能提前删除仍被引用的旧键。
- （旧计划）对照 dev 的环境选择器接入 getBackend()，展示等待部署、同步中和失败。运行 F 单测、PG17 恢复测试和 `pnpm --filter @teamclu/app test:unit`，验证已撤授权不复活和兄弟环境不变，提交本任务。

### 旧任务 6 · 清理候选并完成本地回归

**Files:** services/app-api-attestor/，F/src/b1-controller.ts，A/{isolated-peer,isolated-inventory,b1-channel,b1-reports,b1-denial,scoped-evidence-peer,scoped-evidence}.ts，S/manual/hangzhou-dev/app-api-b1-{nonce,writer-bind,writer-scope}.sql，S/tests/app_api_b1_split_owner.sh，F/test/app-api/b1-kong-{fixture,evidence,writer,joint.test}.ts，新增 docs/verification/app-api-baseline-refactor.md。

**Interfaces:** 联合测试以授权管理状态、真实 Admin 读回及实际代理请求为独立断言。测试请求只用于验收，不接入运行时发布条件。

- （旧计划）以引用扫描和缺少旧服务时的启动测试先定位残留。未进 dev 的独立应用、回环通道和专用部署脚本不移植。已入库的旧证明对象先停用，确认无依赖后另用追加迁移收回权限。保留历史审计、业务 nonce、当前部署读回及旧 writer 回退能力。
- （旧计划）把联合夹具改为真实授权 RPC、内置密钥模块、临时 PG17、Kong、模拟 FC。禁用用例跳过和伪造 ACK。页面落后于配置生效属于正常结果，删除要求未确认时必须拒绝或必须放行的断言。
- （旧计划）空库及现有库升级分别运行，按实际 owner 和 RLS 复验。独立前置库运行 app_api_b1_split_owner.sh，更新其迁移清单。再逐项跑授权竞争、选择性撤权、撤出失败恢复和旧版本兼容。不复用线上库。
- （旧计划）在 F **串行**执行 `npm run typecheck && npm run build && npm test`，结束后再执行 `APP_API_SCOPED_LIVE=1 node --import tsx --test --test-concurrency=1 test/app-api/b1-kong-joint.test.ts test/app-api/b1-kong-isolation.test.ts`。全量零失败，两项真实集成零跳过。记录跳过原因、镜像、配置差异、UID、重启计数与清理结果，提交记录。

### 旧任务 7 · 杭州 dev 切换与旧应用退役（后续部署阶段）

**Files:** K/teamclu-service/cloud-api/dev/{manifest,app-api-registry,direct-kong-admin-network-policy}.yaml，K/gateway/apps-internal-kong/dev/{kong.yaml,key-writer/}，W/，.github/workflows/prod-images.yml，scripts/{check-app-api-stage-4b3.mjs,check-app-api-stage-4b3.test.mjs,lib/dev-release-workflow.test.js}。

**Interfaces:** 沿用共享网关的 Admin Service、Platform DB 的 kong_app_internal 和当前 Secret。切换清单记录旧镜像、任务代次、Secret 版本及指纹，不记录私钥。

- （旧计划）按[杭州 dev 流程](../../release/hangzhou-dev.md)核对实际账本、角色、SA、镜像、凭据引用及在途任务。K 仓库从共享 dev 清单做最小改动，不合入未注册 6B 草稿及其公共出口策略。先渲染测试，验证越权 Secret、覆盖兄弟键、跨网关、客户端调用管理端口均被拒绝。
- （旧计划）先追加兼容迁移，部署兼容插件及内置写入关闭的 Cloud API。保留现有网关、schema、Secret 和原凭据，设 KONG_DB_UPDATE_FREQUENCY=1。Cloud API 仅投射所需 SA 令牌，限定 API 出站及具名 get/patch，准入限制变更键和预留。禁止 list、watch、create、delete。
- （旧计划）暂停新签发，排空并停止旧 writer，确认无在途写入，撤旧写权后再授予并启用内置写入。共享身份必须支持现有任务再接管。对账指纹和有效授权，不复制、重签或恢复旧授权。观察期间保留可回退镜像。
- （旧计划）仅用获准的同团队 QA 环境验证授权、私网调用、选择性撤权、跨环境隔离、重复提交、单键重发与回退。用专用夹具验证整对象丢失，禁止删除共享 Secret。复测公网拒绝内部路径、既有登录和兄弟环境。清理试验授权与样例变更后核对无在途。
- （旧计划）回退时先停内置写入并对账，撤新权限后才恢复兼容的旧 writer。若旧版无法处理新增记录，冻结新签发，保留撤权和在服配置，按原任务恢复。禁止回灌整份 Secret 或倒退账本。
- （旧计划）验收及回退窗口结束后，确认无其他环境或流水线依赖，再移除旧应用、镜像入口、专用权限和废弃配置。跨环境仍用的构建目标保留。提交退役变更，核对部署记录和零残留写入者冲突。
