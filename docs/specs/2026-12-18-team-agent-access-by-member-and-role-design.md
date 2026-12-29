# 团队 Agent 按成员、按角色授权

- **Date**: 2026-12-18
- **Status**: IMPLEMENTED — 2026-12-20（实现与本稿的出入见 §12）
- **Issue**: [#2583 团队 Agent 权限支持细化到特定成员或角色](https://github.com/different-ai-studio/teamclu/issues/2583)
- **Scope**: 团队 Agent（`agents.visibility = 'team'`）"谁可以使用、谁可以管理"的规则；统一权限判据；daemon、Cloud API 的拦截点；桌面端「谁可以使用」面板；选 Agent 处的过滤。
- **Non-scope**: 个人 Agent（`visibility = 'personal'`）的语义；渠道（企业微信等）进来的外部用户；定时任务；Agent 之间的工具级权限；按工作区或按技能细分的权限；审计报表。
- **Related**: `docs/specs/2026-10-14-document-library-role-access-design.md`（按角色授权的先例）、`docs/specs/2026-09-15-org-roles-permissions-design.md`（组织角色）、`docs/architecture/v2.md` §4.4（三层校验）

---

## 0. 一句话

团队 Agent 可以从「全团队可用」改成「指定成员和角色可用」。没被授权的人在选 Agent 的地方看不到它，@ 它时发送直接被拒绝。团队拥有者始终能用；团队管理员能改规则，但不因为是管理员就能用。

---

## 1. 目标

| # | 要求 | 落点 |
|---|------|------|
| 1 | 一个团队 Agent 只给财务角色和几个指定的人用 | `use_policy = restricted` + 按角色、按成员授权（§3 D1–D3） |
| 2 | 人换岗后权限跟着角色走，不用逐个勾人 | 判据时读 `org_roles_users`，不展开成成员快照（§3 D3） |
| 3 | 管理员能查看、调整谁能用、谁能管 | access-policy API + 桌面端面板（§6、§7） |
| 4 | 未授权的人不能调用 | Cloud API 发送和拉人入会时 403；daemon 兜底不起回合（§5） |
| 5 | 上线后已有 Agent 行为不变 | `use_policy` 默认 `everyone`（§8） |

---

## 2. 今天长什么样

| 事实 | 证据 | 和本设计的关系 |
|------|------|----------------|
| `agents.visibility` 只有 `personal` / `team`，`team` 等于全团队可见可用 | baseline `agents_visibility_check`；`list_connected_agents` 给团队成员默认 `view` | 不改这一列，另加 `use_policy` |
| 按成员授权已存在：`agent_member_access(agent_id, member_id, permission_level ∈ view/prompt/admin)` | baseline；`GET/POST/DELETE /v1/agents/:id/access`（`services/fc/src/lib/routes/actors.ts`） | 继续用作按成员授权 |
| 这张表只在「管理」上生效：FC 的 `authorizeAgentManagement` / `callerSpeaksForAgent` 只认 `admin`；daemon 的 `resolve_role` 只在 start/stop 时查 | `services/fc/src/lib/supabase-repo.ts`、`apps/daemon/src/daemon/server/rpc.rs` `handle_agent_command` | `prompt` 一档今天没有任何地方检查 |
| daemon 被 @ 就起回合，不查发送者 | `apps/daemon/src/daemon/server/messaging.rs` `route_session_message_to_runtimes` | 新增兜底检查（§5.2） |
| `docs/architecture/v2.md` 写着 daemon 收到 `message.created` 必须调 `check_agent_permission`，代码没做 | v2.md §4.4 | 实现后文档与代码一致；同时改掉「team owner/admin 不自动拥有权限」那条 |
| `can_prompt_agent` 只被 pgTAP 调用 | `services/supabase/tests/002_rls.sql`、`009_agent_visibility.sql` | 改为走统一判据 |
| `createSession`、`POST /v1/sessions/:id/participants` 拉 Agent 入会只校验团队成员 | `supabase-repo.ts` `createSession` / `upsertSessionParticipant` | 新增检查（§5.1） |
| `agent_member_access` 的写入 RLS 只允许 Agent owner | `agent_member_access_manage_if_agent_owner` | 管理者范围扩大后，写入改走 SECURITY DEFINER RPC（§6） |
| 组织角色已存在：`public.roles` + `amux.org_roles_users`，系统角色 owner/admin/member/finance，可自建 | `20260915200000_org_roles.sql`、`20261116123000_isolate_collaboration_role_bindings.sql`；`GET /v1/teams/{teamId}/roles` | 直接引用，不另做「Agent 角色」 |
| daemon 已有「只有某人能起回合，其他人的消息作为静默上下文」的写法 | `messaging.rs` support mode（`support_mode_allows_prompt`） | 兜底检查照抄这个位置和语义 |

---

## 3. 决策

### D1 — 新增 `agents.use_policy`，不扩展 `visibility`

`use_policy ∈ ('everyone', 'restricted')`，默认 `everyone`。

- `visibility = 'team'` 在 `actor_directory`、系统提示词（`session_prompt.rs` 的 "team-shared AI assistant"）、技能安装校验等多处被读。加第三个值要改每一处，且容易漏。`use_policy` 只决定「能不能用」。
- `use_policy` 只对 `visibility = 'team'` 生效。个人 Agent 的语义不变：只有 owner 能用。把一个 `restricted` 的团队 Agent 改成个人时，授权行保留，`use_policy` 保留；再改回团队时规则原样恢复。

### D2 — 两档权限：可使用、可管理

| 档位 | 存储值 | 含义 |
|------|--------|------|
| 可使用 | `prompt` | 能把 Agent 拉进会话、@ 它起回合、在选 Agent 处看到它 |
| 可管理 | `admin` | 可使用 + 启停运行时 + 修改这个 Agent 的授权规则 + 现有 management-grants 能力 |

`view` 留在 CHECK 约束里不删（已有数据），但新接口不再写入，面板不再提供。判据里 `view` 视为「无使用权」。

### D3 — 授权对象：成员和组织角色并存，角色不展开

- 按成员：`agent_member_access`，一个 `(agent, member)` 一行。
- 按角色：新表 `agent_role_access`，一个 `(agent, role)` 一行。角色必须属于该 Agent 所在团队的组织（`teams.oid`），否则 400。
- 一个人的有效档位取所有来源的最高档：`admin` > `prompt` > 无。
- 角色有效：`org_roles_users.status = 'active'`、未过期（`expires_at is null or > now()`）、`store_id is null`、`roles.status = 'active'`、`roles.org_id = teams.oid`。
- 勾选「财务」写的是 `role_id`。之后被赋予财务的人立刻能用，被拿掉的人立刻不能用（受 §5.2 的 daemon 缓存影响，最长 60 秒）。

角色勾选列表里不出现 `member`：勾它等于全团队，应该直接选「全团队可用」。`owner` 也不出现，见 D4。

### D4 — 团队拥有者始终可使用；团队管理员能改规则，不因此可使用

- 调用者在该组织拥有有效 `owner` 角色 → 判据至少给 `prompt`，即使没有任何授权行。
- 调用者在该组织拥有有效 `admin` 角色 → 可以读取和修改规则（§6），但判据不因此放行。管理员要用，必须另外被授权。
- Agent owner（`agents.owner_member_id`）始终是 `admin`。

这与资料库按角色可见的 D3 一致。`docs/architecture/v2.md` 里「team owner/admin 不自动拥有 prompt/admin 权限」改为本条。

### D5 — 未授权的人看不到：只在选 Agent 处隐藏

- `list_connected_agents` 不返回调用者无使用权的 `restricted` Agent。@ 补全、新建会话选 Agent、快捷新会话都读它，所以都看不到。
- `actor_directory` 视图不改。已有会话里照常显示头像、名字和历史回复；会话成员列表照常显示。
- 读取规则（谁被授权）只对可管理者开放（§6）。普通成员不知道规则的存在，只知道自己能不能用。

### D6 — @ 无权 Agent 时发送直接被拒

Cloud API 在写入消息前检查 `metadata.mention_actor_ids`。其中任一 Agent 对发送者没有使用权 → 403，消息不写入：

```json
{ "code": "agent_not_permitted", "message": "...", "details": { "agentIds": ["<uuid>"], "agentNames": ["报价助手"] } }
```

客户端据此提示「你没有使用 报价助手 的权限」，并把草稿留在输入框。

daemon 这一层只兜底（老客户端、离线补发、绕过 FC 的路径）：把消息作为静默上下文，不起回合，不往会话里发提示消息。

### D7 — 发送者是 Agent 时，按它的 owner 判

Agent A 在会话里 @ Agent B（A 的回复或 `amuxd session send`）时，判据的调用者取 A 的 `owner_member_id`。这样一个人不能借自己的 Agent 绕开对 B 的限制。A 就是 B 本身时放行。

### D8 — 不在判据里的来源

| 来源 | 处理 |
|------|------|
| 渠道外部用户（`actor_type = 'external'`） | 不走本判据，由渠道配置决定。外部用户不是团队成员 |
| 定时任务 | 以 Agent 自身身份运行，不受影响 |
| App 动作（`kind = 'app_action'`） | 实现时确认发送者身份；若是成员 actor，按成员判；若是 App 身份，不受影响。见 §11 |
| 启停运行时 | 仍只认 `admin`，改为读统一判据 |

---

## 4. 数据

迁移落在 `services/supabase/migrations/`，按 Hangzhou Dev / Prod 发布流程执行。

### 4.1 列与表

```sql
alter table amux.agents
  add column use_policy text not null default 'everyone'
  constraint agents_use_policy_check check (use_policy in ('everyone', 'restricted'));

create table amux.agent_role_access (
  agent_id         uuid not null references amux.agents(id) on delete cascade,
  role_id          uuid not null references public.roles(id) on delete restrict,
  permission_level text not null check (permission_level in ('prompt', 'admin')),
  granted_by       uuid references amux.actors(id) on delete set null,
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now(),
  primary key (agent_id, role_id)
);
create index idx_agent_role_access_role on amux.agent_role_access (role_id);
```

- `agent_role_access` 开 RLS、`FORCE ROW LEVEL SECURITY`，不给 `authenticated` 任何策略和表权限，只给 `service_role`。读写一律经 §6 的 SECURITY DEFINER RPC。理由同资料库：规则本身可能敏感，且管理者判定跨了 Agent owner、Agent admin、团队 admin 三类，用 RLS 表达容易漏。
- 跨组织检查用触发器：`role_id` 所属 `roles.org_id` 必须等于 Agent 所在 `actors.team_id` 对应的 `teams.oid`。
- 删除仍被引用的自定义角色时，`ON DELETE RESTRICT` 让删除失败，`DELETE /v1/teams/{teamId}/roles/{roleId}` 返回 409。和资料库一致。
- `actor_directory` 不改，不暴露 `use_policy`。

### 4.2 统一判据函数

```sql
create function amux.effective_agent_permission(p_agent_id uuid, p_actor_id uuid)
returns text  -- 'admin' | 'prompt' | null
language sql stable security definer
set search_path to 'public', 'amux', 'auth';
```

计算顺序（取最高档）：

1. `p_actor_id = p_agent_id` → `admin`。
2. `p_actor_id` 是 Agent 的 `owner_member_id` → `admin`。
3. `p_actor_id` 是 Agent actor（D7）→ 以它的 `owner_member_id` 代入重算；没有 owner → null。
4. `p_actor_id` 不是该团队的成员 actor → null。
5. `visibility = 'personal'` → null（只有 owner，已在第 2 步处理）。
6. 下列各项取最高：
   - `agent_member_access` 中该成员的档位（`view` 视为 null）；
   - `agent_role_access` 中，该成员（经 `actors.user_id`）在本组织有效角色对应的档位；
   - 该成员在本组织有有效 `owner` 角色 → `prompt`；
   - `use_policy = 'everyone'` → `prompt`。

函数只查 `p_actor_id`，不读 `auth.uid()`，因此 daemon 用自己的 token 查发送者时结果与成员本人查询一致。

### 4.3 现有函数改为调用判据

| 函数 | 改动 |
|------|------|
| `check_agent_permission(agent, actor)` | 返回 `effective_agent_permission`。签名不变；daemon、`GET /v1/agents/:id/permission` 不用改调用方式 |
| `can_prompt_agent(agent)` | `effective_agent_permission(agent, current_actor_id_for_team(team)) in ('prompt','admin')` |
| `list_connected_agents(team)` | `permission_level` 取判据结果；`where` 改为：Agent owner，或判据非 null，或 `visibility = 'team' and use_policy = 'everyone'`（保持今天全员 `view` 的返回形状） |
| `list_agent_admin_member_actor_ids` | 增加角色来源的 `admin`（展开为当前持有该角色的成员）。只用于 gateway 把管理者放进会话，属于读取时展开，不落快照 |

`authorizeAgentManagement` 目前通过 `list_connected_agents` 找目标。团队管理员在 `restricted` 下可能不在结果里，所以规则管理接口不走它，改用 §6 的 `can_manage_agent_access`。

### 4.4 迁移的默认值

所有现存 Agent 得到 `use_policy = 'everyone'`。现存 `agent_member_access` 行不动。迁移后每个人对每个 Agent 的判据结果与今天的「可见即可用」一致，pgTAP 断言这一点（§9）。

---

## 5. 拦截点

### 5.1 Cloud API（主防线）

| 接口 | 检查 | 失败 |
|------|------|------|
| `POST /v1/sessions/:sessionId/messages` | 对 `metadata.mention_actor_ids` 中每个 `actor_type = 'agent'` 的 id 求判据，调用者是 `senderActorId`（D7 适用） | 403 `agent_not_permitted`（D6） |
| `POST /v1/sessions`（`createSession`）的 `additionalActorIds` / `participantActorIds` | 其中每个 Agent 对调用者求判据 | 403 `agent_not_permitted`，会话不创建 |
| `POST /v1/sessions/:sessionId/participants` | 新加入者是 Agent 时，对调用者求判据 | 403 `agent_not_permitted` |

- 一次请求里所有 Agent 用一个批量 RPC `amux.agents_not_permitted(p_actor_id uuid, p_agent_ids uuid[]) returns uuid[]` 判完，不逐个往返。
- 已经在会话里的 Agent 不被踢出。规则收紧后，无权成员在该会话里 @ 它会被 403；会话本身、历史消息照常可读。
- 离线发件箱补发时同样会遇到 403。客户端把该条标成发送失败并显示 §7.3 的提示，不重试。

### 5.2 daemon（兜底）

位置：`messaging.rs` `route_session_message_to_runtimes` 中 support mode 判断之后，以及冷启动分支（`mention_actor_ids` 命中本 daemon、尚无运行时）在 `cold_start_runtime_on_seat` 之前。

```
if mentioned_actor && sender 不是本 Agent && sender 不是 external:
    level = permission_cache.get_or_fetch(self.actor_id, sender_actor_id)
    if level not in (prompt, admin):
        info!(..., "not permitted; silent-queued")
        mentioned_actor = false   // 冷启动分支：不启动
```

- `get_or_fetch` 走现有 `backend.check_agent_permission`，结果按 `(agent, sender)` 缓存 60 秒。
- 查询失败：有缓存（即使过期）用缓存；没有缓存则拒绝。和 `resolve_role` 现有「失败即拒」一致。
- 不往会话写提示消息（D6）。
- `ingest_agent_inbox` 和 catchup 最终都走 `route_session_message`，一并覆盖。
- `resolve_role`（start/stop）不改代码，判据变化经 `check_agent_permission` 自动生效：角色授予的 `admin` 也能启停。

### 5.3 不拦的

见 D8。另外，读取已有会话的消息、Agent 的历史回复、Agent 在通讯录中的条目，都不受本设计影响。

---

## 6. 管理 API

先写进 `docs/openapi/teamclu-api.v1.yaml`，再按 CLAUDE.md 的顺序落 `repository-contract.ts` → `routes/actors.ts` → `supabase-repo.ts` → `services/fc/test/` → 各端客户端。

**谁可以管理**：`amux.can_manage_agent_access(p_agent_id)` 为真，即调用者满足以下之一：

- Agent owner；
- 判据为 `admin`（按成员或按角色）；
- 调用者在该组织拥有有效 `owner` 或 `admin` 角色。

只有 Agent owner 能改 `visibility`（`share-to-team` / `make-personal` 不变）。

| 方法 | 路径 | 作用 |
|------|------|------|
| `GET` | `/v1/agents/{agentId}/access-policy` | 读取规则。仅管理者 |
| `PUT` | `/v1/agents/{agentId}/access-policy` | 整体替换规则。仅管理者 |
| `GET` | `/v1/agents/{agentId}/permission?actorId=` | 已有。返回值改为判据结果 |

读取返回：

```json
{
  "agentId": "<uuid>",
  "visibility": "team",
  "mode": "restricted",
  "owner": { "actorId": "<uuid>", "displayName": "张三" },
  "members": [{ "actorId": "<uuid>", "displayName": "李四", "level": "prompt" }],
  "roles":   [{ "roleId": "<uuid>", "code": "finance", "name": "财务", "status": "active", "level": "prompt" }],
  "canEdit": true
}
```

写入体：

```json
{
  "mode": "restricted",
  "members": [{ "actorId": "<uuid>", "level": "admin" }],
  "roles":   [{ "roleId": "<uuid>", "level": "prompt" }]
}
```

- 写入经 `amux.set_agent_access_policy(p_agent_id, p_mode, p_members jsonb, p_roles jsonb)`，一个事务里改 `use_policy`、重写 `agent_member_access`（`view` 行一并清掉）和 `agent_role_access`。
- Agent owner 自己的 `admin` 行（`claim_team_invite` 写入的那条）始终保留：请求里去掉它，服务端写回。
- `mode = 'everyone'` 时也保存 `members` / `roles`：其中 `admin` 档仍然生效（可管理），`prompt` 档在全员模式下没有额外效果，但保留以便切回 `restricted`。
- 管理者不能把自己唯一的管理来源删掉之后还继续写；这一条不做特殊保护，Agent owner 和团队 owner/admin 总能再改回来。

错误：

| 情况 | 状态 |
|------|------|
| `mode` 不是 `everyone` / `restricted` | 400 |
| `level` 不是 `prompt` / `admin` | 400 |
| 成员不是本团队成员 actor | 400 |
| 角色不属于本组织、已停用、或是 `member` / `owner` | 400 |
| Agent 是个人 Agent 且 `mode = restricted` | 409 |
| 非管理者 | 403 |
| Agent 不存在或不在调用者团队 | 404 |

现有 `GET/POST/DELETE /v1/agents/{agentId}/access`、`DELETE /v1/actors/access/{accessId}` 保留给老客户端，内部改走同一组 RPC 和管理者判定。新客户端不再调用。

---

## 7. 界面（Web / 桌面）

遵循 `AGENTS.md` 的 Editorial Calm：面板用 `--paper`，分隔用 `--border-soft`，不新增 coral 用处。

### 7.1 「谁可以使用」面板

替换 `DaemonGeneralSection.tsx` 里的 "Member access" 卡片，抽成独立组件 `AgentAccessPolicyPanel`，同时被 §7.2 复用。

- 顶部单选：「全团队可用」/「指定成员和角色」。
- 「指定」时：
  - 角色多选：来自 `GET /v1/teams/{teamId}/roles` 的有效角色，去掉 `owner`、`member`。每个已选角色右侧选「可使用 / 可管理」。
  - 成员选择：团队成员，每人右侧选「可使用 / 可管理」。
  - 固定一行说明「团队拥有者始终可以使用」，不可编辑。
  - Agent owner 一行固定显示为「可管理」，不可删除。
- 「全团队可用」时：只显示「可管理」的成员和角色，用于指定额外的管理者。
- 不是管理者：面板只读，显示「只有 Agent 的拥有者和管理员能修改」。
- 个人 Agent：面板只显示「仅自己可用」，「指定成员和角色」不可选，提示先「与团队共享」。
- 保存一次 `PUT`。

### 7.2 团队里其他机器上的 Agent

在团队成员 / Agent 列表中，对 `can_manage_agent_access` 为真的 Agent 显示「权限」入口，打开同一个面板。入口是否显示由 `GET /access-policy` 的 403 / 200 决定，或在 `list_connected_agents` 增加一列 `can_manage`（实现时二选一，倾向后者，少一次请求）。

### 7.3 选 Agent 与发送

- @ 补全、新建会话、快捷新会话的 Agent 来源都是 `list_connected_agents`，D5 之后自然不含无权 Agent，不需要额外过滤。（实现时发现并非如此，见 §12.4。）
- 发送遇到 403 `agent_not_permitted`：输入框保留草稿，在输入框上方显示「你没有使用 {agentNames} 的权限」（`--muted-foreground`，不用 coral）。离线发件箱里的条目标为失败。
- 新增 i18n key 放在 `settings.agentAccess.*` 与 `chat.agentNotPermitted`；中文文案照本节。

### 7.4 iOS / Expo

第二期。iOS `AgentAccessRepository.swift` 改读 `access-policy`；选 Agent 处依赖 `list_connected_agents`，服务端改完即生效；发送 403 的提示需要各端各自处理。

---

## 8. 上线与兼容

1. **迁移**：加列、加表、改函数。默认值保证行为不变，可以先于代码上线。
2. **FC**：access-policy 接口、§5.1 的 403。上线后，老客户端拉无权 Agent 入会或 @ 它会收到 403，能看到通用错误。
3. **daemon**：§5.2 兜底。老 daemon 不做兜底，只靠 FC 一层；规则在 FC 层已经生效，兜底只覆盖绕过 FC 的路径。
4. **桌面端**：面板与 403 提示。

回滚：FC 和 daemon 回滚后，`restricted` 规则不再被检查，Agent 回到全员可用，不会有人突然用不了。迁移不需要回滚。

文档：实现时同步改 `docs/architecture/v2.md` §4.4（daemon 校验已实现、团队 owner 规则）。

---

## 9. 测试

**pgTAP（`services/supabase/tests/`）**

- 判据矩阵：Agent owner、Agent 自身、按成员 `prompt`/`admin`/`view`、按角色 `prompt`/`admin`、角色停用、`org_roles_users` 停用或过期、`store_id` 非空、跨组织角色、团队 owner、团队 admin、非团队成员、个人 Agent、两种 `use_policy`、Agent 作为发送者（D7）。
- 迁移后对种子数据：每个 (actor, agent) 的 `can_prompt_agent` 与迁移前相同。
- `agent_role_access`：`authenticated` 直接读写被拒；跨组织 `role_id` 被触发器拒绝。
- 删除被引用的角色失败。
- `set_agent_access_policy`：管理者三类均可写；普通成员 403；owner 的 `admin` 行被写回。

**FC（`services/fc/test/`）**

- route + repository contract：`GET/PUT access-policy` 的形状与错误表。
- `insertMessage` @ 无权 Agent → 403，消息未写入；@ 有权 Agent → 写入。
- `createSession` / `upsertSessionParticipant` 带无权 Agent → 403。
- 老接口 `/access` 仍可用，写入后 `access-policy` 能读到。

**daemon（`apps/daemon`）**

- `route_session_message` 无权发送者：静默入队、不起回合；有权：正常起回合。
- 冷启动分支无权发送者：不启动运行时。
- 缓存：60 秒内不重复查询；查询失败用过期缓存；无缓存失败则拒绝。
- external 发送者不查询。

**前端（Vitest）**

- 面板：模式切换、角色列表不含 `owner`/`member`、只读态、个人 Agent 态、保存请求体。
- 发送 403 时草稿保留、提示文案。

---

## 10. 验收

1. Agent 设为「指定」，授权角色 `finance`（可使用）：只有 `finance` 的成员能在 @ 补全里看到并 @ 它；其他成员看不到，手动构造 @ 的发送返回 403。
2. 给某成员加上 `finance` 后，不刷新规则即可使用；拿掉后，下一次发送即被 403。
3. 团队拥有者没有任何授权行也能使用。
4. 只有组织 `admin`、没被授权的成员：能打开并修改面板，但 @ 补全里看不到这个 Agent，发送被 403。
5. 被授权「可管理」的成员能修改面板、能启停运行时。
6. 无权成员已在一个含该 Agent 的会话里：能读历史，@ 它被 403，Agent 不被移出会话。
7. 老客户端绕过 FC 投递一条 @ 消息（或用不升级的客户端走离线补发）：新 daemon 不起回合。
8. 迁移后不改任何规则：所有人对所有团队 Agent 的可用性与迁移前一致。
9. 把 `restricted` 的团队 Agent 改成个人再改回团队：规则原样恢复。
10. Agent A（owner 无权使用 B）在会话里 @ B：发送被 403。

---


## 11. 未决问题（已定）

| # | 问题 | 结论 |
|---|------|------|
| Q1 | App 动作（`app_action`）消息的发送者是成员 actor 还是 App 身份 | 都不是：`post_app_action`（`20261130010000_app_main_session.sql`、`20261130010100_app_server_actions.sql`）写入时 `sender_actor_id = null`，访客身份只在 `content` / `metadata` 里。没有发送者就没有可判的人，所以不判：`agents_not_permitted` 对 null 返回空，daemon 的 `sender_may_use_agent` 对空发送者放行。App 动作由 App 的 grant 决定 |
| Q2 | §7.2 的「可管理」标记放进 `list_connected_agents` 还是单独请求 | 按倾向，`list_connected_agents` 增加 `can_manage` 列（返回类型变了，所以是 `drop` + `create`）。但列表本身不含「能管不能用」的 `restricted` Agent，见 §12.4 |
| Q3 | `restricted` 下无权成员在通讯录是否也隐藏 | 按倾向不隐藏，`actor_directory` 不改 |
| Q4 | 规则变更是否要审计记录 | 按倾向本期不做，只有 `granted_by` / `updated_at` |

---

## 12. 实现记录

### 12.1 落点

| 层 | 文件 |
|----|------|
| 数据库 | `services/supabase/migrations/20261220100000_team_agent_access_by_member_and_role.sql`；pgTAP `services/supabase/tests/team_agent_access_policy.test.sql`，并改 `002_rls.sql`、`009_agent_visibility.sql` |
| Cloud API | `services/fc/src/lib/agent-access-policy.ts`（写入体校验）、`supabase-repo/agent-access.ts`（RPC 错误映射、`assertAgentsPermitted`）、`supabase-repo.ts`、`routes/actors.ts`、`repository-contract.ts`；测试 `services/fc/test/agent-access-policy.test.ts`；契约 `docs/openapi/teamclu-api.v1.yaml` |
| daemon | `apps/daemon/src/backend/mod.rs`（`AgentUse`、`Backend::agent_use`）、`backend/cloud_api/mod.rs`、`daemon/server/agent_use.rs`（60 秒缓存）、`daemon/server/messaging.rs`（两处拦截） |
| 桌面端 | `components/settings/AgentAccessPolicyPanel.tsx`、`AgentAccessPolicyDialog.tsx`、`stores/usable-agents-store.ts`、`stores/agent-not-permitted-store.ts`、`components/chat/AgentNotPermittedNotice.tsx`、`lib/messages/send-rejection.ts`、`services/outbox-sender.ts` |

### 12.2 数据库与 Cloud API 的出入

- **`use_policy` 只能经 `set_agent_access_policy` 改。** `agents_self_update` 让 Agent 自己的 token 能写自己那一行，表权限覆盖所有列；不加限制的话，Agent（或拿到它 token 的东西）能把自己改成全员可用。触发器 `agents_use_policy_guard` 只放行以函数 owner 身份运行的写入。
- **`check_agent_permission` 不再对任何调用者都回答。** 谁都能问的话，成员逐个问同事就能拼出规则，而规则只对管理者可读（D5）。能问的：问自己、Agent owner 问自己的 Agent、本团队任一 Agent token（daemon 判发送者、gateway 替人转发）、该 Agent 的管理者、service role。其他人得到 null（`may_read_agent_permission`）。
- **`GET /v1/agents/:id/permission` 多返回 `canPrompt` 和 `usePolicy`。** `allowed` 仍只表示 `admin`（启停运行时用）。`usePolicy` 对个人 Agent 为 null，daemon 据此只拦团队 Agent，不改变个人 Agent 的语义。
- **§4.4 的「判据结果不变」按产品行为理解，不按旧函数的返回值。** 旧 `check_agent_permission` / `can_prompt_agent` 只认显式授权行，团队成员没有行就是 null / false，但 `prompt` 一档没有任何地方检查（§2），实际是「可见即可用」。迁移后两个函数都读判据，于是对 `everyone` 的团队 Agent，任何成员都得到 `prompt` / true——和实际行为一致，和旧返回值不同。daemon 的 `resolve_role` 只把 `admin` 当作可启停，`prompt` 与 null 一样，所以启停权限不变。`002_rls.sql` 的夹具改为 `restricted`，让它的显式授权断言保持原意；`009_agent_visibility.sql` 同时断言两种模式。
- **D7 只用于「能不能用」，不用于「能不能代表」。** 判据把 Agent 调用者按其 owner 的档位算，于是一个 Agent 可能得到另一个 Agent 的 `admin`。FC 里替 Agent 写会话状态、移出会话（`callerSpeaksForAgent`）和 management-grant（`authorizeAgentManagement`）只接受成员调用者的这一档；迁移前 Agent 调用者在这两处本来就不可能通过（授权行引用 `members`）。`can_manage_agent_access` 同样只认成员。
- **`make_agent_personal` 不再删除非 owner 的授权行**（D1：改回团队时规则原样恢复）。个人 Agent 期间判据不读这些行，所以语义不变。
- **`createSession` 也判主 Agent。** 除 `additionalActorIds` / `participantActorIds` 外，`agentActorId` 同样过 `agents_not_permitted`。
- **老接口 `/v1/agents/:id/access` 改走 SECURITY DEFINER RPC**（`list_agent_member_access`、`grant_agent_member_access`、`revoke_agent_member_access[_by_id]`），管理者判定与 access-policy 相同。桌面端不再调用它们。
- **删除仍被 Agent 引用的角色**返回 409，文案改为「仍被资料库或 Agent 授权引用」。
- RPC 错误统一映射：`P0002` → 404、`42501` → 403、`22023` → 400、`55000` → 409。

### 12.3 daemon 的出入

- **只拦团队 Agent。** 查询走 `GET /v1/agents/{id}/permission?actorId=`，看 `canPrompt` 和 `usePolicy`：`usePolicy` 为 null（个人 Agent）或响应里没有这两个字段（use policy 之前的 FC）时不拦，个人 Agent 的行为与以前相同。
- **故障时不让个人 Agent 失声。** §5.2 要求「查询失败、没有缓存就拒绝」。daemon 事先不知道自己承载的是不是个人 Agent，所以缓存另记一条按 Agent 的事实：最近一次任何发送者的答复是「不受管」，则之后对新发送者查询失败时放行。团队 Agent 仍按 §5.2 拒绝。
- 测试夹具：`server.rs` 里用 wiremock 的路由测试默认把权限接口答成 use policy 之前的形状（最低优先级，测试自己挂的答复优先）。

### 12.4 桌面端的出入

- **选 Agent 处要另外过滤。** @ 补全读的是会话成员（`session-participant-store`），新建会话读的是 `actor_directory`，都不是 `list_connected_agents`；两者都照常含 `restricted` Agent（Q3 不改通讯录）。所以加了 `useUnusableTeamAgentIds`：用 `list_connected_agents` 的结果和目录里的 `visibility` 求差，只隐藏「团队 Agent 且不在可用列表里」的条目。还没拿到列表、或读取失败时不隐藏任何东西——这只是体验，拦截在 Cloud API。个人 Agent 从不被这一步隐藏。
- **「权限」入口的兜底。** `list_connected_agents` 不返回调用者无使用权的 `restricted` Agent，而团队 owner/admin 正是「能管不能用」的人（D4）。所以入口在 `can_manage` 之外，对团队 Agent 还看调用者是否团队 owner/admin；个人 Agent 只对其 owner 显示。面板自己的 `GET /access-policy` 是最终判断：403 时显示只读说明。
- **非管理者看不到规则内容。** `GET /access-policy` 只对管理者开放，所以非管理者打开面板只看到「只有 Agent 的拥有者和管理员能修改」，不显示成员和角色列表。
- **403 后的草稿。** 消息在发件箱里异步发送，提交时输入框已清空，而发件箱条目的 `content` 是展开 @ 和附件后的文本。所以提交时把用户打的原文按 `messageId` 记在内存里；收到 `agent_not_permitted` 时，输入框为空才写回原文（不覆盖用户已经开始打的新内容），并在输入框上方显示提示。应用重启后的补发拿不到原文，只把该条标为发送失败。
- 任何 403 都是永久失败（不重试），`agent_not_permitted` 优先于其他 403 文案。

### 12.5 验收对应的自动化测试

| # | 覆盖 |
|---|------|
| 1 | pgTAP：角色授权给 `prompt`、未授权成员为 null、`list_connected_agents` 不含无权 Agent；FC：`insertMessage` @ 无权 Agent → 403 且未写入，`POST /v1/sessions/:id/messages` 返回 `agentIds` / `agentNames`；桌面：`MentionPopover.agent-access.test.tsx`、`NewSessionDialog.test.tsx` 隐藏无权团队 Agent |
| 2 | pgTAP：授予角色后立即 `prompt`，撤销后立即 null；daemon：`agent_use` 缓存 60 秒后重新查询 |
| 3 | pgTAP：团队 owner 无授权行 → `prompt`、`can_prompt_agent` 为真 |
| 4 | pgTAP：组织 admin 判据为 null、`can_manage_agent_access` 为真、`list_connected_agents` 不含该 Agent、能写规则但写完仍不能用；`agents_not_permitted` 返回该 Agent（FC 据此 403） |
| 5 | pgTAP：成员 / 角色 `admin` → 判据 `admin`、`can_manage_agent_access` 为真；daemon `resolve_role` 把 `admin` 映射为可启停（代码未改，读同一个 `check_agent_permission`） |
| 6 | pgTAP：规则收紧后，无权成员仍读得到该会话的历史消息，Agent 仍在会话里，新的 @ 被 `agents_not_permitted` 拒绝；FC：已在会话中的 Agent 重新入会不判（`upsertSessionParticipant leaves an agent that is already seated alone`） |
| 7 | daemon：`agent_use_gate_tests`（已有运行时：静默入队、不往会话写消息；冷启动：不启动；查询失败且无缓存：拒绝） |
| 8 | pgTAP：全部 `everyone` 时，每个成员的 `list_connected_agents` 与迁移前的可见谓词逐个一致，且看得到的团队 Agent 判据都是可用 |
| 9 | pgTAP：`restricted` → personal → team，`use_policy`、角色授权和成员授权原样恢复；个人期间只有 owner 可用 |
| 10 | pgTAP：Agent 发送者按 owner 判，`agents_not_permitted(A1, [B])` 返回 B（FC 用发送者调用它，据此 403）；FC：Agent 调用者不能借 owner 的 `admin` 代表或管理别的 Agent |
