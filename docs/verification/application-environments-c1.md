# C1 同环境版本发布与手动回滚验收

**以下原版记录仅作历史参考。自动接管和实时配置比较尚待真实 Dev 验收。** [B2 核心路径](application-environments-b2.md)已结项。

## 瘦身版本地验证

- 以 `ea27cc0ef` 为基础。Cloud API 类型检查通过，全量 4,188 通过、61 跳过、0 失败。单独复跑 B2 发布与 C1 专项 144/144，计数不累加。隔离 PostgreSQL 17 全量 pgTAP 218 组通过。
- 使用真实 finalize 服务，模拟 FC 和数据库 RPC。先固定旧包为版本 6，回读原 Trigger、stable 和版本 6 后才写新包并切到 7。丢失接管确认回执后重试保持在途，不重写函数。独立数据库测试覆盖同一 B1 操作下的接管、候选失败、再次发布、网关联动与清理。
- 取消名单不改变协议边界。当前自动接管覆盖已激活多环境、使用内置仓及私有 JWT 入口、无自定义健康检查的 ZIP 发布。旧单环境协议不自动升级，关联网关的旧入口沿用 B2。已有 stable 不得降级。仅允许持有有效绑定、成功在服记录及匹配应用 ID 和部署标记的初始环境在首次接管时缺少环境 ID。按 B1 操作锁下的原始映射判定，切换默认环境不改变归属。保留旧配置原样，禁止跨环境、空值或冲突标记。
- 真实分离 owner、旧写入器排空、Dev FC 与 Desktop 待验。GC 和受管下线仍保留单写入者保护。旧密钥引用、部署配置和云资源均未改动。

## 原版历史本地证据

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

每步记录时间、提交、镜像 digest、迁移差集、脱敏账号与区域、App/环境、Function ID、操作与请求 ID、generation、Deployment、Release、FC 数字版本、配置比较方式与结果、入口回读、结果和清理责任人。缺项注明原因。禁止记录原始变量、密钥、令牌和签名地址。按[杭州 Dev 发布门槛](../release/hangzhou-dev.md#c1-fc-version-release)分阶段申请授权，旧 PoC 授权不沿用。

1. **兼容与样本**。核对追加迁移、旧写入器排空及存量读路径。用内置 Gitea 的私有合成 Data App，准备已在服 LATEST 和空环境，记录原 URL、Trigger、函数 ID、认证、容量、数据标记及在服部署。
2. **普通发布自动接管**。用现有发布权限执行一次发布，核实旧 LATEST 先固定到数字版本，stable 和原 Trigger 回读一致后才允许写新代码。基线和候选共用 B1 操作，独立标记，不补造历史 Release。缺少接管信息时验证不能覆盖原函数。
3. **入口及隔离**。核对原网址、Trigger ID、私网 JWT、登录策略、容量和 stable 唯一指向。缺部署期证据的接管版本不可作快退目标。Test 无历史版本时通过 Cloud API 首发，确认独立 Function、入口和数据。实测旧客户端歧义写、跨环境请求被拒，Desktop 发布中切换 Tab 后状态归属正确。
4. **发布与回滚**。经产品入口依次发布标记 A、B，重复提交原请求，主动重发同包，再从 Desktop 回到同环境的 A。重试只产生一份结果，主动发布每次新增部署和 FC Version。Release 按完整 manifest 去重，Desktop #N 取部署 generation。回滚复用目标版本和部署，保留最近尝试。禁止手动改 Alias 代替验证。
5. **成功判据**。逐次独立回读本函数私网入口指向 stable、stable 精确指向目标且无分流，原操作仍有效，事务提交后在服指针与回执一致。无请求也能完成。用请求 ID 和运行标记抽样核对两环境及兄弟入口，记录短暂故障、新旧实例交叠和恢复时间。SLS 仅供诊断，持续错版或最终不可访问须定位，不能结项。
6. **拒绝路径**。先验证配置不变时回滚成功，再分别建立独立基线，改变一个普通变量、提交一条向后兼容的 Migration，各验证快退被拒且在服不动。凭据撤销、迁移部分提交、回执事务失败、结果未知和并发清理留在隔离测试。快退不恢复数据库、文件、Git 或外部系统。交由 Agent 检查 SQL 兼容、修复数据并按权限重新发布，禁止绕过审批或自动逆向 DDL。
7. **退出**。按发布指南先预演清理、核对保护集和积压，再验证受控下线、在途清零及资源核销。未决操作、未确认删除和平台保留项分列，逐项记录期限和负责人。

## 独立门槛

- **API3 未接线**。内部 API 侧仍需锁内读取最新选择、授权和凭据，固定双方选择并在确认时复核，验证 Kong、撤权和逐网关 ACK。多环境侧交付真实切换、回滚、同名重建和入口证据。联合验证旧回执、在途写与兄弟链路连续性前，关联环境和平台 invoke 继续关闭。
- **范围未覆盖**。Static 仅本地回归。外部 Git、镜像、非标准直连域名、额外容量档、实际配额压力、受保护环境、旧客户端版本矩阵均未验收。C2 可并行做非切流开发，存量兼容随各阶段验收。本记录不授权 Prod 或批量接管。
