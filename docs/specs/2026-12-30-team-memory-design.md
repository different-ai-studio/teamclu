# 团队记忆（Team Memory）探索与 MVP 设计方案

- **Date**: 2026-12-30
- **Status**: DRAFT（待团队评审）
- **Issue**: [#2801](https://github.com/different-ai-studio/teamclu/issues/2801)
- **Scope**: 团队记忆产品定位与边界、行业调研结论、自研架构（Supabase `amux` + FC Cloud API + `amuxd` / `pi-extension` + Desktop UI）、纠偏自动提炼机制、Phase 2 库内整理（Dreaming）规划与 MVP 切片。
- **Non-scope（MVP 不做）**: 外置独立记忆引擎（如 Hindsight / Zep / OpenViking）、每晚全量扫描所有聊天记录的夜间打捞、向量数据库独立部署、跨团队记忆共享、细粒度角色 ACL 矩阵（预留字段，待 [#2684](https://github.com/different-ai-studio/teamclu/issues/2684) 权限中心落地后接入）、iOS / Expo 记忆管理面板。
- **Related**:
  - `docs/specs/2026-09-11-session-knowledge-review-design.md`（Knowledge Inbox 审稿写入）
  - `docs/specs/2026-09-17-knowledge-retrieval-p0-design.md`（工具式知识检索与来源卡片）
  - `docs/specs/2026-09-24-wiki-maintainer-compile-flow.md`（LLM Wiki 编译）
  - `AGENTS.md`（Editorial Calm 视觉规范 & §7 Cloud API 唯一客户端边界）

---

## 0. 一句话定位

**团队记忆是知识库上游的「轻共识层」：把日常对话中高频出现、难以专门成文的口径、规则、分工、踩坑与偏好，通过「低摩擦提炼 + 1 秒人工确认」持续沉淀为原子条目，并以「常驻核心摘要 + 按需动态检索」的方式在后续会话中自动生效、可溯源、可一键纠错。**

---

## 1. 背景与行业调研结论：为什么选择「借鉴 + 轻量自研」

我们对主流 Agent 记忆工具（OpenViking、Mem0、Hindsight、Letta/MemGPT、Zep/Graphiti）及协作产品实践（Devin、Cursor、Claude Code）进行了调研，结论如下：

| 项目 / 实践 | 核心亮点 | 未直接集成的原因 | 我们吸收的设计思想 |
| --- | --- | --- | --- |
| **OpenViking**（火山引擎） | `viking://` 虚拟文件系统 + **L0/L1/L2 分层摘要加载** | **AGPL-3.0 协议**对商业 SaaS 风险高；TeamClu 已有 `knowledge/` 与 `wiki/index.md` | 分层加载预算控制（L0 常驻摘要 + L1 按需检索） |
| **Mem0** | LLM 抽取 + **`Add / Update / Delete / No-op`** 冲突消解 | OSS 版移除了原生图记忆与 `org_id` 团队治理，不值得多维护一套框架 | 写入前查重 + 冲突更新（覆盖旧条而非重复堆积） |
| **Hindsight**（MIT） | 四层记忆分类、**Memory Defense 脱敏**、Postgres/`pgvector`、Mental Models | 需新增 Python API + Worker 服务、独立库、`pgroonga` 中文调优、重型本地模型对私有化（`deploy/self-host`）增重明显；且团队确认流与权限层仍需 TeamClu 自研 | 5 类结构化记忆标签 + 入库前 PII/密钥脱敏拦截 + 异步反思整理思路 |
| **Letta (MemGPT)** | **Shared Memory Blocks**（多 Agent 共享常驻块）+ Sleep-time Compute | 整套 Agent OS 过重，与 `pi` 运行时不重合 | 团队常驻 Core Block 注入机制 + 空闲库内整理 |
| **Zep / Graphiti** | 双时间轴（`valid_at` / `invalid_at`）处理新旧事实变更 | 引入图数据库运维成本高 | 轻量时间字段（`valid_from` / `valid_until` / `superseded_by_id`） |
| **Claude Code** | `MEMORY.md` 限长索引地图（~200 行）+ 子文件按需读 | 本地单人形态，无多人治理 | 常驻 Core Memory 严格设 Token 上限并可视化预算 |
| **Cursor / Devin** | Devin 单行溯源 + Dreaming；Cursor 曾上线全自动后台记忆后因噪音/不可控下线 | — | **硬教训**：团队共享记忆绝不黑盒静默直写，必须人机共治 |

**技术路线决策**：不引入外置记忆服务，**100% 复用 TeamClu 现有技术栈（Supabase `amux` + Hono FC Cloud API + `amuxd` + `pi-extension`）轻量自研**。零新服务、零新语言栈、私有化零额外内存包袱，同时完整吸收上述核心机制。

---

## 2. 产品定位与边界（避免与知识库 / LLM Wiki 重叠）

| 层级 | 载体 | 典型内容 | 写入节奏与治理 | 冲突优先级 |
| --- | --- | --- | --- | --- |
| **资料库**（`documents/`） | 原始文件（PDF/合同/制度/表格） | 公司制度原文、报价表、手册附件 | 低频上传，带目录级角色 ACL | 原始输入资产 |
| **知识库**（`knowledge/` + `wiki/`） | 成篇 Markdown（Wiki / ADR / Runbook / 术语文档） | 完整 SOP、架构决策、系统化业务域文档 | 中低频；经 LLM Wiki 编译或「整理到知识库 → Knowledge Inbox 审稿」 | **事实与制度最高权重**（Wiki 优先） |
| **团队记忆**（`Team Memory`） | 原子短条目（1–3 句，≤ 160 字） | 术语口径、输出偏好、人员分工、客户背景、踩坑结论、对 Agent 的纠偏规则 | **高频演进**；对话内「纠偏提炼 / 显式记住 → 1 秒确认卡」 | **日常协作与偏好生效**；与正式文档矛盾时以正式文档为准并提示修订 |
| **个人记忆**（`scope=personal`） | 原子短条目（同结构，个人私有） | 个人写作习惯、常用项目路径、个人待办/沟通偏好 | 仅本人及个人 Agent 可见，承接私人偏好防止污染全队 | 仅对本人单人会话生效 |

### 向上流转（上下游打通，不割裂）

- **单条升级**：当某条团队记忆持续扩充，或某主题攒下多条记忆时，可在记忆卡片/详情页一键点击 **「升级为知识库草稿」**，直接复用现有 `knowledge_propose` 写入 `state/knowledge-inbox/` 并打开审稿页（`KnowledgeReviewTab`）。
- **心智一句话区分**：
  - 会话顶栏 **「整理到知识库」** = 把整场讨论总结成**一篇正式文档**；
  - 单条消息 **「记入记忆」** / 对话纠偏 = 把**一句话经验或口径** 1 秒沉淀为团队记忆。

---

## 3. 核心设计决策

| # | 决定 | 理由（为什么不是另一个） |
| --- | --- | --- |
| D1 | 存储在 **Supabase `amux` 结构化表**，经 FC `/v1` 暴露，**不放进 `team-knowledge/` Markdown 同步树** | 避开多人高频写入同一 Markdown 造成的 `.conflicts/` 文件冲突；天然支持 `team / personal / role` 作用域隔离；天然携带 `status / hit_count / superseded_by / provenance` 元数据。 |
| D2 | **团队共享记忆（`scope=team`）强制经过 1 秒人工确认**；Agent 令牌调用 `approve` 返回 `403` | 吸取 Cursor 自动记忆翻车教训，复用 Knowledge Inbox“Agent 只起草、人来拍板”的铁律；防止幻觉、一次性任务或私聊内容静默污染全团队。 |
| D3 | 首期同时支持 **`team`（全团队）+ `personal`（个人私有）**，表结构预留 `role` | 若只有 `team`，用户的个人习惯无处安放，容易污染团队池；确认卡提供一键从「全团队」降级为「仅自己可见」。 |
| D4 | **分层消费**：L0 常驻 Core Memory（≤ 1500 tokens）走 `session-prompt` 注入 + L1 长尾走 `memory_search` 工具按需召回 | 仅靠工具检索，Agent 根本不知道团队有“输出规范/黑话”而不会主动去搜；全量注入又会撑爆上下文。两层结合既零操作生效又控制预算。 |
| D5 | **Core Memory 缓存在 `amuxd` 本地 `state/`**，通过 `ETag` 增量同步 | 首字零延迟，且桌面端离线时团队核心规则依然生效。 |
| D6 | **安全与防越权硬边界**：多人会话禁止混入任何 `personal` 记忆；涉及受限 `documents/` ACL 或 `source=cron` 的会话禁止自动提议为 `team` 记忆 | 防止私聊或高权限成员的受限资料经记忆通道间接泄露给无权成员。 |
| D7 | **敏感信息入库拦截**：FC 侧在 `propose` 阶段强制执行密钥/PII 脱敏规则 | API Key / Token / 密码直接拒绝自动提议；手机号等 PII 自动替换并标提示待人工核对。 |
| D8 | **MVP 检索用 PostgreSQL `pg_trgm` GIN 索引**，预留 `embedding vector(1536)` 列 | 阿里云 RDS 全版本原生支持 `pg_trgm`，中文两字词立即可用、零外部 Embedding 依赖；单团队条数超过 ~300–500 条后再平滑启用 `pgvector` 混合检索。 |
| D9 | **去重与演进用逻辑覆盖（`superseded`）+ 双时间字段**，不物理删除 | 旧记忆被更新后置为 `superseded` 并记录 `valid_until` 与 `superseded_by_id`，历史可溯源、可一键撤销恢复，且 `recall` 只查 `status='active'` 不出现新旧打架。 |
| D10 | **MVP 不做每晚全量扫聊天的夜间 Dreaming**；Phase 2 做「库内整理型 Dreaming」 | 全量扫聊天存在隐私雷区、Token 昂贵、审稿疲劳；Phase 2 只整理已入库的同分区记忆（增量 ≥ 5 条或每周一次），产出 3–5 项整理建议单供人工确认。 |
| D11 | **透明与防刷屏**：仅对显式 `memory_search` 命中的条目展示「团队记忆 · N」胶囊；常驻 Core Memory 折叠在元信息/Popover 底部 | 避免每条回复都挂着 10 条常驻规则导致线程视觉噪音，同时保证任意时刻都可查、可一键纠错。 |
| D12 | **严格遵守 Editorial Calm 视觉克制**：记忆相关 UI（确认卡、胶囊、管理列）**不使用 coral** | `AGENTS.md §1` 规定每帧 coral 最多 2 处；主确认按钮用 `--foreground` 深墨色，其余用 `--paper / --panel / --border`。 |

---

## 4. 数据模型（Supabase `amux` Schema）

仅新增 2 张核心表（后续迁移文件落 `services/supabase/migrations/`，同步补齐 pgTAP 权限测试）：

### 4.1 `amux.team_memories`（正式记忆主表）

```sql
CREATE TABLE amux.team_memories (
  id                     uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  team_id                uuid NOT NULL REFERENCES amux.teams(id) ON DELETE CASCADE,
  scope                  text NOT NULL CHECK (scope IN ('team', 'personal', 'role')),
  -- team: NULL; personal: owner actor_id; role: org role_id (预留对齐 #2684)
  scope_target_id        uuid NULL,
  category               text NOT NULL CHECK (category IN ('rule', 'glossary', 'context', 'pitfall', 'preference')),
  content                text NOT NULL CHECK (char_length(content) BETWEEN 6 AND 500),
  status                 text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'superseded', 'archived')),
  pinned                 boolean NOT NULL DEFAULT false,

  -- 时间与演进链
  valid_from             timestamptz NOT NULL DEFAULT now(),
  valid_until            timestamptz NULL,
  superseded_by_id       uuid NULL REFERENCES amux.team_memories(id) ON DELETE SET NULL,

  -- 溯源与审计
  source_session_id      uuid NULL REFERENCES amux.sessions(id) ON DELETE SET NULL,
  source_message_id      uuid NULL,
  evidence_quote         text NULL,
  proposed_by_actor_id   uuid NOT NULL REFERENCES amux.actors(id),
  confirmed_by_actor_id  uuid NULL REFERENCES amux.actors(id),

  -- 使用度统计（供 Core 排序与 Phase 2 衰减分析）
  hit_count              integer NOT NULL DEFAULT 0,
  last_used_at           timestamptz NULL,

  -- 预留语义检索列（MVP 可为 NULL，达规模后平滑启用 pgvector）
  embedding              vector(1536) NULL,

  created_at             timestamptz NOT NULL DEFAULT now(),
  updated_at             timestamptz NOT NULL DEFAULT now()
);

-- 常用过滤与排序索引
CREATE INDEX idx_team_memories_active_scope
  ON amux.team_memories (team_id, scope, scope_target_id, pinned DESC, hit_count DESC)
  WHERE status = 'active';

-- 中文关键词与相似查重索引（pg_trgm）
CREATE EXTENSION IF NOT EXISTS pg_trgm;
CREATE INDEX idx_team_memories_content_trgm
  ON amux.team_memories USING gin (content gin_trgm_ops)
  WHERE status = 'active';
```

### 4.2 `amux.team_memory_candidates`（待确认候选表）

```sql
CREATE TABLE amux.team_memory_candidates (
  id                      uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  team_id                 uuid NOT NULL REFERENCES amux.teams(id) ON DELETE CASCADE,
  session_id              uuid NULL REFERENCES amux.sessions(id) ON DELETE SET NULL,
  message_id              uuid NULL,
  trigger_source          text NOT NULL CHECK (trigger_source IN ('explicit', 'correction_agent', 'correction_feedback', 'manual_message', 'dreaming')),
  scope                   text NOT NULL CHECK (scope IN ('team', 'personal', 'role')),
  scope_target_id         uuid NULL,
  category                text NOT NULL CHECK (category IN ('rule', 'glossary', 'context', 'pitfall', 'preference')),
  content                 text NOT NULL CHECK (char_length(content) BETWEEN 6 AND 500),
  evidence_quote          text NULL,
  confidence              real NULL,
  suggested_supersede_id  uuid NULL REFERENCES amux.team_memories(id) ON DELETE SET NULL,
  redaction_warnings      jsonb NOT NULL DEFAULT '[]'::jsonb,
  status                  text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected', 'expired')),
  proposed_by_actor_id    uuid NOT NULL REFERENCES amux.actors(id),
  reviewed_by_actor_id    uuid NULL REFERENCES amux.actors(id),
  committed_memory_id     uuid NULL REFERENCES amux.team_memories(id) ON DELETE SET NULL,
  expires_at              timestamptz NOT NULL DEFAULT (now() + interval '14 days'),
  created_at              timestamptz NOT NULL DEFAULT now(),
  updated_at              timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX idx_team_memory_candidates_pending
  ON amux.team_memory_candidates (team_id, proposed_by_actor_id, created_at DESC)
  WHERE status = 'pending';
```

### 4.3 RLS 与权限约束

- `scope='team'`：同团队有效成员可读、可编辑/归档；**`confirmed_by_actor_id` 必须为真人成员**（Agent 身份不允许写入 `active` 态团队记忆）。
- `scope='personal'`：仅 `scope_target_id = 当前用户在该团队的 actor_id` 可读写。
- 所有业务读写均通过 FC Cloud API 转发调用者 Bearer Token，严格遵守 `AGENTS.md §7`。

---

## 5. FC Cloud API 契约（OpenAPI `/v1/teams/:teamId/memories*`）

按 [services/fc/src/lib/routes/index.ts](file:///Volumes/openbeta/workspace/teamclaw-worktrees/task/issue/services/fc/src/lib/routes/index.ts) 约定，新建 `services/fc/src/lib/routes/memories.ts`，且**必须在 `registerWorkspaces(router)` 之前注册**。同步更新 `docs/openapi/teamclu-api.v1.yaml` 与 `repository-contract.ts`。

### 5.1 端点一览

| 分组 | Method & Path | 调用方 | 核心行为与鉴权 |
| --- | --- | --- | --- |
| **沉淀** | `POST /v1/teams/:teamId/memories/propose` | Agent（`memory_propose`）/ 消息快捷动作 | 过脱敏拦截 + `pg_trgm` 查 Top-3 相似现存记忆；若高度重复返回 `{ action: "noop", matchedMemoryId }`；若冲突带回 `suggestedSupersede`；`scope=team` 强制落 `candidate`，`scope=personal` 可按用户偏好直接生效。 |
| **沉淀** | `GET /v1/teams/:teamId/memories/candidates` | Desktop UI | 查询当前用户可见的 `pending` 候选（支持 `?sessionId=...`），含关联的 `suggestedSupersede` 原文用于渲染旧→新 diff。 |
| **沉淀** | `POST /v1/teams/:teamId/memories/candidates/:candidateId/approve` | **仅真人令牌**（Agent 返回 `403`） | 事务内写入 `team_memories`；若传 `supersedeMemoryId`，同步将旧条置 `superseded` + `valid_until=now()` + `superseded_by_id`；标记候选为 `approved`。 |
| **沉淀** | `POST /v1/teams/:teamId/memories/candidates/:candidateId/reject` | 真人令牌 | 标记候选为 `rejected`（用于会话内退避计数）。 |
| **消费** | `GET /v1/teams/:teamId/memories/core` | `amuxd`（`session-prompt`） | 返回当前成员可见的 Core Memory 渲染文本与条目清单（支持 `?maxTokens=1500&includePersonal=true`、`If-None-Match` / `ETag`）。按「`pinned=true` 优先 → 高频 `rule/glossary` → 最近更新」拼装并在预算内截断。 |
| **消费** | `POST /v1/teams/:teamId/memories/recall` | `teamclu-introspect`（`memory_search`） | 接收 `{ sessionId, query, categories?, limit?, maxTokens? }`。**不信任客户端传 `actorIds`**，由 FC 查会话人类参与者：单人会话可查 `team + 本人 personal`；多人会话仅查 `team`；`source=cron` 仅查 `team`（或按策略拒绝）。 |
| **消费** | `POST /v1/teams/:teamId/memories/citations` | `amuxd`（`turn_aggregator`） | 异步上报 `{ sessionId, messageId, memoryIds }`，批量递增 `hit_count`、刷新 `last_used_at`。 |
| **管理** | `GET /v1/teams/:teamId/memories` | Desktop 管理面板 | 分页列表与搜索（`scope`, `category`, `status`, `pinned`, `q`, `cursor`, `limit`），同时返回当前团队 Core Memory 的 `pinnedTokenUsage / tokenBudget`。 |
| **管理** | `GET /v1/teams/:teamId/memories/:memoryId` | Desktop 详情 / Popover | 返回单条记忆详情、溯源信息、历史替代链（`replaces` / `supersededBy`）。 |
| **管理** | `PATCH /v1/teams/:teamId/memories/:memoryId` | 真人令牌 | 编辑正文、修改分类/作用域、切换 `pinned`、或从 `archived` 恢复（变更后更新团队 Core `ETag`）。 |
| **管理** | `DELETE /v1/teams/:teamId/memories/:memoryId` | 真人令牌 | 软归档（`status='archived'`），下一轮 `recall` 与 `core` 立即可见失效。 |

---

## 6. 日常沉淀与「纠偏自动提炼」机制

核心原则：**宁可漏提 20%，绝不乱弹低信噪比垃圾卡。** 通过「3 条触发通道 + 3 级漏斗」实现极低 Token 成本和高准确率：

### 6.1 三条触发通道

1. **T1 · 显式指令（MVP 必做，0 额外 Token）**：用户在对话中说「记住：…」「以后都按这个口径来」「记到团队记忆」→ 当前会话 Agent 直接调 `memory_propose`。
2. **T2 · 主 Agent 纠偏自省（MVP 必做，0 额外 Token）**：在 `session-prompt` 中加入精简指令——当用户明确纠正了团队口径、术语、流程、分工或长期协作偏好（而非一次性局部改稿）时，主 Agent 在按新口径完成本轮回复的同时，顺手调用一次 `memory_propose`。
3. **T3 · 👎 反馈与旁路兜底（Phase 1.5 可选）**：用户对 Agent 回复点 👎 并填写原因，或用户消息命中强纠偏词但主 Agent 未调 `memory_propose` 时，由轻模型异步提炼（复用 `session-knowledge-llm.ts` 的 `teamModelConfig` 链路）。

### 6.2 三级漏斗（过滤 → 准入 → 防打扰冷却）

```text
用户消息 / 纠偏交互
   │
   ▼  L1 零成本规则预筛（仅针对 T3 旁路 & 安全门禁）
   │  • 正向：纠偏/立规词（「不对/以后不要/我们口径是/规定是/别再用…」）或 👎 反馈
   │  • 否决：< 6 字无规则内容、明显一次性局部修改、受限 ACL / cron 会话
   ▼  L2 准入闸门（FC `propose` 统一强制执行）
   │  1. reusable === true 且 confidence >= 0.78，正文 12–160 字
   │  2. 脱离上下文自洽（禁止“刚才那个/这份表”等未解析指代词）
   │  3. 敏感信息拦截（密钥/Token 直接拒绝；手机号等 PII 自动脱敏标黄）
   │  4. 相似去重与冲突检测（高相似同义 → noop 丢弃；同主题新口径 → 标 suggestedSupersedeId）
   ▼  L3 冷却与分级展示
      • 频率硬上限：同会话自动提炼 10 分钟内最多 1 次，单会话最多 3 条 pending
      • 退避机制：同会话连续 2 次点「忽略」，本会话暂停自动纠偏提炼
      • 展示策略：T1/T2 → 当前回复下方 1 秒内联确认卡；T3/企微群 → 静默进「待确认 · N」
```

---

## 7. 分层召回与运行时接入（`amuxd` + `teamclu-introspect` + `pi-extension`）

### 7.1 L0：常驻 Core Memory 注入（零延迟 + 离线兜底）

- **拼装规则（FC `GET /memories/core`）**：优先收入 `pinned = true` 条目，余量按 `rule / glossary` 高命中条目补齐，总长度硬上限 **1500 tokens**（约 2000–2500 中文字符）。
- **本地缓存与刷新**：`amuxd` 将 Core Memory 缓存至 `~/.amuxd/teams/<teamId>/state/team-memory-core.json`（含 `etag`）；在会话启动、收到团队记忆变更 MQTT 通知、或每隔 5 分钟按 `If-None-Match` 轻量刷新；离线时直接读本地缓存。
- **Prompt 注入**：通过 `amuxd` 现有的 `/internal/runtime-context/session-prompt`（[teamclu.ts](file:///Volumes/openbeta/workspace/teamclaw-worktrees/task/issue/apps/daemon/assets/pi-extension/teamclu.ts#L456) 的 `fetchSessionPromptAppend`）追加：
  - 一段极简指令（说明团队记忆与 Wiki 的冲突优先级：正式 Wiki/文档 > 团队记忆；遇到长尾团队背景/分工/历史踩坑时调用 `memory_search`；收到明确纠偏或「记住」时调用 `memory_propose`）；
  - 当团队 Core Memory 非空时，附上 `<team-core-memory>` 精简清单。

### 7.2 L1：按需检索与提议工具（`teamclu-introspect`）

在 `teamclu-introspect` 注册两个新工具，并加入 `SESSION_SCOPED_TOOLS`（自动注入当前 `session_id`）：

- **`memory_search({ session_id, query, categories?, limit? })`** → 调 FC `POST /v1/teams/:teamId/memories/recall`，返回最多 8 条相关记忆片段（含 `memoryId`、`category`、`content`、`scope`、`updatedAt`）。
- **`memory_propose({ session_id, content, category, scope?, evidenceQuote?, confidence? })`** → 调 FC `POST /v1/teams/:teamId/memories/propose`，返回 `candidateId` 或 `noop`，并由桌面端经 MQTT / 实时状态流在当前回复下方渲染 1 秒确认卡。

### 7.3 引用回写（`turn_aggregator`）

沿用 [knowledge-retrieval-p0-design.md](file:///Volumes/openbeta/workspace/teamclaw-worktrees/task/issue/docs/specs/2026-09-17-knowledge-retrieval-p0-design.md#L63) 的宿主收集模式（不靠模型自己抄引用）：
- `turn_aggregator` 收集本轮成功的 `memory_search` 命中 ID 及生效的 Core Revision，写入 `agent_reply.metadata.memory`：
  ```json
  {
    "memory": {
      "coreRevision": "etag_20261230_01",
      "coreCount": 6,
      "citations": [
        { "memoryId": "uuid-1", "category": "glossary", "scope": "team", "snippet": "…" }
      ]
    }
  }
  ```
- 同时异步调 `POST /v1/teams/:teamId/memories/citations` 更新 `hit_count` / `last_used_at`（失败忽略，不阻塞回合结束）。

---

## 8. UI / 交互设计（遵循 Editorial Calm 规范）

所有记忆 UI 严格使用 `--paper`、`--panel`、`--background`、`--border`、`--foreground`、`--muted-foreground`、`--faint`，**不使用 coral**。

### 8.1 触点 1：会话内「1 秒确认卡」（33px gutter 对齐）

- **新增态**：展示 `[记忆建议 · 分类]`、作用域切换（`全团队 ▾` / `仅自己`）、点击可原地编辑的正文、底栏 `☐ 置顶为常驻规则` + `忽略` + 深墨色 `写入团队记忆`。
- **冲突更新态**（当 `suggestedSupersede` 存在时）：上方 `text-faint` 删除线展示旧记忆，下方 `text-foreground` 展示新记忆，底栏提供 `忽略` / `另存新条` / 深墨色 `覆盖更新`。
- **确认后收敛**：写入成功后原地坍缩为一行 `text-[12px] text-faint` 回执：`已写入团队记忆 · 口径  查看 · 撤销`（5 秒内一键撤销）。

### 8.2 触点 2：单条消息悬停操作「记入记忆」

- 在 `ChatMessage.tsx` 消息悬停操作栏（复制、引用、👍/👎 旁）增加轻量图标按钮 `记入记忆`（`MessageActionIconButton`）。
- 点击后以当前消息 + 前一条上下文快速提炼，原地展开「1 秒确认卡」（提炼失败时将消息精简文本填入可编辑框兜底）。

### 8.3 触点 3：Agent 回复下方「团队记忆 · N」安静胶囊与一键纠错

- **防刷屏策略**：
  - 本轮显式 `memory_search` 有命中 → 在 33px gutter 下方（与知识库「参考来源」同排）显示胶囊 `团队记忆 · N`；
  - 仅受常驻 Core Memory 影响 → 不展示大卡片，仅在回复元信息栏低调提供入口查看。
- **点击胶囊 Popover**：列出本次召回条目、分类、来源会话跳转链接，每条支持 3 个即时动作：**`编辑`** / **`标记过时`** / **`升级为知识库`**；底部折叠一行 `另有 M 条常驻团队规则生效 ▸`。

### 8.4 触点 4：团队记忆管理面（融入「团队共享」三段切页）

- 扩展 `TeamShareListColumn.tsx` 顶部分段切页为 **`资料库 | 知识库 | 记忆`**，不增加新一级导航。
- 列表列顶部结构：
  1. 搜索框 + 作用域筛选（`全部 / 团队 / 仅自己`）+ `+ 新建`；
  2. **`待确认 · N`** 条（复用 `KnowledgeInboxStrip.tsx` 样式，点开可 30 秒批量 1 键确认/忽略）；
  3. **`常驻核心 · N` + `820 / 1500 tok`（mono faint 预算条）**，超预算时温和提示取消不常用置顶；
  4. 按分类分组（规则 / 口径 / 背景 / 踩坑 / 偏好）。
- 点击条目在右侧打开 Native Tab（`team-memory:<id>`）：支持正文/分类/作用域编辑、置顶开关、溯源会话跳转、近 30 天命中次数、历史覆盖链（`曾替代：...`）查看/恢复，以及 `归档` / `升级为知识库草稿`。

### 8.5 触点 5：企微等外部通道的最小闭环

- **显式“记住：…”**：Agent 在企微回复提炼后的一句话，引导「回复 **确认** 写入团队记忆，回复 **忽略** 取消」（10 分钟有效，同时进入桌面端 `待确认 · N`）。
- **企微群聊自动纠偏**：仅静默写入桌面端 `待确认 · N`，绝不在群内主动插话打扰。

---

## 9. 记忆演进与 Phase 2「库内整理型 Dreaming」

区分两种 Dreaming：
- **不做「全量扫聊天夜间打捞」**：隐私越权风险高、Token 成本不可控、早起大堆低信噪比候选导致审稿疲劳。
- **Phase 2 做「库内整理型 Dreaming」**（单团队活跃记忆突破 ~50 条后启用）：
  - **范围**：只扫描已入库的同分区 `amux.team_memories`（`team` 与 `personal` 严格独立跑，绝不碰原始聊天记录）。
  - **触发条件**：距上次整理新增/修改记忆 ≥ 5 条，或满 7 天（如周日 02:00），无变化不空跑；单团队一次整理仅需 1 次 LLM 调用。
  - **五项整理能力**：合并重复碎片、巡检新旧矛盾、识别已过期/长期 0 命中条目建议归档、给逼近 1500 tokens 的常驻 Core 提出降级/升格建议、同主题攒够 5+ 条时建议打包升级为知识库文档。
  - **治理边界**：清理 14 天过期 `pending` 候选等无损保洁自动执行；任何涉及改写/合并/归档 `active` 团队记忆的动作，统一汇总为 3–5 项的「本周记忆整理建议单」挂在 `待确认` 顶部，人工 10 秒勾选应用（保留 `superseded` 历史可撤销）。

---

## 10. 落地切片、工程成本与验收标准

### 10.1 MVP 切片（预计 2–3 周完成闭环）

| 切片 | 范围 | 预计工期 | 交付物 |
| --- | --- | --- | --- |
| **Slice 1：数据与 Cloud API** | `services/supabase` + `services/fc` + OpenAPI | 4–5 天 | 2 张表迁移 SQL + pgTAP；`routes/memories.ts` 全部端点；脱敏护栏；`pg_trgm` 查重与检索；契约与权限单测。 |
| **Slice 2：Daemon 与 Runtime** | `apps/daemon` + `teamclu-introspect` + `pi-extension` | 4–5 天 | `amuxd` Core Memory 本地缓存 + `ETag` 刷新 + `session-prompt` 注入；`memory_search` / `memory_propose` 工具；`turn_aggregator` 引用 metadata 与异步 `hit_count`。 |
| **Slice 3：Desktop UI 与通道闭环** | `packages/app` + 企微文本确认 | 5–6 天 | 会话内 1 秒确认卡（新增/冲突更新/坍缩撤销）；消息「记入记忆」按钮；回复下方「团队记忆 · N」胶囊与纠错 Popover；`TeamShareListColumn`「记忆」切页 + `待确认` + 预算条 + 详情 Tab。 |

### 10.2 MVP 上线验收清单

1. **显式沉淀闭环**：在会话中说「记住：…」，Agent 调 `memory_propose` 出现 1 秒确认卡；点击确认前其他成员查不到，点击确认后立即生效。
2. **纠偏自省闭环**：用户纠正 Agent 的团队口径，Agent 在完成新口径回复的同时提出 1 条自洽、脱敏后的候选记忆；同一会话不会因闲聊反复弹卡（受 10 分钟/3 条上限与连续忽略退避保护）。
3. **冲突覆盖不打架**：针对已有口径提出新口径，确认卡展示旧→新对比；点击「覆盖更新」后旧条标 `superseded`，下次检索只返回新口径，历史可查可恢复。
4. **常驻 Core 零操作生效**：置顶记忆写入后，团队另一成员新开会话无需显式提及，Agent 自动遵守该规则；断网离线时 `amuxd` 本地缓存仍可生效。
5. **按需检索与透明纠错**：问及未置顶的团队踩坑/背景，Agent 调 `memory_search` 命中并在回复下方显示「团队记忆 · N」；点开标记过时后，下一轮不再命中。
6. **权限与安全红线**：
   - Agent 令牌直接调用 `candidates/:id/approve` 返回 `403`；
   - 多人会话调用 `memory_search` 绝不返回任何成员的 `personal` 记忆；
   - 包含 API Key / Bearer Token 的文本被自动拦截，无法沉淀进共享记忆；
   - 读过受限 `documents/` ACL 的会话不自动提议 `team` 记忆。
7. **向上打通知识库**：在记忆 Popover 或详情页点击「升级为知识库草稿」，成功进入 Knowledge Inbox 并打开审稿页。
8. **视觉克制**：记忆确认卡、胶囊、管理列无滥用 coral，完整符合 Editorial Calm 规范。
