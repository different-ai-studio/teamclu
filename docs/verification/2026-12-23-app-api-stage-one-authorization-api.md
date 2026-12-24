# Stage 1 授权清单 API 本地验证

> 后续持续发布器见 [内网 Kong 持续发布本地验证](2026-12-23-app-api-stage-one-publisher.md)。本文保留授权清单 API 切片当时的结果。

本批承接首批基座，实施同团队、按 HTTP 方法和精确路径维护调用方允许名单的管理 API。默认关闭，仅本地验证；没有部署香蕉、运行线上迁移、启动持续发布器或修改真实 Kong 配置。

## 边界与契约

- 提供方 B 的当前管理员维护清单；权限沿用现有创建者、直接授权与一层代理继承规则，不引入旧成员权限模型。
- 调用方 A 与 B 必须属于同团队。服务端从已验证请求取得操作者身份，事务内重新检查权限及双方归属。
- 授权精确匹配方法及 `/internal/api/v1/...` 字面路径；不支持模板、通配符、编码别名或隐式 HEAD/OPTIONS。
- GET `/v1/apps/{appId}/internal-api/routes?environmentId=...` 读取期望清单；PUT `/v1/apps/{appId}/internal-api/routes/{routeId}` 使用 `Idempotency-Key` 与 `expectedVersion`。
- 新路由使用版本 0；已有路由需提交当前版本。方法和路径不可原地改变；禁用旧记录后，以新 ID 注册新接口。
- 保存清单不代表 Kong 已生效。此批返回 `state: pending`、`appliedGeneration: null` 和 `publication_pending` 风险提示；持续发布及实际访问验收待后续任务。
- `APP_API_STAGE_ONE_ENABLED` 缺省或 `false` 时不注册这些路由。显式启用时使用受信的 `APP_API_GATEWAY_ENVIRONMENT_ID`，拒绝请求切换到其他环境；管理 API 不依赖 publisher 的机器令牌。

## 实施与评审

按 Superpowers 子 Agent 流程执行：DBA 实现事务 SQL，独立规格/质量评审后再实现 Cloud API，随后进行本批整体评审。任务基线为 `fb80269a9`，既有首批交付记录保留在 [首批实施记录](2026-12-23-app-api-stage-one-execution.md)。

- SQL：`eb425cc85`；独立规格/质量评审通过，无 Critical/Important。新增追加迁移为 `20261223090000_app_api_stage_one.sql`，旧迁移保持不变。
- Cloud API：`ec07f04b5`；独立规格/质量评审通过，无 Critical/Important/Minor。定义 OpenAPI 后实现，接入现有 Hono 与受验身份解析。
- API 边界：64 KiB 实际流式请求体上限；100 个不重复 caller/路由、1,000 路由/环境；环境参数必须唯一并匹配部署绑定；未知/可信配置字段拒绝。GET 返回 `{items,nextCursor:null}`，PUT 返回单条视图。错误使用既有信封，权限/冲突/输入/超限分别为 403/409/422/413，未分类存储错误脱敏为 503。

## 本地验证结果

| 检查 | 结果与范围 |
| --- | --- |
| SQL 聚焦回归 | 38 项：37 通过、0 失败、1 原生 PG opt-in 跳过；实际 SQL 权限、兼容、回滚、卸载/删除与基座契约 |
| 显式原生 PostgreSQL 17 | 1/1 通过；隔离 Unix socket 临时库，独立连接观察 lock wait，覆盖撤权/降权/actor/代理/team 变更、同版本更新、幂等并发、caller 卸载 |
| API/仓库相关回归 | 589/589 通过，含 59 项新增测试；真实 Hono 开关、流式上限、GoTrue/可信外部 JWT 身份边界、服务 RPC 参数与脱敏 |
| Controller FC 全量 | **2,960 项：2,925 通过、0 失败、35 跳过**，44.5 秒；代码 `ec07f04b5`。34 项依赖缺失的外部环境，另 1 项为默认不启动的原生 PG 测试，后者已单独通过 |
| 构建与契约 | FC `npm run build`、`npm run typecheck`、runtime `contract:check` 通过；runtime 源/生成契约未改 |
| OpenAPI | lint exit 0；15 项既有警告与 `eb425cc85` 基线完全相同，新接口无新增警告 |

聚焦命令：

```sh
cd services/fc
node --import tsx --test test/app-api/stage-one-authorization.test.ts
STAGE_ONE_NATIVE_PG=1 node --import tsx --test test/app-api/stage-one-native.test.ts
node --import tsx --test test/app-api-stage-one.test.ts test/app-api-stage-one-repository.test.ts
npm test
npm run openapi:lint
npm run build
npm run typecheck
```

原生测试默认仅在显式 `STAGE_ONE_NATIVE_PG=1` 时启动临时 PG；使用已安装的 PG17，停止并清理临时库，不修改系统服务、不监听 TCP。测试首次受 sandbox 共享内存限制，授权提升后通过；未遭自动审核拒绝。SQL 阶段的 `pnpm build` 曾触发依赖重装/网络检查而中止，随后直接执行与脚本等价的已安装 tsc 两个项目成功；API 阶段 npm build/typecheck 也完整通过，没有依赖或锁文件变更。

## 仍未验证

- 完整历史迁移 clean-install/升级链、全平台角色/RLS 与迁移 ledger；当前使用聚焦 prerequisites 加实际相关迁移，不能称为生产库副本。
- 22 项 pgTAP 已编写但本机没有扩展，未执行；属于发布前门槛。
- 真实 Kong/FC 数据面、快照 loader、持续 publisher、凭据与公钥部署回执、实际撤权生效及香蕉安装均不在此批验证中。SQL 原子入队不代表数据面已执行。
- 完整切片评审确认默认关闭代码可合并，没有 Critical/Important。唯一非阻断测试建议已由 `5b243a73f` 补上 canonical SQL 提取 marker 的存在、唯一性和顺序断言；PGlite 10/10、显式 native PG 1/1、typecheck 再次通过。业务源与 SQL 自全量测试以来未改，未为诊断断言重复全量测试。最终定向复核确认该建议已关闭，没有新问题或遗留发现；结论仅限默认关闭的本地代码切片。

没有 push、PR、合并、现场数据库或部署操作。


## 本批实现决策

- 显式 service-only 用户 helper 与原 `caller_app_access` 共用当前规则，保留原入口及代理继承。代价是共享函数的兼容性必须在完整迁移链发布验证中继续检查。
- 开关关闭时在路由注册前停止；管理入口单独绑定环境、不要求 publisher 机器令牌。代价是启用需显式配置服务端环境。
- 路由方法/路径身份不可变。代价是改接口地址需要禁用旧记录并用新 ID 创建。
- 只交付清单管理与原子入队，可信快照及持续发布器后续实施。代价是保存/禁用不立即改变实际访问，响应始终 pending。
- 使用已安装 tsc 完成 SQL 阶段编译，API 阶段 npm 脚本再次通过；不因包管理器重装失败改变依赖。代价是未验证重新安装依赖路径。

保留任务分支和未完成完整计划的本地 SDD 记录；只执行本地提交，等待后续明确的集成或部署指令。
