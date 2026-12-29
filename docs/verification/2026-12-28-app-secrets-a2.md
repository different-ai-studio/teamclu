# A2 本地切换演练记录

**结论**　仅本地隔离合成库通过，未执行 Dev 或 Prod 接管。执行条件和故障处理见 [A2 手册](../runbooks/app-secret-a2.md)。

| 范围 | 检查 | 结果 |
| --- | --- | --- |
| 迁移与手动边界 | PostgreSQL 17.6 断网空库应用 287 条迁移，最后一条 20261228091000，手动 SQL 独立于迁移目录 | 初始模式关闭，旧写入可用 |
| pgTAP | app_secret_cutover.test.sql 及 app_secret_callers、app_secret_expansion、app_environment_api、app_environment_fence | 5 组通过，切换套件 38 条 |
| 并发 | 新隔离库运行 app_secret_cutover_race.sh，真实 psql 入口跨会话提交 | 旧写入持锁拒切，提交后旧检查值失效，新批次成功，重复无操作，迟到旧写入拒绝，专用库已清理 |
| 服务端 | services/fc 下 npm run typecheck 及 node --import tsx --test "test/**/*.test.ts" | 类型通过，3597 项中 3548 通过，49 跳过，0 失败 |
| 只读核对 | 独立本地 SCRAM PostgreSQL 运行 app-database-secret 和 secret-preflight | 11 项通过，正确服务密码验证不写入，错误登录拒绝 |

切换测试从合成 V1 发行、发布回执、授权和网关 ACK 开始，模拟 A1 已激活映射，完成固定归属回填。测试缺引用、错误作用域、未分类用途、活动 Cron 无签名、模式确认缺失、预检后覆盖、完整 DDL 回滚和重试。对比切换前后的投影摘要、Caller、Secret ID、时间戳和启用路由。实际切换后的约束下验证旧 RPC 拒绝、V2 新发行、应用级显式替换、不同环境同 kind、吊销、防直接删除、缺网关 ACK 拒绝及已撤销 App 的整图删除。双环境仅存在于回滚的测试事务。

**边界**　合成 FC 和 PostgREST 替身覆盖分页、故障、错绑、缺签名、损坏、跨应用和不同网关。数据库演练用临时 SQL 函数模拟预检批次，不代表已通过真实云端检查。未运行真实 FC、PostgREST、Kong、STS、凭据轮换、线上变更或客户端 QA。全量套件跳过的本地 Supabase 等依赖未全部满足。外部操作和数据库事务之间无法原子冻结，必须按手册排空并持续保持变更冻结。

## 复核追加 · 在服 Caller 回执

原生 A1 取当前 verified_id，回填 A1 用原 attempt 重算 shadow_deployment_id。已部署 Caller 必须和该 attempt 的回执、网关、应用环境、密文摘要及部署修订一致。原生 source_ref 对应构建修订，Forge 的应用修订可以不同。没有在服 Caller 的普通 App 仍允许无 Stage One 回执。补测同版本错代、缺失回执、预检后 ACK 改变和同 App 双网关一活一闲。

复核后的类型检查通过，FC 相关套件 301 通过、7 跳过、0 失败。独立 SCRAM 和预检 13 项全通过。pgTAP 相关 5 组通过，切换套件增至 47 条。上表的全量和双会话结果来自复核前。

## 全分支复验 · af1fea79c

上表记录首次演练。回执修复后重跑 287 条迁移校验、全部 161 组 pgTAP 和独立空库双会话切换，均通过。另在临时 SCRAM 库运行 Copy、部署、迁移、凭据和环境相关测试，148 项全部通过。Cloud API 全量 npm test 共 3599 项，3550 通过、49 跳过、0 失败。类型检查、构建、git diff --check 通过。OpenAPI 校验通过，保留 17 条警告。

## 发布路径复审 · 02731ce19

复审发现的两项问题均已修复。重发按当前部署的历史回执核对在服 Caller，不依赖生命周期开始时可能清空的 ACK。迁移后、写 FC 前复核拟注入的授权、凭据及修订。漂移、撤权和吊销的拒绝路径已用测试替身验证。复核和实际 FC 写入仍无法跨系统原子完成。

最终 Cloud API 全量 3612 项，3563 通过、49 跳过、0 失败。单独连接本地 PostgreSQL 的专项测试 161 项全部通过，与全量存在重叠。pgTAP 161 组全过。构建、类型、差异与 OpenAPI 校验通过，OpenAPI 有 17 条警告。独立复审通过。未推送或切换线上环境。
