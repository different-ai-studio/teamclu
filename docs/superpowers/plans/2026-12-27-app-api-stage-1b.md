# Stage 1B · 新 App 自动接入与密钥热加载 Implementation Plan

> Stage 1B 已于 2026-12-27 在杭州 dev 单应用环境[正式结项](../../verification/app-api-default-access-hangzhou.md)。

> **最新决策** 参见[默认开放与按需身份设计](../specs/2026-12-27-app-api-default-access-design.md)。下文保留原灰度实施与历史验收范围。后续不再要求申请开通、团队或 App 名单。密钥投射按 180 秒超时，路由传播仍按 60 秒验收。

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 获准团队的新 App 经管理员开通并确认部署后，无需逐 App 改代码、改清单、手工写库或重启 Kong，即可作为调用方或提供方参加精确授权。已有 B1 在 B2 正常接入期间保持可用。

**Architecture:** Cloud API Kong Controller 独占 Admin 写入，平台数据库保存登记和回执，受限写入进程追加固定 Secret。Kong 经卷投射获得新键，动态核验环境、目标和 FC 绑定。

**Tech Stack:** TypeScript、Hono、PostgreSQL、pgTAP、ACK、Argo CD、Kong 3.9.4、Lua、杭州 FC。

**Spec:** [Stage 1B 设计](../specs/2026-12-27-app-api-stage-1b.md) · [Stage 1A 结项](../../verification/2026-12-27-app-api-stage-1a-closeout.md)

**历史状态　杭州 dev 固定名单热加与连续性已验证，保留验收缺口，未结项。已授权仅新增同团队 QA C，结果见[验证记录](../../verification/app-api-stage-1b-hangzhou.md)。** 基线 `339b88df0` 与 teamclu-k8s `50f466d2`。以下路径相对 TeamClu 根目录，K8S 表示 teamclu-k8s，K 表示其 `gateway/apps-internal-kong/dev/`。F 表示 `services/fc/`，L 表示 F 下的 `src/lib/app-api/`，T 表示 F 下的 `test/app-api/`。新文件和命令由相应任务创建。

## Global Constraints

- 杭州 dev 先行，只纳入经批准的 QA 范围。默认关闭，静态模式保留。禁止部署香蕉、生产、修改客户域名或新开公网入口。仅同团队，精确方法和路径。保留私网 HTTP 18080、Admin 私网 HTTP 8001、Kong 到 FC HTTPS、原生 HS256 和独立 RS256。
- 业务客户端只访问 Cloud API。角色开通、部署确认、接口授权三项独立。私钥不进入业务进程。Admin 和代理均禁重定向，日志不含凭据、令牌、密钥或 Secret 响应体。
- 每项由新子 Agent 实现，独立审查规格和质量。先编写下列测试，执行并记录预期失败，最小实现后复跑至通过，再提交该项列出的文件。T 下测试命令统一从 F 执行 `node --import tsx --test test/app-api/<列出的测试文件>`，逐个传入文件路径。每个实现提交前运行 `git diff --check`，不得夹带无关改动。
- 数据库由 DBA 负责，ACK、GitOps、网络和回退由 k8s Agent 负责，镜像由 image Agent 负责，真实业务验收由 QA 负责。走 [Git 工作流](../../release/git-workflow.md) 和 [杭州 dev 发布流程](../../release/hangzhou-dev.md)，不改历史迁移，不在客户端使用 Supabase。
- 顺序为 0 → 1 → 2，随后 3 与 4 可分别开展，5 依赖 2、3、4，6 和 7 完成后进入 8 → 9 → 10。首次升级与热加验收分开计时。

## Review Focus

| 风险 | 必须证明 | 任务 |
| --- | --- | --- |
| 两次请求同时创建密钥或写后掉线 | 不丢旧键、不重发新键、不冒认旧记录 | 3 |
| Secret 已写入，Kong 未读到或缓存了缺失 | 保持等待，随后同一 Pod 可签发 | 4、9 |
| 旧 attempt、租户变更或错目标复用 token | 拒绝旧证明，禁止串用 | 2、4、5 |
| 新增导致 B1 全撤、刷新饥饿 | B1 连续成功、B2 独立失败可恢复 | 6、9 |
| 撤权与在途发布、回退同时发生 | 无旧代覆盖，已撤权限不会复活 | 6、10 |

## Task 0 · 冻结环境和验证可行性

**文件** 新建 `docs/verification/app-api-stage-1b-hangzhou.md`，K8S 新建 K 下 `tests/hot-add.sh`。**输出** 基线、插件兼容表、允许的出口集合和测试身份清单。

- [x] 核对运行镜像摘要、Kong 插件源码版本、Secret 元数据与容量、卷挂载、自动重载控制器、Argo 自愈和现有 ACL。只记录非秘密元数据。验证原 A/B 已禁用的基线，记录当前代，不假定仍为 42。
- [x] 用隔离 Kong 和合成密钥先请求不存在的 B2，再新增文件。分别测试 signing-proof、真实上游 RS256、负缓存恢复、目标切换、并发签名和过期。验证现有插件能否直接读取新增文件。若原 fork 缓存缺失或只读一次，由镜像负责人先改为按目标和 keyId 延迟读取、缺失不永久缓存，固定新摘要后重测。
- [x] 核对两个杭州 FC 的私网解析与 443 出口。现有单 /32 若无法覆盖目标，先由网络负责人确认受限私网地址范围或受控出口，未覆盖时返回 origin_unreachable。不得放宽到任意地址或每个 App 人工改策略。
- [x] 运行 `bash tests/hot-add.sh`（K 目录，隔离夹具），保存旧版单 scope 和单 token 的失败证据，作为任务 4 的红测试。提交 `test(kong): capture onboarding baseline and hot-add checks`。

## Task 1 · 冻结管理接口与状态契约

**文件** 修改 `docs/openapi/teamclu-api.v1.yaml`，新建 L 下 `enrollment-types.ts`、T 下 `enrollment-contract.test.ts`。**输出** EnrollmentView 与 EnrollmentCommand。

- [x] 覆盖拒绝任意 endpoint、teamId、host、keyId、私钥、明文密码和伪造就绪字段。测试 caller/provider 并存、重复键同体重放、异体 409、无权限 403、越界 404、非法字段 422。
- [x] 在 `/v1/apps/{appId}/internal-api` 下新增 POST `/caller`、POST `/provider`、GET `/enrollment` 和 POST `/enrollment/actions`。写请求要求 Idempotency-Key。开通只传 environmentId；动作增加 role、expectedVersion、action，取 retry、suspend、acknowledge_guard_risk，最后一项强制携带当前 attemptId。重部署沿用现有确认流程。首个开通 202，重放原回执，读取 200。
- [x] EnrollmentView 返回 appId、environmentId 和独立 caller/provider 可空对象。每角色含 version、state、revision、deployedRevision、attemptId、riskCodes、errorCode、updatedAt；provider 附公开指纹、guardStatus 和受信 gatewayHost。按设计枚举状态。保留路由 GET/PUT 原语义。禁止缓存及返回敏感字段。
- [x] 在 F 运行 `npm run openapi:lint` 和契约测试，核对无新增警告，提交 `feat(api): define internal API enrollment contracts`。

## Task 2 · 最小权限登记、凭据和生命周期

**文件** 新建 `services/supabase/migrations/20261227090000_app_api_enrollment.sql`、`services/supabase/tests/app_api_enrollment.sql`，修改 L 下 `caller-credentials.ts`、F 下 `src/lib/routes/app-api-stage-one.ts`、`src/lib/repository-contract.ts`、`src/lib/supabase-repo/app-api-stage-one.ts`，新建 T 下 `enrollment.test.ts`。**输出** `enrollAppRole(command): Promise<EnrollmentView>`、`getEnrollment(appId, environmentId)`、`applyEnrollmentAction(command)`。

- [x] pgTAP 验证管理员权限并发丢失、同组织跨团队、重放、旧版本、重复登记、卸载重装不继承、错误身份调用 worker RPC。逐角色写入须锁定当前管理员授权和环境，重放前重验权限。普通成员及 Agent 不得以 appId 代替用户身份。
- [x] 新增 app_api_enrollments、app_api_key_jobs，唯一键分别为环境/团队/App/角色与环境/App/revision。绑定不可变申请编号，保存状态、版本、租约、重试、非秘密审计。定义 app_api_key_claim(workerId,leaseSeconds) 返回 jobId、lease、environmentId、appId、revision、reservationId，app_api_key_complete(jobId,lease,publicKeyPem,thumbprint) 校验预留与角色仍有效并登记公钥，app_api_key_fail(jobId,lease,code) 只接受白名单错误。过期 lease 不得提交。通过专用 RPC 执行，启用 RLS 并按迁移规范分类，禁止 anon、authenticated 直接访问。将应用失效、组织或团队迁移、角色停用与新一代撤回任务放在同一事务。
- [x] 复用 app_api_ensure_caller、既有加密格式和 App Secrets。生成一次 32 字节随机凭据，由带当前用户事务校验的封装 RPC 首写胜出，不新增明文副本。provider 只预留任务。开通时不自动部署、不授予业务路由。只有该 App 管理员可开通，授权清单仍由提供方管理员维护。
- [x] 新增 registry 模式的团队准入配置和每环境数量上限。首轮另限指定 QA App ID，静态和动态范围不可取并集。正式证明动态接入时使用隔离 QA 团队或预先批准的固定范围，测试窗口内不改配置。环境、团队、allowlist 缺失或异常不得退化为全量开放。
- [x] 隔离 PG17 分别执行空库完整迁移和从 1A 已有库升级，运行 `bash services/supabase/tests/run.sh app_api_enrollment.sql` 及 T 测试，旧权限、审计和回执不变。提交 `feat(apps): enroll same-team roles and seal caller credentials`。

## Task 3 · 隔离密钥写入器

**文件** 新建 `services/app-api-key-writer/{package.json,package-lock.json,Dockerfile,src/main.ts,src/store.ts,test/store.test.ts}`、`services/supabase/manual/hangzhou-dev/app-api-key-writer.sql`、K8S 的 K 下 `key-writer/{deployment,rbac,network-policy,admission}.yaml`。**输入** 任务 2 定义的 app_api_key_claim/complete/fail。**输出** 版本 1 的公开 SPKI 与指纹。

- [x] 测试同一任务重试、并发新增两键、写入后进程退出、容量不足、同名异指纹和租约失效。专用角色只准领取本环境有效 provider 任务、按租约提交公钥或受控错误。不得操作网关、任意 SQL 或接收客户端提供的键名。
- [x] `ensureKey(job): Promise<{publicKeyPem:string,thumbprint:string}>` 使用 Node crypto 生成 RSA 3072，按现有 PKCS 格式兼容性测试输出，公钥 SPKI。限定小写 UUID-v1。固定 Secret 以 get 和条件 JSON Patch 追加，原子写同键预留标识注解。冲突重读，已写未确认时重用原键派生公钥，禁止替换。预算同时考虑注解和对象限制。无证明的冲突停止并告警。
- [x] 在隔离集群验证专属身份对其他 Secret 和现有键的修改被拒绝，仅允许新增一键及对应注解。禁止改变其他 annotation、ownerReferences、type、immutable 及既有键。无通用 service_role，Kong 和 Cloud API 均无 Secret 写权限。日志及异常体扫描不得含 PEM、Basic 或 Secret 内容。写入组件独立发布镜像，固定 digest，初始 replicas=0，未部署准入策略前不得启用。
- [x] 在组件目录实现并运行 `npm ci && npm run typecheck && npm test`，K8S 仓库运行 `python3 ci/validate.py`。提交 `feat(keys): provision immutable provider keys with scoped writes`。

## Task 4 · 多目标 Kong 入口和网络

**文件** K 下 `scope.lua`、`signing-proof.lua`、`origin-token.lua`、`origin-handler.lua`、`origin-schema.lua`、`kong.yaml`、`kustomization.yaml`、`edge/ingress.yaml`、`edge/network-policy.yaml`、`tests/hot-add.sh`。修改 L 下 `kong-route-spec.ts`，T 下 `publication.test.ts`。

- [x] 复现 B2 被固定 scope 拒绝、两个目标共用 token、缺键后不恢复以及伪造目标请求。定义 `OriginBinding={environmentId,targetAppId,originHost,attemptId}`，仅允许可信 Admin 下发，Service 主机必须匹配；普通请求头不得选择目标、文件路径、attempt 或令牌。
- [x] teamclu-fc-origin 使用该四元组的规范序列化作为共享字典键，Admin 写与代理读共用一个函数。移除全局 token 回退，缺失、过期、错目标、内存不足拒绝转发。只存短期令牌，禁止持久化或回显。签名挑战仍限定环境、规范 UUID、随机 challenge，文件仅从固定目录派生。重复或错目标证明无效。
- [x] 先提供仅限原 B 的空配置兼容分支，兼容路径只读 B 专属 token，不向新目标回退。原 B 已持久化的插件配置经 Controller 写入新字段并读回，其他目标强制严格模式。确认旧对象不再使用后才能清除兼容分支。
- [x] 保留原 B 精确 Host，新增受限单层通配入口，保持私网 FC 子网白名单、内部路径和默认拒绝。复用现有 app_code，禁止重新编号；冲突或缺失明确拒绝。只按任务 0 证据设置私网 FC 出口，禁止公网兜底。保持 Secret 整卷 0440 只读，无 subPath、items、Secret 内容校验和或重载触发器。
- [x] K 目录运行 `bash tests/hot-add.sh`，交错 B1/B2 实测来源、签名、错误目标与不可见密钥，K8S 根运行 `python3 ci/validate.py`。F 复跑 publication 测试。提交 `feat(kong): isolate per-deployment origin tokens and signing proofs`。

## Task 5 · 受信部署与自动就绪

**文件** 修改 L 下 `deploy-receipt.ts`、`public-keys.ts`、`direct-kong-runtime.ts`、F 下 `src/lib/app-platform/service/apps.ts` 和 `src/lib/supabase-repo/app-api-kong-controller.ts`。新建 L 下 `provider-readiness.ts`、`services/supabase/migrations/20261227091000_app_api_readiness.sql`、`services/supabase/tests/app_api_readiness.sql`、T 下 `provider-readiness.test.ts`。**输出** `verifyProvider(binding, signal): Promise<ReadinessResult>`。

- [x] 测试写 Secret 后暂不可见、部署失败、同 revision 新 attempt、预检取消、签名挑战重放、错 FC 主机、旧凭据摘要和密钥不匹配。测试调用方与提供方同一 App 两种角色独立注入，用户环境变量不能覆盖保留前缀。
- [x] 复用正常部署及人工确认入口，不新增旁路。导入当前 QA A/B 时核对旧身份、已封存凭据及公钥，不重新生成，不从最新预检回填。新登记只有经实际部署的回执才算 ready。由后台任务在公钥入库或部署成功后重试验证，先核对持钥签名，再核对真实 FC 归属、trigger、部署版本与指纹。
- [x] 参考 guard 在固定内部就绪路径回显非秘密 appId、部署版本、随机 nonce 和 thumbprint，探测经受信私网源站认证，公网拒绝。该探测只是辅助证据。guardStatus 使用 unverified、probe_passed、verified、risk_accepted。固定探针在原生认证有效但内部 JWT 缺失或错误时均拒绝，且就绪元数据匹配才标为 probe_passed，允许进入角色 ready，不增设任何授权。verified 另需提供方管理员通过正常路由清单明确授权同团队调用方访问只读测试接口，由 QA 在报告中记录真实正向验签结果。管理 API 在具备可信自动验证来源前最高报告 probe_passed，不采信客户端自报 verified。未安装 guard 仅可由提供方管理员对当前 attempt 显式接受风险，重新部署即清空。严禁探测业务写接口。
- [x] 新增服务专属 `app_api_confirm_provider_ready`，在锁内比对当前部署、team、keyId、指纹、部署回执、attempt、revision 及无部署锁。原触发器 app_api_clear_signing_attempt 会清除同 attempt 的绑定，必须测试并调整为只在真正失效时清空。确认成功原子写就绪并排队，重复不增代，过期结果丢弃。禁止手工改回执。
- [x] 运行 `bash services/supabase/tests/run.sh app_api_readiness.sql`、T 下 provider-readiness、stage-one-deployment 和 direct-kong-runtime 测试，通过后提交 `feat(apps): confirm provider readiness against live deployment receipts`。

## Task 6 · 动态 inventory、差异发布和刷新

**文件** 修改 L 下 `stage-one.ts`、`kong-snapshot.ts`、`direct-kong-{runtime,controller}.ts`、`kong-{admin,publication}.ts`、F 下 `src/lib/supabase-repo/app-api-kong-controller.ts`。新建 L 下 `kong-registry.ts`、`services/supabase/migrations/20261227092000_app_api_registry.sql`、`services/supabase/tests/app_api_registry.sql`。修改 T 下 `direct-kong-{controller,runtime,integration}.test.ts`、`publication.test.ts`。

- [x] 红测试覆盖新增 B2 不写 B1、B2 签名失败不撤 B1、同一路由只撤一个调用方、停用目标、丢失 ACK、缓存错配、凭据变更、发布中撤权和源站刷新争用。
- [x] `loadRegistry(environmentId,generation): Promise<ReadonlyMap<string,OriginBinding>>` 从可信 App、团队、部署和就绪记录派生，补充 gatewayHost 与经过 verifyAppPrivateOrigin 验证的 endpoint，纳入 source hash、prepare、renew、finish 校验。拒绝自报上游地址，空 inventory 与读取失败分开处理。仅 `APP_API_KONG_MODE=registry` 使用新路径，缺省 static，禁止双写。
- [x] `planKongChanges(current,desired)` 按原 route 名和完整 Service、插件、凭据版本、ACL、部署绑定比较。保留相同实体，先撤删除项和发生安全变化的路由，复用原地禁用表达式；更新共享消费者前检查所有依赖路由。新增前完成证明和源站令牌预热。所有 Admin 写沿用租约与未决标记。全量读回后以实际目标、路径、方法、调用方集合执行 direct_finish，禁止伪造局部成功。
- [ ] 将异常路径的全撤改为按本代受影响集合补偿。范围不明时停止发布、报警并隔离入口，未决写不得自动清除。无效目标在快照构造前排除并标记原因。若新增失败，未变化目标继续服务的前提是旧授权与当前完整目标集合、凭据和部署均可证明一致；无法证明则停刷并明确降级。
- [x] 将单 caller 的 can_refresh 改为按目标核验全部已确认路由及调用方的服务 RPC，保存每目标确认摘要，覆盖发布中其他目标变化的场景。当前目标有收窄、失效、未决写或读取不确定时禁止续签。按目标独立刷新，60 秒 TTL、25 秒周期、单次 20 秒截止；首轮最多 4 个目标、并发 4，超限拒绝新增。停机时保留 drain 语义。禁止撤权后因其他路由仍在而给旧 ACL 续命。
- [x] 执行 `bash services/supabase/tests/run.sh app_api_registry.sql` 和本任务 T 测试，再用隔离 Kong 检查 B1 持续访问、B2 延迟投射、选择性撤权 403/200。提交 `feat(kong): reconcile dynamic targets without withdrawing unchanged routes`。

## Task 7 · 可用的接入指引、验签与诊断

**文件** 新建 `examples/internal-api/{README.md,guard.mjs,caller.mjs,guard.test.mjs}`、`docs/operations/app-api-stage-1b.md`，更新 L 下 `README.md`。

- [x] 用 Node crypto 测试缺失/过期、错误 issuer、audience、算法、密钥、伪造头、路径别名和有效签名。在 handler 前验证 X-TeamClu-Origin-Token，签发方 teamclu-app-internal-kong，RS256、短时有效、精确目标、已验证 consumername。用户登录令牌和原生源站 HS256 不得替代内部令牌。
- [x] 调用示例从保留环境变量读取 Basic，向私网 ALB 显式设置目标 Host，禁重定向，禁止用户指定任意上游。文档逐步演示开通、确认部署、查看状态、登记路由、诊断和停用。输出仅含错误码和请求 ID。标明 GET applied/disabled 与代理收敛有时差。
- [x] 运行 `node --test examples/internal-api/guard.test.mjs` 并在 F 运行 `node --import tsx --test test/apps-login-service.test.ts test/apps-origin-auth.test.ts test/apps-vanity.test.ts`，提交 `docs(apps): provide tested caller and provider onboarding examples`。

## Task 8 · 杭州 dev 灰度发布

**文件** K8S 的 `teamclu-service/cloud-api/dev/stage-one-qa-enable.yaml`、K 下 `kustomization.yaml`、`ci/validate.py` 和任务 0 记录。**依赖** 1–7 全部通过，已获 dev 发布及明确 QA 资源范围授权。

- [x] 从最新 dev 重新检查迁移时间戳、CI 选择路径和数据库账本。F 运行 `npm run build && npm run typecheck && npm test && npm run openapi:lint`，PG17 运行 `bash services/supabase/tests/run.sh`。确认模拟双调用方和真实隔离代理的 before、both、selective、revoked 阶段均通过。记录跳过项和替代证据。全分支独立审查通过后再发布。
- [x] 先发布兼容 SQL 和默认静态的 Cloud API。若拆分 PR，每一提交均可独立运行。按发布工作流预检、迁移、核验账本、镜像和 Ready。DBA 按受审脚本配置专用角色，k8s Agent 仅注入命名凭据和策略。写入器未启用前确认无意外业务权限。
- [ ] 确认当前授权基线及备份，维护窗口内一次性升级兼容 Kong Lua、私网规则和密钥写入器。核对 Argo Synced/Healthy、插件加载、Admin 仅 Cloud API 可达、普通 Pod 被拒、原公网监听不变、旧 B 原键可验。若存在其他活动路由或未决写，暂停切换并核实归属。
- [x] 设置 APP_API_KONG_MODE=registry、APP_API_KONG_TEAM_ALLOWLIST 和静态回退配置，开启写入器。先仅 A/B，对比静态与动态快照、角色和部署绑定。导入只接受同一环境原有记录，缺失证据走正常重部署。任一时间只允许一个模式执行写入。确认原授权、撤权、恢复后再进入热加窗口。
- [ ] 启用单个隔离 QA 团队的动态准入需确认其成员和 App 清单。若沿用原 QA 团队，仅用预先批准的 A/B/C 固定名单。固定名单可验证免重启，但还需在隔离团队验证无需逐 App 改名单后才可结项。发布记录必须标明实际模式及差异。提交 `deploy(dev): enable scoped App API registry and key projection`。

## Task 9 · 真实新增 App、免重启与选择性撤权

**文件** 新建 T 下 `onboarding-evidence.test.ts`，更新任务 0 记录。**角色** 原调用方 A、原提供方 B1、新的同团队 QA C。C 同时作为新提供方 B2 和第二调用方。C 必须是无旧键、无旧回执的独立 QA App。执行授权已覆盖原 A/B 及同一团队唯一新增的 QA C，开始前核对身份。

- [x] 测试证据校验器先拒绝只有 Pod Ready、重启计数重置、缺采样、B1 曾失败或仅 Secret 写入成功的记录。校验连续时间线、唯一请求 ID、版本和指纹，不记录敏感数据。执行 T 下 onboarding-evidence 测试。
- [x] **固定基线。** 在不涉及客户的私网环境建立 A→B1 GET 精确授权。先连续 60 秒每秒 1 次 200。记录 Kong Pod UID、容器 ID、restartCount、StartedAt、Deployment generation、ReplicaSet、镜像、工作进程标识和配置版本，持续 watch 到验收结束。确认没有自动重载、手动 reload 或受控发布。采样缺失不得算通过。
- [x] **热加。** 维持 A→B1 每秒 1 次。由 C 管理员通过正式入口开通 caller 和 provider，重复请求并核对仅生成一份凭据和一把新键。记录 Secret 资源版本变化、公开指纹、首次持钥证明、部署 attempt 及就绪时间。未确认部署前不可调用。由管理员确认一次正常 C 部署，禁止手改数据库、Secret、插件、路由、inventory 或调用就绪脚本。
- [x] **自动发布。** 新 C 就绪后，A→C 未授权 404。C 管理员授权相同方法和路径，要求 A→C 200、A→B1 仍 200，交错请求验证目标、调用方、指纹和 Basic 剥离。连续运行至少 130 秒跨两个令牌周期，B1 在基线至此无非 200、无超时，Kong 标识与重启数不变，C 不使用 B1 私钥。记录最后一次拒绝和第一次成功。网络错误应单列，重试不能覆盖失败。
- [ ] **选择性撤权。** B1 管理员授权 A 与 C，先均 200，只撤 C 后 C→B1 为 ACL 403、A→B1 仍 200；再禁用整条路由得到连续三次 404。验证普通成员 403、缺失/错误 Basic 401、错误方法/路径 404、公网内部路径拒绝、原有登录与公开页面未变。跨团队负例用本地 PG 和隔离身份，不访问其他真实团队。
- [ ] 对比每次 PUT、GET、ACK、Admin 回读和代理采样，记录 UTC 时间与传播延迟，不以 ACK 代替业务请求。每个变更最多观察 60 秒，超时失败，不盲目再提交。所有证据脱敏，提交 `test(apps): verify live enrollment without Kong restart`。

## Task 10 · 恢复、回退和结项

**文件** `docs/operations/app-api-stage-1b.md`、`docs/verification/app-api-stage-1b-hangzhou.md`。

- [ ] 隔离环境注入写入超时、权限撤销、旧代延迟、Admin 失联、投射迟到、过期令牌和进程重启。验证已知失败可退避重试，结果不明保留 fence，先查在途写入及真实配置再按受审流程恢复。禁止按时间自动解锁。共享 dev 不注入破坏性故障。
- [x] dev 演练受控配置回退（#625、#626，保留兼容镜像，未演练镜像降级）。先阻止新登记，撤回 C 相关授权并确认更高代和真实拒绝，保持 A/B 的经批准状态。基于当前仍有效授权重算快照，禁止复用会恢复旧权限的备份。无法确认撤权时先隔离受影响私网入口并停刷，通知负责人，确认在途请求和令牌到期。先恢复兼容配置、确认静态范围可承载剩余目标，再回滚镜像。保留数据库、密钥和审计。若静态模式无法承载则保持隔离并前向修复。
- [ ] 结束后复原原 QA 代码和禁用清单，核对调用方为空、有效路由 0、期望代与已应用代相等，无未决写或部署锁。注销会话、关闭探针、清理临时 Job。C 停用并隔离，临时键单独登记保管和退役责任；删除 App 或移除密钥需另行确认且验证无依赖。
- [ ] 由 QA、DBA、k8s 和代码审查者交叉签认。记录 PR、SHA、镜像、账本、角色权限、热加前后标识、两端实测、传播时间和回退结果。提交 `docs(apps): record Hangzhou Stage 1B acceptance and recovery`。只有任务 9 完整通过、任务 10 回退成功且无未解权限问题才提请 1B 结项。禁止将 A/B 回归或模拟测试标记为热加验收。

## 自检与交接

- 新 App 自助接入覆盖 1、2、5、7；新增密钥覆盖 0、3、4、9；多目标隔离和不停服覆盖 4、6、9；恢复覆盖 8、10。五项审查重点均有相应失败测试。
- 计划评审后按 Superpowers 子 Agent 流程执行。提交点分属两个仓库，必须分别审查并记录依赖，禁止仅凭 TeamClu 合并就宣告部署成功。
