# Stage 1B 杭州 dev 验证记录

> 本文是固定名单阶段的历史记录。Stage 1B 已按修订后的范围[正式结项](app-api-default-access-hangzhou.md)，下文保留当时判定。

**当时状态　真实热加、不重启和连续性实测通过。60 秒登记观察窗口超时，尚未满足全部结项条件。** 仅原 QA 团队 A、B 及获准新增的 C。不得使用客户域名或香蕉。以[计划](../superpowers/plans/2026-12-27-app-api-stage-1b.md)第 8–10 项为放行和结项条件。

## 发布前

- GitOps 基线为 `9157a55d`。dev Kong 与 edge 均 Synced/Healthy，Kong 3.9.4，镜像 SHA256 `43b56bbbb8a82a9e8eb83e11099732607465a04410eb6537116de555d54ca5eb`。原 B 的 v1 私钥单独占 2484 bytes，整卷 0440 只读。未发现按 Secret 自动重启的 reloader。唯一残留路由表达式不可满足。数据库当前代数需复核，不以 Stage 1A 历史代数代替。
- 旧 Lua 只接纳原 B。隔离测试在缺键时收到 503，热加同一 worker 后实际 RS256 验签成功，但旧 proof 与 token 接口对第二个目标均为 422。改为按环境、App、FC 主机、attempt 分隔后并发请求 16/16 成功，错误主机和旧 attempt 均 503。此处是隔离测试，不是 ACK 的 Secret 投射证明。
- 杭州 B 在 Kong 内解析至当前出口策略的 /32，TLS 主机验证通过。C 的真实出口、准入控制和绑定仍须在启用前确认。
- 本地 FC 构建和类型检查成功，完整测试 3229 通过、0 失败、38 跳过。跳过项含外部服务、真实网关和数据库测试。写入器 2 项、参考 guard 和 caller 3 项通过。OpenAPI 仍有基线 15 条警告。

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

## 现场准入与 registry 切换

- 在杭州共享 ACK 的 teamclu-dev 范围确认 #619 零副本，准入 Fail/Deny 生效。以 writer 身份服务端 dry-run，合法追加获准，覆盖、删除、改标签、错误指纹均被拒，Secret 版本未变化。03:21:51 UTC，pg_stat_user_tables 对新登记和任务表均显示 0 插入、0 存活行，track_counts=on。Ops MCP 仍需登录，统计仅为间接证据，不等同于业务行计数。
- [#621](https://github.com/different-ai-studio/teamclu-k8s/pull/621) `a7f62baa`，03:28:02 UTC 单副本就绪。03:28:35 至 03:28:41 UTC，专属角色连接 1，claim 17→20。切换前 A/B 均 live、idle、active_ops=0，未见部署锁，Admin 仅一条惰性路由。
- 并发 session 变更 `f3ab8e217` 不改变 App API 代码。03:31:06–10 UTC 登录出现 503/502，与 Cloud API 单副本更新重合，待恢复后才继续。[#623](https://github.com/different-ai-studio/teamclu-k8s/pull/623) `32859446`，03:36:28 UTC 新副本启动，registry 仅原团队 A/B。Kong UID、启动时间和重启数不变。
- 03:38:37–38 UTC 两角色登记和同键重放均 202，原 A 凭据 revision 1、B 指纹未变。B 旧模板 guard_unverified，正常重部署后自动 probe_passed，未使用风险豁免。A attempt `c3642616-7886-498b-bafd-31536fabf91e`，B attempt `9de3d2c3-2091-4ce1-978c-f2a5875043eb`。
- 授权前 404。03:39:22.601 UTC 第 52 代 ACK 1 路由，Admin 精确 GET 且仅 A；GET v8 applied 52/52。实测 200，107.238 秒后仍 200，签名及 Basic 剥离通过。缺失和错误 Basic 401、错误方法和路径 404、成员 GET/PUT 403。03:41:11.541 UTC 第 53 代 ACK 0 路由，GET v9 disabled 53/53，Admin 仅惰性路由。03:41:19–21 UTC 实际请求连续三次 noRoute 404。A/B 首页 200，B 两内部路径公网 404。C 无键且未投射，Secret 版本 434295948。

## 真实 C 热加与选择性撤权

[GitOps #624](https://github.com/different-ai-studio/teamclu-k8s/pull/624) `785fe569` 在热加前仅把同团队 C 纳入 Cloud API 灰度名单。03:45:59 UTC，C 的两个角色均为 null、路由为空。Kong 原来只有 B 的密钥。从基线开始不改名单、Pod 模板、inventory 或 Secret，不调用人工就绪脚本。此验证无法证明任意同团队新 App 无需调整灰度名单。

| UTC 事件 | 结果 |
| --- | --- |
| 03:46:19.155–03:55:15.458 | 共 132 条进程监测，最大间隔 5198 ms。Pod UID `a558cc76-5e99-4800-9677-cc3437ceef3d`，容器 `08666657e72cdda2…`，启动于 02:12:01，重启 0，Deployment generation 2，RS `dev-apps-internal-kong-7789d5d8f6`，master `1-311137910`、worker `1407-311138026`、镜像与配置标识均未变化 |
| 03:46:54.349–03:53:50.352 | A→B 共 417/417 次 200，全部验签成功。持续 416.003 秒，最大采样间隔 1003 ms，含开通前超过 60 秒的基线 |
| 03:47:59.568、03:47:59.724 | C caller、provider 分别登记。03:48:01.501 进入 waiting_projection。60 秒时仍未投射，未重复写，单列观察超时 |
| 03:48:06.664、03:49:09.858 | 首次观测 Secret 版本 434295948→437937914、首次观测到 C 文件，相差 63.194 秒。时间为监控观测值。03:49:11.990 进入 waiting_deploy，距提供方登记 72.266 秒，未达到系统的 180 秒投射失败阈值 |
| 03:49:32.449、03:49:34.682 | C 一次部署 `095d76a1fe521c125a58da1e36303b029f737df0`，两角色同一 attempt `30681613-104a-464c-99f2-a7c957cc1c60`，分别 ready，provider 为 probe_passed，指纹与 B 不同 |
| 03:50:14.588–03:52:26.587 | A→C 133/133 次 200，持续 131.999 秒，最大间隔 1002 ms。两条流 550 个请求 ID 全局唯一，无网络错误，均通过验签 |

### 控制面与真实请求的时间差

下表时间为 UTC。GET 是首次读到已确认状态的时刻，业务列为发出探测请求的时刻，不能据此推断精确切换瞬间。各次变更后均在 60 秒内达到预期代理结果。

| 代 | 操作 | PUT 回执 | ACK | GET | 实测 |
| --- | --- | --- | --- | --- | --- |
| 54 | A→B | 03:46:36.236 | 03:46:38.539 | 03:46:38.700 | 42.716 仍 404，43.327 首次 200 |
| 59 | A→C | 03:50:11.230 | 03:50:13.095 | 03:50:13.756 | 10.637 授权前 404，14.167 为 200 |
| 60 | A+C→B | 03:52:29.283 | 03:52:31.539 | 03:52:31.787 | 41.866、42.222 两者均 200 |
| 61 | 仅撤 C→B | 03:53:19.112 | 03:53:21.178 | 03:53:21.623 | 22.061 C 仍 200，23.012 首次 403，23.431 A 仍 200 |
| 62 | 禁用 A→C | 03:53:36.594 | 03:53:38.650 | 03:53:39.088 | 42.407 仍 200，43.075 首次 404，再连续 3 次 404 |
| 63 | 禁用 B | 03:54:01.836 | 03:54:02.185 | 03:54:02.740 | 03.090 为 404，再连续 3 次 404 |

第 54–63 代 ACK 活动路由数依次为 1、1、1、1、1、2、2、2、1、0。第 54、63 代另有独立 Admin 快照。中间浏览器阻塞，未取得第 59–62 代独立 Admin 快照，使用控制器确认回执、管理 GET 与业务请求交叉核对。后台连续监控未中断。**禁用状态不能证明每个代理请求已被拒绝**，第 62 代第一次 GET disabled 后 3.319 秒仍发出成功请求。

原始 watch.jsonl SHA256 为 `3d2d43609194436ebb3a75f5fe6a82d6ed9503e9e566fb992045e3b523b8295f`。首次证据打包把包含 Secret 版本的外层记录传给校验器，字段不匹配。逐条提取原始 watch 字段后验证与 132 条源记录顺序和值完全一致。将脱敏包解压后，在 services/fc 设置 APP_API_ONBOARDING_EVIDENCE 为 validated.json 的绝对路径，执行 `node --import tsx --test test/app-api/onboarding-evidence.test.ts`，2/2 通过。

## 恢复

03:55:56 UTC 正式 API 停用 C 的 caller 和 provider，恢复后两者 suspended。通过 FC GetFunction 仅统计 C 的 TEAMCLU_INTERNAL_API_ 前缀，结果为 0。三只 App 恢复前后的 Git tree 分别完全一致（A 9e6c4e49、B 74adaa71、C b2d71c1d），均 live、checked、idle、无活动操作。公开首页 200，内部路径及 readiness 404。原模板不含探针。03:57:33 前 GET B v14 75/78、C v4 67/78 均 disabled 且无调用方。B 恢复到原模板后报告 guard_unverified，未豁免，今后接入需先恢复验签实现。保留 C、原密钥和审计。移除密钥或删除 App 需要另行授权。

03:57:32.200 UTC 第 78 代 ACK 活动路由为 0，两条受管路由实测均为惰性表达式。未发现发布、就绪或刷新错误。QA 会话已注销，专用 daemon 已停止，探针、临时脚本和敏感材料已清理。QA RUN `hz-dev-stage1b-20261227-1000` 台账 31 项核销、5 项保留，故 check 返回 1。保留项为原 A/B 登记、C、C 检出和静态部署，由 Stage 1B 负责人退役时复核。

### 受控回退实测

1. [#625](https://github.com/different-ai-studio/teamclu-k8s/pull/625) `20347376` 将密钥写入器缩至 0。观测代 3/3，无残留 Pod，保留 Secret 版本 437937914。
2. [#626](https://github.com/different-ai-studio/teamclu-k8s/pull/626) `ea8c4f8c` 恢复静态配置，保留同期镜像和 Cloud API 直管 Kong。两应用均已观察到该提交。Cloud API Synced、Healthy、Succeeded，136/136，1/1 就绪。运行镜像中 stageOneAppAllowed 对 A/B/C 分别返回 true、true、false，teamScope=false，direct=true，提供方静态清单仅 B。
3. Kong Healthy、Succeeded，仍因旧 ReplicaSet 引用的 ConfigMap 后缀 72kt47h9ft 显示 OutOfSync，未强删。Pod UID、主进程和 worker 启动标记与热加前一致，重启 0。Admin 两条路由均不匹配任何请求，控制器未见错误。监测脚本临时副本已清除，Workbench 正常退出并关闭两个临时标签。

本次验证了配置回退和 C 隔离。未回滚共享镜像，也未在共享环境注入故障。恢复静态模式后，新 App 自动接入不再启用。

### 证据范围

- 独立审查复核请求 ID、签名结果和监控。control.log 内 C provider 首次登记与 waiting_deploy 的 updatedAt 相差 72.265777 秒。首次 caller 和 provider 各有一次 202 的同键重放。C 后续公开指纹只有一种，Secret 只观察到一次新增。未通过 Ops MCP 独立计数角色、凭据和任务行。
- QA 逐请求记录包括选择性撤权、整条撤回和错误凭据。登录相关本地测试通过，真实 A/B/C 均为公开首页，未改为需要登录的 App。未验证其他团队、取消 App 名单限制或全量灰度。
- 证据包 stage1b-dev-evidence.zip 的 SHA256 为 `b3d29ce05913518c2719669df24ed651ed27d5001abf920f3ff6eedd68f49d8b`，包含 47 份脱敏文件，未入库。部署锁和未决写判断基于 QA 状态、ACK 和控制器日志，缺少独立数据库行回读。暂不将热加成功扩大为 Stage 1B 全量结项。
- [发布完成函数](../../services/supabase/migrations/20261226170000_app_api_publication_status.sql#L30)在事务内锁定当前代，要求 direct_write_hash 为空。第 78 代 ACK 支持该事务完成时没有未决写的判断，无法证明此后没有新写入。
