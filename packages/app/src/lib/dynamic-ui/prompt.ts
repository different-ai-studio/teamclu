import { getCatalogPrompt } from "@/lib/dynamic-ui/catalog"

/**
 * Prompt construction for AI-driven UI generation.
 *
 * Kept apart from `generator.ts` on purpose: the prompt embeds the component
 * catalog, whose build pulls in zod and json-render's schema helpers. The chat
 * renderer only needs `extractUITreeFromResponse` / `parseDynamicUISegments`,
 * and must not drag the catalog into the startup chunk with it.
 */

/**
 * 生成发送给 AI 的 UI 生成提示词（`@json-render/core` 0.24 规范）。
 */
export function buildUIGenerationPrompt(userRequest: string): string {
  return `你是一个 UI 生成助手。请根据用户需求生成一个 TeamClu 动态 UI（json-render 0.24 Spec）。

## 可用组件目录

${getCatalogPrompt()}

## 输出格式

可在正文说明后内联输出一个 \`\`\`ui 代码块（支持标准 JSON Spec、JSONL Patch 或更省 Token 的 YAML 1.2）：

\`\`\`ui
{
  "root": "card",
  "state": {},
  "elements": {
    "card": {
      "type": "Card",
      "props": { "title": "标题" },
      "children": ["content"]
    }
  }
}
\`\`\`

如果团队已存在对应声明式业务模板（例如 \`crm/customer-detail\`），优先直接调用模板：

\`\`\`ui
{
  "template": "crm/customer-detail",
  "state": { "customerName": "示例客户" },
  "summary": "示例客户关键信息摘要"
}
\`\`\`

## 重要规则

1. 只使用目录中定义的组件类型与合法 props
2. 优先使用 MetricCard、KpiGrid、KeyValueGrid、DataTable、Chart、Tabs、Callout、ActionBar 与 AppEntryCard
3. 按钮/表单需要用户反馈时，使用 ActionBar 或 on.press 触发 sendToChat / submit / patchState
4. 涉及自建应用重交互页面时，输出零 iframe 的 AppEntryCard，并务必填写 summary

## 用户需求

${userRequest}
`
}
