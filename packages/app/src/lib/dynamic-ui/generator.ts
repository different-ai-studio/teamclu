import type { Spec } from "@json-render/core"
import { parseDynamicUISegments } from "@/lib/dynamic-ui/streaming"

/**
 * AI 生成的扁平 UI 树（`@json-render/core` 0.24 标准 `Spec`）。
 */
export type UITree = Spec

/**
 * 从 AI 响应中提取第一个有效的 UITree（支持裸 JSON、```json、```ui、JSONL Patch、YAML）。
 */
export function extractUITreeFromResponse(response: string): UITree | null {
  if (!response) return null
  const segments = parseDynamicUISegments(response, false)
  const ui = segments.find((s) => s.kind === "ui" && s.spec !== null)
  return ui && ui.kind === "ui" ? ui.spec : null
}
