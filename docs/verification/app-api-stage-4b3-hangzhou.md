# Stage 4B.3 杭州 dev 兼容发布回执

[PR #2783](https://github.com/different-ai-studio/teamclu/pull/2783) 的 `28bd8ad3d` 经 CI 后 squash 到 dev `dccdcebae9684d35d2a766daa3903b8f7860bfa4`。合入 dev 基线后本地 Cloud API 类型检查通过，3,795 项通过、58 项跳过。此前的隔离验证及 A2 对照差异见[运行时记录](app-api-stage-4b3-runtime.md)。

## 迁移与关窗

[自动发布](https://github.com/different-ai-studio/teamclu/actions/runs/52431045939) 依次执行 [预检 #707](https://github.com/different-ai-studio/teamclu-k8s/pull/707)、[迁移 #708](https://github.com/different-ai-studio/teamclu-k8s/pull/708) 与 [Cloud API #709](https://github.com/different-ai-studio/teamclu-k8s/pull/709)。迁移制品的 migrations.sha256 与本地以下五份 SQL 逐文件一致。

- `20261230130000_app_api_scoped_bindings.sql`
- `20261230140000_app_api_scoped_key_jobs.sql`
- `20261230150000_app_api_scoped_projection.sql`
- `20261230160000_app_api_scoped_withdrawal.sql`
- `20261230161000_app_api_scoped_key_withdrawal.sql`

teamclu-db 在杭州 dev 的 DMS 独立复核。北京时间 2026-12-29 10:10:31 确认开窗，基线 311 / `18f979509f39033bec6d116c6b7f18ff`。10:18:30 确认五条入账，10:18:57 独立连接再次确认 316 / `5bbad67aa7c5ed46cf43b4202736db04`。teamclu_migration_owner 对 app_api_writer 有 USAGE，CREATE 与其转授权均为 false，直接 CREATE 授权数为 0。7 个 scoped 写入器函数均归迁移角色并使用 SECURITY DEFINER，anon 和 authenticated 无 EXECUTE。

## 制品

以下三份 image.json 均指向上述 dev 合并提交。

| 镜像 | 摘要 |
| --- | --- |
| teamclu-prod-app-api-key-writer | `sha256:57eec2d05b32bd452ad7eadb570ab7a5d7e2827a6d530e7febe30db96bb0ac2f` |
| teamclu-prod-cloud-api | `sha256:77746653af2f8744083dc37b7841faffb1444620b23d38d0a6a1de983fa975be` |
| teamclu-prod-db-migrate | `sha256:33c2a616b1c44737e16423a2a44a05b45ff92cfb9ff99cf6f75f18dab1f10206` |

## 关窗后验收

[发布观察器](https://github.com/different-ai-studio/teamclu/actions/runs/52431045939/job/162191107455) 已确认 GitOps `ec859d61c8da9c9e2f3e388a9a6a7c5278f5d0dc` 为 Succeeded / Synced / Healthy，Cloud API 1/1 Ready，heartbeat Job `cloud-api-app-heartbeat-29975182` 成功。两个实际 imageID 均与 Cloud API 摘要一致。10:22:09 公网冒烟通过。独立请求 dev 的 /healthz 返回 200 和 `{"ok":true}`，匿名 /v1/teams?limit=1 返回 401。

写入器仅构建镜像，未切换。GitOps 清单未启用 scoped 或提供证据令牌，未独立读 Pod 环境。未启用平台 invoke，未改香蕉或 Prod。未执行新 RPC 的线上业务调用、真实双环境授权及撤权或 C1.2 切流回滚。API3 仍待联合验收。
