# 资料库全文检索（P0）

- **Date**: 2026-12-22
- **Status**: 实现中
- **Scope**: 桌面端资料库（`documents/`）按文件名和正文检索；daemon 本机索引；惰性未下载文件；目录 ACL 视图。
- **Non-scope**: 把 `documents/` 纳入 Agent RAG / `knowledge_search`、云端检索服务、OCR、iOS / Expo 检索 UI。
- **Related**: `docs/specs/2026-09-01-team-sync-two-roots-design.md` D5、`docs/specs/2026-09-01-lazy-documents-design.md`、`docs/specs/2026-10-14-document-library-role-access-design.md`、`docs/specs/2026-09-17-knowledge-retrieval-p0-design.md` D5

## 0. 一句话

人在资料库里搜文件名和正文；索引只建在本机 `state/`，只看见这台机器已经能看见的文件。

## 1. 决策

| # | 决定 | 为什么 |
|---|---|---|
| D1 | 检索是资料库 UI 能力，不进入默认 Agent 知识检索 | 两个根的设计要求 documents 若可检索，必须是显式范围，不能混进 knowledge RAG |
| D2 | 索引由 daemon 维护，落在 `teams/<id>/state/documents-index-v1.json` | 同步树会被推给全队；旧知识库 FTS 写进 vault 的教训不能再犯 |
| D3 | 每次搜索先对账磁盘 ∪ `known` 列表 | 对账就是增量更新：新增、修改、重命名、删除、释放本地副本都会在下一次搜索反映出来 |
| D4 | 可见集 = 本机 `documents/` 磁盘文件 ∪ 过滤后的 lazy `known` | 同步层已经不把无权文件放到这台机器上。索引不对 ACL 再做一次云端交集 |
| D5 | 未下载文件只按文件名 / 路径命中，结果标「未下载」 | 为了建索引去拉全文会拆掉惰性下载 |
| D6 | 中文继续用子串匹配，不用 trigram FTS | 知识库检索已经证明两字词（对账、口径）是主路径 |
| D7 | Markdown / 纯文本 / 代码 / JSON / CSV 直接读 UTF-8；docx / xlsx / pptx 抽 XML 文本；PDF 抽文本层 | 扫描件没有文本层时仍可按文件名找到 |

## 2. 接口

`GET /v1/team/documents/search?teamId=&q=&limit=`

返回 `{ results, indexed, query }`。每条结果含 `path`、`name`、`folder`、`snippet`、`matchKind`、`materialized`。

点击结果：已下载则打开；未下载则先走现有 `POST /v1/team/documents/fetch`，再打开。
