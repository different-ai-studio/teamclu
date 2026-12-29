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

## Task 1 路由契约

- 编译器从受信环境快照读取授权及当前部署。路由键为 `gatewayEnvironmentId:targetAppEnvironmentId:METHOD:path`。Consumer 和调用环境不属于共享路由键。仅接受已发布精确操作，保留路径、路径别名和未授权操作均不能编译。
- 目标 Host 为目标环境 UUID 加已验证的私网后缀。测试限定 cn-hangzhou 和明确版本或别名。真实 FC 在服证据与限定版本的转换仍需在管理客户端接线时核实，不能用 LATEST 代替。
- F 目录为 `services/fc`。运行 `node --import tsx --test --test-concurrency=1 test/app-api/apig-routes.test.ts` 首次因编译器不存在失败，补齐后 6/6。既有 stage-one-authorization 18/18。类型检查通过。FC 全套首次受本机回环监听限制，在允许回环监听的本地环境重跑，3,970 通过、60 跳过、0 失败。跳过项不计作实测。

## Task 2 数据契约

本地 PG17.6，Lima 内一次性容器，网络关闭。使用仓库 `services/supabase/tests/run.sh` 执行 pgTAP。账本数字均为本地结果。

| 验证 | 结果 |
|---|---|
| 空库完整回放 | 至 20261231060600 共 331 份迁移，数据库全套 205 组通过，失败和隔离跳过均为零 |
| 旧库升级 | 先应用截至 20261231060400 的 329 份。在一次性空业务库中运行 `A1_DISPOSABLE_DATABASE=1 bash services/supabase/tests/app_api_apig_upgrade.sh`，加入两网关、禁用项及部署回执后连续应用新增两份迁移两次。8 张旧表摘要不变，未生成 APIG 任务 |
| 分离 owner | 在 20261231050000 后运行 app_api_b1_split_owner.sh，9 组通过。以 teamclu_migration_owner 应用新增两份 SQL，app_api_apig.sql 通过。测试库为模拟权限分配，不代表 dev 已具备权限 |
| 并发 | 在完成迁移的独立无业务数据测试库运行 app_api_apig_race.sh。两个会话竞争同一请求，仅一份身份、一个授权关系、一个 APIG 任务，零 Kong 任务 |
| 回执 | 使用合成在服记录和模拟网关读回。无部署交付证明不能领取授权任务。实测活跃租约不被抢占，在服变更后过期租约须更新证明，撤权使旧回执失效 |

### 交接

- 新增 app_api_apig_bindings 和 app_api_apig_reconcile 两份迁移。060500 与旧工作树未发布的 6B 草案同号，不得混合发布。正式发布前重新核对实际账本、文件名与跨 owner 的 EXECUTE、SELECT 和 RLS。
- `app_api_apig_grant` 复核服务端主体和唯一共同网关，原子写入身份、授权与任务。Kong 旧执行器会按整个网关废弃旧任务，故 APIG 使用单独任务表沿用租约语义，由 Cloud API 后续接管，无新增进程。旧凭据不作为 APIG Key 使用。
- 服务端确认交付后用 `app_api_apig_deployed` 绑定两端部署证据。执行方按 `app_api_apig_claim`、`app_api_apig_current`、`app_api_apig_finish` 领取、写前复核和读回确认。撤权复用 `app_api_revoke_environment_edge`，管理入口仍须校验目标 App 和环境。
- 本轮没有注册真实网关。Task 3–4 负责 OpenAPI 客户端、实际读回及未知写入恢复。Task 6 需接入真实部署与 B2 在服证据，原 B1 部署检查拒绝非 Kong 授权关系，接线前不得开放 APIG 流量。

### 评审修复与复验

当任一端下线再恢复到相同部署 ID 时，单看部署 ID 和绑定版本不能识别旧回执。复现时两条回归断言失败。修复后，受信部署观察方须传入核验时记录的两端 `api_serving_epoch`，重试不得重新取值替代原证据。九参 RPC 在锁内比对，新证据可用，旧证据被拒。最终 APIG pgTAP 60 项断言全过，分离 owner、双会话、完整空库 205 组和存量升级均已复跑通过。
