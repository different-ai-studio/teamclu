# Stage 4B.2 杭州 dev 发布回执

**Stage 4B.2 已正式结项。** 本次验收覆盖杭州 dev 自动发布、迁移和服务健康检查。

[PR #2770](https://github.com/different-ai-studio/teamclu/pull/2770) 的 `cdc77d4cc` 已 squash 到 dev `6b0efa4091be4d03ac4a622630182a23d448a0f2`。父提交为 `dbe3d8911`。合并后的 20 个变更文件与已验证的 PR 内容相同。仅部署环境级授权与凭据生命周期的服务端基础能力。平台 invoke 保持关闭，保留 B1 网关依赖拦截，未切换真实授权流量。

## 回归

- [合并后 CI](https://github.com/different-ai-studio/teamclu/actions/runs/52326314670) 通过。pgTAP 181 个文件零失败、零隔离。Cloud API 3,697 通过、57 跳过、零失败。
- 本地 PG 17.6 以旧 owner 和新 NOLOGIN、NOBYPASSRLS owner 分离的方式重放。旧 owner 使用本地 supabase_admin 模拟。补齐两项快照 EXECUTE 和一项依赖视图 SELECT 后，五条迁移分别提交，pgTAP 181/181，Cloud API 专项 19/19。独立库分别通过授权与撤权、凭据退役、撤出并发测试。复制并发夹具时排除与本次路径无关且目标函数缺失的 graphql_public.graphql ACL 还原项。临时容器及测试卷已清理。

## 数据库

[杭州 dev 发布](https://github.com/different-ai-studio/teamclu/actions/runs/52326314608) 使用 [预检 #702](https://github.com/different-ai-studio/teamclu-k8s/pull/702)（`dea761884e02028e135a24805b2403319642b814`）和 [执行 #703](https://github.com/different-ai-studio/teamclu-k8s/pull/703)（`f7c336d35f7c869fa4e953bfd15296cb473dc23d`）。预检清单的五项 SHA-256 均与 PR 相符。

应用 Job 为 `db-migrate-ff493f8aa7fd51b0-apply-5232631460801`。镜像摘要为 `sha256:58951fe59c36850e4aaa622d271ba312aff7567c47f6c9c1f2a7e06b248dfa82`。执行身份为 `teamclu_migration_owner`，账本登记恢复平台管理员登录身份。

1. `20261230090000_app_api_environment_scope.sql`
2. `20261230093000_app_api_environment_bootstrap.sql`
3. `20261230100000_app_api_environment_identity.sql`
4. `20261230110000_app_api_environment_edges.sql`
5. `20261230120000_app_api_environment_retirement.sql`

DBA 在北京时间 2026-12-28 23:41:01 通过杭州 dev DMS 独立回读元数据。账本由 306 增至 311，上述五项各登记一次。预期文件名集合 MD5 为 `18f979509f39033bec6d116c6b7f18ff`。8 张表和 27 个函数均归新 owner，8 张表均开启 RLS。anon 与 authenticated 均无这些表的读写、REFERENCES、TRUNCATE、TRIGGER 权限，均无这批函数的 EXECUTE 权限。

原 owner 仍持有两项快照函数和依赖视图。新 owner 对 `amux.lock_environment_snapshots(uuid[],uuid[])` 和 `amux.read_environment_snapshot(uuid,uuid,uuid)` 的 EXECUTE，以及对 `amux.environment_gateway_dependencies` 的 SELECT 均已独立复核。未修改其对象归属。

## 工作负载

[GitOps #704](https://github.com/different-ai-studio/teamclu-k8s/pull/704) 合并为 `836cfab572da315f193729888de07a8e53c68552`，Cloud API 与 heartbeat 的目标镜像摘要为 `sha256:c27c25ca2497bf3bd19cc9ccf9db3af7beec067212845cb7b0f6581e2eee592c`。

[发布观察器](https://github.com/different-ai-studio/teamclu/actions/runs/52326314608/job/161835142133) 于北京时间 23:45:07 完成验证。Argo CD 已同步且健康，Cloud API 1/1 Ready，heartbeat Job `cloud-api-app-heartbeat-29974545` 成功。两者实际镜像均与上述摘要相符。公网健康检查返回 200，匿名访问 `/v1/teams?limit=1` 返回 401。另行复查 `/healthz` 返回 HTTP 200 和 `{"ok":true}`。

## API3 依赖（发布时状态）

多环境任务已通过 D1、D2 Cron 和 D3 Copy。Test 函数实际删除后，资源组权限下的 GetFunction 返回 403，下线操作仍持锁。精确查询修复已通过本地回归，待 dev 复验与受控恢复。回收、恢复和 C1.2 实际切换回滚尚无完整通过证据。此回执仅覆盖 4B.2 发布和迁移，不包含真实双环境授权、撤权或网关撤出。后续联合验收沿用 [4B.2 的上线前验证范围](app-api-stage-4b2.md#上线前的联合验证)。
