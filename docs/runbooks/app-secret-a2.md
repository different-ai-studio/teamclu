# A2 应用凭据接管

仅在获批的单个部署内执行。自动迁移止于兼容模式，人工切换会移除旧唯一键并永久改变写入协议。Dev 验收不授权 Prod。不得从开发机加载部署密钥，禁止转储表、FC 环境变量、SQL 行详情、连接串或凭据。平台 invoke、第二环境、外部网关和权限扩展均不在本流程内。

## Dev 准备

1. 核对构建、目标数据库和云账号，按 [A1 手册](app-environment-a1-audit.md) 确认所有 App 的固定环境、双默认指针、部署和绑定已一致，创建开关开启。未核实存量回执、环境冻结、读取不全或网关无法只读复核时停止。A1 证据须在 Caller 增加 secret_id 后重新采集。
2. 核对迁移账本中 20261228090000_app_secret_expansion.sql 和 20261228091000_app_secret_callers.sql 的文件名与发布校验和。确认模式关闭。先部署兼容 V1 和 V2 的 Cloud API、发布、定时、Copy、内部 API 管理与投影进程，验证各副本能读取模式和历史凭据，服务角色之外不可读取。旧读仅限未切换窗口的旧唯一键，历史 V1 的授权投影仍保留原字段。切换后旧客户端须经新服务访问，旧仓储不能按 App 和 kind 读写环境凭据。离线 scripts/belayo-to-prod/lib/reencrypt.mjs 仅支持 V1，禁止用于 V2。
3. QA 记录在服样例。覆盖静态和 Data App、受权与拒绝的调用、Storage 续领、Action、Cron 签名、OAuth、Forge、数据库登录、Caller 数和授权路由数。只记录非敏感检查结果，按原允许名单只读检查网关与现役代次，禁止为取得基线重发。
4. 阻断新增管理和发布写入，退役所有旧写入器和重试消费者，等候在途发布、卸载、Copy、网关任务和旧连接事务完成。保持现有读取。对已确认的同一批 A1 映射，以受控服务身份执行一次 `select amux.backfill_app_secret_bindings();`，不得手改归属、补造凭据或跟随默认环境。检查结果缺失时停止。

## 只读复核

在受控服务环境中注入当前部署的 SUPABASE_URL、SUPABASE_SERVICE_ROLE_KEY、APP_SECRETS_ENCRYPTION_KEY、原有 FC 读取配置及数据库和各 infra profile 配置。核对配置指向同一目标，禁止将值写入命令行或报告。在 services/fc 运行下列源码命令，匹配的构建也可运行 node dist/lib/app-environments/secret-preflight.js。

```sh
node --import tsx src/lib/app-environments/secret-preflight.ts
```

- 仅接受退出码 0 和包含 apps、serving、jobs、secrets、variables、checkId 的单份结果。比对预期数量。按精确总数遍历，检查用户加密变量和每条 Secret，验证在服 FC、部署回执、Caller、运行 Token 和已启用作业的签名。Data App 仅向平台验证过的目标试登录，旧实例尚未存密码时不写入，后续首次发布在锁内接管。
- Node 20 直接使用平台服务端客户端，无需额外 WebSocket 启动参数。无当前部署且无 Function ID 时，预检和发布共用同一个存在性检查。有资源组时按该组和完整函数名查询，只有完整空结果可以继续。没有资源组时要求明确的 FunctionNotFound。拒绝访问、结果不完整或同名冲突时停止。组内空结果不证明全账号空闲，创建冲突时禁止转为更新。已有绑定时仍按 ID 读取并校验在服凭据。
- 失败、漏项、吊销、无法解密、版本不明、签名缺失、疑似漂移或在服值冲突均停止。保护旧实例，按审批流程调查并恢复正确归属或服务。不得静默生成、重签、从 FC 反填 Token 或触发自动重发。
- checkId 只用于在数据库锁下比对本批清单。它不证明云上状态，也没有持续授权效力。保持全程排空和云端变更冻结。中断、配置变化、服务重启、恢复过写入或发生任何外部更改时丢弃结果并重新预检。

同一目标下可重复使用如下只读审计。

```sql
begin read only;
select enabled from amux.app_secret_mode where singleton;
select enabled from amux.app_environment_creation where singleton;
select encryption_version, app_environment_id is null as application_scope,
       count(*), count(*) filter (where revoked_at is not null) as revoked
  from amux.app_secrets group by 1,2;
select count(*) as callers, count(*) filter (where s.id is null or s.revoked_at is not null
  or s.app_environment_id is distinct from amux.initial_app_environment(c.app_id)
  or (s.kind,s.app_id,s.app_environment_id,s.credential_revision)
    is distinct from (c.secret_kind,c.app_id,c.app_environment_id,c.credential_revision)) as invalid
  from amux.app_api_callers c left join amux.app_secrets s on s.id=c.secret_id;
select count(*) as enabled_routes from amux.app_api_stage_one_routes where enabled;
select count(*) as pending_gateways from amux.app_api_environments
  where generation<>applied_generation or direct_write_hash is not null;
commit;
```

## 人工收紧与恢复

只在以上条件都满足、确认拥有目标部署切换授权且退场证据完整后，用该部署的 DDL 所有者新建 psql 会话，从仓库根执行。CHECK_ID 仅取刚通过预检的 checkId。保留同目录的 .psql 文件，禁止直接设置模式或使用测试脚本生成检查标识。

```sh
psql -X -v writers_drained=yes -v check_id="$CHECK_ID" -f services/supabase/manual/app-secret-cutover.sql
```

- 锁冲突或校验、DDL 失败即终止并关闭会话，事务回滚。连接失联或收到 already_enabled 时先只读复核模式、主键、条件唯一索引、RESTRICT 和服务版本。未切换时仍能按兼容协议处理，在重新排空和预检前不要重试。已切换后只能前向修复，禁止恢复旧写入器、关闭模式、回退 A1、重新回填或批量改密。必要时暂停新发布、隔离故障调用，保留原在服路径。
- enabled 后确认 PostgREST 已刷新 schema 缓存，复核模式、授权、路由、Caller、回执和网关代次不变，先验证旧实例仍可访问。分批恢复新服务写入。对合成样例执行首次发布、同版本重发、新版本重发，注入迁移失败和 FC 更新失败并重试，确认旧实例仍能续领、签名、登录，已启用凭据的 ID、修订、网关归属不变。首次新增必须为 V2。跨团队 Copy 不复制凭据。
- 撤销授权与撤销密钥分别验收。对样例先撤销调用授权并等候网关 ACK，再重发新应用版本，验证被撤销的访问不会恢复，其他授权不变。单独吊销凭据后重发应拒绝使用该凭据，不能借重发自动换密或解除吊销。凭据恢复需独立授权和后续轮换流程。删除整 App 前先卸载、确认无有效授权、网关已实际应用撤销，再走 A1 删除流程，检查后续清理任务完成。不得直接删除 Caller 或环境凭据。
- 仅在 Dev 实测和独立 QA 签核后评估 Prod。Prod 需独立授权、身份、构建核对、清单、排空、预检、变更窗口、恢复预案与验收，不复用 Dev 的结果或网关配置。

## Cloud API 管理限写

`APPS_MANAGEMENT_MODE` 未设置或为 `normal` 时正常运行。仅在获批窗口通过目标环境配置变更。非法值阻止路由初始化。先在隔离环境验证，生产准备阶段保持默认。每次滚动都要确认全部副本的镜像和模式一致，排除旧 Pod、旁路控制器、直接写库和外部资源变更。

1. 设为 `drain`。Apps 管理写入、团队 API 确认写入和领取 Git 凭据返回 503 `app_management_paused`，Retry-After 60 秒。已受理的部署可 finalize 或取消预检。允许交还 Git 密钥、Action 回执、既有应用的运行时调用与 STS 续领。内部心跳仍运行。等待发布、Copy、卸载等队列和租约清空。
2. 暂停新心跳调度并等已启动任务结束，核实 Forge 临时密钥回收和 Cron 补跑风险。设为 `paused` 后部署收尾和内部心跳也被拒绝。复核所有入口、旧任务、数据库事务及只读基线。任何漏项均停止。仅设置此变量不能证明已经排空。
3. 按人工收紧章节核实事务结果及服务兼容性后，先恢复 `drain` 与调度，检查补跑与旧服务，再恢复原配置。复核全部副本及管理操作。不得为恢复流量回退数据库模式。
