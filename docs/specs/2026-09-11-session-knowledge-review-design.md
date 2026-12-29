# 会话结论审稿后写入知识库

- **Date**: 2026-09-11
- **Status**: APPROVED — slices 1–3 landed (`propose`/`publish`, review tab, header button). Slice 4 (block agent writes to `team-knowledge/`) is not in yet
- **Scope**: Desktop + amuxd。会话里整理结论 → 本机审稿 → 确认后写入团队 `knowledge/` vault
- **Non-scope**: 全员审批、每日自动打捞、「等待我」、iOS / Expo 写入、Ideas 打通、复用冲突解决页
- **Related**: ADR-0008、`docs/plans/2026-08-31-team-knowledge-base-program.md`、`docs/architecture/obsidian-compatible-knowledge.md`、`docs/specs/2026-09-01-team-sync-two-roots-design.md`、`apps/daemon/src/daemon/server/knowledge.rs`

> **2026-12-27 更新**：会话结论改为存进资料库，不再写成知识库手写页。2026-11 起智能体以 Wiki 为准，而 Wiki 只从 `documents/` 编译，写在 `knowledge/` 的结论既进不了 Wiki，又会被 Wiki 压过。
>
> - 审稿页的默认落点是 `documents/会话结论/<标题>.md`，必须在资料库的某个文件夹里。之后由「维护 Wiki」编译发布。
> - `publish` 按路径分流：以 `documents/` 开头的写资料库，其余写 vault。从资料文件整理出的草稿（`source: document`）始终写 vault，行为不变。
> - 同名文件只在云端、没下载到本机时拒绝写入（`not_downloaded`），避免盖掉同事的文件。
> - 「会话结论」没被选为 Wiki 来源时，维护卡片会提醒管理员勾选。
> - 改动之前写进 `knowledge/` 的页面不迁移。
>
> 下文关于「写入 vault」的描述，对会话结论以这里为准。

---

## 0. 一句话

Agent 只能起草。人改完、选好路径、点写入，这篇东西才进入知识库。确认前 vault / Obsidian / 同步 / RAG 都看不见它。

## 1. 为什么现有 salvage 不够

`knowledge_salvage` 把草稿写到 `knowledge/00-salvage/`。那是同步前缀里的正式路径，一落盘就进团队 vault。聊天是过程，知识库是共识（ADR-0008）；未审摘要不能当共识。

`00-salvage/` 继续留给已经写进去的历史文件，**不再作为这条产品路径的草稿篮**。

## 2. 决策

| # | 决定 | 理由 |
|---|---|---|
| D1 | 审稿人是作者本人，在本机完成 | 一 user 一 team 一台 Desktop；不是全员审批 |
| D2 | 草稿放 `teams/<id>/state/knowledge-inbox/` | `state/` 本来就不进同步 |
| D3 | 确认后走现有写磁盘 + fs watcher | 和知识库里手建页同一条路 |
| D4 | 会话 agent 只暴露 `propose`，不暴露 `write` / `salvage` / `publish` | 否则审稿是摆设 |
| D5 | 普通 `write`/`edit` 落到 `team-knowledge/**` 必须拒绝或改写成 propose | 只靠 prompt 挡不住 |
| D6 | 不做 Ideas / 冲突解决复用 | 存储模型和语义都错 |

## 3. 信息流

```
会话（顶栏「整理到知识库」或对 agent 说「存知识库」）
        │
        ▼
   knowledge_propose → state/knowledge-inbox/<id>.json
        │
        ▼
   审稿 native tab（勾选提炼建议 / 改标题 / 正文 / 落点）
        │
        ├── 丢弃 → 删 candidate
        ├── 稍后 → 留在 inbox；知识库列「待写入 · N」
        └── 写入 → knowledge_publish → knowledge/<path>.md → 打开编辑器
```

## 4. Candidate

```ts
type KnowledgeCandidate = {
  id: string
  teamId: string
  sessionId: string
  title: string
  body: string
  suggestedPath: string     // vault 相对，可空
  summary?: string          // 一句话共识
  suggestions?: Array<{     // 提炼条目；审稿页勾选后重写正文
    id: string
    kind: "decision" | "fact" | "followup"
    text: string
  }>
  source: "session-header" | "agent-propose" | "message" | "unknown"
  createdAt: string         // ISO-8601
  status: "pending" | "published" | "discarded"
  publishedPath?: string
}
```

写入 vault 时由 publish 盖 frontmatter（正文以 `---` 开头则整页原样写入的规则不用于这条路径；publish 自己拼页）：

```yaml
---
type: page
source: session
session-id: <sessionId>
reviewed: YYYY-MM-DD
---
```

## 5. Daemon 动作

控制套接字仍是 `{ "cmd": "knowledge", "action": ... }`。

| action | 谁可调 | 写 vault？ |
|---|---|---|
| `propose` | 会话 agent + 桌面 | 否 |
| `inbox_list` / `inbox_get` / `inbox_discard` | 桌面 | 否 |
| `publish` | **仅桌面审稿页** | 是 |
| `search` | 会话 agent（只读，已有） | 否 |
| `write` / `create` / `salvage` | 会话里不暴露 | salvage 历史行为不变，不当产品入口 |

`publish` 规则：路径锁在 vault 内；无扩展名补 `.md`；目标已存在且 `overwrite != true` 则拒绝；成功后 candidate 标 `published`。

## 6. UI（后续切片）

- 会话顶栏，和「导出完整会话记录」并排：「整理到知识库」
- 新 native tab `knowledge-review:<id>`：来源会话、标题、知识库路径、**提炼建议勾选**、由建议组成的 Markdown 正文、写入 / 稍后 / 丢弃
- 顶栏入口必须提炼（结论 / 要点 / 后续），**禁止把聊天全文写入草稿**
- 知识库第二列「待写入 · N」
- 不在文件树里画草稿

## 7. 切片

1. inbox + `propose` / `inbox_*` / `publish` ——确认前 vault 无新文件
2. 审稿 tab + 「待写入」
3. 会话顶栏入口（本机提炼建议，不是全文；有团队模型时走 chat/completions，失败回退启发式）
4. 接上 `knowledge_propose`，并拦住对 `team-knowledge/` 的 write

## 8. 验收

- propose 之后 `knowledge/` 下没有新文件，其他成员同步不到
- publish 后指定路径出现带 `session-id` + `reviewed` 的 `.md`
- 目标已存在且未覆盖 → 不写
- discard / 稍后 → vault 无变化
- 顶栏「整理到知识库」的草稿正文不含聊天全文，审稿页能勾选提炼建议
- agent 对 `team-knowledge/foo.md` 调用 write → 失败或变成 propose（切片 4）
