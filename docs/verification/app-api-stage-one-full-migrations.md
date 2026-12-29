# Stage 1 完整迁移链本地验收

验证源提交为 `69108367a`。两条路径分别使用独立的本地容器，运行仓库 CI 固定的 Supabase Postgres 镜像 `ghcr.io/supabase/postgres@sha256:21ab971149317ea9cd12a8126fe4ebb34def08c8972956b0958cba0924409dab`，实际版本为 PostgreSQL 17.6（Linux ARM64）。

迁移入口为 `services/supabase/tests/ci-bootstrap.sql` 和 `deploy/self-host/init/apply-migrations.sh`，连接角色为 `supabase_admin`。历史链按仓库约定从 `20260601000000_baseline.sql` 开始，覆盖全部 239 个顶层 SQL 文件。归档目录记录压缩基线之前的历史，迁移脚本会跳过该目录。

| 本地路径 | 迁移结果 | pgTAP runner |
| --- | --- | --- |
| 空库初始化 | 按顺序应用 239 个文件 | 125 个文件通过，0 失败，0 隔离 |
| 已有库，升级前 | 用分支基线 `f9f64ced869c752305ad792bf1aa33166faf5b4f` 应用 236 个文件，再写入合成的已有数据 | 122 个文件通过，0 失败，0 隔离 |
| 已有库，升级后 | 跳过 236 个已登记文件，仅应用 3 个 Stage 1 文件 | 125 个文件通过，0 失败，0 隔离 |

两个库再次运行迁移时均跳过全部 239 个文件，迁移账本的文件名和登记时间保持一致。已有库升级前、升级后和重跑后的 17 张表共 29 条合成记录，行数与整行签名一致。权限探针以 `authenticated` 角色和模拟 JWT 声明运行。App 创建者返回 `admin`，获直接只读授权者返回 `read`，无匹配身份的请求查不到记录。三个时点的结果一致。

两条路径均通过三个 Stage 1 pgTAP 文件，分别覆盖基础表和 RPC、直接授权、发布租约与回执。每个数据库在验收及重跑后均无持久化的 Stage 1 环境、任务、路由、发布回执或调用凭据。数据库中的发布器管理标志默认值为 `false`。另运行 runtime 默认关闭测试 1/1 和 Cloud API 发布器测试 6/6。runtime 构建及生成契约校验通过。

本地 CI bootstrap 提供 GoTrue 与 Storage 的最小数据库对象。已有库使用从 Git 基线重建的合成数据。真实 FC、PostgREST、生产迁移角色和 RDS 账本属于现场验证范围。本次容器无网络和主机端口映射，验收后已停止容器和临时虚拟机。香蕉未部署。

独立复核对照了 Git 源文件、OCI 摘要、测试退出码和数据库记录，未发现阻断问题。复跑材料保存在工作区本地的 `.superpowers/sdd/2026-12-05-app-api-stage-one/local-full-chain-evidence/`，包含执行脚本、合成数据、镜像原始清单、迁移日志、账本比对和 pgTAP 结果。
