# B1.API Task 5 杭州 dev 发布准备

**本次为杭州 dev 兼容发布。** 保持 B1 新增和平台 invoke 关闭，不部署香蕉或生产。以下发布前证据不代表本次上线已完成。

## 发布前复核

- 已同步 [B2 #2799](https://github.com/different-ai-studio/teamclu/pull/2799) 的 `4bb48e671`，保留已发布审计函数修复。[GitOps #727](https://github.com/different-ai-studio/teamclu-k8s/pull/727) 与 DBA 的独立账本回读一致，326 条，摘要 `3df2d0fb125c8d500dd394d7568120ab`。目标只追加下列五份，预计 331 条，摘要 `ffe6c8e1a00a3612d02e9443b427f75d`。
- 双 owner 切换后，Dev Ops 非账本预检 84/84 通过。七项执行权均已生效，无转授。账本来自 DBA 独立连接。原管理员的单向 SET-only 保留。切换入口前仍须核对当时的函数摘要、实际角色和账本。
- 隔离 PG17.6 以 Dev 结构及权限快照重建，按合并后的 B2 文件和角色变更重放，五份迁移使用本机 socket 和模拟登录的发布 runner。预检、执行、重复跳过、原 owner 安装、关窗、恢复、重装和再次复核均通过。自动创建的合成环境仅在未绑定时设置样例分支 main。五组断言 31 + 21 + 17 + 97 + 48，全部通过。

## 早期基线与依赖（已由上述复核更新）

- 2026-12-29 本地候选以 dev `b53a3386c8cd2d3947aa437148cbe87facc6270e` 为基线，移植 `2da2125a5..c97359fe6` 中的 B1.API 增量。保留 dev 的两份 SSO 迁移及其余变更。合并前重新读取 dev，按路径和文件哈希重新核对。
- [B2 #2785](https://github.com/different-ai-studio/teamclu/pull/2785) 已合并为 24cdb8af2。[预检 #721](https://github.com/different-ai-studio/teamclu-k8s/pull/721) 基线为 318 条，摘要 e46b7fcdf3524aef0c377f88c791def5。[首次 apply 失败](https://github.com/different-ai-studio/teamclu/actions/runs/52475097259/job/162341368188)。多环境侧报告首份 20261231010000 因 environment_access_revision() 缺少 EXECUTE 回滚，第五份还涉及原 owner 的 app_environment_audit(uuid)。由多环境和 DBA 先完成 B2 修复、迁移与验收。326 只是当时目标数，不能填作下一批实测基线。
- [GitOps #723](https://github.com/different-ai-studio/teamclu-k8s/commit/39916ea38f6adf8e1a1d4055be555695375e370e) 声明 Cloud API、heartbeat 为 c9928ff27，amuxd 为 9fdc63fa1。writer 摘要为 sha256:7c72e3c315441d528076c53f9ae49b57285bd2fcd3c2bd03ecc4697143b7d133，来源提交待核。未见 B1 或 scoped 开启配置。未回读实际 Pod、Argo 或运行时 invoke。
- E3 尚缺常驻身份通过实际 Cloud API 在两个前缀封存、固定版本读回、覆盖后恢复、审计和容器镜像验证的证据。阻断联合流量。兼容发布保持 B1 新增关闭，不注入新数据库连接或证据服务凭据，不影响原 direct Kong。

## 候选文件校验

在 services/supabase/migrations 下按顺序核对。以下清单仅用于候选比较，最终以独立复核的发布包为准。

```text
d4a6ba8dfb0c6c59f2bfdaf21e18f9d8a5af67e40b357838b32cfa0daf766bd8  20261231060000_app_api_b1_scope.sql
78e7d3ec27338cb371069caed91afe815021ee02dc2a193c73094422b6372bd2  20261231060100_app_api_b1_ack.sql
9c8405c4885bd1ddef4d0017debf9413ec4735bb343a336f449c7d8d29f1ef5c  20261231060200_app_api_b1_status.sql
04ddbc578cd5af0ae711cfe43e47b00e4a8d1eb9ef68540626194528e0739ba1  20261231060300_app_api_b1_deployment.sql
aee32dcedebf5a08ad5a963eba85cf099044d1d8ddaa6cc8429729cd991e8bb0  20261231060400_app_api_b1_serving.sql
```

## 执行顺序与停止条件

1. 多环境侧提供 B2 最终 SHA、已验收证据和共享函数评审。DBA 独立导出目标 teamclu_platform 全部账本文件名，按 C 排序、换行分隔且无尾换行核对 MD5。逐文件核对候选，旧文件不可变。任何交叉、同名及未批准差集均停止。
2. DBA 通过获准只读连接用 psql 的 predecessor_count 与 predecessor_md5 参数执行[预检](../../services/supabase/manual/hangzhou-dev/app-api-b1-precheck.sql)，使用独立批准的预期值。DMS 需将两个占位符替换为已核实的 SQL 字面量。只在首次执行前使用。任何报错、缺项或返回行均暂停。另核对实际角色、RLS 可见范围和成员锁，不能用单个管理员的成功代替真实角色调用。
3. 发布负责人按[杭州 dev 流程](../release/hangzhou-dev.md)在 PR 中逐项列明五份 SQL、B2 依赖、DBA 手工切换与关闭策略。只在另获授权后推送及合并。K8s 负责人跟踪同一 SHA 构建、GitOps 预检、apply 和独立账本核验。新增 helper 归 teamclu_migration_owner。禁止自行授权、改 owner 或申请 app_api_writer CREATE。
4. 临时权限由 DBA 另行获批后按缺项开启，独立回读再执行。DDL 完成、失败、取消或超时立即关窗回读。中断后仅按已核实的连续前缀重试同批文件，禁止手填账本。入口替换另开窗口，由原 teamclu_platform_admin 执行[原子替换](../../services/supabase/manual/hangzhou-dev/app-api-b1-entrypoints.sql)，关窗后执行[复核](../../services/supabase/manual/hangzhou-dev/app-api-b1-postcheck.sql)。手工操作不增加账本。双入口摘要与 API 准入值必须同步。
5. 需要回退时停新增，保留撤出与续签，先对账未知操作。原 owner 经单独批准使用[恢复脚本](../../services/supabase/manual/hangzhou-dev/app-api-b1-restore.sql)恢复两个入口，再复核原始摘要和权限。保留加法迁移与已提交账本。
6. K8s 核对 Argo Synced/Healthy、每个 Ready 副本 imageID、heartbeat 同版、amuxd 和 writer 版本。DBA 复核 owner、双向 EXECUTE、RLS、无转授权、匿名及普通用户拒绝和受限 writer。对照发布前后的存量调用、授权、禁用状态、入口和开关。未取得实际证据不得转 Task 6。

## 本地兼容演练

- 本地 PG17.6 按目录 324→329。与杭州 dev 的历史账本不同。分别在两套一次性库运行 [compat](../../services/supabase/tests/app_api_b1_compat.sh) 和 [split owner](../../services/supabase/tests/app_api_b1_split_owner.sh)。首文件入账，第二文件事务断连回滚，重跑后五份全部跳过，入口安装断连也可重试。分离 owner 专项 9 个文件通过，缺文件、同数异名、旧角色缺权、错摘要、错 owner、RLS 或策略漂移均被拦截。
- [Cloud API 兼容测试](../../services/fc/test/app-api/b1-compat.test.ts) 在前一套 compat 容器上单独执行通过。实际 B2 操作客户端与 PG RPC 在切换前开始、切换后重放并复核，新操作也成功。新授权默认关闭时无数据库事务，模拟误开且旧定义仍在时返回 503。切换后摘要检查通过，测试在身份查询前主动截停。未运行整版旧镜像、真实 PostgREST 或线上发布任务。
- services/fc 执行 pnpm typecheck、B1 专项和 pnpm test。专项 104 通过、2 跳过，全量 3964 通过、60 跳过，均无失败。另验签名探测与准入 18 项通过。真实 Kong 历史结果见 [Task 4](b1-api-runtime-local.md)，本轮没有重跑真实 Kong。

## teamclu-db 联合复核（318 条历史基线）

DBA 只读回读仍为 318 条，B2 修复仅在断网副本完成 8/8、重跑全部跳过、原版 221 项和按 Dev 开关调整后的 220 项断言及两个并发脚本。线上未重试。当前 318 份文件名加原 B2 八份可推算 326，另加本批五份可推算 331。该推算不替代发布前清单。B2 若调整未入账文件，必须重核最终 SQL 和摘要。

- 318 快照中的两个入口均归 teamclu_platform_admin。按 pg_get_functiondef 全文重算，两项均与安装脚本要求的原始 MD5 一致，正文与恢复脚本一致。B2 六项 EXECUTE 包含 environment_operation，发布后检查准许迁移 owner 对此入口的无转授执行权。
- 另缺 amux.assert_environment_fence(uuid,uuid,uuid,bigint) 对 teamclu_migration_owner 的 EXECUTE。DBA 单独获批后按精确签名处理并独立回读。无需预补 apps 权限。原管理员经已有角色继承获得读写权，适用策略和实际调用在联验时核对。actors 和 members 由迁移角色拥有，318 快照中 RLS 开启且非 FORCE。operation_fence 和 app_api_actor 属迁移角色，runtime_app 有既有执行权。
- 原管理员到迁移角色存在显式 SET 路径，允许单向直接 SET、无继承、无管理权。无成员关系的隔离环境也支持。禁止反向、间接路径、继承或管理权。预检与复核只检查，不修改角色关系。分离角色脚本模拟现有路径及非法变体。
