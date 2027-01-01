# 每台电脑一条工作区记录：设计与迁移草案

- **Date**: 2027-01-01
- **Status**: DRAFT — 待团队评审。只有文档，没有改代码，也没有放进 `migrations/`。
- **Scope**: `amux.workspaces` 的唯一键、`POST /v1/workspaces` 的匹配规则、归档对会话的影响、daemon 与桌面端按路径找记录的地方。
- **Non-scope**: 改写已有会话的绑定、realpath / 软链 / 大小写折叠、合并历史重复记录、把 `agent_id` 换成别的设备标识。
- **推翻**: [`2026-09-14-session-workspace-immutable-binding.md`](2026-09-14-session-workspace-immutable-binding.md) 的 **D6** 和 §6.1、§7.1 中「唯一键不含 `agent_id`」的部分。D1–D5、D7–D17 不变。
- **Related**: [ADR-0005](../adr/0005-participant-owns-per-agent-session-state.md)、[ADR-0017](../adr/0017-daemon-owns-workspaces.md)、#1494（允许同路径共用）、#2036（daemon 优先选自己的记录）、#2890（问题清单）
- **代码基线**: 文中的「现状」以 #2888 合并后的代码为准。写作时 #2888 还没有合并。

---

## 0. 一句话

把有效工作区的唯一键从 `(team_id, path_key)` 改成 `(team_id, path_key, agent_id)`。每台电脑的 agent 登记自己的文件夹，各有一条记录；旧会话继续用原来的记录，不改写。

「每台电脑」在数据里就是 `agent_id`：amuxd 的 agent 身份按安装、按团队生成。重装 amuxd 会得到新的 `agent_id`，因此也会得到新的记录。

## 1. 问题

现在同一个团队里，两台电脑只要文件夹路径相同，就共用一条记录，`agent_id` 归先登记的那台。这种情况并不少见：Windows 默认目录常常都是 `C:/Users/Administrator/TeamClu`（`workspace_resolver.rs` 的注释记录过）。

下面假设电脑 A 先登记，电脑 B 后登记。以下都是读代码得到的结论，没有在真机上复现。

| # | 现象 | 原因 |
|---|---|---|
| 1 | B 的工作区列表里看不到这个文件夹 | daemon 和设置页都用 `?agentId=` 过滤，记录归 A |
| 2 | A 归档后，B 在这个文件夹里的会话也被归档 | `archiveSessionsForWorkspace` 归档所有绑在这条记录上的会话，不看是谁的 |
| 3 | B 重新登记会把 A 刚归档的记录恢复，还可能改掉它的名字 | `upsertWorkspace` 按 `(team, path)` 命中 A 的记录后直接更新 |
| 4 | B 的默认工作区会被换掉 | `ensure_default_workspace` 只在 B 自己的记录里找默认值，找不到就登记 `~/<产品名>` 并设为默认 |
| 5 | B 的 runtime 可能拿不到云端 UUID | `http/workspaces.rs` 按路径找 UUID 时也只看自己的记录，找不到就退回路由标识 |

第 4 条最值得注意：如果 B 的默认工作区是一条共用记录，而且不是 `~/<产品名>`，每次调用 ensure-default 都会改掉用户的选择。

### 为什么当初选择共用

D6 要防的是同一台电脑上，一个文件夹出现两个 UUID，会话分别绑到两边。这个目标仍然成立，新唯一键也能保证：同一个 agent、同一个路径，最多一条有效记录。

D6 多管了一层：它把两台电脑上碰巧同名的路径也当成同一个文件夹。但 `/Users/me/app` 在两台电脑上是两份文件，内容可以完全不同。

## 2. 决定

| # | 决定 | 理由 |
|---|---|---|
| P1 | 有效记录按 `(team_id, path_key, agent_id)` 唯一 | 文件夹属于某台电脑，记录也应该如此 |
| P2 | 登记时绝不匹配别的 agent 的记录 | 现象 1、3、5 的根源 |
| P3 | **不改写已有会话的 `workspace_id`** | 见 §5.1，改写会让 agent 丢失上下文 |
| P4 | 不批量拆分已有的共用记录，等 B 下次登记时自然产生自己的记录 | 只有 B 自己知道文件夹在不在本机；云端猜会造出无效记录 |
| P5 | 会话仍可绑定别的 agent 的记录 | 旧会话和旧客户端依赖它（#1494） |
| P6 | 归档只影响属于该记录 agent 的会话 | 现象 2；旧会话还绑在 A 的记录上时也要生效 |
| P7 | FC 新匹配规则用开关控制，默认关 | 旧 daemon 遇到两条同路径记录会拒绝运行，见 §5.2 |

### 没有选的做法

- **共用记录，另加一张「谁在用」的表**：名字、归档状态、默认值都要拆到新表，每个读取处都得改成联表。改动更大，结果等价于每台电脑一条。
- **迁移时把 B 的旧会话改绑到新记录**：云端能准确算出该改哪些行，但 daemon 本地按 `workspace_id` 保存上下文，改完就找不到了（§5.1）。

## 3. 数据库

### 3.1 迁移草案

建议文件名 `<发布时的时间戳>_workspaces_path_unique_per_agent.sql`。整个文件在一个事务里执行。

```sql
-- One live workspace row per (team, folder, agent), not per (team, folder).
-- A path names a folder on one machine: two machines whose folders share a
-- path hold two different folders. Supersedes D6 of
-- docs/specs/2026-09-14-session-workspace-immutable-binding.md.
--
-- No rows change. The old index is stricter than the new one, so data that
-- satisfies the old one always satisfies this one.

set local lock_timeout = '5s';

-- (team_id, path_key) stays the leading prefix: the Cloud API looks up by it.
create unique index if not exists workspaces_team_path_agent_unique
  on amux.workspaces (team_id, path_key, agent_id)
  where archived = false
    and path_key is not null
    and agent_id is not null;

-- Rows without an agent are outside the unique index, and the lookup needs them.
create index if not exists workspaces_team_path_idx
  on amux.workspaces (team_id, path_key)
  where path_key is not null;

drop index if exists amux.workspaces_team_path_unique;

comment on column amux.workspaces.path_key is
  'Normalized absolute path. With team_id and agent_id it identifies a live workspace: the folder on that agent''s machine. Not a realpath.';
```

说明：

- **`agent_id` 为空的记录不进唯一索引。** `workspaces.agent_id` 的外键是 `ON DELETE SET NULL`。如果用 `NULLS NOT DISTINCT` 把空值也算进去，两台电脑的 agent 先后被删除时，第二次删除会撞唯一约束而失败。无主记录的去重留给 FC。
- **建索引会短暂阻塞写入**，读取不受影响。`lock_timeout` 只限制等锁的时间，等不到就整体失败，可以重跑。表的实际大小要在发布前用 §3.2 确认；如果很大，改用事务外的 `create index concurrently`。
- `(team_id, agent_id, name)` 唯一约束保留。A 和 B 可以各有一个叫 `app` 的工作区。
- 草案和 §3.2 的查询在一次性的 Postgres 16 上试跑过，用的是简化的表：重复执行没有报错，两个 agent 能各有一条，同一个 agent 的第二条被拒，两个 agent 都能删除。没有在完整的迁移链、Postgres 17 或真实数据上跑过。
- RLS 不用改。现有策略已经允许 agent 登记自己的记录、团队成员登记和更新记录。

### 3.2 发布前只读检查

建议放在 `services/supabase/manual/workspaces_per_agent_precheck.sql`。Hangzhou 用 Ops MCP 跑，其他环境按各自流程。

```sql
begin transaction read only;

-- 1. Table size: decides whether the indexes need `concurrently`.
select count(*) as rows, pg_size_pretty(pg_total_relation_size('amux.workspaces')) as size
  from amux.workspaces;

-- 2. Rows another agent is seated on, and the sessions involved.
select count(distinct w.id)          as shared_rows,
       count(distinct w.team_id)     as teams,
       count(distinct sp.actor_id)   as other_agents,
       count(distinct sp.session_id) as sessions
  from amux.session_participants sp
  join amux.agents a     on a.id = sp.actor_id
  join amux.workspaces w on w.id = sp.workspace_id
 where w.agent_id is not null
   and w.agent_id <> sp.actor_id;

-- 3. Agents whose default workspace is another agent's row.
select count(*) as agents_with_foreign_default
  from amux.agents a
  join amux.workspaces w on w.id = a.default_workspace_id
 where w.agent_id is not null
   and w.agent_id <> a.id;

-- 4. Live rows with a folder and no agent.
select count(*) as live_rows_without_agent
  from amux.workspaces
 where archived = false and path_key is not null and agent_id is null;

rollback;
```

第 2、3 项说明影响面。两项都是 0 时，这次改动没有存量数据要照顾。

## 4. 代码改动

### 4.1 Cloud API（`services/fc/src/lib/supabase-repo.ts`）

**`upsertWorkspace` 的匹配顺序**（没有传 `id`、有路径时）：

1. 自己的有效记录
2. 自己最近归档的记录 → 恢复它，并恢复那次归档带走的会话
3. 没有 agent 的有效记录 → 认领
4. 都没有 → 新建

别的 agent 的记录一律不匹配。认领要带条件更新（`agent_id is null`），两台电脑同时认领时，输的那台改为新建。

其他规则：

- **请求没有带 `agentId`**（例如手机端只填了路径）：先找无主的有效记录；没有就沿用现状，返回该路径已有的记录，避免旧客户端造出一批无主记录。
- **并发登记**：两个请求同时新建会有一个收到 `23505`。重新按路径读一次并返回自己的那条，只重试一次；如果冲突的是名称，走现有的改名逻辑。
- **`assertExplicitWorkspaceBindings` 不变**（P5），只改注释。
- **`patchWorkspace`** 逻辑不变。改 `path` 或 `agentId` 后，若目标 agent 在该路径已有有效记录，返回 409。

**归档**：`archiveSessionsForWorkspace` 只归档「座位上的 agent 就是记录的 `agent_id`」的会话。记录没有 agent 时维持现状。

**恢复不加这个过滤。** 恢复靠时间戳精确匹配，加了过滤会让改动前被一起归档的会话再也回不来。

### 4.2 daemon（`apps/daemon`）

| 位置 | 改动 |
|---|---|
| `http/workspaces.rs` `ensure_default_workspace` | 默认工作区不在自己的记录里时，先按 id 解析。若它有效且文件夹在本机，就登记这个文件夹并设为默认，不再退回 `~/<产品名>` |
| `daemon/session_resume.rs` | 按 `workspace_id` 找不到本地上下文时，再找同一会话、同一 agent 类型、**指向同一文件夹**的旧记录 |
| `workspace_resolver.rs` | 不用改。#2036 之后已优先选自己的记录 |
| `apply_add_workspace`、`backend/mod.rs` | 注释里的「按 `(team_id, path)` 去重」更新 |

`session_resume.rs` 这一条是必需的。渠道聊天没有指定工作区时会用 agent 的默认工作区；B 的默认值换成自己的新记录后，聊天的 `workspace_id` 随之改变，没有这个回退就会丢失上下文。

`SessionBinding` 目前不存路径。回退时用旧的 `workspace_id` 解析出路径，再和当前文件夹比较；解析失败就当作没有匹配，不猜。

### 4.3 桌面端（`packages/app`）

| 位置 | 改动 |
|---|---|
| `lib/teamclu/resolve-runtime-start-workspace.ts` `resolveCloudWorkspaceIdForLocalPath` | 指定了 agent 时，只返回该 agent 的记录，不再退回第一条匹配 |
| `lib/session/session-agent-workspace.ts` `ensureAgentWorkspaceForPath` | 随上一条改变：没有自己的记录就请 daemon 登记 |
| `lib/apps/app-session.ts` `ensureAppWorkspaceRow` | 去掉 `?? matches[0]`；`app.workspaceId` 那条属于别的 agent 时，即使路径相同也用自己的记录 |

`lib/cron/cron-workspace-models.ts` 也按路径读全团队列表，但只取回路径，不取 id，不用改。

这些改动在新旧 FC 上都能用：旧 FC 会返回共用记录，行为和现在一样。

### 4.4 手机端

不需要改数据流程，选工作区时已经按 `agentId` 过滤。iOS 有两处会读全团队列表：`SessionDetailViewModel.swift` 只按 id 查路径，不受影响；`RootView.swift` 用来同步本地数据，实施时要确认它不会把同路径的多条记录当作可选列表展示。

### 4.5 文档

- `2026-09-14` 设计：在 D6、§6.1、§7.1 和 §14 对应条目注明已被本文取代。
- `docs/openapi/teamclu-api.v1.yaml`：写明 `POST /v1/workspaces` 的匹配规则。
- `app-session.ts`、`session-agent-workspace.ts`、`supabase-repo.ts` 里解释「共用一条」的注释。

## 5. 兼容性

### 5.1 为什么不改写旧会话

daemon 把每个会话的 agent 上下文存在本地，键是 `(cloud_session_id, workspace_id, agent_type)`（`config/session_store.rs`）。云端把旧会话的 `workspace_id` 换掉后，daemon 查不到原来的上下文，下次就会从空白开始。

旧会话留在 A 的记录上仍能运行：daemon 按 id 取出路径，再在本机打开。记录归档后，daemon 仍能按 id 解析它（`ResolvedWorkspace.archived` 的注释说明了这一点）。

代价是在 B 上，同一个文件夹的旧会话和新会话会属于两条记录。凡是按 `workspace_id` 分组的界面会显示成两组。实施时要列出这些界面，并决定是否改为按路径分组。

### 5.2 旧版 daemon 是最大的风险

同一路径出现两条有效记录后，不同版本的 daemon 表现不同：

| 版本 | 表现 |
|---|---|
| `v0.4.1-beta.129`（2026-11-27）及以后 | 选自己的记录，正常 |
| 较早的 0.4.1 beta，已确认到 `beta.128` | 两条都不认，该文件夹里的会话报 `ambiguous or invalid workspace` |
| `v0.4.0`（目前最新的正式版） | 只写警告，可能选到别人的那条；路径相同，所以仍会打开正确的文件夹 |

**受影响的可能是没有升级的那台。** B 升级并登记后，A 也会看到两条记录。所以要整个团队都升级，而不只是 B。

因此需要开关 P7，建议用环境变量 `WORKSPACE_ROW_PER_AGENT`，默认关。它是 FC 的配置，按 `AGENTS.md` 的要求同步到各部署的环境清单。

在我查过的表和接口里没有找到 daemon 版本的记录，所以目前无法从云端判断一个团队是否都已升级。开启前需要先确定办法，见 §8。

## 6. 发布顺序

每一步都能单独上线，也能单独停住。

1. **daemon 和桌面端**：§4.2、§4.3。此时行为基本不变，只是修好了默认工作区被换掉的问题。
2. **数据库迁移**：先跑 §3.2，再执行 §3.1。旧 FC 不受影响，它仍按路径找到已有记录。
3. **FC**：新匹配规则随开关上线，默认关。归档过滤（P6）不依赖开关，可以直接生效。
4. **等旧版本退出**，再打开开关。先 dev，后 prod。
5. **观察**：重跑 §3.2，看共用数量是否停止增长；同时看 `ambiguous or invalid workspace` 和 409 的数量。

迁移必须早于打开开关。顺序反了，B 新建记录会撞旧的唯一索引，登记失败。

### 回退

- **关掉开关**：FC 恢复按 `(team, path)` 匹配。这时可能已有多条同路径记录，所以关闭状态下的规则也要「先选自己的，再选别人的」，避免更新到别人的记录。
- **不要重建旧索引**。拆分开始后，数据已不满足旧约束。要重建就得先合并记录、改写引用，会碰到 §5.1 的问题。
- 新索引可以一直留着，它不妨碍旧规则。

## 7. 测试

**pgTAP**（`services/supabase/tests/`）

- 两个 agent、同一路径：都能有有效记录
- 同一个 agent、同一路径：第二条有效记录报 `23505`；归档的不算
- 先后删除两个同路径记录的 agent：都成功
- 迁移连续执行两次：第二次没有变化

**FC**（开关开和关都跑）

- B 登记 A 已有的路径：得到新记录，A 的名字、归档状态、`agent_id` 都不变
- A 已归档、B 登记：A 仍是归档
- 自己的归档记录和无主的有效记录并存：恢复自己的
- 两个请求并发登记：返回同一个 id
- A 归档：A 的会话归档，B 绑在同一条记录上的会话不动；恢复后，改动前被一起归档的 B 的会话也回来
- 会话显式绑定别的 agent 的记录：仍然成功

现有测试 `upsertWorkspace reuse of the same path_key does not steal agent_id` 把共用当作预期，要改成新规则。测试夹具里模拟唯一索引的断言也要跟着改。

**daemon**

- 默认工作区是别人的记录、文件夹在本机：登记该文件夹并设为默认，不创建 `~/<产品名>`
- 渠道聊天的默认工作区换成同一文件夹的新记录：继续原来的上下文
- 新旧记录指向不同文件夹：不续接

**桌面端**

- 只有别人的同路径记录：触发登记，不直接使用
- 应用会话：两台电脑目录相同，各用自己的记录

**真机**：两台电脑、同一团队、相同路径。各建一个会话，在 A 归档，确认 B 的列表和会话不变。

## 8. 需要团队决定

1. **是否同意推翻 D6。** 这是前提。
2. **什么时候打开开关。** 建议等正式版包含 #2036 和本文第 1 步之后。需要确定怎么确认旧版本已退出：等正式版发布一段时间，或者先让 daemon 上报版本。
3. **旧会话和新会话在 B 上分成两组是否可以接受。** 建议先接受；如果反馈多，再把界面改成按路径分组，不动数据。
4. **无主记录由谁认领。** 本文建议由下一个登记该路径的 agent 认领，和现在一致。副作用是：agent 被删除后留下的记录，也可能被另一台路径相同的电脑认领。

## 9. PR 切分

1. **daemon**：保住默认工作区；上下文按文件夹回退
2. **桌面端**：按路径找记录时只认自己的
3. **数据库**：迁移、只读检查、pgTAP
4. **FC**：新匹配规则加开关；归档过滤；接口文档
5. **打开开关**：只改部署配置，附 §3.2 的前后结果

1 和 2 互不依赖。4 依赖 3，5 依赖前面全部。
