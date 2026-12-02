# 杭州 Prod 业务日志搜索

`query_sls_logs` 让具备 `prod_ops` 的维护者通过 `ops-mcp` 搜索 TeamClu 生产业务服务和直接依赖的运行日志。首版返回原始日志内容。

## 首版范围

使用杭州 SLS 的 `teamclu-prod-logs-1664167993086068/application-stdout`。现有 LoongCollector 按 `teamclu-prod` 命名空间采集容器 stdout 和 stderr，保留期为 3 天。

按已部署的业务工作负载建立服务映射。覆盖 Cloud API、Model Gateway、Ops MCP、EMQX、Gitea、Registry、面向业务的 Kong 网关，以及 Supabase Auth、REST、Storage、Imgproxy、内部 Kong、Postgres Meta 和 Studio。Registry 条目覆盖 `registry` 和 `registry-pull` 两个部署。网关按容器名和 Pod 前缀区分。GitOps 中尚未纳入杭州 Prod Argo CD 的 Realtime、amuxd 草稿待实际启用后再加到工具目录。服务无匹配且 SLS 搜索完成时返回空结果。

首版范围限定为 TeamClu 自身的常驻生产业务服务和直接依赖。租户自行部署的 FC 应用日志继续通过现有应用日志接口按应用授权，从独立的 `app-logs` Logstore 查询。集群控制面日志和独立云资源的日志由各自的来源管理。

## 查询设计

MCP 工具接收服务、时间范围、可选 `search` 和返回条数。服务标识由服务端映射到采集标签。`search` 使用 SLS `content` 分词索引查关键词或多词文本。服务端按字面值转义搜索词，拒绝管道和控制字符，服务筛选始终生效。选择服务和时间即可浏览最近的日志。默认查最近 15 分钟、返回 50 条，最多 100 条，查询窗口限于最近 3 天。查询结果包含时间、服务、Pod、stdout/stderr 和原始内容。每个副本同一时间处理一次 SLS 查询。结果超过字节预算时保留能放下的最新完整条目，并标记 `truncated`。工具调用审计记录身份、服务、结果和返回量，审计省略搜索词和日志正文。

选择在 `ops-mcp` 直接使用 SLS 只读查询 API。现有 Logstore 已支持标签筛选，固定源和结构化参数可复用现有采集和授权。直接透传 SLS 查询语言会让调用方控制服务边界及查询成本。为每个服务另建 Logstore 会增加采集配置和维护量。Pod 使用专用 ACK RRSA 角色，RAM 权限限于目标 Logstore 的 `log:GetLogStoreLogs`。

## 验收

- 用既有 `ops-mcp` 日志验证服务筛选和 `search`，用 Cloud API 日志验证第二个服务的映射，检查返回字段和条数。
- 用同名容器的两个工作负载验证服务边界，验证关键词中的特殊字符不会改写筛选。
- 验证 `maintainer` 无法发现或直接调用工具，`prod_ops` 可以查询。验证无匹配记录、超过保留期和上游出错的响应行为。
- 验证上线后的 RRSA 只能读取目标 Logstore，并核对新工具的审计记录。

## 发布接入

代码默认隐藏该工具。完成以下接入并验证后，在 `ops-mcp` Deployment 设置 `OPS_MCP_SLS_ENABLED=true`。

1. 为 `teamclu-prod/ops-mcp` ServiceAccount 创建专用 RAM 角色。信任 ACK 的 OIDC issuer，将 subject 限定为 `system:serviceaccount:teamclu-prod:ops-mcp`，audience 限定为 `sts.aliyuncs.com`。只授予目标 Logstore 的 `log:GetLogStoreLogs`。
2. 在 Pod 投影只读 RRSA token，配置 `ALIBABA_CLOUD_ROLE_ARN`、`ALIBABA_CLOUD_OIDC_PROVIDER_ARN` 和 `ALIBABA_CLOUD_OIDC_TOKEN_FILE`。核对 Pod 可直连杭州内网 SLS 和 STS 端点。
3. 发布后按上述验收步骤查一次正常结果、一次关键词搜索及一次越权调用。停用工具时撤下 `OPS_MCP_SLS_ENABLED` 并滚动更新。
