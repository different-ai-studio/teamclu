import { createHash } from "node:crypto";
import { ApiError } from "./http-utils.js";

export type MemoryScope = "team" | "personal" | "role";
export type MemoryCategory = "rule" | "glossary" | "context" | "pitfall" | "preference";
export type MemoryStatus = "active" | "superseded" | "archived";
export type CandidateTriggerSource =
  | "explicit"
  | "correction_agent"
  | "correction_feedback"
  | "manual_message"
  | "dreaming";

export const MEMORY_SCOPES = new Set<MemoryScope>(["team", "personal", "role"]);
export const MEMORY_CATEGORIES = new Set<MemoryCategory>([
  "rule",
  "glossary",
  "context",
  "pitfall",
  "preference",
]);
export const MEMORY_STATUSES = new Set<MemoryStatus>(["active", "superseded", "archived"]);
export const CANDIDATE_TRIGGERS = new Set<CandidateTriggerSource>([
  "explicit",
  "correction_agent",
  "correction_feedback",
  "manual_message",
  "dreaming",
]);

export const DEFAULT_CORE_TOKEN_BUDGET = 1500;
export const MAX_CORE_TOKEN_BUDGET = 3000;
export const AUTO_PROPOSE_MIN_CONFIDENCE = 0.78;
export const AUTO_PROPOSE_COOLDOWN_MS = 10 * 60 * 1000;
export const AUTO_PROPOSE_SESSION_MAX_PENDING = 3;

export interface RedactionWarning {
  kind: string;
  label: string;
  count: number;
}

export interface MemoryInspectionResult {
  content: string;
  warnings: RedactionWarning[];
}

const HARD_SECRET_PATTERNS: Array<{ kind: string; label: string; regex: RegExp }> = [
  {
    kind: "openai_key",
    label: "OpenAI / LLM API Key",
    regex: /\bsk-(?:proj-|live-|test-)?[A-Za-z0-9_-]{20,}\b/g,
  },
  {
    kind: "github_token",
    label: "GitHub Token",
    regex: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b|\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,
  },
  {
    kind: "aws_access_key",
    label: "AWS Access Key",
    regex: /\bAKIA[0-9A-Z]{16}\b/g,
  },
  {
    kind: "aliyun_access_key",
    label: "Alibaba Cloud AccessKey",
    regex: /\bLTAI[A-Za-z0-9]{12,28}\b/g,
  },
  {
    kind: "bearer_jwt",
    label: "Bearer / JWT Token",
    regex: /\bBearer\s+[A-Za-z0-9._-]{24,}\b|\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
  },
  {
    kind: "private_key",
    label: "Private Key Block",
    regex: /-----BEGIN (?:RSA |EC |OPENSSH |DSA )?PRIVATE KEY-----/g,
  },
  {
    kind: "password_assignment",
    label: "Hardcoded Password / Secret",
    regex: /(?:^|[\s,;，；])(?:password|passwd|pwd|api[_-]?secret|client[_-]?secret|access[_-]?secret)\s*[:=：]\s*[^\s,;，；]{6,}/gi,
  },
];

const SOFT_PII_PATTERNS: Array<{ kind: string; label: string; replacement: string; regex: RegExp }> = [
  {
    kind: "cn_mobile",
    label: "中国大陆手机号",
    replacement: "[已脱敏:手机号]",
    regex: /(?<!\d)1[3-9]\d{9}(?!\d)/g,
  },
  {
    kind: "cn_id_card",
    label: "身份证号",
    replacement: "[已脱敏:身份证号]",
    regex: /(?<!\d)[1-9]\d{5}(?:19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])\d{3}[\dXx](?!\d)/g,
  },
  {
    kind: "email",
    label: "邮箱地址",
    replacement: "[已脱敏:邮箱]",
    regex: /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g,
  },
];

const UNRESOLVED_DEICTIC_RE =
  /^(?:刚才那个|上面那个|上面说的|这个文件|这份表|这次活动|这个需求|他刚才|它上面)/;

export function estimateTokens(text: string): number {
  const trimmed = text.trim();
  if (!trimmed) return 0;
  let cjk = 0;
  let other = 0;
  for (const ch of trimmed) {
    const code = ch.codePointAt(0) ?? 0;
    if (
      (code >= 0x4e00 && code <= 0x9fff) ||
      (code >= 0x3400 && code <= 0x4dbf) ||
      (code >= 0x3000 && code <= 0x303f) ||
      (code >= 0xff00 && code <= 0xffef)
    ) {
      cjk += 1;
    } else {
      other += 1;
    }
  }
  return Math.max(1, Math.ceil(cjk * 0.7 + other / 4));
}

export function normalizeMemoryText(raw: unknown): string {
  return String(raw ?? "")
    .replace(/\r\n/g, "\n")
    .replace(/[ \t]+/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export function inspectAndRedactMemoryContent(
  rawContent: unknown,
  opts: { triggerSource?: CandidateTriggerSource; strictAutoCheck?: boolean } = {},
): MemoryInspectionResult {
  let content = normalizeMemoryText(rawContent);
  if (content.length < 6) {
    throw new ApiError(400, "validation_failed", "记忆内容至少需要 6 个字符");
  }
  if (content.length > 500) {
    throw new ApiError(400, "validation_failed", "记忆内容不能超过 500 个字符");
  }

  for (const rule of HARD_SECRET_PATTERNS) {
    rule.regex.lastIndex = 0;
    if (rule.regex.test(content)) {
      throw new ApiError(
        422,
        "memory_secret_blocked",
        `检测到敏感凭证（${rule.label}），已拒绝写入团队记忆。请去除密钥或令牌后重试。`,
        { details: { secretKind: rule.kind } },
      );
    }
  }

  if (opts.strictAutoCheck) {
    if (content.length < 12) {
      throw new ApiError(
        422,
        "memory_low_signal",
        "自动提炼内容过短，无法独立表意",
      );
    }
    if (UNRESOLVED_DEICTIC_RE.test(content)) {
      throw new ApiError(
        422,
        "memory_context_dependent",
        "自动提炼内容包含未解析的指代词，必须写成脱离上下文可读的完整陈述",
      );
    }
  }

  const warnings: RedactionWarning[] = [];
  for (const rule of SOFT_PII_PATTERNS) {
    rule.regex.lastIndex = 0;
    const matches = content.match(rule.regex);
    if (matches && matches.length > 0) {
      content = content.replace(rule.regex, rule.replacement);
      warnings.push({
        kind: rule.kind,
        label: rule.label,
        count: matches.length,
      });
    }
  }

  return { content, warnings };
}

function charNgrams(text: string): Set<string> {
  const cleaned = text
    .toLowerCase()
    .replace(/[\s\p{P}\p{S}]+/gu, "");
  const out = new Set<string>();
  if (!cleaned) return out;
  if (cleaned.length <= 2) {
    out.add(cleaned);
    return out;
  }
  for (let i = 0; i <= cleaned.length - 2; i++) {
    out.add(cleaned.slice(i, i + 2));
  }
  return out;
}

export function textSimilarity(a: string, b: string): number {
  const normA = normalizeMemoryText(a).toLowerCase();
  const normB = normalizeMemoryText(b).toLowerCase();
  if (!normA || !normB) return 0;
  if (normA === normB) return 1;
  const setA = charNgrams(normA);
  const setB = charNgrams(normB);
  if (setA.size === 0 || setB.size === 0) return 0;
  let intersection = 0;
  for (const gram of setA) {
    if (setB.has(gram)) intersection += 1;
  }
  const union = setA.size + setB.size - intersection;
  return union === 0 ? 0 : intersection / union;
}

export interface SimilarMatchCandidate {
  id: string;
  content: string;
  category: MemoryCategory;
  scope: MemoryScope;
  updatedAt: string;
}

export function rankSimilarMemories(
  content: string,
  existing: SimilarMatchCandidate[],
  limit = 3,
): Array<SimilarMatchCandidate & { similarity: number }> {
  return existing
    .map((item) => ({
      ...item,
      similarity: Number(textSimilarity(content, item.content).toFixed(4)),
    }))
    .filter((item) => item.similarity >= 0.22)
    .sort((a, b) => b.similarity - a.similarity)
    .slice(0, limit);
}

export function scoreMemoryRecall(
  query: string,
  item: { content: string; category: string; pinned?: boolean; hitCount?: number },
): number {
  const q = normalizeMemoryText(query).toLowerCase();
  const text = normalizeMemoryText(item.content).toLowerCase();
  if (!q || !text) return 0;

  let score = textSimilarity(q, text);

  // Direct substring match boosts exact CJK/ASCII term queries strongly.
  if (text.includes(q)) {
    score = Math.max(score, 0.85);
  } else {
    // Split on whitespace & punctuation for multi-term queries.
    const tokens = q.split(/[\s,，。；;、/|]+/).filter((t) => t.length >= 2);
    if (tokens.length > 0) {
      let matched = 0;
      for (const token of tokens) {
        if (text.includes(token)) matched += 1;
      }
      if (matched > 0) {
        score = Math.max(score, 0.35 + 0.45 * (matched / tokens.length));
      }
    }
  }

  if (score <= 0) return 0;
  const pinBoost = item.pinned ? 0.05 : 0;
  const hitBoost = Math.min(0.08, (item.hitCount ?? 0) * 0.005);
  return Number(Math.min(1, score + pinBoost + hitBoost).toFixed(4));
}

export interface CoreMemoryEntry {
  id: string;
  scope: MemoryScope;
  category: MemoryCategory;
  content: string;
  pinned: boolean;
  hitCount: number;
  updatedAt: string;
}

const CATEGORY_LABELS: Record<MemoryCategory, string> = {
  rule: "规则",
  glossary: "口径",
  context: "背景",
  pitfall: "踩坑",
  preference: "偏好",
};

const CORE_PRIORITY_CATEGORIES = new Set<MemoryCategory>(["rule", "glossary", "preference"]);

export function compileCoreMemoryBlock(
  items: CoreMemoryEntry[],
  opts: { maxTokens?: number } = {},
): {
  text: string;
  etag: string;
  tokenCount: number;
  pinnedTokenUsage: number;
  tokenBudget: number;
  includedIds: string[];
  totalActiveCount: number;
} {
  const tokenBudget = Math.max(
    200,
    Math.min(MAX_CORE_TOKEN_BUDGET, Number(opts.maxTokens) || DEFAULT_CORE_TOKEN_BUDGET),
  );

  const sorted = [...items].sort((a, b) => {
    if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
    const aPriority = CORE_PRIORITY_CATEGORIES.has(a.category) ? 1 : 0;
    const bPriority = CORE_PRIORITY_CATEGORIES.has(b.category) ? 1 : 0;
    if (aPriority !== bPriority) return bPriority - aPriority;
    if (a.hitCount !== b.hitCount) return b.hitCount - a.hitCount;
    return String(b.updatedAt).localeCompare(String(a.updatedAt));
  });

  const lines: string[] = [];
  const includedIds: string[] = [];
  let tokenCount = 0;
  let pinnedTokenUsage = 0;

  for (const item of sorted) {
    const label = CATEGORY_LABELS[item.category] ?? item.category;
    const scopeTag = item.scope === "personal" ? "个人·" : "";
    const line = `- [${scopeTag}${label}] ${item.content}`;
    const lineTokens = estimateTokens(line);
    if (item.pinned) {
      pinnedTokenUsage += lineTokens;
    }
    // Only include pinned entries or high-priority team rules/glossary/preferences in Core.
    if (!item.pinned && !CORE_PRIORITY_CATEGORIES.has(item.category)) {
      continue;
    }
    if (tokenCount + lineTokens > tokenBudget) {
      continue;
    }
    lines.push(line);
    includedIds.push(item.id);
    tokenCount += lineTokens;
  }

  const text = lines.join("\n");
  const digest = createHash("sha256")
    .update(`${tokenBudget}\n${includedIds.join(",")}\n${text}`)
    .digest("hex")
    .slice(0, 20);
  const etag = `"memcore-${digest}"`;

  return {
    text,
    etag,
    tokenCount,
    pinnedTokenUsage,
    tokenBudget,
    includedIds,
    totalActiveCount: items.length,
  };
}
