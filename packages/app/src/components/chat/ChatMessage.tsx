import * as React from "react";
import { useTranslation } from "react-i18next";
import { BookmarkPlus, Check, Copy, Loader2 } from "lucide-react";
import { toast } from "sonner";
import { cn, copyToClipboard } from "@/lib/utils";
import type { Message as StoreMessage } from "@/stores/session-types";
import {
  Message,
  MessageContent,
  MessageResponse,
} from "@/packages/ai/message";
// Leaf import on purpose: the component catalog (zod + json-render schema)
// and the renderer are not needed until a message actually carries a UI block.
import { InlineDynamicUIContent } from "@/lib/dynamic-ui/InlineDynamicUIContent";
import { ToolCallCard } from "./ToolCallCard";
import { AppLinkPrompt } from "./AppLinkPrompt";
import { AppActionCard } from "./AppActionCard";
import { SkillApprovalCard } from "./SkillApprovalCard";
import { CompactionRow } from "./CompactionRow";
import { ThinkingBlock } from "./ThinkingBlock";
import { AgentProcessCollapsible } from "./AgentProcessCollapsible";
import { UserMessageWithMentions } from "./UserMessageWithMentions";
import { PendingAttachmentUploadSection } from "./PendingAttachmentUploadSection";
import { AgentReplyAttachments } from "./AgentReplyAttachments";
import { KnowledgeSources } from "./KnowledgeSources";
import { MessageStatusDot } from "./MessageStatusDot";
import { ActorLabel } from "./ActorLabel";
import { MessageTokenUsage } from "./MessageTokenUsage";
import { MessageTokenSummary } from "./MessageTokenSummary";
import { formatReplyPoints } from "@/lib/ui/credit-points";
import { parseTeamGatewayTierId } from "@/lib/agent/team-model-label";
import { MessageStarRating } from "./MessageStarRating";
import { splitAssistantProcessAndFinalParts } from "@/lib/agent/agent-reply-transcript";
import { agentReplyTextsEquivalent } from "@/lib/agent/agent-reply-text";
import {
  countCompactionParts,
  formatAgentProcessSummary,
  mergeProcessPartsWithCompaction,
} from "@/lib/stream/compaction-display";
import { hydrateDeferredProcessParts } from "@/lib/stream/lazy-process-parts";
import type { MessagePart } from "@/stores/session-types";
import { useSessionMessageStore } from "@/stores/session-message-store";
import { useV2StreamingStore } from "@/stores/v2-streaming-store";
import {
  AgentReplyQuote,
  jumpToMessageById,
} from "./AgentReplyQuote";
import { ThreadBadge } from "./ThreadBadge";
import { MessageActionIconButton } from "./MessageActionIconButton";
import { useActorDisplayName } from "@/hooks/use-actor-display-name";
import { useCurrentTeamStore } from "@/stores/current-team";
import { useTeamMemoryStore } from "@/stores/team-memory-store";
import { distillMessageToMemory } from "@/lib/memory/distill-message";
import { MemoryCandidateCard } from "@/components/memory/MemoryCandidateCard";
import { MemoryCitationsPill } from "@/components/memory/MemoryCitationsPill";
import type { MemoryCandidate } from "@/lib/backend/cloud-api/team-memories";

const EMPTY_COMPACTION_PARTS: MessagePart[] = [];

function renderAgentProcessPart(part: MessagePart, basePath?: string) {
  if (part.type === "compaction") {
    return <CompactionRow key={part.id} part={part} />;
  }
  if (part.type === "reasoning") {
    const reasoningText = part.text || part.content || "";
    if (!reasoningText) return null;
    return (
      <ThinkingBlock
        key={part.id}
        content={reasoningText}
        isOpen={false}
      />
    );
  }
  if (part.type === "tool-call" && part.toolCall) {
    return <ToolCallCard key={part.id} toolCall={part.toolCall} />;
  }
  if (part.type === "text") {
    const partText = part.text || part.content || "";
    if (!partText) return null;
    return (
      <Message key={part.id} from="assistant" basePath={basePath}>
        <MessageContent>
          <MessageResponse>{partText}</MessageResponse>
        </MessageContent>
      </Message>
    );
  }
  return null;
}

type ChatMessageProps = React.ComponentProps<typeof ChatMessageBody>;

/**
 * Renders a single message with all its parts. Memoized to avoid re-renders
 * when siblings change. A visitor's action on an app page is a card, not a
 * bubble (spec 2026-11-29 §4.3).
 */
export const ChatMessage = React.memo(function ChatMessage(props: ChatMessageProps) {
  if (props.message.appAction) {
    return (
      <AppActionCard action={props.message.appAction} timestamp={props.message.timestamp} />
    );
  }
  if (props.message.skillApproval) {
    return (
      <SkillApprovalCard request={props.message.skillApproval} timestamp={props.message.timestamp} />
    );
  }
  return <ChatMessageBody {...props} />;
});

const ChatMessageBody = React.memo(function ChatMessageBody({
  message,
  activeSessionId,
  basePath,
  shouldShowThinking = true,
  showStarRating = false,
  suppressThreadBadge = false,
  allowStartThread = true,
  actionsAlwaysVisible = false,
  tokenGroupInfo,
  replyToMessage,
}: {
  message: StoreMessage;
  activeSessionId?: string | null;
  basePath?: string;
  shouldShowThinking?: boolean;
  showStarRating?: boolean;
  /** Hide "+ 开话题" when rendering a thread anchor (avoids nested panel loops). */
  suppressThreadBadge?: boolean;
  /** Hide fork affordance when anchor is outside the newest message window. */
  allowStartThread?: boolean;
  /** Keep copy / feedback / fork actions visible without hover (latest agent reply). */
  actionsAlwaysVisible?: boolean;
  tokenGroupInfo?: {
    hideTokenUsage: boolean;
    groupSummary?: { steps: number; totalInput: number; totalOutput: number; totalCost: number };
  };
  /** Parent user message when this assistant turn quotes one. */
  replyToMessage?: StoreMessage | null;
}) {
  const { t } = useTranslation();
  const isUser = message.role === "user";
  const isInterruptedTurn = !isUser && message.turnStatus === "interrupted";
  const isApprovalTimeoutTurn = !isUser && message.turnStatus === "approval_timeout";
  const isIdleTimeoutTurn = !isUser && message.turnStatus === "idle_timeout";
  const isNoFinalReplyTurn = !isUser && message.turnStatus === "no_final_reply";
  const isFailedTurn = !isUser && message.turnStatus === "failed";
  const isUnsupportedNativeSkillTurn =
    !isUser && message.turnStatus === "skill_created_in_unsupported_directory";
  const [copied, setCopied] = React.useState(false);
  const [hydratedProcessParts, setHydratedProcessParts] = React.useState<
    MessagePart[] | null
  >(null);
  const [processHydrating, setProcessHydrating] = React.useState(false);
  const replyAuthorResolved = useActorDisplayName(replyToMessage?.senderActorId);
  const myActorId = useCurrentTeamStore((s) => s.currentMember?.id);
  const isSelfUser = Boolean(
    isUser &&
      myActorId &&
      message.senderActorId &&
      message.senderActorId === myActorId,
  );
  const replyAuthorName = React.useMemo(() => {
    if (!replyToMessage) return "";
    if (
      myActorId &&
      replyToMessage.senderActorId &&
      replyToMessage.senderActorId === myActorId
    ) {
      return t("chat.you", "你");
    }
    return replyAuthorResolved || t("chat.someone", "某人");
  }, [replyToMessage, myActorId, replyAuthorResolved, t]);

  // Live agent output is rendered by the v2 stream bubbles
  // (StreamingAgentBubble); a persisted ChatMessage always shows its own
  // content.
  const latestMessage = message;
  const isSpecialTimelineRow =
    latestMessage.hidden ||
    latestMessage.displayKind === "synthetic" ||
    latestMessage.displayKind === "compaction-summary";
  const messageParts = latestMessage.parts ?? [];
  const compactionParts = useV2StreamingStore(
    (s) => s.compactionPartsByMessageId[latestMessage.id]?.parts ?? EMPTY_COMPACTION_PARTS,
  );
  const textContent = latestMessage.content || "";
  const activeTeamId = useCurrentTeamStore((s) => s.team?.id ?? null);
  const storeCandidates = useTeamMemoryStore((s) => s.candidates);
  const proposeMemory = useTeamMemoryStore((s) => s.propose);
  const refreshMemoryCandidates = useTeamMemoryStore((s) => s.refreshCandidates);
  const [savingMemory, setSavingMemory] = React.useState(false);
  const [manualMemoryCandidate, setManualMemoryCandidate] =
    React.useState<MemoryCandidate | null>(null);

  const proposedIdsKey = (latestMessage.memoryProposedCandidateIds ?? []).join(",");
  React.useEffect(() => {
    if (!activeTeamId || !proposedIdsKey) return;
    void refreshMemoryCandidates(activeTeamId, latestMessage.sessionId);
  }, [activeTeamId, proposedIdsKey, latestMessage.sessionId, refreshMemoryCandidates]);

  const inlineMemoryCandidates = React.useMemo(() => {
    const out: MemoryCandidate[] = [];
    const seen = new Set<string>();
    if (manualMemoryCandidate && manualMemoryCandidate.status === "pending") {
      seen.add(manualMemoryCandidate.id);
      out.push(manualMemoryCandidate);
    }
    for (const cid of latestMessage.memoryProposedCandidateIds ?? []) {
      if (seen.has(cid)) continue;
      const found = storeCandidates.find(
        (c) => c.id === cid && c.status === "pending",
      );
      if (found) {
        seen.add(found.id);
        out.push(found);
      }
    }
    return out;
  }, [manualMemoryCandidate, latestMessage.memoryProposedCandidateIds, storeCandidates]);

  const handleSaveToMemory = React.useCallback(async () => {
    if (!activeTeamId || savingMemory) return;
    const raw = textContent.trim();
    if (!raw) return;
    setSavingMemory(true);
    try {
      const distilled = await distillMessageToMemory({
        messageContent: raw,
        previousContext: replyToMessage?.content,
      });
      const res = await proposeMemory(activeTeamId, {
        content: distilled.content,
        category: distilled.category,
        scope: distilled.scope,
        triggerSource: "manual_message",
        sessionId: latestMessage.sessionId,
        messageId: latestMessage.id,
        evidenceQuote: raw.slice(0, 180),
      });
      if (res.action === "noop") {
        toast.info(
          res.reason === "duplicate"
            ? "团队记忆中已有相似条目，无需重复写入"
            : "未能提炼出新的可复用记忆",
        );
        return;
      }
      if (res.candidate) {
        setManualMemoryCandidate(res.candidate);
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "提炼记忆失败");
    } finally {
      setSavingMemory(false);
    }
  }, [
    activeTeamId,
    savingMemory,
    textContent,
    replyToMessage?.content,
    proposeMemory,
    latestMessage.sessionId,
    latestMessage.id,
  ]);

  const isDeferredProcess =
    !latestMessage.isStreaming && Boolean(latestMessage.processDeferred);

  React.useEffect(() => {
    setHydratedProcessParts(null);
    setProcessHydrating(false);
  }, [latestMessage.id, latestMessage.processDeferred]);

  const handleProcessOpenChange = React.useCallback(
    (open: boolean) => {
      if (!open || !isDeferredProcess || hydratedProcessParts) return;
      setProcessHydrating(true);
      void Promise.resolve().then(() => {
        const protos =
          useSessionMessageStore.getState().messages[latestMessage.sessionId];
        const parts = hydrateDeferredProcessParts(protos, latestMessage);
        setHydratedProcessParts(parts);
        setProcessHydrating(false);
      });
    },
    [hydratedProcessParts, isDeferredProcess, latestMessage],
  );

  // Extract reasoning/thinking content from parts — memoized to avoid
  // re-filtering on every render during streaming.
  const { reasoningContent, hasReasoning, hasThinking } = React.useMemo(() => {
    if (isSpecialTimelineRow) {
      return { reasoningContent: "", hasReasoning: false, hasThinking: false };
    }
    const rParts = messageParts.filter((p) => p.type === "reasoning");
    const rContent = rParts.map((p) => p.text || "").filter(Boolean).join("\n");
    return {
      reasoningContent: rContent,
      hasReasoning: rContent.length > 0,
      hasThinking: messageParts.some(
        (p) => p.type === "step-start" || p.type === "step-finish",
      ),
    };
  }, [isSpecialTimelineRow, messageParts]);

  const hasToolCalls = latestMessage.toolCalls && latestMessage.toolCalls.length > 0;
  const orderedRenderableParts = React.useMemo(
    () =>
      isSpecialTimelineRow
        ? []
        : messageParts.filter(
            (p) =>
              (p.type === "reasoning" && Boolean(p.text || p.content)) ||
              (p.type === "text" && Boolean(p.text || p.content)) ||
              (p.type === "tool-call" && Boolean(p.toolCall)),
          ),
    [isSpecialTimelineRow, messageParts],
  );
  const hasOrderedToolParts = orderedRenderableParts.some((p) => p.type === "tool-call");
  const hasOrderedReasoningParts = orderedRenderableParts.some((p) => p.type === "reasoning");
  const { processParts: rawOrderedProcessParts, finalTextParts: orderedTextParts } =
    React.useMemo(
      () => splitAssistantProcessAndFinalParts(orderedRenderableParts),
      [orderedRenderableParts],
    );
  const orderedProcessParts = React.useMemo(
    () => mergeProcessPartsWithCompaction(rawOrderedProcessParts, compactionParts),
    [rawOrderedProcessParts, compactionParts],
  );
  const dedupedOrderedTextParts = React.useMemo(() => {
    const out: MessagePart[] = [];
    for (const part of orderedTextParts) {
      const text = (part.text || part.content || "").trim();
      if (!text) continue;
      if (
        out.some((existing) =>
          agentReplyTextsEquivalent(
            (existing.text || existing.content || "").trim(),
            text,
          ),
        )
      ) {
        continue;
      }
      out.push(part);
    }
    return out;
  }, [orderedTextParts]);
  const showFallbackAssistantBody = React.useMemo(() => {
    if (latestMessage.isStreaming || !textContent.trim()) return false;
    if (dedupedOrderedTextParts.length > 0) return false;
    return !orderedProcessParts.some((part) => part.type === "text");
  }, [
    dedupedOrderedTextParts.length,
    latestMessage.isStreaming,
    orderedProcessParts,
    textContent,
  ]);
  const completedFinalTextParts = React.useMemo(() => {
    if (latestMessage.isStreaming || dedupedOrderedTextParts.length <= 1) {
      return dedupedOrderedTextParts;
    }
    const firstText = (
      dedupedOrderedTextParts[0]?.text ||
      dedupedOrderedTextParts[0]?.content ||
      ""
    ).trim();
    const allEquivalent = dedupedOrderedTextParts.every((part) =>
      agentReplyTextsEquivalent(
        (part.text || part.content || "").trim(),
        firstText,
      ),
    );
    if (!allEquivalent) return dedupedOrderedTextParts;
    return [dedupedOrderedTextParts[dedupedOrderedTextParts.length - 1]!];
  }, [dedupedOrderedTextParts, latestMessage.isStreaming]);
  const compactionCount = React.useMemo(
    () => countCompactionParts(orderedProcessParts),
    [orderedProcessParts],
  );
  const shouldRenderOrderedAssistantParts =
    !isUser &&
    (hasOrderedToolParts ||
      (hasOrderedReasoningParts &&
        (orderedRenderableParts.some((p) => p.type === "text") || !textContent)));

  const fallbackProcessSummary = React.useMemo(
    () =>
      formatAgentProcessSummary(t, {
        hasThinking: hasReasoning,
        toolCount:
          hasToolCalls && !hasOrderedToolParts ? latestMessage.toolCalls!.length : 0,
        compactionCount,
      }),
    [
      t,
      hasReasoning,
      hasToolCalls,
      hasOrderedToolParts,
      latestMessage.toolCalls,
      compactionCount,
    ],
  );

  const orderedProcessSummary = React.useMemo(() => {
    const toolCount = orderedProcessParts.filter((p) => p.type === "tool-call").length;
    return formatAgentProcessSummary(t, {
      hasThinking: hasOrderedReasoningParts,
      toolCount,
      compactionCount,
    });
  }, [t, orderedProcessParts, hasOrderedReasoningParts, compactionCount]);

  const hasActiveToolCalls =
    latestMessage.toolCalls?.some(
      (tc) => tc.status === "calling" || tc.status === "waiting",
    ) ?? false;

  const showThinkingOnly =
    !isUser &&
    !textContent &&
    (hasThinking || hasReasoning) &&
    latestMessage.isStreaming &&
    !hasActiveToolCalls &&
    shouldShowThinking;

  const showLoadingIndicator =
    !isUser &&
    !isInterruptedTurn &&
    !textContent &&
    !hasThinking &&
    !hasReasoning &&
    !hasToolCalls &&
    latestMessage.isStreaming &&
    shouldShowThinking;

  // Tool-call-only messages get tighter spacing
  const isToolCallOnly = !isUser && !textContent && hasToolCalls && !hasReasoning && !showLoadingIndicator;

  const handleCopy = React.useCallback(async () => {
    if (!textContent.trim()) return;
    await copyToClipboard(textContent, t("common.copied", "Copied!"));
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  }, [textContent, t]);

  const shouldShowAssistantCopyAction =
    !isUser &&
    !latestMessage.isStreaming &&
    Boolean(textContent) &&
    !(tokenGroupInfo?.hideTokenUsage ?? false);

  const replyPoints =
    !isUser &&
    !latestMessage.isStreaming &&
    typeof latestMessage.credits === "number" &&
    latestMessage.credits > 0 &&
    parseTeamGatewayTierId(latestMessage.modelID ?? "")
      ? formatReplyPoints(latestMessage.credits)
      : null;
  const replyCreditsMeta = replyPoints ? (
    <span
      className="ml-0.5 font-mono text-[11px] tabular-nums text-faint"
      data-testid="reply-credits"
      title={t("chat.replyCredits", "消耗 {{points}} 积分", {
        points: replyPoints,
      })}
    >
      {t("chat.replyCreditsShort", "{{points}} 积分", { points: replyPoints })}
    </span>
  ) : null;

  if (
    latestMessage.hidden ||
    latestMessage.displayKind === "synthetic" ||
    latestMessage.displayKind === "compaction-summary"
  ) {
    return null;
  }

  return (
    <div
      className={cn("group/msg", isToolCallOnly ? "mb-0.5" : "mb-1.5")}
      data-testid="chat-message"
      data-message-id={message.id}
      data-message-role={message.role}
    >
      <ActorLabel
        senderActorId={message.senderActorId}
        modelOverride={message.modelID}
        isUser={isUser}
        nameOverride={
          isSelfUser ? t("chat.you", "你") : undefined
        }
        timestamp={latestMessage.isStreaming ? undefined : latestMessage.timestamp}
      />
      {!isUser && replyToMessage ? (
        <AgentReplyQuote
          authorName={replyAuthorName}
          content={replyToMessage.content || ""}
          onJump={() => jumpToMessageById(replyToMessage.id)}
        />
      ) : null}

      {/* Deferred historical process — hydrate on expand */}
      {!isUser && isDeferredProcess && latestMessage.processMeta ? (
        <div className="mb-0.5 pl-1">
          <AgentProcessCollapsible
            summary={formatAgentProcessSummary(t, {
              ...latestMessage.processMeta,
              compactionCount:
                latestMessage.processMeta.compactionCount ?? compactionCount,
            })}
            loading={processHydrating}
            onOpenChange={handleProcessOpenChange}
          >
            {mergeProcessPartsWithCompaction(
              hydratedProcessParts ?? [],
              compactionParts,
            ).map((part) => renderAgentProcessPart(part, basePath))}
          </AgentProcessCollapsible>
        </div>
      ) : null}

      {/* Reasoning / tools — collapsed「处理过程」above final text when not streaming */}
      {!isUser &&
        !isDeferredProcess &&
        !latestMessage.isStreaming &&
        !shouldRenderOrderedAssistantParts &&
        (hasReasoning ||
          (hasToolCalls && !hasOrderedToolParts) ||
          compactionCount > 0) && (
          <div className="mb-0.5 pl-1">
            <AgentProcessCollapsible summary={fallbackProcessSummary}>
              {hasReasoning ? (
                <ThinkingBlock content={reasoningContent} isOpen={false} />
              ) : null}
              {hasToolCalls && !hasOrderedToolParts
                ? latestMessage.toolCalls!.map((toolCall) => (
                    <ToolCallCard key={toolCall.id} toolCall={toolCall} />
                  ))
                : null}
              {compactionParts.map((part) => renderAgentProcessPart(part, basePath))}
            </AgentProcessCollapsible>
          </div>
        )}

      {/* Streaming-only thinking indicator (live path uses Composer dock) */}
      {showThinkingOnly && !hasReasoning && (
        <div className="flex items-start gap-2 pl-1 mb-2">
          <ThinkingBlock
            content={t("chat.analyzing", "Agent is analyzing and planning...")}
            isStreaming={true}
            isOpen={false}
          />
        </div>
      )}

      {/* Loading indicator */}
      {showLoadingIndicator && (
        <div className="mt-2">
          <Message from="assistant" basePath={basePath}>
            <MessageContent>
              <div className="flex items-center gap-2 text-muted-foreground">
                <Loader2 className="h-4 w-4 animate-spin" />
                <span className="text-sm shimmer-text">{t("chat.planningMoves", "Planning next moves")}</span>
              </div>
            </MessageContent>
          </Message>
        </div>
      )}

      {/* Legacy streaming reasoning (v1) — keep above content while streaming */}
      {!isUser &&
        hasReasoning &&
        !hasOrderedReasoningParts &&
        latestMessage.isStreaming && (
        <div className="mb-0.5">
          <ThinkingBlock
            content={reasoningContent}
            isStreaming={!textContent && !hasToolCalls}
            isOpen={false}
          />
        </div>
      )}

      {/* User message — Message itself is `flex justify-end`; render the
          status dot as its first child so the dot sits to the LEFT of the
          bubble while MessageContent width cap keeps the bubble properly
          sized (self: max-w-[85%], other: max-w-[65%]).
          Wrapping the Message in another flex container collapsed it to
          min-content and made each character wrap). */}
      {isUser && (
        <Message
          from="user"
          basePath={basePath}
          userBubble={isSelfUser ? "self" : "other"}
          className="items-end gap-1.5"
        >
          <MessageStatusDot messageId={message.id} />
          <MessageContent>
            {textContent.trim().length > 0 ||
            (latestMessage.mentionActorIds?.length ?? 0) > 0 ||
            (latestMessage.userAttachments?.length ?? 0) > 0 ? (
              <UserMessageWithMentions
                content={textContent}
                basePath={basePath}
                leadingMentionActorIds={latestMessage.mentionActorIds}
                mentionDeliverySnapshot={latestMessage.mentionDeliverySnapshot}
                metadataAttachments={latestMessage.userAttachments}
                userBubble={isSelfUser ? "self" : "other"}
              />
            ) : null}
            <PendingAttachmentUploadSection
              messageId={message.id}
              surface={isSelfUser ? "self" : "other"}
              hasTextContent={
                textContent.trim().length > 0 ||
                (latestMessage.mentionActorIds?.length ?? 0) > 0 ||
                (latestMessage.userAttachments?.length ?? 0) > 0
              }
            />
          </MessageContent>
        </Message>
      )}

      {/* User message actions */}
      {isUser && !latestMessage.isStreaming && (
        <div className={cn("flex justify-end mt-1 pr-1 transition-opacity", copied ? "opacity-100" : "opacity-0 group-hover/msg:opacity-100")}>
          <button
            type="button"
            onClick={handleCopy}
            className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-xs text-muted-foreground/70 hover:text-foreground hover:bg-muted/40 transition-colors"
            title={copied ? t("common.copied", "Copied!") : t("common.copy", "Copy")}
          >
            {copied ? <Check className="h-3.5 w-3.5 text-green-500" /> : <Copy className="h-3.5 w-3.5" />}
            <span>{copied ? t("common.copied", "Copied!") : t("common.copy", "Copy")}</span>
          </button>
        </div>
      )}

      {/* Assistant message - either dynamic UI or text */}
      {!isUser && shouldRenderOrderedAssistantParts && !isDeferredProcess && (
        <div className="mt-2 space-y-1">
          {orderedProcessParts.length > 0 && !latestMessage.isStreaming ? (
            <AgentProcessCollapsible summary={orderedProcessSummary}>
              {orderedProcessParts.map((part) => renderAgentProcessPart(part, basePath))}
            </AgentProcessCollapsible>
          ) : null}
          {(latestMessage.isStreaming
            ? orderedRenderableParts
            : completedFinalTextParts
          ).map((part, index, arr) => {
            if (part.type === "reasoning") {
              if (!latestMessage.isStreaming) return null;
              const reasoningText = part.text || part.content || "";
              if (!reasoningText) return null;
              return (
                <ThinkingBlock
                  key={part.id}
                  content={reasoningText}
                  isStreaming={
                    index === arr.length - 1 && !textContent
                  }
                  isOpen={false}
                />
              );
            }
            if (part.type === "tool-call" && part.toolCall) {
              if (!latestMessage.isStreaming) return null;
              return <ToolCallCard key={part.id} toolCall={part.toolCall} />;
            }
            if (part.type !== "text") return null;
            const partText = part.text || part.content || "";
            if (!partText) return null;
            const isGrowingPart =
              latestMessage.isStreaming && index === arr.length - 1;
            return (
              <Message key={part.id} from="assistant" basePath={basePath}>
                <MessageContent>
                  <InlineDynamicUIContent
                    text={partText}
                    isStreaming={isGrowingPart}
                    sessionId={latestMessage.sessionId}
                    messageId={`${message.id}:${part.id}`}
                  />
                </MessageContent>
              </Message>
            );
          })}
          {showFallbackAssistantBody ? (
              <Message from="assistant" basePath={basePath}>
                <MessageContent>
                  <InlineDynamicUIContent
                    text={textContent}
                    isStreaming={false}
                    sessionId={latestMessage.sessionId}
                    messageId={message.id}
                  />
                </MessageContent>
              </Message>
            ) : null}
          {latestMessage.isStreaming && textContent && (
            <span className="inline-flex items-center gap-0.5 ml-1.5 align-middle">
              <span className="w-1.5 h-1.5 rounded-full bg-emerald-500 animate-[bounce_1s_ease-in-out_infinite]" />
              <span className="w-1.5 h-1.5 rounded-full bg-emerald-500 animate-[bounce_1s_ease-in-out_0.2s_infinite]" />
              <span className="w-1.5 h-1.5 rounded-full bg-emerald-500 animate-[bounce_1s_ease-in-out_0.4s_infinite]" />
            </span>
          )}
        </div>
      )}

      {!isUser && !shouldRenderOrderedAssistantParts && textContent && (
        <Message from="assistant" basePath={basePath}>
          <MessageContent>
            <InlineDynamicUIContent
              text={textContent}
              isStreaming={latestMessage.isStreaming}
              sessionId={latestMessage.sessionId}
              messageId={message.id}
            />
            {latestMessage.isStreaming && textContent && (
              <span className="inline-flex items-center gap-0.5 ml-1.5 align-middle">
                <span className="w-1.5 h-1.5 rounded-full bg-emerald-500 animate-[bounce_1s_ease-in-out_infinite]" />
                <span className="w-1.5 h-1.5 rounded-full bg-emerald-500 animate-[bounce_1s_ease-in-out_0.2s_infinite]" />
                <span className="w-1.5 h-1.5 rounded-full bg-emerald-500 animate-[bounce_1s_ease-in-out_0.4s_infinite]" />
              </span>
            )}
          </MessageContent>
        </Message>
      )}

      {!isUser &&
      !latestMessage.isStreaming &&
      latestMessage.replyAttachments &&
      latestMessage.replyAttachments.length > 0 ? (
        <div className="pl-1 max-w-full">
          <AgentReplyAttachments attachments={latestMessage.replyAttachments} />
        </div>
      ) : null}

      {!isUser && !latestMessage.isStreaming && latestMessage.knowledgeSources?.length ? (
        <div className="pl-1 max-w-full">
          <KnowledgeSources sources={latestMessage.knowledgeSources} />
        </div>
      ) : null}

      {!isUser &&
      !latestMessage.isStreaming &&
      activeTeamId &&
      latestMessage.memoryCitations &&
      latestMessage.memoryCitations.length > 0 ? (
        <div className="pl-1 max-w-full">
          <MemoryCitationsPill
            teamId={activeTeamId}
            citations={latestMessage.memoryCitations}
            sessionId={activeSessionId ?? undefined}
          />
        </div>
      ) : null}

      {!isUser &&
      !latestMessage.isStreaming &&
      activeTeamId &&
      inlineMemoryCandidates.length > 0 ? (
        <div className="pl-1 max-w-full">
          {inlineMemoryCandidates.map((cand) => (
            <MemoryCandidateCard
              key={cand.id}
              teamId={activeTeamId}
              candidate={cand}
              onDismissed={() =>
                setManualMemoryCandidate((cur) => (cur?.id === cand.id ? null : cur))
              }
            />
          ))}
        </div>
      ) : null}

      {/* Daemon interrupted AGENT_REPLY — after process/tools, scheme A */}
      {isInterruptedTurn ? (
        <div
          className="mt-1 flex max-w-[520px] flex-wrap items-baseline gap-x-2 gap-y-1 pl-1 text-[12.5px] leading-[1.5] text-ink-2"
          data-testid="interrupted-agent-reply"
        >
          <span
            className="inline-block h-1.5 w-1.5 shrink-0 translate-y-[-1px] rounded-[1px] bg-muted-foreground/70"
            aria-hidden
          />
          <span className="font-semibold">
            {t("chat.interrupt.stoppedTitle", "Stopped")}
          </span>
          <span className="font-mono text-[11px] text-faint">
            · {t("chat.interrupt.interruptedStatusLabel", "interrupted")}
          </span>
          <p className="mt-0.5 w-full text-[12.5px] leading-[1.55] text-muted-foreground">
            {t(
              "chat.interrupt.agentReplyBodyKept",
              "You interrupted this reply. Generated content is kept.",
            )}
          </p>
        </div>
      ) : null}

      {isApprovalTimeoutTurn ? (
        <div
          className="mt-1 flex max-w-[520px] flex-wrap items-baseline gap-x-2 gap-y-1 pl-1 text-[12.5px] leading-[1.5] text-ink-2"
          data-testid="approval-timeout-agent-reply"
        >
          <span
            className="inline-block h-1.5 w-1.5 shrink-0 translate-y-[-1px] rounded-[1px] bg-muted-foreground/70"
            aria-hidden
          />
          <span className="font-semibold">
            {t("chat.approvalTimeout.stoppedTitle", "Timed out")}
          </span>
          <span className="font-mono text-[11px] text-faint">
            · {t("chat.approvalTimeout.statusLabel", "approval timeout")}
          </span>
          <p className="mt-0.5 w-full text-[12.5px] leading-[1.55] text-muted-foreground">
            {t(
              "chat.approvalTimeout.description",
              "The runtime was detached after waiting too long for permission approval.",
            )}
          </p>
        </div>
      ) : null}

      {isIdleTimeoutTurn ? (
        <div
          className="mt-1 flex max-w-[520px] flex-wrap items-baseline gap-x-2 gap-y-1 pl-1 text-[12.5px] leading-[1.5] text-ink-2"
          data-testid="idle-timeout-agent-reply"
        >
          <span
            className="inline-block h-1.5 w-1.5 shrink-0 translate-y-[-1px] rounded-[1px] bg-muted-foreground/70"
            aria-hidden
          />
          <span className="font-semibold">
            {t("chat.idleTimeout.stoppedTitle", "Detached")}
          </span>
          <span className="font-mono text-[11px] text-faint">
            · {t("chat.idleTimeout.statusLabel", "idle timeout")}
          </span>
          <p className="mt-0.5 w-full text-[12.5px] leading-[1.55] text-muted-foreground">
            {t(
              "chat.idleTimeout.description",
              "The runtime was detached after prolonged inactivity.",
            )}
          </p>
        </div>
      ) : null}

      {/* Daemon no_final_reply AGENT_REPLY — tool-complete without prose */}
      {isNoFinalReplyTurn ? (
        <div
          className="mt-1 flex max-w-[520px] flex-wrap items-baseline gap-x-2 gap-y-1 pl-1 text-[12.5px] leading-[1.5] text-ink-2"
          data-testid="no-final-reply"
        >
          <span
            className="inline-block h-1.5 w-1.5 shrink-0 translate-y-[-1px] rounded-[1px] bg-muted-foreground/70"
            aria-hidden
          />
          <span className="font-semibold">
            {t("chat.noFinalReply.finishedTitle", "Turn finished")}
          </span>
          <span className="font-mono text-[11px] text-faint">
            · {t("chat.noFinalReply.statusLabel", "no final reply")}
          </span>
          <p className="mt-0.5 w-full text-[12.5px] leading-[1.55] text-muted-foreground">
            {t(
              "chat.noFinalReply.description",
              "No additional written reply was produced.",
            )}
          </p>
        </div>
      ) : null}

      {/* Daemon failed AGENT_REPLY — the provider errored out mid-turn. The
          thread-level SessionErrorAlert carries the provider's own words; this
          strip marks the turn itself so the reply is not read as an answer. */}
      {isFailedTurn ? (
        <div
          className="mt-1 flex max-w-[520px] flex-wrap items-baseline gap-x-2 gap-y-1 pl-1 text-[12.5px] leading-[1.5] text-ink-2"
          data-testid="turn-failed"
        >
          <span
            className="inline-block h-1.5 w-1.5 shrink-0 translate-y-[-1px] rounded-[1px] bg-amber-500/80"
            aria-hidden
          />
          <span className="font-semibold">
            {message.turnFailureReason && message.turnFailureReason !== "content_moderation"
              ? t("chat.turnFailed.notRunTitle", "Turn not run")
              : t("chat.turnFailed.failedTitle", "Turn failed")}
          </span>
          <span className="font-mono text-[11px] text-faint">
            ·{" "}
            {message.turnFailureReason === "insufficient_credits"
              ? t("chat.turnFailed.insufficientCreditsLabel", "team balance used up")
              : message.turnFailureReason === "quota_exceeded"
                ? t("chat.turnFailed.quotaExceededLabel", "quota used up")
                : message.turnFailureReason === "content_moderation"
                  ? t("chat.turnFailed.contentModerationLabel", "blocked by content moderation")
                  : t("chat.turnFailed.statusLabel", "provider error")}
          </span>
          <p className="mt-0.5 w-full text-[12.5px] leading-[1.55] text-muted-foreground">
            {message.turnFailureReason === "insufficient_credits"
              ? t(
                  "chat.turnFailed.insufficientCreditsDescription",
                  "The team's AI balance was used up, so this turn did not run. It works again as soon as credits are added.",
                )
              : message.turnFailureReason === "quota_exceeded"
                ? t(
                    "chat.turnFailed.quotaExceededDescription",
                    "Your personal AI quota for this period was used up, so this turn did not run.",
                  )
                : message.turnFailureReason === "content_moderation"
                  ? t(
                      "chat.turnFailed.contentModerationDescription",
                      "The model provider's content moderation blocked this reply. Retrying the same content will likely be blocked again — rephrase it, split it up, or switch model tier.",
                    )
                  : t(
                      "chat.turnFailed.description",
                      "The model provider errored out before a reply was produced. The work was not completed.",
                    )}
          </p>
        </div>
      ) : null}

      {/* Daemon unsupported native skill AGENT_REPLY — fail-closed turn outcome */}
      {isUnsupportedNativeSkillTurn ? (
        <div
          className="mt-1 flex max-w-[520px] flex-wrap items-baseline gap-x-2 gap-y-1 pl-1 text-[12.5px] leading-[1.5] text-ink-2"
          data-testid="unsupported-native-skill-reply"
        >
          <span
            className="inline-block h-1.5 w-1.5 shrink-0 translate-y-[-1px] rounded-[1px] bg-destructive/80"
            aria-hidden
          />
          <span className="font-semibold">
            {t("chat.unsupportedNativeSkill.failedTitle", "Skill not created")}
          </span>
          <span className="font-mono text-[11px] text-faint">
            ·{" "}
            {t(
              "chat.unsupportedNativeSkill.statusLabel",
              "unsupported directory",
            )}
          </span>
          <p className="mt-0.5 w-full text-[12.5px] leading-[1.55] text-muted-foreground">
            {t(
              "chat.unsupportedNativeSkill.description",
              "A skill was written under a native agent directory instead of through `amuxd skill`. Remove the native copy and recreate with `amuxd skill create`.",
            )}
          </p>
          {(message.nativeSkillViolations ?? []).map((v) => (
            <p
              key={`${v.slug}-${v.root}`}
              className="w-full font-mono text-[11px] text-faint"
            >
              {v.slug} · {v.root}
            </p>
          ))}
        </div>
      ) : null}

      {!isUser && activeSessionId && !latestMessage.isStreaming ? (
        <ThreadBadge
          parentSessionId={activeSessionId}
          messageId={message.id}
          message={latestMessage}
          hideThread={suppressThreadBadge}
          allowStartThread={allowStartThread}
          actionsRevealed={copied || actionsAlwaysVisible}
          metaSlot={replyCreditsMeta}
          copySlot={
            <>
              {shouldShowAssistantCopyAction ? (
                <MessageActionIconButton
                  label={copied ? t("common.copied", "Copied!") : t("common.copy", "Copy")}
                  onClick={handleCopy}
                  testId="message-copy-action"
                >
                  {copied ? (
                    <Check className="h-3.5 w-3.5 text-green-500" />
                  ) : (
                    <Copy className="h-3.5 w-3.5" />
                  )}
                </MessageActionIconButton>
              ) : null}
              {activeTeamId && shouldShowAssistantCopyAction ? (
                <MessageActionIconButton
                  label={t("teamMemory.saveMessageAction", "记入记忆")}
                  onClick={() => void handleSaveToMemory()}
                  testId="message-save-memory-action"
                >
                  {savingMemory ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <BookmarkPlus className="h-3.5 w-3.5" />
                  )}
                </MessageActionIconButton>
              ) : null}
            </>
          }
        />
      ) : null}

      {/* Tool calls — only while streaming on fallback path; completed uses process shell above */}
      {!isUser &&
        hasToolCalls &&
        !hasOrderedToolParts &&
        latestMessage.isStreaming && (
        <div className="mt-1 space-y-0.5 pl-1">
          {latestMessage.toolCalls!.map((toolCall) => (
            <ToolCallCard key={toolCall.id} toolCall={toolCall} />
          ))}
        </div>
      )}

      {/* An agent created an app in this turn: offer to link the session (#1885) */}
      {!isUser && !latestMessage.isStreaming && <AppLinkPrompt message={latestMessage} />}

      {!isUser &&
      !latestMessage.isStreaming &&
      replyCreditsMeta &&
      !activeSessionId ? (
        <div
          className={cn(
            "mt-1 flex items-center pl-1 transition-opacity",
            actionsAlwaysVisible
              ? "opacity-100"
              : "opacity-0 group-hover/msg:opacity-100",
          )}
        >
          {replyCreditsMeta}
        </div>
      ) : null}

      {/* Token usage summary for assistant messages */}
      {!isUser && !latestMessage.isStreaming && latestMessage.tokens && !tokenGroupInfo?.hideTokenUsage && (
        <div className="pl-1 group">
          <div className="flex items-start gap-2">
            {tokenGroupInfo?.groupSummary ? (
              <MessageTokenSummary summary={tokenGroupInfo.groupSummary} />
            ) : (
              <MessageTokenUsage tokens={latestMessage.tokens} cost={latestMessage.cost} />
            )}
          </div>
          {showStarRating && (
            <MessageStarRating
              sessionId={latestMessage.sessionId}
              messageId={latestMessage.id}
            />
          )}
        </div>
      )}
    </div>
  );
});
