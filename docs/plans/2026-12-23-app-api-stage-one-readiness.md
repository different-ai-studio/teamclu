# App API Stage 1：最新基线与实施条件评估

> 本文是开始实施前的基线快照；后续代码与测试进度见[首批实施记录](../verification/2026-12-23-app-api-stage-one-execution.md)。文中的“未实施”描述评估时点，不覆盖之后的实施提交。

日期：2026-12-23。范围：更新本任务代码基线、重新评估实施条件和修订计划。未实施业务功能，未部署、修改数据库或访问香蕉环境。

## 结论

可以继续进行最小 Stage 1 代码移植与隔离验证；香蕉现场权限不阻塞这些工作。香蕉按用户假设交付可手动安装的独立 Docker Compose Kong 包。当前尚不能宣称任一环境已具备完整上线条件。

先解决两项代码前提：旧分支的 App API 基座未进入最新 dev，须按功能选取移植；当前 FC 已有 HS256 源站 JWT，新增 RS256 内部调用 JWT 必须与它兼容。安装 Kong 本身不能补齐这两项。

完整任务见[修订实施计划](2026-12-05-app-api-stage-one.md)。Task 0A/0B 是新增前置；Task 10/10B 分别负责 ACK 与手动 Compose 安装适配。

## 1. Git workflow 与最新代码

已成功 `git fetch origin --prune`；以下为本次核查时的远端引用：

| 项目 | 已核实值 |
| --- | --- |
| 上游 | `https://github.com/different-ai-studio/teamclu.git`，origin就是upstream |
| dev | `f9f64ced869c752305ad792bf1aa33166faf5b4f`，2026-12-23 |
| main | `cf7b07c41a414e8ddf2f873863d6137710c9f095`，2026-12-21 |
| 新任务分支 | `codex/app-api-stage-one-reassessment-20261223`，从上述origin/dev创建 |
| 任务目录 | `/Users/dengwei/.codex/worktrees/app-api-control-plane/teamclu` |
| 旧任务分支 | `codex/app-api-phase-two`，保留于 `4eeb87699176910a83906d9757e504665f0be322` |
| 旧分支与dev差异 | `git rev-list --left-right --count codex/app-api-phase-two...origin/dev` = 49 / 866独有提交 |

原任务目录已消失，本轮重建并重新关联此chat。主checkout `/Users/dengwei/git/teamclu` 的其他未提交工作保持原状。未直接pull/rebase主checkout，未将整个旧分支合入新分支。新分支中的应用源代码等于上述dev基线；仅恢复/修订本任务设计文档。

当前共享规则在 [`git-workflow.md`](../release/git-workflow.md:8)：日常任务从最新upstream dev开始，PR目标dev，squash merge；生产晋升采用验收过的dev SHA→main，merge commit。禁止直接push dev/main，agent的push/PR仍需用户明确授权。PR需要相关issue与Deployment Dependencies。若提前集成未完成能力，用分环境默认关闭的feature flag并保持schema兼容。

杭州dev合入后存在自动部署路径，不能认为“合并只是存代码”。依赖须在合并前就绪，或功能关闭时既有服务不得依赖新表、Secret和Kong。详见[dev release guide](../release/hangzhou-dev.md:8)。

## 2. 当前源码事实与旧计划差距

| 事实 | 证据 | 实施影响 |
| --- | --- | --- |
| 最新dev不含 `services/fc/src/lib/app-api/`、`services/app-api-runtime/`、旧app_api迁移 | 当前dev tree清单；相关文件仅在旧分支 | 新目录与最小SQL基座必须实际创建/移植，不能假设部署环境已有表/RPC |
| 旧runtime写DB-less `/config` | 旧提交 `4eeb8769` 的 `services/app-api-runtime/src/kong.ts` | 不直接连接Postgres Kong |
| Postgres publisher已有独立提交 | `6d0c369e23d0086e568e125e40bb1816764ac183`，compiler/publisher/Admin adapter及测试共9文件 | 可以选取复用；非最新dev能力，仍须补环境owner、持久fence、安全配置完整readback与接线 |
| 当前Hono routes是正式入口 | `services/fc/src/lib/routes/index.ts` 与AGENTS backend boundary | 新route注册到routes模块；business-api.ts仅测试桥 |
| 当前依赖已更新 | `services/fc/package.json` 使用jose6、当前Hono/SDK/TS及lock | 不把旧分支整份package/lock导入造成降级 |
| 当前支持完整app_code身份 | `services/fc/src/lib/apps-function-identity.ts` | 继续复用已有app_code，不重新生成public_code |

旧目录/申请审批实现属于可复用资料。本轮Stage1仍只直接维护 `(caller A,target B,method,exact path,enabled)`，不为复用旧表而伪造document/request/approved记录，也不把完整目录产品作为前置。

## 3. FC 入口兼容是首要技术验证

已核实的当前行为：

- [`apps-origin-auth.ts:88`](../../services/fc/src/lib/apps-origin-auth.ts:88) 生成包含oct对称密钥的HS256 JWKS；这不是可以公开给App的RSA公钥集合。
- [`apps-origin-auth.ts:105`](../../services/fc/src/lib/apps-origin-auth.ts:105) 为目标App签发60秒HS256源站token。
- [`apps-vanity.ts:439`](../../services/fc/src/lib/apps-vanity.ts:439) 删除来访者伪造的源站/用户头；`:470` 写入 `X-Teamclu-Origin-Authorization: Bearer …`。
- [`app-platform/aliyun/fc.ts:424`](../../services/fc/src/lib/app-platform/aliyun/fc.ts:424) 固定该header的TokenLookup；`:780` 的private-origin配置JWT-only触发器、关闭公网默认URL并审计额外入口。

因此：只安装签发 `X-TeamClu-Origin-Token` RS256的Kong，直接指向现有JWT-only FC入口，并不满足当前入口验证契约。此判断基于配置/代码；本轮没有真实FC请求证据。

```mermaid
flowchart LR
    U[公网用户] --> E[External Kong]
    E --> C[Cloud API 登录门禁]
    C -->|现有 HS256 源站头| F[FC 当前入口]
    A[App A] -->|私网 HTTP + BasicAuth| I[Internal Kong 精确 Route + ACL]
    I -->|新增 RS256 内部调用凭据| V[待验证的 FC 兼容入口契约]
    V --> F
    F --> G[App B 内部 handler 前 RS256 验签]
```

实施Task0A先比较同一受控入口兼容两类凭据与单独受控内部入口两条路径，输出明确的TokenLookup/JWKS、入口审计、路径范围与回归断言，再接生产。保留现有公网源站保护，不把FC改anonymous，不向Kong复制平台master key作为临时捷径。“公网不签JWT”在新增能力中只表示不签新的RS256内部调用JWT，不能删除当前Cloud API的HS256源站签名。

## 4. 香蕉：按可手动安装设计，不要求现场权限

**已知：** 用户无查看香蕉环境权限，并允许先假设可以手动安装Kong。**未核实：** 现场主机、数据库、Compose project、边缘代理和FC网络。仓库现有Belayo workflow描述Dokploy/Swarm；这只能证明发布脚本的契约，不能覆盖用户对现场的描述。

交付独立包 `deploy/belayo/app-gateways/`，由有权限的维护者执行，不要求改变现有平台编排。包的契约：

| 项目 | 安装包要求 | 现场需维护者回交的证据 |
| --- | --- | --- |
| 两网关 | External静态DB-less，Internal建议Postgres以复用同一publisher | 实际镜像digest/服务名/专属project |
| 入口与管理 | Internal只绑定明确私网IP；Admin仅loopback；publisher共享其network namespace | 端口绑定、网络策略和双向请求结果 |
| Kong数据库 | 专属DB/账号，Postgres数据volume与备份；不混入业务schema | DB身份与迁移/备份回执，不能回交秘密值 |
| 新增密钥 | 只读挂载整个受保护宿主机目录，原子新增B独立key文件 | 新增前后Kong container ID/StartedAt不变 |
| 控制面 | 当前Cloud API有对应API/最小迁移、服务身份及环境绑定 | 发布generation/hash、ACK与拒绝请求矩阵 |
| 重启恢复 | Kong重建后重建共享其网络命名空间的publisher/relay，重新握手 | 旧身份与旧ACK失效，恢复后数据面通过 |
| 公网接线 | 现有边缘代理→External Kong→Cloud API；保留登录和源站JWT | 公网普通页面行为不变、内部路径拒绝 |
| 回滚 | 镜像回退+更高generation逻辑快照，保留数据库volume | 实际generation、旧caller拒绝，不执行down -v |

手动安装Kong不代表已完成平台数据库迁移、Cloud API发布、插件兼容或FC私网互通。内网请求禁止为凑通路临时改走公开端口。现场参数可先使用显式未填写模板；缺参数应在preflight拒绝执行，而不是猜测。

## 5. 杭州 Kubernetes 前置（专职 agent 核查）

本次k8s agent已fetch并核对 `teamclu-k8s/main` = `f77843d711430478b7bda3b8e44be8d6d122fc25`（2026-12-23）。以下是Git事实，不是live集群核查。

| 条件 | 当前Git状态 | 下一步 |
| --- | --- | --- |
| dev公网App Kong | 已有dev overlay、Argo登记与公网ALB App路由 | 复用；不要再按“dev无App gateway”设计 |
| dev内网App Kong | 没有dev overlay及对应Argo Application | k8s owner准备独立namespace/DB/key/私网入口与FC网络依赖 |
| prod内网Kong | 单副本Recreate、Postgres、expressions、Admin loopback | 适合单写publisher，不直接扩容 |
| prod signer image | `sha256:43b56bbbb8a82a9e8eb83e11099732607465a04410eb6537116de555d54ca5eb` | image owner核对插件源码、schema与架构，不沿用旧digest假设 |
| publisher | 尚无sidecar | 新增持续任务拉取、独占发布、版本ACK |
| keys/readiness | 整目录Secret挂载，但optional；readiness仅Kong自身 | 增加文件/指纹/配置generation就绪判定 |
| egress | 当前policy明确DNS与平台RDS，未证明FCHTTPS出口 | 据实际目标补FC443与控制面出口，实测双向 |
| observer | 当前watcher不覆盖App Kong | 补覆盖或安排ACK Workbench只读验收 |

证据源：
- [prod内网Kong manifest](https://github.com/different-ai-studio/teamclu-k8s/blob/f77843d711430478b7bda3b8e44be8d6d122fc25/gateway/apps-internal-kong/prod/manifest.yaml)
- [prod内网NetworkPolicy](https://github.com/different-ai-studio/teamclu-k8s/blob/f77843d711430478b7bda3b8e44be8d6d122fc25/gateway/apps-internal-kong/prod/network-policy.yaml)
- [dev外网Kong](https://github.com/different-ai-studio/teamclu-k8s/blob/f77843d711430478b7bda3b8e44be8d6d122fc25/gateway/app-external-gateway/dev/manifest.yaml)
- [dev App公网Ingress](https://github.com/different-ai-studio/teamclu-k8s/blob/f77843d711430478b7bda3b8e44be8d6d122fc25/component/dev-edge/app-ingress.yaml)

## 6. 数据库与发布流程修正

当前规则在[AGENTS数据库章节](../../AGENTS.md:385)：Supabase MCP已退役；杭州Ops MCP仅用于只读核查，schema/RLS/RPC经各自环境release procedure。新迁移与pgTAP仍入Git。杭州prod是受控 `db-migrations` Job，dev按dev guide自动preflight/apply/ledger顺序，不能混用身份。

新表须在迁移中按[runner contract](../../deploy/db-migrate-psql/README.md)标记business读权限；凭据表不向ops reader开放。香蕉维护者按其审查过的独立DB变更流程执行并回交回执，Kong安装包不携带平台DDL或平台DB密码。

## 7. 本轮验证与缺口

| 检查 | 结果 |
| --- | --- |
| git fetch /最新dev新worktree | 完成，先从fcb657314建立，最终复核并快进至origin/dev=`f9f64ced8` |
| `cd services/fc && npm ci --no-audit --no-fund` | 成功，173 packages；npm提示部分依赖install scripts未批准，未扩大执行权限；后续build和测试可运行 |
| `npm run build` | 通过 |
| `npm run typecheck` | 通过 |
| `node --import tsx --test test/apps-origin-auth.test.ts test/apps-origin-config-wiring.test.ts test/apps-auth-gate.test.ts test/deploy-env-parity.test.ts` | 83通过，0失败 |
| `node --import tsx --test test/provisioning/fc-client.test.ts test/provisioning/app-deploy.test.ts` | 169通过，0失败 |
| Docker CLI | 存在，但daemon socket不可用；未启动daemon |
| Postgres/Kong集成、pgTAP、真实FC、香蕉安装 | 未执行 |
| ACK/Argo live、DB ledger、Secret实存与真实网络 | 未执行；本轮只读Git核查 |

最终复核时dev新增PR#2681，本任务已快进到f9f64ced8；`git diff --exit-code fcb657314..HEAD -- services/fc services/supabase .github/workflows docs/release/git-workflow.md`为空，相关测试输入未变，因此沿用本轮252项结果，未因无关UI变更重复测试。这些测试证明当前相关代码基线通过，不能作为尚未移植的Stage1功能验收。

## 推荐推进顺序

1. Task0A完成两类JWT的兼容设计/本地provider验证；Task0B选取旧代码建立最小基座，feature flag默认关闭。
2. 实现直接清单、凭据/公钥部署、Postgres发布器、持久版本与失败收敛；本地启动Docker后执行隔离闭环。
3. 独立交付香蕉手动安装包与维护者验收清单；同期由k8s owner准备杭州dev内网依赖，彼此不阻塞。
4. 获得指定环境发布授权后，先schema/依赖再代码与配置，记录真实FC链、撤权、new-key无重启和更高generation回滚证据。香蕉无现场权限时保持“安装包已验证、现场未验收”的准确状态。
