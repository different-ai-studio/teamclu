# App API Stage 1 Implementation Plan

> **杭州 dev 执行入口已更新。** 以[Cloud API 直接管理 Kong 实施计划](../superpowers/plans/2026-12-26-hangzhou-dev-direct-kong.md)为准。下文独立 Publisher、专用 PostgreSQL 实例和仅回环管理方案仅供回查早期设计与验证历史。

> **2026-12-23 重新定基：** 从旧分支 `4eeb87699176910a83906d9757e504665f0be322` 恢复此设计材料，业务代码仍完全基于最新 `origin/dev`。执行前必须先完成下述 Task 0A/0B，并阅读[最新实施条件评估](2026-12-23-app-api-stage-one-readiness.md)。旧分支中“已有模块”只代表复用候选，不能作为当前 dev 的代码或数据库事实。

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development to implement this plan task-by-task; use superpowers:executing-plans only if execution is explicitly switched to inline. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 交付同团队 App A → 私网 HTTP Kong → App B FC 的逐接口授权闭环，包括直接维护授权清单、凭据与新增密钥、Postgres Kong 发布、可诊断状态及部署验收。

**Architecture:** 保留双网关；公网网关保持静态 DB-less，沿现有 Cloud API 登录门禁访问 FC；保留当前 Cloud API 签发的 HS256 源站 JWT，不额外向普通公网路径签发本方案的 RS256 内部调用 JWT。内网网关使用 Postgres、BasicAuth、精确 Route、调用方 ACL 和 B 专属 RS256 JWT。Cloud API 保存期望状态与版本任务，内网 Kong 的唯一 publisher 经共享 Pod/容器网络命名空间的 loopback Admin API 收敛实体；不在每次业务请求中访问 TeamClu 授权数据库。

**Tech Stack:** 现有 Hono/TypeScript Cloud API、Supabase/PostgreSQL、Node 20 app-api-runtime、Kong OSS 3.9.4 兼容基线及自研 kong-upstream-jwt。部署适配覆盖香蕉 Docker Compose（宿主机受保护目录）和杭州 ACK/Argo CD/ACR（Kubernetes Secret），共享业务与发布器契约。具体生产镜像以执行前 GitOps digest 清单为准，不使用浮动 tag。

**Status:** 2026-12-23 用户已授权首批实施：Task0A兼容验证、Task0B最小基座移植、Task10B手动安装包准备。实际进度与测试见[本批实施记录](../verification/2026-12-23-app-api-stage-one-execution.md)。香蕉无现场访问/部署权限，其余任务仍待后续实施；本计划的命令不自动代表已执行。

**Spec:** [App 双 Kong 网关与 FC 授权路径](../specs/2026-11-02-app-gateway-fc-authorization-paths.md)，尤其“Stage 1 范围修订 · 2026-12-04”。本计划替代旧第二阶段计划中与 Stage 1、Postgres 或当前部署拓扑冲突的执行步骤，保留其历史测试记录。

## 首批实施进度 · 2026-12-23

| 交付 | 本地结果 | 现场状态 |
| --- | --- | --- |
| Task0A两类JWT兼容 | 27项新增真实JOSE/provider边界测试；App guard参考实现；独立评审通过 | FC独立入口能力未验证，生产配置未改 |
| Task0B最小基座 | 服务级SQL、默认off核心库、Postgres发布库、validate-only runtime；独立评审通过 | 无业务HTTP/持续publisher/自动撤权或数据库部署 |
| Task10B手动安装包准备 | 可复制目录、严格preflight、空库bootstrap、原子v1 key helper；11项runtime/包测试通过、Compose配置解析通过 | 无香蕉访问、无容器启动/真实KongFC验收 |

首批任务级和整分支规格/质量审查均已通过，发现的问题已修复；最终FC全量2,890项（2,856通过、0失败、34跳过），runtime11/11。以上仅记录用户指定首批，后续任务及原始复选框保持待实施/待验证，不以本地单测替代现场验收。

## 授权清单 API 后续切片 · 2026-12-23

用户追加授权 Task2 的直接授权事务 SQL，以及 Task3 的清单管理 GET/PUT，保持默认关闭，仅本地验证，不部署香蕉。本切片不包含 Task3 原文中的可信快照 loader/service endpoint，也不启动持续 publisher；快照加载随发布器集成处理。实际证据记录在 [授权清单 API 本地验证](../verification/2026-12-23-app-api-stage-one-authorization-api.md)。

补充契约：复用当前创建者/直接授权/一层代理继承的管理员规则；事务内锁定当前权限依据再检查。方法和精确路径不可原地修改，新接口需新路由 ID。成功保存仅返回 `pending` / `appliedGeneration: null` / `publication_pending`，禁用也不冒称已经撤回 Kong。管理入口绑定服务端环境 UUID，关闭时不注册路由；无需 publisher 机器令牌。旧 Task3 的快照测试清单不作为本切片完成条件，仍保留为后续发布器验收项。

## 内网 Kong 持续发布切片 · 2026-12-23

本切片接通授权清单、事务发布任务、可信私密快照、同主机单写者、内网 Kong Admin 读回和版本回执。发布器由两项显式开关启用，香蕉保持未部署。真实 Kong 3.9.4 与 HTTPS 模拟 App 的授权、逐调用方撤销及禁用结果见 [持续发布本地验证](../verification/2026-12-23-app-api-stage-one-publisher.md)。

对于 Task 5/6 的持续运行模式，先将当前环境路由的表达式改为无法匹配，再原地更新已归属的插件并开放新路由。停用实体保留，避免未经证实的级联删除。任务只需内网角色回执，管理清单仍以 `pending` 展示期望状态。凭据的产品发放、真实 FC 回执、生产就绪、GitOps、香蕉与现场部署继续使用后续任务的验收门槛。

## Global Constraints

- 仅同团队；B 管理员直接维护 B 的精确接口允许名单，A 管理员控制 A 的凭据发放和重部署。操作者权限必须在写入事务内复核。
- 私网 A→Kong 使用 HTTP/80；Kong→FC 使用 HTTPS 并验证证书/SNI。不在本期增加私网 TLS、DNS 或证书变更。
- 匹配可信目标 B、HTTP 方法、精确 `/internal/api/v1/…` 路径；查询参数不参与授权，动态模板、通配符、隐式 HEAD/OPTIONS 放行均不支持。
- BasicAuth 凭据只存入 A 的 App Secrets，密码不通过管理 API、日志或审计返回；A 管理员确认后重部署。公网用户 JWT 与 `X-TeamClu-Origin-Token` 分开。
- JWT 为 RS256、60 秒、每目标 B 独立私钥，可信 caller 来自认证 Consumer；新增 App 密钥不重启 Kong，轮换不实现。
- 参与安全闭环验收的 B 必须在内部 handler 前验签。保留用户先前的“App 自选接入，显示风险”；未接入的 App 只可标记风险接入，不可声称已完成 App JWT 防护。
- 保留两个独立网关，不向公网网关写入内部 Consumer、ACL 或签名私钥。复用现有完整 app_code，不生成 public_code。
- 不恢复已停止的个人 ECS/跨账号 dev 联网工作，不使用客户 `apps.mx5.cn` 验收。历史 dev 账号为 `1457752404144823`，个人账号为 `1317424610922997`；当前杭州架构记录账号为 `1664167993086068`。实际发布前须核对目标，不按“dev”别名推定账号或数据库。
- 本轮授权首批代码实施与香蕉安装包准备，未授权真实部署。Git遵循 `docs/release/git-workflow.md`：任务分支从最新upstream dev建立、PR目标dev且squash；prod晋升用已验收dev SHA→main的merge commit；push/PR仍需明确授权。
- 如需先集成未完成能力，使用 `APP_API_STAGE_ONE_ENABLED=false` 默认关闭，显式分环境启用；关闭时不触发路由注册、DB查询、密钥写入或自动切换现有App。
- 执行保留旧未提交工作；迁移只追加，不修改历史 SQL。业务客户端只调用 Cloud API。
- 香蕉环境按用户确认采用 Docker Compose，不要求迁移到 ACK。技能/runbook 中 Belayo 的 Swarm/Traefik 是历史记录，执行前核对实际 compose project、主机、数据库和边缘入口，不把 Swarm rollout 当作 Compose 发布命令。

## Review Focus

1. 跨团队、权限刚被撤销的操作者或伪造 upstream 配置：事务内拒绝且不生成发布任务。归属 Task 2/3。
2. 编码路径、斜杠、点段、大小写及隐式方法造成扩大匹配：拒绝不支持的输入，真实 Kong 与 B 实测不得绕过。归属 Task 4/9。
3. 发布中断、旧任务晚到和撤权并发：失败只可能缩小访问，旧 generation 不能恢复授权；不能将部分发布显示为成功。归属 Task 5/6。
4. 新密钥已写 Secret 但文件未投射，或 B 尚未部署公钥/A 尚未部署凭据：保持等待状态，不报可调用、不重启 Kong。归属 Task 7/8。
5. GitOps 回滚未回退 Postgres 配置，或重试恢复已撤销权限：逻辑快照以更高 generation 重发，按当前撤权状态审核。归属 Task 6/11。

---

## 基线与范围判断

2026-12-05 本地分支 `codex/app-api-phase-two` 已有目录/申请审批、双 DB-less runtime、凭据、密钥和入口证据代码；这些是复用候选，不代表与当前生产兼容。当时工作区还有Docker agent等未提交改动；本轮恢复的是已提交资料，不假定当时未提交内容已保存或已存在。

另一个历史分支已有提交 `6d0c369e23d0086e568e125e40bb1816764ac183`，包含 `kong-route-spec.ts` / `kong-publisher.ts` / `kong-admin.ts` 及测试，可复用“先撤路由、最后开放”和实体发布接口，其中已有loopback Admin adapter，但仍缺持久 fencing、环境隔离、完整安全配置读回和生产接线。其私钥文件 `.pem` 约定与当前 `appJwtSigningKey()` 的无后缀路径冲突；必须统一。草稿不证明已通过实际 Postgres Kong 验收。

2026-12-23 Kubernetes专职agent已fetch并只读复核 `teamclu-k8s/main` SHA `f77843d711430478b7bda3b8e44be8d6d122fc25`：prod内网Kong仍为Postgres/单副本Recreate/Admin loopback，尚无publisher，Secret optional，readiness仅Kong自身；observer仍未覆盖。dev已有外网App Kong和公网ALB路由，但没有内网App Kong overlay。以下任务必须分别准备dev内网依赖与prod闭环，Git事实不代表live已验证。

### 两种部署适配必须分别交付

| 事项 | 香蕉环境 Docker Compose | 杭州 ACK |
| --- | --- | --- |
| 编排与发布 | 已确认主机上的专属 Compose project，固定镜像digest | GitOps/Argo CD，由k8s agent负责 |
| Kong配置 | 建议同样采用内网Postgres、外网静态DB-less，复用同一实体发布器；作为本次修订待评审选择，不从旧Compose的DB-less默认值推断 | 内网Postgres为已检查的目标基线 |
| 内网publisher | 单个容器，`network_mode: service:app-internal-gateway`，访问loopback Admin | 同Pod sidecar，访问loopback Admin |
| 密钥更新 | 整个宿主机key目录只读bind mount给Kong；宿主机原子新增文件 | 整个Secret目录投射；等待文件实际可读 |
| 数据持久化 | 专用Kong数据库/账号；本机Postgres则持久volume+备份，不复用Supabase业务schema | 已有Kong Postgres依赖 |
| 实例就绪证据 | container ID、StartedAt、publisher boot身份、配置generation/hash | Pod UID、restart count、generation/hash |
| 网络 | 经核实的私网IP绑定+宿主机防火墙+Docker网络，FC双向连通另验 | 私网ALB/NetworkPolicy/FC出口 |
| 回滚 | compose镜像回退+更高generation逻辑配置重发，数据库volume保留 | Git revert/Argo+更高generation逻辑配置重发 |

Compose不是Task9测试夹具的生产复用，也不是要求香蕉迁移Kubernetes。香蕉FC未必与Docker主机私网互通；无法实证时不得将内网端口改绑0.0.0.0或公网来凑通路。用户已终止的旧个人ECS跨账号网络方案仍不恢复。

**不做：** 新的目录 UI、申请/邀请/批准状态机、OpenAPI 解析、完整 Agent 工具、动态参数路径、密钥轮换、零中断配置事务、多副本扩容、TLS 升级、自动生产切换。保留旧功能，不让 Stage 1 依赖它们。

## 文件与责任地图

路径均相对所属仓库。新模块按领域放置，不把不同职责堆进 main.ts。

| 所属 | 文件 | 责任 |
| --- | --- | --- |
| TeamClu / DBA | `services/supabase/migrations/20261223090000_app_api_stage_one.sql`；`services/supabase/tests/app_api_stage_one.sql` | 直接授权表、事务 RPC、隔离及版本任务 |
| TeamClu / FC | `services/fc/src/lib/app-api/stage-one-types.ts`、`stage-one.ts`、`stage-one-snapshot.ts` | DTO、管理入口、服务端可信快照 |
| TeamClu / FC | `services/fc/src/lib/routes/apps.ts`、`business-api.ts`、`repository-contract.ts`、`supabase-repo.ts`；`docs/openapi/teamclu-api.v1.yaml` | 接入现有鉴权与 Cloud API contract |
| TeamClu / FC | `services/fc/src/lib/app-api/kong-route-spec.ts`、`kong-publisher.ts` | 选取复用草稿后的确定性编译与发布顺序 |
| TeamClu / runtime | `services/app-api-runtime/src/postgres-kong.ts`、`publication-fence.ts`、`stage-one-publisher.ts` | Postgres Admin adapter、独占发布、运行编排 |
| TeamClu / runtime | 既有 `main.ts`、`pod-agent.ts`、`keys.ts`、`runtime-types.ts`、`scripts/sync-contract.mjs` | 模式接线、契约同步、密钥投射与 readiness |
| TeamClu / FC | 既有 `runtime-types.ts`、`runtime-jobs.ts`、`runtime-input.ts`、`runtime-routes.ts` | 内网单角色任务、服务鉴权和持久版本状态 |
| TeamClu / App | 既有 `caller-credentials.ts`、`provisioning/app-deploy.ts`；`examples/app-internal-jwt/node/*` | A Secrets 交付、部署回执、B 验签参考实现 |
| TeamClu / test | `services/app-api-runtime/test/fixtures/stage-one/`、`scripts/test-stage-one.mjs` | 隔离 Postgres Kong + A/B 集成验收 |
| teamclu-k8s / k8s agent | `gateway/apps-internal-kong/prod/{manifest.yaml,network-policy.yaml,kustomization.yaml,README.md}`、`ci/validate.py` | 唯一 publisher、Secret、网络和配置检查 |
| TeamClu / Compose | 新 `deploy/belayo/app-gateways/{compose.yaml,runtime.env.example,README.md,launch.mjs}`；新 `services/app-api-runtime/test/banana-compose.test.ts` | 香蕉部署适配、私网端口/目录/生命周期检查；env example仅键名和非秘密示例 |
| TeamClu / 文档 | `docs/verification/2026-12-05-app-api-stage-one.md` | 基线、测试证据、环境门槛、回滚记录 |

## 跨任务契约

新增 `stage-one-types.ts` 导出以下类型；runtime 通过既有 sync-contract 脚本生成镜像契约，不手动维护副本。

```ts
type StageOneRouteInput = {
  method: 'GET'|'POST'|'PUT'|'PATCH'|'DELETE'|'HEAD'|'OPTIONS';
  path: string; callerAppIds: string[]; enabled: boolean;
};
type StageOneRouteView = StageOneRouteInput & {
  id: string; targetAppId: string; version: number;
  desiredGeneration: number; appliedGeneration: number | null;
  state: 'disabled'|'waiting_caller_deploy'|'waiting_provider_deploy'|
    'waiting_keys'|'pending'|'applying'|'applied'|'failed';
  riskCodes: string[]; errorCode: string | null;
};
type StageOneSnapshot = {
  mode: 'stage-one-internal'; environmentId: string; generation: number;
  snapshotHash: string;
  routes: ApprovedRoute[];
  callers: ApprovedCaller[];
};
```

`ApprovedRoute` / `ApprovedCaller` 是 Task 4 中选取草稿的类型；快照增加 environment/team 元数据，并将私钥路径统一为既有 `appJwtSigningKey(appId).privateKeyPath`。密码快照只给已认证、指定环境的 publisher，禁止业务响应/日志。快照 hash 覆盖 canonical 非明文凭据元数据及 credential revision；原始密码不进入可公开摘要。环境与身份校验通过后才允许读取密文解密。

数据库契约采用旧分支的 `app_api_environments` 单调 generation、`app_api_jobs`/gateway_releases 任务状态作为复用候选，但当前dev并不存在这些表，须先由Task0B建立最小基座；新增直接授权表，避免伪造 document/request/approved grant。旧审批流程与 Stage 1 是独立来源；Stage 1 模式只读 Stage 1 表，同环境不得让两种发布者同时拥有同一 managed entity 命名空间。

## Task 0A：现有 FC 源站 JWT 与新增内网 JWT 兼容验证

**Files:** 当前 `services/fc/src/lib/apps-origin-auth.ts`、`apps-vanity.ts`、`app-platform/aliyun/fc.ts`；测试 `services/fc/test/apps-origin-auth.test.ts`、`provisioning/fc-client.test.ts`；新增设计验证记录，不在验证未通过前修改既有安全配置。
**Interfaces:** 当前源站头 `X-Teamclu-Origin-Authorization: Bearer <HS256>` 与计划内部头 `X-TeamClu-Origin-Token: <RS256>`；必须分别描述FC入口层和App handler前验签的职责。

- [ ] 写兼容测试：现有HS256公网代理调用保持通过；只有RS256内部头直接打当前JWT-only私网触发器应被拒；伪造/复制源站头不能变成可信内部caller。
- [ ] 保持当前有效FC入口和额外入口审计。评估最小改动候选：同一受控入口兼容两种凭据，或单独受控内部入口；明确TokenLookup/JWKS/方法路径覆盖及额外入口allowlist。禁止把现有触发器改anonymous或停止源站签名来绕开冲突。
- [ ] 用标准JOSE库验证既有HS256和新增RS256的各自合约；若验证同入口方案，不能将含oct对称密钥的JWKS当作公开公钥交付。App guard只信任RS256且固定issuer/audience/caller，不接受HS256作为接口调用授权。
- [ ] 本地provider fixture通过后，形成拟采用方案、影响文件、兼容回归和最小真实FC验证步骤。真实FC在有权限的已选环境单独验证；香蕉无访问权限不阻塞本地验证，但不能标记真实兼容通过。
- [ ] 审查兼容方案后才继续生产接线；Task9/11必须加入该方案的真实入站验收。提交仅含测试/设计或经评审的最小兼容实现，不修改普通公网安全策略。

## Task 0B：从最新 dev 移植最小 Stage 1 基座

**Files:** 按文件地图新建 `services/fc/src/lib/app-api/` 必需模块及 `services/app-api-runtime/`；新增 `services/supabase/migrations/20261223080000_app_api_stage_one_foundations.sql`、`services/supabase/tests/app_api_stage_one_foundations.sql`。旧审批/目录模块不整体导入。
**Interfaces:** 提供后续任务消费的caller/key metadata、environment/generation、jobs/leases、gateway release/ACK、audit/idempotency契约；旧helper签名作为候选，必须适配当前Hono与repository接口。

- [ ] 列出旧分支49个独有提交中按功能划分的可复用文件；另审阅已保留提交 `6d0c369e23d0086e568e125e40bb1816764ac183` 的 compiler、publisher、loopback Admin adapter及测试。它已不只是草稿，但仍缺环境隔离、生产fence与完整readback；禁止用临时验收脚本的no-op fence上线。
- [ ] 先为最小表/RPC、service身份、Secret交付、jobs状态写失败测试。新迁移自包含创建必要表和复合FK/RLS，不依赖未合并的20261102 App API迁移。route/grant不绑定OpenAPI document/request。既有app_code/部署/卸载语义保留。
- [ ] 按需移植纯模块与测试，runtime采用当前依赖/锁文件兼容策略，不能导回旧Cloud API jose5、旧facade和旧SDK配置。确保 `APP_API_STAGE_ONE_ENABLED=false` 时既有启动和部署不要求新表、新Secret或publisher在线。
- [ ] 当前业务route注册到 `services/fc/src/lib/routes/` 与 `routes/index.ts`；`business-api.ts`是测试桥，不作为新增路由实现位置。逐模块跑测试再commit；禁止合并旧分支全部164个变更文件或rebase覆盖当前866个dev提交。
- [ ] 最小基座在干净当前dev数据库副本完成迁移/卸载/删除回归后，进入Task2；完整申请审批产品仍后续实现。

## Task 1：建立可复用基线及隔离执行环境

**Owner:** 主 agent；Kubernetes 代码由 k8s agent 负责，数据库与镜像交付分别协调其 owner。
**Files:** 修改 `docs/verification/2026-12-05-app-api-stage-one.md`；不改运行时代码。
**Interfaces:** 输入本计划、设计及当前工作树；产出选定提交/digest/迁移清单及每项复用决定。

- [ ] 记录 `git status --short`、分支、HEAD、原 checkout 和 route-publisher worktree 的 commit/dirty 状态；用既有隔离 worktree 规范准备执行分支，保留所有旧未提交文件。不在含旧 Docker 改动的工作树批量 `git add .`。
- [ ] 对比保留提交6d0c369e2的compiler/publisher/Admin adapter及对应测试，仅移入经评审文件，不整分支 cherry-pick。核对生产 Kong digest、插件 SHA/schema、CPU 架构与 Node runtime image 基线。
- [ ] 运行基线：`cd services/fc && npm ci && npm run build && npm run typecheck`；`cd services/app-api-runtime && npm ci && npm run contract:check && npm test`；记录现有失败及归属，不能把已有失败当新功能验收通过。
- [ ] DBA 比对完整迁移链与目标已应用历史，标记哪些既有 app_api 表/RPC 尚未部署；新 SQL 的依赖必须在干净数据库和历史升级数据库均满足。禁止仅按文件日期推断已上线。
- [ ] 在证据文件列出环境门槛：离线 Docker 默认可执行；香蕉Compose和杭州prod分别准备部署diff，实际应用另获授权；杭州dev已有外网App Kong，真实App间调用仍缺内网部署依赖。香蕉记录实际Compose project/服务名、主机身份、Cloud API/DB和公网代理，不输出环境值；禁止套用个人ECS或历史Swarm标识。
- [ ] 自检记录没有密码、JWT、私钥或连接串；仅提交证据文件，commit `docs: record app api stage one execution baseline`。

## Task 2：直接授权数据与事务权限

**Files:** 创建上述新增 migration、pgTAP 文件；复用既有 caller/jobs/audit helper，不修改历史迁移。
**Interfaces:** 产出 service-role RPC `app_api_stage_one_put_route(caller_user_id, environment_id, target_app_id, route_id, expected_version, input, idempotency_key)`、`app_api_stage_one_list_routes(caller_user_id,target_app_id,environment_id)`；用户身份来自受验请求，不接受客户端替换。

- [ ] 写红测试 `stage_one_requires_current_provider_admin`、`stage_one_rejects_cross_team`、`stage_one_conflicting_version_is_409`：非 B-admin、刚移除成员、不同团队 caller 均不产生 route/job；并发同版本仅一次成功；重复幂等键不同内容拒绝。
- [ ] 运行 `supabase test db services/supabase/tests/app_api_stage_one.sql`，预期新 RPC 不存在而失败。只针对隔离本地库执行，不运行 live db push。
- [ ] 创建 `app_api_stage_one_routes`（id, environment_id, team_id, target_app_id, method, path, enabled, version, desired_generation, created/updated_by/at）和 `app_api_stage_one_route_callers`（route_id, team_id, caller_app_id）。约束复合 FK 保证同团队、同目标同方法同路径唯一；调用方关系去重；禁用保留审计记录。
- [ ] 实现 RPC：锁 environment 行和 route，复核当前成员/B-admin、A/B存在与同团队、expected_version、路径；事务内替换 caller bindings、递增 generation、保存审计、创建唯一 reconcile job。空名单只允许 disabled。禁用/删除 App 事务必须使相关路由失效并排入新版本。
- [ ] RLS 与函数授权沿现有 service-role 边界，撤销 anon/authenticated 直接写入；审计不写密码。增加 `stage_one_app_delete_and_undeploy_invalidates_routes`，验证 App 删除级联、卸载后不残留可调用状态且不破坏旧卸载流程。
- [ ] 运行新增及既有 `app_api_control_plane.sql`、`app_api_access.sql`、卸载兼容验证；干净迁移与升级链均通过后记录结果。仅 stage Task 2 两个文件，commit `feat: persist direct app api authorizations`。

## Task 3：Cloud API 直接维护入口和可信快照

**Files:** 新 `stage-one-types.ts`、`stage-one.ts`、`stage-one-snapshot.ts`；修改文件地图中的 FC facade/repository/OpenAPI；新 `services/fc/test/app-api-stage-one.test.ts`、`app-api-stage-one-snapshot.test.ts`。
**Interfaces:** `putStageOneRoute(context, targetAppId, routeId, input, expectedVersion, idempotencyKey): Promise<StageOneRouteView>`；`buildStageOneSnapshot(environmentId,generation): Promise<StageOneSnapshot>`。context 沿现有请求鉴权；repository 使用 Task 2 RPC；在当前 `routes/` 实现并注册，`business-api.ts`仅做测试桥兼容。

- [ ] 红测试：`PUT requires provider admin and uses authenticated user`，断言伪造 callerUserId 不生效；`snapshot never accepts client upstream or private key path`，断言请求中的 endpoint/teamId/path-to-key 不进入快照；`password is absent from route responses`。
- [ ] 运行 `cd services/fc && node --import tsx --test test/app-api-stage-one*.test.ts`，预期新 handler/快照函数缺失失败。
- [ ] 先定义 OpenAPI：`GET /v1/apps/{appId}/internal-api/routes?environmentId=…`、`PUT /v1/apps/{appId}/internal-api/routes/{routeId}`。PUT 包含 route input、expectedVersion、environmentId，幂等键用现有平台约定；200 返回视图，401/403/409/422 使用现有错误格式。支持 enabled=false 撤销，不额外引入删除语义。
- [ ] 实现 facade/repository、body 大小与数量上限（每路由最多 100 caller、每快照最多 1000 route；超限明确拒绝）；环境由允许的部署绑定核验，target host、FC HTTPS origin、keyId、teamId、caller revision 全部服务端解析。丢失目标绑定/公钥/密钥不发布 allow，返回具体等待原因。
- [ ] 新增 `snapshot_is_environment_scoped_and_excludes_other_mode`：不能读另一环境、旧审批源不混入 Stage 1。维护 CLI 延后到 Task 8；本期没有产品 UI 或 Agent 工具依赖。
- [ ] 运行上述测试及 `npm run openapi:lint && npm run build && npm run typecheck`，更新已使用的生成 contract；仅提交本任务文件，commit `feat: expose direct app api route management`。

## Task 4：精确 Route 编译与插件契约

**Files:** 选取移入 `kong-route-spec.ts`、`kong-publisher.ts` 和 `services/fc/test/app-api-kong-route-spec.test.ts`、`app-api-kong-publisher.test.ts`；本任务只完成编译器，publisher 行为由 Task 5 接手。
**Interfaces:** `compileKongRoute(input: ApprovedRoute): KongRouteSpec`；`ApprovedRoute` 为草稿字段加 `environmentId,teamId`；`ApprovedCaller` 为草稿字段加 `teamId,credentialRevision`。

- [ ] 红测试 `exact_host_method_path_only`：expression 为 host/method/path 三重等值，不生成 fallback；`reject_ambiguous_path` 拒绝 `%` 编码、点段、双斜线、通配符、模板、查询/fragment；HEAD 与 GET 分别授权。使用 Query 不改变匹配的测试移交 Task 9 实机证明。
- [ ] 运行 `cd services/fc && node --import tsx --test test/app-api-kong-route-spec.test.ts`，预期草稿缺少环境隔离/TLS/path 统一约束失败。
- [ ] 实现确定性排序、去重、环境前缀名称与 owner 标签；只能管理 `teamclu-app-api` + environment owner 的实体。统一私钥路径为现有 key helper 的无后缀路径，不能继续用草稿 `.pem`。HTTPS upstream 强制 `tls_verify=true`，保留正确 upstream Host/SNI；禁止用户任意 URL、IP、端口与降级 HTTP。
- [ ] BasicAuth `hide_credentials=true`；ACL 对应 caller UUID group，插件在 Route 对应独立 Service 范围。核对当前插件 schema、priority 与 header overwrite：不信任来访 Origin Token、Consumer/User 身份头；可信 caller 只来自认证结果，Basic 密码不得到 B。不能靠较晚执行的 request-transformer 清理来保证 signer 的输入可信。
- [ ] 运行编译器测试和既有 `app-api-gateway-config.test.ts`；记录精确插件字段与 JWT claims 合约，若插件缺字段则由插件 owner 补齐并固定 digest 后才能 Task 9。提交 `feat: compile isolated exact app api routes`。

## Task 5：Postgres Kong Admin 实体适配器

**Files:** 新 `services/app-api-runtime/src/postgres-kong.ts`、`test/postgres-kong.test.ts`；完善移入的 `kong-publisher.ts` 及测试；同步契约脚本增加所需纯类型/编译模块。
**Interfaces:** `createPostgresKongAdmin({baseUrl,environmentId,timeoutMs}): KongPublicationAdmin`；复用草稿 `publishApprovedKongSnapshot(snapshot,admin,fence)`，返回 `{generation,routeNames}`。默认 baseUrl 唯一允许 `http://127.0.0.1:8001`。

- [ ] 红测试 `never_posts_config_in_postgres_mode`、`never_deletes_foreign_entities`、`failed_plugin_write_leaves_route_absent`：禁止 `/config`，只改本环境 owner 实体，任何写入/读回失败不发布目标路由。
- [ ] 运行 `cd services/app-api-runtime && node --import tsx --test test/postgres-kong.test.ts`；预期 adapter 缺失失败。
- [ ] 实现分页列举、按 ID/自然键幂等 PUT/POST/DELETE、basic-auth/ACL 关系同步、plugins 按本 owner 替换；验证响应结构、限定超时。规范化读回检查 Route、Service、TLS、插件、Consumer/group 和 credential revision，公开 ACK 不含密码。
- [ ] 发布顺序采用草稿保守方案：先删本环境 managed routes，再更新 Service/plugins/Consumer/ACL，校验依赖后最后放 Routes，读回成功再 ACK。允许短暂不可用，不声称原子提交或无中断。失败保留 absent route，重试从该环境完整期望状态收敛。
- [ ] 增加 `admin_pagination_does_not_skip_stale_routes`、`unexpected_redirect_and_malformed_reply_fail_closed`；跑 runtime 测试及 FC publisher 测试。提交 `feat: publish app routes through postgres kong admin`。

## Task 6：持久 fencing、单角色发布与真实状态

**Files:** 新 runtime `publication-fence.ts`、`stage-one-publisher.ts`、`test/stage-one-publisher.test.ts`；修改 FC runtime jobs/input/routes/types，runtime main/pod-agent、contract sync；Task 2 migration 在尚未提交前可协作补齐，否则另追加 `20261223091000_app_api_stage_one_fencing.sql` 和对应 pgTAP。
**Interfaces:** `PublicationFence.withExclusivePublication(generation, run(assertCurrent)): Promise<T>`；`runStageOnePublication(job,deps): Promise<void>`。Stage 1 job 必须标记 mode，requiredRoles 固定为 `['internal']`，不改旧任务的双角色语义。

- [ ] 红测试 `stale_worker_cannot_restore_revoked_route`、`lease_loss_during_write_blocks_success`、`external_ack_is_not_required_or_written`、`same_generation_different_hash_rejected`。旧 gen 再迟到也不能将撤销变为 applied。
- [ ] 运行 `cd services/app-api-runtime && node --import tsx --test test/stage-one-publisher.test.ts`；FC `test/app-api-runtime-jobs.test.ts` 添加同类模式隔离测试，确认红灯。
- [ ] 使用控制面持久锁定发布身份/lease/generation/hash，且单 Pod 唯一 publisher 串行执行全部 Admin mutations；不允许仅用短租约判断替代实际单写者。Recreate 单副本部署，旧 publisher 确认退出前不交接。禁止直接扩容：多 Pod 强 fencing 另行设计，当前副本数不等于 1 则 fail readiness。
- [ ] 每步 mutation 前核验当前 generation/lease；写入中丢失租约，不继续放 Routes、不 ACK。新 job 获取独占权后先重新移除全部本 owner routes。持久发布记录只能单调前进，同 generation 同 hash 幂等，不同 hash 拒绝；失败记实际阶段和已验证 generation，不能把 desired 当 applied。
- [ ] 新增内部 runtime endpoint 的环境绑定/服务 token、超时、body 限制和日志脱敏；只向授权 sidecar 交付私密输入。默认不启动旧 worker/DB-less publisher，显式 `stage-one-internal-postgres` 模式才使用新路径。生成契约后执行 contract:check。
- [ ] 测试 `rollback_is_new_generation_not_old_job_replay`，覆盖重启、重复 job、发布中撤权、恢复后收敛；运行 FC/runtime 相关测试并提交 `feat: fence stage one internal gateway publication`。

## Task 7：新增 B 密钥不重启及就绪判定

**Files:** 修改 runtime `keys.ts`、`pod-agent.ts`；FC `app-verification.ts` 与 key-public 接线；新 `test/stage-one-keys.test.ts`；更新 runtime README。
**Interfaces:** 复用 `appJwtSigningKey(appId)` 和现有公钥上报接口；新增 `waitForSigningKey({appId,keyId,thumbprint,deadlineMs}): Promise<void>`。私钥不经公开 API；B 只获得 `TEAMCLU_INTERNAL_API_JWKS` 和 `TEAMCLU_INTERNAL_API_APP_ID`。

- [ ] 红测试 `new_key_waits_for_projection_without_pod_restart`、`mismatched_public_key_blocks_route`：只更新 Secret 后，在新文件可读且指纹匹配前 pending；不调用 rollout/restart，不以 Secret API 更新成功代替文件就绪。
- [ ] 运行 `cd services/app-api-runtime && node --import tsx --test test/stage-one-keys.test.ts`，预期缺失就绪握手失败。
- [ ] Stage 1 采用受控 Secret writer 流程：维护者通过受限运维工具为新 B 生成一次 RSA 密钥、将独立文件加入现有 Secret，公钥元数据登记控制面。Kong/publisher 使用整个 Secret 目录投射，禁止 subPath；私钥不入 Git、镜像或 B。不授予 runtime 任意 Kubernetes Secret 写权限。
- [ ] 公钥登记后走 B 现有部署确认流程；publisher 检查投射文件、keyId、目标和公钥指纹。缺 key、B 未部署 JWKS 或参考 guard 失败保持等待/风险状态。插件用新 path 动态读 key；固定 keyId 不覆盖原文件，本期不提供轮换入口。
- [ ] 测试既有 B1 持续调用、新 B2 增加文件后成功，记录前后 Kong Pod UID/restart count 不变；此证据须 Task 9 集成和 Task 11 真实环境分别出具。跑既有 keys/verification tests，提交 `feat: gate new app routes on projected signing keys`。

## Task 8：A 凭据部署、管理命令和可诊断状态

**Files:** 修改 `caller-credentials.ts`、`provisioning/app-deploy.ts`；新 `services/fc/scripts/app-api-stage-one.mjs`、`services/fc/test/app-api-stage-one-credentials.test.ts`；OpenAPI 补必要 caller/status action，README 给示例。
**Interfaces:** 复用 ensureAppApiCallerCredential/readAppApiCallerEnv/recordAppApiCallerDeployment。增加 `POST /v1/apps/{appId}/internal-api/caller` 幂等开通，只返回 `{credentialRevision,deployedRevision,state}`；route GET 返回 StageOneRouteView。

- [ ] 红测试 `caller_admin_required_and_secret_not_returned`、`credential_written_once_waits_for_confirmed_deploy`、`failed_deploy_does_not_ack_revision`：A-admin 和 B-admin 权限分开，未确认不重部署，不能将失败部署计为可调用。
- [ ] 运行 `cd services/fc && node --import tsx --test test/app-api-stage-one-credentials.test.ts`，确认缺失 action/状态失败。
- [ ] 新 action 仅 A-admin 调用；服务端自动生成并加密写入 A App Secrets，重试复用 revision，不重置密码。提供现有部署入口的链接/命令，由管理员明确确认后重新部署；保留 `TEAMCLU_INTERNAL_API_USERNAME` / `TEAMCLU_INTERNAL_API_PASSWORD` 的平台注入与防覆盖检查。
- [ ] CLI 消费 Task 3 HTTP API，支持 `list`、`put --file`、`disable`、`caller-enable`、`status`，用户 token 取环境，不打印；只更改授权和开通凭据，不隐式部署、不中转业务请求、不增加 Agent 工具。配置示例只写 UUID/方法/路径/callers，不写 upstream/privateKeyPath。
- [ ] readiness 区分配置 applied、A部署、B公钥部署/guard、风险和最近失败；不把业务 2xx 等同于授权配置就绪。不泄露跨团队 App 是否存在。跑 caller credentials/部署回归及 OpenAPI lint，提交 `feat: deliver caller credentials and stage one diagnostics`。

## Task 9：真实 Postgres Kong 隔离集成与 App guard

**Files:** 新 `services/app-api-runtime/test/fixtures/stage-one/{compose.yaml,caller.mjs,provider.mjs}`、`scripts/test-stage-one.mjs`；修改 `examples/app-internal-jwt/node/{guard.mjs,guard.test.mjs,README.md}`；runtime package scripts 添加 `test:stage-one`。
**Interfaces:** `npm run test:stage-one` 启动隔离 Postgres + 固定 digest Kong + publisher + A/B/C，运行并清理专属 compose project，输出脱敏 JSON 验收结果。未授权不能执行 B 内部 handler，计数器证明这一点。

- [ ] 写失败用例 `stage_one_end_to_end_matrix`，先对未接新 publisher 的隔离环境运行，预期精确授权/签名链未建立而失败。不得以 mock Admin 或 mock signer 的结果代替集成通过。
- [ ] 实现 guard：内部路由分发前验证 RS256 allowlist、issuer、audience=B、exp、允许时钟偏差、可信 caller；拒绝 none/HS256/错误 key/kid/签名/目标/过期及重复歧义 header。用户 Authorization 保留在普通公网语义，不当作入口令牌；不能只依赖 FC 路径黑名单。
- [ ] 集成矩阵：A→B GET精确路径成功；坏 Basic=401；有效 C 不在 ACL=403；未匹配 host/method/path=404；跨团队清单写入拒绝；query不影响授权；HEAD/OPTIONS、子路径、大小写、编码斜线/点段/重复斜线、伪造身份头均不得扩大授权。检查 B 不收到 Basic 密码。
- [ ] 覆盖撤销后新请求拒绝、旧 JWT 剩余不超过 60 秒及配置 clock tolerance；直达 B 内部路径缺/错 JWT 拒绝。已签发 bearer token 仍有重放窗口，报告不能写“即时使所有 token 失效”。
- [ ] 覆盖写插件中断、Admin 超时、旧任务重放、publisher/Kong重启读回、增加B2私钥不重启B1、wrong certificate/SNI拒绝。验证真实数据面生效而非只读 Admin 状态；记录单副本缓存可见性，不承诺未来多副本一致性。
- [ ] 跑 `cd examples/app-internal-jwt/node && npm ci && node --test guard.test.mjs`；runtime `npm run test:stage-one && npm test && npm run contract:check && npm run build`。提交 `test: verify stage one through postgres kong`。

## Task 10：GitOps publisher、Secret 与私网连通准备

**Owner:** 必须委派 k8s agent；镜像由 image owner，数据库身份由 DBA，任何基础设施变更由 tf owner。只准备可审查改动，不部署。
**Files:** teamclu-k8s 文件地图中的prod文件；新 `gateway/apps-internal-kong/dev/{manifest.yaml,network-policy.yaml,kustomization.yaml}` 和 `argocd-custom/app/teamclu-dev-apps-internal-kong.yaml`，按repo规则接入根kustomization/AppProject；dev私网入口文件由k8s owner按现有dev-edge/ALB归属确定；必要时 `argocd-custom/project/apps-internal-kong.yaml` 资源白名单；TeamClu runtime Dockerfile/CI 镜像路径按现有规则交付 digest。
**Interfaces:** 使用 Task 6 模式、Task 7 Secret 挂载契约、Task 9 通过的 Kong/plugin/runtime immutable digests。

- [ ] 先增加 CI 断言：Postgres配置、单副本Recreate、Admin仅loopback、无AdminService、内网HTTP80、外网无私钥、Secret目录非subPath、readiness包含publisher当前配置/keys。运行 `python3 ci/validate.py` 预期新增资源尚缺而失败。
- [ ] 先为杭州dev交付独立内网Kong overlay与Argo登记草稿，DB账号/Secret/key/目标FC网络必须隔离；dev已存在的外网gateway复用，不重建，不借用prod内网Kong来验收dev。只在显式环境发布授权后应用。
- [ ] sidecar 与 Kong 同 Pod，通过 `127.0.0.1:8001` 写配置；优先 sidecar 主动拉取已有 runtime job/input，不对集群开放管理接口。不新增通用 Admin 远程端口。确保只有一条写入路径，旧 DB-less/Docker agent 不并行运行。
- [ ] Secret 只提交引用，核实既有 `apps-internal-kong-origin-jwt-keys` 内容键名。缺少签名 key 不得仅由 optional volume 或 Kong `/status/ready` 判就绪。CPU request≥50m、无 CPU limit、内存request=limit，镜像digest固定。
- [ ] NetworkPolicy 保留 ALB→8000/8100，仅加核实后的 FC私网HTTPS443 与 publisher控制面所需出口；现有 DNS/RDS 放行不代表 FC 已通。标准 NetworkPolicy 不支持 FQDN，不把一次DNS解析IP硬编码为长期地址；目标范围由 k8s/tf owner 据网络证据收敛。不能放开任意公网来掩盖问题。
- [ ] 不修改外网Kong静态配置、不重新bootstrap现有Kong数据库。若新增资源种类，核对 ArgoProject 白名单。补 apps-internal-kong 的 observer 支持或写明使用 ACK Workbench 的只读核查步骤，不能引用不存在的 watcher 覆盖。
- [ ] 运行 `kubectl kustomize gateway/apps-internal-kong/prod`、`kubectl kustomize component/alb-internal`、`python3 ci/validate.py` 和 `python3 -m unittest discover -s ci -p test_watch_argocd_release.py`；资源与CI检查全绿后仅本地提交 `feat: prepare stage one internal kong publisher`，交付 diff/digest/Secret清单，等待发布授权。

## Task 10B：香蕉可手动安装的独立 Docker Compose Kong 包

**Owner:** 主 agent/运行时 worker；本任务不属于Kubernetes，不委派k8s执行。数据库依赖由DBA核实，镜像由image owner交付。
**Files:** 新 `deploy/belayo/app-gateways/{compose.yaml,runtime.env.example,README.md,launch.mjs}`、`services/app-api-runtime/test/banana-compose.test.ts`；按需复用既有 `docker-agent.ts`、`readiness-relay.ts`、Docker identity模块；共享发布逻辑必须使用Task5/6，不再复制一套DB-less授权执行器。
**Interfaces:** `launch.mjs <protected-config-file> <env-file>` 只管理专属Compose project；显式环境、主机身份、私网IP和image digest。启动配置不得硬编码历史dev账号或假定宿主机支持阿里云IMDS。当前不连接香蕉主机、不列容器、不核查凭据；所有现场字段由维护者填入，包不依赖香蕉现有服务采用Compose还是Swarm编排。runtime模式仍为 `stage-one-internal-postgres`，部署backend明确为Docker。

- [ ] 写红测试 `banana_compose_uses_postgres_publisher_and_loopback_admin`、`banana_has_no_public_internal_port_or_docker_socket`、`new_key_does_not_recreate_kong`、`kong_recreation_invalidates_publisher_identity`。断言外网gateway无B私钥、Admin8001未ports发布、internal仅绑定核实私网IP、无容器挂载docker.sock，镜像无浮动tag。
- [ ] 运行 `cd services/app-api-runtime && node --import tsx --test test/banana-compose.test.ts`，预期部署文件/契约缺失失败。先评审旧 `deploy/self-host/app-gateways` 的dev专用启动器、硬编码账号、双DB-less worker和两角色ACK要求，不能原样复制上线。
- [ ] 创建独立香蕉Compose文件：内网Postgres Kong、唯一publisher、外网静态DB-less Kong；Postgres连接以独立受限账号提供，若新增本机Postgres服务必须专属持久volume、健康检查和备份。bootstrap只对空库执行，已有库先检查schema/migration状态，不每次up重复初始化。不能改用Supabase amux业务schema。
- [ ] publisher共享internal Kong网络命名空间，Admin只loopback；控制任务主动出站拉取，无远程Admin入口。采用已有就绪relay则保持raw proxy与Admin不直接发布，只暴露经验证的relay；验证publisher身份绑定、stale关闭行为、进程重启和Kong重建的恢复顺序。`depends_on`不等于控制面/密钥就绪。
- [ ] root保护宿主机配置/凭据/key目录，受控工具只为新B原子新增独立key文件（同目录临时文件、fsync、rename），目录只读挂载到internal Kong/publisher；禁止单文件bind mount或Compose secrets单文件替换作为热新增保证。权限UID/GID按镜像验证，key不入Git/日志；外网容器无目录挂载。新增App不运行 `compose up --force-recreate`，Task7等待文件与公钥握手后发布路由。
- [ ] launcher先执行非敏感结构校验，使用明确project/env-file/compose路径；不能打印渲染后的含秘密compose config。安装包检查维护者提供的host/privateIP/environment/digest，不将历史值视为已核实现场。不允许任意环境变量静默换目标。记录容器ID/StartedAt和publisher boot身份；重建Kong时显式重建共享其网络命名空间的publisher/relay并重新握手，旧ACK不能继续算ready。
- [ ] README记录既有Cloudflare/边缘代理→external Kong→Cloud API→FC接线；不因新增App Kong删除平台现有Traefik/Caddy。私网A FC→Docker主机和Docker→B FC分别实证，若须新增网络/防火墙/DNS或切流则交付单独diff待授权，不能修改客户域名来验收。
- [ ] 跑新增测试、Task9矩阵的Compose部署适配版本，以及 `docker compose --env-file <test-only-env> -f deploy/belayo/app-gateways/compose.yaml config --quiet`。测试新key前后Kong容器ID/StartedAt不变、publisher宕机/重启fail-closed、Postgres重启配置持久、主机重启按序恢复。只清理fixture project，不执行 `down -v` 到实际环境。
- [ ] 仅提交本任务适配文件和评审通过的共享runtime更改，commit `feat: prepare banana compose app gateways`。现有Belayo发布workflow是否实际支持本Compose project须先核验；若仍Swarm image-update脚本，则新增专属受控部署入口并测试，不复用错误rollout命令。

## Task 11：迁移兼容、环境发布与端到端验收

**Owner:** 主 agent 协调 DBA/k8s/image owner；真实操作须用户指定环境并授权。
**Files:** 持续完善 `docs/verification/2026-12-05-app-api-stage-one.md`；不混入客户环境或原 ECS 网络修改。
**Interfaces:** Task 1基线、Task 2迁移、Task 9离线报告、Task 10 GitOps diff或Task10B香蕉Compose diff；产出 environment+commit+digest+generation+脱敏验收矩阵。

- [ ] 先跑完整迁移兼容：干净库→所有迁移→pgTAP；历史目标schema副本→待应用迁移→pgTAP；重点检查 app_code复用、部署/卸载/删除级联、旧审批数据不迁入Stage1。既有数据库不能 `reset`。记录每条迁移及依赖，不将未应用旧app_api迁移遗漏。
- [ ] 真实迁移遵守最新数据库规则：Supabase MCP已退役，不配置、不调用。杭州Dev/Prod按各自release guide的迁移runner和ledger验证，Ops MCP只读核查；迁移注明business表读权限分类，credential-only表不开放给ops reader。香蕉按其维护者已审查的DB变更流程手动执行并回交ledger/结果，安装Kong的假设不等于已获平台DB权限。
- [ ] 发布前核对账号/region/VPC/namespace/FC/数据库、回滚快照和测试App；用户尚未确认实际环境时只提交准备结果，不创建收费资源、不写生产Secret。真实 dev 若尚不含 App间调用，另确认扩展清单，不能以prod测试替代dev请求。
- [ ] 按目标选发布适配，不能混用：杭州走镜像→GitOps→Argo；香蕉走已核实Compose部署入口，固定project/image digest，先备份专用Kong数据库，保留volume。授权后逐步发布：schema向后兼容→Cloud API→publisher/Kong→新密钥与B公钥部署→A凭据部署→精确授权；每步记录检查结果和停止条件。上线不得顺带切换客户域名或修改公网登录策略。
- [ ] 从真实 A FC 发请求，经私网HTTP Kong到B私网FC，执行Task 9矩阵；分别证明 A→Kong、Kong→B、B guard，而非由Podready推定。新增B2密钥前后记录ACK的KongPodUID/restartcount，或香蕉的container ID/StartedAt；必须保持不变。普通公网路径仍走External Kong/CloudAPI，不签内部JWT，公网内部命名空间拒绝；直接FC普通路径风险单列，不伪称已由内部JWT解决。
- [ ] 只读ACK验收（由k8s agent/Workbench执行）：`kubectl -n teamclu-prod rollout status deployment/apps-internal-kong --timeout=180s`、get deployment/networkpolicy、`kubectl -n argocd get application apps-internal-kong`；namespace必须替换为已确认目标。记录数据面结果、实际generation/hash、未完成项。
- [ ] 演练回滚：先撤销新增路由确保拒绝，再按当前有效授权审查的 last-known-good 逻辑快照，以**更高 generation**重发并数据面验证；杭州manifest回退经授权Git revert/Argo同步；香蕉按已记录旧image digest回退Compose，保留数据库volume，恢复共享网络命名空间的publisher并核验身份。Deployment rollback或Compose镜像回退均不能回退Postgres实体，禁止 `down -v`。旧快照含已撤销caller时禁止直接恢复；schema默认保留兼容新增表，不执行破坏性downmigration。
- [ ] 只有权限矩阵、真实FC链、新key不重启、撤权/失败/回滚证据全部满足才标记本阶段验收通过。未授权真实发布时结论只能是“离线通过、待指定环境部署”，不能写第二阶段部署验收已完成。

## 执行顺序、评审和最终交付

依赖：Task1记录基线 → Task0A/0B完成兼容与最小基座 → Task2 → Task3；Task 4基于3的contract；Task 5依赖4；Task 6依赖2/3/5；Task 7/8在3/6契约固定后完成；Task 9依赖4–8；Task 10和10B均使用9通过的共享制品，分别交付ACK与香蕉Compose部署适配；Task 11按目标选择对应适配验收，不要求香蕉依赖ACK部署成功，并需真实发布授权。Task0A/0B在新功能代码之前完成；Task1先记录干净基线，不预设移植模块已存在。独立任务可分工，但同文件与schema不并行编辑。

沿用用户已选择的子 Agent 执行：每任务新实现上下文，先规格符合性评审，再代码质量评审，失败修复后复核；最终整分支复审。Kubernetes始终交给k8s agent，不能用普通worker代替。每步commit仅包含任务文件，不自动push/PR。

最终交付：直接授权API及运维命令、追加迁移与pgTAP、Postgres发布器与隔离集成报告、Secret/JWKS/凭据部署手册、ACK GitOps与香蕉Compose两种准备diff及digest清单、明确目标环境的部署/回滚证据。轮换、目录/申请审批、Agent工具和产品UI后续单独计划。

## 计划自检记录

- 规格覆盖：精确ACL/同团队(2–5)、双网关与公网边界(4/10/11)、HTTP80和FC HTTPS(4/9/10)、AppSecrets与重部署(8)、新增密钥不重启(7/9/11)、状态/审计/撤权(2/3/6)、真实FC验收与回滚(11)。
- 类型衔接：Task3定义snapshot mode；Task4定义route/caller；Task5Adminadapter；Task6fence和runtime；7/8复用现有helper，无独立重复任务队列。没有为简化清单伪造审批记录。
- Review Focus五项均有对应红测试和真实集成断言；未将Admin读回、私网域名或Podready当作安全闭环证据。
- 香蕉Compose覆盖：持久Postgres、loopback publisher、目录热新增密钥、容器身份/就绪、主机网络、专属发布入口及保留volume回滚均归Task10B/11；历史Swarm记录不作当前证据。
- 剩余执行门槛明确为目标环境/授权、按当前release guide的DB变更通道、FC两类JWT兼容方案、插件实际schema与固定digest；均安排先核对后继续，不以未验证信息填充通过记录。
