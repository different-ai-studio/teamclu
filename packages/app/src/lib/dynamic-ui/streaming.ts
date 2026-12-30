import {
  createSpecStreamCompiler,
  evaluateStaticSpec,
  type Spec,
} from "@json-render/core"
import { createYamlStreamCompiler } from "@json-render/yaml"

interface StaticEvalNodeLike {
  props?: Record<string, unknown>
  children?: StaticEvalNodeLike[]
  slots?: Record<string, StaticEvalNodeLike[]>
}

/**
 * 扁平 UI 树（`@json-render/core` 0.24 的标准 `Spec`）。
 */
export type UITree = Spec

/**
 * 团队声明式组件模板调用载荷（#2815）：
 * Agent 无需重复输出整棵 UI 树，只需传模板 slug + 业务 state + 降级摘要。
 */
export interface TemplateInvocation {
  template: string
  state?: Record<string, unknown>
  summary?: string
  cardId?: string
}

/**
 * 文本与内联动态 UI 混排段落（#2813）。
 */
export type DynamicUISegment =
  | { kind: "text"; content: string }
  | {
      kind: "ui"
      spec: Spec | null
      isComplete: boolean
      elementCount: number
      format: "json" | "jsonl" | "yaml" | "template"
      templateRef?: TemplateInvocation
      cardId?: string
      raw: string
    }

/**
 * 流式 UI 解析状态（向后兼容接口）。
 */
export interface StreamingUIState {
  tree: Spec | null
  isComplete: boolean
  elementCount: number
}

const UI_FENCE_LANGS = new Set(["ui", "spec", "json-render", "yaml-ui", "ui-yaml"])

function isValidSpec(obj: unknown): obj is Spec {
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return false
  const rec = obj as Record<string, unknown>
  return (
    typeof rec.root === "string" &&
    rec.root.length > 0 &&
    typeof rec.elements === "object" &&
    rec.elements !== null &&
    !Array.isArray(rec.elements)
  )
}

function isTemplateInvocation(obj: unknown): obj is TemplateInvocation {
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return false
  const rec = obj as Record<string, unknown>
  return typeof rec.template === "string" && rec.template.trim().length > 0
}

function looksLikeJsonlPatchStream(body: string): boolean {
  const firstLine = body
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find((l) => l.length > 0)
  if (!firstLine || !firstLine.startsWith("{")) return false
  return firstLine.includes('"op"') && firstLine.includes('"path"')
}

function compileJsonlSpec(body: string): { spec: Spec | null; elementCount: number } {
  try {
    const compiler = createSpecStreamCompiler<Spec>({ root: "", elements: {} })
    compiler.push(body.endsWith("\n") ? body : `${body}\n`)
    const result = compiler.getResult()
    if (isValidSpec(result)) {
      return { spec: result, elementCount: Object.keys(result.elements || {}).length }
    }
    const partial = result as unknown as Partial<Spec> | null | undefined
    const elements =
      partial && typeof partial === "object" && partial.elements && typeof partial.elements === "object"
        ? partial.elements
        : null
    const keys = elements ? Object.keys(elements) : []
    if (keys.length > 0 && elements) {
      return {
        spec: {
          ...(partial as Spec),
          root: (partial?.root && typeof partial.root === "string" ? partial.root : "") || keys[0],
          elements,
        },
        elementCount: keys.length,
      }
    }
  } catch {
    // Ignore incomplete stream lines
  }
  return { spec: null, elementCount: 0 }
}

function compileYamlSpec(body: string): {
  spec: Spec | null
  templateRef?: TemplateInvocation
  elementCount: number
} {
  try {
    const compiler = createYamlStreamCompiler<Record<string, unknown>>()
    compiler.push(body)
    const { result } = compiler.flush()
    if (isTemplateInvocation(result)) {
      return { spec: null, templateRef: result, elementCount: 1 }
    }
    if (isValidSpec(result)) {
      return { spec: result, elementCount: Object.keys(result.elements || {}).length }
    }
    if (
      result &&
      typeof result === "object" &&
      result.elements &&
      typeof result.elements === "object" &&
      !Array.isArray(result.elements)
    ) {
      const elements = result.elements as Spec["elements"]
      const keys = Object.keys(elements)
      if (keys.length > 0) {
        return {
          spec: {
            ...(result as unknown as Spec),
            root: typeof result.root === "string" && result.root ? result.root : keys[0],
            elements,
          },
          elementCount: keys.length,
        }
      }
    }
  } catch {
    // Incomplete YAML while streaming
  }
  return { spec: null, elementCount: 0 }
}

/**
 * 解析单个动态 UI 代码块（支持 JSON Spec、JSONL Patch 流、YAML 1.2 Spec、模板调用）。
 */
export function parseDynamicUIBlock(
  rawBody: string,
  lang: string,
  closed: boolean,
): Extract<DynamicUISegment, { kind: "ui" }> {
  const trimmed = rawBody.trim()
  const lowerLang = lang.toLowerCase()

  // 1. JSONL patch stream (`{"op":"add","path":"/root",...}`)
  if (looksLikeJsonlPatchStream(trimmed)) {
    const { spec, elementCount } = compileJsonlSpec(trimmed)
    return {
      kind: "ui",
      spec,
      isComplete: closed && spec !== null,
      elementCount,
      format: "jsonl",
      raw: rawBody,
    }
  }

  // 2. Explicit YAML or YAML-shaped block (e.g. `root: card` or `template: crm/customer-detail`)
  if (
    lowerLang === "yaml-ui" ||
    lowerLang === "ui-yaml" ||
    (!trimmed.startsWith("{") && /^(root|template)\s*:/m.test(trimmed))
  ) {
    const { spec, templateRef, elementCount } = compileYamlSpec(trimmed)
    if (templateRef) {
      return {
        kind: "ui",
        spec: null,
        isComplete: closed,
        elementCount: 1,
        format: "template",
        templateRef,
        cardId: templateRef.cardId,
        raw: rawBody,
      }
    }
    return {
      kind: "ui",
      spec,
      isComplete: closed && spec !== null,
      elementCount,
      format: "yaml",
      raw: rawBody,
    }
  }

  // 3. Complete JSON Spec or Template Invocation
  if (trimmed.startsWith("{")) {
    try {
      const parsed = JSON.parse(trimmed) as unknown
      if (isTemplateInvocation(parsed)) {
        return {
          kind: "ui",
          spec: null,
          isComplete: closed,
          elementCount: 1,
          format: "template",
          templateRef: parsed,
          cardId: parsed.cardId,
          raw: rawBody,
        }
      }
      if (isValidSpec(parsed)) {
        const rawRec = parsed as unknown as Record<string, unknown>
        const cardId = typeof rawRec.cardId === "string" ? rawRec.cardId : undefined
        return {
          kind: "ui",
          spec: parsed,
          isComplete: closed,
          elementCount: Object.keys(parsed.elements || {}).length,
          format: "json",
          cardId,
          raw: rawBody,
        }
      }
    } catch {
      // Streaming partial JSON: YAML 1.2 is a superset of JSON; fall back to
      // incremental extraction of complete element blocks when partial.
      const partial = compileYamlSpec(trimmed)
      if (partial.spec) {
        return {
          kind: "ui",
          spec: partial.spec,
          isComplete: false,
          elementCount: partial.elementCount,
          format: "json",
          raw: rawBody,
        }
      }
    }
  }

  return {
    kind: "ui",
    spec: null,
    isComplete: false,
    elementCount: 0,
    format: lowerLang.includes("yaml") ? "yaml" : "json",
    raw: rawBody,
  }
}

/**
 * 快速检查消息中是否可能包含动态 UI（避免普通 Markdown 走额外解析）。
 */
export function mayContainDynamicUI(content: string): boolean {
  if (!content) return false
  if (
    content.includes("```ui") ||
    content.includes("```spec") ||
    content.includes("```json-render") ||
    content.includes("```yaml-ui")
  ) {
    return true
  }
  return content.includes('"root"') && content.includes('"elements"')
}

/**
 * 将助手消息拆分为「Markdown 文本段」与「内联动态 UI 段」列表，
 * 支持工具调用回合与普通回复中的图文混排，以及流式未闭合代码块。
 */
export function parseDynamicUISegments(
  content: string,
  isStreaming = false,
): DynamicUISegment[] {
  if (!content) return []
  if (!mayContainDynamicUI(content)) {
    return [{ kind: "text", content }]
  }

  const normalized = content.replace(/\r\n/g, "\n")
  const lines = normalized.split("\n")
  const segments: DynamicUISegment[] = []

  let textBuf: string[] = []
  let fenceLang: string | null = null
  let fenceBuf: string[] = []
  let fenceRawOpen = ""

  const flushText = () => {
    const text = textBuf.join("\n")
    if (text.trim().length > 0) {
      segments.push({ kind: "text", content: text })
    }
    textBuf = []
  }

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    const trimmed = line.trim()

    if (fenceLang === null) {
      const openMatch = /^```([a-zA-Z0-9_-]*)\s*$/.exec(trimmed)
      if (openMatch) {
        const lang = openMatch[1].toLowerCase()
        if (UI_FENCE_LANGS.has(lang) || lang === "json") {
          fenceLang = lang
          fenceRawOpen = line
          fenceBuf = []
          continue
        }
      }
      textBuf.push(line)
    } else if (/^```\s*$/.test(trimmed)) {
      const body = fenceBuf.join("\n")
      if (fenceLang === "json") {
        // Only treat ```json blocks as dynamic UI if they actually parse as a Spec or Template
        const parsed = parseDynamicUIBlock(body, "json", true)
        if (parsed.spec || parsed.templateRef) {
          flushText()
          segments.push(parsed)
        } else {
          textBuf.push(fenceRawOpen, ...fenceBuf, line)
        }
      } else {
        flushText()
        segments.push(parseDynamicUIBlock(body, fenceLang, true))
      }
      fenceLang = null
      fenceBuf = []
      fenceRawOpen = ""
    } else {
      fenceBuf.push(line)
    }
  }

  // Handle an unclosed fence while streaming
  if (fenceLang !== null) {
    const body = fenceBuf.join("\n")
    if (UI_FENCE_LANGS.has(fenceLang)) {
      flushText()
      segments.push(parseDynamicUIBlock(body, fenceLang, !isStreaming))
    } else if (fenceLang === "json" && body.includes('"root"') && body.includes('"elements"')) {
      const parsed = parseDynamicUIBlock(body, "json", false)
      if (parsed.spec || parsed.templateRef) {
        flushText()
        segments.push(parsed)
      } else {
        textBuf.push(fenceRawOpen, ...fenceBuf)
      }
    } else {
      textBuf.push(fenceRawOpen, ...fenceBuf)
    }
  }

  flushText()

  // Backwards compatibility: bare raw JSON Spec (no fences at all)
  if (!segments.some((s) => s.kind === "ui")) {
    const trimmed = normalized.trim()
    if (trimmed.startsWith("{") && trimmed.includes('"root"') && trimmed.includes('"elements"')) {
      const parsed = parseDynamicUIBlock(trimmed, "json", !isStreaming)
      if (parsed.spec || parsed.templateRef) {
        return [parsed]
      }
    }
  }

  return segments
}

/**
 * 向后兼容：从流式文本中提取第一个 UITree。
 */
export function parseStreamingUITree(content: string): StreamingUIState {
  const segments = parseDynamicUISegments(content, true)
  const ui = segments.find((s): s is Extract<DynamicUISegment, { kind: "ui" }> => s.kind === "ui")
  if (!ui) {
    return { tree: null, isComplete: false, elementCount: 0 }
  }
  return {
    tree: ui.spec,
    isComplete: ui.isComplete,
    elementCount: ui.elementCount,
  }
}

function collectStaticText(node: StaticEvalNodeLike, out: string[]): void {
  const props = (node.props ?? {}) as Record<string, unknown>
  if (typeof props.summary === "string" && props.summary.trim()) {
    out.push(props.summary.trim())
  }
  if (typeof props.title === "string" && props.title.trim()) {
    out.push(`**${props.title.trim()}**`)
  }
  if (typeof props.description === "string" && props.description.trim()) {
    out.push(props.description.trim())
  }
  if (typeof props.content === "string" && props.content.trim()) {
    out.push(props.content.trim())
  }
  if (typeof props.label === "string" && props.value !== undefined && props.value !== null) {
    out.push(`${props.label}: ${String(props.value)}`)
  }
  if (Array.isArray(props.items)) {
    for (const item of props.items) {
      if (item && typeof item === "object") {
        const rec = item as Record<string, unknown>
        if (typeof rec.label === "string" && rec.value !== undefined) {
          out.push(`- ${rec.label}: ${String(rec.value)}`)
        }
      }
    }
  }
  if (Array.isArray(node.children)) {
    for (const child of node.children) {
      collectStaticText(child, out)
    }
  }
  if (node.slots) {
    for (const slotNodes of Object.values(node.slots)) {
      if (!Array.isArray(slotNodes)) continue
      for (const child of slotNodes) {
        collectStaticText(child, out)
      }
    }
  }
}

/**
 * 使用 `@json-render/core` 0.24 `evaluateStaticSpec` 单趟静态求值，
 * 生成可用于历史快照、剪贴板复制及 IM 通道降级的纯文本摘要。
 */
export function summarizeDynamicUISpec(spec: Spec, fallbackSummary?: string): string {
  if (fallbackSummary?.trim()) return fallbackSummary.trim()
  try {
    const evaluated = evaluateStaticSpec(spec)
    if (evaluated.status === "ok" && evaluated.root) {
      const lines: string[] = []
      collectStaticText(evaluated.root as unknown as StaticEvalNodeLike, lines)
      const deduped = [...new Set(lines)].filter(Boolean)
      if (deduped.length > 0) return deduped.join("\n")
    }
  } catch {
    // Fall back to basic element scan
  }
  return "[动态交互卡片]"
}
