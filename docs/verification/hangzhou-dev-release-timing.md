# 杭州 Dev 数据库迁移与自动发布耗时

[#2792](https://github.com/different-ai-studio/teamclu/issues/2792) 的五个成功样本耗时为
**10m10s–18m13s**。合并后的协调、Job 和工作负载就绪是主要耗时。SQL-only 的两次发布均重建并滚动了
Cloud API。当前变更缩短工具准备和 GitOps 检查发现的等待，并给杭州 Dev 提供可选的 Argo CD refresh。
线上加速幅度和 ≤ 5 分钟目标仍待真实发布验证。

## 实测基线

时间为 UTC，取 GitHub Actions API 的 run 和 job 时间戳、GitOps PR 的创建与合并时间、
以及发布 job 日志的验证完成时间。镜像阶段从 `plan` job 开始到最后一个镜像 job 完成，
包含调度间隔。DB 和 API 镜像 job 并行执行。总耗时从 run 创建到最后更新。

| 样本和变更 | 总耗时 | 镜像阶段 | DB / API 镜像 job | Dev 发布 job | GitOps PR |
| --- | ---: | ---: | ---: | ---: | --- |
| [#2788](https://github.com/different-ai-studio/teamclu/pull/2788) · [SQL + API](https://github.com/different-ai-studio/teamclu/actions/runs/52453401172) | 18m13s | 1m44s | 85s / 73s | 16m13s | [714](https://github.com/different-ai-studio/teamclu-k8s/pull/714), [715](https://github.com/different-ai-studio/teamclu-k8s/pull/715), [716](https://github.com/different-ai-studio/teamclu-k8s/pull/716) |
| [#2791](https://github.com/different-ai-studio/teamclu/pull/2791) · [SQL-only](https://github.com/different-ai-studio/teamclu/actions/runs/52471505477) | 14m43s | 2m02s | 85s / 104s | 12m25s | [718](https://github.com/different-ai-studio/teamclu-k8s/pull/718), [719](https://github.com/different-ai-studio/teamclu-k8s/pull/719), [720](https://github.com/different-ai-studio/teamclu-k8s/pull/720) |
| [#2799](https://github.com/different-ai-studio/teamclu/pull/2799) · [SQL-only](https://github.com/different-ai-studio/teamclu/actions/runs/52484293245) | 13m00s | 1m38s | 78s / 82s | 11m05s | [725](https://github.com/different-ai-studio/teamclu-k8s/pull/725), [726](https://github.com/different-ai-studio/teamclu-k8s/pull/726), [727](https://github.com/different-ai-studio/teamclu-k8s/pull/727) |
| [#2803](https://github.com/different-ai-studio/teamclu/pull/2803) · [SQL + API](https://github.com/different-ai-studio/teamclu/actions/runs/52491033516) | 16m20s | 2m15s | 73s / 116s | 13m20s | [729](https://github.com/different-ai-studio/teamclu-k8s/pull/729), [730](https://github.com/different-ai-studio/teamclu-k8s/pull/730), [731](https://github.com/different-ai-studio/teamclu-k8s/pull/731) |
| [#2822](https://github.com/different-ai-studio/teamclu/pull/2822) · [SQL + API](https://github.com/different-ai-studio/teamclu/actions/runs/52659281616) | 10m10s | 1m31s | 71s / 58s | 8m08s | [739](https://github.com/different-ai-studio/teamclu-k8s/pull/739), [740](https://github.com/different-ai-studio/teamclu-k8s/pull/740), [741](https://github.com/different-ai-studio/teamclu-k8s/pull/741) |

每格为「PR 创建到合并 / 合并到验证完成」，四舍五入到秒。
最后一列的验证包含 Cloud API 和 heartbeat 的滚动、镜像 digest 及公开 API smoke。

| 样本 | DB preflight | DB apply | Cloud API | Release 工具准备 |
| --- | ---: | ---: | ---: | ---: |
| #2788 | 58s / 202s | 58s / 350s | 57s / 207s | 20s |
| #2791 | 58s / 199s | 58s / 144s | 47s / 209s | 14s |
| #2799 | 48s / 57s | 47s / 183s | 50s / 242s | 22s |
| #2803 | 58s / 201s | 46s / 161s | 46s / 253s | 17s |
| #2822 | 48s / 111s | 59s / 77s | 48s / 112s | 14s |

- 旧日志记录 PR 合并和验证成功，缺少首次观察到 Argo revision、Job 开始与完成的时间戳。
  这些间隔包含 Argo 调谐、镜像拉取、调度、Job 或 Pod 就绪及观测延迟。#2788 的 apply
  间隔为 350 秒，不能用一次默认轮询间隔解释。两个 issue 样本从 Cloud API Ready Pod
  摘要到 smoke 完成约 1.5–2 秒。
- DB 镜像完整校验步骤耗时约 35–41 秒。从首次输出 `Pulling from` 到下载完成约 26–28 秒，
  其余包含远端 manifest 验证、连接开销和本地校验。省掉非关键路径上的 DB 镜像开销，
  对当次总耗时的影响可能为零。

## 实施范围与收益判断

| 方向 | 本次结果 | 收益与约束 |
| --- | --- | --- |
| 工具准备 | 固定版本 PyYAML 安装到 runner 临时目录，发布脚本仍用独立依赖路径 | 去掉每次创建 venv 和引导 pip 的开销。线上准备步骤包含下载和 kubectl 检查，需单独测量 |
| GitOps 等待 | 缩短 Dev GitOps 验证检查的轮询间隔，增加阶段观测 | 每次 PR 的通过条件和检查执行耗时保持原语义。收益来自更早发现通过 |
| 按需 Argo refresh | 默认关闭。显式启用后，合并新的 Platform GitOps PR 时请求 normal refresh，失败回退到正常轮询 | 预计可减少等待下一次调谐的时间。Job 和 Pod 就绪仍受集群及镜像条件限制。现有样本无法证实固定节省 6–9 分钟 |
| SQL-only 跳过 Cloud API | 本次保留同一 source SHA 和 attempt 的配对 artifact 及发布流程 | #2791 和 #2799 的反事实估算分别约 4m35s 和 4m55s，取 Cloud API 路径耗时加构建关键路径差值。仍需持久化独立数据库 checkpoint |
| 合并 Dev DB GitOps 阶段 | 本次保留两次 PR 和两个可审计 Job | 省掉一轮创建、检查和调谐。收益与 refresh 重叠。涉及 Job UID 和 revision 证据契约，需要拆解验证 |
| 迁移镜像回拉 | 继续按公开 ACR digest 回拉并读取镜像内 SQL 清单 | 可以评估单次构建导出本地镜像并推送。替代方案须将本地验证的运行时配置与层内容绑定到已发布 manifest，并测量导出开销 |

### SQL-only 的续作条件

镜像选择器在 [prod-images.yml](../../.github/workflows/prod-images.yml) 中配对两个 artifact，
保证重试或排队时读到同一 SHA 的完整 SQL 和镜像清单。`teamclu-k8s` 的发布工具把可供后续
发布使用的 DB ledger 和 preflight/apply 证据写入 Cloud API 发布回执。迁移 runner 发出的
PostgREST schema reload 通知只解决 schema 缓存刷新，回执仍需落盘。

可以先引入独立、带版本的 DB checkpoint，仍保留同一 attempt 的 Cloud API artifact
用于追赶失败的滚动。持有现有 release 并发锁时，从实际已验证的 API 和 heartbeat digest
回溯已发布源码，对比完整镜像构建输入与当前候选（当前 Docker context 为 `services/fc/`）。
只有证据匹配、候选通过祖先校验且两项工作负载健康时才沿用 digest。回执记录候选 SHA、
沿用的镜像来源、迁移批次、ledger、GitOps revision 和验证结果。未知、失配、手动 pin 或前一轮
发布失败时进入正常 API 发布或阻断，并复核重试路径。随后才能在镜像计划阶段评估跳过构建。
仅对本次 push 的 diff 做判断会漏掉前次失败发布和乱序执行。

合并 Dev DB 阶段需要在同一不可变批次内以 preflight 成功作为 apply 的硬门槛，记录两阶段
退出结果，并保留 apply 前重新校验 ledger、锁和角色的防线。重试只允许继续执行已批准批次
中连续已应用前缀后的 SQL。失败保留证据与部分 ledger 状态。Cloud API 和 heartbeat
继续依赖已完成的 DB 验收。撤回工作负载依赖上一已验证 digest，已提交的 DDL 使用经过审核的
修复迁移。Prod 的人工审批、迁移窗口和发布流程使用其现有契约。

## 本地验证

使用同一个 PyYAML 6.0.2 wheel，在本机 Python 3.9 上离线重复三次。只计依赖准备时间，
旧 venv 路径中位数 **2.32s**，直接安装到临时目录的中位数 **0.25s**。
两条路径均验证从各自临时目录加载固定版本并成功解析 YAML。该测试未计入网络或 kubectl，
也未模拟 GitHub runner。#2822 的 Ubuntu 26.04 runner 使用 Python 3.14，日志显示
PyYAML 6.0.2 需要从源码构建，因此安装继续支持 sdist。工作流 YAML 和变更步骤通过
Bash 语法检查。迁移 bundle 和 PostgreSQL 17.11 集成测试通过，覆盖身份、ledger、
迁移事务回滚和失败后续跑。GitOps 发布相关的 57 个测试和仓库 validator 通过。

## 真实发布验收

1. 先发布兼容的 GitOps 工具，确认关闭 refresh 时运行正常，再通过
   [杭州 Dev 发布指南](../release/hangzhou-dev.md) 的开关启用。记录 GitOps 工具 SHA、
   各 PR 的 revision、Argo 观测和 Job 时间。每类成功样本至少测三次，并用相同的 run 创建到完成口径
   核对 ≤ 5 分钟目标。记录队列等待、冷启动和镜像缓存状态。
2. 选一个无需新 API 的 SQL-only 迁移，确认 preflight 较 apply 先完成，账本已验证，
   release receipt 和 smoke 均可追溯。当前版本仍预期三轮 PR。实现 SQL-only 快路径后，
   同样的用例应证实 API/heartbeat digest 沿用且证据完整。
3. 选一个需要同步发布 API 的迁移，确认 apply 和 ledger 验证成功后才创建 Cloud API GitOps PR。
   核对 app revision、Pod digest、heartbeat 和公开 API smoke，并核对真实 Argo refresh 是否
   由现有角色接受、gateway 是否支持、Job 生命周期时间是否完整。
4. 覆盖 refresh 错误回退、preflight 失败阻断、apply 部分成功后重跑、两个相邻或乱序候选、
   Cloud API rollout 失败后追赶，以及已有 revision 的重跑。用发布指南核对 digest 回滚和 DB
   修复迁移语义。变更关闭 refresh 后应回到原观测路径。
