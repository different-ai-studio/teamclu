# B1.API Task 5–6 本地验证

[联合计划](../superpowers/plans/2026-12-29-b1-api-joint.md) · [Task 1–4](b1-api-tasks-1-4-local.md)

范围为本地 `f4f219e5e..c58397552`。授权只用于合成团队、无网络 PostgreSQL 17.6 和本地服务测试。没有修改正式迁移链、公共 API、共享配置或云资源。未开启平台 invoke。

## 最终回归

Cloud API 类型检查通过。3,875 项测试通过，0 失败，58 跳过，含可选真实网关和依赖本机 Supabase 服务的用例。分离 owner 模型 199 个 pgTAP 文件全部通过，0 隔离。生命周期 50 项、撤出 44 项断言通过。另行运行冻结和撤出竞争脚本，验证锁定、回滚后重领、竞争确认与旧回执拒绝。

## 生命周期与撤出

- 旧网关引用会在 environment_operation 触发 55000 lifecycle_conflict。仅有 scoped placement 时，原有视图不包含该关联，单靠旧检查可能允许未确认的部署。测试候选在锁定双方后重新核对目标管理员、当前部署、环境版本、唯一共同网关、有效身份和操作。只有受限名册明确列出的环境可以在这条测试路径部署。名册无初始数据。
- 每次批准记录即时双端快照，绑定单个 operation。沿用初次授权快照会导致首端部署后第二端永远无法部署。已验证新快照重批后同一授权可先后完成两端的封存、认领和成功回执。旧批准无法复用。仅有 placement 时，新增环境和完成在途注册同样被阻止。
- 构建前的过期预留用现有 drain 回收、释放屏障、重新批准。已认领的 deploying 无到期时间，结果未知时保留锁。冻结并发测试让另一端先冻结，等待中的上传被拒绝。
- 普通下线沿用纯 scoped 关联的既有撤出流程。混合旧网关引用仍拒绝下线。单条撤权不退役共享身份。正常下线的 attemptId 为空，按七个字段传递操作证据。每个网关要求非空且所有角色均有 ACK。单个网关确认、队列为空、写入器回执单独到达都无法完成整次退役。最终成功事务退役目标身份，重新发证不复活旧授权。兄弟环境校验覆盖数据库身份和授权状态。
- 在一次性 TypeScript 与 PostgreSQL 连接中验证七次 ACK 判定，含错误版本、部分确认、写入器完成、独立观察及终态后重放。对账处理数模拟为零，SQL 使用真实撤出记录，事务回滚。未走 PostgREST、外部写入器或真实代理。

## 复现与权限

先合并两方数据库文件集。保留本分支 4B.3 五份迁移，加入 B2 的 20261231 系列至 050000。联合库 322 份迁移，040000 文件与 B2 提交 891d083a2 相同。仅使用独立空库、PG17 本地 Unix socket、PGDATABASE=postgres 和 CI 引导角色。每个并发脚本使用独立的一次性副本，运行后丢弃。不要在共享数据库执行。

```bash
cd services/supabase/tests
export A1_DISPOSABLE_DATABASE=1
bash app_api_b1_split_owner.sh
bash run.sh
bash app_api_b1_fence_race.sh
# 在另一份全新副本执行
bash app_api_scoped_withdrawal_race.sh
```

[分离 owner 脚本](../../services/supabase/tests/app_api_b1_split_owner.sh) 模拟旧环境函数 owner 和新 scoped owner，其他旧函数保留 CI owner。分别移除快照读取和新 helper 执行权限，确认两个方向均拒绝安装。另在测试事务中强制撤出表 RLS，确认 ACK 预检失败。未证明线上角色具有这些权限。候选 SQL 仅位于测试目录，ACK RPC 仅在测试事务存在，默认测试库未安装时不运行生命周期候选断言。

## B2 集成限制

B2 的 8065f2b69、891d083a2、fb48d861f 分别覆盖 CLI 回执、部署链路、写前归档拒绝。与 fb48d861f 模拟合并时，app-deploy.ts 的异常处理有文本冲突。临时副本保留 ScopedWriteRejected 和受确认的更新或归档拒绝分支后，仍有七项 ZIP 测试失败。B2 读取封存桶，旧 scoped 断言仍要求暂存键。

临时副本将暂存键保留为预留证据，FC 输入改用封存桶、App 和 attempt 对应的封存路径，B1 读回按完整封存 locator 和 CRC64 核对。类型检查通过，B2 部署及 B1、scoped 定向测试 168 通过，1 项真实 Kong 跳过。临时适配未提交。多环境 Task 负责共享部署入口和既有 4B.3，内部 API 侧须在其合入后同步 B1 夹具及 b1-evidence.ts 的实际封存对象校验，并对真实合并版本重跑。此结果不能作为接通真实 FC 或 Kong 的依据。
