# Stage 1B 杭州 dev 验证记录

**状态　实施中，尚未通过真实热加验收。** 仅原 QA 团队 A、B 及获准新增的 C。不得使用客户域名或香蕉。以[计划](../superpowers/plans/2026-12-27-app-api-stage-1b.md)第 8–10 项为放行和结项条件。

## 发布前

- GitOps 基线为 `9157a55d`。dev Kong 与 edge 均 Synced/Healthy，Kong 3.9.4，镜像 SHA256 `43b56bbbb8a82a9e8eb83e11099732607465a04410eb6537116de555d54ca5eb`。原 B 的 v1 私钥单独占 2484 bytes，整卷 0440 只读。未发现按 Secret 自动重启的 reloader。唯一残留路由表达式不可满足。数据库当前代数需复核，不以 Stage 1A 历史代数代替。
- 旧 Lua 只接纳原 B。隔离测试在缺键时收到 503，热加同一 worker 后实际 RS256 验签成功，但旧 proof 与 token 接口对第二个目标均为 422。改为按环境、App、FC 主机、attempt 分隔后并发请求 16/16 成功，错误主机和旧 attempt 均 503。此处是隔离测试，不是 ACK 的 Secret 投射证明。
- 杭州 B 在 Kong 内解析至当前出口策略的 /32，TLS 主机验证通过。C 的真实出口、准入控制和绑定仍须在启用前确认。
- 本地 FC 构建和类型检查成功，完整测试 3229 通过、0 失败、38 跳过。跳过项含外部服务、真实网关和数据库测试。写入器 2 项、参考 guard 和 caller 3 项通过。OpenAPI 仍有基线 15 条警告。

## 待取证

核对 SQL 升级、角色最小权限、工作负载镜像、Kong 进程时间线，以及真实 App C 首次登记、密钥投射、部署回执、A→B 连续性、A→C 与 C→B 正反向请求。每个变更关联 UTC、代数和请求 ID。最后核对撤权、恢复、审计和 QA 会话清理。禁止把部署 Ready 当作业务通过。

## 本地审查及发布前基线补充

- 2026-12-27 02:02:13 UTC，QA 管理员只读确认 A、B 均 live，版本分别为 `2d1711a0`、`0e6b3503`。原路由 v6 disabled，调用方为空，路由 desired 36、环境 applied 42。普通成员读取管理清单返回 403。原环境尚无 enrollment 入口。此处未直接查库确认环境期望代。
- 两调用方对同一目标的隔离 Kong 实测，A/C 初始 404/404，授权后 200/200，只撤 C 后 200/403，整条撤回后 404/404。首次 Admin 成功立即请求时曾观察到 404/200，后续固定等待 2 秒单次读取。两个目标交错时，旧 attempt、缺失及过期 token 返回 503，独立目标仍为 200。隔离 API Server 和 etcd 的写入器 RBAC、准入正反例已通过。
- 独立审查发现未确认的中间代授权可能在回到原清单后继续刷新。数据库在 Admin 写入前清空发生变化目标的确认摘要，只有完整 ACK 才可恢复。另两项修正为按部署回执实时复核 FC，以及保留 provider 的内部路径保护直至静态回退后。已增加对应本地回归。

## 杭州 dev 兼容发布

[主仓 #2730](https://github.com/different-ai-studio/teamclu/pull/2730) 合并到 `e18703d57f75aeb61d5e656ff592a441c016d35a`。首次运行在 amuxd 阶段因 GitOps 主分支并发前进停止，旧自动 PR #616 已关闭。[第二次完整运行](https://github.com/different-ai-studio/teamclu/actions/runs/52042792421/attempts/2) 在 2026-12-27 02:57 UTC 成功。以下均为 dev。

| 核对项 | 证据 |
| --- | --- |
| PG17.6 本地 | 空库 259，已有 1A 256→259，两轮各 138 组，0 失败、0 隔离。低权限 runner 及 DMS 分离预建通过。升级保留静态快照摘要、授权、审计和回执 |
| 迁移与账本 | DMS 预建空 schema 归属 teamclu_platform_admin，PUBLIC 无权限。GitOps [#612](https://github.com/different-ai-studio/teamclu-k8s/pull/612) 预检及 [#613](https://github.com/different-ai-studio/teamclu-k8s/pull/613) 应用均 Complete。线上账本 258→261，摘要 `5177eb2de001553bfb875108190a4d7a`。历史失败 Job 导致的旧应用状态未清除 |
| 云端控制器 | [#614](https://github.com/different-ai-studio/teamclu-k8s/pull/614) 合并到 `cb4658f0`，Cloud API SHA256 `fe47085bccfe4fe1f6f7afd0c889d6f21bf390f856c8fa677bd0cf2a73f79c88`，02:34:41 UTC Synced/Healthy，/healthz 200、static 2 Apps。ops-mcp、amuxd、ai-gateway 随后均有 Ready Pod 镜像回执。Ops MCP discovery 200、匿名 GET/POST 401，未做已登录业务查询 |
| 准入与网关 | [#610](https://github.com/different-ai-studio/teamclu-k8s/pull/610) `aa6dcf5e`，准入策略已加载，Kong 首次升级 generation 2 Ready 1/1。B/C 解析同一受限私网 /32，收紧后分别验证 TLS 主机。B proof 200、C proof 503。旧 ReplicaSet 仍引用旧 ConfigMap，保留并记录 Kong OutOfSync 差异 |
| 密钥写入器 | ACR SHA256 `7c72e3c315441d528076c53f9ae49b57285bd2fcd3c2bd03ecc4697143b7d133`。DMS 角色无 amux 权限、无角色继承，三个最小 RPC 已核对。[#611](https://github.com/different-ai-studio/teamclu-k8s/pull/611) 仅向命名 Secret 交付密文解封结果。[#617](https://github.com/different-ai-studio/teamclu-k8s/pull/617) 后五个临时对象与 Pod 均已删除。本机与 DMS 会话临时材料已清理。云端底层审计日志内容未独立核验 |
| QA C | 新建唯一 C `7ff1798b-97d0-4e59-bfb6-0e7782466bdf`，沿用 `a-0j1q2y9md0mp`，与 A/B 同团队。初始模板 `15518c7844562eb351ab2ed2d962e293cc66c822`，attempt `e56c4003-4565-4671-9e92-2ac0dfb83019`。02:37:28 UTC 管理员可管理三只 App，成员查询 A/B routes 返回 403。C 未登记角色时首页 200，内部路径 404 |

[零副本写入器 #619](https://github.com/different-ai-studio/teamclu-k8s/pull/619) 已合入 `6a8f6e07`，GitOps 树与校验对象一致。尚需现场确认准入、RBAC 及 writer 实际登录。Cloud API 与 Ops MCP 在第二次发布最终观察到的 Argo revision 为 `53440df`，amuxd 为 `9994593`，AI Gateway 为 `f185ecc`。
