# B1.API 联合准入与 API3 交接

**隔离演练通过。B1.API 真实联合验收和完整 API3 都缺少必要证据，暂不放行。** 本次只审查本地证据。共享入口保持关闭，不启动杭州 Dev 联验、生产变更或平台 invoke。

[联合设计](../superpowers/specs/2026-12-29-b1-api-joint.md) · [Task 8 计划](../superpowers/plans/2026-12-29-b1-api-joint.md) · [T7 记录](b1-api-joint-local.md) · [请求样本](b1-api-joint-local.csv)

后续进度见 [Task 2–3 正式迁移本地验证](b1-api-migration-local.md)。下文保留 Task 8 当时的判断。

## 证据范围

内部 API T1–T6 基线 `a0a28de17`，B2 代码 `2da2125a5`，T7 运行版本 `e8d28657d`，记录提交 `6678cf889`。PG17 的 322 项迁移截至 20261231050000。其后的 060000 候选、原函数替换和 ACK RPC 当时仅在测试目录，可用 `git show 9c6d7c609:services/supabase/tests/fixtures/app_api_b1_install.psql` 核对原始安装方式。评审时 [B2 PR #2785](https://github.com/different-ai-studio/teamclu/pull/2785) 尚未合并，常驻 RAM 策略调整由 [infra PR #94](https://github.com/different-ai-studio/teamclu-infra/pull/94) 跟进。多环境侧已确认 [Dev 流水线](https://github.com/different-ai-studio/teamclu-infra/actions/runs/52448188337) 成功，v9 策略内容、角色绑定和信任关系已回读。真实 Cloud API 封存与恢复仍待 E3 验收。[c5c0d6991 验收说明](https://github.com/different-ai-studio/teamclu/blob/c5c0d6991fc34bd921f7d8d109f5746d35643cbd/docs/verification/application-environments-b2.md) 仅更新文档，可在本地用 `git show c5c0d6991:docs/verification/application-environments-b2.md` 复核。Dev 独立 PoC 验过 FC 校验、覆盖后旧函数可用及指定版本恢复。常驻角色经 Cloud API 发布并与内部 API 联动仍缺实测。

| 环节 | 已核实 | 放行前仍需证明 |
| --- | --- | --- |
| 授权与撤权 | [prepareB1Grant / revokeB1Grant](../../services/fc/src/lib/app-api/b1-grants.ts#L27) 在 [service_role 事务](../../services/fc/test/app-api/b1-kong-pg.ts#L68) 执行。[授权测试](../../services/supabase/tests/app_api_b1_grants.sql)覆盖目标环境管理员与权限变化 | 实际管理入口从会话取 actor，复核同团队、显式两端归属、唯一共同网关、精确方法路径。调用方自行确认部署。新环境零授权，改名、复制及切默认均不继承，C2 前受保护授权和撤权拒绝 |
| 操作锁与封存 | [联合 SQL](../../services/supabase/tests/fixtures/app_api_b1_joint.psql#L67) 实调 begin_environment_release、environment_operation、seal_release、claim 与 finish。manifest 和 FC 成功结果由夹具构造。[部署及写入器](../../services/fc/test/app-api/b1-kong-fixture.ts#L205) 使用[夹具 supabase_admin](../../services/fc/test/app-api/b1-kong-db.sh) | B2 T11 已有 [deploymentRelease](../../services/fc/src/lib/app-environments/deployment-release.ts#L70) → [ops.sealRelease](../../services/fc/src/lib/app-environments/operations.ts#L65) → seal_release。须用实际服务角色重跑，关联同一 team、App、环境、operation、generation、bindingRevision、attempt 和 SourcePin。锁内重查权限、冻结与版本 |
| 制品与在服 | [deploymentSource / servingReader](../../services/fc/src/lib/app-api/b1-evidence.ts) 核对封存和部署，[联合读回](../../services/fc/test/app-api/b1-kong-evidence.ts#L90) 使用合成字节与单实例证明。[T1–T4](b1-api-tasks-1-4-local.md)覆盖错误归属及旧回执 | 独立回读原 locator、versionId、digest、size、CRC64。恢复仅接受同前缀本次 attempt 的审计新键，HEAD 与 FC checksum 匹配原 CRC64，finalize 仍绑定原 locator 与摘要。查 [environment_release_status](../../services/fc/src/lib/app-platform/service/apps.ts#L900)，从 current_deployment_id 核对环境、verified_id、generation、git_sha、artifact_digest、config_ref 和 release_id 所属 App、manifest，再比对 FC GetFunction、受保护触发器、部署标记和凭据。latest_attempt_id 或空 release_id 不足以放行 |
| 发布与撤权 | [直管控制器](../../services/fc/test/app-api/b1-kong-fixture.ts#L142) 经真实单实例 Kong，旧 app_api_finish_scoped_projection 回放被拒。选择性撤权稳定 403，最后一条撤权稳定 404，退役密码在存续路由为 401 | 真实副本逐一观察授权成功、App 验签、持续拒绝和零拒绝上游命中。保留兄弟链路全过程采样 |
| 撤出与退役 | [settleB1Withdrawal](../../services/fc/src/lib/app-api/b1-withdrawal.ts#L18) 每次只确认一个网关。[T5–T6](b1-api-tasks-5-6-local.md)覆盖部分 ACK、重试、旧证据和退役。T7 只有一个网关，Secret 存储及部分挂载、缓存状态由替身提供 | 按操作冻结的网关清单逐一核对[挑战、移除请求与独立确认](../../services/fc/src/lib/app-api/scoped-withdrawal.ts#L175)。正常下线 attemptId 为空，绑定操作、团队、应用环境、网关、代次、绑定版本、Caller/Secret 和 Provider Key/Job，核对 writer 资源版本、观察时间、网关代与快照。每个网关记录非空且所有角色确认，才允许 environment_uninstall 成功事务幂等退役。重发新 ID 和新值，不复活旧授权 |

本轮定向复跑 B1 evidence、grants、serving、withdrawal 与 B2 deploy、artifact、releases 共 110/110 通过。T7 代理结果沿用原运行记录，逐条比对 CSV 与原始回执一致。实际业务入口尚未接入 B1 适配器，候选 SQL 不能直接作为发布迁移。

## 部署领取后撤权的失败收尾（候选修复已在本地验证）

原候选在 claim 后撤权会同时阻断成功和失败回执，已确认失败的部署也会停在 `deploying`，没有到期租约，drain 无法完成。本次仅修改测试目录中的候选 SQL，未修改已入账迁移。B2 代码基线为 `2da2125a5`，双方确认沿用原服务端接口。

- **判断结果。** [Cloud API](../../services/fc/src/lib/app-platform/service/apps.ts#L2507) 在尚未调用提供方或确认 `not_written` 时才发送失败回执。已派发且结果不明、中止或写入后回执丢失继续保锁。数据库不能从失败报文本身证明未写入，仍依赖受信服务角色。不得允许客户端直传终态。
- **锁内核对。** [原服务调用](../../services/fc/src/lib/app-environments/fence.ts#L36) 发送原操作的 appId、environmentId、operationId、generation、attemptId、token，加上相同的 attempt、revision、requestHash 和 failed 状态。[操作函数](../../services/supabase/manual/hangzhou-dev/app-api-b1-entrypoints.sql#L180) 仅接受上述精确字段组合。[私有校验](../../services/supabase/migrations/20261231060000_app_api_b1_scope.sql) 复核原审批、撤销的授权、管理员与冻结状态、环境归属、绑定版本、已封存的部署尝试和配置。正常断言、成功发布和未领取操作仍受原检查约束。
- **结束与重试。** 在同一事务内将原操作与部署记为失败，不提升在服版本，不恢复授权或凭据。相同请求在原代次与审批仍匹配时只读返回，改变内容、操作或代次不得借旧回执结束新部署。遇到其他权限或范围变化继续拒绝，另行对账。
- **本地证据。** [报文测试](../../services/fc/test/app-api/b1-failed-finish.test.ts) 验证实际序列化结果。[数据库测试](../../services/supabase/tests/app_api_b1_fences.sql#L171) 覆盖撤权前后、错误字段、重复提交、非空配置、兄弟环境及排空。[并发测试](../../services/supabase/tests/app_api_b1_fence_race.sh) 的 `revoke` 模式让两份相同回执排在撤权事务之后。修复前两份都报 55000，修复后两份都返回，原操作只结束一次。原 `freeze` 模式继续拒绝对端冻结后的上传。两种模式各用独立空库安装候选，运行后丢弃。PG 17.6 的 322 项迁移、分离 owner 6 组、全量 pgTAP 199 组通过，FC 类型检查及全量 3,939 项通过、59 项跳过。

修复后在 `c8ab595a9` 另跑隔离真实 Kong 回归，共 318 次请求，192 次兄弟链路采样均成功，拒绝上游命中与重启均为零。该回归沿用 T7 的模拟 FC 与 OSS。失败收尾竞态由独立 PostgreSQL 测试验证。下表和 CSV 保留原 T7 数据。

## 反例与数据面判定

逐项假定其他条件齐备。这些是证据审查规则，尚未实现为线上检查。任何缺口都使 `B1.API 通过 = false`，表中为准入判据。CSV 只记录代理请求，不能提供封存或撤出事务凭证。

| 抽走的证据 | 判定 | 原因 |
| --- | --- | --- |
| 真实 sealRelease 及实际消费凭据 | false | 合成 manifest 仍可令数据库封存成功，无法证明 FC 消费了指定版本 |
| 任一应撤网关的 ACK | false | 其他网关成功、任务队列空或仅写入器成功都无法证明全量撤出，保留引用 |
| 任一变更阶段的兄弟链路采样 | false | 移除 selective-sibling 中 A.Test → B.Prod 的 35 条后，另一条仍有 36 条成功，按必需链路复核失败 |

复核 [T7 CSV](b1-api-joint-local.csv)（SHA-256 `a213b2f85760e584dc69f57632aed1fcbdc075ca0c3cf088c3e51e6ab02c253d`），共 314 次请求，1 个网关、1 个实例指纹，190 次兄弟链路均为 200，所有拒绝的上游命中合计 0。按阶段和两端 ID 分组，[排除 selective 阶段对原链路的单次复查](../../services/fc/test/app-api/b1-kong-fixture.ts#L319)。选择性与最后一条撤权提交后分别仍有 25、15 次成功，其中确认代已追平期望代后仍有 18、11 次。按 200 ms 采样，连续十拒的起点分别为 5,002 和 2,999 ms。60 秒是本地测试预算。网关确认代不能单独证明缓存收敛，离散采样无法排除间隔内故障。

## 交接顺序与失败恢复

1. **B2 与内部 API** 在同一固定候选版本上用 T11 真实封存、恢复审计与独立在服来源重跑 T4–T7。记录双方 SHA、迁移差集、运行角色、脱敏操作和部署关联、各网关 ACK、各副本采样与清理结果。共同复核限定迁移、v1 和整应用删除防护。双方确认后才建议另行授权受控杭州 Dev 联验。
2. **DBA** 按[分离 owner 测试](../../services/supabase/tests/app_api_b1_split_owner.sh)核实真实 owner、双向 EXECUTE、表权限与 RLS。旧 owner 执行 app_api_b1_lock(uuid,uuid) 与 app_api_b1_scope_allowed 的四参数及失败专用五参数重载（uuid,uuid,text,uuid,text），新 owner 读取快照与依赖视图。核对 service_role 的 app_api_b1_withdrawal_ack(jsonb,uuid)、写入器专用 RPC、撤权及匿名和普通客户端拒绝。模拟角色 b1_original_owner、b1_scoped_owner 无法替代实际权限回读。
3. **K8s 与 QA** 另获授权后分别核对候选镜像、写入器互斥、准入、私网 Host、回环服务与真实副本，以及获批隔离样例的双链路、撤权和故障恢复。无法排除对其他应用的影响时维持共享入口关闭。
4. **失败处理** 冻结新增授权，继续撤出，读回 v1、兄弟链路与原在服基线。超时、部分 ACK、失租或结果未知保留引用并阻断复用。构建前过期预留按 drain 回收后重批。[deploying 的 lease_until 为空](../../services/supabase/migrations/20261229120000_app_environment_b1_operations.sql#L372)，结果未知时留锁，按原 operation 对账。禁止删记录、恢复旧密钥或重签旧身份回滚。

## 完整 API3 单独判定

2026-12-29 多环境 Task 确认 C1.1、C1.2 均未启动。多环境侧负责真实发布证据、恢复审计与切换回滚，内部 API 侧负责逐网关撤出 ACK 和兄弟链路连续性。两侧以同一组环境 ID、操作、部署和时间线对账。B2 T11 的本地接线和 E3 独立 PoC 不足以替代联合验收。

按多环境总计划（`37b8c4328:docs/superpowers/plans/2026-12-27-application-environments-implementation.md` 第 146、148 行）与[联合验收矩阵](app-api-stage-4b3.md)，须同时具备 B1.API 真实联合通过和 C1.2 实际在服切换能力。C1.1 先固定可恢复版本。C1.2 在目标独立注入凭据，保留切换前引用，禁止候选承接生产任务与写副作用，分别留存 Alias 接受、传播中、实际在服证据。按实际部署、attempt 和凭据修订重新验权。随后验证手动回滚恢复指定版本、候选失败旧版仍服务、已撤授权回滚后仍拒绝、目标未知不放行、同摘要重发须新 attempt 与新回执、兄弟环境全程连续。上述真实切换与回滚尚未在本轮验证。即使通过，也不授权生产开放。
