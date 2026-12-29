# Stage 4B.3 · 内网 Kong 签发契约 v2

本仓库的联调基准。仅覆盖内网调用。未取得双版本插件测试、镜像摘要、准入规则与挂载证明前，禁止启用新投影。平台 invoke 关闭。

## 输入

Cloud API 使用 services/fc/src/lib/app-api/scoped-jwt-contract.ts 的 scopedSignerConfig 生成单条精确路由的配置。仅接受可信能力探测返回 2。调用处另行核对当前授权、唯一共同网关、部署与挂载证据。Task 4 才接入路由，缺省 version 的存量配置仍走 v1。省略 version 同时携带 v2 专用字段必须拒绝。禁止 v2 失败时回落。

| schema.lua 字段 | 约束 |
| --- | --- |
| version, issuer, header, include_credential_type | 2、teamclu-app-internal-kong、X-TeamClu-Origin-Token、false |
| target_app_id, target_app_environment_id, gateway_environment_id | 来自同一个提供方绑定，规范小写 UUID |
| method, path | 原始方法和精确 /internal/api/v1/ 路径，拒绝查询串、编码变体和改写 |
| key_id, private_key_location | v2-加随机小写 UUID，路径严格等于 /run/secrets/app-jwt/ 加 key_id |
| callers | 非空数组，每项仅 reservation_id、app_id、app_environment_id。登记 ID 与调用环境分别唯一，按登记 ID 排序 |

## 签发和读取

1. Basic Auth 隐藏凭据，ACL 按当前调用方登记 ID 放行。handler 优先级 900，读取 Kong 认证 Consumer 的 username，按 reservation_id 唯一匹配。丢弃传入的同名断言及伪造身份头，禁止从请求头获得签发身份。独立的 teamclu-fc-origin 继续使用 X-Teamclu-Origin-Authorization，登录 JWT 不参与内部签发。
2. RS256，kid 等于 key_id。iss 等于 issuer，aud 为目标应用环境 UUID 字符串，iat 与 exp 为整数秒，0 < exp - iat ≤ 60，jti 每次新 UUID。ver 为数字 2。callerReservationId、callerAppId、callerAppEnvironmentId 来自匹配项。targetAppId、targetAppEnvironmentId、gatewayEnvironmentId、method、path 来自已核对请求的配置。可省略 consumername，存在时必须等于 callerReservationId。仅将断言写入指定 header。无法匹配、读取或签名则拒绝转发。
3. App 以部署绑定选择版本。以签名中的网关定位受信 JWKS，校验目标、受众、签名、时间和原始请求。内网 RS256 的 v1、v2 验签以本机 Unix 整秒为 now，仅允许 iat ≤ now + 1，容纳跨秒取整差异。仍要求 exp > now、0 < exp − iat ≤ 60，存在 nbf 时要求 nbf ≤ now。该容差不应用于登录或 FC 入口令牌。用户名、用户登录头和外部声明不能替代验签。
4. 缓存只保存成功读取的不可变键，至少按网关、目标环境、kid 和路径隔离。缺文件时拒绝并允许下一请求重读。缓存命中仍逐请求检查当前映射。旧授权撤出后不得使用缓存绕过 ACL。

## 联调门槛

- 从 services/fc 运行 `node --import tsx --test test/app-api/scoped-jwt*.test.ts`。scoped-jwt.test.ts 固定 ID 1–6、第二网关 7 使用独立登记 8，路径为 GET /internal/api/v1/items。每次临时生成测试密钥、时间与 jti。scoped-jwt-contract.test.ts 验证配置。Lua 测试应使用同一组身份与负例，输出交给 examples/internal-api/guard.mjs 验证。
- teamclu-image-mirrors 的 hardened/apps-internal-kong/plugin 需交付 schema、handler、access、双版本测试和镜像摘要。覆盖拒绝歧义映射、伪造身份头、挂载前后恢复、撤权后缓存、既有 v1 流量。
- teamclu-k8s 需支持单次仅追加 key_id 及 teamclu.ai/reservation-<key_id> 证明。值为 reservationId、冒号和 RFC 7638 指纹。signing-proof.lua 需独立绑定网关、目标 App 与环境、部署 attemptId 与 revision、reservation、kid、指纹和一次性 challenge。App 的匿名 401 nonce 回显包含 TEAMCLU_INTERNAL_API_ATTEMPT_ID 对应的 attemptId，只能证明读取配置。业务授权保留 /internal/api/v1/teamclu-readiness 给隔离探针使用。写入账号按网关授权三个 scoped writer RPC。
- Task 6 须处理已领取但尚未登记的外部写入。保留任务、reservation 和 key_id，审计挂载与引用，未证明清理前不得宣告外部释放或复用。Task 7 用真实长驻进程记录加钥、流量和撤权，不以本地内存测试代替。
