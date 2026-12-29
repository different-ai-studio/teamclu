# B1.API Task 4 本地验证

本轮从 `9ead40913` 继续，范围限[联合计划 Task 4](../superpowers/plans/2026-12-29-b1-api-hangzhou-dev.md#task-4-接通真实控制面与在服读回)。没有对杭州 dev 执行 DDL、启用平台 invoke 或部署香蕉。

## 管理与在服证据

- 提供方环境管理员通过 [POST、GET、DELETE](../../services/fc/src/lib/routes/app-api-environment-grants.ts) 管理同团队、显式两端环境的授权。客户端不能指定网关、版本或密钥。POST 要求唯一共同网关匹配服务端配置，并在同一事务中核验签名代理清单。探测失败回滚。关闭新增后保留查询、撤权、续签及撤出。
- B2 服务按原 SourcePin 和 Release 校验部署，写前重新取绑定，按确认的恢复审计选择物理键。成功回执和入口绑定在同一事务内落库。入口写入会提升绑定版本，曾导致重试报错、B2 首次查询无回执。现在将操作的完成版本同步到入口写入后的版本，保留 SourcePin 和范围表中的原始版本。后续绑定变化会使旧回执失效。
- 在服查询按 current_deployment_id 和 verified_id 关联，检查真实 FC 读回的函数、触发器、制品与环境身份。部署尝试或单次控制器 ACK 不能证明在服。独立探测需要签名及共享 nonce 去重。
- 撤权先返回 revoking。只有本次发布版本、原授权边、稳定的完整代理清单和每个代理独立拒绝且上游零命中的证据都一致时，才返回 denial_verified。缺少历史发布、探测服务不可用或发布代次变化时保留 revoking。卸载按冻结的原网关清单逐一检查 ACK，部分成功不能退役凭据。

## 本地验证方法

在 services/fc 依次运行以下命令。最后一项独占本机 9791 端口，需与其他套件分开。

```sh
pnpm typecheck
node --import tsx --test test/app-api/b1-*.test.ts
pnpm test
APP_API_SCOPED_LIVE=1 node --import tsx --test --test-concurrency=1 \
  test/app-api/b1-kong-joint.test.ts test/app-api/scoped-kong-live.test.ts
```

- Cloud API 类型检查通过。全量 3962 通过、59 跳过、0 失败。B1 专项 103 通过、1 跳过、0 失败。跳过项包括默认关闭的现场测试及依赖本地其他服务的用例，未计入通过数。
- services/app-api-key-writer 执行 pnpm typecheck 和 pnpm test，11 项通过。
- 额外用一次性 PG17、postgres.js 和回环签名服务验证非管理员拒绝、服务缺失与缺密钥回滚、并发相同请求、载荷冲突、停新增与停探测后仍可查询及重复撤权。此组合依赖本机临时桥接，未作为仓库 CI 用例。

## 数据库与真实 Kong

按[迁移验证方法](b1-api-migration-local.md)在隔离 PG17.6 叠加 B2 基线 `e5c6e819a` 的两份 SSO 迁移及对应测试。接在 Task 2–3 后的三份候选为 060200 状态与独立拒绝、060300 部署回执、060400 在服与 nonce。编号只用于本地，需按合并后的实际账本复核。

| 场景 | 本地结果 |
| --- | --- |
| 已有库、保留旧身份与禁用路由、升级 324 → 329 | pgTAP 204 个文件通过，无隔离跳过 |
| 分离 owner、负向预检、替换入口、关窗、恢复与再安装 | 9 个专项文件通过。缺少旧函数执行权或成员读权限时预检拒绝 |
| 独立空库初始化到 329，两个并发脚本 | 冻结后拦截迟到上传。撤权后两次相同失败回执均能结束，无授权复活 |
| 部署围栏专项 | 97 项通过，含 B2 直接查询首次与重复回执、版本变化后拒绝 |
| 双环境真实 Kong、隔离 PG、单代理 | 共 323 次采样，兄弟链路 213 次全部成功，拒绝请求上游命中及 Kong 重启均为 0 |

双环境与旧版 API2/API3 兼容套件串行通过 2/2。旧版覆盖插件升级前后的原路由。

本机选择性撤权首次稳定 403 用时 4604 ms，最后一条撤权稳定 404 用时 3199 ms，各连续验证 10 次。重新发行后 4754 ms 返回 200。收敛前可能保留原响应，以上为单次记录。真实 Kong 套件按工作树直接建库，未叠加 SSO 迁移。

## 下一步边界

- DBA 需按现场角色重新核对 [运行期预检](../../services/supabase/migrations/20261231060200_app_api_b1_status.sql)、[分离角色脚本](../../services/supabase/tests/app_api_b1_split_owner.sh) 和 [关窗检查](../../services/supabase/manual/hangzhou-dev/app-api-b1-postcheck.sql)。重点为迁移 owner 调用原 assert_environment_fence、operation_fence、app_api_actor、runtime_app 等函数，成员表 FOR SHARE 的读、列更新权限和有效 RLS，以及原 owner 执行 app_api_b1_record。入口安装必须由原 owner 单独执行。夹具中的合成角色、历史函数 owner 与限定团队策略不代表现场权限。
- 部署前需准备可在事务中切换 service_role 的专用数据库连接，以及回环 9791 的独立签名证据服务。停新增只关闭 APP_API_B1_ENABLED，保留数据库连接、独立证据源、直管和 scoped 控制器直至撤出结束。现场拒绝探测必须隔离业务上游。当前协议没有 nonce 清理窗口，后续评估存储增长。
- 本地使用真实 Kong 与签名回环服务。FC、OSS 和云侧身份使用隔离替身，未验证杭州真实 FC、E3 封存恢复、多个代理副本或线上常驻探测。这些属于后续联合验收。
