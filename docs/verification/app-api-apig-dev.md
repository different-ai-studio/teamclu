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

## Task 3–4 本地验收

本地代码截至 `5000c102f`。未发起云端调用、开通资源或部署。平台 invoke 保持关闭。以下使用合成 App 和模拟 APIG 管理面，不能据此开放流量。

### 接线与回执

- Cloud API 内的 `startAppApiControllers` 按网关环境区分 APIG 和原有 Kong，禁止同一环境双写和错误回退。未配置 `APP_API_APIG_CONFIG` 时不启动 APIG。新授权另需 `APP_API_APIG_ADMISSION_ENABLED=true`。关闭新授权时应保留原配置供撤权任务执行。
- 在 060500 的平台登记中固定网关环境、实例、账号、区域、APIG 环境和 HTTP API。JSON 配置使用 gatewayEnvironmentId、instanceId、accountId、region、environmentId、httpApiId，另需 privateSuffix、domainIds、privateDnsVerified、quotaVerified。实际 DNS、私网、配额与 RAM 仍需独立核验。不能只改配置接管另一个实例。
- 管理入口只传已核验用户，通过 `app_api_apig_manage` 在同一事务完成目标环境管理员检查和授权变更。复用服务端 RPC 客户端，无新增数据库登录或直连。旧 scoped 关系保留查询和撤权。新授权须有两端在服证据和调用凭据交付证明，等待部署时无云写入。
- `app_api_apig_next` 领取任务。控制器核对完整归属后，凭有效租约通过 `app_api_apig_material` 获取加密凭据及固定 FC 版本。写前调用 `app_api_apig_current`，管理面读回后才调用 `app_api_apig_finish`。撤权只移除指定 Consumer 关系，保留路由认证和共享对象。revocation_confirmed 表示管理面已确认规则不存在，未验证数据面已拒绝。
- 部分创建丢失回执时先核实归属，缺少登记 ID 和专属 TLS 证据时停止接管。运行中的授权被撤销时先撤规则，旧租约结束加 10 秒后复查，期间阻止同一关系重授。仅发生中断的关系在再次确认后每小时复核，遇到新的有效授权停止清理。该间隔是本地恢复策略，不能保证未知云写入立即收敛。

### 失败复现与回归

1. 真实 PG 联调暴露旧 gatewaysReady 依赖 Kong 的 provider enrollment。修复后仅由 APIG 两端 placement 和当前调用方绑定生成 apigReady。缺少有效部署回执仍不能发布。
2. 撤权首次读回过早允许重授、过期领取后重新排队或被其他实例接管并成功确认，均曾漏掉晚写。新增 pgTAP 先复现，修复后验证二次确认和后续复核。
3. 模拟授权写入后回执丢失，另一实例使用不同 APIG 环境或 HTTP API。修复后配置不符时不会访问云端或确认撤权，恢复原配置后可继续。
4. 隔离 PG17.6 以 service_role 执行具名 SQL RPC，用本地临时桥接脚本串联生产 makeB1GrantRepo、runApigOnce 和内存 APIG。实测未部署零写入，注入合成部署证据后授权写入丢失响应仍可读回确认，撤权后规则为零且队列空闲。未经过真实 PostgREST HTTP 或 FC。

### 本地验证结果

- services/fc 执行 npm test 共 4,011 通过，60 跳过，0 失败。跳过含本地 Supabase 不可用等条件测试。npm run typecheck 与 npm run build 通过。
- 最终空库完整回放 332 份迁移，pgTAP 206 组全部通过，0 隔离。旧库 329 → 332 及重复升级通过，八表摘要不变。分离 owner 的 B1 九组、APIG 两组及双会话并发通过。相同请求只形成一份身份、一个 APIG 任务，零 Kong 任务。
- 并行测试时旧 app_api_scoped_withdrawal.sql 曾失败一次，单独重跑全套通过，另连续复跑该组十次均通过。原因未定位，未修改旧测试。

### 下一步限制

Task 5 须实测认证策略传播、匿名拒绝、路由发布顺序、保留 Authorization 和移除 X-Api-Key。还需验证阿里云实际响应中的凭据掩码、策略格式、分页和 FC3 限定版本。Task 6 接入可信凭据部署与 FC 物理绑定 evidence.functionName、apigDeploymentId、apigQualifier。新迁移 060500–060700 仅在本地回放，正式发布仍需核对账本和角色权限。未清理现有线上 Kong 资源。

## Task 5 本地入口隔离

范围限于 Cloud API 请求处理和 Node 示例。测试使用本地请求、合成会话、模拟 RPC 和 FC 响应。未改动网关、FC 配置或任何环境开关。

### 入口契约

- 公网代理沿用 `app_api_internal_namespace_reserved`。存在提供方登记、签名密钥或历史发布时保留内部前缀。撤权及退役不释放已发布的前缀。未接入且未保留前缀的 App 仍可使用原有路径。新 App 在首次发布前须保持内部接口关闭。
- 公网登录门禁、用户身份和 HS256 回源只用于公网链路。Cloud API 必须在到达 FC 前阻止受保留的内部请求。登录态不能赋予内网权限。
- 示例保留 `createGuard` 的 RS256 契约。APIG 模式单独接入，先核验调用来源，再使用消费者名称。测试替身仅模拟独立来源证据，不表明 FC 运行时存在可用的每请求证明。依赖签名声明、无法确认调用来源的 App 保留旧入口。

### Task 9 真实环境待验

| 项目 | 放行前所需证据 |
| --- | --- |
| 来源和 RAM | 用隔离样例核对服务关联角色能调用指定 FC3 版本，普通 App 角色无权直接调用目标函数。核实真实运行时可用的受信来源证据。不能使用客户端可控请求头替代 |
| 凭据与身份 | 客户端自填的消费者标识被覆盖或拒绝，后端只看到实际授权的消费者。API Key 不到达 FC，业务 Authorization 原样保留 |
| 入口隔离 | 默认公网 URL 关闭，检查额外 Trigger 和域名。公网登录前后均不能进入内部处理器，私网 APIG 不使用公网 HS256。以请求结果和目标执行记录交叉确认 |
| 拒绝与撤权 | 在发布过程中、无凭据、错误凭据、未授权和撤销最后一条规则后验证目标未执行，同时核验兄弟授权仍可用 |

以上任一来源条件未证实，不能据此切换存量流量。未启用 FC 入站 VPC 绑定。

### 本地回归证据

首次运行新增入口测试时四项均失败。含分号参数的内部请求到达模拟 FC，公网普通页面也携带了请求方自填的消费者身份。修复位于 `services/fc/src/lib/apps-vanity.ts`，同时检查保留参数和移除参数的路径，处理移除后产生的连续分隔符。复审补测了先去参再解码的框架行为，复现参数含编码分隔符时仍会回源。修复后在每层解码前检查去参路径，保留原有三层解码上限。仅检查，不重写发往 FC 的业务路径。受保留 App 的公网请求剥离消费者标识，保留业务 Authorization 和业务 API Key。私网 APIG 的凭据移除由独立的 HeaderModify 策略负责。

| 本地检查 | 结果 |
| --- | --- |
| `services/fc/test/app-api/apig-ingress.test.ts` | 4/4。12 位 App code、历史 slug、自定义域名均覆盖公开页和登录态。未登录仍跳登录页，保留状态未知时拒绝。被拦请求零次到达模拟 FC。普通页面验证了实际生成的 HS256 签名和目标 |
| `node --test examples/internal-api/guard.test.mjs` | 新增两项先失败，允许本地回环后最终 10/10。覆盖旧签名、无独立证明、异常或异步回调、身份歧义、精确方法和路径、查询及保留探针 |
| FC 聚焦回归 | 170/170，包含入口、代理、回源、私网配置读回、平台 invoke 禁用和 APIG 客户端。计入全套，不重复累加 |
| FC 全套 | npm test 4,015 通过、60 跳过、0 失败。跳过项包括需要本地 Supabase 的集成测试，未计入通过。npm run typecheck 和 npm run build 通过 |

本轮未更改公网页面登录规则、回源签发、FC 触发器或数据库。上述响应和零转发断言来自本地 Cloud API，不代表真实网关已通过数据面验收。

## Task 6 本地凭据与部署生命周期

### 本地实现边界

Cloud API 复用服务端 RPC、现有 App Secrets 加密和 B2 部署流程。凭据限调用方环境及网关。部署变量 `TEAMCLU_INTERNAL_API_GATEWAYS` 仅向相应调用环境交付 Key、版本、指纹和目标主机。提供方无需签名私钥。管理接口、普通日志和旧 Kong 回读不返回 Key。未新增数据库登录、直连或常驻服务。

- 调用方环境管理员通过 `GET /v1/apps/{callerAppId}/environments/{callerAppEnvironmentId}/internal-api/reauthorize` 查看当前 reservationId、影响条数和状态。available 仅表示该凭据已交付。POST 同一路径提交 requestId 和 reservationId。业务授权仍由提供方管理。
- 请求换密钥后，在 APIG 停用旧 Consumer 并读回。该调用环境在此网关的所有现行调用都会中断。调用方确认部署新凭据，验证在服证据后才恢复仍有效的授权。单接口撤权保留共享 Consumer。撤出复查锁定原 Consumer 和被中断的任务。
- 正常卸载按操作与网关核对撤出。提供方即使没有密钥也要等待路由撤出。调用方须收到停用回执，待卸载成功后才退役凭据。未知部署结果继续保锁，可信的未写入失败可以结束。沿用现有部署写前回调和卸载入口，新增判断位于 scoped-finalize、B1 在服证据、APIG 控制器与数据库操作守卫。
- 提供方的不可变 FC 版本目前由运维在 `APP_API_APIG_VERSIONS` 中指定，例如 `[{"appId":"<应用 UUID>","appEnvironmentId":"<环境 UUID>","qualifier":"17"}]`。配置只提供查询线索。Cloud API 每 30 秒核验固定版本与在服部署、环境及制品。缺少证据时不激活，不使用 LATEST，也不自动创建 FC 版本。

### 尚待真实验证

杭州 dev 需核实固定版本查询的 ARN、制品与运行时变量，以及同一函数不同版本的 Service 能否并存。核对最小 RAM 权限含 `apig:UpdateConsumer` 和 `apig:UpdateHttpApiRoute`。真实数据面需分别用旧 Key、新 Key、已撤销接口和兄弟环境交叉验证，并检查切换期间的实际中断时间。无法确认归属或禁用结果时不得盲目重发。平台 invoke 保持关闭。

### 故障恢复与验证

重新授权和关联部署相互排斥。绑定修订变化或原管理员离任后，现任调用方环境管理员可以使用新 requestId 和原 reservationId 重新确认。只允许处理同一环境代次、网关、Secret 和 Consumer，重新检查禁用状态，拒绝原请求的旧回执。最后一条授权已经撤销时只退役，不再签发。

每条路由分别记录确认过的 Service 和版本。网关已切换、数据库回执丢失时，后续租约保留所有未确认的版本候选。回滚必须核实实际路由、函数版本和 TLS。仅在发布确认后清空未决记录。

| 本地验证 | 结果 |
| --- | --- |
| PostgreSQL 17.6 空库 | 334 份迁移，pgTAP 209 组通过，0 失败、0 隔离 |
| 已有库升级 | 从 329 份迁移追加 5 份并重复执行。8 张旧表快照一致，两个网关、禁用状态和回执保留，无自动发布任务 |
| 分离数据库角色 | B1 基线 9 组、APIG 5 组通过。两个并发授权请求只产生一个身份和一个 APIG 任务，Kong 任务为零 |
| 失败复现 | 先复现部署与轮换冲突、旧回执误用、旧 Consumer 丢失和复查代次错误。修复后再覆盖管理员接管、最后一条授权撤销、连续版本切换与回滚重试 |
| 本地联合测试 | Cloud API 仓储和控制器、真实 PostgreSQL RPC、B2 夹具与模拟 APIG。部署前无写入，规则写入响应丢失后回读成功，旧 Consumer 禁用，重部署后仅新 Key 启用，最终撤权且无待处理任务 |
| APIG 专项 | 77/77。包括新版本的 Service 已创建但 TLS 尚未配置时回滚和重试。无可核实的前驱时仍拒绝 |
| FC 全量 | 4,041 通过、0 失败、60 跳过。包含需要本地 Supabase 的跳过项。APIG 专项已计入。类型检查与构建通过 |

## Task 7 本地管理界面、Agent 与调用示例

### 操作与权限

- 在团队应用库打开「内部 API」，从「团队目录」进入接口详情，再打开「环境授权」。先选提供方环境，再选同团队调用方应用与环境。允许名称不同的环境配对。目标环境管理员确认后可授予或撤销当前方法及精确路径的访问权。
- 从「调用方凭据」选择调用方和环境。调用方环境管理员核对有效授权数和中断范围，再确认更换凭据。原审批失效时可重新确认。部署另行确认，不能通过换密钥增加授权。
- 「检查连接元数据」只读取当前选择对应的授权及配置回执。202 仅表示已受理。检查失败、明确拒绝、提交结果未知均不显示配置成功。后端没有独立持久化的 APIG 发布失败枚举，处理中不推断为终态。配置确认也不证明已能调用。
- Agent 先核对团队、两端应用和环境以及方法与路径。保留目录发现、校验、草稿、差异、申请及人工确认能力。旧命令不能代表多环境授权，Agent 不代签确认。独立 Agent 身份和混合身份均不能行使人工管理员权限。服务器按已验证的会话鉴权，不能区分使用同一人类会话的不同操作者。
- [调用示例](../../examples/internal-api/README.md#私网-apig-环境授权与调用) 从调用方部署变量选择唯一的目标主机和对应 Key，保留明确传入的业务 Authorization。示例使用私网 HTTP，凭据和业务数据以明文传输。HTTPS 需按实际监听显式选择。失败不切换网关、协议或凭据。

### 本地验收范围

本轮在独立 APIG 分支上以 6dacb8284 为起点。未部署、开通资源或启用平台 invoke。多环境 C1 在本轮开发期间进入本地 origin/dev，未合入此分支。发布前需基于最新 dev 重新核对 B1 在服证据、固定版本和 C1 切换回滚，并复验迁移顺序。

| 检查 | 结果 |
| --- | --- |
| 管理 API | 18/18 聚焦测试。新增授权读回最初返回 404，补齐后覆盖真实 Hono 路由、严格请求字段、匿名拒绝、响应投影和零业务调用 |
| FC 全量 | 4,044 通过、60 跳过、0 失败。包括依赖本地 Supabase 的跳过项。类型检查及构建通过 |
| 桌面与 Web | 106/106 聚焦测试。通过真实 React 应用库入口，模拟服务端响应。覆盖过期结果、非字符串状态、显式拒绝和不确定结果。TypeScript 和改动文件 ESLint 通过 |
| Agent | teamclu-apps 的 API 测试 7/7，amuxd 会话提示 12/12 |
| 调用示例 | 19/19。含本机回环、只向指定目标发送凭据、Authorization 透传、保留路径零请求及重定向拒绝。HTTPS 只验证选项 |
| OpenAPI | lint 通过，17 条警告。默认类型生成命令的 TypeScript factory 不可用，单次使用工作区 TypeScript 6.0.3 解析后成功生成，未修改依赖声明 |
| App 全量 | 818 个测试文件通过，1 个跳过。5,925 项通过、9 项跳过、0 失败。jsdom 未实现真实窗口聚焦和文档导航，未做真实桌面或浏览器走查 |
| PostgreSQL 17.6 | 335 份迁移从空库初始化，210 组 pgTAP 全部通过。已有库从 329 升级至 335，重复执行后 8 张旧表快照一致，保留双网关、禁用授权和部署回执。分离 owner 的 B1 9 组、APIG 6 组和并发授权通过。诊断 25 项包含不同团队、双重身份拒绝及单环境接口退役中的状态读回 |
| 本地联合检查 | 客户端 createInternalApi 经进程内 HTTP 适配调用真实 Hono 路由、仓储与隔离 PostgreSQL RPC。模拟身份、FC 部署材料和 APIG。覆盖零授权、受理、部署、发布回执丢失后读回、旧凭据停用、重新部署、撤权确认和空队列 |

### 发布前依赖

`20261231061000_app_api_apig_diagnostics.sql` 需要迁移角色已可读取 `amux.app_api_operations` 的 `id` 和 `app_id`。迁移预检这两列的权限，实际发布前还要以该角色核对 RLS 下的业务行可见性。只有隔离测试夹具模拟了两列读取权限和测试团队策略，未授予线上表权限。旧版单环境诊断使用受信操作归属，退役期间仍能查询。任一端转入多环境后拒绝旧诊断。跨团队的有效和无效环境组合均返回同一种拒绝。
