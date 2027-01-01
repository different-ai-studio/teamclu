# Apps 公网网关 MVP — Kong 直连私网 FC

2027-01-01 · 技术评审稿 · 杭州 Dev 验证，Prod 默认关闭

## 1. 决策与收益

对普通 App HTTP 请求，Kong 每次调用一次 Cloud API 获取授权决定，随后由 Kong 原生代理把请求交给指定 FC。上传、下载、HTML、静态文件和业务 API 的正文不经过 Cloud API。登录、回调、动作和未迁移的应用继续走原处理器。

目标是减少 Cloud API 转发字节和长连接占用。每个直连请求仍依赖 Cloud API、会话检查和域名查询。没有鉴权 QPS 或延迟下降的承诺。现有 Node 代理已流式处理正文，比较基线应使用实际资源占用。小请求可能因同步鉴权增加延迟。

仅增加一个 Lua 插件 teamclu-app-gateway、一个内部接口和必要的 GitOps 配置。无新数据库表、路由同步任务、Redis、授权缓存或证书控制器。保持 Kong DB-less、Admin API 关闭。仅接入已有有效证书、已验证的自定义域名。内网 App API 的 v2 签发契约及平台 Services Kong 不变。

## 2. 请求链路

```mermaid
sequenceDiagram
    participant B as Browser
    participant A as ALB 443
    participant K as Apps Kong
    participant C as Cloud API
    participant F as Private FC
    B->>A: HTTPS
    A->>K: 原始 Host 和请求
    alt 登录、动作或明确保留的旧链路
        K->>C: 原请求，仅一次
        C-->>K: 现有响应
    else 普通 App 请求
        K->>C: HTTP 9001 授权，仅元数据
        C->>C: 查绑定、鉴权、核验 FC 归属
        alt allow
            C-->>K: 目标、可信身份、短期 Origin JWT
            K->>F: HTTPS，原方法、路径、查询和正文
            F-->>K: 原响应流
        else respond
            C-->>K: 登录跳转、拒绝或错误
        end
    end
    K-->>A: 过滤响应头，追加续期 Cookie
    A-->>B: 返回结果
```

| 入口 | 处理 |
|---|---|
| 已有 API、MQTT、Studio、官网、Registry 等 | 保留原 ALB 规则。平台保留 Host 未命中原路径时在 Apps Kong 拒绝，禁止接管 |
| 登录域名 | 仅交现有登录服务。登录 Host 的未处理路径不得进入兜底转发 |
| App 的 /__teamclu/auth/callback、/__teamclu/auth/logout、/__teamclu/action 及子路径、/__teamclu/sdk.js | 复用现有判定及 Cloud API 处理器，包含一次性凭证消费。仅允许有效 App Host，未命中即结束 |
| /internal 及子路径 | 所有公网 Apps 路由在鉴权前拒绝，包括规范化后命中的路径 |
| 普通 App 请求 | 灰度范围内走 authorize。灰度外只保留已存在的显式旧路由。新兜底域名不得透传给通用 API |
| 未知、未验证、已解绑、环境不匹配 | 404，无 FC 请求。查询异常返回 503 |

**上线顺序与运行时路由分开。** 先在已有明确 Host 上验证直连。之后给 HTTPS 443 增加最低优先级的无 Host 前缀规则，转发到 app-external-gateway:8000。使用独立 Ingress，沿用 /status/ready:8100 健康检查。这里的默认转发描述的是匹配效果，不直接修改 Terraform 管理的监听器默认动作。Dev 必须验证 ACK 渲染及实际优先级。不能假定 Kong 的 paths=/ 总排在通配 Host 之后。所有可能命中兜底的路由共用同一分类逻辑，测试实际 router_flavor。

## 3. 内部授权契约

Kong 通过集群内 HTTP 调用 `POST http://app-gateway-auth.<namespace>.svc.cluster.local:9001/internal/app-gateway/authorize`。授权与普通 API 的 9000 端口隔离。专用 ClusterIP 和 NetworkPolicy 只允许同命名空间 Apps Kong Pod 访问。HTTP 不验证客户端身份，会话凭证和短期 Origin JWT 在这段链路上以明文传输。先核对策略并集、CNI 实际执行和 Pod 标签权限，验证其他 Pod 无法访问 Service 或 Pod IP。无法确保隔离时保持监听关闭。Kong 到 FC 仍使用 HTTPS 并验证主机名和证书链。

请求示意，所有凭证均为占位符。

```json
{
  "host": "fin.teamclu.cn",
  "method": "GET",
  "requestTarget": "/report?month=12",
  "requestId": "example-request",
  "appSession": "<optional-session>",
  "embedToken": "<optional-embed-token>"
}
```

- host 从受信入口的单一原始 Host 取得，统一小写、端口和尾点处理。拒绝歧义 Host、控制字符、非法路径和超限输入。外部协议固定为 HTTPS。覆盖客户端转发头。
- requestTarget 仅允许以单个 / 起始的原始路径及查询，保留重复参数和编码。授权与实际转发必须使用同一有效路径。对编码斜杠、点段或重复解码有歧义时拒绝。禁止传任意目标 URL。
- 仅提取 __teamclu_app_session 和受支持的 embed 凭证。用户业务 Authorization 和应用 Cookie 留在原请求。内部调用不携带业务正文。需要正文或一次性凭证的特殊请求在调用前分流。
- Cloud API 从上述字段构造等价请求，复用 lookup、isServable、applyAuthGate、环境及角色检查。按当前 infraProfile 计算区域，对私网触发器执行 privateFcTriggerUrl 和 verifyAppPrivateOrigin，核对函数与环境归属后再 signOriginToken。禁止根据后缀单独判定归属。保留现有 60 秒有效期及密钥轮换方式。密钥只留在 Cloud API。

成功处理决策统一返回 HTTP 200、JSON、Cache-Control: no-store。仅接受下列判别联合。内部调用本身失败时不得将内部响应直接返回浏览器。

```json
{
  "decision": "allow",
  "appId": "<uuid>",
  "environmentId": null,
  "originHost": "<trigger>.cn-hangzhou-vpc.fcapp.run",
  "originAuthorization": "Bearer <short-lived-token>",
  "identity": null,
  "renewalCookie": null
}
```

identity 为 null 或包含 userId、可选 email 和 orgId 的对象。沿用企业微信占位邮箱过滤规则。environmentId 在旧记录上允许 JSON null。renewalCookie 只允许平台会话 Cookie。禁止任意 header 映射。

```json
{
  "decision": "respond",
  "status": 302,
  "location": "https://login.apps.teamclu.cn/?app=...&r=..."
}
```

respond 仅传现有鉴权器产生的受限响应。跳转目标须为配置的登录域名（普通请求只允许跳往登录域名），保留原始回跳参数。首批错误决定仅包含 400、403、404 或 503，Kong 本地生成通用错误页。旧链路的多条 Set-Cookie 分别发送。禁止转发内部诊断信息。未识别的决定、字段缺失、授权连接失败、超时、非法域名或签名缺失均返回通用 503。鉴权请求不跟随重定向、不重试、不缓存。初始建议连接超时 300 ms、读取超时 2 s，按 Dev 实测调整。

## 4. Kong 插件和网络边界

| 阶段 | 行为 |
|---|---|
| schema.lua | 配置环境、允许的 FC 区域、固定授权服务、超时、灰度 Host 列表与开关。灰度名单仅用于发布，不维护日常域名映射 |
| access | 在现有 pre-function 清理后执行分类与内部调用，严格解析决定。只在 allow 时切换目标，按请求保存续期信息 |
| 原生代理 | 设置 HTTPS、目标主机与 443、Host 和 SNI。原方法、路径、查询、应用正文不改写。保留真实外部 X-Forwarded-Host 和 https |
| header_filter | 删除 Origin 凭证、版本和内部判定头。只移除值恰为 attachment 的 FC 强制下载头。保留带文件名的下载、业务 3xx、多条应用 Cookie，阻止 App 覆盖平台会话，再追加合法续期 Cookie |
| log | 记录请求 ID、决策、授权耗时、上游状态与字节数。禁止记录令牌、Cookie、查询串、身份字段、完整授权响应或正文 |

**目标限制。** 仅允许当前环境批准区域的原生私网触发器，单标签主机、固定 HTTPS 443、禁止 IP 字面量、用户信息、路径及自定义端口。用受控 DNS 和受限 VPC 出站共同约束解析结果。核验上游证书链与主机名。检查实际镜像的 PDK、TLS 信任链、解析及 SNI，禁止关掉证书校验。Kong 的 set_target 会跳过常规负载均衡和健康检查，显式禁用重试。FC 连接失败返回 502，超时 504。任何请求发往 FC 后均不自动重放或改走旧代理。

**头与 Cookie。** 清除用户提供的 TeamClu 身份、环境、Origin、内部控制、Cron、embed、X-Webauth-* 及逐跳头。只按可信结果重建身份和 X-Teamclu-Origin-Authorization，匿名请求不得注入身份。仅转发应用 Cookie。保留应用自己的 Authorization、Origin、Referer，并对齐 fillFetchMetadata。禁止将内部调用凭证传给 FC。对比现有代理的 strip、Cookie 和响应过滤行为，包括同名重复头。

**隔离。** 当前 Cloud API 对普通非平台域名查找失败会调用 next()。新授权处理器必须在应用边界结束，不能进入通用 API。特殊路径转旧处理器同样要限定为 Apps 请求，采用受信 Apps 入口的独立路由分支，绑定缺失直接拒绝。只允许旧链路处理明确的兼容请求，不能把授权错误解释为兼容请求。

**部署。** 使用固定版本的插件镜像，保留原 DB-less 配置，关闭 Admin API。当前生产 Apps Kong 出站只允许 DNS 和 Cloud API:9000。保留原链路，额外只放通授权服务和经核实的 FC 私网 HTTPS。普通 NetworkPolicy 不提供按域名动态授权，需在 Dev 确认可维护的私网地址范围或已有支持域名策略的出站设施。无法约束时暂停直连。不得放通任意外网 443。正文交给原生代理，禁止 Lua 读取业务 Body 或开启整包响应缓冲。验证流式上传、SSE、慢客户端和临时文件行为。

## 5. 渐进发布和回滚

1. **Dev 基线。** 固定现有镜像与配置，选一个公开 App 和一个需登录的测试 App。记录实际 TLS、Host、登录回跳、错误页、吞吐和 p95。确认凭证和私网策略可用。先验证长上传超过 JWT 有效期时 FC 的验签时点。
2. **先发布内部接口。** 关闭直连，原代理继续服务。对相同测试输入比较新旧授权判定，不镜像真实用户写请求，不重复消费回调凭证。
3. **Dev 单 Host 直连。** 先使用原有明确路由。支持已验证私网 FC 的普通 HTTP 请求。登录、动作、Cron、升级连接及未迁移类型保留旧链路。直连目标无法验证时拒绝。插件缺失或配置错误时不可让通用 Cloud API 接收兜底流量。
4. **Dev 默认转发。** 先部署 Kong 严格拒绝逻辑，再增加 ALB 兜底。用一个无静态规则、证书已覆盖的独立测试域名完成绑定、登录、解绑、换绑验证。给未知 Host 配置入口限流，监测随机 Host 引起的 DB 压力，复用现有负缓存。
5. **Prod 独立评审。** 按同一顺序分批放量。分别检查 alb-public、app-external-gateway、cloud-api 的 Argo 修订、健康状态及真实请求。保留 PR #843 的 fin.teamclu.cn 精确规则至新域名验证完成。先移除 Kong 精确匹配并验证，再移除 ALB 精确匹配并验证。自动同步顺序不可假设。
6. **回滚。** 发现跨应用访问、身份错误、内部路径可达或凭证泄漏立即停止放量。若精确规则已移除，先恢复受影响域名的安全精确规则和旧代理，再撤 ALB 兜底，确认生效后撤 Kong 兜底、插件和新增出站权限，最后移除内部接口。若无法安全恢复则先关闭受影响入口。新域名可能暂时不可用，可使用平台默认域名。禁止运行时自动降级重试。

## 6. 验收矩阵

| 场景 | 必须观测到的结果 |
|---|---|
| 公开、受限、失效会话、角色撤销、embed、多环境 | 新旧授权决定一致。拒绝时 FC 收到零次请求。跨环境不放行 |
| 登录、回调、退出、动作 | 登录后回原 Host，回调只消费一次，续期 Cookie 和业务 Cookie 共存 |
| 未绑定、解绑、换绑、未知 Host、平台保留域名 | 404 或原平台规则。无通用 API 回落。解绑后新请求不进入旧 App |
| 同名头、客户端身份头、保留路径、编码歧义 | 内部路径不可达，身份仅来自授权决定，原始应用凭证按约定保留 |
| 授权超时、无效响应、错误 FC 归属、错误 FC 证书 | 失败关闭。无上游误投、无凭证日志、无旧代理重放 |
| POST、文件上传、下载、Range、SSE、业务重定向 | 数据校验和一致，写入至多一次，首块实时可见，文件名与跳转保持 |
| 流量对照 | 同并发测小 GET、100 MiB 上传和下载。直连每次一次授权，Cloud API 字节不随正文线性增加。比较 p50/p95/p99、5xx、DB QPS、两侧 CPU/内存及临时磁盘 |
| 现有生产入口 | 默认域名和 fin 均到同一 App，平台服务与私有路径策略无回归。新域名绑定无需改 GitOps |

建议 Dev 放量门槛为所有权限用例通过、零重复写、相同负载下小请求 p95 增幅不超过 10% 且 5xx 增幅不超过 0.1 个百分点。数值为评审建议，尚无实测基线。任何隔离失败均优先于性能指标。上线前演练一次回滚。

## 7. 实施位置与评审依据

- TeamClu · [入口与现有代理](../../../services/fc/src/app.ts)、[域名查询与代理过滤](../../../services/fc/src/lib/apps-vanity.ts)、[用户鉴权](../../../services/fc/src/lib/apps-auth-gate.ts)、[私网归属](../../../services/fc/src/lib/provisioning/app-runtime-info.ts)、[Origin 签发](../../../services/fc/src/lib/apps-origin-auth.ts)。抽取共享授权决策逻辑，避免在 Lua 重写业务策略。
- TeamClu · [OpenAPI](../../openapi/teamclu-api.v1.yaml)、[内网 Kong 契约](../../specs/2026-12-28-app-api-kong-v2-contract.md)。新增内部接口测试、跨代理契约用例及插件集成测试。插件源码建议随 TeamClu 版本管理，镜像构建接入现有发布流程。
- teamclu-k8s · [Apps Kong](https://github.com/different-ai-studio/teamclu-k8s/tree/8914fe2a/gateway/app-external-gateway/prod)、[ALB](https://github.com/different-ai-studio/teamclu-k8s/tree/8914fe2a/component/alb-public)、ci/validate.py。同步调整严格路由断言及 NetworkPolicy 测试。
- Kong PDK · [set_target](https://developer.konghq.com/gateway/pdk/reference/kong.service/)、[Host 与 SNI](https://developer.konghq.com/gateway/pdk/reference/kong.service.request/)、[路由优先级](https://developer.konghq.com/gateway/routing/traditional/)。ACK · [ALB 规则顺序](https://www.alibabacloud.com/help/en/ack/ack-managed-and-ack-dedicated/user-guide/advanced-alb-ingress-configurations)。

文档基于本地 dev 快照 ba676fbe3，另核对 GitHub dev 238e76add 的入口与关键模块。本文只定义目标行为，未实施插件、接口、证书、网络变更或发布。

## 8. 2027-01-01 复审结论

- **P0 · 签发面隔离。** 公网 Hono 入口含通用 API 回落，禁止把可签发 Origin JWT 的处理器直接挂到此监听。内部 HTTP 监听依靠 NetworkPolicy 限制调用方，不信任来源 Header。
- **P0 · 路径一致性。** Kong 按原始请求目标校验，授权和代理使用相同路径字节。首批拒绝路径中的百分号编码、分号、反斜杠、点段、双斜线及 URL 解析改写。查询串允许合法编码和重复键。包含编码路径的应用在兼容性实测前不进灰度。不得因非法输入自动回退。
- **P0 · 禁止错发。** 仅当前有效 appOrigins 和受控私网触发器可签发。必须先检查用户权限及函数归属。现有 verifyAppPrivateOrigin 自带短期归属读回缓存，不能把它当授权缓存。解绑、角色撤销和会话校验仍逐请求执行。
- **P1 · 响应边界。** 首批 respond 只表达固定拒绝状态和登录跳转，不传任意 HTML、响应头或 Cookie。回调、退出、动作保留原链路，滑动续期仅经 allow.renewalCookie。拒绝页样式差异在灰度前验证。内部传输错误与 respond 拒绝分开统计。
- **P1 · 没有隐式旧入口。** 兜底不得指向插件未加载时仍能访问通用 API 的默认服务。插件可用性和关闭时拒绝未知 Host 都要有集成证明。
