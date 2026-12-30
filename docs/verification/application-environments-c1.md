# C1 同环境版本发布与手动回滚验收

**本地专项通过，杭州 Dev 尚未预检，不能放行试点。** 基线 `f170d7b03`，修复前全量回归提交 `6a0d9262a`。本轮没有读写云资源、发布镜像、开启开关或执行原生 Desktop 验收。[B2 核心路径](application-environments-b2.md)已结项，其余扩展场景不增加 C1 准入条件。C1 仍需独立验证 stable 切流。

## 本地证据

下表记录 `6a0d9262a` 的结果，专项与全量计数不相加。数据库运行于断网的本机 Lima PG 17 隔离容器。FC 的云端响应使用替身。

| 范围 | 结果与边界 |
| --- | --- |
| pgTAP | `app_fc_versions.test.sql`、`app_fc_switch.test.sql`、`app_fc_retention.test.sql` 三份通过，接管分离 owner 38/38。全量 209 文件，0 失败，0 隔离。含操作互斥、撤白后旧写拒绝、回执提交、恢复、清理引用与卸载。分离 owner 演练中的临时授权不可视作 Dev 权限。 |
| FC | 类型检查通过。B2/C1 专项 174 通过，0 跳过。含封存恢复、跨环境拒绝、旧路径、重放、凭据与迁移漂移、保留集及原 Cron tick 只读扫描。全量 4,085 通过，60 跳过，0 失败。跳过项包括外部数据库和本机 Supabase 集成。 |
| Desktop | 类型检查通过，Vitest 全量 5,924 通过，9 跳过。含预览晚到、切换 Tab、分页在服标记、重复确认、断线后原请求重试。未安装旧客户端联测。 |
| API 契约 | OpenAPI lint 通过，17 条警告。内部 API 选择校验仅本地测试，见 [API3 交接](app-api-stage-4b3.md)。 |

**T13 接管补验**。本地 B2/C1 专项 174/174 通过，含 [B2 封存到接管的联合用例](../../services/fc/test/app-environments/b2-deploy.test.ts)。使用真实服务代码和模拟数据库、FC 响应，核对同一部署的配置、CRC64、身份和回执。缺证据、权限撤销、仓库或绑定版本变化、代次变化均拒绝。接管提交回包丢失后不重复写入，原 B2 成功状态不变。未验证真实操作员凭据、私网权限或同包发布。

### 070230 回归

在上述提交上追加 `20261231070230_app_fc_rollback_recovery.sql`。隔离 PG17 账本 338 项，五份 FC pgTAP 通过。分离 owner 的切换 66/66、回滚 83/83。B2/C1 服务端专项 178/178，Desktop 对话框和 Cloud API 客户端 45/45。服务端与 Desktop 类型检查通过，OpenAPI lint 通过，17 条警告。

- 发布自 claim 至结束、接管和回滚自占用至结束，环境变量写入、删除及复制不能改变目标配置。兄弟环境可写。配置写入先发生时，发布仍按原配置校验拒绝漂移。
- 分离 owner 双会话分别让取消和 Alias 预留先持锁，确认迟到写入与迟到取消分别被拒绝。begin 回包丢失后只允许原请求取消尚未预留 Alias 的操作。
- 仅纯回滚有明确 FC 拒绝、原标记一致、无已派发记录且旧在服复核通过时，以失败收尾。超时、泛化 4xx、旧拒绝记录及在服漂移均保锁。精确终态可跨代次只读回放，Desktop 重读历史判断当前在服。

重跑前核实 PGHOST、PGDATABASE 和 current_user 指向已按序加载迁移的隔离实例。以下命令在仓库根用 Bash 分别运行。

```bash
(cd services/supabase/tests && bash run.sh app_fc_versions.test.sql app_fc_switch.test.sql app_fc_reconcile.test.sql app_fc_rollback.test.sql app_fc_retention.test.sql)
(cd services/supabase/tests && bash run.sh)
(cd services/fc && npm run typecheck && node --import tsx --test test/app-environments/{b2,c1}-*.test.ts)
(cd services/fc && npm test)
(cd packages/app && pnpm exec vitest run src/components/apps src/lib/apps src/lib/backend/cloud-api/__tests__/apps.test.ts src/stores/apps-store.test.ts src/stores/app-environment-store.test.ts && pnpm run typecheck)
(cd services/fc && npm run openapi:lint)
```

## Dev 核心验收清单（全部待执行）

每步记录时间、提交、镜像 digest、迁移差集、脱敏账号与区域、App/环境、Function ID、操作与请求 ID、generation、Deployment、Release、FC 数字版本、配置指纹版本、入口回读、结果和清理责任人。缺项注明原因。禁止记录原始变量、密钥、令牌和签名地址。按[杭州 Dev 发布门槛](../release/hangzhou-dev.md#c1-fc-version-pilot)分阶段申请授权，旧 PoC 授权不沿用。

1. **兼容与样本**。空名单证明旧入口与原账本兼容后，登记一个私有合成 Data App，内置 Gitea、ZIP、非空 `--serve`、带主键的可删除标记表。在已激活多环境的 default 上按[单次接管流程](../release/hangzhou-dev.md#one-shot-baseline-and-adoption)预留 B2 finalize。由操作员进程完成 LATEST 基线，核对 `baseline_live`，保留该进程至下一步通过。禁止导出期望配置或用 LATEST 补证。
2. **同包门槛**。接管前在同一 Function 上以完全相同的代码字节和有效配置主动发布两次，取得两个不同的云端数字编号。独立追踪两个从未接流的样本，按授权清除并回读，核对原入口未变。若云端去重或拒绝，记录原始错误码并暂停该路径，禁止改代码、变量或部署标记绕过。此探针不能替代产品发布。
3. **接管与空环境首发**。仅放行该 App 的明确环境。确认同包门槛通过后在原进程单独确认 default 原位接管，核对原网址、Trigger ID、私网 JWT、登录策略、禁公网、容量和 stable 唯一指向。接管沿用原部署，不生成虚构 Release，缺部署期证据的接管版本不可作快退目标。Test 无历史版本时通过 Cloud API 首发，确认独立 Function、入口和数据。实测旧客户端歧义写、跨环境请求被拒，Desktop 发布中切换 Tab 后状态归属正确。
4. **发布与回滚**。经产品入口依次发布标记 A、B，重复提交原请求，主动重发同包，再从 Desktop 回到同环境的 A。重试只产生一份结果，主动发布每次新增部署和 FC Version。Release 按完整 manifest 去重，Desktop #N 取部署 generation。回滚复用目标版本和部署，保留最近尝试。禁止手动改 Alias 代替验证。
5. **成功判据**。逐次独立回读本函数私网入口指向 stable、stable 精确指向目标且无分流，原操作仍有效，事务提交后在服指针与回执一致。无请求也能完成。用请求 ID 和运行标记抽样核对两环境及兄弟入口，记录短暂故障、新旧实例交叠和恢复时间。SLS 仅供诊断，持续错版或最终不可访问须定位，不能结项。
6. **拒绝路径**。先验证配置不变时回滚成功，再分别建立独立基线，改变一个普通变量、提交一条向后兼容的 Migration，各验证快退被拒且在服不动。凭据撤销、迁移部分提交、回执事务失败、结果未知和并发清理留在隔离测试。快退不恢复数据库、文件、Git 或外部系统。交由 Agent 检查 SQL 兼容、修复数据并按权限重新发布，禁止绕过审批或自动逆向 DDL。
7. **退出**。按发布指南先预演清理、核对保护集和积压，再验证撤白、受控下线、最终空名单及资源核销。未决操作、未确认删除和平台保留项分列，逐项记录期限和负责人。

## 独立门槛

- **API3 未接线**。内部 API 侧仍需锁内读取最新选择、授权和凭据，固定双方选择并在确认时复核，验证 Kong、撤权和逐网关 ACK。多环境侧交付真实切换、回滚、同名重建和入口证据。联合验证旧回执、在途写与兄弟链路连续性前，关联环境和平台 invoke 继续关闭。
- **范围未覆盖**。Static 仅本地回归。外部 Git、镜像、非标准直连域名、额外容量档、实际配额压力、受保护环境、旧客户端版本矩阵均未验收。C2 可并行做非切流开发，存量开放留给 C3。本记录不授权 Prod 或批量接管。
