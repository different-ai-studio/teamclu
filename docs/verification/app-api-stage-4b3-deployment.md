# Stage 4B.3 杭州 Dev 部署前检查

**当前禁止据此切换。** Task 11 只检查本地材料。没有获批候选清单、真实证据服务、双版本签发及准入验收记录。未查询 GitHub、Argo、ACK 或业务环境。Task 8 仍需单独授权、[Dev 发布流程](../release/hangzhou-dev.md)及 [API2/API3 联合验收](app-api-stage-4b3.md)。

本地 `different-ai-studio/teamclu-k8s@bb134c3` 仅作历史参照。其 `teamclu-service/cloud-api/dev/app-api-registry.yaml` 启用 registry 和 Direct Kong。`gateway/apps-internal-kong/dev/` 下 `kong.yaml` 的密钥卷允许缺失，`signing-proof.lua` 使用旧 App 范围，`key-writer/admission.yaml` 仅允许追加一条 v1，且未列入该层 kustomization。需独立收集集群级策略和绑定。此处不能推断线上状态。

## 离线复跑

在主仓库用 Node 运行。检查器从 stdin 读取单个 JSON，仅输出固定阶段名。不要导出 Secret、令牌、数据库 URL、密钥或业务内容。

```sh
node --test scripts/check-app-api-stage-4b3.test.mjs
jq -n --slurpfile list candidate-list.json --slurpfile review reviewed.json \
  '{items:$list[0].items,review:$review[0]}' | node scripts/check-app-api-stage-4b3.mjs
```

- `candidate-list.json` 是固定 Git 修订的本地渲染结果，用 Kubernetes List 的 `items` 数组承载。合并上述两个 Dev 入口、独立准入资源及相关写入器权限绑定，展开嵌套 List。包含所有可能的旧写入器工作负载、HPA、KEDA ScaledObject、Role、RoleBinding、ServiceAccount、Kong 实际引用的生成 ConfigMap。写入器不得被自动扩缩，专用 Role 只允许原绑定。Cloud API Pod 仅含已审的主容器和证据服务，禁止额外初始化或临时容器。专用令牌 Secret 在 Dev 清单中仅可用于双方约定的变量，检查范围包括别名、envFrom、卷、投射及镜像拉取引用。现场仍须复核准入注入后的 Pod 和自定义控制器。不要传入集群转储。先做 Kubernetes schema 校验。
- `reviewed.json` 由评审方从独立已验收制品提供。字段 `images` 为 Cloud API、Kong、写入器、同 Pod 证据服务依次排列的完整镜像引用数组，均锁定 sha256。`policy` 是批准的 ValidatingAdmissionPolicy 完整 spec，`proof` 是批准的 Kong ConfigMap 完整 data，`tokenRef` 仅含证据专用 Secret 的 name 和 key。记录来源修订和评审记录，不得从待测清单自行生成基准。测试夹具是合成结构，不能用作部署或评审材料。
- 退出 1 表示首个阻断阶段，退出 0 仅为 `STATIC_ONLY`。工具按现有资源命名和明确关闭的首批候选检查，拒绝等价但未审查的其他布局。它校对结构、引用、版本标记和制品一致性，不能判断材料完整性、运行 CEL/Lua、验证令牌、判断真实流量或证明旧进程退出。运行时变更或重新渲染后重新评审。

## 现场门槛和顺序（尚未执行）

1. 发布负责人确认实际 Dev Git SHA、Argo 来源和自动同步策略、镜像摘要、4B.2 与 4B.3 账本、分离 owner 权限、B1 及受控联合切换范围。登记未完成操作和租约。保留 v1 基线的对象 ID、启禁、网关、公开指纹、路由、回执、连续请求与上游计数。兼容夹具覆盖 2 个 App、2 个网关、3 条 caller 密钥及 3 条禁用路由，同一 App 的两个网关不可合并或重签。禁止把另一网关交给此写入器。
2. 先部署兼容读端、插件、证明和受信观测。Kong 全目录只读挂载 `/run/secrets/app-jwt`，不得 optional、过滤 items 或 subPath。逐代理核对 v1 `<appId>-v1` 连续成功、禁用路由仍拒绝，v2 `v2-<uuid>` 缺钥拒绝。记录镜像、ConfigMap、Pod UID 和进程启动时间。用隔离夹具证明热加载后进程不重启、v1 无中断，错 kid、错网关、旧 nonce 和旧部署均拒绝。v1 Admin signing-proof 成功不能代替 v2 实际签发证明。
3. 暂停新增写入，按受控发布先退出旧追加写入器。核对旧 ReplicaSet 副本、终止中 Pod、Job、其他控制器、数据库会话、租约及在途 PATCH 均已清空或确认失效。仅凭 Recreate 和 replicas=1 无法证明互斥。缺证暂停，不能并行启动。新旧切换期间观察 v1 保留流量。
4. 单独验证准入后再启动新写入器。限定 `teamclu-dev/dev-app-api-key-writer` 对 `dev-apps-internal-kong-origin-keys` 仅 get/patch，核验有效授权含组和集群绑定。DB 用户 `teamclu_app_api_key_writer` 仅使用已批准的 v1 与 scoped claim/can_append/complete/fail、withdraw_claim/can_withdraw/withdraw_complete 路径（v1 无 can_append）。网关固定 `84e6a790-f9ff-47e5-926b-a7c977bd0b37`。缺权限或安全删除能力时阻断，禁止放宽共享 Secret 权限。
5. 用隔离样例实测策略编译、Fail、Deny 及命中身份。允许单笔 v1/v2 追加并绑定 `teamclu.ai/reservation-<appId 或 v2-kid>` 和 reservationId:thumbprint。撤出仅可精确删除对应 v2 键及其标记，已缺失时只推进 `teamclu.ai/scoped-withdrawal-fence`。拒绝改写、删 v1、批删、孤立标记、其他元数据变更。另验[写入器](../../services/app-api-key-writer/src/store.ts)在 DB 条件失效、指纹冲突、resourceVersion 过期和 PATCH 超时下不误报完成。CEL 无法独立证明 DB 授权或请求中执行过 JSON Patch test。
6. Cloud API 和新写入器首批均显式设置 `APP_API_SCOPED_KONG_ENABLED=false`，写入器 `APP_API_SCOPED_KEY_WITHDRAWAL_ENABLED=false`。保持 v1 registry 与 Direct Kong。即使投影关闭，配置证据令牌后仍可能处理撤出，先确认待办范围。对照 [适配器](../../services/fc/src/lib/app-api/scoped-evidence.ts)核验同 Pod 双方只引用专用 `APP_API_SCOPED_EVIDENCE_TOKEN`，仅监听 127.0.0.1:9791，不开 Service 或业务 invoke。核对五个 POST /v1/scoped/ 操作的实测来源与 MAC、nonce、网关、超时及篡改拒绝。

| 操作 | 必备证据 |
| --- | --- |
| deployment、provider、proxy | 实际部署 attempt、环境、修订、制品、应用就绪与代理签发的 reservation、kid、公开指纹相符，覆盖全部在役代理。禁止使用期望配置回显 |
| members、inspect、members | 对照实际在服端点，非空无重复，前后 revision 和成员集合一致。按同一 challenge 逐代理核对 nonce、零引用、拒绝新请求、不能签发。Provider 删除后还须挂载消失、缓存清空。变化、超时或部分成功均保留引用，重新取证 |

仅在上述证据齐备并另获授权后，先验证独立撤出能力，再依次启用写入器新增队列与 Cloud API 新投影，仅限获批 QA。记录 Git/Argo 修订、工作负载 generation、端点集合、首次拒绝和最终 ACK 时间。授权矩阵、真实回滚及清理未完成前不可结项。

## 回退

先冻结 Cloud API 新投影和写入器新增队列，保留控制器、证据服务、兼容插件及已启用的撤出队列。按本次操作与环境、网关、对象标签精确撤权及清理。部分失败保留引用并排查，禁止强制 ACK 或按 App 批删。记录新请求拒绝与旧 JWT 剩余有效期，读回无遗留租约、测试密钥或授权，重放 v1 基线。确认全部撤出后才可停新写入器、按已审核版本回退软件及策略，最后移除兼容插件。不恢复已撤销权限或旧密钥，不回退 A2 数据。
