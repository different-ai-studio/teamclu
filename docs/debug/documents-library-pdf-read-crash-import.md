# 资料库问题排查 — PDF 读不到 / 阅读页崩溃退出 / 右键添加失败 / 原生进程 0xe0000008 崩溃

**报告人:** fsle00（实测）+ 楚轩AI（排查）
**版本:** TeamClu 桌面端 v0.4.1-beta.131（Windows，WebView2）
**调查日期:** 2026-12-01
**关联分支:** `fix/documents-external-drop-fs-scope`

三个问题都发生在「文档 → 资料库」。排查后：**问题 2、3 根因明确并已修复；问题 1 读取链路本身健全，需补充现场信息进一步定位。** 另新增**问题 4**：原生 Rust 进程 panic（0xe0000008）崩溃弹框，与资料库渲染崩溃不同源，待 Sentry 堆栈定位。

---

## 问题 1：点击资料库，无法读取 PDF 文件

**现象:** 在资料库点开一个 PDF，读不出来。

**读取链路（已核对，本身健全）:**
- 点击文件 → `FileTree.openTreeFile`：若文件是"仅列出未下载"（资料库惰性下载），先 `handleDownload` 拉取，再 `selectFile`。
- `selectFile`（`stores/workspace.ts`）对 PDF 走 `read_workspace_binary_file`（自研 Rust 命令，**非 plugin-fs，不受文件 scope 限制**），base64 返回 → `data:application/pdf;base64,…`。
- 限制：单文件 25 MiB（`MAX_WORKSPACE_FILE_BYTES`）；超限会报 "too large to open"。
- `PDFViewer` 用 react-pdf 渲染；pdf.js API/worker 版本一致性有测试守护（`pdfjs-worker-version.test.ts`，当前通过）。

**最可能的两个原因（待现场佐证）:**
1. **惰性下载失败**：该 PDF 是队友上传、本机"仅列出未下载"。点击触发按需下载，若下载失败（网络/权限/presigned 链接），就没有可读取的本地文件。此时应有"下载失败"toast。
2. **渲染即崩溃**：PDF 打开后 `PDFViewer` 一次性渲染全部页导致 WebView2 崩溃（见问题 2），表现为"读不到/闪退"。

**需要补充:** 具体的报错文案（是"下载失败"、"Error loading file: …"、"Failed to load PDF"，还是直接闪退？）、是哪个 PDF、多大、是否队友上传。据此可二选一定位。

**状态:** 读取代码无明显缺陷；待补充现场信息。若属原因 2，则随问题 2 的修复一并解决。

---

## 问题 2：在读取页面停留久了，TeamClu 自动退出（崩溃）

**现象:** 打开资料库文档阅读页，停留一段时间后整个 App 自动退出。

**根因（已定位）:** `PDFViewer.tsx` 一次性挂载**全部页**：
```tsx
Array.from({ length: numPages }, …).map(pageNumber => <Page … />)
```
每个 `<Page>` = 一张 canvas + 文本层 + 注释层。页数多/图多的 PDF 会持续吃显存/内存，最终 **WebView2 渲染进程 OOM 崩溃**，宿主 App 随之退出。

**证据:** 本机崩溃转储与报告时间吻合：
`%LOCALAPPDATA%/com.teamclu.app/EBWebView/Crashpad/reports/2dea3950-….dmp`（2026-12-01 14:22，约 59 MB）。

**修复（已实现 + 测试）:** 改为**页窗口化渲染**——只挂载视口附近的页（当前页 −1 … +3，至多 5 页），其余页用"按首页实测尺寸撑高的占位块"代替，滚动条与翻页导航行为不变。内存占用与总页数无关。
- 代码：`packages/app/src/components/viewers/PDFViewer.tsx`
- 测试：`viewers/__tests__/PDFViewer-windowing.test.tsx`（100 页只挂载窗口内 ≤5 页；其余为占位）

**状态:** ✅ 已修复（待随版本发布验证大 PDF 长时阅读不再崩溃）。

---

## 问题 3：在文件夹里右键"添加文件"，添加失败

**现象:** 资料库文件夹右键 → 添加/导入本地文件 → 失败。

**根因（已定位，与「+」上传读不到同族）:** 该菜单走 `FileTree.handleImportLocal`：
```
safeOpenDialog(选文件) → copyItem(源, 目标)
```
`copyItem` 用 **tauri-plugin-fs** 读源文件。beta.131 的自研 `safe_open_dialog` 只返回路径、**漏了官方 dialog 插件"选中即给 plugin-fs scope 授权"的副作用**（SEC-2 收窄后）。于是从桌面/下载等白名单外目录选的文件读不了 → 复制失败 → "N item(s) could not be added"。

**修复:** 与「+」上传同一个修复——`safe_open_dialog`/`safe_save_dialog` 选中后按官方插件语义补授权。
- 提交：`841c5e15` `fix(desktop): grant plugin-fs scope for paths picked in the safe dialogs`

**状态:** ✅ 已修复（随该提交，待发布）。

---

## 同族 bug 汇总（文件 scope 未授权）

根因统一：凡绕过官方 dialog 插件 / 直接读磁盘路径的入口，都需手动 `allow_fs_scope_dirs` 扩权。本分支已补齐：

| 入口 | 现象 | 提交 |
|---|---|---|
| 拖文件进文件树/资料库 | 复制文件失败 | `a65b6a2b` |
| 会话「+」选文件 / 右键添加文件 / 保存类 | 读不到 / 添加失败 | `841c5e15` |
| 拖文件到聊天输入框 / 资源管理器复制→粘贴 | 读不到 / 粘贴失败 | `6d1ff2c5` |
| 资料库阅读页崩溃（独立根因：全页渲染 OOM） | 自动退出 | 本次（PDFViewer 窗口化） |

## 验证建议（发布后）
1. 大 PDF（≥50 页或含大量图）在资料库打开并停留/滚动 10 分钟，App 不退出。
2. 桌面/下载目录的 PDF：会话「+」上传、资料库右键添加，均成功。
3. 队友上传、本机未下载的 PDF：点击能按需下载并打开（若仍失败，按问题 1 收集报错文案）。

---

## 问题 4（新增）：原生进程崩溃弹框「未知的软件异常 (0xe0000008)」

**现象:** 使用中弹出 Windows 弹框 `teamclu.exe - 应用程序错误：应用程序发生异常 未知的软件异常 (0xe0000008)，位置为 0x00007FF87280A839`，点确定后 App 关闭。截图来自客户会话（陆钰文Sky / weigan / 邓美玲）。

**异常码含义:** `0xE0000008` 是 **Rust panic 在 Windows 上的 SEH 异常码**（`EXCEPTION_RUST_PANIC`）。即 **teamclu.exe 原生 Rust 进程里有一个未被捕获的 panic**，冒泡成 Windows 未处理异常弹框。

**与问题 2 的区别（重要）:**
- 问题 2 是 **WebView2 渲染进程** OOM 崩溃（转储在 `EBWebView/Crashpad/reports/`，无此弹框，App 静默退出）。
- 问题 4 是 **Rust 宿主进程** panic（有此 Windows 弹框，异常码 0xe0000008）。两者根因不同，不能混为一谈。

**已有上报通道:** `main.rs` 用 `sentry::init` 初始化（production 启用默认 panic 集成），Rust panic 会带堆栈上报 Sentry（release=beta.131，已按 SEC-4 脱敏）。**定位 exact panic 位置需要这条 Sentry 事件的堆栈**，本机日志在崩溃处直接中断（未 flush），无 WER 报告、无原生转储。

**当前证据缺口:** 截图是客户机，本机无对应堆栈/转储。无法仅凭异常码确定是哪一行 panic。

**下一步（需技术/客户配合）:**
1. 从 Sentry 按 release `0.4.1-beta.131` + 异常码 `0xE0000008` 拉该事件的堆栈（最快）。
2. 或请客户复现时保留 `%LOCALAPPDATA%/com.teamclu.app/logs/TeamClu.log` 与 Windows WER 报告（`%LOCALAPPDATA%/Microsoft/Windows/WER`）。
3. 拿到堆栈后再定位具体 panic 点并修复。

**状态:** ⚠️ 已记录；确认为原生 Rust panic（非 PDF 渲染崩溃），待 Sentry 堆栈定位。