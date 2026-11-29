# 侧边栏 Markdown 预览样例

用于手动验证内容栏里 `.md` 预览的排版、语法高亮与文本选中复制。

## 基础排版

正文支持 **粗体**、*斜体*、~~删除线~~，以及 `行内代码`。  
混合：**加粗里的 *斜体*** 与 `代码旁的链接`。

[TeamClu 官网](https://teamclu.com) · [相对路径样例](./other-note.md)

---

## 列表

无序：

- 第一项
- 第二项
  - 嵌套 A
  - 嵌套 B
- 第三项

有序：

1. 准备环境
2. 打开侧边预览
3. 选中一段文字复制

任务列表（GFM）：

- [x] 表格能渲染
- [x] 代码块有 Shiki 高亮
- [ ] 本地图片（需在同级 `_assets/` 放置文件）

## 引用与提示

> 这是一段引用。  
> 第二行继续引用，检查左边线与中灰色字色。

## 表格

| 功能     | 旧预览     | 新预览     |
| -------- | ---------- | ---------- |
| 代码高亮 | 无         | Shiki      |
| 表格     | 裸 HTML    | 带边框样式 |
| Mermaid  | 不支持     | 支持       |
| 复制文字 | 常被禁止   | 可选中     |

## 代码块

```typescript
export function greet(name: string): string {
  return `Hello, ${name}`
}

console.log(greet('TeamClu'))
```

```rust
fn main() {
    println!("cargo fmt --check");
}
```

```mermaid
flowchart LR
  A[打开 .md] --> B[侧边预览]
  B --> C{格式 OK?}
  C -->|是| D[复制测试]
  C -->|否| E[反馈问题]
```

无语言标记：

```
┌─────────┐
│ 纯文本  │
│ ASCII   │
└─────────┘
```

## 结尾

若你能选中并复制本段文字，说明 `user-select` 已修复。