# A1 存量应用影子登记与复核

仅供受控运维进程使用。先核对 Stage 2C 联合基线与 A1 到 20261227141210 的迁移账本、服务提交、运行身份和授权部署。旧 worker 继续服务。这里的 shadow 不接管写入，也不证明可回滚。不要在开发机上加载线上凭据做演练。

## 独立输入

按部署隔离运行身份和密钥。通过工作负载的受控配置注入 SUPABASE_URL、SUPABASE_SERVICE_ROLE_KEY、现有 FC、SLS、OSS、RDS、Gitea 只读配置，以及随机 32 字节密钥 APP_ENVIRONMENT_AUDIT_KEY 的小写十六进制编码。不得写入参数、报告或 Git。由独立发布系统验证构建和部署，再注入 APP_INVENTORY_PINS 的 JSON。如下为格式示意，所有占位符必须替换。

```json
{
  "dev": {
    "platform": "https://platform.invalid",
    "commit": "<40 lowercase hex>",
    "buildDigest": "<64 lowercase hex>",
    "checkpointDir": "/private/a1/checkpoints",
    "profiles": {
      "default": {
        "account": "<original account number>",
        "region": "cn-hangzhou",
        "bucket": "<original artifact bucket>",
        "fileBuckets": ["<original file bucket>"],
        "dbHost": "<host:port>",
        "instance": "<RDS instance>",
        "history": {
          "00000000-0000-0000-00a1-000000000001": {
            "attempt": "00000000-0000-0000-00a1-000000000002",
            "functionId": "<provider function ID>",
            "artifact": "<decimal ZIP CRC>",
            "kind": "fc-zip-checksum",
            "revision": "<40 lowercase hex>",
            "markerHash": "<64 lowercase hex>"
          }
        }
      }
    }
  }
}
```

- prod 使用独立 prod 键和运行 ID。platform 必须唯一等于 SUPABASE_URL。每个 profile 均按原账号独立维护，空 profile 使用 default。dbHost 取 URL.host。fileBuckets、history 和 markerHash 可省。history 只接受经独立核验的成功部署回执，容器使用 image-sha256 和裸 SHA256。revision 也可为原始 sha256:… 或 null。无证明不得补写。
- 若 FC 读取身份限定在资源组内，先独立核对该 profile 的原始资源组，在不可变 pins 的 profile 中填写 `fcResourceGroupId` 并核实同组 `fc:ListFunctions` 权限。仅当应用未部署、无在服端点和回执，且 GetFunction 返回 403 AccessDenied 时，允许按该组和精确函数名查一次。只有明确的空列表且无下一页才能作为组内缺失证据。存在同名函数、响应不完整、权限不足或归属不清均停止，禁止把 403 直接当作 404。
- 将检查点和报告分别放在 Git 外两个互不嵌套的现有 0700 目录中。同一运行保持目标、密钥、构建与 pins 不变，每个运行 ID 仅允许一个执行进程。
- 本版检查点格式为 a1-batch-v1。未接管的旧演练请使用新运行 ID 从盘点开始。不要跨版本混用检查点。若发现已提交的旧版接管，先核实原始回执，禁止重置状态或重复切换。

## 批次核验与职责

迁移工具从平台和云资源直接读数。无需持续生成业务或网关 JSON 文件，也没有五分钟刷新要求。HMAC 保护本地检查点完整性。只在受控执行环境注入权限，不在运行中的业务服务启动第二个发布器。

| 时点 | 谁检查什么 | 不通过时 |
|---|---|---|
| 迁移前 | QA 留存静态和 Data 样例的旧 URL、登录回跳、退出、有效 Session、旧客户端、匿名和组织内外权限、Cron 计划与执行基线。内部 API 负责人抽测有授权和无授权的安全请求 | 缺基线或探针可能改业务数据时暂停 |
| activate 或 resume 开始 | CLI 全量核对清单、孤立对象、物理归属、平台权限、API 授权意图与已发布集合，集中只读核对关联 Kong | 不切换新应用 |
| 每次切换前后 | CLI 重读当前应用及授权双端传递关联的所有成员，核验目标、源修订、组件成员和授权。事务内按代次、锁和数据库修订切换，外部探测在锁外 | 停止后续写入，按原回执核实是否需要冻结 |
| 批次结束 | CLI 再做全量对账与集中 Kong 核对。QA 复测基线和允许、拒绝调用，运维对照整个窗口的云审计、仓库、网关、部署、对象、凭据和任务记录 | 有非预期写入、重复执行或缺证均不得签核。部分业务异常可能到此时才发现 |

**Kong 只读范围。** 无关联网关时不发 Admin 请求。有关联时，沿用 Cloud API 的可信 registry 配置、APP_API_GATEWAY_ENVIRONMENT_ID、APP_API_STAGE_ONE_ENABLED、APP_API_KONG_MODE、APP_API_DIRECT_KONG_ENABLED=true 和受信的 APP_API_DIRECT_KONG_ADMIN_ORIGIN。保留现有允许名单，不得临时扩大。受控进程需可读 app_api_registry 和 Kong Admin 的路由、服务、插件、消费者及 ACL，只发 GET。禁止通过重发路由或重签凭据来消除差异。配置读回不验证实际凭据能否调用，QA 仍须验证实际请求并留存脱敏结果。

当前适配器只支持已登记的杭州 Dev 单一 registry 网关。P0 记录过两个关联网关，接管前应重查。多网关、静态模式、Prod 有关联但无可信适配器或读回失败时，停止本次全量接管。不得删除关联、套用 Dev 地址或将数据库回执当成实际网关证据。

## 执行与恢复

在 services/fc 下运行。以下源码命令需要开发依赖。使用匹配构建的运行镜像时，用 `node dist/lib/app-environments/cli.js` 替换源码启动命令。

```sh
node --import tsx src/lib/app-environments/cli.ts inventory --deployment dev --run-id dev-001 --out /private/a1/reports
node --import tsx src/lib/app-environments/cli.ts shadow --deployment dev --run-id dev-001 --out /private/a1/reports
node --import tsx src/lib/app-environments/cli.ts shadow --deployment dev --run-id dev-001 --out /private/a1/reports --apply
```

首次登记会改变关联修订。工具重新读取全部关联成员，在双端齐备后登记映射。若提示 api_unverified，先核实平台映射、授权和未决操作。完成后复核候选。

```sh
node --import tsx src/lib/app-environments/cli.ts verify --deployment dev --run-id dev-001 --out /private/a1/reports
```

- shadow --apply 写入候选，后续 activate 和 resume 也会写库。inventory 与 shadow 预检通过只说明可以准备候选。verify 比较原始字段摘要、重新采集的全量物理证据、实际迁移表、双默认值、绑定、配置、版本、平台授权和关联修订。Kong 实况由 activate 和 resume 在批次边界验证，单独 verify 成功不能代替批次通过或业务验收。任一缺失不得据此放行。历史变量水位无法与已保存的旧修订唯一对应时保守报差异，需另行查证。
- 退出 0 表示该步骤全量 PASS 或 PASS_WITH_WARNINGS。退出 2 表示 BLOCKED、SKIPPED 或 UNPROCESSED。退出 1 表示探测异常、目标或证据无效、清单或数据差异。失败后停止，检查文件权限、运行身份、证据和受控日志。SIGINT 或 SIGTERM 在步骤边界停止。已提交的候选按固定初始映射重读，原 run ID 重试。禁止手改检查点、删除映射、重放外部写入或自动覆盖旧基线。
- 报告使用按部署生成的 ID 摘要及固定分类。私有目录中的 inventory 为不可覆盖的原始字段摘要，candidate 文件记录逐应用映射，shadow 与 verify 保存最近成功的整批回执。再次写入 shadow 会使旧验收失效，失败或中断的 verify 不保留此前成功。验收进程通过 auditRun(options, process.env).load("inventory") 和 load("verify") 读取受保护数据。Receipt 包含完整 appId、initialId、code、sourceRevision、targetRevision、apiRevision、generation、phase、appIds 和 checkedAt。切换前仍须按原清单重新采集，在锁内比对 sourceRevision、amux.app_environment_audit 返回的 targetRevision 和完整关联修订。严禁将报告或旧回执单独作为放行依据。

## 历史版本首次发布

A1 迁移不更新 FC。历史部署的 `not_rebuildable` 仅提示缺少可验证的重建依据。即使当前实例仍在服，或 OSS 有旧 ZIP，也不能据此认定可以回滚。接管与首次发布均无需独立恢复证明。仍须核对实际资源归属、集中网关和授权。Prod 接管前按下文取得用户确认。

完成接管验收后，存量应用沿用现有发布预检和 FC LATEST 原地更新流程，不改绑 HTTP Trigger 或域名。切换代次、租约、冻结或云端结果未决仍可能阻止写入。只在隔离测试应用演练首次发布。更新可能覆盖旧代码并使旧凭据失效，迁移的逻辑退回无法还原业务版本。凭据复用归 A2，FC Version 和 Alias 手动回滚归 C1。

## 全量切换

先完成 Gate 1，确认兼容 Cloud API 全量部署、旧 worker 已排空或受代次保护，保持新创建模式关闭。迁移 20261227141200 改变源修订，先按上文重新执行 inventory、shadow 预检、shadow --apply、verify。确认已留存 QA 基线并暂停冲突管理写入。

```sh
node --import tsx src/lib/app-environments/cli.ts activate --deployment dev --run-id dev-001 --out /private/a1/reports --apply
# 仅在中断后确认现场，再用以下命令续跑
# node --import tsx src/lib/app-environments/cli.ts resume --deployment dev --run-id dev-001 --out /private/a1/reports --apply
node --import tsx src/lib/app-environments/cli.ts verify --deployment dev --run-id dev-001 --out /private/a1/reports
```

- 正常只执行 activate 和最后的 verify。核对 activate 或续跑的最终退出码及批次报告。中断后先对账，再用原运行 ID 执行 resume。accepted 保存单次切换前的验收，checked 保存已核实的切换回执摘要。应答丢失先读数据库回执和现场，不重放已提交操作。保留数据库回执和本地检查点。
- 退出 2 时，refresh_verify 表示此前验收已失效，解决异常并重新 verify 后 resume。cutover_busy 表示等候写操作结束并重核源修订。
- 退出 1 且出现 gateway_unverified 表示无法核实网关配置，须暂停并检查关联和 Admin 可达性，已提交的应用不会自动退回。未通过批次不得开启新建模式。
- 应用新增、删除、归属变化、孤立对象变化或源漂移均停止。先独立调查，未接管时只废弃未激活候选。使用新的 run ID 和全量清单重走所有步骤，沿用同一受控检查点目录、发布身份和密钥。既有 active 应用须从新清单开始就已激活，原 run 的 accepted、checked、原始字段摘要及数据库回执全部匹配才计入，禁止重复切换。若漂移发生在切换后复核前，缺原验收、现场已变化或无法证明连续性，必须暂停切换、人工对账并制定前滚迁移，禁止补写成功文件。
- 正常 Cron 领取、运行日志和存储用量计量不改变配置摘要，可继续 resume。请求体、请求头、计划或配额变更仍会改变摘要。切换事务单独记录调度游标、运行记录及存储计量水位，任一变化都会拒绝回退。集中验收仍须核验漏跑、重复执行与非预期写入。
- 切换后现场矛盾时，工具停止并调用 freeze_environment_writes 冻结该次接管的管理写入，回读 frozen=true 才报告 writes_frozen。freeze_unconfirmed、进程崩溃、观测链路中断或无法辨认回执时，操作员须立即在管理入口停写，查 app_environment_cutover 和 app_environment_audit 并由 DBA 核实冻结范围。保留健康访问，记录最后阶段和写入方。没有自动解冻或回滚。旧投影、源、授权、代次完全一致且无新操作、审批或多环境历史时，DBA 可单独评估 revert_app_environment。取回执的 appId、sourceRevision、generation、resultRevision、apiRevision、initialId、deployment、runId 顺序传参。回退后须验证 shadow 和代次 2，禁止重置代次重跑。冻结后需受控人工前滚，禁止恢复整库或回滚业务版本。

## 新建与增量

全量接管并复核后再由部署负责人开启新创建模式。刷新全量清单，任何新增都使用新 run 重新核对，旧窗口产生的应用按同一流程切换。新模式应用须核对平台返回的环境身份、creation-v1、单一活动初始环境、双默认值、源与目标修订及资源归属。QA 对照真实创建或 Copy 记录，复测 e- 地址。不得将非预期写入归为测试操作。新建应用无需再次切换，增量窗口仍须完成整批核验。

## Prod 接管前由用户确认

Prod 使用独立运行身份、清单、审计密钥和运行 ID。保留 Dev 兼容性测试证据和现网基线，A1 无需独立 QA 数字签名。通用发布授权不能代替本批接管确认。

1. 依次执行全量 inventory、shadow 预检、shadow --apply、verify。保持新创建模式关闭。核对退出码为 0、清单总数等于 PASS 与 PASS_WITH_WARNINGS 之和、警告均有解释、无未处理项和非预期差异。不得筛选应用或跳过缺失项。
2. **在 activate 前停下。** 向用户提交 Prod 运行 ID、提交和镜像摘要、应用数量、告警与孤立资源、校验结果、回退条件和本次 verify 报告的 `approvalId`。等用户明确同意本批接管，记录确认人、时间、确认原文和对应报告。确认码只匹配校验批次，确认人身份由审批记录核实。
3. 确认后仅为本次 activate --apply 进程注入 `APP_ENVIRONMENT_APPROVED_VERIFY`，值为获批报告的 `approvalId`。禁止自动读取报告放行、预填或在常驻服务中配置。每次切换前 CLI 核对 HMAC 检查点、运行身份、清单和校验回执。确认码自校验起有效 24 小时。
4. 中断时先对账。原批次仍获准且校验有效时，resume --apply 沿用该确认码。校验失效时仅可核对已有切换，不能新增切换。重跑 verify 会立即作废旧确认码，失败时不签发新码。过期须重验，任何新码均须重新取得用户确认。
5. 完成后清除进程变量，执行最终全量 verify 和业务兼容性复测，核对回执和差异后关闭 A1。新创建模式和 A2 按各自手册另行决定。

## 存量 FC 接管核验

仅命名模式为 `legacy` 或 `app_code` 且平台状态为 `live` 的存量应用适用。仍需核对账号、区域、Function 身份、应用归属、HTTP Trigger、路由、端点和实际制品。存在当前回执时校验实际身份、制品、部署标记和修订，冲突时停止。容器要求解析出的镜像摘要和明确的 Active、Successful。ZIP 允许状态缺项并报告 `zip_status_missing`。失败、更新中、禁用、所有权冲突、未决操作和采集错误均不得切换。

无当前回执时以账号、区域、应用、Function ID、制品类型和实测校验值生成稳定的 `legacy-adoption:<SHA256>`，在审计报告标明 `legacy_adoption`。保留源发布历史和配置水位。Shadow 使用现有文本 source_ref 及资源绑定的 version，当前部署指向经现场核验的接管记录，Git、历史制品摘要和最新尝试指针为空，recoverable 为 false。verified_at 只表示接管核验时间。不得把最近一次尝试、仓库 HEAD 或旧 ZIP 当成实测版本。

使用新运行 ID 从 inventory 开始。逐步核验报告、绑定及版本读回，发现漂移即停。迁移不改写 FC、环境变量、凭据、Trigger 或域名。失败更新的旧版本识别、原生环境和正常发布仍沿用严格验证。入口业务行为须另行回归。

若未激活候选的在服版本已改变，预检返回 `adoption_candidate_changed`。先核对变更来源和旧候选，按漂移处理流程废弃未激活候选后再重新盘点。禁止覆盖、忽略或自动删除既有部署。

### Prod 存量应用缺少归属标记时的独立核验

仅离线 A1 使用。先用独立只读任务比对平台已保存的应用编码、成功部署操作及内网端点和 FC 实况。按团队、应用逐条核对，任务应检查采集前后源修订一致。任何无法追溯的绑定均须停下。不要修改 FC、补写历史回执或从本次迁移进程生成自己的授权清单。

- 在受控的不可变配置中，按 profile 固定 `legacyBindings`。键为应用 UUID 的 SHA-256，值为下列数组紧凑 JSON 的 SHA-256。摘要均按 UTF-8 计算，输出小写十六进制。
  `[account,region,teamId,appId,appCode,lastDeployId,functionId,triggerId,endpoint,kind,checksum,sha256(marker ?? "")]`。容器使用 image-sha256 和裸摘要，ZIP 使用 fc-zip-checksum 和十进制字符串。
- 限定 live、app_code、最近部署成功、无在途操作、无环境标记及任何部署回执的老应用。要求直接匹配平台记录的私网触发器。维护窗口内重新读取函数、触发器及制品，任一缺项、归属变化、历史冲突或遗漏均停止。继续保留 legacy_adoption 标识及不可恢复状态。
- 本批同时固定 `prod.orphanProof`。独立任务逐版本对 apps/ 下所有未匹配前缀采集 `[account,region,bucket,prefix,object,version,latest,deleted,size]`。使用版本读取器规范化的标识。逐行 JSON 编码后按字符串排序，再对整个字符串数组的紧凑 JSON 取 SHA-256 作为 detailDigest。核对 prefixes、versions、deletes、latest、active 数量及每个对象唯一最新版本为删除标记。禁止删除历史、仅核对数量或对活动对象放行。
- Inventory 保存原始前缀摘要和已验证的 orphanProof。Shadow、Verify 和接管前重新采集。保留受保护的批次配置、检查点与独立核验记录。复查失败时停止本批，按上文漂移处理。配置及摘要清单不要写入源码或公共日志。
