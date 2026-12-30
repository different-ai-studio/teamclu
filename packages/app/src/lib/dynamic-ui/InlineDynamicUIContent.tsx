import * as React from "react"
import { useTranslation } from "react-i18next"
import { lazyNamed } from "@/lib/lazy-component"
import { ErrorBoundary } from "@/components/ErrorBoundary"
import { MessageResponse } from "@/packages/ai/message"
import { StreamMarkdown } from "@/components/chat/StreamMarkdown"
import {
  mayContainDynamicUI,
  parseDynamicUISegments,
  type DynamicUISegment,
} from "@/lib/dynamic-ui/streaming"

const DynamicUIMessage = lazyNamed(
  () => import("@/lib/dynamic-ui/DynamicUI"),
  "DynamicUIMessage",
)

export interface InlineDynamicUIContentProps {
  text: string
  isStreaming?: boolean
  sessionId?: string | null
  messageId?: string
  /** Optional callback to dispatch a structured action message back to the active session. */
  onSendActionMessage?: (text: string) => Promise<void> | void
}

/**
 * Renders assistant text with inline dynamic UI blocks (```` ```ui ````,
 * ```` ```spec ````, ```` ```yaml-ui ````, JSONL patches, template calls,
 * or legacy raw JSON specs) seamlessly mixed with Markdown — works identically
 * inside tool-call turns (`shouldRenderOrderedAssistantParts`), plain replies,
 * and live streaming bubbles.
 *
 * Fast-paths normal Markdown with zero dynamic-ui chunk loading.
 */
export function InlineDynamicUIContent({
  text,
  isStreaming = false,
  sessionId,
  messageId,
  onSendActionMessage,
}: InlineDynamicUIContentProps) {
  const { t } = useTranslation()

  const segments = React.useMemo<DynamicUISegment[] | null>(() => {
    if (!mayContainDynamicUI(text)) return null
    const parsed = parseDynamicUISegments(text, isStreaming)
    return parsed.some((s) => s.kind === "ui") ? parsed : null
  }, [text, isStreaming])

  if (!segments) {
    return isStreaming ? <StreamMarkdown text={text} /> : <MessageResponse>{text}</MessageResponse>
  }

  return (
    <div className="space-y-2.5" data-testid="inline-dynamic-ui-content">
      {segments.map((seg, idx) => {
        if (seg.kind === "text") {
          return isStreaming && idx === segments.length - 1 ? (
            <StreamMarkdown key={`txt-${idx}`} text={seg.content} />
          ) : (
            <MessageResponse key={`txt-${idx}`}>{seg.content}</MessageResponse>
          )
        }

        const isStreamingBlock = isStreaming && !seg.isComplete
        return (
          <div key={`ui-${idx}`} className="my-1" data-testid="inline-dynamic-ui-block">
            <ErrorBoundary scope="Dynamic UI" inline>
              <React.Suspense fallback={null}>
                <DynamicUIMessage
                  tree={seg.spec}
                  templateRef={seg.templateRef}
                  cardId={seg.cardId ?? (messageId ? `${messageId}:ui:${idx}` : undefined)}
                  sessionId={sessionId}
                  loading={isStreamingBlock}
                  onSendActionMessage={onSendActionMessage}
                />
              </React.Suspense>
            </ErrorBoundary>
            {isStreamingBlock && seg.elementCount > 0 && (
              <div className="mt-1.5 flex items-center gap-2 text-xs text-muted-foreground">
                <div className="h-3 w-3 animate-spin rounded-full border-2 border-primary border-t-transparent" />
                <span>
                  {t("chat.generatingComponents", "Generating... ({{count}} components)", {
                    count: seg.elementCount,
                  })}
                </span>
              </div>
            )}
          </div>
        )
      })}
    </div>
  )
}
