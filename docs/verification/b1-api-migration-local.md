# B1.API Task 2–3 本地迁移验证

2026-12-29，分支 `local/b1-api-t7`。范围见[联合计划](../superpowers/plans/2026-12-29-b1-api-hangzhou-dev.md)。未发布、未连杭州 Dev 数据库、未启用平台 invoke。下列账本数字只描述本地隔离库。

## 基线和交付边界

- 以 9c6d7c609 为本地开发基线。在隔离目录补入 [B2 #2785](https://github.com/different-ai-studio/teamclu/pull/2785) 的 e5c6e819a 相对本地多出的 20261230170000、20261230180000 及其测试 077、078。B2 的 8 份迁移已在本地，无需重加。未改历史 SQL。
- 先应用 [060000 部署范围](../../services/supabase/migrations/20261231060000_app_api_b1_scope.sql)，再应用 [060100 撤出证明](../../services/supabase/migrations/20261231060100_app_api_b1_ack.sql)。独立文件便于审查 DDL 权限与调用关系。两号均为候选，实际合并后用完整文件名、内容摘要、实际账本重新核对，不能直接推送本地集成分支。
- 这两份迁移不会替换旧 owner 的函数。按[分离角色脚本](../../services/supabase/tests/app_api_b1_split_owner.sh)演练受控切换。原 owner 在独立授权窗口运行[入口脚本](../../services/supabase/manual/hangzhou-dev/app-api-b1-entrypoints.sql)，关窗后由独立连接执行[复核](../../services/supabase/manual/hangzhou-dev/app-api-b1-postcheck.sql)。另验[恢复原定义](../../services/supabase/manual/hangzhou-dev/app-api-b1-restore.sql)与重装。复原只涉及两个入口，兼容迁移和退役保护保留。真实 DMS 操作需要另行授权。
- 本地合成团队限定 RLS。原 owner 无权直接读取新范围表或环境授权表。嵌套历史函数仍使用 CI owner。现场需复核两个角色的完整调用图、表权限、触发器权限、函数定义摘要和真实 RLS，等待多环境侧对共享函数正文的联合审查。

## 隔离演练

在无网络的 Supabase PostgreSQL 17.6 容器中，按 CI 执行 ci-bootstrap.sql 和 apply-migrations.sh。每个并发脚本独占一个空库，PGHOST 为本地 Unix socket，PGDATABASE 为 postgres，A1_DISPOSABLE_DATABASE=1。以下路径相对 services/supabase/tests。

| 用例 | 结果 |
|---|---|
| 324 项基线执行 [P0 演练](../../services/supabase/tests/fixtures/app_api_b1_upgrade.psql) | 事务内带数据升级并恢复，3 份 caller、2 个 App、2 个网关、3 条禁用路由，凭据指纹、ID 和禁用状态不变 |
| 同一基线另由 runner 追加两份迁移，执行 bash run.sh | 326 项，202 个文件通过，0 失败、0 隔离 |
| 另一套 324 项库执行 bash app_api_b1_split_owner.sh | 7 组通过，缺权限、RLS 漂移、禁用撤出触发器、重复切换和关窗状态异常均拒绝 |
| 两个 326 项空库分别执行 bash app_api_b1_fence_race.sh freeze 和 revoke | 对端冻结后上传被拒。两条接口授权中撤一条，两个相同失败回执收尾，未发布、未恢复撤权 |
| services/fc 内 pnpm typecheck 和 pnpm test | 类型通过，3999 项中 3940 通过，59 跳过，0 失败。跳过项包含独立 live 测试及依赖本地 Supabase 服务的用例 |

## 评审中复现并修复

1. Provider 绑定的环境或身份错误时，在发放 Caller 凭据前拒绝。已删除对端的历史失败记录不再阻断存续环境读和新部署。
2. 已领取且明确失败的相同回执，在撤权和未撤权两种情形下均可重试。错误令牌、错误部署、未知结果不能释放原锁。仍依赖受信服务仅在确认未写入时提交失败。
3. 原 ACK 只聚合已有行。现反查退役清单和未登记的密钥任务，核对身份、Secret、Job、密钥、写入器版本。直接 claim 也拒绝漏行。全量回归发现旧 4B.2 尚未接入 scoped 的身份被误拦，已恢复其原有退役检查。两份模拟 writer 测试补齐真实回执所含的资源版本，并反测缺失时拒绝。

## 真实 Kong

按[本地联合验证命令](b1-api-joint-local.md)串行重跑两套 live 测试，2/2 通过。该套件读取当前工作树的迁移文件，不叠加上面 pgTAP 单独验证的两份 SSO 迁移。双环境样例中，选择性撤权后 4800 ms 首次稳定 403，撤销最后一条授权后 2802 ms 首次稳定 404，分别连续观察 10 次拒绝。重新发行后 1651 ms 返回 200。兄弟链路失败、已拒绝请求上游命中、Kong 重启均为 0。提交至代理收敛之间仍可能返回 200，时间为单次本机结果。

本轮验证使用真实本地 Kong 和隔离数据库，FC、OSS、Secret 与云端部署证据仍为模拟。E3 与真实多副本传播未验。平台 invoke 不在本轮范围。
