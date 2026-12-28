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
## Task 1 事务适配
- [ ] 在 services/fc/test/app-api/environment-transaction.test.ts 测试首次授权和快照变化，node --import tsx --test 观察失败。
- [ ] 新增 services/fc/src/lib/app-api/environment-transaction.ts，锁定双端后调用 B1 快照与 4B.1，分开准备与已就绪的网关。重新鉴权、核验操作和绑定版本。测试通过后提交。
## Task 2 身份与 Secret
- [ ] services/supabase/tests/app_api_environment_identity.sql 验证 A2 切换前后与双网关、双环境。
- [ ] 新增 20261230100000_app_api_environment_identity.sql，扩展复合身份及引用，保留旧约束兼容与密文。独立测试通过提交。
## Task 3 授权与回执
- [ ] services/supabase/tests/app_api_environment_edges.sql 覆盖首次准备、撤销、重试、过期回调与部署变更。
- [ ] 新增 20261230110000_app_api_environment_edges.sql，显式环境的授权意图、审计、版本化回执及生命周期隔离。保留旧路径拦截，禁止直接发布。测试通过提交。
## Task 4 联合回归
- [ ] 核对 B1 和 A2 的锁序、迁移顺序、存量兼容与实际新旧接口连接，补充必要的集成测试。
- [ ] 在独立数据库运行 services/supabase/tests/run.sh，FC 运行 pnpm typecheck 和 pnpm test。记录跳过项与验证限制。独立复审并保留本地提交。
