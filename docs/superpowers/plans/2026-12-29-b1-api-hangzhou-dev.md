# B1.API 正式迁移与杭州 Dev 联合验收 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 把本地候选转为可审计的增量迁移，以隔离的真实 App、Cloud API、FC、OSS 与 Kong 验证授权、撤权、失败收尾和退役。

**Architecture:** B2 先发布并证明实际在服版本。内部 API 侧汇总一份迁移 PR，多环境侧审查共享生命周期函数，DBA 核验实际执行身份。兼容代码与隔离流量分开放行，Cloud API 直管数据库模式 Kong。

**Tech Stack:** TypeScript、PostgreSQL 17、pgTAP、ACK GitOps、Kong、FC、OSS。

**Spec:** [联合设计](../specs/2026-12-29-b1-api-joint.md) · [准入与恢复边界](../../verification/b1-api-readiness.md) · [Dev 发布指南](../../release/hangzhou-dev.md) · [迁移执行器](../../../deploy/db-migrate-psql/README.md)

## Global Constraints

- 本文是计划。只允许后续获批的杭州 `teamclu-dev` 隔离验证。平台 invoke 保持关闭，不动香蕉、生产、客户域名或共享 Stage One。不得恢复独立 Publisher。禁止使用线上凭据进行本地演练。
- 2026-12-29 协调快照。内部 API `cc847b379`、B2 代码 `2da2125a5`，文档头 `c5c0d6991`。[#2785](https://github.com/different-ai-studio/teamclu/pull/2785) 尚未合并，四项必需检查通过，[Linux Daemon](https://github.com/different-ai-studio/teamclu/actions/runs/52446039462/job/162240383134) 有 10 项失败，[Cargo Audit](https://github.com/different-ai-studio/teamclu/actions/runs/52446039443/job/162240382297) 失败。按最新头重查，不能据此认定已发布。[infra #94](https://github.com/different-ai-studio/teamclu-infra/pull/94) 已应用，Dev v9 策略及角色绑定已回读，E3 真实封存与恢复尚未完成。
- 按[分支流程](../../release/git-workflow.md)从 B2 合并后的最新 dev 建分支，移植必要增量，不把整个本地集成分支合回。禁止改历史 SQL。每项独立提交、规格与质量复审，推送、合并、DMS、GitOps、真实 QA 和清理须有对应授权。本文不触发任何工作流。
- 同团队，由目标环境 Admin 管理，精确方法和路径，平台解析唯一共同网关。调用方按自身策略确认部署，无额外共同审批。默认零授权。C2 前拒绝受保护变更。隔离边界只服务联验，不新增产品逐 App 白名单。证据只保留合成样例的脱敏标识、时间、版本、摘要和结果。
- 后文 M、D、P、F、T、V 分别指 `services/supabase/migrations`、`services/supabase/manual/hangzhou-dev`、`services/supabase/tests`、`services/fc/src/lib`、`services/fc/test`、`docs/verification`。新文件前缀 N 是 Task 1 锁定的唯一 14 位迁移号，不是待提交的字面文件名。

## Review Focus

1. 演练账本与真实 Dev 不同，错误基线或 owner 导致部分发布。Task 1、3、5。
2. 旧版本或其他网关受影响，错误默认环境获得权限。Task 2、4、6。
3. 撤权与领取并发，错误解锁或重复提升在服指针。Task 3、7。
4. 封存对象被覆盖、证明过期或恢复副本错绑。Task 4、7。
5. 回执早于代理收敛，部分 ACK 被当作全量退役。Task 6–8。

---

### Task 1: 固定 B2 基线和账本

**Files:** 新增 V/b1-api-dev-baseline.md、D/app-api-b1-precheck.sql。沿用 D/app-api-scoped-precheck.sql 的只读输出方式。

**Interfaces:** 输入 B2 合并 SHA、实际部署源码及镜像摘要、数据库身份和有序文件名。输出前置账本数量及 MD5、文件差集与各文件 SHA-256、函数签名/定义摘要/owner/ACL 清单、N 和双方责任人。

- [ ] 多环境侧以 `gh pr view 2785 --json state,headRefOid,mergeCommit,baseRefName,statusCheckRollup` 和 `gh pr checks 2785 --required` 复核。核对 [UUID 校验](https://github.com/different-ai-studio/teamclu/blob/c5c0d6991fc34bd921f7d8d109f5746d35643cbd/apps/daemon/src/http/app_ops.rs#L1144) 与 [a1/a2 样例](https://github.com/different-ai-studio/teamclu/blob/c5c0d6991fc34bd921f7d8d109f5746d35643cbd/apps/daemon/tests/http_apps.rs#L325)，保留非法 ID 拒绝覆盖，用合法 UUID 重跑 `node scripts/daemon-cargo.js test --test http_apps`，复核旧客户端兼容性，单独记录依赖审计处置。未合并时仅在隔离副本准备后续代码。
- [ ] 核实 dev `bdda1c0ea` 相对 `7a8a95ee9` 新增的 `20261230170000_partner_handoff_auth_boundary.sql`，逐份比对 B2 的 010000、011000、012000、020000、030000、031000、040000、050000 八份 20261231 迁移。用实际合并版本重新生成全名清单，不按前缀自动选取。
- [ ] B2 负责人提供 [E3 记录](https://github.com/different-ai-studio/teamclu/blob/c5c0d6991fc34bd921f7d8d109f5746d35643cbd/docs/verification/application-environments-b2.md)。用常驻身份跑真实 Cloud API，验证双暂存前缀、同桶封存、固定版本读回、覆盖后恢复及审计。容器另验受信签发和镜像摘要，不用 ZIP 代替。未取得实际证明不得放行联合流量。
- [ ] DBA 在获批只读通道回读杭州 Dev 主库 `teamclu_platform` 的 `_selfhost.schema_migrations`、签名、角色成员关系、函数定义、有效权限和 RLS。用漏一文件、错 owner、错定义、同数量不同文件集验证预检拒绝。teamclu-db 于 2026-12-29 15:17 回读 Dev 账本 317，排序末项为 20261230170000_partner_handoff_auth_boundary.sql。316 为更早记录，322 为本地空库。三者均不可代替 B2 后的现场清单。编号晚于已落账和已排期依赖且无冲突才可选，`20261231060000` 只作参考。

### Task 2: 替换测试审批和授权来源

**Files:** 新增 M/N_app_api_b1_scope.sql、P/app_api_b1_admission.sql。移植 P/fixtures/20261231060000_app_api_b1_fences.sql 中经复核的校验。修改 F/app-api/b1-grants.ts、T/app-api/b1-grants.test.ts。

**Interfaces:** 复用 `prepareB1Grant(tx, input, requestId, expected?) → edgeId` 和 `revokeB1Grant(tx, edgeId) → boolean`。新增私有 `amux.app_api_deploy_scopes`，按 operation、应用环境、授权边与网关保存不可变快照，关联实际部署确认、actor、generation、bindingRevision、双方身份修订和目标版本。

- [ ] 先测跨团队、无共同网关、多共同网关、保护/冻结、过期管理员、未确认部署、旧请求重放和两个 Caller 共享目标。新建、复制、改名及默认切换都不应获得权限。无部署时允许准备授权，不得标为已发布。
- [ ] 在原部署确认事务中按稳定顺序锁双方应用与环境，用可信会话和当前授权重算本次涉及的全部绑定。区分接口授权与部署确认，不能由客户端提交快照或通过授权自动批准部署。每个 operation 单独绑定，禁止复用旧批准。无匹配边、旧版或未知归属不走新例外。
- [ ] 移除对 app_api_b1_fixtures、测试管理员、固定 UUID、pg_temp、文本替换和 b1_fixture_legacy 的依赖。新表启用 RLS，无直接客户端读写；原 owner 通过私有 helper 访问。新增与存量接口并存，保留 v1、整 App 回收/删除及第二环境保护，不在联验中为已有接入 App 解禁第二环境。
- [ ] 先在隔离库运行 `bash services/supabase/tests/run.sh app_api_b1_admission.sql app_api_b1_grants.sql`，记录红测后复验。批量绑定任一项失败整笔回滚，已有凭据不重签。提交授权来源和测试。

### Task 3: 共享生命周期、撤出与分离 owner

**Files:** 同一 M/N_app_api_b1_scope.sql 增加私有校验和 ACK。新增 D/app-api-b1-entrypoints.sql、D/app-api-b1-restore.sql、D/app-api-b1-postcheck.sql。更新 P/app_api_b1_split_owner.sh、P/app_api_b1_fences.sql、P/app_api_b1_fence_race.sh、P/app_api_b1_retire.sql。

**Interfaces:** 原签名 `environment_operation(uuid,uuid,uuid,text,jsonb)`、`assert_environment_fence(uuid,uuid,uuid,bigint)`。新 helper 为 `app_api_b1_lock(uuid,uuid)`、`app_api_b1_scope_allowed(uuid,uuid,text,uuid)` 和同名末参追加 text 的五参版本。仅服务角色调用 `app_api_b1_withdrawal_ack(jsonb,uuid) → boolean`，私有 helper 不授予服务角色或客户端。

- [ ] 多环境侧逐行审查原两个入口的完整定义。保留签名、owner、权限、安全属性、固定 search_path 与原有检查。另查 management、operations、environment_uninstall、recycle 对整 App 的拦截，逐一验证 scoped placement 与旧 app_environment_gateways 并存时不会误放行。不可通过删除关联或放宽全局判断解决冲突。如需修改第三个入口，退回联合审查重定权限清单。
- [ ] 仅信任 Cloud API 未派发或确认 not_written 的精确失败回执。按[失败收尾契约](../../verification/b1-api-readiness.md)锁内复查，正确失败及同报文重放允许，未知留锁。批准快照含多边时任一必需边被撤销不得继续成功，明确失败仍可结束原操作。不得恢复授权、变更在服指针或误伤兄弟环境。
- [ ] 正常下线 attemptId 为空，按不可变 operation、团队、应用、环境、generation、bindingRevision 和各网关快照聚合全部角色。逐项核对 Caller/Secret、Provider Key/Job 与撤出挑战。空集合、旧回执、单网关不全和部分成功均不能退役。完整 ACK 后仅在原正常结束事务内幂等退役。
- [ ] 新对象归 teamclu_migration_owner。原入口各保留其实测 owner，仅给需要调用的 owner 三个 helper 的精确 EXECUTE。反向核对 lock_environment_snapshots(uuid[],uuid[])、read_environment_snapshot(uuid,uuid,uuid) 的 EXECUTE、environment_gateway_dependencies 的 SELECT、底表权限及真实策略。用实际角色模型逐项撤掉必要权限验证拒绝，禁止复制宽松策略、永久角色成员关系、BYPASSRLS 或扩大 Auth 权限。
- [ ] 15:17 实测 environment_operation 和 assert_environment_fence 均归 teamclu_platform_admin，该角色没有 amux CREATE。teamclu_migration_owner 有 amux CREATE，但无据证明能替换原函数。按这组角色在隔离库先复现替换失败，再演练 DBA 临时授原 owner 最小 schema CREATE、替换、撤回和独立复核。B2 后复查实际权限，未获授权或未通过演练不得执行。恢复脚本同样受此约束。
- [ ] 预先选择唯一执行路径。迁移角色有合法替换权限时将两个完整定义纳入同一事务，由 Job 执行，不再运行手工脚本。否则 Job 只新增兼容对象，DBA 另获批后以实际原 owner 在 Dev DMS 单事务替换，执行前比对定义摘要。两个不同 owner 无法同事务合法执行时停止。DMS 记录脚本摘要、执行身份、前后定义与独立回读，不伪造 Job 账本。空库和升级库都必须能从评审文件重建相同终态。
- [ ] 让升级回归直接使用正式文件，测试目录不再重复创建同名对象。用两套一次性 PG17 空库分别跑原冻结竞态与 `revoke` 竞态，另用带 v1 存量的隔离升级库跑全量 pgTAP。所有脚本只允许本地 socket，设置 `A1_DISPOSABLE_DATABASE=1`，分别执行 `bash services/supabase/tests/app_api_b1_fence_race.sh freeze` 和 `bash services/supabase/tests/app_api_b1_fence_race.sh revoke`，每次独占干净数据库。复核旧 ID、密钥指纹、禁用状态及已撤边不变。回归包含历史 P0 样本的 2 个 App、2 个网关、3 条 caller 凭据及 3 条禁用路由，现场按发布前快照逐项核对，禁止重建历史数据。提交 SQL、回退与权限测试。

### Task 4: 接通真实控制面与在服读回

**Files:** 先改 docs/openapi/teamclu-api.v1.yaml、F/repository-contract.ts，再新增 F/routes/app-api-environment-grants.ts、F/app-api/b1-runtime.ts，注册到 F/routes/index.ts。接入 F/app-environments/{deployment-release,uninstall}.ts、F/app-platform/service/apps.ts、F/app-api/{b1-evidence,b1-withdrawal,direct-kong-runtime}.ts。新增 T/app-api/b1-runtime.test.ts。

**Interfaces:** 拟新增 `POST /v1/apps/{targetAppId}/environments/{targetAppEnvironmentId}/internal-api/grants` 和同路径 `DELETE …/{edgeId}`。POST 接收 ApiEdgeInput 除路径中两项之外的字段及 requestId；actor、team、网关和版本由服务端解析。响应区分已受理、等待部署、发布已确认、撤权传播中和实际拒绝已验证。无独立探测时不得声称已验证。沿用 deploymentSource、servingReader、settleB1Withdrawal 和 createB1AckReader。

- [ ] 先测普通成员、调用端管理员越权、错误目标 ID、客户端注入版本/密钥/网关、旧入口静默选默认环境、相同请求不同载荷及并发首授权。缺少真实证明或新入口未启用时拒绝新写入，原有 v1 继续工作。
- [ ] 将授权接入同一服务事务。每次部署从当前审批和可信操作读取完整身份集合，按两端分别确认部署。绑定原始 SourcePin、Release、attempt、configRevision 与凭据版本，写前重查。实际 FC 使用审计指定物理键，校验原 Version ID、大小、SHA-256、CRC64 及 FC 回读。禁止测试代码向生产路径提供 evidence。
- [ ] 按 current_deployment_id、verified_id、真实受保护入口、凭据、公钥及独立签名探测确认在服。用服务端固定目的地与共享 nonce 去重。Cloud API 直管发布，按冻结的网关清单逐个执行撤出，失败重试不得跳过已有未完成项。保留撤出能力直到清理完成。
- [ ] 在 services/fc 运行 `pnpm typecheck && pnpm test` 和 `node --import tsx --test test/app-api/b1-*.test.ts`。在 services/app-api-key-writer 跑相同类型及全量检查。单独串行跑[真实 Kong 套件](../../verification/b1-api-joint-local.md)，覆盖旧版与双环境。任何新增失败或缺失必测项均暂缓，记录各自证据并提交。

### Task 5: 兼容发布与权限收尾

**Files:** 新增 V/b1-api-dev-release.md。执行依据为 [Dev 指南](../../release/hangzhou-dev.md)、D/app-api-b1-{precheck,entrypoints,postcheck,restore}.sql 和最终 PR 的部署依赖清单。K8s 负责人负责所有 ACK、GitOps 与 Argo 操作。

**Interfaces:** 输入已批准的迁移清单、两个入口的执行路径、原定义与回退摘要、独立基线。输出同一 SHA 的镜像摘要、实际账本、权限和关闭状态。兼容发布不授权流量。

- [ ] 合并前在隔离副本验证旧 Cloud API + 新 DB、新 Cloud API + 未切换入口均可安全运行。测试缺少一个 EXECUTE、错误函数摘要、缺安全策略、重复部署与迁移中断。若需 DBA 后置安装，应用必须能在新入口不可用时保持关闭。
- [ ] DBA、B2、内部 API、K8s 共同确认版本及操作时序。受保护 dev 合并可能自动发布，合并前先取得该次授权并完成全部前置。若须临时权限，DBA 仅对已核实缺项开窗，独立读回后给 GO。本方案不预设需要 app_api_writer CREATE，不新增长期成员关系。
- [ ] 由发布负责人跟踪同提交构建、GitOps preflight、apply 和账本核验。预检身份、前置 MD5 或文件 SHA-256 任一不符立即停止。DDL 成败、取消或超时均立即通知 DBA 收回临时授权并独立读回，不等待应用滚动完毕。DMS 后置替换如另需权限则独立开关窗。
- [ ] DBA 对照最终清单核验实际 owner、定义、双向 EXECUTE、表权限、RLS、无额外转授、匿名与普通账号拒绝。另以真实服务及受限 writer 验证调用。确认无额外手工账本行。K8s 核对 GitOps SHA、Argo Synced/Healthy、全部 Ready 副本实际 imageID、Cloud API 与 heartbeat 同版、所选 amuxd 和 writer 实际运行版本。构建成功不等于已切换。
- [ ] 记录旧调用、授权、禁用状态和既有入口前后对照。关闭状态与基线不符不得进入 Task 6。失败只允许核实连续已提交前缀后按指南重试同一批，禁止改已执行文件或手填账本。

### Task 6: 隔离环境与真实样例准入

**Files:** 新增 V/b1-api-dev-isolation.md。K8s 在实际 GitOps main 复核 teamclu-service/cloud-api/dev、teamclu-service/db-migrations/dev、gateway/apps-internal-kong/dev 的渲染结果与对应 Argo Applications。所需新增资源单独评审和授权。

**Interfaces:** 交付独占网关 ID、控制器和 writer 作用域、密钥及数据隔离证明、实际副本列表和脱敏 QA 清单。每条授权恰有一个共同网关，多网关撤出另用独立关联验证。

- [ ] QA 只使用另获批准的合成团队和 App。先建 A.Test、A.Prod、B.Test、B.Prod 四个独立环境再接入网关，Prod 仅为 Dev 样例名。准备目标管理员、调用方管理员和普通成员。跨团队拒绝使用获准负例或隔离库，不接触真实其他团队。
- [ ] K8s 核验专用私网入口、Kong 数据边界、Admin API 仅指定控制器可达、单写互斥、独立 Secret 与 RBAC、禁止密钥覆盖、容量余量、FC/OSS 独立前缀、DNS、TLS/SNI、回环证明服务和完整副本清单。禁止共用会改写存量快照的发布范围，仅换域名或 ID 不足以隔离。
- [ ] 先证明缺证据令牌、未知副本或错误 writer 范围均无法发布。核验隔离条件后仅在获批隔离实例使用 APP_API_SCOPED_KONG_ENABLED 和对应受信证明来源，保持共享 scoped 配置不变。B2 试点另按其授权流程处理。无法保证隔离则停止，不得以开放公网、共享密钥或平台 invoke 代替。

### Task 7: 杭州 Dev 联合验收

**Files:** 新增 V/b1-api-dev-joint.md 及同名 CSV。复用 [T7 记录格式](../../verification/b1-api-joint-local.csv)，增加 runId、operationId、edgeId、callerAttempt、targetAttempt、replicaId、观测时间与证据引用。保留原 T7 作为对照。

**Interfaces:** 每项同时提供管理 API 结果、服务端证据和真实 App 请求。仅从调用方 App 发起请求。所有标识脱敏，不保存密码、JWT、私钥、完整变量或请求体。

- [ ] **首次接入**。零授权先测 404。目标管理员批准 A.Test → B.Prod 与 A.Prod → B.Test 同一精确 GET 路径，验证普通成员拒绝、身份按需生成、等待各自部署和密钥热加载。实际调用均为 200，提供端验签返回正确环境，同一路由有效未授权 Caller 为 403，错密码 401，错方法、附加路径和未知 Host 为 404。拒绝上游命中为零。
- [ ] **连续性与撤权**。再加 A.Prod → B.Prod，撤销这条边后应稳定 403，保留的两条链路持续 200。撤销 B.Prod 最后一条边后稳定 404。自提交起按 200 ms 采样各实际副本，记录首次拒绝、连续十拒起止、回执追平后仍成功次数及重启数。60 秒为测试预算，不是 SLA。按阶段、两端 ID、网关和副本分组，缺组、间歇恢复、兄弟失败或 Kong 重启均不通过。
- [ ] **撤权与失败竞态**。仅在可控隔离点验证 claim 前撤权、claim 后撤权再收到可信未写入、重复失败、错误回执、成功回执与未知结果。只有精确失败可结束，原在服和兄弟环境不变，撤权不复活。无安全故障注入条件则登记未验，不以本地通过替代。
- [ ] **撤出与重发**。先撤清目标下线环境的边，逐网关逐副本核验无引用、无旧密钥挂载、缓存已清和存续路由拒绝旧凭据。分别扣留一份 ACK、重放旧挑战并恢复，确认引用保留直到全部完成。重发后 ID 与值均变更，旧凭据 401，新授权 200。凭据仅在内存比较。
- [ ] **联合判定**。B2 签认常驻角色封存、恢复审计和在服事实，内部 API 签认发布和撤出，QA 核对请求，DBA 与 K8s 分别确认权限、账本及副本。缺任一真实证据均记未通过。C1.1 固定可恢复版本，C1.2 区分 Alias 接受、传播和实际在服后，另验真实切流、候选失败、手动回滚、同摘要重发和撤权后回滚，才可判定完整 API3。

### Task 8: 停止、恢复与结项

**Files:** 更新 V/b1-api-dev-{release,isolation,joint}.md，附版本、执行人、起止时间、基线差异及未验证项。

**Interfaces:** 输入逐项验收结果与在途清单。输出 B1.API 联验结论、独立 API3 状态和无残留证明。

- [ ] 出现串环境、错误放行、账本或权限漂移时停止新增授权，隔离受影响入口，保留撤出能力。结果未知继续锁定并按原 operation 对账，不恢复旧密钥、不重签旧身份。必要时先停新写入并排清在途，再由 DBA 按实际 owner 和前后摘要恢复两个入口原定义。优先前向修复，不删迁移、凭据引用或审计记录。
- [ ] 正常结束先撤样例授权，待所有网关完成撤出后再退役样例并关闭隔离流量。按授权清单清理临时身份、凭据、资源和试点范围，保留 B2 要求的版本与审计引用。无法确认撤出或资源归属时停止删除并列明责任人。
- [ ] 独立回读共享入口、v1 样本、临时 DDL 权限、网关差集、部署锁、后台任务与副本状态。确认平台 invoke 始终关闭、未改生产和香蕉。对证据做脱敏与链接检查，执行 `git diff --cached --check` 并核对文件清单，提交验收文档。未获推送授权只留本地。
