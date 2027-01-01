# Apps Kong MVP

仅挂载在 Apps 专用 DB-less Kong 的 cloud-api-app-ingress 服务，运行在现有 pre-function 之后。路由固定 preserve_host=true、strip_path=false，禁用请求和响应缓冲。现有明确 Host 走旧链路时，Cloud API 必须已支持 X-Teamclu-Apps-Only。此标记仅限制回落，不提供身份。先发布兼容处理器，再发布插件。

- direct=false 保持旧代理。direct=true 时仅 direct_hosts 直连。all_apps=true 会扩大到所有非保留 App Host，需先完成隔离验收。无 Host 路由在灰度范围外返回 404。
- 每个普通直连请求调用一次 `http://app-gateway-auth.<namespace>.svc.cluster.local:9001/internal/app-gateway/authorize`。只传元数据。授权调用失败或响应不合法返回 503。登录、SDK、动作、回调和退出使用 Cloud API 原处理器。直连灰度范围内，原始路径中带百分号、点段、反斜杠、分号或重复斜杠的请求会被拒绝，查询串保留原始编码。灰度前核对实际 App 路径。
- 授权使用集群内 HTTP，依靠同命名空间 NetworkPolicy 限制调用方。会话凭证和 Origin JWT 明文传输，隔离未经验证时保持关闭。FC 原生代理必须设置 `KONG_NGINX_PROXY_PROXY_SSL_VERIFY=on`，让 Nginx 在启动时加载 CA。仅在 access 中调用 set_tls_verify(true) 会导致 502。通过 KONG_NGINX_PROXY_PROXY_SSL_TRUSTED_CERTIFICATE 信任系统 CA。检查镜像证书路径、私网 DNS 和出站范围，禁用自动重试。
- 仅在离线镜像或 Dev 使用测试。不要提交实际 Secret。网关默认访问日志保持关闭，检查错误日志脱敏。

CI 使用 test/dev-draft.yaml，来自 teamclu-k8s 9e2d242 的 drafts/apps-gateway-dev/kong.yaml。变更路由时同步更新测试样本，灰度前使用实际候选配置重跑。

从 services/kong-plugins/teamclu-app-gateway 运行下列命令。集成脚本使用已有 node:20-slim 和候选镜像，在 Docker 内部网络为模拟 FC 生成临时证书，使用模拟授权服务及 FC，结束后删除环境。参数为 teamclu-k8s 草稿配置路径。

```sh
lua test/gateway.lua
docker build --network=none -t teamclu-app-gateway:local .
test/integration.sh "$K8S_ROOT/drafts/apps-gateway-dev/kong.yaml" teamclu-app-gateway:local
```

集成测试覆盖受信 CA 但主机名不匹配的 FC 证书。Dev 验收还要覆盖长上传、慢客户端、SSE 首字节、重复写入、回调消费和实际 FC 签名。离线测试不替代这些验证。
