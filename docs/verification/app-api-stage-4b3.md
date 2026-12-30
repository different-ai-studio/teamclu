# Stage 4B.3 · 本地验证

**Task 7 本地部分已确认结项。** 结项证据为下文无延迟复验。2026-12-29 的[运行时与分离 owner 升级记录](app-api-stage-4b3-runtime.md)更新了下文的依赖状态。4B.2 已结项。真实部署生命周期、已切换 A2 的全量回归及杭州 dev 联合验收仍未完成。

## API3 · C1 Task 11 合成契约

**本地 4 组通过，真实联验待授权。** 在 services/fc 下执行 `node --import tsx --test test/app-environments/c1-api-serving.test.ts`。同团队 A.Test → B.Prod 与 A.Prod → B.Test 使用相同 ZIP 摘要、独立网关与凭据。交叉替换端点、授权或 ACK 均拒绝。撤销一条授权后另一条仍通过本地校验。回滚重选相同版本时，即使部署与 Kong 摘要未变，旧选择回执也无效。候选、重建的 Function、失效绑定、损坏或吊销的凭据、缺失部署证明与未来代次均拒绝。

多环境侧应按环境读取最新已提交的成功切换，关联当前 serving 版本、原部署与操作绑定修订。将 T6 result 的 operationId、generation、servingDeploymentId、to 分别映射到 ServingSelection 的 operationId、selectionGeneration、deploymentId、versionId。deploymentGeneration 和 releaseId 取原部署，另核对 environmentId、functionId、bindingRevision。夹具中原部署代次 8 和 7，选择代次 11，后续未改变在服指针的尝试使环境代次达到 12。业务 version 保持独立。

内部 API 侧需在发布时固定两端选择记录，按网关核对独立观测的 Kong ACK，禁止回放时补填当前选择。落库前在同一事务重新核对授权、两端最新选择、身份、网关和投影代次。Alias 回读仅证明版本选择。发布 ACK 和卸载逐网关撤出 ACK 分开核验。

`matchSelectedEdge` 只比较合成输入。仍缺真实事务读取与复核、FC 数字版本和受保护入口读回、Kong 生效与撤出观测、真实切换回滚及连续流量证据。未接线、未改 SQL 或存量禁用路由，保留 B1 阻断和平台 invoke 关闭状态。

## API3 联合验收（Task 7 时点）

多环境任务已确认以下分工和双链路夹具。D1 在 dev 已通过。D2 已验证独立部署、同名表、文件和变量隔离、跨 schema 拒绝、STS 和更新连续性。[Cron 修复 #2776](https://github.com/different-ai-studio/teamclu/pull/2776) 已合并，仍需部署复测。D3 回收和 C1.2 真实切换与回滚尚未完成。

1. 多环境侧核验提供方环境 Admin、普通成员、受保护变更拦截和真实部署，交付两端环境 ID、网关、attempt、generation、binding revision、制品摘要和切换记录。未授权使用已有网关依赖的 App 开第二环境。保留 B1 阻断，双方审核受控接线后再做线上验证。
2. 在隔离的同团队样例上分别建立 A.Test → B.Prod 和 A.Prod → B.Test，方法与路径均为 `GET /internal/api/v1/items`。内部 API 侧从零授权开始核对凭据、Kong 期望代与实际代、真实 App 请求 ID、上游命中与验签。验证错误组合被拒绝，既有禁用记录不复活。
3. 多环境侧执行相同制品重发、并发失败、切换和回滚。内部 API 侧核对旧回执无效，持续采样兄弟链路。单独撤权后记录首次拒绝和稳定拒绝，保留链路无失败。禁止以控制面写入时间代替生效时间。
4. 下线时内部 API 侧按操作、环境、网关、身份、Secret、代次和绑定修订核对逐网关撤出 ACK。部分、未知或过期 ACK 保留引用并阻断复用。齐备后由多环境侧在成功事务内完成退役。重发须使用新身份和新值，旧身份不得恢复。最后核对存量基线和临时资源清理。

## 4B.2 合并前分离角色演练

使用本地隔离 PG 17.6，在 `7a86d0ca1` 的 304 条迁移上按顺序加载 [#2770](https://github.com/different-ai-studio/teamclu/pull/2770) 的 `cdc77d4cc` 五条 SQL。将 amux 表和 INVOKER 函数交给 NOLOGIN、NOINHERIT 的 `teamclu_migration_owner`，旧 DEFINER 和依赖视图保留原 owner。五条 SQL 连同同批次的 CREATE OR REPLACE 均执行成功。未模拟 RDS 事件触发器、真实旧 owner 全部权限或发布账本。

| 新 owner 具备的跨角色权限 | 本地 pgTAP 结果 |
| --- | --- |
| 无下列三项 | 全量 181 个文件中 5 个新增文件失败，原 176 个通过 |
| 仅两个快照函数可执行 | 新增 5 个文件中 4 个因依赖视图不可读失败 |
| 仅锁函数和视图可用 | 新增 5 个文件中 3 个因快照读取函数不可执行失败 |
| 三项齐备 | 全量 181/181，零隔离 |

杭州 dev 需按下列只读查询独立回读。仅在目标数据库和对象归属均正确时评估缺项。不得向用户角色放权或修改旧 DEFINER 的所有者。

```sql
select current_database(), session_user, current_user,
  has_function_privilege('teamclu_migration_owner',
    'amux.lock_environment_snapshots(uuid[],uuid[])', 'EXECUTE') as can_lock,
  has_function_privilege('teamclu_migration_owner',
    'amux.read_environment_snapshot(uuid,uuid,uuid)', 'EXECUTE') as can_read,
  has_table_privilege('teamclu_migration_owner',
    'amux.environment_gateway_dependencies', 'SELECT') as can_check_dependencies;
```

## Task 7 后续复验与结项评估

**时钟偏差修复在本地通过。Stage 4B.3 仍待 API3 和杭州 dev 联合验收。** 复验代码为 `43fc501dd..1c996529d`。本次未部署、推送、开启平台 invoke 或修改共享环境。

### 无模拟延迟的真实 Kong

原验签将整秒 iat 与 App 本机时间向下取整后比较。即使两台机器只相差几毫秒，跨秒时也可能相差一个整秒。去掉 100 ms 等待后，旧实现再次出现已到达上游的 401。修复仅允许内部 RS256 的 iat 领先本机整秒值 1 秒，仍要求 0 < exp − iat ≤ 60，exp 到达即拒绝，nbf 未到即拒绝。登录和 FC 入口校验未调整。已复制旧 guard 的 App 需要更新代码并重新部署才能获得修复。

| 真实 Kong 独立运行 | 验签通过 | iat 领先接收采样时间 | 最大观测领先 | 热加钥 / 选择性撤权 / 全撤时的保留请求 | 选择性撤权首次 403 |
| --- | ---: | ---: | ---: | --- | ---: |
| 第一轮 | 681 | 28 | 64 ms | 170 / 240 / 114 | 4,992 ms |
| 第二轮 | 1,135 | 73 | 95 ms | 244 / 441 / 156 | 4,978 ms |

两轮均执行下文完整 8 代真实代理矩阵，显式开启各 1/1 通过，保留请求全部成功，未重试 401。统计只分析已验签 JWT，比较整秒 iat 与 App 调用 guard 前的时间，不能据此推算准确系统时差。完整的 +1 秒、+2 秒、零寿命、超长寿命、exp 和 nbf 边界由固定时钟测试验证。保留请求属于验签通过总数。下文单独的持久回执联调为首次测试结果，未在本轮重跑。临时 Kong、数据库容器和密钥目录已清理。

示例 14/14、写入器 11/11、FC 3,762 通过和 58 跳过、应用单测 5,745 通过和 9 跳过。FC 和写入器类型检查通过。FC 跳过项含需显式开启的实环境测试和本地 Supabase HTTP 不可达项。

### 2026-12-28 B1 核对（首次复验时的历史状态）

- [B1 #2769](https://github.com/different-ai-studio/teamclu/pull/2769) 和[成员权限修复 #2771](https://github.com/different-ai-studio/teamclu/pull/2771) 已合入 dev。多环境任务已开始试点，Test 手动 Cron 曾返回 302，[修复 #2776](https://github.com/different-ai-studio/teamclu/pull/2776) 核对时仍开放。未取得 D1 权限、D2 双环境独立部署、D3 回收全部通过的证据。
- [4B.2 #2770](https://github.com/different-ai-studio/teamclu/pull/2770) 在 Task 7 时尚未合并。当时仍需确认迁移和 owner 权限，区分已切换 A2 的 48 个基线失败与真实升级风险，完成 B1 与 API2/API3 联合切换。保留既有网关依赖拦截。
- 真实切流和手动回滚依赖多环境 C1.2。需用实际发版、回滚、下线与重新发行复验旧回执和身份隔离，再按 Task 8 核对代理探针、写入器、真实请求及清理记录。不能以本地投影或模拟回滚代替。

## Task 7 · 隔离真实 Kong 联合验收

**API2 本地代理矩阵通过。API3 仍待真实生命周期验证。** 代码范围 `635c883d6..22c477012`。本次仅使用合成应用、临时凭据和本地回环。平台 invoke 关闭。未访问杭州 dev、生产或香蕉。

### 持久回执与实际生效

补充联调在一次性 PostgreSQL 17.6 应用 313 条迁移，使用投影 SQL 夹具、合成部署和独立密钥。在本地进程中调用 Cloud API 的 createDirectController，RPC 以命名参数通过 psql 执行。授权与撤权分别提交，再运行控制器。Kong Admin 写入经过发布租约和写入标记，实际 HTTP 请求经 Kong 到本地 HTTPS App，由示例 guard 验证 RS256 和两端环境 ID。部署读回、挂载证明和 FC 就绪响应使用测试适配器，另要求真实业务请求通过。未连接真实阿里云 FC。该补充测试使用临时驱动，与下面可复跑的代理矩阵分开计时。

| 同次运行的事件 | 相对时间 | 观测 |
| --- | ---: | --- |
| 授权尚未发布 | 5 ms | 404，业务命中 0 |
| 第 7 代请求 | 4,812 ms | 200，业务命中 1。随后持久确认，edge_ready 为 true |
| 确认后复测 | 4,964 ms | 200，业务命中 1 |
| 撤权事务提交 | 4,968 ms | edge_ready 立即为 false |
| 第 8 代 Admin 回执 | 5,115 ms | routeCount 为 0，尚需核对代理 |
| 代理首次拒绝及复核 | 9,761 / 9,762 ms | 两次均 404，业务命中 0 |

撤权事务提交至首次观测拒绝为 4,793 ms，其中 Admin 回执后约 4,646 ms。此窗口内曾观测到 200。该值包含轮询间隔和本地传输时间，不能用作承诺上限。第 7 代请求为 `a9f3f40c-3b21-46c9-a372-fe90cc43ea7f`，attempt 为 `116177fd-a5e3-4fd0-899a-dd7875682bed`。授权与撤权的 job 分别为 `df4abebf-c897-4319-b361-55aabfa7093e` 和 `9dc85742-de4f-4e68-a6a3-a4b190bf93da`。

### 真实代理矩阵

[测试入口](../../services/fc/test/app-api/scoped-kong-live.test.ts)使用真实发布、Admin 读回和 App 验签，进程内生成快照和代次。下表来自最终一次独立运行。每次变更从开始发布计时。首次拒绝后额外连续检查 5 次，每次间隔 200 ms。拒绝项逐请求核对上游与业务计数均为 0。收敛前仍成功的请求单独计数。

| 场景 | 结果 |
| --- | --- |
| 旧插件与升级 | v1 流量 200，仅 v1 的插件对 v2 配置返回 400。升级后原 v1 仍 200，未授权的 v2 为 404 |
| A.Test → B.Prod | 精确 GET /internal/api/v1/items 返回 200，错误凭据 401，其他方法、路径、附加段、查询串和 Host 为 404 |
| 隔离 | 跨团队和异网关配置均被拒绝。真实外团队 Consumer 为 403，本网关未登记的另一网关凭据为 401。未运行第二套真实网关 |
| 同路径双目标 | A.Prod → B.Test 为 200，交换调用方各为 403。v1 断言和另一个环境的断言均被 v2 guard 拒绝 |
| 新增密钥 | 目标无密钥时 503，热挂载后 200。容器 PID 和 StartedAt 保持不变。v1 与已授权 v2 合计 34 次保留请求全过 |
| 同路由双 Caller → 选择性撤权 | 两方先均 200。撤去 A.Prod → B.Prod 后，18 次过渡成功，4,850 ms 首次 403。其余 48 次保留请求全过 |
| 全部撤权 | 两个目标累计 42 次过渡成功，3,824 ms 均为 404。v1 的 39 次保留请求全过 |
| 模拟退役和重发 | 删除精确签名绑定和 Consumer。同一环境新发凭据和新密钥，重新授权前 404，之后新凭据 200、旧凭据 401、旧密钥签发的 JWT 在新 guard 上被拒绝。再次撤权 4,935 ms 后 404 |

旧 JWT 在原密钥继续使用时按原 exp 自然到期。上表为初次联调，当时使用了 100 ms 固定延迟。这项临时处理已删除。当前时钟复验和结项判断见文首。

<details>
<summary>最终一轮的快照、部署及请求证据</summary>

以下仅保留合成 ID、摘要及每阶段首个匹配期望的样本，选择性和全量撤权记录首次拒绝。

阶段 | 期望代 / 发布回执代 | attempt 列表 | 请求 trace | 快照 SHA-256
---|---|---|---|---
legacy | 1 / 1 | 84c99bed-c247-4eba-956d-55909eabc646 | dee0eeda-9e87-4318-b923-01706096a965 | a5a24391e7e2c77ee8c107e8e7c65cf03890a9f4db555dcd8f44bbbfd26f57df
grant | 2 / 2 | 84c99bed-c247-4eba-956d-55909eabc646<br>1e8eb0f1-2149-4754-a32a-1ee041604fd6 | 85468d14-035c-4f55-be70-a91d2cc3ebe6 | 824026ad9d88daf136c98adf2e98f05ff73482c9e5fd34292a9b6daa645168a8
add-target | 3 / 3 | 84c99bed-c247-4eba-956d-55909eabc646<br>1e8eb0f1-2149-4754-a32a-1ee041604fd6<br>dc52b4fe-caa9-4c46-85c3-86cdadc0e193 | c739282c-1140-4894-99e9-fdeb62974048 | a0712751b269cfe98ab56f0a33e2babb5d201d90f4e41db195698cb5fe382472
share | 4 / 4 | 84c99bed-c247-4eba-956d-55909eabc646<br>1e8eb0f1-2149-4754-a32a-1ee041604fd6<br>dc52b4fe-caa9-4c46-85c3-86cdadc0e193 | 3a576d61-4b9e-4b95-9141-6ddb113c3869 | a6ec87f25f402509b4740f7cd6807580571b5b916c3a115c1d2fe0a1687a1edc
selective | 5 / 5 | 84c99bed-c247-4eba-956d-55909eabc646<br>1e8eb0f1-2149-4754-a32a-1ee041604fd6<br>dc52b4fe-caa9-4c46-85c3-86cdadc0e193 | c5e4ff73-124d-40ea-917f-5f7255a69eee | 008172d0ffdb9afd97ab963296b6b130f803cd545bd4a0681dc0b25d91c4dcf6
withdraw | 6 / 6 | 84c99bed-c247-4eba-956d-55909eabc646 | ece72446-e4d4-400b-90a2-3988a70e2551 | 75c6a952805ed1c39cda65046e3e49c371df99e6591acf92b9bb4700bb3966b3
reissue | 7 / 7 | 84c99bed-c247-4eba-956d-55909eabc646<br>79552a24-fa34-4ce0-8586-7a8f83c21cfe | 7eebc71a-4ace-4423-976c-0547bb20f6a6 | 5961f08916968d42c7d72f360621f53fe72d6859e52666bd66ccb60878d2b7b9
final | 8 / 8 | 84c99bed-c247-4eba-956d-55909eabc646 | 3988ade9-f978-41ce-b1f8-911e3c920838 | 7603911bcdc5c6d9f19e85a3e65a98e15df06b28e4c4cf1531c8f6eab0f2c5a6

</details>

### 数据库和回归

| 项目 | 实测 |
| --- | --- |
| FC | 类型检查通过，3,817 项，3,759 通过、0 失败、58 跳过。跳过项含本地 Supabase HTTP 不可达、显式开启的实环境测试。真实 Kong 项另行开启，1/1 通过 |
| 写入器及示例 | 写入器类型检查通过，11/11。示例 12/12 |
| 空库与分离 owner | 两组各 186/186，0 隔离。仅 placement 函数使用独立 NOLOGIN、NOINHERIT、BYPASSRLS owner 和显式依赖权限 |
| 已切换 A2 的 4B.2 升级库 | 308 → 313，既有 Caller 复合引用完整，没有新增 scoped 身份、密钥任务或撤出队列。清除合成业务数据保留 A2 后全量 138/186，6 个 scoped 文件均通过 |
| A2 对照 | 原版 cdc77d4cc 的 308 条迁移，132/180。48 个失败文件及各自首条错误与升级库一致，含 18 个重复环境迁移主键、11 个 legacy_caller_disabled、8 个 stale_environment_operation。没有新增失败文件，升级全量仍未通过 |
| 竞态 | edge、retirement、withdrawal、scoped withdrawal 四套脚本分别在独立临时库通过 |
| 兼容性 | 旧申请、授权和路由 PUT 在任一端多环境时，切换默认前后均拒绝新请求。生命周期测试加固后在空库和已切换 A2 库单独复验，各 33/33。另用临时夹具验证 24 组幂等重放，无业务表增删改和授权复活。未实测 HTTP 错误映射 |

真实回滚尚未交付。[B1 操作限制](../../services/supabase/migrations/20261229120000_app_environment_b1_operations.sql#L255)仍阻止已有网关依赖的应用执行相应操作。本次验证了合成发版失败、替换版本、恢复制品、过期回执及代理重发，未完成真实并发发布、回滚、下线和重发的全链路验收。未解除 B1 限制，也未接入在役代理探针或开放共享 Secret 删除权限。

### 复跑与清理

在本机已有 Lima 控制连接、离线镜像、OpenSSL 和 Git 对象的前提下，从 services/fc 执行以下命令。可用 APP_API_IMAGES_REPO、APP_API_GATEWAY_REPO 和 APP_API_LIMA_CONFIG 指定镜像源仓库、网关仓库及本地 SSH 配置。测试只使用固定的本地回环端口，资源缺失会失败。

```sh
APP_API_SCOPED_LIVE=1 node --import tsx --test test/app-api/scoped-kong-live.test.ts
```

- Kong 3.9.4 arm64 数据库模式，单 worker。v1 源码固定于 `027c1b4c04d03a8f8e10c34a897bf088eaa14f9b`。兼容镜像来自 `924c1040`，本地 image ID 为 `sha256:6c666c110a49f98c425d3c3e4e0c7ba5e94dbf33a32822653558c332bb060b1b`。
- FC origin Lua 来自 `4296d24a57d79e5be25c6ba898c36dcb6084c2cc`，仅替换合成环境、应用和本地 DNS 范围。Kong 的 PostgreSQL 使用本机缓存镜像 `sha256:596ad2940aadd60cf5af2a0c574f1234d149e05dc57091a467970f9755cf2012`。
- 已清除临时容器、数据库卷、隧道与密钥目录。保留 VM 和离线镜像。未推送或部署。

## Task 1–3 原始记录

基于 4B.2 和计划提交 `6ceaa6250`。本次仅交付本地能力与 [Kong v2 联调契约](../specs/2026-12-28-app-api-kong-v2-contract.md)。尚未接入在线控制器。平台 invoke 关闭，未推送、部署或修改外部仓库。

## 范围和结果

| 层次 | 结果 | 关键证据 |
| --- | --- | --- |
| PostgreSQL 17.6 | 空库 310 条迁移，182 个 SQL 测试文件通过，0 隔离 | 独立临时库执行 ci-bootstrap、apply-migrations、tests/run.sh。历史 app_environment_api.test.sql 复核两网关、三条禁用路由和重放 |
| 已有库 | 308 → 310 | 另一隔离库运行 app_secret_cutover_race.sh 完成 A2 切换并验证并发与晚到写入，随后应用两条新增迁移。全量 pgTAP 在空库链运行 |
| 绑定 | 通过 | app_api_scoped_bindings.sql 以另一无登录函数 owner 验证缺少依赖权限拒绝、显式授权后成功。测试授权随事务撤销，未替实际安装账号授权 |
| FC | 类型检查通过，3,706 通过，57 跳过，0 失败 | services/fc 下 pnpm typecheck 与 pnpm test。跳过项含真实代理、受保护 QA 和缺少本地 Supabase HTTP 服务的同步测试。scoped 专项 12 项全过 |
| 写入器 | 类型检查通过，6/6 | services/app-api-key-writer 下 pnpm typecheck 与 pnpm test。长驻内存 Store 验证只追加、冲突、并发与丢失回执。仅 APP_API_SCOPED_KONG_ENABLED 严格为 true 时轮询新队列 |
| 示例 | 12/12 | node --test examples/internal-api/*.test.mjs。v1 兼容、v2 禁降级、伪造头无效、调用方固定代理与 Host、拒绝重定向 |

## 联合验证

在本次隔离数据库内，使用 app_api_scoped_key_jobs.sql 的初始化夹具，以服务角色读取同一环境的 generation 与 binding_revision，调用 reserveScopedKey。映射至该网关的测试会话领取任务，真实 processJob 生成临时密钥并写入内存 Store，调用 SQL 完成函数。读取绑定和公钥，生成部署配置，以参考签名器按 scopedSignerConfig 生成断言，交给 createGuard 验证调用方登记 ID。事务回滚，未保存测试私钥。该实验使用合成 Caller 和 Node 签名器，最终收紧 jti 校验后单独回归了签发向量。

另用两个 PostgreSQL 会话并发预留同一身份。首事务提交后另一会话得到相同任务。首会话领取未提交时，第二会话跳过已锁定任务。回滚后第二会话领取同一任务并得到新租约。临时数据库容器已清理。

## 审查修复

- SQL 在锁后核对首次请求观察到的两项版本。过期请求不得在卸载后以新版本登记。
- 写入前核对固定格式 RSA-3072 公钥与 RFC 7638 指纹。错误指纹保留同租约重试机会，FC 再用 Node crypto 复核。一个部署内禁止不同网关共用公钥。
- 业务授权准备与签发配置保留专用探针路径。App 回显和受信签发观测必须匹配同一部署 attempt、网关、修订、指纹与 nonce。签发观测还必须匹配 reservation 和 kid。只有单独的 401 响应不能开放流量。

## 尚待验证

1. 插件维护任务已确认配置字段和固定 ID 可用于联调。需要实际 Lua 双版本签发、缓存和镜像摘要。第二网关使用独立登记 8。
2. 写入器需取得目标网关的三项 RPC 权限，准入策略和 signing-proof.lua 需识别 v2。需用常驻 Kong 实测挂载延迟、无需重启和已有流量连续性。
3. Task 4–5 负责路由编译、可信放置来源、部署与读回联动。Task 6 必须核对领取后未登记的外部写入、容量与部分 ACK。当前保留旧任务、键 ID 和登记 ID，未自动删除外部键。真实撤出和恢复尚未验收。
