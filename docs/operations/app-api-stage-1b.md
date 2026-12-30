# 杭州 dev 内部 App API 操作手册

> **历史记录**　杭州 dev 的内网 Kong 及写入器已退役。下列部署和启用命令不再适用。参见[退役执行记录](../verification/app-api-apig-dev.md#退役执行记录)。

功能默认对所有团队开放，验收操作仅限原 QA 团队 A/B 和新 D/E，C 保持停用。禁止用于生产或香蕉。参见[接入步骤](../../examples/internal-api/README.md)、[验收记录](../verification/app-api-stage-1b-hangzhou.md)和[发布流程](../release/hangzhou-dev.md)。

## 启用顺序

1. 核对旧环境代数、路由、未决写和部署锁。原 A/B 已禁用且无在途变更才切换。先应用 20261227100000 和 20261227101000 迁移，再发布兼容 Cloud API，核对账本与历史回执。禁止手改回执或带流量切换。
2. DBA 受审执行专用角色脚本，验证只允许本环境 claim、complete、fail。凭据单独交付。网关负责人验证追加约束、Secret 权限与网络隔离后才启动写入器。单卷容量接近限制时停止新增。仅允许专用身份追加单键和对应证明。不得导出、删除或替换旧键。
3. 先一次性升级兼容 Kong，确认私网 ALB、Admin 限制、FC HTTPS 出口及旧 B。镜像和策略固定后，保留原环境与 Admin，设置 APP_API_KONG_MODE=registry，保持直管开启，同时移除 APP_API_KONG_TEAM_ALLOWLIST、APP_API_STAGE_ONE_APP_ALLOWLIST 和静态 inventory。无独立 Publisher。先完成旧 A/B 回归，再冻结配置并验证 D→E 首次授权。不得提前为 D/E 登记角色。检查单一私网出口可达 E、64 KiB 共享字典有余量。当前按 4 并发、两轮续签最多同时启用 8 个提供方，新增超限须先扩容验证。
4. 只记录 UTC、App、attempt、指纹、代数、请求 ID、状态和 Pod/进程元数据。严禁记录 Secret 正文、密钥、Basic、JWT、数据库 URL 和请求体。热加期间监测进程与重启数、B 请求时间线、Secret 资源版本和投射延迟。

## 诊断与恢复

| 现象 | 处理 |
| --- | --- |
| 401、403、404 | 依次核对部署的调用方凭据版本、ACL、Host/方法/精确路径。成功回执后仍要实测。普通成员管理操作应返回 403 |
| KEY_CAPACITY、KEY_CONFLICT、KEY_UNPROVEN | 停止新写入，核对容量、预留号和指纹。只允许同一预留恢复，不得重发或强制覆盖 |
| projection_pending、projection_timeout | 查 Secret 版本和整卷投射、文件权限、插件持钥挑战。超时后排除原因再 retry，不可重启 Kong 冒充热加 |
| origin_unreachable、key_mismatch | 核对受信 endpoint、私网出口、触发器、部署版本和指纹。纠正后重新部署。不得降低 TLS 校验 |
| guard_unverified | 安装参考 guard 后重部署。管理员可对当前 attempt 显式承担风险，验收不以风险豁免代替正反向测试 |
| 发布失败或 503 | 对照受影响的版本、最新授权与 Admin 回读，检查动态模式签发后 20 秒续签调度及 60 秒令牌有效期。禁止用其他目标令牌兜底 |
| Admin 写入结果未知 | 停止写入，隔离受影响入口。检查旧实例已排空、在途请求终止、实际 ACL 和数据库最新意图。仅 DBA 受审解除未决标记，禁止按超时解锁 |

日常验收结束仅撤回测试授权并核对真实拒绝。恢复 A/B 原版本，D/E 保留审计，按批准范围处置。

全局关闭会撤销该环境全部授权。发现非测试授权时不得作为 QA 清理操作执行。受控关闭保留直管和环境绑定，设置 APP_API_STAGE_ONE_ENABLED=false，核对新代 ACK、实际拒绝和令牌过期。重新打开不会恢复旧授权。核实有效路由、调用方、排队任务和部署锁均为零，期望代与生效代一致。保留凭据和审计。无法确认撤权则立即隔离并停止刷新。只有当前授权能由静态范围承载时，才在无并行写入的窗口恢复原 A/B 白名单及静态 inventory，再回退兼容镜像。否则保持隔离并向前修复。禁止重放包含已撤权限的备份。
