# App 公网入口与私网云原生 API 网关

## 当前架构基线

**2026-12-30 基线**　私网 Serverless APIG 使用 DNS 后端，通过 HTTPS 访问 App 唯一的 FC 私网 HTTP Trigger。杭州 dev 的内部 Kong 和密钥写入器已退役。APIG 尚未启用。平台 invoke 关闭。

### 调用与管理路径

```mermaid
flowchart LR
  U[公网用户] --> X[app-external-gateway]
  X -->|普通路径| L[Cloud API · 现有登录策略]
  X -->|内部路径| D[拒绝]
  L -->|HS256| T[FC 私网 HTTP Trigger]
  A[App A · Test] -->|私网 HTTP · X-API-Key| G[私网 Serverless APIG]
  G -->|精确授权 · DNS 后端 HTTPS 443 · 覆盖 Origin Key| T
  T -->|普通路径需 HS256| B[App B · Prod]
  T -->|内部路径豁免 HS256| V[App B 在业务逻辑前验证 Origin Key]
  V -->|通过| B
  M[管理员或获授权的 Agent] --> C[Cloud API · 授权管理]
  C <-->|RPC| P[(Platform DB · 授权、任务、回执)]
  C -.->|阿里云 OpenAPI 配置| G
```

- **公网业务**保留现有登录策略和普通路径的 HS256 验证，关闭 FC 默认公网 URL。公网默认域名和自定义域名都必须在登录跳转前拒绝内部命名空间。
- **内网业务**调用方直接访问私网 APIG。网关验证调用方环境的 Consumer 和路由授权，移除 API Key，覆盖 `X-TeamClu-Origin-Key`，保留业务 `Authorization`。提供方 App 自行验证 Origin Key，不能以来源 IP、Host 或调用方自报身份代替。平台只提供[开发规范](2026-12-30-internal-api-agent-spec.md)，不提供 SDK 或中间件。
- **管理面**由 Cloud API 复用现有 RPC 保存授权和持久任务，调用 APIG OpenAPI 管理配置。保留审计、部署回执、失败恢复和重新授权。无需新增数据库登录、直连、独立 Publisher、Key Writer 或 Attestor。

### 授权边界

| TeamClu 对象 | APIG 映射与约束 |
| --- | --- |
| 调用方应用环境 | 在网关上下文内独立的 Consumer。API Key 按需生成，通过调用方 App Secrets 交付，部署按调用方策略确认。 |
| 提供方应用环境 | 使用受信部署回读的 FC 私网域名和同一 HTTP Trigger。Origin Key 为该环境的系统 Secret，管理员只能查看状态和重置。 |
| 接口 | 按网关、目标环境、HTTP 方法和大小写敏感的精确路径区分。仅发布 `/internal/api/*` 下已登记的业务接口，版本号可选。查询参数不参与授权，不支持通配符授权。 |
| 授权 | Consumer 仅授权到指定路由。每个独立授权的方法和路径使用独立路由。启用消费者认证后才开放流量。撤权只移除对应关系，保留其他有效授权。 |

功能默认可用、默认零授权。提供方目标环境管理员决定授权。两端应用环境 ID 必须显式指定，核对 App 归属、同团队与唯一共同网关。允许 A.Test → B.Prod。新环境不继承凭据或授权，改名和切换默认环境不转移权限。受保护环境在审批接入前拒绝变更。

Cloud API 按最新意图对账，遇到超时先读回，再决定是否重试。旧任务不得恢复撤权。区分待部署、配置已确认与实际调用结果，接受短暂的最终一致性。检查连接和重新授权围绕 Consumer、凭据和有效路由进行，不能复活已撤销授权。

### 回源与切换条件

1. 仅在目标环境明确接入后对单 Trigger 配置 `/internal/api/*` 豁免。普通路径保持 HS256。App 必须保护整个内部命名空间。FC 保留出站 VPC 配置，不要求入站 VPC 绑定。
2. 调用方至网关的私网 HTTP 会明文传输凭据。网关回源使用 FC 托管证书与 HTTPS 443。隔离验证中错误 CA 或 SAN 仍可能成功，不能假设网关严格校验证书。禁止客户指定任意回源地址、重定向或 HTTP 降级。
3. 平台只验固定 `GET /internal/api/health` 的公网拒绝、缺少密钥、错误密钥和正确密钥。通过记录绑定环境、在服部署、密钥修订及规范版本。首次验收通过才可发布文档和新增授权。更新复验失败时提示风险，保留已有授权，暂停新增。具体业务接口由 Agent 自测。
4. 杭州 dev 兼容发布保持 APIG 关闭。启用前核对旧目录绑定、历史撤出证据、私网资源及真实公网阻断。禁止自动回退到原生 FC3 或已退役的 Kong。详见[验收记录](../verification/app-api-apig-dev.md)。

### 历史 PoC · 杭州 dev 原生 FC3 后端

以下结果仅适用于旧方案，不能作为 Serverless DNS 回源的验收证据。

测试使用私网 `apigw.dev.x1`、两只临时 FC、消费者 A/C 和两条精确路由。测试与 TeamClu 正式授权流程分开进行。

| 场景 | 实测结果 |
| --- | --- |
| 无 Trigger，或存在 HS256 Trigger，未限制入站 VPC | 原生 FC3 调用均成功。GET、POST、PUT、DELETE，路径、查询、请求头、中文 JSON、响应头和 200/201/400/404/500 均保留。 |
| 同一 A 依次只授权第二条、两条都授权、撤第二条 | 两条路由分别为 403/200、200/200、200/403。全部撤销后 401，未授权 C 为 401，未发布方法和路径为 404。 |
| 直接调用私网 Trigger | 无令牌或仅有 API Key 为 400，有效 HS256 为 200。未验证所有现有 App 的 RAM 权限。 |
| 两轮指定 VPC 绑定 | 均出现 FC 403 `Resource access is bound by VPC`。第二轮约 16 秒后首次观测拒绝，删除 Trigger 仍拒绝。两次解绑后约 22 秒和 38 秒首次观测恢复。采样时间不代表 SLA。 |
| 清理 | 临时网关、托管负载均衡、安全组、路由、策略、消费者、域名映射、后端服务和测试 FC 已清理。两个服务关联角色在依赖检查后删除并独立回读。 |

下文为历史方案，保留早期授权图和验收依据。

## 历史方案及背景

### 已取代的双 Kong 设计

```mermaid
flowchart LR
  U[公网用户] --> X[app-external-gateway]
  X -->|普通路径| L[现有登录门禁与源站保护]
  L -->|Cloud API · HS256| T[FC 私网 HTTP Trigger]
  T --> B[App B · Prod · FC]
  A[App A · Test · FC] -->|Basic Auth · 私网 HTTP 18080| ALB[内网 ALB]
  ALB -->|HTTP 8000| K[app-internal-gateway · Kong]
  K -->|RS256 · 内网 CNAME| F[App B 独立 FC 自定义域名]
  F -->|仅内部路径| B
  subgraph C[Cloud API]
    M[授权管理]
    D[内置 Kong Controller]
    W[内置密钥管理]
  end
  Admin[管理员或获授权的 Agent] --> M
  subgraph DB[Platform DB]
    P[(amux · 授权、任务、回执)]
    G[(kong_app_internal · 网关配置)]
  end
  M -->|RPC| P
  D <-->|RPC| P
  W <-->|RPC| P
  D -->|私网 Admin API · HTTP 8001| K
  W -->|GET / PATCH| S[Kong 专用 Secret]
  S -->|只读卷自动同步| K
  K <--> G
```

图中端口沿用杭州 dev。公网网关拒绝 `/internal/api/v1/**`，不签发内部调用 JWT。普通路径保留既有登录策略。内网调用的每次请求由 Kong 执行认证和 ACL，不经过 Cloud API。Admin API 仅允许 Cloud API 私网访问，不经业务 ALB，不使用 mTLS。

- **授权范围。** 功能默认可用、默认零授权。提供方目标环境管理员指定同团队的调用方与目标方，显式绑定两端 App 和不可变的应用环境 ID。平台解析唯一共同网关，网关环境 ID 与应用环境 ID 分开。允许 A.Test → B.Prod。新环境不继承凭据和授权，改名或切换默认环境不转移权限。受保护环境在接入配置审批前拒绝变更。
- **接口匹配。** 按目标环境、HTTP 方法和完整路径授权，查询参数不参与匹配。调用方 Basic Auth 凭据通过 App Secrets 交付。Kong 清理伪造身份头并剥离调用凭据，仅用目标环境的私钥签发短时 RS256 JWT。内网 Kong 不持有或刷新 HS256 令牌。保留 App 自选验签及未接入时的风险提示。
- **配置存储。** Cloud API 复用现有服务端 RPC，在同一事务保存授权决定和持久任务，无新增 Cloud API 数据库登录或 PostgreSQL 直连。Kong 使用 Platform DB 的独立 schema。Cloud API 只通过 Admin API 修改 Kong 配置。

### FC 双入口与私网限制

- 每个 App 使用独立内网自定义域名，按目标应用环境定位对应函数，不跨 App 共用。CNAME 指向 `<account_id>.<region_id>-internal.fc.aliyuncs.com`。域名只配置 `/internal/api/v1/*`，保留原路径，使用目标环境的 RS256 公钥验签。内网调用不依赖 HTTP Trigger。
- 目标函数绑定允许调用的 VPC（`VpcBinding`）。现有出站 `vpcConfig` 保留。入站绑定作用于整个函数，切换前须确认 Cloud API 和 Kong 都能从允许的 VPC 回源。同 VPC 内仍需 JWT 和网关授权。
- 公网业务经 Cloud API 使用 HS256 访问私网 HTTP Trigger，保持默认公网 URL 关闭。公网链路必须拒绝内部路径，HTTP Trigger 本身仍接受带有效 HS256 的内部路径请求。
- 杭州 dev 隔离实测中，仅配置内网 CNAME 时，携带有效 RS256 经公网 FC 入口仍返回 200。绑定指定 VPC 后公网返回 403，私网返回 200。未创建 HTTP Trigger 的 Web 函数也通过。测试使用 HTTP 和合成令牌，未覆盖真实 Kong、Cloud API 或 HTTPS 证书。

### 旧版授权与撤权何时生效

| 情况 | 约定 |
| --- | --- |
| 管理员批准 | 授权决定持久化后即可发布。允许请求先于界面状态更新成功，无需两阶段开路。首次凭据部署仍由各自应用环境按策略确认。 |
| 配置同步 | Kong 数据库模式使用原生缓存失效机制，设置 `KONG_DB_UPDATE_FREQUENCY=1`。接受秒级延迟，1 秒是轮询间隔，不是生效上限。 |
| 撤权 | 优先移除失效权限。以 Admin API 确认的配置结果记录管理状态，允许代理短暂使用旧缓存。无需逐副本证明或模拟业务请求。 |
| 失败或超时 | 按网关串行处理最新授权版本。使用稳定资源标识和接口支持的幂等操作。超时后读回实际配置，重试前核对最新意图。旧写入仍可能在途时保留保护和待确认状态，防止旧任务恢复已撤销授权。 |

### 密钥管理与恢复

Cloud API 按需生成 RSA 密钥对。其 Kubernetes 权限仅限指定命名空间中预建的 Kong 专用 Secret 的 `get` 和 `patch`。该权限能读取对象内全部私钥。更新使用 `resourceVersion` 防止并发覆盖。私钥只写入 Secret，提供方 App 部署验签公钥。Kubernetes 自动同步挂载文件，无需重启 Kong。首次同步可能晚于路由更新，缺钥时返回 503，文件就绪后恢复。

| 页面操作 | 行为 |
| --- | --- |
| 检查连接 | 按需核对应用环境、网关、Key ID 和公钥指纹。区分密钥缺失、指纹不符与读取失败。检查结果不代表每个副本均已同步。 |
| 重新授权 | 由目标环境管理员触发，重新发行密钥和 Key ID，更新关联、确认部署新公钥并更新 Kong 签名配置。只保留仍有效的授权，不复活撤权，不影响其他环境。等待部署、同步或失败时如实显示状态。 |

整个 Secret 对象丢失时由运维先恢复对象，再按需重新授权。Cloud API 不创建或删除 Secret。

### 与旧方案的关系

独立 Publisher、独立 Key Writer、Attestor、Relay、Scope 和 Metadata 服务均不属于当前架构。取消为它们专设的证明通道、签名报告、持续观察器、防重放账本及数据库身份。保留业务认证、部署回执、操作版本、审计和失败恢复。平台 invoke 保持关闭。本次不涉及香蕉部署。

历史依据见 [Stage 1A 结项](../verification/2026-12-27-app-api-stage-1a-closeout.md)、[Stage 1B 默认接入](../superpowers/specs/2026-12-27-app-api-default-access-design.md)和[杭州 dev 验收记录](../verification/hangzhou-dev-direct-kong.md)。下文保留原有时序图与历史决策，冲突处以文首当前架构基线为准。

> 2026-12-23：本文件从旧实施分支恢复，描述已讨论设计，不代表最新dev已实现或环境已部署。当时的[实施条件评估](../plans/2026-12-23-app-api-stage-one-readiness.md)仅供追溯。当前dev已存在Cloud API→FC的HS256源站JWT；“公网不签JWT”在本项目新能力中仅表示不签新增RS256内部调用JWT，不得据此删除既有源站防护。

保存本次讨论中的授权路径图，作为后续设计和实现的参考。这里描述的是目标方案；尚未部署的能力和待验证事项在文末列出。

2026-11-09 用户确认 `app-external-gateway` 为 MVP 必需组件，恢复双 Kong 设计。公网 App 统一经过公网 Kong 和 Cloud API 登录门禁，内网 App 调用经过独立的内网 Kong。此前单内网 Kong 和 FC 公网直连方案由本设计替代。当前 dev 环境的网络变更与验收仍已停止。

## Stage 1 范围修订 · 2026-12-04

用户选择先以两段认证建立调用链，并通过精确路由和调用方 ACL 保留逐接口授权。调用方在本节统一称为 App A，提供方称为 App B。下文历史图中的 A/B 名称按各图标注理解。

Stage 1 的配置入口是受信维护者管理的授权清单。每项记录调用方 App、目标 App、HTTP 方法、精确路径和启用状态。有权维护目标 App 接口的管理员配置允许的调用方，发布端核对当前权限及双方属于同一团队。调用方凭据的发放由调用方 App 的管理权限控制。这是本次采用的简化管理方式，后续产品可将同一清单接到申请审批流程。

| 环节 | Stage 1 行为 |
| --- | --- |
| A → 内网 Kong | 通过私网 HTTP 和内网 ALB 使用 A 的 Basic Auth 凭据认证，Consumer 的可信身份关联 A 及其团队 |
| 精确 Route + ACL | 匹配 B 的可信目标标识、HTTP 方法和完整路径，只放行该路由允许的 A；查询参数不参与授权，动态路径模板暂缓 |
| Kong → B | 认证与 ACL 成功后，用 B 专属密钥签发短时 JWT，清除伪造身份头，隐藏 A 的 Basic Auth 凭据，以 HTTPS 转发到 B 的受信 FC 私网入口 |
| B 的入口防护 | 在分发内部业务 handler 前检查签名、有效期、签发方及目标 B，调用方身份取自经验证 JWT 的 A 身份 |
| 管理与审计 | 保存授权清单变更、发布版本、相关副本生效结果和失败原因，凭据只经 App Secrets 交付 |
| 后续阶段 | 接口目录、OpenAPI 发现、申请、部分审批、邀请、Agent 管理工具和完整产品工作流按后文设计推进 |

接入 Kong 只建立调用方身份。每条业务路由同时配置精确匹配和 ACL，缺少允许名单时拒绝发布。不能仅凭 URL 匹配、客户端身份头、Host 中的团队名或 FC 私网域名授予权限。每请求的授权由 Kong 已发布配置执行。

```mermaid
flowchart LR
    A["App A<br/>App Secrets 中的凭据"] --> K["内网 Kong<br/>认证 A"]
    K --> R["目标 B + 方法 + 精确路径<br/>路由 ACL 检查 A"]
    R -->|允许| J["使用 B 专属密钥签发 JWT"]
    R -->|拒绝| D["403 或未匹配 404"]
    J --> B["App B 私网 FC<br/>路由前验签后执行接口"]
```

例如只允许 A 调用 B 的 `GET /internal/api/v1/orders`，则未认证请求返回 401，已认证但不在该接口名单中的调用方返回 403，错误方法、其他路径和未授权子路径返回 404。伪造入口头不能替代认证。允许名单通过后才生成新的 B 入口 JWT。

用户于 2026-12-04 确认 A 到内网 Kong 的 Stage 1 链路使用私网 HTTP。Basic Auth 凭据和这一跳的业务流量以未加密形式传输，访问范围由私网入口及网络规则限定。Kong 到 FC 的既有 HTTPS 回源及证书校验继续作为该段调用配置。私网 HTTPS 列入后续阶段。

### 配置发布与验收

- 清单变更先校验同团队、精确方法与路径、受信目标、公钥和签名私钥就绪，再由唯一发布者按版本发布到内网 Kong。管理入口可以复用受控管理调用或配置审查流程，无需先实现申请审批状态机。
- 只有相关网关副本确认当前版本后才标为生效。移除 A 的单条路由权限后，新请求须经同一 ACL 被拒；停用 A 的凭据撤回其网关接入；停用 B 则撤回 B 的业务路由。失败保留实际生效状态，重试不得覆盖更新的撤销。
- JWT 沿用 RS256、60 秒和每目标 App 独立密钥，保留可信调用方身份。已有 JWT 的有效期及重放边界仍存在，撤权验收分别记录网关拒绝新请求和已签发令牌的剩余窗口。
- 新增 B 的密钥使用既有目录或 Secret 的独立文件并动态发布路由，验证已有 App 调用持续成功、Kong 实例没有重启。Stage 1 不包含密钥轮换。
- 真实验收从 A 的 FC 发起并经过私网 Kong 到 B 的 FC，覆盖合法调用、无效凭据、未授权 App、跨团队配置拒绝、错误方法及路径、伪造身份头、缺失或错误 JWT、撤销及重新发布失败。B 在内部入口缺少有效 JWT 时不能执行内部 handler。

## 已确认的约束

- 创建两个独立的 Kong 实例：`app-external-gateway` 和 `app-internal-gateway`。
- App 间 API 调用仅支持同团队，API 调用入口仅在内网开放。
- Stage 1 由 TeamClu 受信发布端管理精确路由和调用方 ACL。接口登记、申请和审批属于后续阶段；授权变更重新发布配置。
- MVP 按目标 App、HTTP 方法和精确 URL 路径授权，不解析参数；支持调试调用以检查路由和授权。
- 调用方 App 使用 Basic Auth 凭据，保存在自身 App Secrets 中；接受凭据轮换时重新部署。
- FC 入口继续使用 JWT。优先评估 Apache-2.0 的 Optum `kong-upstream-jwt` 插件；若不能满足要求，允许基于它二次开发。
- Kubernetes 部署的 MVP 必须支持新增 App 和新增入口签名密钥时不重启 Kong、不触发 Kong Pod 滚动更新。密钥轮换仅保留设计，不纳入 MVP 实现。
- 内网 OpenAPI 统一使用 `/internal/api/v1/` 命名空间。FC 仅对此命名空间启用入口 JWT；普通公网访问不签发入口 JWT。
- 公网 App 域名复用现有完整 app_code，并采用部署环境已确认的 App 域名后缀。杭州 prod 的当前记录使用 `*.apps.teamclu.cn`；客户域名 `apps.mx5.cn` 只在客户环境单独发布时使用。
- 后续阶段的 Agent 能力包括开发、登记接口、申请授权和查阅同团队 OpenAPI。已发布文档团队可读及管理员申请审批规则见文末，Stage 1 的路由授权清单可以独立发布。

## 私网 App 调用路径

JWT 签发优先采用 Optum `kong-upstream-jwt`，在 Kong 进程内完成。先核对原版能力和兼容性，再针对不满足要求的部分二次开发；插件尚未完成部署验证。

```mermaid
flowchart TD
    TC["TeamClu<br/>登记 A 的接口<br/>批准同团队 B 调用"]
    CFG["生成 Kong 配置<br/>Consumer、凭据、Route、ACL"]
    TC -.配置发布.-> CFG

    B["B App<br/>从 App Secrets 读取 Basic Auth 凭据"]
    B -->|"私网 HTTP 请求：GET /internal/api/v1/orders"| AUTH

    subgraph K["app-internal-gateway · Kong"]
        AUTH["① Basic Auth<br/>验证凭据，识别 B App"]
        ROUTE["② Route + ACL<br/>目标 A + GET + /internal/api/v1/orders<br/>是否授权给 B"]
        SIGN["③ JWT 签发插件<br/>清理伪造身份头<br/>生成短时 FC 入口 JWT"]
        AUTH --> ROUTE --> SIGN
        AUTH -->|无效凭据| R401["拒绝：401"]
        ROUTE -->|未获授权| R403["拒绝：403"]
    end

    CFG -.下发.-> AUTH
    CFG -.下发.-> ROUTE

    SIGN -->|"移除 Basic Auth 凭据<br/>附加 X-TeamClu-Origin-Token"| FC

    FC["④ FC HTTP 入口<br/>用配置的公钥验证 JWT"]
    FC -->|验证通过| A["A App 函数<br/>处理业务请求"]
    FC -->|缺失、无效或过期| DENY["拒绝调用"]
```

上图表示逻辑检查顺序。Kong 实际先匹配 Route，再执行匹配范围内的插件；JWT 签发必须在身份认证与 ACL 检查通过后执行。清理来访者提供的身份头与入口令牌，必须发生在生成可信身份和签名之前。

| 判断 | 负责方 | 回答的问题 |
| --- | --- | --- |
| 调用方认证 | Kong Basic Auth | 调用者是不是 B App？ |
| 接口授权 | Kong Route + ACL | B 是否可以调用 A 的这个方法和 URL？ |
| FC 入口认证 | FC JWT | 请求是否持有受信入口签发的令牌？ |

B 的 Basic Auth 凭据与 FC 入口 JWT 是两份凭据。前者由 Kong 验证并在转发前移除；后者由受信入口临时签发，FC 保存验签公钥。调用方 App 不持有入口签名私钥。

私网入口不得将 App 身份解释为用户登录身份。来访者提供的 TeamClu 用户身份头、调用方身份头和入口令牌不得直接成为可信身份；调用方身份应来自 Kong 已认证的 Consumer。

## 默认拒绝和未授权路径

- 已匹配到接口 Route，但 B 不在允许名单中：ACL 返回 403，不执行 JWT 签发，不调用 FC。
- 未匹配到接口 Route：Kong 返回 404，不调用 FC。
- 路由使用 HTTP 方法与精确路径匹配，不能把 `/internal/api/v1/orders` 配置成意外覆盖 `/internal/api/v1/orders/admin` 的前缀授权。
- 私网网关不得存在不带授权检查、能够转发到 App 的通用兜底路由。

假设只授权 B 调用 `GET /internal/api/v1/orders`：

| 请求 | 结果 |
| --- | --- |
| `GET /internal/api/v1/orders` | 通过网关授权，继续 FC 入口验证 |
| `POST /internal/api/v1/orders` | 拒绝；匹配到未授权 Route 为 403，无匹配 Route 为 404 |
| `GET /internal/api/v1/orders/admin` | 拒绝；匹配到未授权 Route 为 403，无匹配 Route 为 404 |
| `GET /internal/api/v1/users` | 拒绝；匹配到未授权 Route 为 403，无匹配 Route 为 404 |

## 公网用户访问路径

```mermaid
flowchart LR
    U["用户浏览器"] --> E["app-external-gateway<br/>Kong"]
    E --> C["Cloud API<br/>验证 App 登录 Cookie<br/>检查用户访问权限<br/>重建可信用户身份头"]
    C --> F["FC HTTP 入口<br/>普通公网路径免入口 JWT"]
    F --> A["App 函数"]
```

公网流量先经过现有 Cloud API 登录门禁，再向目标 App 的 FC 入口发起请求。匿名访问仍按 App 已配置的访问策略处理。公网 Kong 和 Cloud API 都不签发 FC 入口 JWT；用户登录会话继续使用现有机制。公网入口拒绝 `/internal/api/v1` 和其子路径，Cloud API 代理也不得把来访者提供的 `X-TeamClu-Origin-Token` 透传给 FC。

## 内网接口命名空间与 FC 匹配规则

业务约定写作 `/internal/api/v1/**`，表示这一前缀下任意层级的接口，例如 `/internal/api/v1/orders`、`/internal/api/v1/orders/123/items`。

FC JWT 采用“黑名单模式”（阿里云术语：名单内路径要求鉴权，名单外免入口 JWT），配置两条规则：

| 规则 | 匹配方式 | 用途 |
| --- | --- | --- |
| `/internal/api/v1` | 精确匹配 | 保护没有末尾斜杠的命名空间根路径 |
| `/internal/api/v1/*` | 模糊匹配 | 保护末尾斜杠及任意层级子路径 |

FC 的模糊匹配使用末尾单个 `*`，不要把业务表述的 `**` 原样当成 FC 配置语法。JWT 规则按路径生效，该命名空间所有 HTTP 方法均需入口令牌；Kong 继续按 HTTP 方法和精确接口路径检查逐接口权限。签发和转发时保留该路径前缀，不能通过 strip/rewrite 把受保护路径改到免 JWT 的空间。

FC 原生 JWT 路径规则提供补充防护。实测发现部分路径变体可绕过规则，因此不能仅凭这两条配置认定内部接口已受保护。实际部署需检查默认触发器、自定义域名和其他可达入口，并验证 App 路由前验签及绕过场景。

验收包含根路径、末尾斜杠、多层路径、各 HTTP 方法、编码和路径规范化的一致性，以及公网入口拒绝该命名空间。普通公网路径的 FC 源站直连能否绕过 Cloud API 登录门禁，仍属于待解决的入口隔离问题；仅保护内网命名空间不能证明普通路径登录门禁无法绕过。

## 已有验证与待定事项

此前临时 FC 测试配置了全路径 JWT 鉴权：缺少令牌返回 400，无效令牌返回 401，有效令牌返回 200。函数读取到了入口 JWT 头、`Authorization`、自定义用户身份头和 Cookie，因此不得假设 FC 会隐藏入口令牌或清理伪造身份头。

以下事项尚未完成：

- 评估并验证已选定的优先方案 Optum `kong-upstream-jwt`。重点检查请求体读取与流式上传、按目标 App 隔离密钥缓存、密钥轮换、签发失败时拒绝转发，以及 Kong 版本兼容性；不满足要求时二次开发。
- 验证 FC 对整个 `/internal/api/v1/` 命名空间的路径 JWT 匹配和所有可达入口的一致性。
- 细化入口 JWT 的 claims、30–60 秒有效期、目标 App 隔离、密钥分发及轮换。不能仅依赖未验证的 FC `aud` 检查来实现跨 App 隔离。
- 验证 FC 私网入口和自定义域名的可达性限制。关闭默认公网 URL 不影响自定义域名，JWT 鉴权本身也不等于网络白名单。
- 完成端到端测试：未授权路径、伪造身份头、失效令牌、跨 App 令牌、撤权后的网关配置生效，以及尝试绕过 Kong 直连 FC。

## kong-upstream-jwt 源码差距评估

本轮评估固定在上游版本 1.4、提交 `2035ded48dffcb67f790f248d715b77b571ae873`，覆盖 `src/access.lua`、`src/schema.lua`、`src/handler.lua` 和 rockspec。结论来自源码审查，尚未完成 Kong 容器与 FC 的端到端兼容测试。

### 原版可直接配置或使用

| 能力 | 原版行为或配置 | 与需求的关系 |
| --- | --- | --- |
| 上游 JWT 请求头 | `header: X-TeamClu-Origin-Token` | 覆盖请求中的同名头，不占用业务 `Authorization` |
| JWT 前缀 | `include_credential_type: false` | 输出裸 JWT，FC 配置相同的读取规则 |
| 签名算法 | 固定 RS256 | 与 FC 支持的算法匹配，仍需实际联调 |
| 有效期 | 固定 60 秒 | 已满足当前 30–60 秒提议；只有需要可调 TTL 时才修改 |
| issuer 与 kid | `issuer`、`key_id` | 可配置独立入口签发方与密钥版本 |
| 密钥文件位置 | `private_key_location`、`public_key_location` | 原版需私钥和 DER 证书文件；不要复用网关 TLS 私钥 |
| 每请求签发 | Kong access 阶段本地签名，生成 `jti` | 不产生额外签发服务调用；`jti` 本身不防重放 |
| 插件顺序 | Basic Auth 1100 → ACL 950 → 本插件 900 | 原版优先级满足先认证、授权，后签发 |
| Consumer 信息 | 从 `kong.client.get_consumer()` 写入 `consumerid`、`consumername` | 不从来访者身份头取值；Consumer username 可由 TeamClu 设为 App ID |

### 使用 Kong 配置或平台开发配合

- Basic Auth 凭据验证、`hide_credentials: true`、逐接口 Route 与 ACL 使用现有 Kong 插件；无需在签发插件中重写授权逻辑。同团队约束由 TeamClu 在授权写入和配置生成时检查。
- 私网入口的用户身份头可通过 Request Transformer 配置移除。该插件优先级 801，晚于 JWT 签发；不得把新签发的入口 JWT 配进删除列表。若要写入新的可信身份头，应明确顺序并从已认证 Consumer 构建。
- FC 的内网命名空间 JWT 鉴权、自定义读取头、静态公钥 JWKS 由部署流程配置；上游插件不提供 JWKS 发布或 FC 配置同步。`kid` 要与部署到 FC 的 JWK 一致。
- 密钥文件分发由部署流程负责：更新已挂载的 Kubernetes Secret，通过运行时配置发布新增 App。密钥缓存按 App 和版本隔离；不能只覆盖原文件就假设缓存已刷新。密钥轮换不纳入 MVP。
- 原版不解决 FC 网络隔离、OpenAPI 登记、授权申请审批、配置生效确认或 Agent 工具接入；这些属于 TeamClu 和基础设施工作。

### 需要或建议二次开发

| 问题 | 源码证据与影响 | 建议处理 |
| --- | --- | --- |
| 不同 App 的密钥缓存混用 | 私钥缓存键恒为 `pkey`，证书恒为 `pubder`，且 `ttl=0`；不同配置没有独立缓存空间 | 按目标 App、密钥路径与版本隔离缓存。若落地每目标 App 独立密钥，这是必改项 |
| 环境变量覆盖配置密钥 | `KONG_SSL_CERT_KEY` / `KONG_SSL_CERT_DER` 优先于插件配置 | 明确插件配置优先，或删除该回退；避免全局 TLS 配置覆盖逐 App 密钥 |
| 无条件读取请求体 | 每次都调用 `ngx.req.read_body()`；只哈希内存中的 `get_body_data()`，没有读取落盘请求体 | FC 入口 JWT 不使用请求体校验，建议去掉 body hash。流式上传还需核对 Kong 自身缓冲配置 |
| 目标 App claims 不稳定 | `aud` 来自内部 `ngx.ctx.service.name`，无可配置目标 App；不能仅依赖 FC 未验证的 audience 检查 | 使用显式 `target_app_id` 或稳定 PDK，并按目标 App 隔离验签密钥；有需要时再加 team / caller claims |
| 无 Consumer 仍签发 | Consumer 不存在时只省略相关 claims，继续签名 | 私网模式增加必须有已认证且非匿名 Consumer 的检查；公网匿名 App 访问应保留独立处理方式 |
| 证书头与载荷冗余 | 强制附带 `x5c`，且其编码调用 JWT 的 base64url 函数；FC 的信任根是预配置 JWKS | 建议省略 `x5c`，仅使用 `alg`、`typ`、`kid`。不把请求自带的证书当作信任来源 |
| 异常处理与性能 | 缺钥/签名错误通常会抛异常并终止请求，原版并非显式静默放行；每请求重新解析 PEM | 增加明确的错误响应及不泄密日志，测试无上游调用；按 App / kid 缓存解析后的签名对象并压测 |

不需要为当前 MVP 开发动态查授权数据库、分布式 nonce 去重或业务 JWT 验证。这些能力不在本次已定的静态网关 ACL 与 FC 入口认证范围内。

### 已确定的 MVP 插件改动范围

MVP 优先保证运行中的 Kong 能加载新 App 的密钥；新增密钥无需重启、reload 进程或滚动更新 Pod。更新 Kong 实体配置仍然需要通过运行时管理接口发布。本节取代上表中尚未确定优先级的建议，仅确定设计范围，尚未实现。

| 优先级 | 改动 | MVP 明确行为 |
| --- | --- | --- |
| P0 | 隔离密钥缓存并支持运行时加载 | 用 `target_app_id + key_id + private_key_location` 组成独立缓存标识；新 App 第一次签发时加载新文件，已有 App 缓存不受影响。仅缓存成功加载的密钥，文件缺失或读取失败可在后续请求重试，不产生无限期失败缓存 |
| P0 | 显式私钥配置，简化为单个 PEM 文件 | `private_key_location`、`key_id`、新增的 `target_app_id` 必填；删除全局 `KONG_SSL_CERT_KEY` / `KONG_SSL_CERT_DER` 回退。删除 `public_key_location` 依赖与 `x5c` 生成；FC 从平台预配置的 JWKS 取验签公钥 |
| P0 | 明确失败时拒绝转发 | 缺失/不可读/无效私钥或签名失败时返回 503，不调用 FC，不使用来访者提供的入口 JWT，不回退到其他 App 的密钥；日志仅记录 App、kid 和错误类别，不记录密钥或令牌 |
| P1 | 移除请求体读取与哈希 | 删除 `ngx.req.read_body()`、`payloadhash` 和相关哈希依赖；插件签发 JWT 时不读取或修改业务请求体 |
| P1 | 使用可信且明确的目标与调用方 | `aud` 使用配置中的 `target_app_id`；保留已认证 Consumer 的 `consumerid`、`consumername`，约定 username 为调用方 App ID。当前 fork 用于私网 App 调用，缺失或匿名 Consumer 返回 401；不额外开发通用匿名签发模式 |

保留原版 RS256、固定 60 秒有效期、`jti`、priority 900、`issuer`、`header` 和 `include_credential_type`；部署设置入口头为 `X-TeamClu-Origin-Token`，关闭 Bearer 前缀。`issuer` 在部署配置中明确指定。目标隔离由每目标 App 的独立签名密钥与 FC JWKS 保障，不依赖未验证的 FC `aud` 检查。

实现主要涉及 `src/access.lua` 与 `src/schema.lua`；`handler.lua` 保留优先级，只在统一错误处理确有需要时修改。构建时固定上游基线和依赖兼容版本，新增针对上述行为的插件测试。首次安装 fork 代码需要部署网关镜像；无重启承诺针对安装完成后的新增 App / 密钥。

MVP 不实现密钥轮换、覆盖原路径后的自动刷新、旧密钥缓存失效和回收、双公钥过渡、KMS 接入、动态 JWKS 下载、TTL 可调、通用自定义 claims 或 nonce 去重。缓存解析后 RSA 对象属于可后置性能优化，不是新增 App 无重启的前提；容量按 MVP App 规模约束，Secret 接近上限前需另行设计。

### 配套平台工作与验收

无重启新增 App 不能只靠插件：TeamClu 需要更新已有 Secret，等待各副本文件可读且版本匹配，再配置 FC 公钥和运行时发布 Kong 的完整受保护路由配置。密钥就绪检查与多副本配置确认属于部署管理能力，不要求本插件额外实现一套对外管理 API。

Basic Auth、ACL、凭据隐藏、伪造用户身份头清理和同团队授权检查仍由现有 Kong 插件及 TeamClu 完成，不加入签发插件的授权逻辑。

首要验收场景：Kong 已在持续处理 App A 请求时，向已挂载 Secret 添加 App B 的密钥并发布配置；B 能完成 FC JWT 验签，A 继续正常工作，所有既有 Kong Pod UID、启动时间、进程启动时间及重启计数保持不变。文件暂未同步时 B 拒绝转发，文件到达后不重启即可恢复。

选定 Kong 版本后，MVP 应验证依赖模块、DB-less 部署模式（若采用）、Basic Auth + ACL 顺序、新增 App 密钥不重启、不同 App 密钥交错调用、无效密钥不调用上游、请求头覆盖、FC JWKS 验签与跨 App 令牌拒绝。轮换窗口验证留到后续轮换功能实施时。对上传验证请求体不被提前读取；仅删除插件的读取代码不能自动保证整个代理链路支持流式上传。

公网链路经过 Cloud API 现有登录门禁，普通公网路径不使用 FC 入口 JWT。签发插件仅用于私网 App 调用，Cloud API 不需要分发或加载入口签名私钥。

源码依据：[access.lua](https://github.com/Optum/kong-upstream-jwt/blob/2035ded48dffcb67f790f248d715b77b571ae873/src/access.lua)、[schema.lua](https://github.com/Optum/kong-upstream-jwt/blob/2035ded48dffcb67f790f248d715b77b571ae873/src/schema.lua)、[handler.lua](https://github.com/Optum/kong-upstream-jwt/blob/2035ded48dffcb67f790f248d715b77b571ae873/src/handler.lua)。

## 对齐 teamclu-arch 的部署选择

本轮读取了 teamclu-arch 聊天、11 月 30 日生产架构图配套说明，以及 12 月 3 日发布流程记录。生产部署主线是杭州 ACK，镜像经杭州 ACR 按 digest 交付，工作负载由 teamclu-k8s 和 Argo CD 管理。后续实施由对应 Kubernetes、基础设施、域名、镜像与数据库负责人执行。

公网生产 App 域名 `login.apps.teamclu.cn`、`*.apps.teamclu.cn` 经公网 ALB、App External Kong、Cloud API 和 FC 私网回源。用户登录策略与现有普通路径回源认证独立于本节的内网 JWT。此前 Cloudflare Proxied 记录及其深层 dev 域名属于当时环境证据，不能替代当前域名、ALB 与 TLS 部署记录。

生产架构保留独立 App Internal Kong，App 间精确授权的持续发布仍列为待验收。Kubernetes 部分已只读核对远端 teamclu-k8s main 提交 `c48e219fbd8551431414eb5749f8810de3f82601`，本地缓存较旧，以下以该远端版本为依据。

| 部署部分 | 选定方式及接入要求 |
| --- | --- |
| 公网 App External Kong | DB-less，GitOps 挂载静态声明配置，Admin API 关闭，承接公网 ALB 到 Cloud API 的转发 |
| 私网 App Internal Kong | Postgres 模式、expressions router，启用 kong-upstream-jwt。杭州 dev 复用 Platform DB 中独立的 Kong schema |
| 发布通路 | Cloud API 内置任务经受保护的 Admin API 管理 Consumer、凭据、Route、ACL 和 Plugin。按环境单写，按实体归属和稳定标识幂等更新 |
| 配置所有权 | Argo CD 维护 workload、入口和静态路由；动态 App 授权只由受信发布者维护。配置工具须限定实体归属，静态同步不得覆盖动态路由 |
| 内网入口与传输 | 当前 GitOps 为 `http://<目标主机>.apps-internal.teamclu.cn/internal/api/v1/...` → 内网 ALB 80 → 内网 Kong。ALB 做前缀转发，Kong 做目标、方法和精确路径及 ACL。用户于 2026-12-04 确认 Stage 1 使用私网 HTTP，私网 HTTPS、入口证书和 HTTPS 监听留到后续阶段。发布前验证实际 FC 调用方到内网 ALB 80 的连通性和鉴权 |
| 网络及签名材料 | 核对运行环境允许 Kong 访问 B 的私网 FC，核对 B 私钥与公钥已就绪。Secret 挂载声明和插件启用分别检查，只有真实签名及验签成功才通过 |

历史 DB-less Docker 样例用于验证数据面。Postgres 模式的 Stage 1 发布器不使用 DB-less `/config` 整包发布假设，decK 尚未被验证为生产持续发布器。11 月旧 dev Docker 及跨账号 VPC 排查不作为当前杭州环境的部署步骤。

远端清单依据为 [公网网关](https://github.com/different-ai-studio/teamclu-k8s/blob/c48e219fbd8551431414eb5749f8810de3f82601/gateway/app-external-gateway/prod/manifest.yaml)、[内网网关](https://github.com/different-ai-studio/teamclu-k8s/blob/c48e219fbd8551431414eb5749f8810de3f82601/gateway/apps-internal-kong/prod/manifest.yaml)、[内网 ALB](https://github.com/different-ai-studio/teamclu-k8s/blob/c48e219fbd8551431414eb5749f8810de3f82601/component/alb-internal/ingress.yaml)及[内网出站策略](https://github.com/different-ai-studio/teamclu-k8s/blob/c48e219fbd8551431414eb5749f8810de3f82601/gateway/apps-internal-kong/prod/network-policy.yaml)。本次未读回生产集群的实时同步和网络状态。

12 月 2 日杭州 dev 首期计划使用独立 dev 数据和身份，共享 ACK/VPC、负载均衡和 ACR，App 域名为 `*.apps.dev.teamclu.cn`。该首期范围明确把 App 间调用留到后续，Stage 1 内网授权需另行纳入环境发布范围。

核对资料位于原 checkout 的 `.archify/architecture-teamclu-hangzhou-20261105-121308/PROD-ARCHITECTURE-DELTA-2026-11-30.md`、同目录 `ARCHITECTURE-BASELINE.md` 及 `.archify/teamclu-dev-phase1-plan/2026-12-02-teamclu-dev-phase1.md`。这些记录区分已选拓扑、已观察部署与待验收能力，实施前按目标环境回读现状。

## Kubernetes 密钥分发与无重启新增 App

以下保留新增密钥和轮换的既有时序。密钥目录及无需重启的要求适用于 Stage 1，图中的配置发布步骤按上文已选 Postgres 实体发布方式接入。

### MVP 存储和加载方式

私网签发方在网关专用 namespace 中使用一个已有的、可更新的 Secret，例如 `app-internal-jwt-keys`。将整个 Secret 目录只读挂载到 Kong 容器 `/run/secrets/app-jwt/`；每个 Secret 数据项对应一个版本化文件，例如 `app-a-kid-v1.pem`。私钥只提供给私网 Kong；FC 配置公钥 JWKS，业务 App、公网 Kong 和 Cloud API 不持有入口签名私钥。

- 新增密钥时向同一个 Secret 增加数据项，不新增 Pod volume、不改 Pod 模板，也不通过修改 checksum 注解触发滚动更新。
- 挂载整个目录，不使用 `subPath`、环境变量或限定文件列表的 `items`。这样已有 Pod 可以接收 Secret 新增文件。Secret 不设置 `immutable: true`。
- Kubernetes 文件同步是最终一致的，Secret 更新成功不代表所有 Pod 已收到密钥。发布前要对所有将承载新路由的副本确认密钥版本已就绪。
- 密钥就绪检查是待实现的管理能力：验证文件可读、私钥可解析且对应预期公钥版本，只返回 App / kid / 状态；不能输出私钥或向业务 App 发起请求。多 worker 的加载行为也需验证。
- 插件使用 App ID、kid 和版本化文件路径隔离缓存，首次使用时按需加载；缺失或读取失败不得无限期缓存为失败，更不能回退到其他 App 的密钥。异常请求拒绝转发。
- Kong 实体配置通过运行时发布生效；DB-less 模式要同步每个副本，不能只修改启动时读取的 ConfigMap。通过受限管理通道发布完整的受保护路由配置，不能先暴露无 ACL 的临时路由。
- 新增或扩容的 Kong Pod 必须完成其活动配置所需密钥的就绪检查，才能承接对应流量。发布过程需处理副本集合变化，未确认就绪的副本不得承载新路由。

单个 Secret 上限为 1 MiB；这是 MVP 聚合存储的容量边界。接近限制前再设计分片或外部密钥分发，不能通过每个新 App 新加挂载来维持无重启的承诺。Secret 采用存储加密和最小权限访问。

### 新增 App 时序图（MVP 必须实现）

```mermaid
sequenceDiagram
    autonumber
    actor U as 用户或 Agent
    participant T as TeamClu 部署管理
    participant S as Kubernetes Secret
    participant K as Kong 各副本及签名插件
    participant F as 新 App A 的 FC 入口
    U->>T: 新建或首次部署 App A
    T->>T: 生成 A 的密钥对及 kid=v1
    T->>S: 向已有 Secret 添加 app-a-kid-v1.pem
    S-->>K: kubelet 异步同步新密钥文件
    T->>K: 检查所有相关副本的 A/v1 密钥就绪
    K-->>T: 文件可读、私钥可解析、公钥版本匹配
    T->>F: 配置 A/v1 公钥 JWKS 和内网命名空间 JWT 鉴权
    F-->>T: 配置成功
    alt 所有密钥副本与 FC 入口均就绪
        T->>K: 运行时发布 A 的 Service、受保护 Route、ACL 和签名配置
        K-->>T: 所有相关副本确认配置版本
        T->>T: 验证授权及 FC 验签链路
        T-->>U: App A 入口部署完成（调用仍需接口授权）
    else 文件同步或 FC 配置失败、超时
        T-->>U: 部署未完成，可重试；不发布新入口
        Note over T,K: 保留已有 App 的配置和密钥，不重启 Kong
    end
    Note over S,K: 全过程不修改 Pod 模板，不重启 Kong 或滚动更新 Pod
```

配置发布是多副本收敛过程，不声称全局原子切换。完整 Route、认证、ACL、签名配置必须一并发布；某个副本尚未收到新配置时应保持无路由拒绝。未收到全部确认前不将部署标为完成；重试不能清空已有 App 配置。新增 App 并不会自动授权其他 App 调用。

MVP 验收应记录新增前后的 Kong Pod UID、启动时间和重启计数，确认没有由新增密钥触发的重启；同时持续调用已有 App，验证其签名和访问不受影响。覆盖 Secret 延迟同步、副本增加、密钥读取失败和配置发布重试。

### 密钥轮换时序图（后续能力，MVP 不实现）

轮换设计沿用新文件、新 kid 和缓存隔离，避免覆盖已缓存的旧密钥。下图是正常轮换；密钥泄漏后的紧急撤销需要另行规定，不能沿用正常等待窗口。

```mermaid
sequenceDiagram
    autonumber
    participant T as TeamClu 密钥管理
    participant S as Kubernetes Secret
    participant K as Kong 各副本及签名插件
    participant F as App A 的 FC 入口
    T->>T: 生成 A 的 v2 密钥对及新 kid
    T->>S: 添加 app-a-kid-v2.pem，保留 v1
    S-->>K: kubelet 异步同步 v2 文件
    T->>K: 确认所有相关副本的 v2 密钥就绪
    K-->>T: v2 已就绪
    T->>F: JWKS 同时信任 v1 和 v2
    F-->>T: 新旧公钥配置生效
    T->>K: 运行时切换 A 的签名配置为 v2
    K-->>T: 各副本确认切换完成
    Note over K,F: 切换期间两种 kid 均可验证
    T->>T: 从最后一个旧签发方停止使用 v1 起等待令牌过期及允许的时间余量
    T->>F: 移除 v1 公钥，仅保留 v2
    F-->>T: v1 已不受信任
    T->>S: 清理 v1 私钥文件
    T->>K: 清理 v1 签名缓存
    Note over S,K: 正常轮换不重启 Kong；确认和清理机制后续实现
```

在所有副本切换确认前保持双公钥信任，不提前清理 v1。若切换失败，可在保留旧文件和公钥的窗口内回退配置。轮换控制器、双公钥切换编排和旧缓存清理均不属于 MVP；MVP 只需预留版本化路径与 kid。

参考：[Kubernetes Secret 更新与挂载](https://kubernetes.io/docs/concepts/configuration/secret/)、[Kong DB-less 运行时配置](https://developer.konghq.com/gateway/db-less-mode/)。

## 后续阶段的接口登记、发现与授权管理

本节已由用户确认：已发布文档团队可读、B 管理员申请、A 管理员批准。接口登记与审批属于 TeamClu 控制面，实际调用沿用前述 Kong 与 FC 路径；本节描述目标设计，尚未实现。

### 接口登记与发现

A App 仓库维护 OpenAPI 文件，用户或 Agent 将文档内容提交到 TeamClu，关联 App、代码提交和部署版本。登记采用以下流程：

| 阶段 | 行为 |
| --- | --- |
| 开发 | 编写 `/internal/api/v1/…` 接口及 OpenAPI |
| 草稿登记 | 上传文档内容，关联 App、代码及部署版本 |
| 校验预览 | 检查方法、路径、参数说明、重复接口，展示新增、变更及删除差异 |
| 发布 | A 管理员确认后，文档进入同团队接口目录 |
| 发现 | 按 App、接口名称、描述、方法搜索，读取输入输出和示例 |

文档发布不自动授权任何 App 调用。目录展示用途、输入输出、示例、提供方、部署状态，以及查看者指定的 B App 对应授权状态；允许查询 B 授权状态仍需相应 App 权限，不能因目录团队可读而公开管理记录。

MVP 以目标 App ID、HTTP 方法和精确路径识别接口；`operationId` 用于展示和代码生成，不作为权限依据。查询参数不参与接口授权。动态路径模板如 `/orders/{id}` 不自动转换为通配授权路由；发布校验明确提示当前不支持该接口形态，不能生成放宽的 ACL。

文档和接口变更规则：

- 新增接口需要单独申请，不继承已有授权。
- 修改 HTTP 方法或路径视为新接口；文案重命名不应误绑定其他接口。
- 删除或停用接口时停止发布其路由及对应授权，配置同步前不能提前显示完全停用。
- 相同 App、HTTP 方法和路径的接口更新后，已有授权继续保留，不因输入输出、用途或数据范围变化自动要求重新申请。平台展示差异与受影响调用方，提醒 Agent 和用户评估后果。
- 文档版本与部署状态分别展示，不能把“文档已发布”表示为“接口已在线”或“调用已授权”。

API 兼容性由应用代码负责。TeamClu 引导 Agent 在修改前读取当前已发布契约和调用方信息，尽量向下兼容至少一个已发布版本，保留旧字段和行为或提供迁移入口；修改后重新登记接口，说明变更、兼容策略和调用方需采取的行动。平台可以比较结构和文案，但不能据此证明语义兼容，也不替应用重写代码或以契约 hash 自动撤销已有调用权限。

申请保留当时的接口和文档快照用于审计，授权绑定接口身份，不绑定文档 hash。审批界面同时展示申请快照、当前已发布版本和变化；如果确认过程中版本改变，返回冲突要求重新读取预览，不强制 B 新建申请。新增方法/路径仍需新授权；删除后重建使用新接口身份，不自动恢复已经撤销的旧授权。

版本兼容引导不能引入未受 FC 保护的新命名空间。例如未来若使用 `/internal/api/v2/`，必须先同步入口保护规则；本 MVP 仍只允许登记 `/internal/api/v1/` 下的接口。

### 权限分工

沿用现有 App 的 `view / prompt / admin` 权限解析，不增加 Agent 自有的管理权限。App 创建者按现有机制解析为管理员。

| 操作 | 权限 |
| --- | --- |
| 搜索、读取已发布接口文档 | 当前团队成员 |
| 登记或修改 A 的草稿 | A 的 `prompt` 或 `admin` |
| 发布或停用 A 的接口 | A 的 `admin` |
| 代表 B 申请调用权限 | B 的 `admin` |
| 批准、拒绝或撤销 A 提供的接口授权 | A 的 `admin` |
| 放弃 B 已有调用权限 | B 的 `admin` |

文档目录只展示当前团队明确发布的文档；跨团队不能搜索或读取，所有写操作在 Cloud API 重新校验团队关系。草稿沿用提供方 App 的现有访问权限。个人可见 App 可以独立发布其接口文档，但发布确认必须明确告知“同团队成员及其 Agent 可读”，不能自动公开个人 App 草稿或其他信息。

文档查阅不包含源代码、业务数据、App Secrets、调用凭据或授权管理记录。文档内容是供 Agent 阅读的资料，不能替代用户指令或成为批准权限的依据。

### 申请与批准

```mermaid
sequenceDiagram
    participant B as B 管理员或其 Agent
    participant T as TeamClu
    participant A as A 管理员
    participant K as internal Kong
    B->>T: 查阅 A 的已发布接口
    B->>T: 选择具体接口，填写用途并申请
    T->>T: 检查同团队及 B 管理权限
    T->>A: 展示待审批申请
    A->>T: 批准全部、批准部分或拒绝
    T->>T: 保存具体接口授权和审计记录
    T->>K: 发布完整的受保护授权配置
    K-->>T: 各相关副本确认配置版本
    T-->>B: 授权已生效，可从 B 调用
```

申请记录 B App、A App、具体接口集合、调用用途、申请人和审批人。批准操作只允许选择申请中的接口，不能静默扩大范围；批准时重新检查双方同团队、接口仍有效、审批人仍有 A 的管理权限。申请方不需要获得 A 的管理权限，审批方也不因此获得 B 的管理权限。

A 管理员主动授权时：已有 B 的申请可直接批准；没有申请时先生成授权邀请，由 B 管理员接受。当前操作人同时是双方管理员时，可以一次完成双方授权确认。

申请处理状态和实际配置生效状态分别记录：

| 处理阶段 | 展示状态 |
| --- | --- |
| 等待 A 管理员决定 | 待审批 |
| A 拒绝 | 已拒绝 |
| 已批准，尚在同步网关 | 已批准，配置发布中 |
| 相关副本全部确认 | 已生效 |
| 配置发布失败 | 发布失败，可重试，同时展示当前实际生效状态 |
| 已发起撤销，尚在同步 | 撤销发布中 |
| 撤销配置全部确认 | 已撤销 |

批准不等于已生效，发起撤销不等于已经无法调用。配置发布失败不能抹掉当前实际权限；重试发布须与对应的授权版本关联，防止旧的批准任务覆盖后续撤销。TeamClu 明确展示最新期望状态、配置版本及实际生效进度。

部分批准的实现约定：一次审批结束整份申请，选择的接口项记为批准，其余项记为本次拒绝，B 可以再次申请；同时保存整体决定与逐项结果，避免未选项隐式保持可批准状态。

文档允许先发布、申请和审批，提供方尚未部署时显示“等待提供方部署”，不将该接口显示为可调用。App 已部署并不证明代码实现了某份文档，平台只展示登记引用的部署信息和已知部署状态；同路径更新或回滚时提示文档可能过期、兼容性风险及受影响调用方，不根据结构 diff 自动撤权。停用、删除接口和 App 仍按明确的路由撤回流程执行。

首次凭据发放已确认：平台自动生成 B 的 Basic Auth 凭据并写入 B 的 App Secrets，由 B 管理员确认后重部署 B；不自动发布 B 的新代码。平台保留已存在的 B 凭据，后续新增接口授权可复用，不为每项授权生成新的密码或要求重新部署。

调用方部署记录关联不含秘密的凭据版本，分别展示网关配置是否生效、B 是否已部署该凭据版本。网关已生效但 B 尚未部署时显示“等待调用方部署”；重部署失败保留该状态及错误，不声称端到端可调用。密码不返回到文档目录、Agent 工具或客户端读取接口。

### Agent 工具与身份边界

新增工具沿用现有 `manage_app*` 风格；以下名称与动作作为后续接口定义的基础：

| 工具 | 动作 |
| --- | --- |
| `manage_app_api` | 校验、登记草稿、查看差异、发布、停用 |
| `discover_app_api` | 搜索目录、读取文档、查看指定 B 的授权状态 |
| `manage_app_api_access` | 申请、查看申请、批准部分或全部、拒绝、撤销、查看生效状态 |

工具沿用桌面 loopback → Cloud API 链路，使用当前用户身份，由 Cloud API 检查团队和 App 权限；不从客户端直接访问数据库。传入的 `app_id` 只选择资源，不代表 Agent 获得操作该 App 的权限。工作区推断不能绕过权限检查，存在歧义时返回候选 App。

发布接口和扩大调用权限沿用现有原生确认机制。确认内容须展示提供方 App、调用方 App、具体 HTTP 方法与路径、调用用途和变更范围；不能只显示“允许 Agent 操作”。撤销和停用按现有权限变更流程呈现明确影响。

Agent 可以协助开发和登记接口、提交申请、审批或主动授权，但每项操作仍受上述当前用户权限和确认机制约束。读取文档不获取调用凭据；Agent 输出中不暴露 B 的 Basic Auth 密码或 FC 入口签名私钥。

### 调试调用

调试必须以 B 身份通过同一条 internal Kong 认证与 ACL 链路执行，不提供绕过授权的管理员测试通道。桌面 Agent 无法直接访问私网入口时，通过私网中的受控执行器发起；执行器加载 B 的凭据，Agent 只能选择已登记接口和填写参数，不能指定任意目标 URL，也不读取凭据。

调试权限固定为 B 的管理员，不能由文档可读权限推导。工具区分只读 `diagnose`（只检查状态，不执行接口）和实际 `invoke`；MVP 的实际调用在显示方法、路径、参数和可能影响后确认，不因方法为 GET 就假定没有副作用。调试结果区别展示未匹配路由、认证失败、接口未授权、配置尚未生效、FC 验签失败和业务响应；诊断不得返回内部密钥或完整入口令牌。

### 控制面记录与实现边界

建议持久化五类记录：文档版本、接口目录、访问申请、接口授权、配置发布与审计记录。记录关联稳定的 App 与接口身份，并保存操作者、审批范围、时间和对应配置版本。详细表结构与 Cloud API 路由在后续实现计划中定义。

所有业务读写经 TeamClu Cloud API；新增接口先写入 `docs/openapi/teamclu-api.v1.yaml`，再实现 repository contract、服务端路由、存储和客户端入口。Kong 接收生成的配置，不作为审批和审计数据的唯一存储。用户界面与 Agent 工具共享同一套服务端权限检查。

本节不要求私网 JWT 插件实现文档登记、审批、业务数据库查询或 Agent 工具；这些属于 TeamClu 控制面，与独立插件 task 的实现范围分开。

## 参考资料

- [Kong Basic Auth](https://developer.konghq.com/plugins/basic-auth/)
- [Kong ACL](https://developer.konghq.com/plugins/acl/)
- [Kong JWT 验证插件](https://developer.konghq.com/plugins/jwt/)：开源 Kong 可用，用于验证来访 JWT。
- [Kong JWT Signer](https://developer.konghq.com/plugins/jwt-signer/)：Enterprise 功能，用于签发或重新签署令牌。
- [Optum kong-upstream-jwt](https://github.com/Optum/kong-upstream-jwt)：优先评估的开源上游 JWT 签发方案，不满足要求时二次开发。
- [FC HTTP 触发器 JWT 鉴权](https://help.aliyun.com/en/functioncompute/configure-jwt-authentication-for-an-http-trigger)
