# 杭州 dev 内网 Kong 直管验收记录

> 2026-12-27 · [Stage 1A 已正式结项](../verification/2026-12-27-app-api-stage-1a-closeout.md)。新 App 自动接入和新增密钥免重启见 [Stage 1B 实施计划](../superpowers/plans/2026-12-27-app-api-stage-1b.md)。

[实施计划](../superpowers/plans/2026-12-26-hangzhou-dev-direct-kong.md) · [Cloud API PR](https://github.com/different-ai-studio/teamclu/pull/2716) · [GitOps PR](https://github.com/different-ai-studio/teamclu-k8s/pull/592)

## 本地验证

| 检查 | 结果 |
| --- | --- |
| Cloud API | 在 services/fc 运行 npm run build、npm run typecheck 均通过。node --import tsx --test test/app-api/*.test.ts test/app-api-stage-one*.test.ts test/deploy-env-parity.test.ts 通过 253 项，跳过 5 项需显式配置的旧 PostgreSQL 和 Kong 集成用例 |
| 共享契约 | services/app-api-runtime 的 npm test 通过 34 项。仅验证旧适配器兼容性 |
| PostgreSQL 17.6 | 空库应用 255 条平台迁移。首轮 CI 发现旧权限测试写死 RPC 数量，改为核对精确白名单和所有函数的安全属性。完整 pgTAP 135 组通过，0 失败，0 隔离 |
| 并发与撤权 | 租约到期不能覆盖未决写入。新副本不重放已确认代。部分撤权未确认时停发源站令牌，已发令牌最长仍有效 60 秒。B 预检不替换生效回执，真实部署失效时清空绑定 |
| Kong 3.9.4 | 固定镜像在隔离环境在早期 mTLS 方案下通过客户端证书、签名挑战、原生令牌覆盖及过期拒绝。真实 Admin 对空路由和签名证明返回 200。上游为模拟服务 |
| 数据隔离 | 空库和含 255 条迁移的合成业务库分别在独立 schema 中完成 Kong bootstrap（30 条迁移）、写入及重启读回。迁移与运行身份分开，业务哨兵不变 |

## 杭州 dev 发布记录

| 项目 | 实际证据 |
| --- | --- |
| Cloud API 直管 | [#2716](https://github.com/different-ai-studio/teamclu/pull/2716) 的[首次发布](https://github.com/different-ai-studio/teamclu/actions/runs/51955125542)将平台迁移账本从 256 更新到 257，只追加 `20261226160000_app_api_direct_kong.sql`。独立 Publisher 持续关闭 |
| Admin HTTP | [#2718](https://github.com/different-ai-studio/teamclu/pull/2718) 和 [GitOps #598](https://github.com/different-ai-studio/teamclu-k8s/pull/598) 采用内网 HTTP 8001，未使用 mTLS。Kong 到 FC 仍用 HTTPS |
| 数据隔离 | [#2719](https://github.com/different-ai-studio/teamclu/pull/2719) 记录托管 DBA 基线。DMS 在 `teamclu_platform` 创建 `kong_app_internal`。ACK 独立验证迁移及运行两个角色均能登录，均无业务 schema 使用权与数据库 CREATE 权限。运行角色不能在 Kong schema 建表。未授予其他角色额外权限 |
| 常驻网关 | [GitOps #592](https://github.com/different-ai-studio/teamclu-k8s/pull/592) 和 [#599](https://github.com/different-ai-studio/teamclu-k8s/pull/599) 部署单副本 Kong 3.9.4，镜像 `sha256:43b56bbbb8a82a9e8eb83e11099732607465a04410eb6537116de555d54ca5eb`。初始化 Job 成功，Argo Synced/Healthy，空代理返回 404 |
| 管理口 | [GitOps #600](https://github.com/different-ai-studio/teamclu-k8s/pull/600) 记录专用出口。Cloud API 访问实际 ClusterIP 的路由列表返回 200，已放行出站的无关 Pod 连接同一地址超时。隔离由 Kong 入站策略实施。HTTP 明文传输凭据和短期令牌，禁止将管理口接入 ALB |
| 样例登记 | 原 QA A/B 在新环境 `84e6a790-f9ff-47e5-926b-a7c977bd0b37` 登记。Cloud API 验证管理员权限、同团队归属及网关持钥证明，写入 A 加密凭据和 B 公钥。临时密钥交接任务及权限已清理 |
| 业务入口 | [GitOps #601](https://github.com/different-ai-studio/teamclu-k8s/pull/601) 在内网 ALB 增加 HTTP 18080，仅允许 dev FC 子网 `10.60.32.0/24`，转到 Kong 8000。保留原 80/443。A 使用 ALB 域名并显式设置 Host 为 `qa-app-api.dev.teamclu.cn`，禁用重定向 |
| 启用 | [#2720](https://github.com/different-ai-studio/teamclu/pull/2720) 增加成功回执日志。[GitOps #602](https://github.com/different-ai-studio/teamclu-k8s/pull/602) 和 [#603](https://github.com/different-ai-studio/teamclu-k8s/pull/603) 已同步。Cloud API 镜像 `sha256:58a8f685d29ea2ac58fba5bf87dc4913ba167348ae459998c378151dea49e7ec`，仅 A/B 启用直管，旧交接关闭。初始代 0，路由数 0，健康检查 200 |

## 终端与部署回执

| 样例 | 部署 attempt | 构建和部署 revision | 受信服务核验 |
| --- | --- | --- | --- |
| A · 调用方 | `d3b2df59-7947-497f-af31-e79ec0ced088` | `e802a1a18b6fb2762c93488b1cc79f6afd5b3604` | 当前函数、凭据标识、版本 1 与加密凭据摘要匹配持久回执 |
| B · 提供方 | `5061b022-4a62-4325-a701-9b9d174d86c2` | `2a93d4458460b091ab90f0b5b6ac3cb87ace6ad8` | 持久回执、真实函数公钥指纹和 Kong 持钥证明一致。运维核验通过后仅为该 attempt 确认就绪 |

真实 B 私网入口缺少原生 HS256 令牌时，FC 返回 400，包含 FC 请求 ID 和 JWT 缺失信息。带有效原生令牌但缺少或使用无效 App RS256 签名时，B 分别返回 401、401。两层拒绝的来源不同。

A/B 公网首页均为 200。B 内部接口及临时就绪探针从公网请求均为 404。2026-12-26 14:42:28.206 UTC，A 从 FC 经 ALB 调用 `GET /internal/api/v1/direct-qa-2716`，Kong 返回 404 无匹配路由，未到 B。请求 ID 为 `c3c77c3724c581472c885b17a46b0649`。

## 自动授权与撤权

2026-12-26 UTC。普通成员 GET 和 PUT 均返回 403。管理员两次变更分别重放相同幂等键，响应与随后 GET 一致。管理接口返回的 `pending` 和空 `applied` 不代表实际发布状态。下表采用数据库持久回执的 UTC 时间。对应的 Cloud API `direct_kong_ack` 日志分别为 14:45:42.111802621 和 14:47:11.465858722。部署期间另有空快照，未计入授权。

| 操作 | 管理版本 / 发布代 | ACK 时间 | 路由数 | Job ID | 快照哈希 |
| --- | --- | --- | --- | --- | --- |
| 授权 | 1 / 7 | 14:45:42.101277 | 1 | `e9fb256d-e08b-495d-b626-639b80f85c57` | `e6b8abed302e84690103b2d4212740bcd2adacfe621788d80965327d09fe88a6` |
| 撤权 | 2 / 8 | 14:47:11.456560 | 0 | `9df58a2d-931b-4fc2-addd-1067c92f5765` | `f677bdeb6ab8dc1b55d5d2e5289f4a1394b20f6706450c3999cb761d58d07cf1` |

- 管理员 14:45:39.814 PUT 授权，14:45:40.543 仍为 404。Kong 实际仅有一条精确匹配 Host、GET 和路径的路由，保留原路径。14:45:53.059 首次采样到 200，距数据库回执约 10.96 秒。B 核验调用方、目标及 RS256 签名，未收到 Basic 凭据。Basic 缺失或错误均为 401，POST 和未发布路径均为 404。14:47:00.531 同一 A 再次获得 200，距首次成功 67.472 秒，已跨过源站令牌的 60 秒有效期。
- 14:47:10.477 PUT 撤权，禁用并清空调用方。14:47:11.350、14:47:12.559 仍为 200。14:47:13.831、14:47:15.071、14:47:16.304 连续三次 Kong 无路由 404。首个拒绝距 PUT 3.354 秒，距数据库回执约 2.37 秒。
- 两代各有一个成功任务和一份持久回执，撤权后 desired = applied = 8。控制面读回成功后代理仍曾返回 200。跨系统时钟与采样间隔会影响测量，不能把首次观察时间当作精确切换时间或延迟上限。撤权验收必须使用仍有效的 A 凭据复测代理。

## 重启与运行限制

仅替换 dev Cloud API Pod，`cloud-api-7568849689-rsnp7` → `cloud-api-7568849689-qtbqg`。新 Pod 镜像不变，健康检查 200，仍仅启用原 A/B。重启后 desired = applied = 8，未重复发布。此处未重启共享 RDS 或常驻 Kong。

撤权后有效路由数为 0。Admin API 仍可查到原路由对象，其表达式要求同一个请求同时使用 GET 与 POST，无法匹配。详见[直管模式](../../services/fc/src/lib/app-api/direct-kong-controller.ts)和[撤回实现](../../services/fc/src/lib/app-api/kong-admin.ts)。

源站令牌仅存在网关实例内存。刷新失败时已有令牌最迟在签发后 60 秒失效，过期后拒绝调用。当前为单副本，扩容前须解决逐实例刷新。内网 HTTP 传输的 Basic 凭据和管理流量没有传输层加密。此次仅验证杭州 dev，未部署香蕉或生产。

## 终态

- Cloud API 重启后，14:49:34.173 UTC 实测 A 再次收到 Kong 无路由 404，请求 ID 为 `eb23e95bf3e14e0a7044146b8d80ec46`。PostgREST 访问业务 schema 返回 200，指定 `kong_app_internal` 返回 406 PGRST106。
- 已恢复原代码树并核对 live 部署。A 恢复版本 `09114d3fe8c87f358493c5442eca799c02c8d0bc`，B 恢复版本 `3e1e37549f9dba860904be7abe19fe0a3088b390`。首页均为 200，临时探针已移除。
- QA 台账 `hangzhou-dev-2716-direct-qa-20261226` 已核销 16 项，包含登录会话及临时工具。管理 API 无 DELETE，保留 1 条禁用且调用方为空的 v2 记录，样例退役时复核。
- 样例重新部署后最终 desired = applied = 14，无待处理写入，未决写入哈希及时间戳均为空。Admin 200、有效路由 0，Cloud API 健康检查 200。Cloud API、内网 Kong、dev edge 在 GitOps `5bb577505533d1f9924fd8459c377e01b5269d51` 均为 Synced/Healthy。
