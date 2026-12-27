# Stage 1A 正式结项 · 杭州 dev 内网 App API

**状态　已结项（2026-12-27，UTC+8）。** 范围仅为杭州 dev 原同团队 QA A 调用 B。已验证从管理 API 到真实 FC 请求的授权和撤权。原 Stage 1 拆分为 1A 与 1B，本结论不覆盖任意新 App 接入、生产就绪或香蕉部署。

## 交付与证据

- [原始范围](../specs/2026-11-02-app-gateway-fc-authorization-paths.md)和[首次常驻验收](hangzhou-dev-direct-kong.md)记录了私网 ALB → Kong → FC、Platform DB 独立 schema、管理口隔离、真实双层 JWT 及 Cloud API 重启后的拒绝。管理口为内网 HTTP 8001，业务入口为内网 HTTP 18080，Kong 到 FC 使用 HTTPS。
- [#2724](https://github.com/different-ai-studio/teamclu/pull/2724) 补齐逐接口回执。第 21 代授权、第 22 代撤权，恢复后第 28 代确认禁用。PUT 重放原提交回执，GET 根据已确认的实际调用方集合返回状态。历史无路由证据的回执不推断成功。
- [#2727](https://github.com/different-ai-studio/teamclu/pull/2727) 移除独立 Publisher 和临时交接入口。下附当次发布与验收记录，时间均采用 UTC。该记录是结项依据，不代表实时集群检查。

## 移交

[Stage 1B 设计](../superpowers/specs/2026-12-27-app-api-stage-1b.md) · [实施计划](../superpowers/plans/2026-12-27-app-api-stage-1b.md)

原计划仍未证实的第二提供方热加密钥、真实多调用方选择性撤权、既有登录与 JWT 异常矩阵、故障恢复及回退演练移交 1B。公网普通路径仍沿用原有登录与源站保护，内部 JWT 的验收不能替代公网登录回归。目录、审批和 Agent 产品工具归 Stage 2。单副本、私网 HTTP 明文和控制面确认后代理短时延迟均为已知限制。

## #2727 杭州 dev 验收归档

[TeamClu #2727](https://github.com/different-ai-studio/teamclu/pull/2727) 合入 dev `818c2a38d6790a4281143374ea9fae859c4d5310`。[发布工作流](https://github.com/different-ai-studio/teamclu/actions/runs/51975666716) 成功。本次没有数据库迁移，历史 SQL RPC 标识和发布回执保留。

### 本地验证和部署

- 干净构建、类型检查和 3,201 项测试通过，37 项跳过。模拟了双调用方的选择性撤权。隔离双调用方真实代理用例未运行，杭州 dev 仅使用原两只 App。
- [GitOps #607](https://github.com/different-ai-studio/teamclu-k8s/pull/607) 先更新镜像并验证旧配置。Cloud API 实际镜像 `sha256:f388a86b7dc27ec6fa20568519f82d9031c7a9704c6d92d5ac64b08b64d9da20`。
- [GitOps #608](https://github.com/different-ai-studio/teamclu-k8s/pull/608) 合入 `50f466d2146a62116fbe9bcfb7fe86c4ae9b6ae8`。ACK 观察到 Deployment 130/130，1 个副本就绪，Argo Synced/Healthy。配置切换后只设置 APP_API_DIRECT_KONG_INVENTORY。旧 inventory、发布开关和交接监听均未设置。回滚旧镜像需先回退配置。
- 独立 App API Publisher 工作负载与 Service 不存在。7 个旧入口均返回 404，Cloud API 与 Kong Admin 健康检查为 200。初始 28/28，无待处理任务和未决写入，有效路由 0。

### 真实请求与发布回执

2026-12-26 UTC，原同团队 QA A/B。A 部署 attempt `06102ae5-79c2-40e4-92dc-495c64ea8490`，B 部署 attempt `db49abb5-e202-48b7-863d-6355eddc2286`。A 凭据摘要、B 公钥指纹及 Kong 持钥证明与部署回执一致。只为本次 B 部署确认就绪。未手动发路由或修改发布回执。

- 基线为 v4 disabled，期望代 22，确认代 34。授权前 A 经 Kong 调用得到 404。普通成员 GET、PUT 均为 403。B 的内部接口和就绪探针通过公网访问均为 404。私网缺原生令牌为 400，缺失及无效 App JWT 均为 401。
- 16:45:41.957 管理员 PUT v5，16:45:42.998186 第 35 代 ACK，任务 `4931070a-d779-4fc9-88e4-395232c65744`。Kong 唯一有效路由为 qa-app-api.dev.teamclu.cn 的 GET /internal/api/v1/direct-qa-2716，保留原路径。16:45:43.815 GET applied 35/35，幂等重放原始回执不改变 GET。16:45:44.443 首次实测 200。缺失及错误 Basic 均为 401，POST 与未授权路径均为 404。
- 16:46:50.452 同一 A 再次返回 200，间隔 66.009 秒，已超过 60 秒源站令牌寿命。两次请求均确认 B 验签和 Basic 剥离通过。
- 16:47:00.609 管理员 PUT v6 撤权，16:47:02.235990 第 36 代 ACK，任务 `24fd61af-a484-4d9d-80c4-236f245549e9`。16:47:02.478 GET disabled 36/36，幂等重放不改变状态。16:47:03.261 仍返回 200，16:47:04.136、05.010、05.901 连续三个 Kong 无路由 404。首次观察到拒绝距 PUT 3.527 秒，受采样间隔影响，并非延迟上限。
- SLS 与持久回执的任务和快照摘要匹配，有效路由 1 → 0。Admin 保留不可匹配对象。使用本次真实采样运行 direct-kong-proxy-live.test.ts 的证据校验通过。

### 恢复结果

A 恢复提交 `2d1711a05759dcb5441aa3334a2ecdc1331a8ba8`，B 恢复提交 `0e6b35039b810bdf78e80a7b5f28eef5c2129bee`。两只样例代码树分别与验收前一致，首页均为 200。A 临时探针已移除，B 两个内部路径的公网访问仍为 404。16:47:51.681 GET v6 disabled，空调用方，desiredGeneration=36，appliedGeneration=42，无风险项。

环境最终为 42/42，有效路由 0，排队或运行任务 0，无未决写入，Admin 和 Cloud API 健康检查为 200。QA 台账 hz-dev-kong-controller-20261227-0017 核销 15/15，四个登录会话已注销，临时工具已清理。保留禁用记录和历史审计。无香蕉或生产部署。
