# B1 应用环境隔离与生命周期验收

**2026-12-28 · 本地专项通过，Dev D1–D3 未执行，B1 尚未退出。** 测试修订 `a528f3f7b4b0883362a73df98dd0c7964e732fcf`，Node.js 26.7.0。未推送、部署、修改试点清单或启用平台 invoke。Dev 构建、样本 ID、操作 ID、前后对照和清理台账均未产生。

## 本地实测

| 范围 | 结果 |
| --- | --- |
| 断网 Lima 容器，镜像 ID 前缀 `596ad2940aad` | 303 条迁移，末条 `20261229210000_app_environment_b1_auth_revision.sql`。13 组 B1、A2 切换和 A1 身份共 15 组 pgTAP，0 失败、0 隔离 |
| A2 与 B1 安装顺序 | 289 条迁移后先切 A2 再补 14 条，以及 303 条后再切 A2，均通过在途写入、过期预检、重试、重复切换和迟到写入检查。最终均为 303 条且 `amux.app_secret_mode.enabled = true` |
| 独立连接竞态 | 本轮操作锁、迟到回调和认证并发冲突 12/12。前一轮 `e2f897e1a` 注册领取和最后一个名额、恢复与清理互斥均通过。另从 B1 前的 289 条迁移起跑快照脚本，验证 A1 回执和过期审批拒绝 |
| FC 专项 | 连接回环 PostgreSQL 17.11 后整组重跑 **284/284**，0 跳过 |
| PG 补充集（`e2f897e1a`） | 运行、下线、清理与角色 58/58，旧角色回收 2/2，Copy 快照与生命周期 43/43。三组有重叠，不累加 |
| FC 全量 | 同修订独立运行 `npm test`，3732 项中 3675 通过、0 失败、57 跳过，包括本地 Supabase 等可选依赖。专项复跑不抵扣全量跳过数 |
| 客户端及静态检查 | 权限组件与 Cloud API 客户端 3 文件 29/29。App、FC 类型检查及 `git diff --check 730273fd5...a528f3f7b` 通过 |

### 分支复核后的放行条件

- 先安装认证修订迁移，刷新 RPC 缓存，等 Cloud API 和后台任务全部更新后再放行合成样本。混合版本拒绝 B1 认证写入。并发修改认证策略时，第二个请求必须重新读取配置，不能把受保护路径改成空规则。整应用及环境删除、恢复、清理仅接受路径目标，额外选择器返回 400。
- 数据库登录在重新发布的 FC 回执确认后开启。D3 要验证启动期连接数据库的兼容性。旧 Reader 归属不明确时暂停卸载。容器需验证仓库支持鉴权 HEAD 和 FC 可读回摘要。共享推送凭据仍不能证明构建来源。
- Gitea 冻结后复核实例与仓库 ID。名称删除存在外部竞态，使用本地替身覆盖替换和管理员失权，不在 Dev 对真实仓库做永久删除演练。提前清理至少等待两小时，签发期限变长须同步调整。资源归属或删除结果不明时保留批次。Cron 领取后进程崩溃可能漏发。

### 复现条件

仅使用一次性空库。每条竞态脚本单独建库，退出销毁。使用仓库副本，在根目录按下列方式准备全量测试库。PG 变量须指向隔离库，切换脚本会提交事务。

```bash
psql -X -v ON_ERROR_STOP=1 -f services/supabase/tests/ci-bootstrap.sql
APPLY_SEED=false MIGRATIONS_DIR="$PWD/services/supabase/migrations" bash deploy/self-host/init/apply-migrations.sh
cd services/supabase/tests
bash run.sh app_environment_b1_*.test.sql app_secret_cutover.test.sql app_environment_identity.test.sql
```

在 tests 目录分别用 `A1_DISPOSABLE_DATABASE=1 bash <脚本名>` 执行 `app_environment_fence_race.sh`、`app_environment_b1_management_race.sh`、`app_environment_b1_recycle_race.sh` 和 `app_secret_cutover_race.sh`。快照竞态 `app_environment_b1_snapshot_race.sh` 和先切 A2 的分支要在初次迁移时先排除 `*_app_environment_b1_*.sql`，再放回副本。前者自行安装所需两条迁移，后者先跑切换脚本再运行全量迁移。两种顺序都核对迁移账本及模式。

FC 专项和各补充集分别使用新建本地 PG 集群。将 `TEST_APP_ROLE_RETIREMENT_PG_URL`、`APP_MIGRATIONS_PG_URL`、`TEAMCLU_APP_SQL_TEST_URL` 指向该集群的管理员连接，仅监听回环。管理员使用 SCRAM，临时 provisioner 角色允许回环免密，旧角色回收组另允许测试生成的 env_sql 和 app_sql 角色免密。不要在共享库放宽认证。

```bash
# 仓库根目录，Bash
pnpm --filter @teamclu/app typecheck
pnpm --filter @teamclu/app exec vitest run src/components/apps/__tests__/{EnvironmentPermissions,AppAccessTabContent}.test.tsx src/lib/backend/cloud-api/__tests__/apps.test.ts
cd services/fc
npm run typecheck
node --import tsx --test test/app-environments/*.test.ts test/app-api/environment-scope.test.ts test/provisioning/app-secrets.test.ts
# 下列三组分别切到新的临时库
node --import tsx --test test/app-environments/b1-{purge,uninstall,runtime}.test.ts test/provisioning/{app-database-secret,app-postgres,app-sql-reader-provision}.test.ts
node --import tsx --test test/provisioning/app-database-retirement.test.ts
node --import tsx --test test/app-copy/postgres-snapshot.test.ts test/app-environments/b1-{purge,uninstall,runtime}.test.ts
```

## Dev 放行条件和待测场景

须另获 PR、部署及 Dev 验收授权。先核对构建、迁移账本、PostgREST RPC 刷新、A2 已启用、初始映射和旧写守卫。确认旧写入器及异步 worker 已排空，含发布回调、Cron、Copy、下线与清理作业。核对 `TEAMCLU_APP_ENVIRONMENT_PILOT_IDS` 为空，建立一个带远端仓库、未接入内部 API 的私有合成 Data App 基线，再仅放行该 ID。每组通过后才继续。

| 组别 | 状态 | 操作和必留证据 |
| --- | --- | --- |
| D1 身份与权限 | 未执行 | 从 default 新增 Test，改中文名、分别切默认访问和开发指针。对照两端 ID、code、分支、旧 URL 和会话，确认无业务复制。成员只可写 Test、看不到原端。记录缺目标旧写 409 和越权无数据 |
| D2 运行隔离 | 未执行 | 分别发布不同标记的固定提交，写同名表、文件和变量。对照角色、凭据标识、在服版本及入口。验证 Cookie、STS、Action、Cron 签名本端有效且跨端拒绝，新 Cron 默认关闭。跨 schema、预签和日志越权均拒绝。只更新 Test，原端数据和绑定不变 |
| D3 Copy 与回收 | 未执行 | 两个默认指针移回原端，指定 Test 做 Copy。核对固定 SHA、仅 main/default、无数据或凭据继承。下线、回收、恢复 Test，分支保留且不自动发布。D2 更新及 D3 下线期间连续采样原端，记录间隔、失败数与响应标记。最后按台账核销样本 |

QA 台账逐组登记构建、App 与环境 ID、操作及回执 ID、前后状态和清理结果。保留项注明归属及到期规则，禁止记录密钥或签名 URL。三组全部通过、无未解释的串用且清理核对后才可退出。仅继续 B2 开发，不扩大试点。

**停止条件。** 发现跨环境访问、归属不明、错误清理或代次冲突，立即停止后续步骤，隔离泄漏入口，暂停新增、受影响写入及清理领取，保留最后健康入口、绑定和检查点。按操作 ID 对账后前滚，不清空多环境标志或退回 A1 写协议。

**验证边界。** 30 天到期、永久删除和失败重试只用本地夹具。真实 FC、PostgREST、Gitea、OSS、STS 权限和延迟仍待验证。外部操作与平台事务间存在时间窗，回执不明时需复核远端状态。已签发的 STS 和预签地址须考虑剩余有效期。未覆盖 Desktop 端到端、完整消息投递、真实网关撤权、全仓 CI 或 Prod。4B.2 可按 v1 契约并行开发，真实接入仍需 API2/API3 联合验收。
