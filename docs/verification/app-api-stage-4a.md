# Stage 4A 提供方入口证据核对

本地基线 `0411ca9fe`，候选代码 `07f46c186`。[PR #2751](https://github.com/different-ai-studio/teamclu/pull/2751) 合入 dev 后的代码树与本地候选一致。平台 invoke 保持关闭，不部署生产或香蕉。

## 能证明什么

提供方管理员从应用库进入内部 API，按需核对一个 App。报告分列历史发布导致的公网代理前缀保留、FC 管理面配置和当前部署的验签回执。核对时间表示生成报告的时间。已接受风险、缺少回执、云端清单不完整和配置漂移均须分别处理。实际数据面仍为未知，详见[逐入口核对表](../runbooks/app-api-entry-review.md)。

源站查询前后校验权限和部署快照。A1 只认固定的初始绑定。报告到期或失焦后清除旧结果，临时读取错误支持重试，撤权操作独立鉴权。复审已覆盖受管域名 HTTP 加 JWT 与私网触发器策略的差异、权限复查失败和缺失部署回执。

## 本地验证

| 项目 | 结果 |
| --- | --- |
| PostgreSQL 17.6 隔离库 | 从 dev 的 284 项迁移升级到 285 项，另从空库执行 285 项。各通过 158 个 pgTAP 文件，零隔离。入口专项 42 项。数字仅表示本地迁移集 |
| A1 并发 | 升级库 fence 3 项，空库 activate 10 项通过。两库及临时卷已清理 |
| Hono 与实际 service_role RPC | 合成身份，管理员 200，写权限成员 403，仅一次模拟 FC 管理读取 |
| Cloud API | OpenAPI 校验及类型检查通过，专项 503 通过、4 跳过。全量 3485 通过、40 跳过、零失败，含本地 Supabase 不可达而跳过的 sync-flow 用例 |
| Web | 类型检查及定向 lint 通过，相关测试 354 通过。全量 5694 通过、9 跳过、零失败 |
| 示例、CLI、daemon | 分别通过 9、85、11 项 |

ZIP 状态缺失与报告投影分别测试，未端到端复现历史接管。跳过项不计入通过。以上结果不代表杭州线上账本、真实 FC 配置或公网与内网连通性。

## 杭州 dev 发布回执

2026-12-27，[发布任务 52117749036](https://github.com/different-ai-studio/teamclu/actions/runs/52117749036/job/161155788393) 成功。两份制品的来源均为 `1c5dcb881c35fea8804e9368ad3a71abd71bdfc9`。

| 目标 | 验证结果 |
| --- | --- |
| Platform DB | [预检 #656](https://github.com/different-ai-studio/teamclu-k8s/pull/656)、[执行 #657](https://github.com/different-ai-studio/teamclu-k8s/pull/657) 通过。迁移镜像 `sha256:5f5e70728231132ff1a27a19879aad2d68527b1d9ae2e814aad705628f33da9b`。runner 校验账本 286 → 287，新增目标迁移一次，MD5 `d91b81756542a53659f601aee5276604` |
| RPC | Dev Ops MCP 查询实际函数权限，SECURITY DEFINER，service_role 可执行，anon 和 authenticated 不可执行 |
| Cloud API | [GitOps #658](https://github.com/different-ai-studio/teamclu-k8s/pull/658) 的 `4e2c4b05` 已 Synced/Healthy。发布回执中就绪 Pod 和 heartbeat Job `cloud-api-app-heartbeat-29972999` 的 imageID 均匹配 `sha256:66cffb449277b8645c117d7d791667e48b295c91547307e71084e3bec48f09a3` |
| 匿名检查 | 健康检查 200，确认列表、诊断和入口报告均为 401。未调用业务接口 |

## 杭州 dev 只读验收通过

2026-12-27 13:59:53–14:07:52 UTC，原同团队 D/E。Chrome 使用与合并提交同树的本地 Web v0.2.3，经隔离的只读代理连接杭州 dev Cloud API。未发布独立 Web 或桌面安装包。

| 角色或核查项 | 实测 |
| --- | --- |
| 管理员 | 应用库直接打开 E 的内部 API，无须创建聊天。E 报告 200，保留公网代理内部路径前缀。D 报告 200，前缀未保留。二者源站配置均为 protected，均无当前部署验签回执 |
| 同团队普通成员 | E 已发布 GET v7 文档 200，页面可查看参数及响应结构。E 管理报告 403，D/E 应用详情均 404 |
| 授权与路由 | 验收前后 D/E 身份暂停，E 两条路由禁用且调用方为空，D 到 E 无有效授权。诊断 invokeEnabled=false，数据面未知 |
| 发布任务 | Dev Ops MCP 按原网关及 D/E 的 app_id 查询 app_api_jobs。13:58:02 和 14:08:57 UTC 均为 97 条，最大代 190，排队或运行中 0 条 |
| 清理 | 首次成员组织切换被本地代理拦截，定向注销并调整代理后重试通过。6 个会话注销均 200，刷新均 401。关闭 5 个标签，清理站点缓存和临时服务。脱敏记录 hz-dev-4a-readback-f477 的 events.jsonl 和 summary.txt 通过 SHA-256 校验，样例退役或 2027-01-27 复核留存 |

QA 未执行平台代调、业务调用、部署或授权写入。未独立统计整个网关的业务流量。停用样例不能证明活跃部署的验签或实际网络隔离。本轮未核验其他团队及额外域名，未处理 2C 两次历史激活的会话。
