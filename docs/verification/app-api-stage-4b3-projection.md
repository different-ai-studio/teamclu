# Stage 4B.3 · Task 4–5 本地验证

TeamClu 本地代码范围为 `284add782..6ff8d7b73`。对应[实施计划](../superpowers/plans/2026-12-28-app-api-stage-4b3.md)和[签发契约](../specs/2026-12-28-app-api-kong-v2-contract.md)。本次验证既有 Cloud API 控制器、数据库和插件的本地行为。未启用平台 invoke，未发布或部署。

## 证据链

| 验证层 | 结果 | 边界 |
| --- | --- | --- |
| PostgreSQL 17.6 | 空库 311 条迁移，183 个 SQL 文件全通过，0 隔离。投影专项 52 项通过 | 另一隔离库从 310 升级到 311 后重跑投影、历史网关、环境边三个文件 |
| FC | 类型检查及 scoped 专项 37/37 通过 | 完整套件 3,738 项通过、57 项跳过、0 项失败。跳过项含真实代理、受保护 QA 和缺少本地 Supabase HTTP 的同步用例 |
| 联合演练 | 第 7 代授权 1 条，数据库就绪。第 8 代撤权 0 条，原授权不再就绪 | 实际 SQL、控制器、样例 guard。Kong Admin、部署和签发证明由测试替身提供 |
| 插件 | Lua v1/v2 生成的 JWT 通过 App guard。另在 Kong 3.9.4 容器验证 schema、启动、Basic Auth、签发和 OpenSSL 验签 | 实际 Kong 使用 DB-less 隔离配置与模拟上游，未连接平台数据库 |
| 示例与写入器 | 12/12 与 6/6 通过，写入器类型检查通过 | 无实际 Secret 投射 |

两项演练分开执行。尚未证明数据库模式的真实 Kong 经 Cloud API 自动发布后可访问真实 FC。

## 控制器与恢复

- 对端已发布相同方法、路径时，按独立 Host、路由 ID、绑定版本、调用方登记 ID、目标环境和部署 ID 区分。v1 与 v2 共享一次完整读回。四字段 FC 源站配置沿用网关 ID、目标 App、源站 Host 和部署 attempt。目标环境仍写入 RS256 断言，同一 attempt 不得属于两个环境。
- 同一受信环境事务采集完整挑战集。控制器在事务外独立查证双方当前制品、部署凭据、目标公钥与 nonce 证明，经服务端 RPC 记录。重新读取清单后准备混合摘要。首次发布不依赖已有网关回执。
- Admin 写入前检查租约。配置读回和隔离代理 GET 探针通过后，所有回执与原有发布结果在一次事务内提交。探针只访问保留路径。撤权、旧代次、旧部署和不完整回执均不能误报就绪。
- 写操作结果未知时，独立只读连接查询现状，持久写入标记不自动清除。只有确认旧写入不再执行后才能恢复。数据库确认响应丢失可用原回执幂等重试。
- 历史纯 v1 任务保持原摘要。关闭新准入、移除观察器后仍依照数据库任务标记执行撤权。重试时已准备的摘要发生变化则受租约保护地重排新一代。普通环境冻结触发重新协调，A1 应急停写遵循独立处置流程。

## 插件制品

`teamclu-image-mirrors` 本地分支 `codex/apps-internal-kong-jwt-v2`，提交 `924c1040ef4170e87af1da697ed20a9cef9a7e06`。按插件目录 tests/run.sh 传入本仓库 examples/internal-api/guard.mjs。插件配置缺少网关 ID 时加载失败。容器实测精确路径返回 200，带查询串与仅尾随问号均为 404。临时 RSA 测试密钥为 2048 位，平台写入器继续使用 3072 位。

本地镜像 `teamclu-local-kong-check:924c1040-arm64` 使用 Dockerfile 锁定索引对应的已核验 arm64 基础镜像离线构建。临时 Dockerfile 的 FROM 指向本地缓存。导出 OCI manifest 为 `sha256:22e62431d4cabd381c8d9040ea20c7e7950a25db039a52fec55f26e8c835da26`。未验证 amd64 或发布仓库摘要。

## 复验与下一步

在 services/fc 运行 `pnpm typecheck`、`node --import tsx --test test/app-api/scoped-*.test.ts` 和 `pnpm test`。在隔离迁移库运行 services/supabase/tests/run.sh。投影专项为 app_api_scoped_projection.sql。控制器与模拟 Admin 回归在 scoped-controller.test.ts 和 scoped-kong.test.ts。联合演练额外以临时 harness 连接 SQL，使用专项初始化夹具及一次性合法加密材料，结束后回滚。两只临时数据库容器和插件测试容器已清理，保留本地镜像。

Task 6 跟进选择性撤出、未登记的外部写入和部分回执。真实联调前必须提供受信部署读回、签发证明及隔离代理传输，验证源站令牌持续刷新、密钥准入和常驻热加载。现有服务器未注入这些适配器，单独开启开关会被拒绝。
