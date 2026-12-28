# Stage 4B.3 · Task 1–3 本地验证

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
