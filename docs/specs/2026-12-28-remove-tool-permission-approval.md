# 移除工具权限审批

状态：行为已移除，兼容窗口内的残留见下。

## 当前实现

- daemon 和 pi 扩展不再询问工具权限，残留的 `confirm` 直接放行。模式相关的内部代码暂时保留，但不再拦截工具。
- 桌面端的审批界面、提醒、本地模式存储和批准发送已删除，只留下面这一处兼容。
- iOS、Expo 隐藏审批界面，删掉模式选择和模式发送，不做兼容。
- 协议字段暂时保留。

### 桌面端唯一的兼容点

`packages/app/src/lib/teamclu/legacy-permission-compat.ts`：桌面端只要收到旧 daemon 的审批请求，就用 `SessionPermissionMode`（`full_access`，`remember = true`）告诉那个 agent 这个会话不用再问。旧 daemon 会放行正在等待的请求，并记住这个选择。

请求来自两处：实时 `permission_request`（会话没打开也处理），以及在线快照里的 `pending_permissions`（覆盖桌面端关闭期间产生的请求）。同一会话同一 agent 同时只发一次；失败只记日志，不重试。

决定：不再有「询问 / 完全访问」。pi 要跑的工具直接跑。人不在工具执行前做批准。

没有数据库列要删。模式存在各端本地和每台 daemon 的 `runtimes.toml`，审批请求只活在内存和实时事件里。

## 删除之后

- pi 扩展不再拦截工具调用，也不再弹确认框。
- 桌面、iOS、Expo 不再有权限下拉框、审批卡片、「始终允许」、自动批准。
- 定时任务不再带 `permissionMode`。
- daemon 不再记会话模式，不再发 `permission_request`。

工具仍然受这些限制，它们不是审批模块：

| 留下 | 原因 |
| --- | --- |
| 知识库闸门 `knowledge-gate` | 会话关闭知识库时，禁止检索和读取 |
| 团队资料库工具限制 `teamLibraryToolBlock` | 产品规则，不是人点的批准 |
| agent 的 `question` 工具 | 向人提问，桌面是 `QuestionCard`，协议是 `answer_question` / `pending_questions` |
| 谁能使用这个 agent | `agent_member_access`，等级是 view / prompt / admin |
| 启动、停止 agent 的角色检查 | `PermissionManager::check_command_permission`，只看 owner |
| 技能审批 `skill_approval` | 另一条业务消息，不是工具批准 |
| 团队角色、应用访问、知识库 ACL | 与工具执行无关 |
| iOS `PushPermissionManager`、Expo `PermissionPrimerSheet` | 系统通知权限 |
| `docs/specs/2026-12-24-skill-approval-phase1-design.md` 等业务审批文档 | 业务动作审批，不是这套工具闸门 |

`vendor/` 里的 `permission` 是第三方库，不碰。

## 必须先拆开的共用代码

这三处把「工具批准」和「agent 提问」放在同一个类型里。直接删文件会拆掉提问。

| 文件 | 批准 | 提问 | 做法 |
| --- | --- | --- | --- |
| `apps/daemon/src/collab/permissions.rs` | pending、30 分钟超时 | questions、2 小时超时 | 提问和 `check_command_permission` 挪走，再删批准 |
| `apps/daemon/src/channels/approvals.rs` | 聊天 `/allow` `/always` `/deny` | `/answer`，`/deny` 表示跳过 | 只留提问 |
| `apps/daemon/src/daemon/server/permission_sweep.rs` | 批准超时 | 提问超时 | 只留提问超时 |
| `apps/daemon/src/runtime/pi_rpc/events.rs` | `confirm` 对话框 | `select` 且标题带提问标记 | 删 `confirm`；`select` 留下 |

`pi_rpc/events.rs` 里 `input` / `editor` 会直接拒绝，与批准无关，留下。

## 整文件删除

### daemon

- `apps/daemon/assets/pi-extension/readonly-allow.mjs`
- `apps/daemon/assets/pi-extension/readonly-allow.test.mjs`
- `apps/daemon/src/runtime/permission_policy.rs`
- `apps/daemon/src/runtime/manager/permission.rs`
- `apps/daemon/src/runtime/manager/permission_apply.rs`

`teamclu.ts` 不整文件删。它同时是 MCP 桥、提问工具、知识库闸门、shell 会话和 token 脱敏。只删其中的规则读取和 `tool_call` 确认框（约 628–689、2402–2458 行那一段）。后面那个改写 shell 命令的 `tool_call` 留下。

### 桌面

- `packages/app/src/components/chat/PermissionApprovalModeSelect.tsx`
- `packages/app/src/components/chat/PermissionApprovalPanel.tsx`
- `packages/app/src/components/chat/PermissionCard.tsx`
- `packages/app/src/components/chat/PermissionWaitingBanner.tsx`
- `packages/app/src/components/chat/permission-presentation.ts`
- `packages/app/src/components/chat/permission-queue.ts`
- `packages/app/src/components/chat/use-pending-permissions-queue.ts`
- `packages/app/src/lib/actor/permission-actor.ts`
- `packages/app/src/lib/session/session-permission-mode.ts`
- `packages/app/src/lib/session/session-permission-mode-wire.ts`
- `packages/app/src/lib/teamclu/sync-session-permission-mode.ts`
- `packages/app/src/lib/teamclu/acp-permission-entries.ts`
- `packages/app/src/lib/teamclu/acp-permission-option.ts`
- `packages/app/src/lib/teamclu/handle-acp-permission-request.ts`
- `packages/app/src/lib/teamclu/handle-session-event-permission-resolved.ts`
- `packages/app/src/lib/teamclu/permission-attention.ts`
- `packages/app/src/lib/teamclu/reply-acp-permission.ts`
- `packages/app/src/lib/teamclu/restore-pending-permissions.ts`
- 以上文件对应的 `__tests__` / `*.test.ts(x)`

`QuestionCard`、`pendingQuestions` 留下。

### iOS

- `apps/ios/Packages/AMUXCore/Sources/AMUXCore/Models/PendingPermissionRecord.swift`
- `apps/ios/Packages/AMUXCore/Sources/AMUXCore/Models/SessionPermissionMode.swift`
- `apps/ios/Packages/AMUXCore/Sources/AMUXCore/Timeline/PermissionOptionItem.swift`
- `apps/ios/Packages/AMUXSharedUI/Sources/AMUXSharedUI/PermissionBanner.swift`
- `PendingPermissionRecordTests.swift`
- `RestorePendingPermissionsTests.swift`
- `SessionDetailPermissionTests.swift`
- `SessionPermissionModeTests.swift`

### Expo

- `apps/expo/src/features/sessions/permission-options.ts`
- `apps/expo/src/features/sessions/restored-permissions.ts`
- `apps/expo/src/features/sessions/components/PermissionBanner.tsx`
- `apps/expo/src/test/permission-options.test.ts`
- `apps/expo/src/test/restored-permissions.test.ts`

## 要改、不能整文件删

### 协议

`proto/amux.proto`

- `AcpEvent.permission_request = 6`
- `AcpPermissionOption`、`AcpPermissionRequest`
- `AcpCommand.grant_permission = 3`、`deny_permission = 4`
- `AcpGrantPermission`、`AcpDenyPermission`
- `SessionEvent.permission_resolved = 3`
- `PermissionResolved`
- `LiveSession.pending_permissions = 11`

`proto/teamclu.proto`

- `RpcRequest.session_permission_mode = 50` 及对应 result
- `RuntimeStartRequest.permission_mode = 10`、`remember_permission = 11`、`default_permission_mode = 12`
- `SessionPermissionModeRequest`、`SessionPermissionModeResult`

字段号删掉后必须 `reserved`，不能给新字段复用。生成代码重新生成，不手改：

- `packages/app/src/lib/proto/amux_pb.ts`
- `packages/app/src/lib/proto/teamclu_pb.ts`
- `apps/ios/Packages/AMUXCore/Sources/AMUXCore/Proto/amux.pb.swift`
- `apps/ios/Packages/AMUXCore/Sources/AMUXCore/Proto/teamclu.pb.swift`

### daemon 里的调用点

| 位置 | 删什么 |
| --- | --- |
| `config/session_store.rs` | `permission_modes`、`default_permission_mode`。旧文件里有这些键，反序列化时丢掉 |
| `daemon/server/runtime_lifecycle.rs` | `permission_for_session_start`、设备默认、`handle_session_permission_mode` |
| `daemon/server/messaging.rs` | `adopt_message_permission`，以及消息 metadata 里的 `permission_mode` |
| `daemon/collab_runtime_ensure.rs` | 恢复会话时按渠道 / 主会话决定模式 |
| `daemon/server/rpc.rs` | `GrantPermission`、`DenyPermission`、`SessionPermissionMode` 分支 |
| `daemon/server/channels.rs` | `settle_chat_decision` 里的批准分支，`/allow` `/always` |
| `daemon/server/cron.rs`、`cron/types.rs`、`cron/scheduler.rs` | 任务 payload 的 `permission_mode` |
| `runtime/pi_rpc/process.rs` | `TEAMCLU_PI_PERMISSIONS_FILE`、`permissions/<worktree hash>.json` |
| `runtime/pi_rpc/mod.rs` | `resolve_permission`、`clear_pending_permissions_for_session`、`apply_session_permission_policy` |
| `runtime/pi_rpc/translate.rs` | `permission_options`、`permission_request_event`、always-pattern |
| `runtime/manager.rs`、`runtime/backend.rs` | `permission` 字段、`SetSessionPermission`、`GrantPermission` / `DenyPermission` |
| `http/routes.rs`、`http/sessions.rs`、`http/runtime_adapter.rs` | `POST /v1/sessions/:id/permissions/:request_id`。调用方只有 `http/ui/chat.html` |
| `runtime/turn_trace.rs` | 轨迹里的 `permission_request` 行。旧轨迹文件要还能读 |

### 桌面调用点

| 位置 | 删什么 |
| --- | --- |
| `ChatInputArea.tsx` | 权限下拉框。药丸不动 |
| `ComposerStack.tsx` | `PermissionApprovalPanel`、`PermissionWaitingBanner`。提问区留下 |
| `ChatPanel.tsx`、`SessionChatColumn.tsx` | `pendingPermissions`、审批队列 |
| `GeneralSection.tsx` | 设备默认「完全访问」 |
| `settings/cron/CronJobDialog.tsx`、`lib/cron/cron-utils.ts`、`stores/cron.ts` | 任务的权限选项 |
| `MqttLiveWiring.tsx`、`mqtt-live-wiring/handle-acp-event.ts` | `permission_request`、`permission_resolved` |
| `lib/daemon/teamclu-rpc.ts` | 启动请求里的模式参数。`sessionPermissionMode` 只给兼容点用，窗口结束后再删 |
| `lib/teamclu/runtime-command.ts` | grant / deny |
| `stores/v2-streaming-store.ts` | `pendingPermissionsByRequestId` |
| `stores/session-store.ts`、`stores/session-types.ts` | `pendingPermissions`、`ToolCallPermission` |
| `stores/runtime-state-store.ts` | 在线快照里的审批交给兼容点，不再恢复成卡片 |
| `hooks/use-session-list-activity-map.ts`、`lib/session/session-list-activity.ts` | 侧栏「等待批准」 |
| `locales/zh-CN.json`、`locales/en.json` | `permissionCard`、`permissionNotify`、`permissionMode`、设置和定时任务里的完全访问文案 |
| 会话创建、发消息 | `metadata.permission_mode`。旧消息里的字段忽略 |

### iOS 调用点

`Session.swift` 的 `permissionMode`、`autoApprovePermissions`；`SessionDetailViewModel.swift` 里收到请求就自动批准的那段；`AddAgentSheet.swift`、`AgentsSheet.swift`、`SessionDetailView.swift`、`SessionComposer.swift`、`EventFeedView.swift`、`StreamingDetailView.swift` 上的模式和横幅；`TeamcluService.swift` 的模式 RPC 和 grant；`ChatTimelineReducer.swift`、`TimelineInput.swift`、`FeedItem.swift`、`AgentAttachment.swift` 里的 permission 分支。提问路径先确认没有共用这些类型，再删。

### Expo 调用点

`AgentConfigSheet.tsx`、`agent-config-helpers.ts`、`session-members.tsx` 的模式选择；`SessionDetailScreen.tsx`、`(tabs)/sessions/[sessionId].tsx`、`TurnDetailScreen.tsx`、`SessionMessageRow.tsx` 的横幅和自动批准；`runtime-rpc.ts`、`runtime-command.ts` 的模式字段和 grant；`actor-presence.ts`、`live-activity.ts` 里为了恢复审批带上的字段。

## 落在磁盘和云端的旧数据

| 数据 | 处理 |
| --- | --- |
| `runtimes.toml` 的 `permission_modes`、`default_permission_mode` | 读的时候忽略，不写迁移 |
| `~/.amuxd/pi/permissions/*.json` | 不再读。文件可以留着 |
| 桌面 localStorage：会话模式、设备默认 | 不再读。键带应用前缀 |
| iOS `Session.permissionMode` / `autoApprovePermissions`，Expo `teamclu.autoApprovePermissions.<sessionId>` | 不再读 |
| 消息 `metadata.permission_mode` | 没有独立列，旧消息保留，客户端不再写、不再解释 |
| 定时任务 JSON 里的 `permissionMode` | 反序列化忽略 |
| 轨迹里的 `permission_request` | 旧文件要还能打开，只是不再产生新行 |
| 云端 `sessions` | 从未有过这个列，不用迁移 |

OpenAPI 只改说明：`docs/openapi/teamclu-api.v1.yaml` 里 `InsertMessageRequest.metadata` 关于 `permission_mode` 的那段。

文档里要改的描述：`docs/architecture/pi-agent-backend.md`、`docs/features/02-local-agent-runtime.md`、`docs/features/03-session-collaboration-realtime.md`、`docs/features/08-automation-cron.md`、`docs/specs/2026-11-13-cron-to-amuxd-design.md`。

## 评估

可以删干净。范围大，是因为同一件事在 daemon、桌面、iOS、Expo 各做了一份，不是因为有云端表。

主要风险是版本错开，不是数据迁移：

1. **新客户端配旧 daemon。** 不留审批界面。移动端（iOS、Expo）不做兼容。桌面端只在收到审批请求时，把该 agent 的这个会话设成 `full_access`。打开会话、启动 agent、发消息都不再带模式。不自动点「允许」，不发「始终允许」。桌面端关着时，旧 daemon 上等待的 agent 要等桌面端打开后才放行。窗口结束后删掉这处兼容。
2. **旧客户端配新 daemon。** 旧客户端还会发模式 RPC、还会在消息上带 `permission_mode`。新 daemon 要忽略这些字段，不能把启动或发消息判失败。协议字段先停止使用，过一个版本再 `reserved` 删掉。
3. **提问被误删。** 批准和提问共用 manager、聊天审批台、超时扫描和 pi 的 UI 回调。先挪再删。
4. **进行中的批准。** 升级时若正好有一张未批准的请求，新 daemon 不再认识它。pi 侧确认框会一直等到进程重开。升级窗口可以接受；不需要把这些请求写进数据库再迁移。

建议按这个顺序拆 PR，每步都能单独回退：

1. daemon 和 pi 扩展停止询问，并忽略客户端仍送来的模式。提问、知识库闸门保持原样。
2. 三个客户端去掉入口、卡片和本地存储。桌面端收到审批请求时把旧 daemon 上的该会话设成 `full_access`。批准 RPC 和卡片删除。
3. 确认在用的 daemon 都已更新后，删掉这次 `full_access` 发送。协议字段 `reserved` 并重新生成。删掉只为批准存在的文件。
4. 改文档和文案。

第 1 步之后，产品行为就已经是「完全交给 agent」。后面三步是把死代码和旧客户端兼容收掉。
