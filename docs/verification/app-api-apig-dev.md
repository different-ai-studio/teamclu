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

## Task 8 本地集成与杭州 dev 发布准备

本轮只在本地合并 `origin/dev` 的 `725289818`（C1，#2822），合并提交 `c8c41d82f`。未发布或创建云资源。此前段落的 060500–061000 只描述历史草稿。合入 dev #2819 后，六份未上线文件由 08 段顺延至动态 UI 迁移之后（仅文件名变更），按下表发布，不携带旧编号，也不改已入账文件。

| Platform DB 新文件 | 发布前核对 |
| --- | --- |
| 20261231090000_app_api_apig_bindings.sql | 旧入口清单、C1 互斥、双端授权与凭据 |
| 20261231090100_app_api_apig_reconcile.sql | 租约、旧入口拒绝证据、撤权与迟到回执 |
| 20261231090200_app_api_apig_management.sql | 管理 RPC、撤权进度和 B1 兼容路径 |
| 20261231090300_app_api_apig_lifecycle.sql | B1 函数原属主、部署回执表变更及不可变版本 |
| 20261231090400_app_api_apig_retirement.sql | 卸载、退役与重新发行时复核旧入口 |
| 20261231090500_app_api_apig_diagnostics.sql | 诊断权限及跨团队隔离 |

### 集成边界与故障验证

- C1 的 FC 版本接管、发布与回滚在 App 级别排斥网关绑定。首次回归发现接管中调用方和已切换的目标均能获授权。现在在授权事务内持锁检查两端 App 的 FC 状态，任一环境已进入 adopting 或 stable 均返回冲突，不发放凭据。其他 App 使用 APIG 时，C1 版本部署及重试仍走原链路。试点必须选未被 C1 接管的独立样例。本轮不支持同一 App 同时使用两套发布机制。
- 在 Hono 真实路由、PG17 具名 RPC 与模拟 APIG 之间，模拟凭据部署及版本回执。授权规则落地后、返回前强制结束执行写入的子进程，重建 Hono 和控制器。租约存续期间拒绝抢占。测试只把数据库租约提前到期，等待真实轮询及撤权复核。重启后无重复写入，撤权完成后规则消失、无待领任务。未重启真实服务 Pod，未经过真实 PostgREST、FC 或 APIG。
- 在迁移中和切换后分别撤权再回滚。先移除 APIG 规则，再按团队、双方 App 与环境、方法和精确路径核对旧入口。退役后重建的操作 ID 不能掩盖旧路由。旧 Kong 代次变化使原拒绝回执失效，状态回到撤权中，阻止重授及使用过期证明退役凭据。回滚不恢复已撤意图。旧 B1 有发布尝试但缺少网关观测、旧 App 级映射不明或拒绝证据缺失时，保留待核对状态并由运维核实，禁止跨网关盲删。
- 新网关的确认来自管理面读回，真实请求拒绝、传播延迟和跨网关数据面连续性留待杭州 dev 样例验证。平台 invoke 继续关闭。

### 发布顺序和停止条件

1. 发布前刷新 dev 与 GitOps 版本，核对杭州 dev 账号、常驻身份和 `cn-hangzhou`。记录实际镜像、平台账本、每个网关的有效及禁用授权数、凭据引用和在途任务。本地 GitOps 快照 `f65b07e69` 仅记录 331 条，无法替代线上账本。按 Git 树顶层 SQL 文件名用 C 排序、换行连接、无末尾换行计算 MD5。Task 8 初验时本地 dev 为 338 / `b855c3ac85b07d5aa6e4730fa86685bc`，当时本分支为 344 / `fe03d37cee2ec6ad0336e0f4a87bb756`。由 DBA 和发布任务按文件名逐项对账。若 C1 尚未完整发布、已出现旧候选、部分入账或差集变化，先停下重新验证。
2. DBA 在实际迁移角色下只读执行 [APIG 权限预检](../../services/supabase/manual/hangzhou-dev/app-api-apig-precheck.sql)，核对四个待替换函数及回执表 owner、触发器、外键、EXECUTE、SELECT 和 RLS。对比独立清单与诊断可见行，尤其是 app_api_operations 的 id、app_id。缺权单独处理，不从本地夹具复制授权，不新建登录、不复用历史开窗。
3. 经批准后按[杭州 dev 发布流程](../release/hangzhou-dev.md)在 PR 逐项列出六份 SQL 与外部依赖，验证 CI 和同次构建的镜像。先核对 preflight 与 apply 计划、Job 和最终账本，再检查 Cloud API 与 heartbeat 的摘要、Argo 版本、Ready、健康及授权数量。首次兼容发布不设 APP_API_APIG_CONFIG、APP_API_APIG_VERSIONS 或 APP_API_APIG_ADMISSION_ENABLED，保留旧 Kong。禁止同一网关环境双写。
4. 资源准入另行确认。由基础设施负责人登记杭州 dev 私网实例、成本、清理责任和恢复版本，核对无公网监听、独立私网 DNS、域名额度、FC3 服务关联角色、ServiceTls=SIMPLE 和固定版本读回。Cloud API 使用现有身份，按客户端实际调用核对消费者、服务、路由、策略、发布及授权规则管理权限，含 RemoveConsumerAuthorizationRule、UpdateConsumer 和 UpdateHttpApiRoute。不得复用已清理的 PoC ID。仅在隔离样例准备完毕后配置新网关与版本，最后启用授权准入。
5. 如发布失败，先查实际账本与 Argo 状态，禁止重复执行未知 DDL。启用后异常先停新增准入，保留控制器、原配置和撤权能力，按最新意图逐关系复核。未证明可回退前不降级到不识别 APIG 任务的版本，不还原历史授权快照。

### 本地验证命令与例外

- 仓库根目录运行 `pnpm --config.verify-deps-before-run=false --filter @teamclu/app test:unit --maxWorkers=5`，5,968 通过，9 跳过。
- 在 services/fc 内运行 `env -i HOME="$HOME" PATH="$PATH" APP_API_APIG_JOINT=1 node --import tsx --test test/app-api/apig-joint.test.ts`，重启及撤权联测 1/1 通过。
- 同目录运行 `APP_API_SCOPED_LIVE=1 node --import tsx --test --test-concurrency=1 test/app-api/{scoped-kong-live,b1-kong-joint}.test.ts`，隔离真实 Kong 2/2 通过。B1 双链路观测的兄弟请求失败、拒绝请求到达上游及 Kong 重启次数均为零。两组显式联测需要离线 Lima 夹具、预缓存镜像与旧插件源码。
- 在 Lima 内网络隔离的一次性 PG17.6 分别执行仓库的 `deploy/self-host/init/apply-migrations.sh` 与 `services/supabase/tests/run.sh`。在只装 338 份前置迁移的副本执行 `A1_DISPOSABLE_DATABASE=1 bash services/supabase/tests/app_api_apig_upgrade.sh`，重复升级至 344，双网关、禁用项及部署回执等八表快照不变。
- 以截至 20261231050000 的完整前置库启动独立副本，运行 `A1_DISPOSABLE_DATABASE=1 bash services/supabase/tests/app_api_apig_split_owner.sh`。B1 9 组通过，按分离角色安装 C1 九份和 APIG 六份，APIG 7 组及双会话竞争通过。事务内撤掉诊断列权限会按预期阻断，回滚后通过。测试角色、所有权和 RLS 由夹具模拟，预检时业务表为空，不能证明线上业务行可见。
- services/fc 串行运行 `npm run typecheck && npm run build && npm test`，类型及构建通过，4,172 通过、61 跳过、0 失败。默认跳过包含未启动本地 Supabase 的测试和需显式开启的联测。一次与其他测试重叠的复跑因 127.0.0.1:9791 被占用导致 scoped-evidence 12 例失败，端口释放后重新执行全套通过。
- 空库 344 份迁移、216 组 pgTAP 最终全部通过，0 隔离。早一轮 B1 recycle 和 runtime 两组遇到 app_secrets、app_environment_bindings 的 NOWAIT 表锁竞争。未确认持锁者，未改锁或放宽断言，相同校验和在独立副本复跑通过。

### 兼容发布候选核对

2026-12-30 合入 dev `e0ca50171`。#2819 使用 20261231080000，六份未发布 APIG 迁移整体顺延至 090000–090500，SQL 内容未改。以杭州 dev GitOps 过滤规则为准，主仓本地全量 339 → 345 与杭州 dev 的数量不同。杭州 dev 包含九份专用文件，排除七份生产专用文件。#2819 完成后应为 341 / `565e7b229bc0ba2232e5ccbdaae8c914`，本次目标 347 / `0d87c1c8604da0e3d793c88dd96093ac`，以实际 Job 与独立回读为验收依据。兼容发布不要求创建 APIG 或新增 RAM 授权，暂不开启私网 APIG。

## Serverless APIG 单 Trigger · Task 7 本地集成与杭州 dev 预检（2026-12-30）

本节适用于 DNS 后端和 App 自验 Origin Key。前文 FC3 属于旧兼容路径。基于 dev `916fbe1bf`，本地合并 `0e6f0d44d`，FC 修复 `32c66c221`。本轮只做本地验证和线上只读复核。未发布，未切换流量，未启用平台 invoke。

### 本地测试与修复

| 证据 | 结果和边界 |
|---|---|
| PostgreSQL 17 空库 | 本地自托管 359 份迁移，`services/supabase/tests/run.sh` 230 组通过，0 隔离。杭州 dev 使用独立发布账本。 |
| 旧库升级 | `app_api_apig_upgrade.sh` 从 340 份开始，依次增加 6、4、9 份，每批重复执行。按完整文件名核对。两网关、禁用路由、回执等 8 表原字段摘要不变，两个新增前代密钥字段均为空，未自动登记。 |
| 分离 owner | `app_api_apig_split_owner.sh` 旧阶段 7 组通过。旧阶段无 Origin Key 函数，保留调用方退役断言。新增阶段 `app_api_origin_split_owner.sh` 10 组通过，额外验证调用方退役不改变其提供方密钥。 |
| 并发 | `app_api_origin_race.sh` 并发登记得到同一凭据。`app_api_apig_race.sh` 两次并发授权仅创建一个身份和一条 APIG 任务，Kong 任务为零。 |
| 联合验证 | 在 services/fc 运行 `APP_API_APIG_JOINT=1 node --import tsx --test test/app-api/apig-joint*.test.ts`，6/6。真实 PG17、Hono 和 service_role RPC，模拟网关、部署证据。覆盖进程重启、丢失回执、关闭准入后选择性撤权、兄弟规则持续、两类队列隔离及回退。 |
| 客户端与 Cloud API | Cloud API 全量 4,303 通过、62 跳过、0 失败，含本地 Supabase 不可用及单独开启的集成项。前端 4 个文件 126 通过，FC 和前端类型检查及目标文件 ESLint 通过。前端复用 app-api-apig 依赖及 app-env-c1 的 json-render 类型，未改依赖清单。OpenAPI 生成成功，Redocly 21 个警告。 |

- 历史登记可含保留的 readiness 路径。修复前 resolve 和 prepare 两项拒绝断言失败且新增一条授权。修复后两项返回 PT409，未写入授权。原记录保留以便退役。
- 历史或待确认的 DNS 回执不能用于 FC3 授权重建。修复前模拟客户端未拒绝，修复后拒绝，撤权照常处理。未证明线上出现过这种混合状态。
- [预检](../../services/supabase/manual/hangzhou-dev/app-api-origin-precheck.sql)在迁移前以实际迁移角色运行，核对表、函数、行锁和策略。与 DBA 在同一快照对比五表行数。缺 Agent 行锁或旧 Kong 公钥函数 EXECUTE 的反例会被拦截。
- [迁移后检查](../../services/supabase/manual/hangzhou-dev/app-api-origin-postcheck.sql)核对 3 张新表的 owner、RLS、直接访问限制，19 个服务端签名及内部函数边界。撤销旧队列 RPC 执行权的反例会失败。各负例只在临时库运行。不要在 dev 执行夹具或负例。

### 兼容发布依赖

目标为杭州 dev `teamclu_platform`。相对 `916fbe1bf` 仅新增以下迁移。逐名核对前序发布，不能按日期前缀或历史 347 条推断。

```text
20261231105000_app_api_origin_paths.sql
20261231110000_app_api_origin_secret.sql
20261231120000_app_api_origin_namespace.sql
20261231121000_app_api_origin_placement.sql
20261231122000_app_api_origin_binding.sql
20261231123000_app_api_origin_acceptance.sql
20261231124000_app_api_origin_delivery.sql
20261231125000_app_api_origin_caller_hosts.sql
20261231130000_app_api_origin_status.sql
```

- 内网 Kong 和专用写入器已退役。保留原始审计和撤出证据，保持 `APP_API_APIG_CONFIG`、`APP_API_APIG_ADMISSION_ENABLED`、`APP_API_APIG_VERSIONS` 未设置。只关闭准入不保证控制器停转。禁止直接迁移旧授权、自动回退到 FC3 或开放平台代调。
- 发布获批后先核实前序账本，再跑迁移、独立回读和 Cloud API 滚动验收。核对旧调用和撤权后，再单独准入隔离样例。需另验私网 DNS、HTTPS 回源、凭据覆盖与剥离、公网阻断、普通路径 HS256、固定 health 四项、真实请求与撤权及兄弟环境连续性。
- 回退先冻结新增，保留撤权执行及核对。未知结果保留引用，禁止恢复旧授权快照。撤掉路径豁免前须先恢复并确认完整 HS256 保护。未执行线上回退或真实数据面测试。

### 杭州 dev 只读证据

2026-12-30 16:38:20–16:39:14（北京时间）Dev DMS 只读回读，账本按 C 排序为 `351 / 22cc8b610fa476f73eb48f19dc7bdcad`，对应 [GitOps #767](https://github.com/different-ai-studio/teamclu-k8s/pull/767)。101000–104000 四份均在，团队记忆与 9 份 Origin 均未入账。

- 12/12 个旧函数属主、21/21 项 EXECUTE、5/5 张 DDL 表属主和 RLS、8/8 项 TRIGGER、4/4 项 REFERENCES 及依赖视图 SELECT 通过。未发现需额外授予的权限。
- `app_api_catalog` 为旧管理员的 DEFINER，`app_api_catalog_provider`、`app_api_actor` 均为迁移角色的 INVOKER。旧管理员可执行两者。八张依赖表均归迁移角色，RLS 开且未 FORCE，两个角色都有读取和行锁所需的 UPDATE 权限。旧管理员适用 ALL USING (true)。DBA 无过滤计数 teams、app_links、actors、members、agents 分别为 12、22、37、19、18。
- 现场仅查询目录和聚合，未 SET ROLE、锁行、执行整份预检或发业务请求。实际预检与发布后检查仍待发布窗口。未读取密钥内容。
- [#767 发布回执](https://github.com/different-ai-studio/teamclu/actions/runs/52704205437/job/163111444691) 的 Cloud API 和 heartbeat 镜像均为 `sha256:69a25505b2e74f28d9e65312ea4371f63b69e391a80a1bbefde30bb74605f312`。GitOps 清单保留 registry 模式的 Direct Kong，未设置上述 APIG 三项。访问 healthz 返回 200，匿名团队接口 401。未独立读取运行中 Pod 环境或验证 Kong 数据面。
- teamclu-db 对照预检脚本和 16:27 完成的权限调整，确认调整未改变本批表权限、策略或成员关系，暂无另开 DBA 窗口的需要。16:39 的 DMS 核对在该调整之后。分离 owner 测试还验证同组织不同团队成员无法使用原团队游标或操作 ID 读取文档。
- [前序 #2838 工作流](https://github.com/different-ai-studio/teamclu/actions/runs/52711120995) 在 16:40 仍处于构建阶段。若仅增加 `20261230130000_team_memories.sql`，则前置清单预计为 `352 / f0a56bd8d564bebed67b8ce4d822c033`，再加本批 9 份预计为 `361 / e739516e7b3e2c1f589956b60073940d`。这些是清单预测，发布前需按当时已入账的完整文件名和候选版本重算，避免把其他发布的迁移混入本批。

### 杭州 dev 内网 Kong 退役

本次清理取代上文兼容阶段“保留内网 Kong”的安排，仅涉及 Stage 1 新增的内网实例及配套写入器。保留现有公网入口、共享 ALB、历史迁移、审计和凭据归属。平台 invoke 与 APIG 均保持关闭。

- 2026-12-30 16:48–16:53（北京时间）Dev DMS 只读复核，代次 190/190，162 条成功、28 条被替代，4 条路由全部禁用，路由与调用方关联为零。两类密钥任务、环境级授权与尝试、撤出队列、APIG 网关均为空。仍有 3 个历史调用方。申请记录中的 partial 表示部分批准，不能用来判断网关是否已发布。
- Kong 实际 4 条路由均要求请求方法同时等于 GET 和 POST。服务虽启用，规则不可匹配。不能单凭访问日志判断无流量，现场日志已关闭。
- 先停止旧控制器并冻结授权写入。仅保留旧网关 ID 用于目录，配置 `APP_API_CATALOG_ACCESS_ENABLED=false`，不得重新打开旧控制器。确认 Cloud API 健康、任务队列仍为空后再移除专用工作负载和无引用的 Secret。保留共享基础设施和数据库记录。
- 后续启用 APIG 前须撤掉旧的 `APP_API_GATEWAY_ENVIRONMENT_ID`，避免目录选中旧绑定。重新检查旧授权关联与逐网关撤出证据，缺失证据时保持阻断。禁止直接重放历史授权。

#### 退役执行记录

- [GitOps #770](https://github.com/different-ai-studio/teamclu-k8s/pull/770) 停止直管和新增授权，保留目录。Cloud API 镜像不变，Recreate 期间健康检查短暂 503，恢复后为 200，匿名目录 401。
- [GitOps #771](https://github.com/different-ai-studio/teamclu-k8s/pull/771) 将两个 Deployment 缩至 0，Service 无端点。17:01 北京时间 Dev DMS 复核三个专用登录均无会话、无预备事务。发布代次 190/190，密钥和撤出队列、实际重叠、已启用路由和环境级授权均为 0。历史依赖仍有 6 个 Caller 引用、10 个 Provider 引用。
- [GitOps #773](https://github.com/different-ai-studio/teamclu-k8s/pull/773) 定向移除专用工作负载、服务、引导 Job、旧签名 ConfigMap、写入器及准入规则。三个专属 DB 连接 Secret 已删除，需要恢复时由 DBA 重发口令。未实测恢复。原签名私钥未证实有备份，保留 `dev-apps-internal-kong-origin-keys`。数据库角色仍可登录，未删除 schema、改口令或修改 ACL。
- [GitOps #774](https://github.com/different-ai-studio/teamclu-k8s/pull/774) 清理空 Application 声明和项目许可。共享 ALB 18080 监听器保留，旧入口规则已移除。对比渲染未改变平台和 Supabase 网关、公网网关和 Prod。
- 本地提交 `bce6faf65` 和 `5b7aa84b3` 未随 GitOps 发布。FC 全套 4267 通过、58 跳过、0 失败，含跳过的本地依赖测试。隔离 PG17 联合 6/6，后续覆盖保留目录、拒绝新授权及旧配置的定向回归 166/166。未验登录后的目录写入或实际 APIG 流量。
- 最终版本 `670cb1a966`。四个 PR 的 CI 均通过，Argo 共定向移除 19 项，原 Application 为 NotFound。Root、Dev Edge、Foundation、Cloud API 均 Synced/Healthy，未开启全局自动清理。最终健康检查 200、匿名目录 401。外部网关另有三个待清理 ConfigMap，保持原状。

#### 专用数据库登录停用与源码清理

2026-12-30 17:12:35（北京时间）杭州 dev DMS 单事务停用三个废弃登录。执行连接 PID 2666654，独立回读 PID 2660308。下列三个角色均为 `rolcanlogin=false`，连接、预备事务均为 0。

- `kong_app_internal_runtime`
- `kong_app_internal_migrator`
- `teamclu_app_api_key_writer`

仅改变登录属性，未修改口令、成员关系、对象归属或权限。迁移账本保持 351 条，文件名摘要 `22cc8b610fa476f73eb48f19dc7bdcad`。前后平台任务 190、Caller 3、签名 3、旧路由 4、操作 4、writer 绑定 1，Kong 路由 4、服务 4、消费者 3、插件 20。以上核验为计数比对。未完成任务、启用路由和撤出队列均为 0。原签名 Secret 保留。若需恢复，须重新评估登录权限并重新签发数据库连接凭据。

本地移除旧快照生成、Admin 写入、签名探测和令牌刷新。保留环境审计所需的 GET 读取、撤出证据校验与 FC 函数身份绑定。原证据模拟服务仅在测试夹具中使用。历史迁移未改动。

本地 FC 测试 4,222 项通过、58 项跳过（含本地 Supabase 不可达）、0 失败。隔离 PG17 联合测试 7/7 通过，生产和测试 TypeScript 检查通过。未将本批代码发布到线上。

### 2026-12-30 杭州 dev 发布前复核

**结论为暂缓发布。** 本地候选 `9dcfeafb3` 已整合 `origin/dev d3c05184e`，保留 AppLibraryView 的环境管理员接入与新设备下载两组测试。只读检查不包含线上迁移、开关、APIG 资源创建或真实流量验收。

#### 杭州 dev 现场

- [前序发布 #2838](https://github.com/different-ai-studio/teamclu/actions/runs/52711120995/job/163158830236) 的数据库预检通过，apply 失败。Argo CD 的 db-migrations 为 OutOfSync/Degraded，Job `db-migrate-39217c8633dda25d-apply-5271112099502` 报 `Business reader can still execute a non-system routine`。
- DBA 17:22（北京时间）查到三名 reader 中仅 `teamclu_studio_reader` 对 `amux.list_my_teams_current_org()` 有直接 EXECUTE。该函数是 SECURITY DEFINER。权限在本批迁移前已存在。仅撤 PUBLIC 授权无法解决。先由 DBA 与 Studio 确认读路径，核对 [历史测试](../../services/supabase/tests/studio_write_routines.test.sql#L70) 对该权限的相反预期。若 Studio 无依赖，获批后由属主只收回这一项，保留表读和其他调用方。复核三名 reader 的非系统例程执行数均为 0，再由前序任务重跑发布。
- DMS 账本 351 / `22cc8b610fa476f73eb48f19dc7bdcad`。团队记忆迁移和上列九份均未入账。待前序单独成功后，若无其他变更，预期 352 / `f0a56bd8d564bebed67b8ce4d822c033` → 361 / `e739516e7b3e2c1f589956b60073940d`。正式执行前重算完整清单，差集必须仅含本批九份。
- 本批 12 个旧函数属主、21 项执行权限、5 张 DDL 表属主与 RLS、8 项 TRIGGER、4 项 REFERENCES、13 列 SELECT、3 项行锁 UPDATE、依赖视图及 8 张跨属主表的权限和策略均通过只读核对。没有在真实迁移身份下执行整份预检或实际锁行。
- [最新 dev 的发布工作流](https://github.com/different-ai-studio/teamclu/actions/runs/52714824589/job/163150311577) 因验证期间 GitOps main 前移停止。[同提交 pgTAP](https://github.com/different-ai-studio/teamclu/actions/runs/52714824574/job/163145705480) 在 app_secret_callers.test.sql 获取 app_environment_bindings 锁失败。本地完整套件通过，仍须以候选 PR 的 CI 为准。
- Cloud API Synced/Healthy，1/1，镜像仍为上文 #767 的 69a25505，heartbeat 模板一致。healthz 200、匿名目录 401。仅保留目录网关 ID 和 `APP_API_CATALOG_ACCESS_ENABLED=false`，未配置 APIG，未注册平台 invoke。专属 Kong 和写入器无工作负载、Job、Service、Ingress 或网络策略。平台、Supabase 和公网网关不属于本次退役。公网网关另有三个历史 ConfigMap 待清理，OutOfSync/Healthy。

#### 退役残留与兼容性

未发现可写 Kong Admin 的运行路径。历史只读核对保留。**旧任务仍可入队**，不能据清理时的零队列认定持续为零。

1. 旧网关 ID 仍注册 [Stage One 管理入口](../../services/fc/src/lib/routes/app-api-stage-one.ts#L45)。暂停和禁用绕过控制器可用性检查。在隔离 PG17 完整迁移库中，使用单环境合成 App 直接调用 `app_api_default_put_route` 新建 disabled、空调用方路由，结果 pending，代次 0/0 → 1/0，queued 1。更新该 App 的 fc_status 后代次 2/0，queued 1，APIG 任务 0。事务已回滚，未在 dev 发业务请求。
2. [生命周期触发器](../../services/supabase/migrations/20261227100000_app_api_default_access.sql#L237) 可因旧 App 部署字段变化重新入队。旧网关无消费者，可能使相关环境证据等待或阻止物理删除。新 APIG 队列独立。多环境和 scoped 身份已有额外门禁，不能将该结果外推到所有 App。
3. 17:24:34 Dev DMS 查到 app_api_app_lifecycle、app_api_app_delete 和 a2_check_withdrawal 均启用，前两个函数仍含旧队列 INSERT，第三个有 gateway_not_withdrawn 校验。当前代次 190/190，非终态任务和待确认写入均为 0。仅查定义和计数，未更新或删除线上 App。
4. 建议在兼容发布前为明确退役的旧网关禁止旧授权写操作、阻止生命周期创建无人消费的旧任务。保留目录、历史、真实撤出校验和 APIG 撤权。验证无旧写入、旧身份不会复活、证据不全继续拒绝。禁止用伪造 ACK、清空任务或重新启动 Kong 处理。正式切换时移除旧目录 ID，避免无环境参数继续走旧入口。

#### 合并后验证

- FC 4,222 通过，58 跳过（含本地 Supabase 不可达），0 失败。前端 8 文件 241 项通过，FC 生产、测试和前端类型检查通过。
- 隔离 PG17 空库 359 份本地迁移、230 组 pgTAP 全过，包括上游锁失败用例。旧库升级、分离 owner 10 组、并发凭据登记通过。真实 PG17 与模拟 APIG 联合测试 7/7。自托管账本与杭州 dev 账本独立。
- STS 已核对 teamclu-dev 账号 1664167993086068，cn-hangzhou 的 APIG ListGateways 返回 totalSize=0。未验证登录后目录、私网 DNS、真实回源或授权撤权。兼容发布不配置网关，后续隔离准入须另验。

### 2026-12-30 旧任务修复与杭州 dev 再复核

**暂缓发布。** 以下结论更新上节的 Studio 处理建议和九份迁移计划。远端 dev 仍为 `d3c05184e`。本地修改未推送，未对杭州 dev 执行退役 SQL。

- 17:38:18（北京时间），teamclu-db 在独立 DMS 连接回读确认，Studio [历史测试](../../services/supabase/tests/studio_write_routines.test.sql#L70) 要求的列表函数 EXECUTE 保留。对账函数仅允许 Studio 无转授权的这一签名，并检查原 owner、SECURITY DEFINER 和定义。其他例程冲突为 0。三名 reader 的表写权限均为 0。未改应用 ACL 与 RLS。账本仍为 351，摘要未变。DMS 回滚演练不能代替实际 Job 的 session_user。
- 17:39:35，DBA 复核两项生命周期函数均为 teamclu_platform_admin 所有的 DEFINER，正文摘要与安装脚本一致。旧任务表、两类密钥任务表及网关表均属 teamclu_migration_owner，四表 TRIGGER、SELECT 均有效，RLS 已开启且该角色无行过滤。
- 17:39:54，ACK 仍是原失败 Job，无后继 Job。Cloud API 1/1、镜像 69a25505，未配置 APIG 或平台 invoke。先由前序发布负责人按授权重新验证 #2838。确认真实对账通过、账本及发布健康，再跑[完整预检](../../services/supabase/manual/hangzhou-dev/app-api-origin-precheck.sql)，包括新增依赖可见性。若无插队，预期 352 加十份到 362。按发布时文件名及实际账本重新计算摘要。

#### 退役顺序

1. 前九份 Origin 迁移后追加 [131000](../../services/supabase/migrations/20261231131000_app_api_kong_retirement.sql)。默认保留所有网关行为。旧任务、新旧密钥任务在入队时锁定对应网关。手动重试可能只改身份，因此同事务插入旧操作回执时也检查退役状态。退役后拒绝旧写入，Cloud API 对该冲突返回 409。APIG 队列独立。
2. 确认迁移、Cloud API 发布和旧 owner 权限后，由 DBA 按批准窗口以原 owner 执行[生命周期替换](../../services/supabase/manual/hangzhou-dev/app-api-kong-lifecycle.sql)。两项定义一起替换，保留 owner 和 ACL。若需临时 CREATE，须在同一受控事务中收回并独立回读。核对旧 owner 的表权限、RLS、触发器及普通网关的撤权路径。失败停止，不标记退役。
3. 再次核对目标账号、库、旧网关 ID、工作负载下线及无活动连接。仅在授权后以迁移角色执行[杭州 dev 标记脚本](../../services/supabase/manual/hangzhou-dev/app-api-kong-retire.sql)。脚本限定三个 NOLOGIN 角色、190/190 代次和四条历史路由。未确认写入、未完成撤权或仍有关联均阻断。不得清队列、补造成功或跳过 A2 删除校验。
4. 独立回读仅目标有退役时间，核对历史任务、审计、身份、路由、未完成数和 APIG 队列。用隔离样例验证旧 PUT 和暂停返回 409，卸载不产生旧任务，其他网关仍能撤权。退役后保留标记和兼容函数，发生异常时暂停切换并按真实状态对账。不得通过清除标记恢复流量。

#### 本地验证范围

- 隔离 PostgreSQL 17 空库执行 360 份迁移，231 组 pgTAP 通过，凭据并发测试通过。历史库升级重复执行后保留原绑定，无网关自动标记。分离 owner 11 组通过，旧函数由夹具 supabase_admin 持有。退役测试覆盖待确认写入、未完成任务、活动路由、密钥任务、禁用 PUT、暂停、重试不得恢复已暂停身份、正常卸载、审计和兄弟网关继续撤权。
- FC 测试 4,224 通过、58 跳过、0 失败。生产及测试类型检查通过。真实 PG17 与模拟 APIG 联合测试 7/7 通过。中间一轮分离角色测试中 origin_acceptance 出现一次 psql 变量语法错误，后续两次分离角色和空库均通过，未定位偶发原因。
- 未执行杭州 dev 标记脚本、真实旧 owner 替换、线上物理删除或实际流量验收。未重跑前序发布，未开启平台 invoke，未部署香蕉。
