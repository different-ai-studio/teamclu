# 杭州 dev · 首次授权自动准备身份

**Stage 1B 正式结项 · 2026-12-27。** 结项范围为杭州 dev 单应用环境。首次授权按需准备身份、密钥热加载、既有独立调用连续性和自动撤权均通过。下文保留实测传播窗口和未覆盖项。目录、Agent 工具与多应用环境隔离另行跟踪。

时间均为 UTC。参见[设计](../superpowers/specs/2026-12-27-app-api-default-access-design.md)和[实施计划](../superpowers/plans/2026-12-27-app-api-default-access.md)。仅杭州 dev。未部署生产、香蕉或客户环境。

## 代码与本地验证

[TeamClu #2732](https://github.com/different-ai-studio/teamclu/pull/2732) 于 dev 合入 `f3392d2edc54892824ec213623ee3103e322c843`。检查基线为 `f3ab8e217`，候选提交 `32c987b5b`。

| 检查 | 结果 |
| --- | --- |
| 隔离 PostgreSQL 17.6 | 空库 261 条，旧库 259→261。两条路径各 140 组 pgTAP，0 失败、0 隔离。默认授权 70 项断言，另用两连接实测并发重放 |
| FC | 3255 通过，0 失败，37 跳过，含本地 Supabase 依赖及可选实测。源码和测试类型检查通过。OpenAPI 通过，15 条警告 |
| App guard 和写入器 | 3 + 2 项通过 |
| 本地 Docker Kong | 独立静态夹具，允许 200、错误调用方 403、缺少凭据 401、错误方法及路径各 404、App 缺签名 401。验签通过且未转发 Basic。此项单独验证代理边界 |
| GitOps | 全量校验和 51 项测试通过。配置只改 dev Cloud API 环境与专用写入器副本，Kong 模板不变 |

独立复核发现的跨目标状态回退、撤权后失租任务重领、控制器缺配置仍允许写入、准备失败原因缺失均补充了回归测试。对未决写仍拒绝报告已生效或已撤回。

## 发布

[流水线 52058473707](https://github.com/different-ai-studio/teamclu/actions/runs/52058473707) 成功。[预检 #628](https://github.com/different-ai-studio/teamclu-k8s/pull/628)、[执行 #629](https://github.com/different-ai-studio/teamclu-k8s/pull/629) 和 [Cloud API #630](https://github.com/different-ai-studio/teamclu-k8s/pull/630) 依次完成。平台账本由 261 增至 263，摘要 `9ad5916634ae60addd0b08742462bc3d`。本地链与环境账本按各自基线核对。

- DB 迁移镜像 `sha256:9f7989e958757324c4e2dcd3412366b0b07ea722ed002dc215010201933924b9`。
- 04:59:40 实际 Cloud API 镜像 `sha256:0b2441e7e8d6bd908f28b524a267d96108e8a06fb87dce063261f43bc9313da8`，Argo CD 已同步且健康。
- 本轮移除 QA 准入名单。按当前 60 秒令牌续签预算，四并发、每目标最长 12 秒，同时启用的提供方上限为 8。保留的历史身份不计入。八目标续签由本地模拟时钟验证，未在共享 dev 做容量压测。

## 验收基线

原团队 A、B 无活动授权，管理员 GET 200，普通成员 403。C 保持停用。获准新增 D（a-faxejgrbsr8j）和 E（a-f3xj19p1re4y），先按普通模板各部署一次。两只均 live、checked、idle，公开首页 200，内部路径及 readiness 404。未手工开通角色。

### 多环境兼容范围

跨任务 P0 通知给出的基线为 3 条 caller 密钥、2 个 App、2 个网关，其中一只 App 关联两个网关，3 条路由均禁用。本轮仅验证单应用环境的共享网关，不将 P0 数据当成本轮独立读库证据。A1/B1/C2 联合验收另见实施计划。

## 运行时切换

[GitOps #627](https://github.com/different-ai-studio/teamclu-k8s/pull/627) 已按授权合并 `b5d2e30a91ec26f4cd4eb1d311cbe0fdb4782e1a`。05:01:41 在 Kong 内核验 E 的私网解析与原 /32 相符，TLS 1.3 主机和证书验证通过。未扩大网络权限。

05:05:49 两应用均观察到新修订。Cloud API 138/138，Synced/Healthy，registry 无名单，功能和直管开启。写入器 4/4，Ready 1/1。Kong generation 2，零重启，旧 ReplicaSet 引用的历史 ConfigMap 仍为唯一 OutOfSync 差异。05:05:51 Admin 中两条旧路由惰性禁用，无生效路由，E 尚未投射。

Cloud API 单副本 Recreate 切换时 05:05:37 和 05:05:48 两次探测返回 503，05:05:57 恢复健康检查 200、匿名请求 401。此窗口早于热加连续性测试。

## 真实授权与撤权

| UTC | 证据 |
| --- | --- |
| 05:07:06–20 | A→B 第 86 代。管理员成功，普通成员读写均 403。05:07:11.523 读回 ready 后首个代理请求仍 404，05:07:20 已实测成功。ACK 证明 Admin 读回，不能替代代理请求 |
| 05:08:23.586 | E 首次且唯一启用 PUT，第 87 代，v1 指定 A+D。事前 GET D/E 无角色、无路由，E 尚未投射。未调用独立开通接口 |
| 05:08:31–05:09:05.566 | Secret 437937914 → 438290039，05:08:48 已观察到 E 投射。GET 从 waiting_key 到 waiting_deploy，距 PUT 约 42 秒，低于 180 秒 |
| 05:09:29.562 | E 部署及验签通过。第 91 代 Admin 和 GET partial 仅 A，A→E 验签成功 3 次。D 未部署 |
| 05:09:57.920 | D 部署后仍为 E v1，期望 87、生效 94。Admin 与 GET 同为 A+D。D→E 首批 5 次成功。A→B 和 D→E 在授权生效后缺少或错误凭据各 401，错误方法及路径各 404 |
| 05:12:35–40 | D 同版本重部署，attempt 前缀 8a14cac3 → c8e72196，凭据版本保持 1。E 曾短暂不匹配，05:12:37.764 GET 为 publishing，05:12:38.111 v1 自动恢复 ready，生效代 98。D→E 再次 3/3，A→E 恢复后验签成功。窗口内未连续采样 A→E，不承诺 E 无中断 |
| 05:12:50.239 | E 撤权第 99 代。05:12:52.933 GET disabled。D→E、A→E 分别从 05:12:53.009 和 05:12:55.213 起各连续 3 次 404。B 仍可用 |
| 05:13:11.782 | B 撤权第 100 代。05:13:14.447 GET disabled。A→B 从 05:13:14.518 起连续 3 次 404。Admin 3 条均惰性禁用 |
| 05:13:28–29 | D caller、E provider 分别停用并读回 suspended |

连续样本 A→B 348/348（05:07:21.431–05:13:08.496，最大间隔 1003 ms），D→E 130/130（05:10:09.080–05:12:18.145，最大间隔 1002 ms）。全部为 200 且验签通过，包含边界探测的 519 个请求 ID 全部唯一。Kong Pod、主进程与 worker 启动标记保持不变，重启为零。05:08:40 附近出现短暂额外 nginx 同名 PID，角色未确认，未据此推断所有 PID 恒定。Admin 与发布日志为离散采样，未对每个过渡代取独立快照。未通过 Ops MCP 独立检查业务表。等待期间撤权与跨团队拒绝在本地验证。

## 恢复与判定

**杭州 dev 单环境功能验收通过。** 无名单 registry 和持续直管保留，写入器 1/1。05:14:29 B v16（100/114）、E v3（102/114）均 disabled，期望和生效调用方均为空。第 114 代 ACK 为 0，Admin 3 条惰性路由。A/D 未配置提供方路由。D/E 角色 suspended，部署绑定已清空。A 原 caller ready，B 恢复原模板后 guard_unverified，未豁免，后续使用需重新核验。A/B/D/E 原代码树一致，状态 live、checked、idle，首页 200，内部路径 404。C 保持停用。05:14:49 健康 200、匿名请求 401。

QA 运行 hz-dev-default-20261227-qa-de 的会话、专用 daemon、临时脚本、Workbench 已关闭或清理。31 项台账核销 23 项，8 项为保留的 D/E App、检出、静态部署、身份审计，check 因保留项返回 1。保留密钥和审计供后续复核。未执行删除。

脱敏证据包 default-access-hangzhou-dev.zip 共 21 份文件，含 11 份部署回执、网关观测摘要、JSONL、时间线与校验清单。已核对各文件 SHA256、压缩包完整性与请求唯一性。压缩包 SHA256 为 `07cbcf2775ffb644aa73b333b3956f6aa51de5e3faaea4bab4f4664c914e7dbb`。未入库。
