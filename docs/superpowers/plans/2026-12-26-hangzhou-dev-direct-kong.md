# 杭州 dev · Cloud API 直接管理 Kong 实施计划

> 2026-12-27 · [Stage 1A 已正式结项](../../verification/2026-12-27-app-api-stage-1a-closeout.md)。新 App 自动接入和新增密钥免重启见 [Stage 1B 实施计划](../../superpowers/plans/2026-12-27-app-api-stage-1b.md)。

> 按 superpowers:subagent-driven-development 分任务执行。每项先验证失败用例，再实施、复测、审查并独立提交。勾选仅表示已有可复查的验证记录。

**目标**　管理员通过现有授权 API 管理 A 到 B 的精确接口。由常驻 Cloud API 直接更新内网 Kong，真实 FC 调用随授权和撤权变化。

**架构**　Cloud API 使用平台 amux 中已有任务和回执，内置后台任务经私网 HTTP 8001 访问 Kong Admin。Kong 3.9.4 在同一 dev Platform DB 的独立 schema 中持久化。业务请求从 A 经私网 ALB 和 Kong 到 B。

**技术栈**　TypeScript、Hono、PostgreSQL、Kong、ACK、Argo CD、阿里云 FC。[原设计](../../specs/2026-11-02-app-gateway-fc-authorization-paths.md) · [杭州发布流程](../../release/hangzhou-dev.md)

## 范围和审查重点

仅杭州 dev，A 为 `2599f935-4f70-4090-9a2a-71fa42362699`，B 为 `3bfbd199-a447-4f56-888a-b5b838211225`。保留同团队、管理员、幂等键、乐观版本及精确 HTTP 方法和路径校验。独立 Publisher 和临时 QA 交接入口均关闭。香蕉和生产排除在本次发布之外。

逐项审查 PUBLIC 继承权限、管理口隔离与重定向、撤权撞上在途写入、两层 JWT 的密钥边界、代理缓存与回执时间差。每项均需有下列测试证据。

## 1. 数据库和角色

- [x] DBA 在 `services/supabase/tests/kong_app_internal.sql` 与隔离 PostgreSQL 演练脚本中先复现 schema 缺失。检查 dev 数据库 `teamclu_platform`、默认权限、角色继承、扩展和连接余量。
- [x] 在 dev 专用 DBA 流程预置 `kong_app_internal`、迁移角色 `kong_app_internal_migrator` 和运行角色 `kong_app_internal_runtime`。采用受审 SQL，业务 RPC 变更进入 `services/supabase/migrations/`。环境专属账号与密码由 dev 运维管理。Kong 自身表用固定镜像的 `kong migrations bootstrap` 初始化，已有库先执行 `kong migrations list`，遇到未知状态停止。
- [x] 在同库的空 schema 和已有业务数据副本上运行 `pg_prove` 及真实 Kong 启动、写入、重启读回。验证业务哨兵数据未改、运行角色无 DDL 权限、双向越权失败、PostgREST 未暴露网关表。记录权限和版本清单。

## 2. 管理客户端和写入互斥

- [x] 在 `services/fc/test/app-api/direct-kong-admin.test.ts` 写失败测试。覆盖非受信主机、错误协议、错误端口、302、越界分页、超时和 5xx。运行 `cd services/fc && node --import tsx --test test/app-api/direct-kong-admin.test.ts`。
- [x] 扩展 `services/fc/src/lib/app-api/kong-admin.ts`，保留回环适配器给隔离测试。新增固定私网 HTTP 8001 的客户端，复用所有权和读回规则。同步 `services/app-api-runtime` 生成契约并复跑上述用例。
- [x] 在 `services/fc/src/lib/app-api/direct-kong-controller.ts` 和 `services/fc/src/server.ts` 加入显式启用的进程内任务。直接调用现有 RPC 和 `buildPublisherSnapshot`，按环境唯一写入，逐次变更前核对版本。持久记录未确认写入，进程崩溃或写入结果不明时阻止自动接管，核实在途请求和实际配置后按最新代恢复。成功 ACK 丢失只重试同一回执。
- [x] 改写 #2716 的接线，白名单限制同时覆盖目标和调用方，在解密前过滤。禁止双写和独立发布接口。用 `test/app-api/direct-kong-controller.test.ts` 复现并验证并发抢占、旧代延迟写、失败退避、撤权、重启和默认关闭。执行 FC build、typecheck、定向测试及真实 Postgres Kong 集成测试。

## 3. FC 入口和凭据

- [x] 在 `services/fc/src/lib/app-api/` 复用部署回执、当前 attempt、FC 私有 trigger 所有权、签名公钥指纹。为新 dev 环境登记 A 持久凭据和 B 独立 v1 密钥，核对实际部署回执。旧不可恢复的 QA 密钥不得覆盖。
- [x] 先验证原生 HS256 缺失返回 FC 400、App RS256 缺失或错误返回 401。实现长期入口方案，优先使用受信 Cloud API 核验目标后签发并提前刷新短期源站令牌，网关侧覆盖来访者同名头。令牌不得写入 Kong 持久配置、日志或客户端。仅 Kong 挂载 B 私钥，通过签名挑战证明持钥。刷新失败时已有令牌可用至过期，最长 60 秒，缺失或过期时拒绝请求。
- [ ] 在 `services/fc/test/app-api/` 和 Kong 插件测试中覆盖伪造头、过期、错目标、私钥缺失和正常调用。平台主密钥留在 Cloud API。验收原有用户登录和公网内部路径拒绝。

## 4. 杭州 dev 部署

- [x] k8s 负责人在 `teamclu-k8s/gateway/apps-internal-kong/dev/` 和 Cloud API dev overlay 准备独立部署。配置 `KONG_PG_DATABASE=teamclu_platform`、`KONG_PG_SCHEMA=kong_app_internal`，仅挂载所需角色与密钥。Admin 由私有 ClusterIP 提供，NetworkPolicy 限 dev Cloud API，并从未授权 Pod 实测拒绝。核对镜像 digest、初始空路由。持久性通过隔离环境重启 Kong 读回验证，未重启共享 RDS。
- [x] 复用内网 ALB，专用 HTTP 18080 仅放行 dev FC 子网和精确目标 Host、内部路径前缀。核查监听冲突、默认拒绝、DNS、跨环境隔离及 ALB 到 Kong 的 HTTP 转发，保留既有 80/443 白名单。管理端口不接入 ALB。
- [x] 先验证数据库、镜像和入口依赖，再合入受审 dev 变更。核对迁移账本、Argo Synced/Healthy、Ready Pod digest、管理客户端身份及仅 A/B 白名单。启用进程内任务并验证初始空配置。记录各 PR 和部署版本。

## 5. QA 与回退

- [x] QA 从原 A 的 FC 进程调用 B。先观察 Kong 404，普通成员 PUT 403，管理员授权并重复同一幂等请求，核对一次发布、版本、哈希、回执时间和代理 200。确认 B 验签和 Basic 凭据移除。凭据缺失、错误为 401，方法和路径不匹配为 404。
- [x] 管理员撤权后核对更高版本和独立回执，同一路径连续三次网关 404，确认未到达 B。重启 Cloud API 后复测拒绝。记录回执与代理实际生效间隔，恢复 QA 应用和会话，保留常驻网关。
- [ ] 失败时先发布更高版本的空配置并实测拒绝。管理面不可用时先隔离 dev 专用代理入口，随后暂停写入、核实未决操作、回退 GitOps。保留数据库和审计。结果写入 `docs/verification/hangzhou-dev-direct-kong.md`。

[分项验证记录与未完成项](../../verification/hangzhou-dev-direct-kong.md)
