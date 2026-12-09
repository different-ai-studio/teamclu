import * as React from "react";
import { useTranslation } from "react-i18next";
import { CornerDownRight } from "lucide-react";
import { cn } from "@/lib/utils";

export { jumpToMessageById } from "@/lib/ui/chat-scroll-to-message";

/** Max body chars for quote strips stacked with a user bubble (same-width rule). */
export const USER_REPLY_QUOTE_MAX_BODY_LEN = 24;

/** Soft-strip quote (style B): faint pad + author + inline AGENT pills + body. */
export function AgentReplyQuote({
  authorName,
  content,
  onJump,
  className,
  maxBodyLen = 80,
}: {
  authorName: string;
  /** Parent user message content (may include `[Mentioned agents: …]` prefix). */
  content: string;
  onJump: () => void;
  className?: string;
  /** Cap displayed quote body characters (ellipsis after). */
  maxBodyLen?: number;
}) {
  const { t } = useTranslation();
  const { agentNames, body } = React.useMemo(
    () => parseReplyQuoteContent(content, maxBodyLen),
    [content, maxBodyLen],
  );

  return (
    <button
      type="button"
      data-testid="agent-reply-quote"
      onClick={onJump}
      className={cn(
        // min-w-0: grid/flex parents may clamp width; without it min-width:auto
        // lets shrink-0 chrome (author / AGENT pills) paint outside the strip.
        "mb-1.5 flex min-w-0 w-full max-w-[440px] cursor-pointer items-center gap-1.5 overflow-hidden rounded-md border-l-2 border-coral/40 bg-[rgba(26,26,20,0.035)] py-[4px] pl-[7px] pr-[9px] text-left transition-colors hover:bg-[rgba(26,26,20,0.06)] dark:bg-white/[0.04] dark:hover:bg-white/[0.07]",
        className,
      )}
    >
      <CornerDownRight className="size-3 shrink-0 text-faint" aria-hidden />
      <span className="min-w-0 shrink truncate text-[10.5px] text-faint">
        {t("chat.replyToPrefix", "回复")}{" "}
        <em className="not-italic font-semibold text-muted-foreground">
          {authorName}
        </em>
      </span>
      {agentNames.map((name) => (
        <span
          key={name}
          className="inline-flex min-w-0 max-w-[7.5rem] shrink items-center gap-1 truncate rounded-full bg-coral/10 px-1.5 py-[1px] align-middle"
          data-testid="agent-reply-quote-pill"
        >
          <span className="shrink-0 font-mono text-[8px] font-semibold tracking-[0.04em] text-coral/75 leading-none">
            AGENT
          </span>
          <span className="min-w-0 truncate text-[11px] font-semibold text-coral leading-none">
            {formatAgentAtLabel(name)}
          </span>
        </span>
      ))}
      <span className="min-w-0 flex-1 basis-0 truncate text-[12.5px] leading-[1.45] text-ink-2 dark:text-[#c8d0d8]">
        {body || (agentNames.length === 0 ? "…" : null)}
      </span>
    </button>
  );
}

function formatAgentAtLabel(name: string): string {
  const trimmed = name.trim();
  if (!trimmed) return "";
  return trimmed.startsWith("@") ? trimmed : `@${trimmed}`;
}

/** Parse parent content into inline agent pills + body text (no separate mention row). */
export function parseReplyQuoteContent(
  content: string,
  maxBodyLen = 80,
): { agentNames: string[]; body: string } {
  let rest = content.trim();
  const agentNames: string[] = [];

  const agentMatch = rest.match(/^\[Mentioned agents: ([^\]]+)\](?:\r?\n)?/);
  if (agentMatch) {
    for (const part of (agentMatch[1] ?? "").split(",")) {
      const name = part.trim();
      if (name) agentNames.push(name);
    }
    rest = rest.slice(agentMatch[0].length).replace(/^\s+/, "");
  }

  // Drop human-mention metadata prefixes; quote focuses on agent pills + body.
  const humanMatch = rest.match(/^\[Mentioned humans: ([^\]]+)\](?:\r?\n)?/);
  if (humanMatch) {
    rest = rest.slice(humanMatch[0].length).replace(/^\s+/, "");
  }

  // Legacy free-form @mentions at the start of body.
  rest = rest.replace(/^(?:@\S+\s*)+/, "").trim();

  // Strip leftover instruction metadata lines if any.
  rest = rest
    .replace(/\[Mentioned:[^\]]*\|instruction:[^\]]*\]/g, "")
    .replace(/\s+/g, " ")
    .trim();

  const body =
    rest.length <= maxBodyLen
      ? rest
      : `${rest.slice(0, Math.max(0, maxBodyLen - 1)).trimEnd()}…`;

  return { agentNames, body };
}
