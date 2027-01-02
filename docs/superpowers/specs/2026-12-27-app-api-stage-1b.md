# Stage 1B 设计 · 同团队 App 自助接入与密钥热加载

> Stage 1B 已于 2026-12-27 在杭州 dev 单应用环境[正式结项](../../verification/app-api-default-access-hangzhou.md)。

> **最新决策** 参见[默认开放与按需身份设计](../specs/2026-12-27-app-api-default-access-design.md)。下文保留原灰度实施与历史验收范围。后续不再要求申请开通、团队或 App 名单。密钥投射按 180 秒超时，路由传播仍按 60 秒验收。

**历史草案　2026-12-27。** [1A 已结项](../../verification/2026-12-27-app-api-stage-1a-closeout.md) · [实施计划](../plans/2026-12-27-app-api-stage-1b.md)。使用 A 表示调用方，B 表示提供方。第一站仅杭州 dev。以下新增组件、参数和阈值为设计建议。

## 目标与边界

获准团队的管理员按需启用 App 角色。平台完成凭据生成、密钥登记、部署核验、网关接入。管理员确认本 App 重部署，提供方管理员仍按同团队、方法、精确路径指定调用方。开通只建立身份，默认无业务授权。既有 App 可同时扮演两种角色。接入不要求工程师改源码、改数据库行、逐 App 改 GitOps 或重启 Kong。首次安装新能力可受控发布一次，单副本 Recreate 有维护窗口，验收计时从升级稳定后开始。

保留私网 HTTP 18080、Admin 私网 HTTP 8001、Kong 到 FC HTTPS、原生 HS256 和独立 RS256。普通公网不新增内部签名，原登录门禁不变。单副本，明确 HTTP 明文风险。暂不做目录、申请审批、Agent 工具、完整 UI、轮换、扩容、私网 TLS、香蕉或生产。仅承诺正常新增不影响已有调用，故障时优先安全撤权。

## 现状与决策

基线 TeamClu `339b88df0`，上次验收 `818c2a38d`，[GitOps #608](https://github.com/different-ai-studio/teamclu-k8s/pull/608)。本轮只读核对版本库，现场用量、全局自动重载、插件缓存和网络连通性仍需实测。

| 约束 | 处理 |
| --- | --- |
| [启动固定 A/B、域名及单项 inventory](../../../services/fc/src/lib/app-api/direct-kong-runtime.ts#L142) | 显式选择 registry 模式。按环境允许的 QA 团队和管理员登记记录取交集，缺配置拒绝。保留静态模式回退，禁止同时写入 |
| [发布前全撤](../../../services/fc/src/lib/app-api/kong-publication.ts#L101)及[异常全撤](../../../services/fc/src/lib/app-api/direct-kong-controller.ts#L80) | 改为全量计算、差异写入、全量读回。先处理撤权与收窄，再开放新增。新目标未就绪不触发全体撤回 |
| [私钥整目录只读挂载](https://github.com/different-ai-studio/teamclu-k8s/blob/50f466d2146a62116fbe9bcfb7fe86c4ae9b6ae8/gateway/apps-internal-kong/dev/kong.yaml#L138-L165) | 复用固定 Secret，不改 Pod 模板。卷投射最终一致，必须等真实持钥挑战成功。[Kubernetes Secret 更新说明](https://kubernetes.io/docs/concepts/configuration/secret/#using-secrets-as-files-from-a-pod) |
| Lua scope 固定 B，源站 token 只有一份，[路由插件配置为空](../../../services/fc/src/lib/app-api/kong-route-spec.ts) | 每个 Service 显式绑定环境、目标、FC 主机和部署 attempt。Admin 写入和访问阶段取用同一组字段，令牌只存实例内存，禁止回退到其他目标 |
| [入口单一 Host](https://github.com/different-ai-studio/teamclu-k8s/blob/50f466d2146a62116fbe9bcfb7fe86c4ae9b6ae8/gateway/apps-internal-kong/dev/edge/ingress.yaml#L7-L23)，出口单个 FC /32 | 保留 B 的旧 Host。新目标使用 a-<现有12位app_code>.qa-app-api.dev.teamclu.cn，ALB 单层通配，Kong 逐目标精确匹配。通过私网 ALB 地址和显式 Host 调用，无需公网 DNS。只接纳可通过受审私网出口访问的 FC |

### 密钥写入方案

| 方案 | 取舍 |
| --- | --- |
| **推荐：固定 Secret + 受限密钥写入进程** | 复用当前插件文件路径。一次性部署独立权限边界，只负责生成和写入，没有路由或 Kong Admin 权限 |
| Cloud API 直接操作 Secret | 少一个进程，但业务服务会取得所有提供方私钥的读写能力，不采用 |
| 每 App 独立 Secret 并修改卷清单 | 隔离好，修改 Pod 模板会触发替换。若未来容量不足，单独评估动态密钥存储 |

写入进程只消费受限 SQL 任务，无 HTTP 服务，不承担发布职责。独立数据库角色只执行 claim/complete/fail，不能读取业务表。专属 ServiceAccount 只允许 get、patch 指定的 dev-apps-internal-kong-origin-keys，无 list/watch/create/delete。命名限制见 [RBAC 文档](https://kubernetes.io/docs/reference/access-authn-authz/rbac/#referring-to-resources)。此权限覆盖整个对象，不能靠 RBAC 限定单键。用准入策略限制该身份只能新增一个规范键、保留既有条目及元数据，拒绝覆盖和删除。隔离网络、关闭请求响应体日志，严禁私钥进入 Cloud API、Git、DB、FC 或 QA 记录。对象达到建议预算 768 KiB（解码后，含新增项）即停止新增并告警，不自动分片或滚动。

## 接入流程

```mermaid
sequenceDiagram
    actor U as App 管理员
    participant C as Cloud API
    participant D as Platform DB
    participant W as 密钥写入进程
    participant S as 固定 Secret
    participant K as 同一 Kong Pod
    participant F as App FC
    U->>C: 开通 caller 或 provider
    C->>D: 当前管理员与团队核验、幂等登记
    alt caller
        C->>D: 只写一次加密 Basic 凭据
    else provider
        W->>D: 领取绑定环境和 App 的任务
        W->>S: 按资源版本追加 App UUID-v1
        W->>D: 公钥和指纹
        S-->>K: kubelet 异步投射
        C->>K: 随机 signing-proof 挑战
        K-->>C: 签名
    end
    U->>C: 确认正常部署
    C->>F: 注入调用凭据或公钥 JWKS
    F-->>C: 版本、attempt 与入口检查
    C->>D: 确认该部署就绪
    U->>C: 作为提供方管理员配置同团队精确授权
    C->>K: 受保护的差异发布、读回
    C->>D: 逐接口确认回执
```

- **角色状态**分别存储。caller 为 waiting_deploy → ready。provider 为 provisioning_key → waiting_projection → waiting_deploy → verifying → ready。两项证明可乱序到达，状态按缺失条件计算。failed、suspended 均禁止开放新路由。重试重用同一身份。路由沿用 pending/applied/disabled/failed，不能用角色 ready 推断已获授权。
- **幂等与恢复**。以环境、团队、App、角色绑定稳定记录，公钥版本 v1。并发写先读指定 Secret，以 JSON Patch test resourceVersion 和单键 add 提交；版本冲突重读重试。超时先读回，同键已存在则核对既有绑定和公钥指纹。写后崩溃且未登记公钥时，仅凭同一预留任务与写入时原子记录的非秘密任务标识认领；若无法证明归属则隔离，已有 1A 键走显式导入核对。密钥材料不一致禁止重建覆盖。等待投射建议退避 2–30 秒，180 秒后显示超时并允许重试，禁止触发重启。
- **部署与验签**。复用 [受信部署注入](../../../services/fc/src/lib/app-api/deploy-receipt.ts#L44)，凭据使用既有加密存储，无重复明文副本。每次部署按当前 attempt、revision、函数、原生触发器和密钥指纹重验，旧结果不能标记新部署。App 验签按用户既定选择自愿接入。参考 guard 在分发前验证 RS256、签发方、目标、有效期和可信调用方。就绪探针仅确认元数据匹配和负向拒绝，真实正向验签另由授权后的 QA 流量证明，不自动增加测试授权。未接入须展示风险并由提供方管理员对本部署明确确认，不能伪报已验签。持钥不符、FC 归属不明和部署回执错误不允许豁免。QA 正向验收必须使用 guard。
- **撤回**。停用、卸载、跨团队变更、部署失效时使相关授权失效并创建新一代任务，先禁止刷新再撤回。保留历史审计，不复用旧授权，不自动删除私钥。回执用于证明 Admin 配置，实际生效以 FC 探测为准。
