# Apps Kong MVP 实施计划

执行依据：[设计及复审](../specs/2027-01-01-apps-kong-plugin-mvp-design.md)。以阶段为提交与撤销单位。任务分支 feat/apps-kong-plugin-mvp。离线起点 ba676fbe3，合入前需与远端 dev 对齐。所有开关默认关闭。

## A · Cloud API 决策核心（已实现）

- [x] 在 docs/openapi/teamclu-api.v1.yaml 先声明内部 POST 契约，安全方案独立于用户 bearer。测试用例用 JSON Schema 校验。
- [x] services/fc/test/app-gateway-authorize.test.ts 先证明非法 Host、路径或多余字段在 lookup 前终止，未知域名返回 404，依赖失败返回 503，私网归属失败无凭证。执行 node --import tsx --test test/app-gateway-authorize.test.ts 并观察失败。
- [x] 在 services/fc/src/lib/app-gateway/authorize.ts 实现 authorizeAppRequest，复用现有 gate、appOrigins、私网验证和签发函数。只在 allow 中返回上游和最少身份信息，不能自行消费回调。保留现有 HTTP 入口行为。
- [x] 重跑上述用例和 apps-auth-gate、apps-origin-auth、apps-vanity，验证 OpenAPI、tsc 和 git diff --check。此阶段不注册可访问的端点。

验证记录：10 个授权决策测试；OpenAPI 3.1 使用 Ajv 2020 离线检查 allow、302、404 和多余字段，未验证 format。私网归属读取用测试替身，真实链路留待 Dev。

## B · 集群内传输（代码已实现，Dev 待验收）

- [x] Cloud API 独立 HTTP 监听，默认关闭。仅在 `APPS_GATEWAY_AUTH_ENABLED=true` 时启用，`APPS_GATEWAY_AUTH_PORT` 默认 9001。公网 9000 拒绝此路径。
- [x] 内存双工流执行 HTTP 测试，覆盖端口冲突、公网隔离、错误方法、固定长度与分块超限、404 决定以及成功签发。私网归属使用替身。
- [x] 仅接受固定路径的 POST 和最多 32768 字节的未压缩 UTF-8 JSON。仅 HTTP 200 携带授权决定，响应 no-store。连接失败、超时、非 200 或无效决定均终止请求，禁止重试。
- [ ] 先验证 Dev 集群策略并集和 Pod 标签权限。会话凭证和 Origin JWT 明文传输，必须确认只有同命名空间 Apps Kong 能访问授权端口。另需验证 FC 私网 DNS 和出站范围。

## C · Kong 插件（代码已实现，镜像待验证）

- [x] 在 services/kong/plugins/teamclu-app-gateway/ 新增 schema.lua 和 handler.lua，先为 access/header_filter 写 PDK 测试。插件静态配置固定内部服务、区域、超时、灰度 Host，禁止用户指定目标。
- [x] 明确区分旧登录、回调、动作与普通流量。拒绝 internal 和平台保留 Host。绑定校验失败不得进入普通 API。校验同一 raw path/query，禁重试，设置 HTTPS、目标、Host、SNI，清理头部，处理续期、下载与流式响应。
- [ ] 以实际 Kong 镜像运行集成用例，覆盖错误 FC 证书、超时、匿名、重放、上传、下载、SSE、302、多 Cookie。对比现有代理，核实身份头和副作用次数。没有实测不得放量。

本地 Lua 5.4 运行 test/gateway.lua，64 个模拟场景通过。Cloud API 376 个相关测试及 TypeScript 检查通过。新增 X-Teamclu-Apps-Only 限制旧入口的回落，未匹配绑定不会进入普通 API。services/kong/test/integration.sh 及 fixture.mjs 已通过语法检查。当前无法连接 Docker daemon，未构建镜像，未验证实际 OpenResty、Kong、TLS、网络和流式行为。

## D · GitOps 与验收（草稿隔离，未发布）

- [x] teamclu-k8s 分支 feat/apps-kong-dev-draft 的 drafts/apps-gateway-dev 包含独立 ClusterIP、双向 9001 策略、现有明确 Host 灰度配置和离线检查。授权与直连关闭。当前基础镜像不能加载新插件，不可直接部署。Dev Cloud API 为单副本 Recreate，更新有中断窗口，发布前须确认中断窗口。
- [x] 离线基线 df8d056，网关 Dev 清单、配置、Kustomization、Argo 入口及 Dev App Ingress 已与 GitHub main 对照。Dev 网关、Prod 网关、Dev Cloud API、Dev 公网入口渲染未变。合入前两个仓库均须同步最新基线后复测。
- [ ] Dev、Prod 共用 teamclu-public。先确认隔离的验收入口和精确规则优先级，禁止向共享监听器同时添加两个环境的无 Host 规则。尚未获得真实集群证据，未放通 FC 443 或添加 ALB 兜底。

- [ ] teamclu-k8s 先更新 Dev 的镜像、NetworkPolicy、授权服务和 ci/validate.py，先测明确 Host。运行 python3 ci/validate.py 和 Kustomize 对照。测试插件未加载时拒绝未知 Host。
- [ ] 再单独启用 Dev ALB 兜底，验证保留 Host、绑定与解绑、权限撤销、吞吐及延迟，按设计矩阵记录证据。审批后再按相同顺序灰度 Prod。保留 #843 至验收完成。
- [ ] 回滚演练先恢复精确旧路由，再撤 ALB 兜底，最后撤插件和内部服务。不能自动重放已发送的业务写入。
