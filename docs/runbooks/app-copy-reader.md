# App Copy Reader 授权与回退

## 开关与边界

单独配置 `GITEA_APP_COPY_READ_TOKEN` 保持原有 Copy 行为，不新增授权。启用身份绑定后，读源和新增授权都用该 token 调用 `GET /api/v1/user`。必须是平台独占、非管理员账号，具备 `read:user` 和 `read:repository`，不得复用业务账号、QA 账号或管理 token。先确认 token 的签发记录、作用域及账号归属，再按环境配置。不要把凭据、响应正文或完整私仓清单提交到 Git。

| 配置 | 作用 |
| --- | --- |
| `GITEA_APP_COPY_READ_LOGIN` 和 `GITEA_APP_COPY_READ_ID` | 固定账号登录名和数字 ID。只填一项、身份不匹配或 /user 不可用时拒绝读取和授权 |
| `GITEA_APP_COPY_READ_SINCE` | 新应用自动授权起点，按 apps.created_at 判断，使用 UTC 时间如 YYYY-MM-DDTHH:mm:ssZ。留空关闭时间范围授权。未经批准不要回填过去的时间 |
| `GITEA_APP_COPY_READ_REPOS` | 经审批的逐仓清单，格式为 `owner/tc-app-<uuid>#<repo-id>`，逗号分隔，整个值加引号。留空不额外授权 |

两种授权范围取并集。先保持时间起点为空，仅在明确批准后按单仓、单 Owner、单环境逐步配置清单。启用新仓自动授权需单独确定起点。未纳入范围的存量仓库不会获得新增绑定，移除配置也不会自动撤销已授予的权限。

## 逐仓核对

1. 用只读快照固定环境、App ID、创建时间、状态、Owner、仓库数字 ID、全名、SSH URL 和原有团队、成员、仓库绑定。排除 QA 临时资源。要求 apps 为 ready，无 delete 操作，app_forge_repos 为 gitea_deploy_key，Owner 对应 org_id 或 GITEA_OWNER。管理侧回读必须为相同的私有、非空、未归档仓库。
2. 记录 Reader 在变更前对 `GET /api/v1/repos/{owner}/{repo}` 的结果。若已可读，核实权限并从补齐清单剔除。更换账号后必须重新盘点。403、身份未确认、记录漂移均暂停该批次。
3. 每个 Owner 复用唯一的 `app-copy-managed-source-reader` 或旧名 `app-copy-source-reader`。只允许唯一已核实的 Reader，units_map 仅含 repo.code 的 read，禁止全仓、建仓。检查团队仓库清单无额外资源。发生冲突时停止并调查，不改写业务团队。
4. 新建和重试在 ready 后同步，Copy 在发布后同步。现有心跳每十分钟触发修复，每次至多 100 条，进程内游标重启后重置。检查 `gitea.copyReader.failed`、`[copy-reader]` 日志及下一轮读回。scanned 包含跳过项，不能作为授权成功数。
5. 每次变更后记录实际团队 ID、成员、仓库绑定差集和时间。管理侧查询 `GET /api/v1/teams/{teamId}/repos/{owner}/{repo}`，再由 Reader token 查询仓库，核实相同数字 ID、全名及 pull=true、push=false、admin=false。协作者的 permission 字段不能替代此检查。确认业务用户及其他仓库权限未变，再处理下一批。

## 回退与故障

1. 暂停对应授权范围并等待旧实例及进行中的同步结束。保持身份校验。对比审批前快照和执行记录，遇到 ID、成员或其他绑定漂移先停止。
2. 只对本批次新增的绑定执行 `DELETE /api/v1/teams/{teamId}/repos/{owner}/{repo}`。不移除原有团队或其他成员。仅当本次新建团队 ID 一致、仓库为空且无额外成员时，才可按批准范围删除该团队。
3. 管理侧确认原仓库仍为同一 ID，团队绑定已消失。Reader 应恢复变更前的 404。若仍可读，排查其他团队、直接授权及继承权限，禁止扩大撤销范围。
4. 删除应用时先解除访问再归档。若出现 `verify revocation manually`，核对原名和 `deleted-tc-app-<uuid>` 的实际仓库 ID、团队绑定与 Reader 访问。已删除的数据库行不会再被心跳扫描。跨实例同步没有分布式锁，失败回滚可能与成功写入重叠，必须以最终回读为准。
