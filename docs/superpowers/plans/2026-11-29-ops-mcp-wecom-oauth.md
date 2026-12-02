# ops-mcp 企微登录与 Codex OAuth 实施计划

> 发布范围更新。按 [杭州 Prod 发布与验收](#杭州-prod-发布与验收) 直接接入生产只读账本。下文合成环境部署步骤为历史方案，合成数据仍用于本地验证。

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans or superpowers:subagent-driven-development after this plan is approved. Use verification-before-completion before reporting any acceptance result.

**目标**是在 `ops-mcp` 内完成企微身份验证和 Codex OAuth，再通过杭州隔离试运行验收两位维护者的实际权限。

**架构**是单一 HTTPS origin、`oidc-provider`、企微自建应用、短期 opaque token 和两套隔离合成 PostgreSQL 数据。

**设计**见 [ops-mcp 企微登录与 Codex OAuth 设计](../specs/2026-11-29-ops-mcp-wecom-oauth-design.md)。

## 现状与开工条件

- 分支为 `codex/shared-mcp-readonly`。已有未提交的 OAuth、WeCom、MCP 权限、测试与镜像工作流草稿保留。此前本地通过 10 项测试和一次性 PostgreSQL 权限检查，使用模拟企微回调和测试 OAuth 客户端。此次未重跑，也未验证真实桌面端、实际企微回调或镜像部署。
- 用户确认本计划后再动实现与部署。源码和 GitOps 按各自仓库的 PR 规则推进。TeamClu 源码分支推送和开 PR 仍遵循仓库要求的明确指令。
- 用户担任 `prod_ops` 验收人，其企微 UserID 待提供。另一位 `maintainer` 待确定。真实试运行需应用管理员核对可见范围只含两位测试维护者，由两人各自扫码。旧 Casdoor 本地配置仅作为历史记录。通过隔离 Secret 交付企微应用凭据、OAuth cookie 签名密钥、服务签名 JWK、两套数据库凭据及维护者策略。
- 使用 `isolated` 和 `restricted_test` 两套合成账本。试运行 Secret 只接受对应的 DB 地址。代码不得从旧 `OPS_MCP_PROD_DATABASE_URL` 自动回退。

## 实施顺序

### 1. 固化分支基线与 OAuth 边界

- [ ] 用 `git status --short` 和 `git diff --stat` 记录已有改动，核对未跟踪的源文件，按以下任务复用验证后的代码。将此前 Casdoor 文档标为历史方案，并更新现行服务 README。
- [ ] 在 `services/ops-mcp/src/wecom.ts` 固定企业微信网页登录和服务端换码地址。验证上游成功状态与成员 UserID，拒绝外部用户、重复回调、跨浏览器 state 和超时回调。错误响应与日志统一去掉上游 URL 和凭据。
- [ ] 在 `src/oauth.ts` 和 `src/oauth-state.ts` 确定 issuer、精确 MCP resource、官方 CIMD 允许名单、S256、授权码一次消费和短令牌。确认 SDK 对回调 Host、资源发现、令牌撤销、反向代理路径的行为。状态设置 TTL 和容量上限，单副本重启测试验证旧令牌失效。
- [ ] 在 `src/server.ts`、`src/policy.ts`、`src/tools.ts` 配置已启用的数据环境，共用 list/call 授权。校验策略中的单调 `authEpoch`，将其贯穿扫码会话、授权码和令牌。禁用时推进 epoch 并保留记录。恢复后同时拒绝旧令牌和撤权前建立的登录状态，要求重新扫码。验证原子策略更新与同一秒内撤权再恢复。确认所有 OAuth 回调和返回路径都匹配配置的 origin。
- [ ] 对 `test/auth.test.ts`、`test/server.test.ts` 和既有权限测试补上测试矩阵中草稿尚未覆盖的项。在镜像使用的 Node 24 运行 `npm ci && npm run build && npm run typecheck && npm test`，再运行 `bash test/ledger-acl.sh`。命令退出 0 才进入镜像检查。

### 2. 准备杭州隔离试运行

- [ ] 源码通过独立审查后，提交明确范围内的改动。检查 `services/ops-mcp/Dockerfile` 用锁文件构建，容器以非 root 用户运行。核对 `.github/workflows/prod-images.yml` 只对新的服务范围增加镜像，构建并记录 ACR VPC 镜像摘要及源码 SHA。
- [ ] k8s agent 准备 GitOps 改动，使用专用 Service、单副本、探针、资源限制、独立 Secret 和 NetworkPolicy。用专用的试运行命名空间或经评审等效隔离边界承载服务与合成 DB。给两套账本各写入可区分的合成文件名，验证连接不会串库。限制 DNS、合成数据库以及预先批准的企微和 Codex 元数据 HTTPS 出口。令牌、企微 code 和回调 query 不进入访问日志。
- [ ] k8s 与 domain agent 联合验证已确认的 `ops-mcp.teamclu.cn`在现有 ALB 的 TLS SNI 和对应 Kong 路由。先核对清单、路由和回退差异，按评审后的顺序建立 DNS、域名验证和 HTTPS 入口。用实际 Pod 验证出口 IP 和企微 API 连通性后，再由企微管理员配置可信域名和所需的可信 IP。需要验域文件时由管理员提供企微后台生成的文件。
- [ ] 仅部署已审查 revision。记录 GitOps SHA、Argo 观察到的 revision、运行镜像 digest、Pod 探针、HTTPS metadata 和无令牌请求被拒的证据。发布前准备针对这次试运行变更的回滚提交或明确的 revert 范围。

### 3. 验收并交付

- [ ] 两位测试维护者在日常使用的 Codex 桌面端分别扫码。先确认实际 CIMD、回调及 WeCom UserID 映射，再按下表测角色和数据范围。CLI 用于协议定位，不能代替桌面验收。
- [ ] 将实际结果按本地、镜像和真人三类追加到 `docs/testing/shared-ops-mcp-acceptance.md`。只保留状态、脱敏身份或请求 ID、环境、时间、版本和必要哈希。记录所有未通过项及复测条件。
- [ ] 合成试运行通过后，向用户交付证据并确认保留窗口或执行回滚。真实 Prod 数据接入单独规划，不凭此记录自动开放。

## 测试矩阵

| 验证项 | 方法 | 通过条件 |
| --- | --- | --- |
| OAuth 发现和登记 | 本地模拟客户端，再以 Codex 桌面走实际公开元数据 | challenge、issuer、资源路径、官方 CIMD 注册、精确回调规则和 S256 一致，浏览器交互 cookie 有签名且仅经 HTTPS 发送 |
| 绑定和重放 | 本地 HTTP 测试用错误 state、错浏览器、错误 verifier、重复或并发换码、错误 resource | 请求被拒，单一授权码至多签发一次，错误回调无法获得会话 |
| 企微身份 | 模拟企业成员、外部联系人和上游异常。真实账号各扫码一次 | 只有名单内企业成员获发令牌。回调失败可用脱敏日志定位 |
| 数据权限 | 两个角色分别列举和执行，直接提交受限环境或未知工具 | 普通维护者只能读 `isolated`，`prod_ops` 可读合成 `restricted_test`，拒绝时零数据库调用 |
| 令牌生命周期 | 先核对授权记录的资源受众、`ops:read`、有效期不超过 600 秒且未返回 refresh token。再用同一令牌测过期、撤销、降权、同秒禁用后恢复及 Pod 重启 | 撤销与移除在下一请求生效，恢复后旧令牌仍失效，降权只留下应有权限 |
| 数据库边界 | 运行一次性 PostgreSQL ACL 脚本，再从试运行 Pod 校验实际连接 | 仅专用角色能读允许列，写入和其他表被拒，测试服务不连接真实 Prod 数据库 |
| 数据泄漏 | 检查授权回调、网关拒绝和数据库异常对应的服务及网关日志 | 能匹配请求 ID，未发现 Secret、OAuth code、令牌、原始 query string 或返回行 |

## 暂停与回滚

- **停止条件**包括回调或受众不匹配、Codex 无法用批准的登记方式登录、未授权请求读到数据、撤权失效、出现凭据日志或网络范围异常。保留脱敏请求证据，停止新增测试登录。
- **先隔离入口。** 门禁失效时由 k8s agent 先封闭试运行路由或将工作负载降为零，再通过 GitOps 固化。验证现有令牌无法调用该 HTTPS 入口。若只是镜像问题且已有通过验收的试运行版本，可回滚到其已核验 digest。首次部署的回滚目标为移除该试运行的入口与工作负载。
- **撤回依赖。** domain agent 只撤回本轮新增 DNS 和验证文件，保留共享 ALB 与通配证书。管理员撤回专用测试应用在本轮增加的可信域名和 IP。关闭试运行 Secret 引用，按合成数据库保留约定回收凭据与数据。若发现凭据进入日志，单独轮换相关试运行凭据。
- **验证回滚。** 核对域名和路由状态、Argo 同步结果、Pod 状态和没有仍可用的 OAuth/MCP 路径，保留操作时间与对应 revision。

## 杭州 Prod 发布与验收

1. 提交源码 PR，包含生产配置校验、普通维护者拒绝访问生产、以及经 DBA 审阅的角色授权和 pgTAP。源码通过评审后构建 ACR 镜像，记录 SHA 与不可变摘要。
2. DBA 先交付独立的 `teamclu_mcp_reader` 登录和凭据，再通过杭州批准的 ACK `db-migrations` 发布角色授权。预检须确认执行账号具有账本所需的授权选项。确认连接身份、Pod 仅能访问指定 RDS 私网地址、两列读取以及其他业务表和写入路径的有效拒绝。工作负载持有自己的连接 Secret，配置 `OPS_MCP_PROD_DATABASE_URL`，用 RDS 私网主机名及 `sslmode=disable`。仅此数据库连接不加密，公网 OAuth 和 MCP 保持 HTTPS。生产与合成连接不能同时配置。
3. 在 `ops-mcp.teamclu.cn` 配置独立 Host 路由和只读策略。仅 `prod_ops` 可列出和调用生产工具。现有 WeCom 自建应用继续限制测试人员，保持已确认的企业身份映射。上线前需要用户的企微成员 UserID，另一位测试者可用普通维护者角色验证无生产权限。
4. 以生产 Pod 验证实际企微 API 出口，先验证指定 Host、证书链、OAuth 发现与匿名请求拒绝，再发布 DNS。企微管理员按实际出口配置可信 IP，按后台提示验证正式域名。使用真实 Codex 桌面端完成两种角色、撤权和固定查询验收。
5. 回滚时先关闭本次路由并停止 ops-mcp。撤回独立 Secret 和 DNS 变更，保留共享 ALB 与证书。若需撤销 reader 权限，通过同一生产数据库流程发布前向撤权，保留原迁移账本记录。
