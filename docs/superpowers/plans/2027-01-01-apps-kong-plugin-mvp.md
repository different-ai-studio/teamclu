# Apps Kong MVP 实施计划

执行依据：[设计及复审](../specs/2027-01-01-apps-kong-plugin-mvp-design.md)。以阶段为提交与撤销单位。任务分支 feat/apps-kong-plugin-mvp。离线起点 ba676fbe3，合入前需与远端 dev 对齐。所有开关默认关闭。

## A · Cloud API 决策核心（本批）

- [x] 在 docs/openapi/teamclu-api.v1.yaml 先声明内部 POST 契约，安全方案独立于用户 bearer。测试用例用 JSON Schema 校验。
- [x] services/fc/test/app-gateway-authorize.test.ts 先证明非法 Host、路径或多余字段在 lookup 前终止，未知域名返回 404，依赖失败返回 503，私网归属失败无凭证。执行 node --import tsx --test test/app-gateway-authorize.test.ts 并观察失败。
- [x] 在 services/fc/src/lib/app-gateway/authorize.ts 实现 authorizeAppRequest，复用现有 gate、appOrigins、私网验证和签发函数。只在 allow 中返回上游和最少身份信息，不能自行消费回调。保留现有 HTTP 入口行为。
- [x] 重跑上述用例和 apps-auth-gate、apps-origin-auth、apps-vanity，验证 OpenAPI、tsc 和 git diff --check。此阶段不注册可访问的端点。

验证记录：10 个授权决策测试；OpenAPI 3.1 使用 Ajv 2020 离线检查 allow、302、404 和多余字段，未验证 format。私网归属读取用测试替身，真实链路留待 Dev。

## B · 集群内传输（后续独立提交）

- [ ] 在 services/fc/src/server.ts 独立启动默认关闭的 TLS 监听，显式配置客户端 CA、命名空间和服务身份 SAN。仅接受固定内部路径、POST、JSON、限长输入。普通监听不可访问。缺配置拒绝启用。
- [ ] 用临时证书测试未认证、错误 SAN、跨环境、过期、超限、错误方法和成功决定。响应 no-store，日志不记录原始请求、查询、Cookie 和决定。复用 server 的 lookup 与角色依赖。
- [ ] 核实 Dev 证书来源及轮换、私网 DNS、FC 出站可限制范围。不可用则保留旧链路。

## C · Kong 插件（独立于网络发布）

- [ ] 在 services/kong/plugins/teamclu-app-gateway/ 新增 schema.lua 和 handler.lua，先为 access/header_filter 写 PDK 测试。插件静态配置固定内部服务、区域、超时、灰度 Host，禁止用户指定目标。
- [ ] 明确区分旧登录、回调、动作与普通流量。拒绝 internal 和平台保留 Host。绑定校验失败不得进入普通 API。校验同一 raw path/query，禁重试，设置 HTTPS、目标、Host、SNI，清理头部，处理续期、下载与流式响应。
- [ ] 以实际 Kong 镜像运行集成用例，覆盖错误证书、超时、匿名、重放、上传、下载、SSE、302、多 Cookie。对比现有代理，核实身份头和副作用次数。没有实测不得放量。

## D · GitOps 与验收（独立发布）

- [ ] teamclu-k8s 先更新 Dev 的镜像、NetworkPolicy、授权服务和 ci/validate.py，先测明确 Host。运行 python3 ci/validate.py 和 Kustomize 对照。测试插件未加载时拒绝未知 Host。
- [ ] 再单独启用 Dev ALB 兜底，验证保留 Host、绑定与解绑、权限撤销、吞吐及延迟，按设计矩阵记录证据。审批后再按相同顺序灰度 Prod。保留 #843 至验收完成。
- [ ] 回滚演练先恢复精确旧路由，再撤 ALB 兜底，最后撤插件和内部服务。不能自动重放已发送的业务写入。
