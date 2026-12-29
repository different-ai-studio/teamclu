# 私网 APIG 迁移核对记录

## 本地基线 · 2026-12-29

本轮范围为 Task 1–2。未读取在线业务数据或 Secret，未开通 APIG、修改 DNS、调用平台 invoke 或部署。以下是本地静态清单，不能据此切流。实际授权数量未知，不能按零条处理。

| 来源 | 版本及用途 |
| --- | --- |
| teamclu origin/dev | f170d7b0372c5ce0656d3a0a22cda2b876a08a3a，原有迁移至 20261231060400。旧 6B 工作树未合入 |
| teamclu-k8s 本地 origin/main | f65b07e694a22b33c7ab7f48e5e3c023923d83ed，teamclu-service/cloud-api/dev/app-api-registry.yaml 与 gateway/apps-internal-kong/dev |
| teamclu-image-mirrors-b1 本地 HEAD | 5ce6580106f0b0c91f918697660e93555df3a733，旧签名插件源码快照。未确认运行镜像由该提交构建 |
| GitOps 声明镜像 | teamclu-apps-internal-kong@sha256:43b56bbbb8a82a9e8eb83e11099732607465a04410eb6537116de555d54ca5eb，未核实实际 Pod |

## 按网关登记

本地杭州 dev 清单识别到网关环境 84e6a790-f9ff-47e5-926b-a7c977bd0b37，registry 模式、Stage One 与 direct Kong 开启。原内网 ALB HTTP 18080 的 qa-app-api.dev.teamclu.cn 及其通配子域转发到 Kong 8000，集群内管理端口 8001。不能据此认定新 APIG 的域名额度、私网解析或认证已生效。每个目标环境使用独立私网 Host，未验证配额或解析时不编译可用路由。

| 该网关的核对项 | 本地证据及上线前必须读取的字段 |
| --- | --- |
| 旧 App 级关系和禁用项 | app_api_stage_one_routes 按 environment_id 保留路由 ID、enabled 和 version，关联 route_callers、operation_routes。禁用或已退役项不恢复 |
| 环境级授权 | app_api_environment_edges 按 gateway_environment_id 保留两端环境 ID、operation_id、current_request、confirmed_request、revoked_at。没有确认回执不能推断已生效 |
| 在服版本 | app_environments.current_deployment_id 关联对应部署和 Release，核对环境、generation、制品与 FC 限定版本。不能用最近 attempt 代替 |
| Consumer 与密钥 | app_api_callers 按网关和 App 核对 ID 及部署修订，environment_identities 按环境和网关核对 reservation_id、secret_id、key_id、thumbprint 和状态。旧凭据不转换成 API Key |
| 在途工作 | app_api_jobs 的 ID、generation、state，环境操作、scoped key jobs、未知写入与未完成撤出逐项对账 |
| 旧运行依赖 | Kong 数据库、签名插件、origin token 刷新、key writer。Secret 引用为 dev-apps-internal-kong-db-runtime、dev-apps-internal-kong-db-migration、dev-apps-internal-kong-origin-keys、dev-app-api-key-writer-db |

其余网关及上述清单中的动态记录均未在线核实，全部排除在自动迁移外。杭州 dev 预检时以 Ops MCP 按网关只读补齐 ID、状态与指纹，对照 GitOps 和实际资源，不导出密文、令牌或私钥。旧清单关闭自动 prune，退役时应另查残留。历史上同一 App 曾关联两个网关，不能按 App 去重。
