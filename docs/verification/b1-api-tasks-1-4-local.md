# B1.API Task 1–4 本地验证

[联合计划](../superpowers/plans/2026-12-29-b1-api-joint.md) · [接口边界](../superpowers/specs/2026-12-29-b1-api-joint.md)

基线 `97e962148`。只运行合成团队、隔离 PostgreSQL 17 和本机测试替身。无新增迁移、公共路由、共享配置变更或实际 FC、OSS、Kong 流量。未启用平台 invoke。

## 本地验证范围

| 任务 | 检查点 | 结果与边界 |
| --- | --- | --- |
| 1 在服证明 | 当前部署、已验证部署、Release 归属、SourcePin、配置及摘要 | 后续失败 attempt 可以推进环境代次。联合库实测当前代次 2，仍服务代次 1。旧记录缺 Release 时拒绝新授权路径，保留原路径。 |
| 2 网关与私网来源 | 四个环境、唯一共同网关、端点和 Host 逐一对应、复制后零授权 | 受限角色不能直接写入库存。交换 Host 或使复制阶段返回空值的变异测试均触发失败。 |
| 3 授权与撤权 | 同团队、显式环境、目标管理员、方法和精确路径、重试 | 事务由调用方管理，异常必须回滚。相同提供方版本共用预留，外部已有不同预留时返回 PT409，待登记完成后沿用原密钥。意图写入不能证明网关已生效。 |
| 4 部署与回读 | 操作与 attempt 分离，写前重新读取，独立核对封存记录、ZIP 或镜像回执及当前快照 | 每次 finalize 使用独立 source。ZIP 必须用实际桶、键和 CRC64 调用 checkedArchiveChecksum。缺少接线或回执错配时拒绝写入。 |

另用一次性 TypeScript 驱动在受限数据库角色下连接联合副本，覆盖冷启动及三条关系共享两组身份。A.Test → B.Prod、A.Prod → B.Test、A.Prod → B.Prod 分别重复授权、重复撤权。事务回滚前核对到 3 条已撤权记录、2 个调用身份、2 个提供方待办、3 条撤权审计。驱动未纳入仓库，未签发真实密钥。

## 回归与复现

在独立空库按仓库测试引导建立角色、加载迁移，在第二份空库叠加 B2 的迁移和测试。运行 `bash services/supabase/tests/run.sh`。基线 189 个文件通过，叠加 B2 后 195 个文件通过，均无隔离跳过。联合回归曾因 app_environment_activate.test.sql 未立即取得 app_secrets 表锁而中断，未改测试原样重跑通过。锁竞争的来源未确定。

在 services/fc 运行 `pnpm typecheck && pnpm test`。类型检查通过，3,870 项通过，0 失败，58 跳过（含可选真实网关和缺少本地 Supabase 服务的同步测试）。单跑 b1-serving、b1-grants、b1-evidence、scoped-finalize、scoped-evidence 和 forge-boundary 共 89 项全部通过。

## 联合审查修复

`70d4e819e` 以 42 项库存断言验证四个环境的旧网关列表均为空，两条链路仍有有效的网关与身份。旧列表的来源仅包括已就绪的旧登记，见 [环境快照](../../services/supabase/migrations/20261229100000_app_environment_b1_snapshot.sql#L195)。`84a072a64` 采用同一事务内的 [scoped 绑定](../../services/supabase/migrations/20261230130000_app_api_scoped_bindings.sql#L84)，逐角色比对部署回执。撤销、网关不符、密钥或身份变更均拒绝。SQL 与 TypeScript 读回分别验证，尚未接入线上加载器。

## B2 依赖

B2 数据库对照版本 da4ee38c1，至 438d863ec 未见 services/supabase 增量。与 438d863ec 模拟 Git 合并无冲突，未实际合并或运行合并版服务。Forge 的仓库 ID 校验沿用 B2 同一实现。

B2 Task 11 需将预检、部署、封存和最终回执串联。受信加载器应在同一事务读取环境、在服记录与身份，校验 Release 清单，按同一归档版本核实 SHA 和 CRC64，写前重新验证 operation、generation、bindingRevision 和 attempt。当前仅用注入的封存证据验证契约。待 Task 5–8 覆盖生命周期、撤出、真实隔离网关与联合验收，仍保留已有上线限制。
