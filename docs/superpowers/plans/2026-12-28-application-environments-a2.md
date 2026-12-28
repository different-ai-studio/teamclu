# TeamClu A2 Application Secrets Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 在 Dev 基线 97f975323 上让发布复用正确环境的凭据，保持内部 API 身份和在服实例连续。
**Architecture:** 先做兼容性扩展，再部署双读能力。旧写入退场后显式启用 V2，最后独立收紧约束。使用原 Cloud API、FC、PostgreSQL 和 A1 发布锁。
**Tech Stack:** TypeScript、Node crypto、PostgREST、PostgreSQL、pgTAP、node:test。
**Spec:** docs/superpowers/specs/2026-12-28-app-secrets-a2.md

## Global Constraints
- 本地 worktree feat/app-env-a2。只在隔离合成库验证，不操作线上、ACK、RAM、GitOps、真实密钥或推送。禁止记录明文或密文。每次仅提交任务文件。
- A1 固定 initial_environment_id，不跟随默认指针。保留 V1 密文、kind、回执和既有权限。用户变量留 app_env_vars。禁止环境错配、解密失败降级、静默重建、随 Release 轮换和复制凭据。
- 首次兼容扩展仅加法，收紧独立放 services/supabase/manual，严禁自动越过旧写入器退场门槛。未切换维持旧协议。启用后拒绝旧写入器。不开第二环境、invoke、Crossplane 或新 UI。
- FC 路径相对 services/fc，命令在该目录执行。SQL 路径相对 services/supabase，测试由隔离 Supabase 镜像内 bash /work/services/supabase/tests/run.sh 文件名 执行。控制方提供隔离运行器。每个任务红绿测试后 git add 指定路径，git commit，记录 SHA 和未测项。

## Review Focus
- 旧写入器与回填并发，不能产生空引用或误升级（1、6）。
- 空值、错误上下文和被调换的密文应有不同结果（2）。
- 同一应用两个网关的幂等重试不能混用身份（3）。
- 在服密码和数据库实际角色冲突必须停止发布（4）。
- 迁移失败或 FC 更新失败后旧实例仍应续领和验签（5）。

### Task 1: 兼容扩展与固定归属
**Files:** migrations/20261228090000_app_secret_expansion.sql, tests/app_secret_expansion.test.sql。
**Interfaces:** app_secrets 增 id uuid、app_environment_id uuid、encryption_version smallint、credential_revision integer、revoked_at timestamptz。app_api_callers 增 secret_id uuid。amux.app_secret_mode 单例 enabled boolean 默认 false，service_role 只读。后续切换由 Task 6 执行。
- [ ] 写 pgTAP，断言旧应用级与环境级写入分类、绑定初始环境、双网关独立、错误引用拒绝、未完成 A1 的旧记录仍可写且留待补齐、密文与 updated_at 不变。
- [ ] 跑 app_secret_expansion.test.sql 验证缺列失败。
- [ ] 建立 UUID 主身份候选唯一键，保留原 PK 和级联 FK。环境归属复合 FK，新增 Caller (secret_id,app_id,app_environment_id,secret_kind) 对应唯一键和 RESTRICT 引用。处理原应用删除的级联顺序，验证直接删 Secret 被阻止。兼容窗口保持旧删应用路径可用。必要时 RESTRICT 延至 Task 6，先用可延迟 NO ACTION。
- [ ] 用兼容触发器支持旧 ensure_caller 和旧运行时写入。回填已有行并提供可重复、仅服务端的 amux.backfill_app_secret_bindings() returns void。核对 A1 触发器顺序、未知 kind 安全性，禁止跨环境和错误版本。V1 默认仅兼容窗口，标识不可换。禁止非服务端读取。
- [ ] 重跑上述测试及 app_environment_api.test.sql、app_api_stage_one.sql，预期零失败。提交 feat(db): expand app secret identity and caller references。

### Task 2: 版本化密文和统一读写
**Files:** src/lib/provisioning/{app-secrets,environment-secrets}.ts, test/provisioning/{app-secrets,environment-secrets}.test.ts。
**Interfaces:** 在 environment-secrets.ts 导出 SecretScope {appId:string,appEnvironmentId:string|null,kind:string}、SecretRow（Task 1 蛇形列及 ciphertext）、sealV2(scope,id,plaintext,env?)、openScoped(scope,row,env?)、readSecret(admin,scope):Promise<string|null>、ensureSecret(admin,scope,generate:()=>string):Promise<string>、secretModeEnabled(admin):Promise<boolean>、initialEnvironmentId(admin,appId):Promise<string>。admin 沿用 Supabase service client。具体类型在报告列明。
- [ ] 写失败测试，逐个改变 app、环境、id、kind、版本、撤销标志均拒绝。空字符串可解密，损坏不能触发生成。并发插入唯一冲突回读胜者，非唯一错误抛出。
- [ ] node --import tsx --test test/provisioning/{app-secrets,environment-secrets}.test.ts 先红。
- [ ] 复用原 key 和密文封装，V2 AAD 使用 UTF8 JSON 数组 ["teamclu.app_secrets",2,appId,appEnvironmentId,kind,id]。V1 只按原 kind。可信查询层验证固定归属。按 scope 精确读取，V2 新增显式分配 UUID，不覆盖既有有效记录。无模式行或查询异常拒绝。
- [ ] 适配应用级 Forge/OAuth 读写删除，按空环境过滤，兼容模式旧写入，切换后保持 ID 更新 V2，禁止无条件按 app_id+kind 删除。保留原 app_env_vars 的 seal/open。测试必要时补真实模式行替身。
- [ ] 重跑测试和 npm run typecheck。提交 feat(fc): scope and version app secrets。

### Task 3: 内部 API 凭据链
**Files:** migrations/20261228091000_app_secret_callers.sql, tests/app_secret_callers.test.sql, src/lib/app-api/{caller-credentials,runtime-types,deploy-receipt,kong-snapshot}.ts 及其实际仓储适配，test/app-api/。
**Interfaces:** 消费 Task 1 引用和 Task 2 openScoped、sealV2。新增 service-only app_api_ensure_caller_v2 RPC，传入固定应用环境、候选 secret UUID 及密文，沿用旧幂等结果。旧 RPC 兼容期可用。
- [ ] 写 pgTAP 和 node:test，验证双网关、旧回执 hash 不变、并发重复 ensure、错误引用拒绝、凭据损坏导致投影重试，禁止误撤授权。
- [ ] 跑 app_secret_callers.test.sql 与 node --import tsx --test test/app-api/*.test.ts 确认新增断言失败。
- [ ] 在原锁和事务中写 Secret 和 Caller，旧 caller 直接复用，禁止重签。逐一替换生效的 enrollment、registry、readiness、default access、routes 和 receipt 中旧 join。只允许无 ID 且处在兼容窗口时按唯一旧引用匹配。新旧 RPC 保持最小权限。
- [ ] 部署注入、回执、Kong 内部输入传递完整可信 scope 和版本元数据，验证 gateway kind 与 caller，禁止向客户端暴露。沿用 gateway 唯一约束直到 B1。
- [ ] 重跑新增和原 app_api 测试、npm run typecheck。提交 feat(api): bind caller secret references without reissuing credentials。

### Task 4: Data App 密码接管
**Files:** src/lib/provisioning/{app-deploy,app-postgres,app-migrations,app-database-secret}.ts, src/lib/app-platform/service/apps.ts 及实际配置适配，test/provisioning/{app-deploy,app-postgres,app-migrations,app-database-secret}.test.ts。
**Interfaces:** 使用 Task 2 的模式和 scope。在已有锁下实现 resolveDatabasePassword(context):Promise<string>，context 包含可信目标、已绑定 FC 读取器、角色检查、连接探测和 Secret 仓储。将结果显式传给 migration 和 deploy。
- [ ] 测试首次建库、重试、旧实例重连、错误主机/角色/数据库/函数、拒绝外部 URL、已存在角色但无凭据、脱敏错误。先跑 node --import tsx --test test/provisioning/app-{database-secret,deploy,postgres,migrations}.test.ts 预期失败。
- [ ] 在改变运行状态前核验环境、组织、账号、函数身份与部署，读取受控 FC 配置，仅解析密码，使用平台目标试连并核对角色、schema。已有值不一致停止。新角色先保存再使用，已存在角色不改密；无在服的既有角色缺密时隔离。无数据库能力不补建。验证 Copy 的预建 schema 和首次 migration 路径。
- [ ] 保持未切换行为，启用后杜绝临时密码和随机轮换，测试失败后重试同值。重跑上述测试、npm run typecheck，提交 feat(fc): adopt verified database passwords before deployment。

### Task 5: Token、Cron 和发布集成
**Files:** src/lib/app-platform/service/apps.ts, src/lib/app-cron-signing.ts, src/lib/teamclu-apps/main-session-repo.ts, src/lib/provisioning/app-deploy.ts 以及实际消费路径，test/provisioning/app-runtime-secrets.test.ts 和原 Cron、Action、Storage 测试。
**Interfaces:** 复用 Task 2 的 scoped API 和 Task 4 的可信运行配置。按能力独立 ensure。STS 与 Action 的入参由可信 A1 固定环境解析。
- [ ] 写失败测试，覆盖旧实例续领、Action 提交和查询、签名一致、未启用能力、吊销、失败部署不影响旧值。node --import tsx --test test/provisioning/app-runtime-secrets.test.ts 先红。
- [ ] 受锁核对已有运行值，冲突停发，启用后不可用时禁止退为无签名，原本未配置的能力保持兼容。STS 仍短期签发。回滚或重试不得恢复已撤销值。保留旧客户端调用入口。
- [ ] 串联真实 finalize 路径，验证同版本重发、FC 失败、部分能力关闭和跨环境拒绝。运行新增和受影响测试及 npm run typecheck，提交 feat(fc): reuse environment credentials on release。

### Task 6: 收紧、演练和交付
**Files:** manual/app-secret-cutover.sql, tests/app_secret_cutover.test.sql, docs/runbooks/app-secret-a2.md, docs/verification/2026-12-28-app-secrets-a2.md，必要的删除及兼容适配。
**Interfaces:** 显式人工运行的事务脚本。检查旧写入器退场确认、A1 完整和所有引用一致后激活 app_secret_mode。未满足条件整笔回滚。
- [ ] 先红测旧客户端并发、缺引用、错误环境、原位接管、旧写入拒绝、重复切换、整 App 删除顺序以及两个环境同 kind。
- [ ] 复核所有读写方，旧版本不再覆盖后才撤旧外键，启用新 RESTRICT、条件唯一索引和必填约束，禁止 V1 新增或覆盖，校验固定归属及版本。删除依赖先确认授权撤销与网关状态，不扩大级联。上线前排空旧写入与在途操作，保持现有读取。
- [ ] 隔离库依次运行自动迁移、V1 样本回填、手动切换、pgTAP、失败重试与并发，验证凭据和有效授权不变。执行 npm run typecheck、node --import tsx --test "test/**/*.test.ts"、git diff --check，核实权限与迁移清单。
- [ ] 记录逐步 Dev 验收、停止条件、旧读兼容边界、只读审计、撤销后的新版本重发、禁止旧写入器回退、Prod 独立授权与未测项。提交 test(db): gate and rehearse A2 secret cutover。
- [ ] 复审补充。为 T6 增加 src/lib/app-environments/secret-preflight.ts 与 test/app-environments/secret-preflight.test.ts。提供只读、服务端内部的命令入口，使用可信 A1 固定目标和 readBoundRuntime，分页核对在服凭据、活动 Cron 的签名密钥及所有存量密文可解析。报告只输出计数和非敏感检查标识，拒绝遗漏、漂移或不匹配。测试读失败、缺签名、吊销、跨应用和正常路径。SQL 仍须独立验证行及作用域，操作者在排空后仅凭同一批通过的预检结果显式切换。禁止把核对结果当作持续有效的授权。
