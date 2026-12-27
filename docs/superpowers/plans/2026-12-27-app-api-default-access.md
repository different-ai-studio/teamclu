# 内部 API 默认开放与按需身份 Implementation Plan

> Stage 1B 已于 2026-12-27 在杭州 dev 单应用环境[正式结项](../../verification/app-api-default-access-hangzhou.md)。

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 新旧 FC App 首次保存同团队精确授权即可准备身份，凭据随所属管理员确认的部署生效。

**Architecture:** Cloud API 保存意图。数据库按真实团队、部署证明和当前权限产生可发布集合，Cloud API 直接更新 Kong 并核对回执。受限写入器只追加私钥。

**Tech Stack:** OpenAPI、Hono/TypeScript、PostgreSQL、pgTAP、ACK、Kong、杭州 FC。

**Spec:** [已确认修订](../specs/2026-12-27-app-api-default-access-design.md)

## Global Constraints

- 无团队或 App 名单，无申请。配置完备环境默认 registry 开启，显式关闭仍能撤回和查询。缺少部署绑定不写入。静态兼容只供显式旧部署迁移。
- 服务端按同环境、团队、有效关联和目标管理员鉴权。仅 /internal/api/v1/ 下方法和精确路径。默认零授权。无凭据日志、跨 App 部署或新增公网入口。
- 投射超时 180 秒，路由传播 60 秒；Kong 不重启。仅杭州 dev，QA 仅原团队 A/B/C 和获准新增的 D/E，保留 C 停用，不清空旧记录冒充新接入。禁止生产、香蕉和客户域名。
- F=services/fc/src/lib，L=F/app-api，T=services/fc/test/app-api，D=services/supabase。每步先跑新增负例确认失败，再实现并重跑。按任务路径提交，审查通过后集成。

## Review Focus

跨团队重放及批量混入、撤权后迟到证明、共享角色并发准备、第五目标续签饥饿、停用与回退残留。分别由任务 2、2、2、3、4 覆盖。

### 1. 管理契约与首用（接口负责人）
- [x] 在 docs/openapi/teamclu-api.v1.yaml 和 T/{stage-one-authorization,enrollment-contract,enrollment}.test.ts 锁定 PUT pending、GET 的 effectiveCallerAppIds 与 preparationState，区分等待密钥、部署、验证、发布、失败、停用和部分生效。缺旧字段不得推断已放行。
- [x] 改 F/routes/app-api-stage-one.ts、F/repository-contract.ts、F/supabase-repo/app-api-stage-one.ts、L/{stage-one,stage-one-types,enrollment-types}.ts。配置 StageOneManagementConfig 增加 defaultAccess?: boolean；新模式不接受外部传入团队。旧手工开通不能生成凭据。
- [x] 对接任务 2。仅启用 PUT 为每个 caller 提供 sealedCallerCandidate 候选密文，数据库只持久化缺失项。禁用、查询、越权不写凭据。测试脱敏和幂等。
- [x] 在 services/fc 跑 node --import tsx --test test/app-api/{stage-one-authorization,enrollment-contract,enrollment}.test.ts，全部通过再提交 feat(apps): prepare identities on route save。

### 2. 持久意图及部署生命周期（数据库负责人）
- [x] D/tests/app_api_default_access.sql 覆盖跨团队、非管理员、并发重放、无效版本、显式停用、第五提供方、迟到回执、按调用方撤回和正常换版。
- [x] D/migrations/20261227100000_app_api_default_access.sql 新增 service_role 专用 app_api_default_put_route，参数同 app_api_registry_put_route 前七项，改末两名单为 p_ciphertexts jsonb（按 UUID 索引）。app_api_default_list_routes 取 registry_list_routes 前三项。保持旧 RPC 空名单拒绝。默认模式其他 RPC 以 app_api_default_ 前缀替换 app_api_registry_ 或 app_api_，不传名单，按库中归属核验。
- [x] 有序锁内验证意图、版本、重放身份和当前关联，复用现有角色、密钥任务、部署回执与加密身份。禁用无副作用地撤回。撤销未开始且无依赖的任务，停用不自动解除。旧角色与有效发布升级后保留。
- [x] 发布源仅含当前可用子集，准备完成自动重算。GET 按已确认摘要和真实调用方回读，不能推断待发布成功。转团队、卸载、失效、恢复和旧 attempt 均覆盖。核对 RLS、最小授权及旧 RPC 兼容。
- [x] 独立 PG 空库和上一版升级各跑完整迁移链、pgTAP，核对无失败、无隔离；提交 feat(db): persist scoped grants and provision missing roles。

### 3. 动态发布与续签（网关代码负责人）
- [x] T/{kong-registry,kong-snapshot,provider-readiness,direct-kong-controller,direct-kong-runtime}.test.ts 增加无名单、多团队互隔离、错误绑定、第五目标和旧配置兼容测试。
- [x] L/{direct-kong-controller,direct-kong-runtime,kong-registry,kong-snapshot,provider-readiness}.ts 按 defaultAccess 选可信 registry 全量代，拒绝读回不一致和混入其他团队。移除四目标断言，分批就绪扫描和有界续签，失败隔离，超预算拒绝新增并告警。保留写入保护。
- [x] 验证在 60 秒 TTL 内全部刷新、撤回不续签、错误不扩大权限，跑以上测试后提交 feat(gateway): reconcile registered targets without QA lists。

### 4. 部署绑定、停用与集成（协调人）
- [x] T/stage-one-deployment.test.ts 覆盖新旧 App、错误环境、部署凭据不匹配、关闭与撤回。L/deploy-receipt.ts 和 F/app-platform/service/apps.ts 只注入归属当前 App 的已有身份。信任真实部署回执。
- [x] 明确停用顺序，阻止新授权，撤回有效意图、核对零生效及实际拒绝，再停写；重开需新授权。同步 L/README.md 与部署参考，避免断开控制器留下旧路由。
- [x] services/fc 下 node --import tsx --test test/app-api/*.test.ts 和 pnpm exec tsc --noEmit，核对跳过项、OpenAPI、写入器和 Docker Kong 实测。审查回归、修复后提交 test(apps): verify default access lifecycle。

### 5. 杭州 dev 与 QA（本地通过后执行）

[验收记录与限制](../../verification/app-api-default-access-hangzhou.md)。取消等待中授权在本地覆盖，dev 使用唯一首次 PUT。
- [x] 按 docs/release/hangzhou-dev.md 列明 SQL、镜像和 GitOps 依赖。k8s 负责人核验 teamclu-dev 单一 /32 私网出口对 D/E 的可达性、准入、Secret 容量及 Kong 64 KiB 令牌缓存、回退配置，DBA 复核迁移账本。先兼容迁移，再 Cloud API、写入器和动态配置。单一写入者。核对 Argo、就绪、镜像、写入权限与初始零授权。
- [x] QA 管理员保存 A→B，核对 PUT/GET、ACK、Admin、真实请求。普通成员、错误方法路径、缺凭据均拒绝。撤权后确认拒绝，复核零路由、无在途写。跨团队用本地隔离夹具。
- [x] 已单独获准新增同团队 D 调 E，首次 PUT 前确认两侧均无身份、凭据与路由。取样已有流量、Pod/worker 与 Secret 版本，验证无需第二次 PUT、部署与取消、无中断。恢复代码和禁用清单、注销、清理临时资源。故障先撤后退，不回放旧权限。记录 PR、SHA、代数和未验项到 docs/verification，交叉复核。

### 后续跨任务兼容验收（不作为当前单环境发布已完成项）

- [ ] A1 联合核对旧外键与初始 default 回填。按 P0 快照重建隔离夹具，3 条调用凭据、2 个 App、2 个网关，其中一个 App 关联两个网关，3 条路由均禁用。逐项比对 ID、网关、密钥指纹、部署回执及禁用状态。与本轮 D/E 增量分开计数。
- [ ] B1 以显式应用环境对测同团队跨环境正例和错误归属、跨网关、旧接口缺失应用环境负例。验证 Test 发布、回滚、卸载不影响 Prod，切换默认环境不转移授权。隔离完成前阻止接入第二环境。
- [ ] C2 验证目标环境管理员权限、变更单审批前不生效、拒绝及撤销后不重放，调用方部署仍按本方策略确认。
