# Stage 4B.3 运行时与部署准备 · 2026-12-29

本轮范围为 [Task 9–14](../superpowers/plans/2026-12-28-app-api-stage-4b3.md) 本地验证。杭州 dev 的 API3 联合验收尚未开始。保留 B1 网关依赖拦截和 v1 路径，不开启平台 invoke，不接入香蕉。

## 权限与迁移

[4B.2](https://github.com/different-ai-studio/teamclu/pull/2770) 已合并。teamclu-db 在杭州 dev 独立回读时账本为 311。以下为 DBA 回读和本地演练的区别。

| 范围 | 杭州 dev 回读 | 上线前处置 |
| --- | --- | --- |
| 旧 owner 的三个入口 | 12 月 29 日 00:00:25，迁移角色对 runtime_app、app_api_stage_one_publisher_is_current、app_api_stage_one_publisher_direct_finish 的精确签名均有 EXECUTE，无转授。owner 仍为 teamclu_platform_admin | 保留既有 owner，复查 [41 项只读预检](../../services/supabase/manual/hangzhou-dev/app-api-scoped-precheck.sql)，包括 4B.2 快照和依赖视图 |
| app_api_writer schema | teamclu_migration_owner 缺少 USAGE 和 CREATE，当前无法创建写入器函数 | 另行批准后由 DBA 开窗。仅迁移期间增加 CREATE，完成或失败均恢复原 CREATE 状态。保留 USAGE 以便 withdraw_complete 调用 can_withdraw。核实 amux 自身 DDL 权限 |
| 旧管理员与 RLS | 34 张表均启用 RLS。旧管理员无 BYPASSRLS，对其中 26 张有 CRUD 及策略，对 4B.2 的 8 张无表权限或策略 | 禁止按全表可见推断。复查旧 DEFINER 读取 app_environment_runtime 的 SELECT 和实际行可见性，不向旧管理员批量授予新表权限 |
| 写入器登录 | 仅有写入器 schema 的 USAGE，无该 schema 的 CREATE、amux USAGE 或上述表 CRUD | 核准新函数签名后仅追加所需 7 个 scoped RPC 的 EXECUTE，独立会话回读并验证。保留既有 v1 权限 |

本地隔离 PG 17.6 采用 dev 基线 a2a1a4bc4 的 309 条文件，叠加分支 5 个 scoped 迁移，每个文件以迁移 owner 在独立事务执行。未模拟线上账本追加、登录链、RDS 事件触发器或全部旧对象属主。运行 [升级脚本](../../services/supabase/tests/app_api_scoped_upgrade.sh) 需专属一次性库和 A1_DISPOSABLE_DATABASE=1。

- 逐项缺权时，创建函数、部署绑定、撤出完成、嵌套调用、旧角色读取分别按预期失败。补齐后撤销 DDL 权限，187 个 pgTAP 文件通过，零隔离。两个撤出竞争场景覆盖跳过锁、回滚重领、过期 ACK 和其他待撤记录。
- 附加回滚事务模拟无继承、无 BYPASSRLS 的独立登录角色。仅授 writer schema USAGE 和 7 个 scoped 函数 EXECUTE，核对无 amux USAGE、两个角色均无 writer CREATE。两类领取均为空，随机租约的追加和撤出检查均为 false。此项仅实调 4 个函数，未用 dev 登录执行。
- [此前已切换 A2 的对照库](app-api-stage-4b3.md) 有 48 个相同失败文件。本轮 187 个通过的库没有执行该数据切换，不能据此消除这项差异。

## 运行时边界

1. Cloud API 直管 Kong。启用 scoped 配置时通过固定回环地址 127.0.0.1:9791 获取证据。双方 HMAC、操作范围、并发与超时限制、重放拒绝及独立副本撤出挑战在本地联测。接收端为显式启动模块，真实持久 nonce 存储、受信在服登记、允许的 Host、提供端证明和各副本探测仍需接入。禁止用调用者指定的地址或自行上报的成功替代。
2. 部署绑定比对环境、团队、attempt、制品和凭据。通过受信读取器准备部署材料，FC 侧独立读回函数和受保护触发器。上线前须由 B1 在同一操作栅栏内提供权威数据源，防止校验后并发变更。新增部署联测采用 ZIP 和隔离适配器，容器仅覆盖既有回归。
3. 内网源站令牌在开放路由前准备，重启后按已确认投影重新发现，通常每 20 秒续签，令牌有效期 60 秒。共享同一 attempt 的任一旧授权失效时停止其旧投影续签，待新投影确认后保留的授权再续签。已发令牌不会自动作废，网关撤权仍需等待收敛。
4. [部署检查器和回退顺序](app-api-stage-4b3-deployment.md) 仅验证离线清单。历史配置未通过新检查。必须取得完整候选清单、插件与镜像摘要、准入保护和写入器权限证据。静态检查无法证明镜像内脚本或运行时注入的行为。

## 失败恢复与复验

- 模拟第五个目标排队时撤权。每批最多四个目标，下一批重新读取租约或已确认投影并核对完整授权集合。失效目标不再签发。数据库检查和远端上传之间仍存在时间窗口。
- 模拟读取 OSS 校验和时撤销凭据。创建和更新均在 FC SDK 写入前再次复核，撤销返回 `not_written`。不支持复核的适配器拒绝部署。已发出的请求超时仍按未知处理，保留操作栅栏直至对账。
- 保留四字段源站绑定，依赖 attempt 与环境的不可变映射。仅内部 RS256 校验允许 iat 领先一整数秒，exp 与 nbf 仍严格检查。未知写入需独立读回，不能自动清除标记。普通冻结触发撤出，紧急数据库停写期间另走事故恢复。

## 联合验收前置

多环境任务报告 D3 Test 下线六步成功、旧会话 404，恢复后保持下线且两条历史部署记录仍在，原环境连续 429 次采样通过。另一轮下线六步约 6.6 秒自动完成。此处引用协作任务回报，未在该服务执行操作。

C1.2 仍需同摘要制品隔离注入、真实切流和手动回滚证据。API3 需在双链路上验证候选失败、撤权后回滚、在服未知及跨环境连续性，并核实凭据撤出与新身份重发。完成受信数据接入、迁移授权和候选清单验收前保留 B1 拦截。

## 本地验证清单

| 检查 | 结果与范围 |
| --- | --- |
| 隔离真实 Kong 与本地上游 | 在 89337604f 执行 `APP_API_SCOPED_LIVE=1 node --import tsx --test test/app-api/scoped-kong-live.test.ts`。授权及热加钥通过。选择性撤权 4,959 ms 返回 403，最终撤权 5,022 ms 返回 404，两次拒绝均未命中上游，保留链路 200。1,095 次校验，最大 iat 领先 63 ms。无模拟延迟。仅当次观测，不承诺固定收敛时间 |
| Cloud API | 1a8b80171 类型检查通过，3,791 通过，0 失败，58 跳过。跳过项包含依赖本地 Supabase HTTP 的同步用例和需单独启用的集成测试 |
| FC 读回联测 | 终审发现 v2 字段正确时仍可能混入旧密码或公钥。1a8b80171 仅在 scoped 路径严格比对 TEAMCLU_INTERNAL_API_ 键集和预期值。调用方和提供方均覆盖，额外业务变量允许，专项 26 项通过。真实 Kong 测试未连接此 FC 读回模块 |
| 写入器及示例 | 写入器类型检查和 11 项测试通过，examples/internal-api 14 项通过 |
| 预部署检查 | `node --test scripts/check-app-api-stage-4b3.test.mjs` 46 项通过。包含跨服务账号授权、额外副本和令牌变量间接展开 |
| 仓库单元测试 | 准备阶段 5,745 通过，9 跳过。最终改动按服务单独回归 |

隔离数据库容器和临时卷已删除。未向共享环境发布，未提交 GitOps 变更。D3 任务另已确认整应用回收和访问 404，仍需跟进撤回试点后过期资源的清理范围。
