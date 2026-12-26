# 杭州 dev 内网 Kong 直管验收记录

[实施计划](../superpowers/plans/2026-12-26-hangzhou-dev-direct-kong.md) · [Cloud API PR](https://github.com/different-ai-studio/teamclu/pull/2716) · [GitOps PR](https://github.com/different-ai-studio/teamclu-k8s/pull/592)

## 本地验证

| 检查 | 结果 |
| --- | --- |
| Cloud API | 在 services/fc 运行 npm run build、npm run typecheck 均通过。node --import tsx --test test/app-api/*.test.ts test/app-api-stage-one*.test.ts test/deploy-env-parity.test.ts 通过 253 项，跳过 5 项需显式配置的旧 PostgreSQL 和 Kong 集成用例 |
| 共享契约 | services/app-api-runtime 的 npm test 通过 34 项。仅验证旧适配器兼容性 |
| PostgreSQL 17.6 | 空库应用 255 条平台迁移。首轮 CI 发现旧权限测试写死 RPC 数量，改为核对精确白名单和所有函数的安全属性。完整 pgTAP 135 组通过，0 失败，0 隔离 |
| 并发与撤权 | 租约到期不能覆盖未决写入。新副本不重放已确认代。部分撤权未确认时停发源站令牌，已发令牌最长仍有效 60 秒。B 预检不替换生效回执，真实部署失效时清空绑定 |
| Kong 3.9.4 | 固定镜像在隔离环境通过客户端证书、签名挑战、原生令牌覆盖及过期拒绝。真实 Admin 对空路由和签名证明返回 200。上游为模拟服务 |
| 数据隔离 | 空库和含 255 条迁移的合成业务库分别在独立 schema 中完成 Kong bootstrap（30 条迁移）、写入及重启读回。迁移与运行身份分开，业务哨兵不变 |

## 杭州 dev 尚待实测

内网 ALB 的官方域名已在 dev Cloud API Pod 内解析到两个私网地址。QA A 将通过该域名访问 HTTP 18080，显式设置 Host 为 `qa-app-api.dev.teamclu.cn`，禁用重定向。该 Host 没有独立 DNS 记录，仍须验证 FC 到 ALB 的请求与 Host 透传。

DMS 只读检查确认 Platform DB 和专用 schema 的创建权限。常规迁移账号不能负责首次建 schema。
先由 DBA 执行 dev 专用脚本并核对角色、默认权限与 PostgREST 暴露范围。再执行 Kong 初始化，部署单副本网关，核对私网域名和监听来源。源站令牌仅存在网关实例内存，扩容前须解决逐实例刷新问题。

使用全新环境登记原 QA A 的持久调用凭据和 B 的公钥。按正常部署路径分别验证可信回执。单独验证 B 的受保护入口，再确认签名就绪。禁止单凭环境变量或空快照 ACK 推断授权成功。

记录迁移账本、服务镜像、Argo 状态、实际请求与授权版本。管理员启用前为 404，普通成员修改为 403，通过后为 200。错误凭据为 401，错误方法或路径为 404。撤权后应有更高版本和独立回执，同一路径连续三次 404 且未到 B。重启后再次检查。最后恢复样例和临时会话。

此前一次性验收不计入本记录。未启用独立 Publisher，未操作香蕉或生产。
