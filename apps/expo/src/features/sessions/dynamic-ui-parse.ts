import {
  createSpecStreamCompiler,
  evaluateStaticSpec,
  type Spec,
} from "@json-render/core";

interface StaticEvalNodeLike {
  props?: Record<string, unknown>;
  children?: StaticEvalNodeLike[];
}

export interface ExpoTemplateInvocation {
  template: string;
  state?: Record<string, unknown>;
  summary?: string;
}

export type ExpoDynamicUISegment =
  | { kind: "text"; content: string }
  | {
      kind: "ui";
      spec: Spec | null;
      templateRef?: ExpoTemplateInvocation;
      summary: string;
    };

const UI_FENCE_LANGS = new Set(["ui", "spec", "json-render", "yaml-ui", "ui-yaml"]);

function isValidSpec(obj: unknown): obj is Spec {
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return false;
  const r = obj as Record<string, unknown>;
  return typeof r.root === "string" && r.root.length > 0 && !!r.elements && typeof r.elements === "object";
}

function isTemplateRef(obj: unknown): obj is ExpoTemplateInvocation {
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return false;
  return typeof (obj as Record<string, unknown>).template === "string";
}

function collectSummary(node: StaticEvalNodeLike, out: string[]): void {
  const p = (node.props ?? {}) as Record<string, unknown>;
  if (typeof p.summary === "string" && p.summary.trim()) out.push(p.summary.trim());
  if (typeof p.title === "string" && p.title.trim()) out.push(p.title.trim());
  if (typeof p.content === "string" && p.content.trim()) out.push(p.content.trim());
  if (typeof p.label === "string" && p.value !== undefined) out.push(`${p.label}: ${String(p.value)}`);
  if (Array.isArray(node.children)) {
    for (const c of node.children) collectSummary(c, out);
  }
}

export function summarizeSpecForMobile(spec: Spec | null, fallback?: string): string {
  if (fallback?.trim()) return fallback.trim();
  if (!spec) return "[动态卡片]";
  try {
    const res = evaluateStaticSpec(spec);
    if (res.status === "ok" && res.root) {
      const lines: string[] = [];
      collectSummary(res.root as unknown as StaticEvalNodeLike, lines);
      const unique = [...new Set(lines)].filter(Boolean);
      if (unique.length > 0) return unique.join(" · ");
    }
  } catch {
    // fall through
  }
  return "[动态卡片]";
}

function parseBlock(raw: string): Extract<ExpoDynamicUISegment, { kind: "ui" }> {
  const trimmed = raw.trim();
  if (trimmed.startsWith("{")) {
    const firstLine = trimmed.split(/\r?\n/)[0] ?? "";
    if (firstLine.includes('"op"') && firstLine.includes('"path"')) {
      try {
        const compiler = createSpecStreamCompiler<Spec>({ root: "", elements: {} });
        compiler.push(trimmed.endsWith("\n") ? trimmed : `${trimmed}\n`);
        const spec = compiler.getResult();
        if (isValidSpec(spec)) {
          return { kind: "ui", spec, summary: summarizeSpecForMobile(spec) };
        }
      } catch {
        // incomplete
      }
    }
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (isTemplateRef(parsed)) {
        return {
          kind: "ui",
          spec: null,
          templateRef: parsed,
          summary: parsed.summary || parsed.template,
        };
      }
      if (isValidSpec(parsed)) {
        return { kind: "ui", spec: parsed, summary: summarizeSpecForMobile(parsed) };
      }
    } catch {
      // incomplete JSON
    }
  }
  return { kind: "ui", spec: null, summary: "[动态卡片]" };
}

export function mayHaveExpoDynamicUI(text: string): boolean {
  if (!text) return false;
  return (
    text.includes("```ui") ||
    text.includes("```spec") ||
    text.includes("```json-render") ||
    text.includes("```yaml-ui") ||
    (text.includes('"root"') && text.includes('"elements"'))
  );
}

export function parseExpoDynamicUISegments(content: string): ExpoDynamicUISegment[] {
  if (!content) return [];
  if (!mayHaveExpoDynamicUI(content)) return [{ kind: "text", content }];

  const lines = content.replace(/\r\n/g, "\n").split("\n");
  const segments: ExpoDynamicUISegment[] = [];
  let textBuf: string[] = [];
  let fenceLang: string | null = null;
  let fenceBuf: string[] = [];
  let openLine = "";

  const flushText = () => {
    const t = textBuf.join("\n");
    if (t.trim()) segments.push({ kind: "text", content: t });
    textBuf = [];
  };

  for (const line of lines) {
    const trimmed = line.trim();
    if (fenceLang === null) {
      const m = /^```([a-zA-Z0-9_-]*)\s*$/.exec(trimmed);
      if (m && (UI_FENCE_LANGS.has(m[1].toLowerCase()) || m[1].toLowerCase() === "json")) {
        fenceLang = m[1].toLowerCase();
        openLine = line;
        fenceBuf = [];
        continue;
      }
      textBuf.push(line);
    } else if (/^```\s*$/.test(trimmed)) {
      const body = fenceBuf.join("\n");
      const block = parseBlock(body);
      if (fenceLang === "json" && !block.spec && !block.templateRef) {
        textBuf.push(openLine, ...fenceBuf, line);
      } else {
        flushText();
        segments.push(block);
      }
      fenceLang = null;
      fenceBuf = [];
      openLine = "";
    } else {
      fenceBuf.push(line);
    }
  }

  if (fenceLang !== null) {
    textBuf.push(openLine, ...fenceBuf);
  }
  flushText();

  if (!segments.some((s) => s.kind === "ui") && content.trim().startsWith("{")) {
    const block = parseBlock(content);
    if (block.spec || block.templateRef) return [block];
  }
  return segments;
}
