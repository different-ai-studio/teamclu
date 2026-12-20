# #2582 跨团队复制应用实施计划

> 执行者使用 superpowers:subagent-driven-development 或 superpowers:executing-plans 逐项实施。复选框记录任务进度。

**目标**：让有双端权限的用户，从团队应用详情发起独立复制，并在目标团队配置、编辑和部署副本。

**架构**：Cloud API 持久化复制任务，复用团队授权、应用身份、私有仓库和部署机制。后台先校验源代码和数据库结构快照，再按任务资源标识恢复副本，最后在控制面事务内重新授权并开放目标应用。

**技术栈**：Hono / TypeScript、Gitea、Supabase 控制面、应用 Postgres、React / Zustand。

**设计**：[跨团队复制应用](../specs/2026-12-20-cross-team-app-copy-design.md)。

## 全局约束

- 源应用仅供读取。首版源代码来自 TeamClu 托管仓库的默认分支固定提交。目标仓库只含新初始提交和相同文件树。
- 已初始化的数据应用复制当前 schema 及迁移基线。业务数据、序列当前值、源凭证和源 ACL 留在原端。未初始化源库走目标首次部署。无法确认源库是否初始化时停止任务。
- 真人拥有源应用直接 admin 权限，且具有不同目标团队的现有创建资格。副本初始私有，满足就绪条件后才可见、可编辑、可部署。目标首次部署前确认访问方式和环境配置。
- 独立分支沿用 `codex/2582-cross-team-app-copy`。以小提交交付。开发期用本地 schema 和测试凭证，远程上线与推送遵循仓库授权规则。

## 接口与文件边界

| 模块 | 责任与主要路径 |
| --- | --- |
| 控制面 | `services/supabase/migrations/<执行时生成的时间戳>_app_copy_jobs.sql` 与 `services/supabase/tests/app_copy_jobs.test.sql`。任务、资源归属、租约、就绪门禁及原子发布。 |
| API 与授权 | [OpenAPI](../../openapi/teamclu-api.v1.yaml)、[apps 路由](../../../services/fc/src/lib/routes/apps.ts)、[仓库合同](../../../services/fc/src/lib/repository-contract.ts)、[租户适配](../../../services/fc/src/lib/teamclu-apps/tenant.ts)。新增 `services/fc/src/lib/app-copy/{contract,service,store}.ts`。 |
| 数据面 | 新增 `services/fc/src/lib/app-copy/{git-snapshot,postgres-snapshot,runner}.ts`。分别负责 Git 文件树、应用 DB 结构及基线、任务协调。接入现有 [Gitea 适配](../../../services/fc/src/lib/forge/index.ts)与 [应用路由装配](../../../services/fc/src/lib/routes/index.ts)。 |
| 客户端 | [Cloud API Apps](../../../packages/app/src/lib/backend/cloud-api/apps.ts)、[Apps store](../../../packages/app/src/stores/apps-store.ts)、[应用控制面板](../../../packages/app/src/components/apps/AppControlPanel.tsx)。新增 `packages/app/src/components/apps/AppCopyDialog.tsx` 和组件测试。 |

### 稳定合同

- `GET /v1/apps/{appId}/copy-targets?cursor=…` 返回 `{ items: [{ id, name }], nextCursor }`。只列出通过当前创建规则的其他团队，先验证源权限。
- `POST /v1/apps/{appId}/copies` 使用 `Idempotency-Key` 和 `{ targetTeamId, name, sharedContentConfirmed: true }`，返回 `202 CopyJobView`。同键同请求返回同一任务，同键异请求返回 409。
- `GET /v1/apps/{appId}/copies/{copyId}` 返回 `CopyJobView`。三者均按身份和应用范围授权，当前无权查看的任务不返回快照、资源标识或诊断详情。
- `CopyJobView = { id, status, stage, targetAppId?, errorCode? }`。状态为 `queued | running | cleanup_pending | failed | succeeded`。仅成功返回 `targetAppId`。可恢复错误在同一任务内重试，终态失败后可重新发起。
- `CopyStore` 提供 `enqueue(request)`、`claim(now, leaseUntil)`、`checkpoint(id, leaseToken, step, resources)`、`publish(id, leaseToken)` 和 `fail(id, leaseToken, errorCode)`。任务内部固定操作者、源与目标应用身份、源提交、快照引用、资源清单及租约令牌。浏览器只接收上述公开 DTO。
- `CopySource = { appId, teamId, orgId, defaultBranch, commitSha }`。 `SchemaSnapshot = { objects, migrations: [{ name, checksum }] }`。结构描述使用可验证的对象与依赖表示，快照引用包含完整性校验，数据库迁移基线由部署代码读取。

## 任务 1：任务存储与双端授权

**文件**：控制面 migration / pgTAP，`app-copy/{contract,store,service}.ts`，`teamclu-apps/tenant.ts`，`app-platform/service/apps.ts`。测试 `services/fc/test/app-copy/service.test.ts`。

- [ ] 先写 pgTAP 测试。两个并发客户端提交同操作者同键时只有一行。未经授权的普通客户端直接访问内部任务表或 worker RPC 被拒。过期租约不能 checkpoint 或 publish。撤销源端 admin 或目标创建资格后，发布事务失败。持有目标应用 ID 也不能通过 API 查询、克隆或部署半成品。
- [ ] 先写服务测试 `rejectsInheritedOrNonAdmin`、`rejectsMissingTargetMembershipOrOrg`、`rejectsSameTeam`、`returnsExistingJobOrConflicts`、`scopesStatusToRequesterWithCurrentAccess`。运行测试，确认缺失的复制能力使新用例失败。
- [ ] 实现 `authorizeCopy(actorUserId, sourceAppId, targetTeamId)` 与 `CopyStore`。同步请求使用调用者权限。后台按任务保存的用户 ID 重新查询当下权限，复用同一授权判定，不持久化登录令牌。按同一事务实施最终授权检查、私有副本的公开就绪标记和任务成功状态。
- [ ] 以任务资源关联实现半成品门禁。目标尚未就绪时阻止应用列表、详情、仓库授权、配置和部署入口。分配应用与工作区采用事务或预留固定 ID，确保提交结果不明时按 ID 对账。现有普通应用不受新增门禁影响。
- [ ] 运行 `pnpm --filter teamclu-fc exec node --import tsx --test test/app-copy/service.test.ts test/app-deploy.test.ts`、现有应用授权回归，以及 [CI 的 pgTAP 流程](../../../.github/workflows/ci.yml#L280)。确认新用例全绿且测试使用临时数据库。提交控制面。

## 任务 2：Cloud API 合同

**文件**：OpenAPI、`repository-contract.ts`、`routes/apps.ts`、`app-copy/service.ts`。测试 `services/fc/test/app-copy/routes.test.ts`。

- [ ] 先写路由用例。覆盖目标团队分页、空或非法幂等键、缺少确认、权限失败、状态隔离、异参重放 409、初始 202 和响应字段白名单。无权访问或不存在的源应用采用现有 404 语义。
- [ ] 先更新 OpenAPI，运行 `pnpm --filter teamclu-fc openapi:lint`，再实现 `listAppCopyTargets`、`startAppCopy`、`getAppCopy` 三个仓库方法及路由。后台依赖或就绪门禁尚未装配时对发起接口保持关闭，等任务 5 一起接通。
- [ ] 运行路由与仓库合同测试及 `pnpm --filter teamclu-fc typecheck`。提交接口。

## 任务 3：固定提交的 Git 快照

**文件**：`git-snapshot.ts`、`forge/index.ts`、`forge/gitea/client.ts`。测试 `services/fc/test/app-copy/git-snapshot.test.ts`。如采用本地 Git 传输，按实际运行镜像补齐 `services/fc/Dockerfile` 并做容器验证。

- [ ] 先写 Git fixture。固定源 SHA 后推进默认分支，目标初始提交仍有相同树且无父提交。覆盖权限位、符号链接、合成 fixture、不可交付 LFS 或子模块、检测到的凭证或真实业务数据，以及 push 成功但调用超时后能按目标树对账。
- [ ] 实现 `pinSource(appId): Promise<CopySource>` 与 `transferGitSnapshot(source, targetAppId): Promise<{ treeId, targetCommitSha }>`。预先验证 FC 镜像中的 Git 传输路径可用。使用受控仓库标识和固定 SHA 读取 Git 对象，避免 checkout 执行钩子或递归拉取依赖。写入前检查已知敏感内容，发现问题返回脱敏错误。只为目标仓库获取写权限，目标 refs 有非预期内容时停止，禁止覆写。
- [ ] 在本地 Git 集成 fixture 和真实运行形态的测试容器中验证源只读、目标只写、最终树一致、临时凭证及目录已清理。提交 Git 传输。

## 任务 4：复制 schema 并建立迁移基线

**文件**：`postgres-snapshot.ts`、[应用 Postgres 分配](../../../services/fc/src/lib/provisioning/app-postgres.ts)、[迁移执行器](../../../services/fc/src/lib/provisioning/app-migrations.ts)。测试 `services/fc/test/app-copy/postgres-snapshot.test.ts`。

- [ ] 先写真实 Postgres 用例，沿用迁移测试的 `APP_MIGRATIONS_PG_URL` 临时库模式。源库包含已应用 migration、手工 DDL、真实行、已推进的序列、枚举、索引和应用内视图。检查目标业务表为空、序列使用定义的起始值、结构吻合、源库不变。首次部署跳过带 DML 的已应用脚本，新增迁移只作用于目标。另覆盖台账校验不符、外部引用、基线写入出错以及共享组织数据库中的越权读取。针对含 RLS 或约束的对象，验证结构恢复保留对应语义，无法保留时拒绝复制。
- [ ] 实现 `captureSchemaSnapshot(source): Promise<SchemaSnapshot | null>`。只读一致事务一次捕获当前结构与 `_teamclu_migrations` 的文件名和校验值。只有确认从未初始化时才返回 null。对固定提交校验所有基线文件；源部署并发使前后不一致时重试捕获，已固定快照后重试继续使用同一份。
- [ ] 实现 `restoreSchemaSnapshot(snapshot, targetAppId): Promise<void>`。复用普通部署的目标 schema 命名及角色分配。以受限目标角色从已校验的对象和依赖生成 DDL，支持设计中的应用内对象。对不能安全映射的对象及敏感内容报告脱敏错误。目标结构和基线在同一数据库事务写入，重试按目标资源归属和结构校验协调。台账沿用现有格式和排序规则。
- [ ] 用 `APP_MIGRATIONS_PG_URL` 跑新 schema 用例及现有 `app-migrations.test.ts`、`app-postgres.test.ts`。要求真实 Postgres 用例实际运行。提交数据库复制。

## 任务 5：后台协调与端到端故障恢复

**文件**：`runner.ts`、`store.ts`、`routes/index.ts`、`routes/apps.ts`。测试 `services/fc/test/app-copy/runner.test.ts`。

- [ ] 先写故障用例。在仓库创建、目标 push、结构或基线写入、release 就绪及删除操作后模拟超时或 worker 退出。确认重试复用固定 ID、固定 SHA 和快照。旧 worker 恢复时无法发布。登记归属不明的对象时进入待清理，且不触碰其他任务或源端资源。
- [ ] 实现 `runAppCopyTick(deps, deadline): Promise<void>`，接入现有应用 heartbeat 的时间预算。推进次序为授权、固定 Git 提交、捕获并验证数据结构、分配目标、写入与校验、重新授权并发布。跨 tick 的快照放在受保护、限时的任务制品存储中，先完成敏感内容检查，再持久化校验过的制品。短事务提交任务检查点，外部操作在事务外执行。仅在剩余租约覆盖操作限时时启动写操作。对于超时后结果未知的写操作，后续 worker 先按任务资源标识对账再继续。
- [ ] 补偿按资源归属执行并记录结果。先阻断可见与部署，再清理本任务分配的目标仓库、schema、角色、权限、应用、工作区和临时制品。为仓库和数据库操作设置有界超时。预留固定目标标识和收尾状态应能在进程被终止后恢复。
- [ ] 用 `pnpm --filter teamclu-fc exec node --import tsx --test test/app-copy/*.test.ts` 验证全部 FC 复制用例，再跑 FC 全套测试和类型检查。验证应用 heartbeat 的既有任务仍有执行预算。提交 worker 装配。

## 任务 6：桌面与 Web 入口

**文件**：`packages/app/src/lib/backend/types.ts`、`lib/backend/cloud-api/apps.ts`、`stores/apps-store.ts`、`components/apps/{AppControlPanel,AppCopyDialog}.tsx`、中英文 locale。测试 `packages/app/src/components/apps/__tests__/AppCopyDialog.test.tsx`。

- [ ] 先写界面测试。候选来自服务端分页，可改名，确认前无法提交，双击和重新请求使用同一幂等键。覆盖目标团队无候选、撤权、名称冲突、清理中、失败和完成。只有成功才出现打开目标应用操作。
- [ ] 实现「复制到团队」入口和独立对话框，复用当前 Cloud API provider、应用 store 与 tab 导航。展示代码与结构披露范围、源应用仍可用的结果及目标首次部署前的配置项。首次发布对副本要求显式确认访问方式和环境配置，由服务端部署预检执行就绪约束。加载与轮询限于对话框或现有任务展示生命周期。
- [ ] 运行 `pnpm --filter @teamclu/app test:unit AppCopyDialog AppControlPanel apps-store` 和 `pnpm --filter @teamclu/app typecheck`。提交 UI。

## 任务 7：发布前联调与验收

- [x] 使用两个同组织团队及两个不同组织团队执行设计的端到端验收表。验证目标可编辑、推送、首次配置并部署，业务表为空，源应用继续运行。
- [ ] 在测试环境的 Gitea 和临时 Postgres 上复验 Git SHA 固定、迁移不重放、授权撤销、同键重试及超时后清理。记录执行环境、输入、结果和故障注入阶段。记录所有跳过或未验证的用例，手工验收覆盖 Web 与 Desktop。
- [x] 汇总 FC 测试、OpenAPI lint、pgTAP、真实 Postgres、前端测试与类型检查结果。核对分支包含设计、实现与验收记录，按仓库规则等待明确的 PR 指令。

## 重点回归

| 容易遗漏的条件 | 阻断回归的用例 |
| --- | --- |
| 同组织共享数据库且目标和源的表名相同 | 任务 4 测试目标应用角色无法读取源 schema，任务 7 复验。 |
| 已知密钥在已跟踪文件里，而不是平台密钥表 | 任务 3 验证写入前阻断及错误脱敏。 |
| 默认分支推进或后台 worker 租约过期 | 任务 3 固定提交，任务 5 验证过期 worker 无法发布。 |
| 结构恢复成功但迁移基线写入失败 | 任务 4 数据库事务回滚，任务 5 验证副本始终不可部署。 |
| 返回 202 后目标团队成员资格被撤回 | 任务 1 在发布事务内拒绝，任务 5 验证补偿只作用于目标任务资源。 |

## 验收记录与发布顺序

本地联调从生产 FC 入口发起复制，使用隔离的 Gitea 1.24.7、PostgREST 14.10 和 PostgreSQL 17。验证同组织及跨组织复制、同键重放、无父提交的目标代码树、私有副本的可见性，以及目标 schema 保留手工 DDL、业务表为空、历史 DML 跳过与后续迁移仅在目标执行。源仓库 HEAD 与源业务库在复制前后分别核对。同名新请求会提示改名，原幂等键仍返回已成功的任务。

目标直接管理员在首次部署配置中只看到复制时的待执行迁移文件名。目标只读成员拿不到清单。对照真实空 App PostgreSQL，验证已部署数据应用和已复制过 schema 的应用均会拒绝在没有结构和基线的情况下发布副本。

用两个 PostgreSQL 会话验证源应用管理员撤权、目标团队成员撤权都能阻止并发发布。首次部署确认与目标撤权并发时，确认标记保持待处理。两个仍获授权的确认请求可以同时完成。用真实 Gitea 和 PostgreSQL 注入发布前失败并撤销目标权限，验证快照内容立即销毁，仅清理该任务创建的目标仓库、schema 与角色。

部署按控制面迁移、FC、功能启用的顺序推进。先应用迁移并刷新 PostgREST schema cache，再升级所有 FC 实例，最后配置 `GITEA_APP_COPY_READ_TOKEN`。该令牌所属账户需要对覆盖的源仓库具有实际只读权限，例如通过独立的 Gitea 组织读团队配置。目标写操作使用现有 Gitea 服务凭证。复制启用依赖 FC 运行镜像内的 Git 和既有应用 heartbeat。旧 FC 实例缺少复制后的首次部署和 schema 位置保护，因此滚动更新期间保持复制入口关闭。

| 本地检查 | 结果 |
| --- | --- |
| FC 全套测试 | 2,738 项通过，33 项环境或 opt-in 跳过，0 失败。 |
| 应用全套单元测试 | 5,208 项通过，10 项跳过，0 失败。 |
| 控制面迁移 | 全新 PostgreSQL 17 测试库重放通过。复制 pgTAP 79 项及现有 app RLS 回归通过。 |
| 契约和构建 | FC 与应用类型检查、定向 ESLint、OpenAPI 校验、Web 与桌面渲染层生产构建通过。OpenAPI 仍有基线的 15 项警告。 |

本次联调仅使用临时本机服务。Docker 镜像构建、PostgreSQL 15 实机、Web 和桌面界面手工操作，以及真实云端部署与删除没有执行。
