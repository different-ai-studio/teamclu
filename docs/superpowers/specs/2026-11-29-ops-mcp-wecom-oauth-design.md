# ops-mcp 企微登录与 Codex OAuth 设计

状态为待审阅。本文取代 [11 月 28 日 Casdoor 方案](../../plans/2026-11-28-shared-ops-mcp.md) 的认证和试运行设计。当前工作区的实现草稿是实施计划的输入，验收结论以新测试为准。

## 目标与范围

在同一个 `ops-mcp` 进程提供 Codex OAuth 授权与只读 MCP。专用企业微信自建应用确认扫码人的企业身份，服务按维护者名单授权。首轮在杭州 Prod 基础设施部署独立的测试服务，连接两套合成账本。验收结论只覆盖这两套数据和试运行入口。真实 Prod 数据接入另行评审。

| 考虑过的方案 | 取舍 |
| --- | --- |
| 在 `ops-mcp` 使用 `oidc-provider` 并实现企微登录适配 | 采用。保留一个服务和 HTTPS origin，使用成熟库处理授权码、PKCE、客户端注册和令牌状态。TeamClu 负责企微回调、维护者策略、状态存储和版本升级。 |
| 由独立 IdP 处理 OAuth | 可以减少服务持有的身份职责，也引入独立部署和配置。此次已决定撤掉 Casdoor 依赖。 |
| 复用 TeamClu 产品登录或 Studio | 产品身份、Studio 权限和 MCP 维护者范围不同。沿用独立运维身份与专用只读角色。 |

## 身份与 OAuth

1. Codex 从 MCP 的 Bearer challenge 和受保护资源文档找到 OAuth issuer。单一 HTTPS origin 提供 OAuth 发现、授权和令牌端点。资源标识固定为 `https://<试运行域名>/mcp`。
2. 客户端注册首选 CIMD。只接受明确配置的官方 Codex metadata URL，核对客户端类型、回调和元数据获取行为。CLI 的 loopback 回调和桌面端可能不同，验收以实际使用的 Codex 桌面端为准。试运行关闭 DCR，实测显示桌面端需要其他方式时先记录证据，再决定是否增加。
3. 授权端点要求授权码流程和 S256 PKCE。服务把短期、单次使用的企微 state 与浏览器交互绑定。企微按专用自建应用确认成员，由服务交换回调 code。服务验证企业成员身份和维护者名单，将配置的 CorpID 和经企微返回的 UserID 组成内部账号标识 `wecom:<CorpID>:<UserID>`。
4. 签发最多十分钟有效的 opaque access token，绑定单一资源及 `ops:read`。首轮不签 refresh token，测试人员在到期后重新登录。每次 MCP 请求检查服务本地的令牌状态、受众和范围，再读取当前维护者策略。试运行使用单副本和有上限、可过期的进程内状态，进程重启会使已有登录令牌失效。多副本或跨重启会话是后续设计。
5. 维护者移除、降权和单令牌撤销分别处理。移除账号后，已有令牌下一次请求即被拒。维护者策略为每位账号保留单调递增的 `authEpoch`。撤权时推进 epoch 并保留禁用记录，重新启用沿用新 epoch。服务将扫码身份、授权码和令牌关联到同一 epoch，每个阶段都与最新策略比较。同一秒内撤权再恢复也要求重新扫码。降权后，已有令牌只能访问其仍获授权的环境。企微后台移出可见范围影响新登录，服务端移除维护者才是已有令牌的即时撤权操作。

## 数据、审计与试运行

- `maintainer` 只访问 `isolated`。 `prod_ops` 可额外访问 `restricted_test`，它也只包含合成数据。两套数据库使用分别配置的凭据和专用只读角色。列表和调用读同一授权规则，列表的环境枚举只展示当前身份可访问且实际配置的环境。
- 工具仅提供固定的迁移账本、允许查看的列和数据库健康。请求参数经过校验，拒绝请求不触碰数据库。审计记录时间、请求 ID、已验证的运维身份、工具、环境和结果。网关和服务日志都避免记录回调 query、Authorization、令牌、凭据或查询行。
- 候选域名 `ops-mcp-test.teamclu.cn`。域名 agent 已核对共享 ALB 的通配证书可覆盖候选域名，DNS 和路由尚未创建。企微后台最终确认可信域名与备案主体要求。如需验证文件，仅临时提供该应用要求的确切文件路径。可信 IP 使用实际 Pod 验证后的出口。
- 企微应用已创建，已有 CorpID、AgentID 和此前提供的测试凭据。部署凭据放到隔离服务的 Secret。真实扫码由两位维护者本人完成。杭州集群和 GitOps 交给 k8s agent，DNS 和证书交给 domain agent，infra agent 核对现有资源可否复用。

参考 [OpenAI MCP 认证](https://developers.openai.com/plugins/build/auth)、[Codex 公开客户端元数据](https://chatgpt.com/oauth/codex/client.json)、[腾讯企微信任设置](https://cloud.tencent.com/document/product/1831/138258) 和 [杭州发布流程](../../release/hangzhou-production.md)。
