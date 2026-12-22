# 资料库回收站与误删恢复

- **Date**: 2026-12-22
- **Status**: IMPLEMENTED
- **Scope**: `documents/` 的删除、恢复、彻底删除、保留期、配额和目录 ACL。知识库 `knowledge/` 仍是原来的 tombstone，不进回收站。
- **Related**: `docs/specs/2026-09-01-lazy-documents-design.md`，`docs/specs/2026-10-14-document-library-role-access-design.md`

## 行为

1. 删除资料库文件或文件夹时，同步层仍然写 tombstone，其它设备照常拿掉这份文件。服务端同时在 `amux.amuxc_document_trash` 记下原路径、删除者、时间和内容哈希。
2. 资料库工具栏打开回收站。列表按 ACL 过滤：看不见的路径不会出现。整个文件夹都被删掉、且下面没有仍存活的文件时，列表收成一个文件夹项。
3. 恢复写回原路径。原路径已被占用时，按资料库已有的 ` copy` 规则改名。缺失的父目录随文件路径一起回来，因为文件夹本来就是路径推出来的。
4. 彻底删除和清空只丢掉恢复记录，tombstone 还在。30 天后列表时自动 purge。
5. 回收站里的字节和文件数仍计入团队同步配额，purge 或过期之后才释放。同一路径被重新上传时，旧的回收站记录作废，避免算两次。
6. 本机没下载的资料库文件不在磁盘上，删除走 `POST /v1/teams/:teamId/documents/trash`，不依赖本地 remove。

## 接口

- `GET /v1/teams/:teamId/documents/trash`
- `POST /v1/teams/:teamId/documents/trash` `{ paths }`
- `POST /v1/teams/:teamId/documents/trash/restore` `{ ids | paths }`
- `POST /v1/teams/:teamId/documents/trash/purge` `{ ids | paths | empty }`
