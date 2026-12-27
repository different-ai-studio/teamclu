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
    "operationsReadback": "/private/a1/observations/ops.json",
    "apiReadback": "/private/a1/observations/gateways.json",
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
- 将检查点和报告分别放在 Git 外两个互不嵌套的现有 0700 目录中。读回文件使用另一受控目录中的绝对路径，以当前用户拥有的 0600 普通文件原子替换。所有上级目录均由可信运维身份控制。每个文件上限 16 MiB。外部读回的真实性由采集者负责，工具不签发这些证据。不得从工具报告、客户端请求或待验证的数据库投影填充实测结果。
- 同一运行仅更新读回文件内容。不得变更 pins、密钥、运行起点、构建或目标。同一 run ID 串行运行一个采集进程。使用独立运行 ID 重建发生源漂移的基线，保留原记录。HMAC 保护私有文件完整性，不能防止有权控制密钥的操作员伪造证据或回放整套旧文件。

## 两个只读证据文件

operationsReadback 由独立运维审计和 QA 采集。全量每应用一行，包括未部署和已卸载应用。所有时间采用 UTC ISO 毫秒，观测时间须在过去五分钟内。startedAt 不晚于首次清单采集，同一运行保持不变。

```json
{
  "platform": "https://platform.invalid",
  "deployment": "dev",
  "runId": "dev-001",
  "startedAt": "2026-12-27T01:00:00.000Z",
  "records": [
    {
      "appId": "00000000-0000-0000-00a1-000000000001",
      "observedAt": "2026-12-27T01:01:00.000Z",
      "entry": "<64 lowercase hex>",
      "access": "<64 lowercase hex>",
      "tasks": "<64 lowercase hex>",
      "mutations": 0
    }
  ]
}
```

- entry、access、tasks 各为独立实测结果的 SHA256 小写十六进制。统一固定采样身份、请求与排序规则，按完整 ID 排序集合并排除采集时间。entry 覆盖实际主机、私有回源、版本、旧客户端和有效会话的入口结果。access 覆盖匿名、组织内外、直接和继承权限、登录与退出、路径规则、各网关启停及实际授权。tasks 覆盖逐项 Cron 启停、重复调度和业务执行结果分类。只记录非敏感结果的摘要，绝不记录请求体、凭据、Cookie、签名链接或业务内容。缺少任何必测样本时不签发该项。
- mutations 为从 startedAt 到 observedAt 的累计非预期写操作数。独立核查云审计、仓库、网关、部署、对象、凭据签发、任务和权限变更。即使结果被恢复也要计数。审计未覆盖全部时段或来源时不得报零。新建应用和验收测试没有自动豁免，安排在独立时段。旧集合增删一律失败。

apiReadback 由独立网关运维采集。每条观测必须带上与本次 --run-id 一致的 runId。缺失或跨运行的观测即使在五分钟内也会被审计拒绝。每应用一行，包括空网关及无关联应用。每条记录均按以下结构，空关联时 appIds 仅含自身，gateways 和 edges 均为空数组。不同网关和禁用路由分别保留，部分生效时保留实际子集。

```json
[
  {
    "deployment": "dev",
    "platform": "https://platform.invalid",
    "runId": "dev-001",
    "observedAt": "2026-12-27T01:01:00.000Z",
    "appId": "00000000-0000-0000-00a1-000000000001",
    "state": "ready",
    "revision": "<64 lowercase hex>",
    "appIds": ["00000000-0000-0000-00a1-000000000001", "00000000-0000-0000-00a1-000000000002"],
    "gateways": ["00000000-0000-0000-00a1-000000000003"],
    "edges": [{
      "routeId": "00000000-0000-0000-00a1-000000000004",
      "gatewayId": "00000000-0000-0000-00a1-000000000003",
      "providerAppId": "00000000-0000-0000-00a1-000000000001",
      "method": "GET",
      "path": "/internal/api/v1/items",
      "enabled": true,
      "intended": ["00000000-0000-0000-00a1-000000000002"],
      "actual": []
    }]
  }
]
```

所有 UUID 数组升序且唯一，edges 按 routeId 升序。revision 取同一观测窗口的 amux.app_environment_api_evidence 完整关联修订。actual 由独立网关读回及实际请求验证。不得复制数据库推断结果，不传 staged。旧应用尚未登记时该 RPC 返回 wait，inventory 只冻结旧路由、授权摘要和运维实测。直到关联全部登记、读回完成并比对通过，工具才会登记边。

## 执行与恢复

在 services/fc 下运行。先准备 operationsReadback。已有映射时同步准备 apiReadback。

```sh
node --import tsx src/lib/app-environments/cli.ts inventory --deployment dev --run-id dev-001 --out /private/a1/reports
node --import tsx src/lib/app-environments/cli.ts shadow --deployment dev --run-id dev-001 --out /private/a1/reports
node --import tsx src/lib/app-environments/cli.ts shadow --deployment dev --run-id dev-001 --out /private/a1/reports --apply
```

首次登记产生新初始 ID，关联修订随之变化。若返回 api_unverified，按新修订刷新两个文件，用相同参数重跑 shadow --apply。每组所有应用完成登记后才会补齐关联。成功后再次独立采集两个文件，观测时间必须覆盖 shadow 完成时刻，再执行复核。

```sh
node --import tsx src/lib/app-environments/cli.ts verify --deployment dev --run-id dev-001 --out /private/a1/reports
```

- shadow --apply 写入候选，后续 activate 和 resume 也会写库。inventory 与 shadow 预检通过只说明可以准备候选。verify 比较原始字段摘要、重新采集的全量物理证据、实际迁移表、双默认值、绑定、配置、版本、授权及独立读回。任一缺失不得据此放行。历史变量水位无法与已保存的旧修订唯一对应时保守报差异，需另行查证。
- 退出 0 表示该步骤全量 PASS 或 PASS_WITH_WARNINGS。退出 2 表示 BLOCKED、SKIPPED 或 UNPROCESSED。退出 1 表示探测异常、目标或证据无效、清单或数据差异。失败后停止，检查文件权限、运行身份、证据和受控日志。SIGINT 或 SIGTERM 在步骤边界停止。已提交的候选按固定初始映射重读，原 run ID 重试。禁止手改检查点、删除映射、重放外部写入或自动覆盖旧基线。
- 报告使用按部署生成的 ID 摘要及固定分类。私有目录中的 inventory 为不可覆盖的原始字段摘要，candidate 文件记录逐应用映射，shadow 与 verify 保存最近成功的整批回执。再次写入 shadow 会使旧验收失效，失败或中断的 verify 不保留此前成功。验收进程通过 auditRun(options, process.env).load("inventory") 和 load("verify") 读取受保护数据。Receipt 包含完整 appId、initialId、code、sourceRevision、targetRevision、apiRevision、generation、phase 和三个时间戳。切换前仍须按原清单重新采集，在锁内比对 sourceRevision、amux.app_environment_audit 返回的 targetRevision 和完整关联修订。严禁将报告或旧回执单独作为放行依据。

## 历史版本首次替换

**启用前的外部依赖**　部署负责人须在每套部署执行 activate 前交付独立复核服务，验证签发者、证据时效、撤销机制和受控调用权限，留存成功演练与拒绝过期证明的记录。未就绪时停止切换。仓库仅提供受控登记 RPC 和数据库回归测试。CLI 不签发恢复证明，SQL 仅校验登记参数与平台状态，无法验证外部原件、签名或实际恢复能力。

切换后由独立复核服务核验原账号、地域、应用、环境、实际部署 UUID 和代次，关联真实部署回执、内容摘要及成功恢复演练或已验证的旧实例切回记录。核对独立签发者、时效及当前仍在服的同一部署后，仅受控服务角色可调用 amux.record_environment_recovery(p_app,p_environment,p_deployment,p_generation,p_kind,p_evidence_hash)。p_deployment 取当前部署行主键。p_kind 仅在可重建且已验证时用 verified，独立证明可切回但不能重建时用 retained_instance。最后一项为经验证证明原件的 SHA256 小写十六进制。不得采用用户自报、函数存在、候选检查点或人工勾选代替。缺证、代次变化或未决操作均保持禁止替换。

证明原件必须绑定环境当前代次。历史部署本身的代次为 0，不能用它代替 p_generation。登记后，预检按当前代次 G 准入，操作推进至 G+1。相同操作重试、调用提供方前和最终提交均核对准入代次 G。预检取消、租约过期或操作失败后，即使旧部署仍在服务，也须先确认操作已结束，按新的当前代次重新复核、签发和登记。过期预检须先单独取消。禁止把旧摘要改填新代次。切换期间保持管理停写，完成整批验收后再登记。

## 全量切换

先完成 Gate 1 并确认上节独立复核服务已交付，确认兼容 Cloud API 全量部署、旧 worker 已排空或受代次保护，保持新创建模式关闭。迁移 20261227141200 改变源修订，先按上文重新执行 inventory、shadow 预检、shadow --apply、verify。保持独立采集进程连续刷新两份读回。各主机时钟必须同步，观测时间取实际探测起点，不能取文件写入时间。

```sh
node --import tsx src/lib/app-environments/cli.ts activate --deployment dev --run-id dev-001 --out /private/a1/reports --apply
node --import tsx src/lib/app-environments/cli.ts resume --deployment dev --run-id dev-001 --out /private/a1/reports --apply
node --import tsx src/lib/app-environments/cli.ts verify --deployment dev --run-id dev-001 --out /private/a1/reports
```

- 正常只执行 activate 和最后的 verify。中断后才执行 resume。每轮全量检查，按完整 UUID 顺序最多切一个应用。accepted 文件保存该次切换前的验收，committed 记录读到数据库提交回执的时间，checked 记录切换后复核成功的回执摘要。两项观测必须严格晚于提交回执、验收及首次读到已提交状态的时间。数据库和文件都必须保存。应答丢失先读回执和现场，同一动作已提交就不再调用。运行中的应用仍沿用原地址。
- 退出 2 时，refresh_post_commit 要求重新实测入口、权限、任务、业务操作和网关，再用相同参数 resume。首次读回执前进程崩溃时，第一次 resume 会先建立观测时间边界。refresh_verify 表示候选验收超过五分钟，刷新两项读回并重新 verify 后 resume。cutover_busy 等待写操作结束，再核对源修订。禁止并行启动相同 run 的进程。全量复采成本随应用数增加，窗口不足时分次续跑，禁止漏项。
- 应用新增、删除、归属变化、孤立对象变化或源漂移均停止。先独立调查，未接管时只废弃未激活候选。使用新的 run ID 和全量清单重走所有步骤，沿用同一受控检查点目录、发布身份和密钥。既有 active 应用须从新清单开始就已激活，原 run 的 accepted、committed、checked、原始字段摘要及数据库回执全部匹配才计入，禁止重复切换。若漂移发生在切换后复核前，缺原验收、现场已变化或无法证明连续性，必须暂停切换、人工对账并制定前滚迁移，禁止补写成功文件。
- 正常 Cron 领取、运行日志和存储用量计量不改变配置摘要，可继续 resume。请求体、请求头、计划或配额变更仍会改变摘要。切换事务单独记录调度游标、运行记录及存储计量水位，任一变化都会拒绝回退。独立观测仍须核验漏跑、重复执行与非预期写入。
- 切换后现场矛盾时，工具停止并调用 freeze_environment_writes 冻结该次接管的管理写入，回读 frozen=true 才报告 writes_frozen。freeze_unconfirmed、进程崩溃、观测链路中断或无法辨认回执时，操作员须立即在管理入口停写，查 app_environment_cutover 和 app_environment_audit 并由 DBA 核实冻结范围。保留健康访问，记录最后阶段和写入方。没有自动解冻或回滚。旧投影、源、授权、代次完全一致且无新操作、审批或多环境历史时，DBA 可单独评估 revert_app_environment。取回执的 appId、sourceRevision、generation、resultRevision、apiRevision、initialId、deployment、runId 顺序传参。回退后须验证 shadow 和代次 2，禁止重置代次重跑。冻结后需受控人工前滚，禁止恢复整库或回滚业务版本。

## 新建与增量

全量接管并复核后再由部署负责人开启新创建模式。刷新全量清单，任何新增都使用新 run 重新核对，旧窗口产生的应用按同一流程切换。新模式应用在 operationsReadback 对应记录增加 native 对象，包含 initialId、code、sourceRevision、targetRevision、businessOperation。由独立 QA 核对创建或 Copy 的真实业务记录、初始映射、e- 地址实测和资源归属，businessOperation 取该证据 SHA256 小写十六进制，同一运行保持不变。严禁将非预期写入排除在 mutations 外。必须同时满足 environment_code、creation-v1、单一活动初始环境、双默认值、独立入口与网关实测。仍要完成全量影子和复核步骤，新模式应用不会再次切换。无法核实则阻断。

## Prod 签核

独立 QA 在 Dev 全量通过、增量结清、T01–T10 与 M1/M2 逐项留证且 Cloud API、DBA、QA、内部 API 负责人确认后签发。Prod 必须独立部署、独立运行身份、独立清单和运行 ID，沿用相同候选 commit 和 buildDigest。仅用获准的无副作用请求。按 Dev 同一顺序全量执行，不允许指定应用或灰度。

由发布系统在首次 inventory 前为 prod pin 增加 devPlatform（真实 Dev HTTPS 平台地址）、qaPublicKey（可信 Ed25519 SPKI 公钥 PEM）和 devAcceptance（独立 0600 文件的绝对路径）。签名私钥始终由独立 QA 控制。文件包含 body 和 signature，签名为对 UTF-8 的 JSON.stringify(body) 做 Ed25519 签名后的 Base64，保持字段顺序。body 必填字段如下。

- deployment 固定 dev，platform 等于 devPlatform，runId 取 Dev 验收运行 ID。prodPlatform、prodRunId 分别绑定目标平台和运行。commit、buildDigest 与部署固定值完全一致。
- verdict 固定 PASS，issuedAt 为 UTC ISO 毫秒，签发后 24 小时内有效。total 和 passed 为相等的正整数，含已解释警告。inventoryDigest 取 Dev 最终全量清单 SHA256。tests 为 T01 至 T10 十个键，每个值为该通过用例的证据 SHA256，均用小写十六进制。保留原始输入、期望、实际值与签核记录以备独立复核。签核过期后由 QA 重新核验、原子替换文件。
- 工具验证签名和绑定，不生成验收结论。只有最终 verify 的全量 PASS 与 PASS_WITH_WARNINGS 之和等于最新清单数、无未处理项和非预期差异，且实际兼容性测试通过，才可关闭 A1。
