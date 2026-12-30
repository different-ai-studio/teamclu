import * as React from "react";
import { useTranslation } from 'react-i18next';
import { Plus, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import {
  PromptInput,
  PromptInputBody,
  PromptInputFooter,
  PromptInputTextarea,
  PromptInputTools,
  PromptInputSubmit,
  usePromptInputContext,
  useInsertSkillMention,
  useInsertPageLink,
  type PromptInputMessage,
} from "@/packages/ai/prompt-input";
import { textHasMemberMentionTokens } from "@/lib/actor/member-mention-token";
import {
  createInsertHashFile,
  createInsertHashSessionAttachment,
  createInsertFileMention,
  createInsertMention,
  createInsertAgentMention,
  createInsertKnowledgeRequest,
  type AttachedAgent,
} from "@/packages/ai/prompt-input-insert-hooks";
import { FileMentionPopover } from "./FileMentionPopover";
import { MentionPopover } from "./MentionPopover";
import { playAgentMentionFly } from "./agent-mention-fly";
import { AgentSelectorDock } from "./AgentSelectorDock";
import { EngagedAgentOfflineBanner } from "./EngagedAgentOfflineBanner";
import { OfflineSendConfirmDialog } from "./OfflineSendConfirmDialog";
import type { EngagedAgentUiEntry } from "@/hooks/use-engaged-agent-ui-states";
import { hasAnyNonReadyEngaged } from "@/hooks/use-engaged-agent-ui-states";
import { useOfflineSendPreferenceStore } from "@/stores/offline-send-preference-store";
import { ComposerStack, type ActiveStreamingAgent } from "./ComposerStack";
import { AgentNotPermittedNotice } from "./AgentNotPermittedNotice";
import type { Todo, PendingQuestionState } from "@/stores/session-types";
import { CommandPopover } from "./CommandPopover";
import type { Command as ChatCommand } from "./CommandPopover";
import { FileInputButton, type FileInputButtonHandle } from "./FileInputButton";
import { ComposerPlusMenu, type ComposerPlusAction } from "./ComposerPlusMenu";
import { ContextUsageBadge } from "./ContextUsageBadge";
import { KnowledgeModeSelect } from "./KnowledgeModeSelect";
import { PermissionApprovalModeSelect } from "./PermissionApprovalModeSelect";
import { type QueuedMessage } from "@/stores/session-types";
import {
  composerDraftKey,
  useComposerDraftStore,
} from "@/stores/composer-draft-store";
import { useComposerInsertStore } from "@/stores/composer-insert";
import { useWorkspaceStore } from "@/stores/workspace";
import { useUIStore } from "@/stores/ui";
import { exceedsNonImageLimit, isImageFile } from "@/lib/attachments/attachment-constants";
import { desktopPathForFile } from "@/lib/workspace/read-desktop-files";
import type { ComposerAttachment, LocalPathAttachment } from "@/lib/attachments/composer-attachment";
import {
  ComposerCloudFileChip,
  ComposerLocalFileChip,
} from "@/components/chat/message-attachment-chip";
import { textHasSessionAttachmentTokens } from "@/lib/attachments/session-attachment-token";
import {
  VoiceInputControl,
  VoiceRecordingStatus,
} from "./VoiceInputControl";
import type {
  VoiceRoute,
  VoiceSegment,
} from "@/lib/voice/local-voice-input";

// ─── Popover wrappers (need PromptInput context for useInsertFileMention) ───

function FileMentionPopoverWrapper({
  activeSessionId,
  open,
  onOpenChange,
  searchQuery,
  onSearchChange,
  useHashTrigger,
  onBack,
}: {
  activeSessionId: string | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  searchQuery: string;
  onSearchChange: (query: string) => void;
  useHashTrigger: boolean;
  onBack?: () => void;
}) {
  const context = usePromptInputContext();
  const insertFileMention = React.useMemo(
    () => useHashTrigger ? createInsertHashFile(context) : createInsertFileMention(context),
    [context, useHashTrigger],
  );
  const insertSessionAttachment = React.useMemo(
    () => createInsertHashSessionAttachment(context),
    [context],
  );
  const handleOpenChange = React.useCallback((next: boolean) => {
    if (!next) context.clearTriggerRefs?.();
    onOpenChange(next);
  }, [context, onOpenChange]);

  return (
    <FileMentionPopover
      activeSessionId={activeSessionId}
      open={open}
      onOpenChange={handleOpenChange}
      searchQuery={searchQuery}
      onSearchChange={onSearchChange}
      onSelect={insertFileMention}
      onSelectSessionAttachment={insertSessionAttachment}
      onBack={onBack}
    />
  );
}

function MentionPopoverWrapper({
  open,
  onOpenChange,
  searchQuery,
  mentionSessionId,
  engagedAgents,
  onEngageAgent,
  onRemoveAgent,
  onAgentPlaced,
  onBack,
}: {
  open: boolean;
  onOpenChange: (next: boolean) => void;
  searchQuery: string;
  mentionSessionId: string | null;
  engagedAgents: AttachedAgent[];
  onEngageAgent: (agent: AttachedAgent) => void;
  onRemoveAgent: (agentId: string) => void;
  onAgentPlaced: (agent: AttachedAgent, placement: { fromRect: DOMRect | null }) => void;
  onBack?: () => void;
}) {
  const context = usePromptInputContext();
  const insertMember = React.useMemo(() => createInsertMention(context), [context]);
  const insertAgent = React.useMemo(
    () => createInsertAgentMention(context, onEngageAgent, onAgentPlaced),
    [context, onEngageAgent, onAgentPlaced],
  );
  const insertKnowledge = React.useMemo(() => createInsertKnowledgeRequest(context), [context]);
  const engagedAgent = engagedAgents[0] ?? null;
  const handleOpenChange = React.useCallback((next: boolean) => {
    if (!next) context.clearTriggerRefs?.();
    onOpenChange(next);
  }, [context, onOpenChange]);
  return (
    <MentionPopover
      open={open}
      onOpenChange={handleOpenChange}
      searchQuery={searchQuery}
      sessionId={mentionSessionId}
      engagedAgent={engagedAgent}
      engagedAgentIds={engagedAgents.map((agent) => agent.id)}
      onSelectMember={(person, options) => {
        if (options?.clearEngagedAgent && engagedAgent) {
          onRemoveAgent(engagedAgent.id);
        }
        insertMember(person);
      }}
      onSelectAgent={(agent) => insertAgent(agent)}
      onSelectKnowledge={insertKnowledge}
      onBack={onBack}
    />
  );
}

function CommandPopoverWrapper({
  activeSessionId,
  open,
  onOpenChange,
  searchQuery,
  onBack,
}: {
  activeSessionId: string | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  searchQuery: string;
  onBack?: () => void;
}) {
  const context = usePromptInputContext();
  const insertSkillMention = useInsertSkillMention();
  const handleOpenChange = React.useCallback((next: boolean) => {
    if (!next) context.clearTriggerRefs?.();
    onOpenChange(next);
  }, [context, onOpenChange]);

  const handleSelect = React.useCallback((command: ChatCommand & { _type?: 'role' | 'skill' | 'command' }) => {
    console.log('[CommandPopoverWrapper] 🎯 handleSelect called, command:', command.name, 'type:', command._type);
    const type = command._type || 'skill'; // Default to skill for backward compatibility
    insertSkillMention(command.name, type);
    console.log('[CommandPopoverWrapper] ✅ insertSkillMention called');
    handleOpenChange(false);
  }, [insertSkillMention, handleOpenChange]);

  return (
    <CommandPopover
      activeSessionId={activeSessionId}
      open={open}
      onOpenChange={handleOpenChange}
      searchQuery={searchQuery}
      onSelect={handleSelect}
      onBack={onBack}
    />
  );
}

// ─── Feature flag: gates the @/# swap introduced in the mention-redesign ────
const REDESIGN_ON = import.meta.env.VITE_MENTION_REDESIGN !== 'false';

// ─── Main input area ────────────────────────────────────────────────────────

interface ChatInputAreaProps {
  activeSessionId: string | null;
  /** Session for permission cards / approval mode (defaults to activeSessionId). */
  permissionSessionId?: string | null;
  /** Session for @-mention participant roster (defaults to activeSessionId). */
  mentionSessionId?: string | null;
  compact: boolean;
  pendingFiles: ComposerAttachment[];
  onAppendPendingFiles: (files: ComposerAttachment[]) => void;
  onRemovePendingFile: (index: number) => void;
  onSubmit: (message: PromptInputMessage) => void;
  onVoiceSegment: (
    segment: VoiceSegment,
    sessionId: string,
    route: VoiceRoute,
  ) => Promise<void>;
  /** When true, placeholder suggests queuing another message while agents run. */
  isStreaming: boolean;
  messageQueue: QueuedMessage[];
  onRemoveFromQueue: (id: string) => void;
  onHeightChange?: (height: number) => void;
  /** Called when the composer editor receives focus (used to pause scroll follow while reading). */
  onComposerFocus?: () => void;
  bottomOffsetPx?: number;
  /** Plan + queue rows rendered inside the unified composer stack (above input). */
  stackTodos?: Todo[];
  stackQueue?: QueuedMessage[];
  planSlotHidden?: boolean;
  /** When set, question UI renders in ComposerStack and the text input is hidden. */
  pendingQuestion?: PendingQuestionState | null;
  engagedAgents: AttachedAgent[];
  engagedUiEntries?: EngagedAgentUiEntry[];
  agentToRuntimeId?: Map<string, string>;
  agentToBackendType?: Map<string, string>;
  localDaemonAgent?: AttachedAgent | null;
  onSwitchToLocalAgent?: (agent: AttachedAgent) => void;
  onRetryOfflineAgents?: () => void;
  onEngageAgent: (agent: AttachedAgent) => void;
  onRemoveAgent: (agentId: string) => void;
  /** Solo (1 human + 1 agent): pill is always on and cannot be removed. */
  agentMentionLocked?: boolean;
  /** Resolved session model — sizes the context-usage bar. */
  sessionModelId?: string;
  activeStreamingAgents?: ReadonlyArray<ActiveStreamingAgent>;
  onInterruptAgent?: (agentId: string) => void;
  /** Main composer owns voice and file-drop inserts. The thread composer does not. */
  captureGlobalInserts?: boolean;
  /** When true, a new session is being created from the first message; blocks duplicate submits. */
  isCreatingSession?: boolean;
  /** overlay = float over MessageList (main chat); inline = flex footer (thread panel). */
  inputLayout?: "overlay" | "inline";
}

function ComposerSubmitButton({
  inputValue,
  pendingFiles,
  isCreatingSession = false,
}: {
  inputValue: string;
  pendingFiles: ComposerAttachment[];
  isCreatingSession?: boolean;
}) {
  const { mentions } = usePromptInputContext();
  const normalizedInput = String(inputValue ?? "");
  const canSend =
    Boolean(normalizedInput.trim()) ||
    pendingFiles.length > 0 ||
    mentions.length > 0 ||
    textHasMemberMentionTokens(normalizedInput) ||
    textHasSessionAttachmentTokens(normalizedInput);

  return (
    <PromptInputSubmit
      status={isCreatingSession ? "submitted" : "ready"}
      disabled={isCreatingSession || !canSend}
    />
  );
}

function PageLinkInsertBridge() {
  const insertPageLink = useInsertPageLink();
  const pageLinkInsertRequestId = useUIStore((s) => s.pageLinkInsertRequestId);
  const pendingPageLink = useUIStore((s) => s.pendingPageLinkInsert);
  const insertRef = React.useRef(insertPageLink);
  insertRef.current = insertPageLink;
  const consumedRequestIdRef = React.useRef(0);

  React.useEffect(() => {
    if (pageLinkInsertRequestId <= 0) return;
    if (pageLinkInsertRequestId === consumedRequestIdRef.current) return;
    if (!pendingPageLink) return;
    consumedRequestIdRef.current = pageLinkInsertRequestId;
    insertRef.current(pendingPageLink);
  }, [pageLinkInsertRequestId, pendingPageLink]);

  return null;
}

export function ChatInputArea({
  activeSessionId,
  permissionSessionId: permissionSessionIdProp,
  mentionSessionId: mentionSessionIdProp,
  compact,
  pendingFiles,
  onAppendPendingFiles,
  onRemovePendingFile,
  onSubmit,
  onVoiceSegment,
  isStreaming,
  messageQueue: _messageQueue,
  onRemoveFromQueue: _onRemoveFromQueue,
  onHeightChange,
  onComposerFocus,
  bottomOffsetPx = 0,
  stackTodos = [],
  stackQueue = [],
  planSlotHidden = false,
  pendingQuestion = null,
  engagedAgents = [],
  engagedUiEntries = [],
  agentToRuntimeId = new Map(),
  agentToBackendType = new Map(),
  localDaemonAgent = null,
  onSwitchToLocalAgent,
  onRetryOfflineAgents,
  onEngageAgent = () => {},
  onRemoveAgent = () => {},
  agentMentionLocked = false,
  sessionModelId,
  activeStreamingAgents = [],
  onInterruptAgent,
  captureGlobalInserts = true,
  isCreatingSession = false,
  inputLayout = "overlay",
}: ChatInputAreaProps) {
  const { t, i18n } = useTranslation();
  const mentionSessionId = mentionSessionIdProp ?? activeSessionId;
  const agentDockRef = React.useRef<HTMLDivElement>(null);
  const draftPreselectedActor = useUIStore((s) => s.draftPreselectedActor);
  const mentionCue = React.useMemo(() => {
    const names = engagedAgents
      .map((agent) => agent.displayName.trim())
      .filter(Boolean);
    if (names.length === 0) return null;
    const name = new Intl.ListFormat(i18n.language, {
      type: "conjunction",
      style: "narrow",
    }).format(names);
    return t(
      "chat.sessionAgent.mentionKeptHint",
      "Later messages automatically mention {{name}}",
      { name },
    );
  }, [engagedAgents, i18n.language, t]);
  const handleAgentPlaced = React.useCallback((agent: AttachedAgent, placement: { fromRect: DOMRect | null }) => {
    playAgentMentionFly({
      name: agent.displayName,
      from: placement.fromRect,
      dock: agentDockRef.current,
      agentId: agent.id,
    });
  }, []);
  const permissionSessionId = permissionSessionIdProp ?? activeSessionId;

  // Subscribe to this session's draft only, so keystrokes do not re-render MessageList.
  const draftKey = composerDraftKey(activeSessionId);
  const inputValue = useComposerDraftStore((s) => s.textByKey[draftKey] ?? "");

  const handleInputChange = React.useCallback(
    (nextValue: string) => {
      useComposerDraftStore.getState().setText(draftKey, nextValue);
    },
    [draftKey],
  );

  // Voice input / "Add to Agent": append transcript or file mention to input.
  // The thread composer leaves this to the main one, or both would fight.
  React.useEffect(() => {
    if (!captureGlobalInserts) return;
    const unregister = useComposerInsertStore.getState().registerInsertToChatHandler(
      (transcript) => {
        const store = useComposerDraftStore.getState();
        const prev = store.text(draftKey);
        const mentionMatch = transcript.match(/@\{([^}]+)\}/);
        if (mentionMatch && prev.includes(mentionMatch[0])) return;
        store.setText(draftKey, prev + (prev ? " " : "") + transcript);
      },
    );
    return unregister;
  }, [captureGlobalInserts, draftKey]);

  // # file reference states
  const [filePopoverOpen, setFilePopoverOpen] = React.useState(false);
  const [hashSearchQuery, setHashSearchQuery] = React.useState("");

  // @ mention states
  const [mentionPopoverOpen, setMentionPopoverOpen] = React.useState(false);
  const [mentionSearchQuery, setMentionSearchQuery] = React.useState("");

  // / command states
  const [commandPopoverOpen, setCommandPopoverOpen] = React.useState(false);
  const [commandSearchQuery, setCommandSearchQuery] = React.useState("");
  const [plusMenuOpen, setPlusMenuOpen] = React.useState(false);
  const [plusPicker, setPlusPicker] = React.useState<Exclude<ComposerPlusAction, "upload"> | null>(null);
  const filePickerRef = React.useRef<FileInputButtonHandle>(null);

  const closePlusUi = React.useCallback(() => {
    setPlusMenuOpen(false);
    setPlusPicker(null);
  }, []);

  const closeTypedPickers = React.useCallback(() => {
    setFilePopoverOpen(false);
    setHashSearchQuery("");
    setMentionPopoverOpen(false);
    setMentionSearchQuery("");
    setCommandPopoverOpen(false);
    setCommandSearchQuery("");
  }, []);

  const overlayOpen = plusMenuOpen || plusPicker !== null;

  const handleOverlayEscape = React.useCallback(() => {
    if (plusPicker) {
      setPlusPicker(null);
      setPlusMenuOpen(true);
      return;
    }
    setPlusMenuOpen(false);
  }, [plusPicker]);

  const handlePlusSelect = React.useCallback((action: ComposerPlusAction) => {
    setPlusMenuOpen(false);
    if (action === "upload") {
      setPlusPicker(null);
      filePickerRef.current?.openPicker();
      return;
    }
    closeTypedPickers();
    setPlusPicker(action);
  }, [closeTypedPickers]);

  const handlePlusBack = React.useCallback(() => {
    setPlusPicker(null);
    setPlusMenuOpen(true);
  }, []);

  // v2: Plan mode removed.

  // Handle file paths dropped from file tree - insert as @{filepath} mention (same as "Add to Agent")
  const handleFilePathsDrop = React.useCallback((paths: string[]) => {
    const wsPath = useWorkspaceStore.getState().workspacePath;
    for (const path of paths) {
      let displayPath = path;
      if (wsPath && path.startsWith(wsPath)) {
        displayPath = path.slice(wsPath.length + 1);
      }
      // Read current text inside the loop — each insert updates this session's draft.
      const currentText = useComposerDraftStore.getState().text(draftKey);
      if (currentText.includes(`@{${displayPath}}`)) continue;
      const mention = `@{${displayPath}} `;
      useComposerInsertStore.getState().insertToChat(mention);
    }
  }, [draftKey]);

  const handleIncomingFiles = React.useCallback((files: File[]) => {
    const accepted = files.filter((f) => !exceedsNonImageLimit(f));
    const oversize = files.filter((f) => exceedsNonImageLimit(f)).map((f) => f.name);
    if (oversize.length > 0) {
      void import("sonner").then(({ toast }) => {
        toast.error(
          oversize.length === 1
            ? t("chat.attachmentTooLarge", '"{{name}}" exceeds the 20MB limit', { name: oversize[0] })
            : t("chat.attachmentsTooLarge", "{{count}} files exceed the 20MB limit", { count: oversize.length }),
        );
      });
    }
    if (accepted.length > 0) {
      onAppendPendingFiles(accepted.map((file) => {
        const path = desktopPathForFile(file);
        return path ? { kind: "cloud" as const, file, path } : { kind: "cloud" as const, file };
      }));
    }
  }, [onAppendPendingFiles, t]);

  const handleLocalPaths = React.useCallback((items: LocalPathAttachment[]) => {
    if (items.length === 0) return;
    onAppendPendingFiles(items.map((item) => ({ kind: "local", ...item })));
  }, [onAppendPendingFiles]);

  const imagePreviewUrls = React.useMemo(() => {
    return pendingFiles
      .filter((item) => item.kind === "cloud" && isImageFile(item.file))
      .map((item) => URL.createObjectURL(item.kind === "cloud" ? item.file : new File([], "")));
  }, [pendingFiles]);

  // Revoke preview URLs on cleanup
  React.useEffect(() => {
    return () => {
      imagePreviewUrls.forEach((url) => URL.revokeObjectURL(url));
    };
  }, [imagePreviewUrls]);

  const [offlineConfirmOpen, setOfflineConfirmOpen] = React.useState(false);
  const [pendingSubmitMessage, setPendingSubmitMessage] =
    React.useState<PromptInputMessage | null>(null);
  const [dismissConfirmChecked, setDismissConfirmChecked] = React.useState(false);
  const offlineDismissed = useOfflineSendPreferenceStore((s) =>
    activeSessionId ? !!s.dismissedBySession[activeSessionId] : false,
  );

  const flushSubmit = React.useCallback(
    (message: PromptInputMessage) => {
      if (dismissConfirmChecked && activeSessionId) {
        useOfflineSendPreferenceStore.getState().dismissForSession(activeSessionId);
      }
      setOfflineConfirmOpen(false);
      setPendingSubmitMessage(null);
      setDismissConfirmChecked(false);
      onSubmit(message);
    },
    [onSubmit, dismissConfirmChecked, activeSessionId],
  );

  const handleSubmit = React.useCallback(
    (message: PromptInputMessage) => {
      if (isCreatingSession) return;
      const needsConfirm =
        engagedUiEntries.length > 0 &&
        hasAnyNonReadyEngaged(engagedUiEntries) &&
        activeSessionId &&
        !offlineDismissed;
      if (needsConfirm) {
        setPendingSubmitMessage(message);
        setOfflineConfirmOpen(true);
        return;
      }
      onSubmit(message);
    },
    [onSubmit, engagedUiEntries, activeSessionId, offlineDismissed, isCreatingSession],
  );

  // Measure height and report to parent via ResizeObserver
  // Round to nearest integer to prevent sub-pixel oscillation feedback loops
  const rootRef = React.useRef<HTMLDivElement>(null);
  const lastReportedHeight = React.useRef(0);
  const composerFocusRequestId = useUIStore((s) => s.composerFocusRequestId);
  React.useEffect(() => {
    if (composerFocusRequestId <= 0) return;
    requestAnimationFrame(() => {
      const editor = rootRef.current?.querySelector<HTMLElement>(
        '[data-testid="v2-composer-editor"]',
      );
      editor?.focus();
    });
  }, [composerFocusRequestId]);

  React.useEffect(() => {
    if (!onComposerFocus) return;
    const root = rootRef.current;
    if (!root) return;
    const handleFocusIn = (event: FocusEvent) => {
      const target = event.target;
      if (!(target instanceof HTMLElement)) return;
      if (!target.closest('[data-testid="v2-composer-editor"]')) return;
      onComposerFocus();
    };
    root.addEventListener("focusin", handleFocusIn);
    return () => root.removeEventListener("focusin", handleFocusIn);
  }, [onComposerFocus]);

  React.useEffect(() => {
    const el = rootRef.current;
    if (!el || !onHeightChange) return;
    const ro = new ResizeObserver((entries) => {
      for (const entry of entries) {
        const raw = entry.borderBoxSize?.[0]?.blockSize ?? entry.target.getBoundingClientRect().height;
        const rounded = Math.round(raw);
        if (rounded !== lastReportedHeight.current) {
          lastReportedHeight.current = rounded;
          onHeightChange(rounded);
        }
      }
    });
    ro.observe(el);
    const initial = Math.round(el.getBoundingClientRect().height);
    lastReportedHeight.current = initial;
    onHeightChange(initial);
    return () => ro.disconnect();
  }, [onHeightChange]);

  const inputShell = (
    <div
      ref={rootRef}
      data-testid="chat-input-area"
      style={inputLayout === "overlay" && bottomOffsetPx ? { bottom: bottomOffsetPx } : undefined}
      className={cn(
        "z-20",
        inputLayout === "inline"
          ? "relative shrink-0 px-0 py-0"
          : compact
            ? "pointer-events-none absolute bottom-0 left-0 right-0 bg-background px-2 pb-2 pt-2"
            : "pointer-events-none absolute bottom-0 left-0 right-0 bg-gradient-to-t from-background from-[42%] via-background/92 to-transparent px-4 pb-6 pt-8",
      )}
    >
      <div
        className={cn(
          "relative z-10 w-full",
          inputLayout === "overlay" && "pointer-events-auto",
          compact ? "" : "mx-auto max-w-3xl",
        )}
      >
        {!compact ? (
          <div
            aria-hidden
            className="pointer-events-none absolute inset-x-0 top-0 -bottom-7 -z-10 bg-background"
          />
        ) : null}
        <AgentNotPermittedNotice sessionId={activeSessionId} />
        <ComposerStack
          agents={onInterruptAgent ? activeStreamingAgents : []}
          onInterrupt={onInterruptAgent}
          todos={stackTodos}
          queue={stackQueue}
          onRemoveFromQueue={_onRemoveFromQueue}
          planSlotHidden={planSlotHidden}
          permissionSessionId={permissionSessionId}
          pendingQuestion={pendingQuestion}
        >
          <PromptInput
            value={inputValue}
            onValueChange={handleInputChange}
            undoScope={activeSessionId ?? (draftPreselectedActor ? `actor:${draftPreselectedActor.id}` : "draft")}
            onSubmit={handleSubmit}
            onFilesChange={handleIncomingFiles}
            onLocalPathsChange={handleLocalPaths}
            onFilePathsDrop={handleFilePathsDrop}
            overlayOpen={overlayOpen}
            onOverlayEscape={handleOverlayEscape}
            onHashTrigger={REDESIGN_ON ? (query) => {
              closePlusUi();
              setHashSearchQuery(query);
              setFilePopoverOpen(true);
            } : undefined}
            onHashClose={REDESIGN_ON ? () => {
              setFilePopoverOpen(false);
              setHashSearchQuery("");
              setPlusPicker((current) => current === "file" ? null : current);
            } : undefined}
            onMentionTrigger={REDESIGN_ON
              ? (query) => { closePlusUi(); setMentionSearchQuery(query); setMentionPopoverOpen(true); }
              : (query) => { closePlusUi(); setHashSearchQuery(query); setFilePopoverOpen(true); }
            }
            onMentionClose={REDESIGN_ON
              ? () => { setMentionPopoverOpen(false); setMentionSearchQuery(""); setPlusPicker((current) => current === "mention" ? null : current); }
              : () => { setFilePopoverOpen(false); setHashSearchQuery(""); setPlusPicker((current) => current === "file" ? null : current); }
            }
            onCommandTrigger={(query) => {
              closePlusUi();
              setCommandSearchQuery(query);
              setCommandPopoverOpen(true);
            }}
            onCommandClose={() => {
              setCommandPopoverOpen(false);
              setCommandSearchQuery("");
              setPlusPicker((current) => current === "command" ? null : current);
            }}
            multiple
            className="relative z-10 w-full"
          >
          <PageLinkInsertBridge />
          {/* Agent chips: removed — agent is shown in AgentSelectorDock (bottom-left) instead */}

          {pendingFiles.length > 0 && (
            <div className="flex flex-wrap gap-1.5 px-4 pt-3 pb-2">
              {pendingFiles.map((item, index) => {
                if (item.kind === "local") {
                  return (
                    <ComposerLocalFileChip
                      key={`pending-local-${item.path}-${index}`}
                      name={item.name}
                      size={item.size}
                      path={item.path}
                      onRemove={() => onRemovePendingFile(index)}
                    />
                  );
                }

                const file = item.file;
                if (isImageFile(file)) {
                  const previewIndex = pendingFiles
                    .slice(0, index + 1)
                    .filter((entry) => entry.kind === "cloud" && isImageFile(entry.file)).length - 1;
                  return (
                    <div key={`pending-img-${file.name}-${index}`} title={file.name} className="relative group shrink-0">
                      <div className="relative size-12 rounded border bg-muted/50 overflow-hidden">
                        <img
                          src={imagePreviewUrls[previewIndex]}
                          alt={file.name}
                          className="h-full w-full object-cover"
                        />
                        <button
                          type="button"
                          onClick={() => onRemovePendingFile(index)}
                          className="absolute top-0 right-0 p-0.5 rounded-full bg-black/60 text-white opacity-0 group-hover:opacity-100 transition-opacity"
                        >
                          <X className="h-2.5 w-2.5" />
                        </button>
                      </div>
                    </div>
                  );
                }

                return (
                  <ComposerCloudFileChip
                    key={`pending-file-${file.name}-${index}`}
                    name={file.name}
                    onRemove={() => onRemovePendingFile(index)}
                  />
                );
              })}
            </div>
          )}

          {engagedUiEntries.length > 0 ? (
            <EngagedAgentOfflineBanner
              entries={engagedUiEntries}
              localDaemonAgent={localDaemonAgent}
              onRemoveAgent={onRemoveAgent}
              onSwitchToLocalAgent={onSwitchToLocalAgent}
              onRetryOffline={onRetryOfflineAgents}
              onRebindToCurrentTeam={() => useUIStore.getState().openSettings('daemonGeneral')}
              agentMentionLocked={agentMentionLocked}
            />
          ) : null}

          <VoiceRecordingStatus sessionId={activeSessionId} />
          <PromptInputBody>
            <PromptInputTextarea
              placeholder={
                isStreaming
                  ? t('chat.inputPlaceholderContinue', 'Continue typing...')
                  : pendingFiles.length > 0
                    ? t('chat.inputPlaceholderDescription', 'Add a description...')
                    : inputLayout === "inline"
                      ? t('thread.inputPlaceholder', 'Continue in thread…')
                      : t('chat.inputPlaceholderMention', 'Mention with @, reference files with #...')
              }
            />
          </PromptInputBody>

          {/* Popovers (inside PromptInput for context) */}
          <ComposerPlusMenu
            open={plusMenuOpen}
            onOpenChange={setPlusMenuOpen}
            onSelect={handlePlusSelect}
            showMention={REDESIGN_ON}
          />
          <FileMentionPopoverWrapper
            activeSessionId={activeSessionId}
            open={filePopoverOpen || plusPicker === "file"}
            onOpenChange={(open) => {
              setFilePopoverOpen(open);
              if (!open) setPlusPicker((current) => current === "file" ? null : current);
            }}
            searchQuery={plusPicker === "file" ? "" : hashSearchQuery}
            onSearchChange={setHashSearchQuery}
            useHashTrigger={REDESIGN_ON}
            onBack={plusPicker === "file" ? handlePlusBack : undefined}
          />
          {REDESIGN_ON && (
            <MentionPopoverWrapper
              open={mentionPopoverOpen || plusPicker === "mention"}
              onOpenChange={(open) => {
                setMentionPopoverOpen(open);
                if (!open) setPlusPicker((current) => current === "mention" ? null : current);
              }}
              searchQuery={plusPicker === "mention" ? "" : mentionSearchQuery}
              mentionSessionId={mentionSessionId}
              engagedAgents={engagedAgents}
              onEngageAgent={onEngageAgent}
              onRemoveAgent={onRemoveAgent}
              onAgentPlaced={handleAgentPlaced}
              onBack={plusPicker === "mention" ? handlePlusBack : undefined}
            />
          )}
          <CommandPopoverWrapper
            activeSessionId={activeSessionId}
            open={commandPopoverOpen || plusPicker === "command"}
            onOpenChange={(open) => {
              setCommandPopoverOpen(open);
              if (!open) setPlusPicker((current) => current === "command" ? null : current);
            }}
            searchQuery={plusPicker === "command" ? "" : commandSearchQuery}
            onBack={plusPicker === "command" ? handlePlusBack : undefined}
          />

          <PromptInputFooter>
            <PromptInputTools>
              <Button
                type="button"
                variant="ghost"
                size="icon"
                data-composer-plus-trigger=""
                data-testid="composer-plus-button"
                className="h-8 w-8 shrink-0 text-muted-foreground hover:text-foreground"
                aria-label={t("chat.composerPlus.title", "Add")}
                aria-expanded={plusMenuOpen || plusPicker !== null}
                onClick={() => {
                  if (plusMenuOpen || plusPicker) {
                    closePlusUi();
                    return;
                  }
                  closeTypedPickers();
                  setPlusMenuOpen(true);
                }}
              >
                <Plus className="h-4 w-4" />
              </Button>
              <FileInputButton
                ref={filePickerRef}
                showTrigger={false}
                onFilesSelected={handleIncomingFiles}
                onLocalPaths={handleLocalPaths}
              />
              <VoiceInputControl
                sessionId={activeSessionId}
                engagedAgents={engagedAgents}
                onSegment={onVoiceSegment}
              />
              <PermissionApprovalModeSelect
                sessionId={permissionSessionId}
                iconOnly={inputLayout === "inline"}
              />
              <KnowledgeModeSelect
                sessionId={activeSessionId}
                iconOnly={inputLayout === "inline"}
              />

              {/* Engaged agent pills — model is chosen per agent on each pill. */}
              <div ref={agentDockRef} className="contents">
                <AgentSelectorDock
                  activeSessionId={activeSessionId}
                  engagedAgents={engagedAgents}
                  engagedUiEntries={engagedUiEntries}
                  agentToRuntimeId={agentToRuntimeId}
                  agentToBackendType={agentToBackendType}
                  onRemoveAgent={onRemoveAgent}
                  agentMentionLocked={agentMentionLocked}
                  mentionCue={mentionCue}
                />
              </div>
            </PromptInputTools>

            <div className="flex shrink-0 items-center gap-2">
              <ContextUsageBadge modelId={sessionModelId} />
              <ComposerSubmitButton
                inputValue={inputValue}
                pendingFiles={pendingFiles}
                isCreatingSession={isCreatingSession}
              />
            </div>
          </PromptInputFooter>
          </PromptInput>

          <OfflineSendConfirmDialog
            open={offlineConfirmOpen}
            onOpenChange={(open) => {
              setOfflineConfirmOpen(open);
              if (!open) setPendingSubmitMessage(null);
            }}
            entries={engagedUiEntries}
            dismissForSession={dismissConfirmChecked}
            onDismissForSessionChange={setDismissConfirmChecked}
            onConfirm={() => {
              if (pendingSubmitMessage) flushSubmit(pendingSubmitMessage);
            }}
          />
        </ComposerStack>
      </div>
    </div>
  );

  if (inputLayout === "inline") {
    return (
      <div
        data-testid="thread-composer-shell"
        className="relative z-40 shrink-0 bg-background px-2 pb-2 pt-2"
      >
        {inputShell}
      </div>
    );
  }

  return inputShell;
}
