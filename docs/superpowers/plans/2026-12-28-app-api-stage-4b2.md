# Stage 4B.2 Implementation Plan · 环境级授权与首次接入

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal** 在本地验证首授可准备身份，只有两端部署证明与网关确认匹配才可视为就绪。
**Architecture** 沿用 A2 密钥和 B1 事务锁。平台配置的环境网关范围用于准备，不能从零就绪网关推导全网许可。保留现有单环境读写与 B1 的 ready 语义。4B.3 前不连接实际 Kong 写路径。
**Tech Stack** PostgreSQL 17、pgTAP、TypeScript、node:test。
**Spec** A2/B1 与内部 API 数据契约 v1（2026-12-28），dev 88ad2fb69 和 docs/verification/app-api-stage-4b1.md。

## Global Constraints
仅本地，显式双端归属，同团队、目标管理员、唯一共同网关、有效操作与精确方法路径。禁止默认环境回退、重签旧凭据、放宽旧写入、平台 invoke 和上线。受保护授权待 C2。
## Review Focus
网关空集、歧义、同 App 多环境凭据碰撞、撤权后迟到回执、卸载与重建。每个任务先观察失败，再实现，回归后独立审查。
## Task 0 首次授权的前置条件
- [x] 在 services/supabase/tests/app_api_environment_scope.sql 复现零身份无法解析共同网关。补充空集合、多个交集、非管理员、操作不符、失败回滚和幂等测试。
- [x] 通过 20261230090000_app_api_environment_scope.sql 与 20261230093000_app_api_environment_bootstrap.sql 建立可信候选和目标操作绑定。服务端提供完整候选，拒绝覆盖既有范围。锁定两端后读取 B1 事实，在同一事务内初始化、复核与保存意图。
- [x] 区分平台可放置的网关、B1 已登记的网关和实际部署证明。三者相互独立，不修改 B1 的 ready 定义。
## Task 1 事务适配
- [x] 在 services/fc/test/app-api/environment-transaction.test.ts 测试首次授权和快照变化，node --import tsx --test 观察失败。
- [x] 新增 services/fc/src/lib/app-api/environment-transaction.ts，锁定双端后调用 B1 快照与 4B.1，分开准备与已就绪的网关。重新鉴权、核验操作和绑定版本。测试通过后提交。
## Task 2 身份与 Secret
- [x] services/supabase/tests/app_api_environment_identity.sql 验证 A2 切换前后与双网关、双环境。
- [x] 新增 20261230100000_app_api_environment_identity.sql，扩展复合身份及引用，保留旧约束兼容与密文。独立测试通过提交。
## Task 3 授权与回执
- [x] services/supabase/tests/app_api_environment_edges.sql 覆盖首次准备、撤销、重试、过期回调与部署变更。
- [x] 新增 20261230110000_app_api_environment_edges.sql，显式环境的授权意图、审计、版本化回执及生命周期隔离。保留旧路径拦截，禁止直接发布。测试通过提交。
## Task 4 联合回归
- [x] 核对 B1 和 A2 的锁序、迁移顺序、存量兼容与实际新旧接口连接，补充必要的集成测试。
- [x] 在独立数据库运行 services/supabase/tests/run.sh，FC 运行 pnpm typecheck 和 pnpm test。记录跳过项与验证限制。独立复审并保留本地提交。

## 审查修订与后续边界
- [x] 空单环境允许在 A2 正式切换后对初始环境登记，禁止与旧身份混写。覆盖单环境调用多环境、撤权与最后一份回执双连接竞态。新增 app_api_environment_edge_race.sh。
- [x] B1 正常卸载准入时由受限事务吊销 Caller。尚未完成的卸载拒绝新授权与身份登记。A1 整体删除、卸载和 B1 对有关环境的回收在有保留引用时提前失败。
- [x] 延迟确认绑定目录文档版本、操作和路由版本。已确认事实允许同操作文档更新，替换路由、撤权或切换在服部署必须重新核验。
- [x] 按 A2/B1 v1 实现新环境身份的受控退役和重新发行。B1 下线、网关撤出回执和成功清理三者缺一不可。[增量计划](2026-12-28-app-api-stage-4b2-retirement.md)。
- [ ] 4B.3 由受信服务提供真实放置集合、A2 凭据与签发密钥，接入 Kong 和部署观察器。联调前禁止使用新表驱动流量。
- [ ] 4B.4 迁移管理 HTTP、申请和提案到显式双端环境，关联版本化意图与任务。旧单环境记录不改写。受保护环境继续等待 C2。

详见 [本地验证记录](../../verification/app-api-stage-4b2.md)。
