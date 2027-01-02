import React, { useRef, useCallback } from "react";
import { useTranslation } from "react-i18next";
import {
  ChevronRight,
  File,
  Loader2,
  Pencil,
  PencilOff,
  Terminal,
  FilePlus,
  FolderPlus,
  Trash2,
  Copy,
  CopyPlus,
  Scissors,
  ClipboardPaste,
  ExternalLink,
  MessageSquarePlus,
  Lock,
  FolderInput,
  FolderOpen,
  Mail,
  CloudDownload,
  CloudOff,
  CloudAlert,
  AppWindow,
  History,
  AlertTriangle,
  Cloud,
  FolderSymlink,
  BookmarkPlus,
} from "lucide-react";

import { cn } from '@/lib/utils';
import { revealInFileManagerLabel } from '@/lib/platform-labels';
import { formatShortcut } from '@/lib/platform-shortcuts';
import { isTeamLinkDirName } from '@/lib/team/team-skill-paths';
import { useTabsStore } from '@/stores/tabs';
import { encodeVersionHistoryTarget } from '@/lib/tabs/teamshare-target';
import type { SyncBadge } from '@/lib/team/team-sync-badges';
import { openKnowledgeConflict, openCloudVersion } from '@/lib/tabs/knowledge-tabs';
import { getFileIcon } from '@/lib/ui/file-icons';
import type { FileNode } from "@/stores/workspace";
import { dirnameOf } from "@/lib/fs-path";
import {
  ContextMenu,
  ContextMenuTrigger,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuShortcut,
} from "@/components/ui/context-menu";

/**
 * Open version history for one file.
 *
 * The path goes into the target rather than into shared store state: a tab is
 * addressed by its target string, so two files' histories can be open at once
 * and neither depends on what happens to be selected. The view loads its own
 * data, by sync key.
 */
export function openVersionHistory(path: string, label: string) {
  useTabsStore.getState().openTab({
    type: "native",
    target: encodeVersionHistoryTarget(path),
    label,
  });
}

function getSyncStatusTextColor(status: SyncBadge): string {
  switch (status) {
    case 'local-new': return 'text-green-500'
    case 'local-modified': return 'text-yellow-500'
    case 'remote-ahead': return 'text-blue-500'
    // Both sides touched it: the next sync WILL conflict. Loud enough to act on
    // before that happens, quieter than the conflict that already did.
    case 'both': return 'text-orange-500'
    case 'conflict': return 'text-red-500'
  }
}

/** Hover text: a colour on its own does not say what to do about it. */
function syncStatusHint(status: SyncBadge, t: (k: string, d: string) => string): string {
  switch (status) {
    case 'local-new':
      return t('syncBadge.localNew', 'New here — not in the cloud yet')
    case 'local-modified':
      return t('syncBadge.localModified', 'Edited here — not pushed yet')
    case 'remote-ahead':
      return t('syncBadge.remoteAhead', 'A newer version is waiting in the cloud')
    case 'both':
      return t('syncBadge.both', 'Changed on both sides — the next sync will conflict')
    case 'conflict':
      return t('knowledgeConflict.rowHint', 'Both sides changed this document — pick which version to keep')
  }
}

// Inline editing input component
export function InlineInput({
  defaultValue,
  onConfirm,
  onCancel,
  level,
  icon,
}: {
  defaultValue: string;
  onConfirm: (value: string) => void;
  onCancel: () => void;
  level: number;
  icon: React.ReactNode;
}) {
  const inputRef = useRef<HTMLInputElement>(null);
  const confirmedRef = useRef(false);
  // Stable refs to avoid re-creating effects when parent re-renders
  const onConfirmRef = useRef(onConfirm);
  const onCancelRef = useRef(onCancel);
  onConfirmRef.current = onConfirm;
  onCancelRef.current = onCancel;

  const doConfirm = useCallback(() => {
    if (confirmedRef.current) return;
    confirmedRef.current = true;
    const value = inputRef.current?.value.trim();
    if (value) onConfirmRef.current(value);
    else onCancelRef.current();
  }, []);

  // Focus and select on mount — retry until focused
  React.useEffect(() => {
    let cancelled = false;
    const tryFocus = (attempt: number) => {
      if (cancelled || confirmedRef.current) return;
      const input = inputRef.current;
      if (input) {
        input.scrollIntoView({ block: "nearest" });
        input.focus({ preventScroll: true });
        input.select();
        // Verify focus was acquired, retry if not (up to 10 attempts)
        if (document.activeElement !== input && attempt < 10) {
          setTimeout(() => tryFocus(attempt + 1), 50);
        }
      }
    };
    // Initial delay to let React settle after expandDirectory
    setTimeout(() => tryFocus(0), 50);
    return () => { cancelled = true; };
  }, []);

  // Click-outside detection: confirms when user clicks outside the input
  React.useEffect(() => {
    const handleMouseDown = (e: MouseEvent) => {
      if (confirmedRef.current) return;
      const input = inputRef.current;
      if (input && !input.contains(e.target as Node)) {
        doConfirm();
      }
    };
    // Delay registration so the context menu click that opened this doesn't trigger
    const timer = setTimeout(() => {
      document.addEventListener("mousedown", handleMouseDown, true);
    }, 200);
    return () => {
      clearTimeout(timer);
      document.removeEventListener("mousedown", handleMouseDown, true);
    };
  }, [doConfirm]);

  const handleKeyDown = (e: React.KeyboardEvent) => {
    e.stopPropagation();
    if (e.key === "Enter") {
      doConfirm();
    } else if (e.key === "Escape") {
      confirmedRef.current = true;
      onCancelRef.current();
    }
  };

  // No onBlur handler — focus loss is ignored entirely.
  // Confirmation only happens via: Enter, Escape, click-outside, or unmount.

  return (
    <div
      className="flex items-center gap-1 py-0.5 px-2 w-full"
      style={{ paddingLeft: `${level * 12 + 8}px` }}
      onMouseDown={(e) => e.stopPropagation()}
    >
      {icon}
      <input
        ref={inputRef}
        defaultValue={defaultValue}
        onKeyDown={handleKeyDown}
        className="inline-edit-input flex-1 bg-transparent border border-primary/50 rounded px-1 py-0 text-[13px] outline-none focus:border-primary min-w-0"
      />
    </div>
  );
}

export interface FileTreeItemProps {
  node: FileNode;
  level: number;
  isSelected: boolean;
  isFocused: boolean;
  isExpanded: boolean;
  isLoading: boolean;
  /**
   * Why this directory's last listing failed, or null. Without it a folder
   * that could not be read expands to nothing and looks empty (#2154).
   */
  loadError?: string | null;
  isRenaming: boolean;
  isDragOver: boolean;
  /**
   * What this document's sync state is, for team knowledge. `null` for
   * everything else — a workspace file has no cloud counterpart to differ from.
   */
  syncStatus?: SyncBadge | null;
  /**
   * The ignore rules exclude this row from sync.
   *
   * Deliberately not a sixth `SyncBadge`. Those five are one scale — where a
   * document sits on the sync path, ordered by urgency — and an ignored file is
   * not a point on it, it is off the path entirely. So this reads as absence
   * (dimmed) rather than as another colour to rank against the others.
   */
  syncIgnored?: boolean;
  /** True for a team-knowledge document, which has a cloud copy to look at. */
  isTeamKnowledge?: boolean;
  compactName?: string;
  compactedPaths?: string[];
  onCollapseCompacted: (paths: string[]) => void;
  onSelectFile: (path: string) => void;
  onSelectFileRange: (path: string) => void; // Shift+Click range selection
  onToggleFileSelection: (path: string) => void; // Ctrl/Cmd+Click toggle
  onExpandDirectory: (path: string) => void;
  onCollapseDirectory: (path: string) => void;
  onNewFile: (dirPath: string) => void;
  onNewFolder: (dirPath: string) => void;
  onRename: (path: string) => void;
  onRenameConfirm: (oldPath: string, newName: string) => void;
  onRenameCancel: () => void;
  onDelete: (path: string, isDirectory: boolean) => void;
  /**
   * Open the "who can see this folder" dialog. Directories only, and only
   * supplied for directories inside the team knowledge tree — the workspace
   * file browser passes nothing and the item does not render.
   */
  onManagePermissions?: (path: string) => void;
  /**
   * Name to draw instead of the on-disk one.
   *
   * Used for the two fixed sync roots, which are `documents` and `knowledge` on
   * disk — ASCII, stable, safe on every filesystem — and «资料库» / «知识库» to
   * read. Only the caller knows a node is one of those roots; a directory named
   * `knowledge` three levels down is an ordinary folder and keeps its name.
   */
  localizedName?: string;
  /**
   * Refuse "new file" / "new folder" on this node.
   *
   * Set for the sync root itself: the tree has exactly two roots and a third
   * one would never sync — the scanner only descends into the fixed prefixes,
   * so anything else is invisible to it. Better to not offer the action than to
   * let someone create a folder that quietly goes nowhere.
   */
  disallowCreate?: boolean;
  /**
   * LLM Wiki (`knowledge/wiki/`): Agent-owned. No create / rename / delete.
   * Drawn with a small AI mark so it does not look like a human notes folder.
   */
  agentOwned?: boolean;
  /**
   * Partner read-only mount (`knowledge/_partner/<provider>/<mountKey>/`).
   * Managed by a capability pack: no create / rename / delete / move / paste.
   */
  partnerOwned?: boolean;
  /**
   * True on partner root / provider / mount-root rows where a subtle neutral
   * read-only managed badge should be drawn.
   */
  partnerManagedBadge?: boolean;
  /** Copy a partner-managed file or folder into the team's editable `knowledge/` tree. */
  onCopyToTeamKnowledge?: (path: string, isDirectory: boolean) => void;
  /**
   * This folder carries a permission rule of its OWN.
   *
   * Not set for folders that merely sit under a restricted parent: they are
   * drawn nested beneath the folder that is marked, so repeating the lock all
   * the way down would be noise rather than information.
   *
   * Only ever true for someone who can manage the team — the rule list is
   * owner/admin-only, so nobody else can be told which folders are restricted
   * (the names are the sensitive part).
   */
  isPermissionRestricted?: boolean;
  /**
   * This directory may be read by the whole team, and this device may not
   * upload, modify, or delete under it. Not a lock: the local copy can still
   * be edited; the server will not distribute that change.
   */
  isWriteRestricted?: boolean;
  /**
   * Import local files into this directory, by copy.
   *
   * Supplied only for directories inside 资料库 — that root is for files that
   * come from somewhere else and have an owner. 知识库 is written in the app or
   * in Obsidian, so pulling arbitrary files into it is not an action it wants.
   */
  onImportLocal?: (path: string) => void;
  /** Copy a chosen folder in, as a folder. Same gate as {@link onImportLocal}. */
  onImportFolder?: (path: string) => void;
  /**
   * Read a mailbox folder (Mail.app, Thunderbird, an Outlook .msg folder) and
   * add it as one folder of messages. Same gate as {@link onImportLocal}.
   */
  onImportEmailFolder?: (path: string) => void;
  /**
   * This documents row is listed but not on this device — a file not fetched,
   * or a folder with nothing fetched beneath it.
   *
   * Nothing is written to disk for one, so its row comes from the manifest
   * rather than the scan, and the menu offers nothing that needs the local
   * copy. Distinct from a path the caller has no permission to
   * see: that one never reaches the manifest at all, so it is absent rather
   * than marked — "not downloaded" and "not allowed" must not look alike.
   */
  isNotDownloaded?: boolean;
  /** A fetch was attempted and failed. Separate from the above on purpose. */
  downloadFailed?: boolean;
  /** Fetch this path (a file, or everything under a directory). */
  onDownload?: (path: string) => void;
  /** Give back the local copy, keeping the file listed. Never a delete. */
  onReleaseLocal?: (path: string) => void;
  /**
   * Distill this 资料库 file into a knowledge-inbox draft.
   *
   * Files only, and only supplied for paths under `documents/`. The file stays
   * where it is; this opens the same review tab the session header uses.
   */
  onSaveToKnowledge?: (path: string) => void;
  onCopyPath: (path: string) => void;
  onCopyRelativePath: (path: string) => void;
  onReveal: (path: string) => void;
  onOpenDefault: (path: string) => void;
  onOpenTerminal: (path: string) => void;
  onAddToAgent: (path: string) => void;
  onDragStart: (e: React.DragEvent, path: string) => void;
  onDragOver: (e: React.DragEvent, path: string) => void;
  onDragLeave: (e: React.DragEvent) => void;
  onDragEnd: () => void;
  onDrop: (e: React.DragEvent, targetPath: string) => void;
  onCut: (paths: string[]) => void;
  onCopy: (paths: string[]) => void;
  onPaste: (targetDir: string) => void;
  onDuplicate: (path: string) => void;
  hasClipboard: boolean;
  isClipboardCut: boolean;
  clipboardPaths: string[];
}

export const FileTreeItem = React.memo(function FileTreeItem({
  node,
  level,
  isSelected,
  isFocused,
  isExpanded,
  isLoading,
  loadError = null,
  isRenaming,
  isDragOver,
  isTeamKnowledge,
  syncStatus,
  syncIgnored = false,
  onSelectFile,
  onSelectFileRange,
  onToggleFileSelection,
  onExpandDirectory,
  onCollapseDirectory,
  onNewFile,
  onNewFolder,
  onRename,
  onRenameConfirm,
  onRenameCancel,
  onDelete,
  onManagePermissions,
  localizedName,
  disallowCreate,
  agentOwned = false,
  partnerOwned = false,
  partnerManagedBadge = false,
  onCopyToTeamKnowledge,
  isPermissionRestricted,
  isWriteRestricted,
  onImportLocal,
  onImportFolder,
  onImportEmailFolder,
  isNotDownloaded,
  downloadFailed,
  onDownload,
  onReleaseLocal,
  onSaveToKnowledge,
  onCopyPath,
  onCopyRelativePath,
  onReveal,
  onOpenDefault,
  onOpenTerminal,
  onAddToAgent,
  onDragStart,
  onDragOver,
  onDragLeave,
  onDragEnd,
  onDrop,
  compactName,
  compactedPaths,
  onCollapseCompacted,
  onCut,
  onCopy,
  onPaste,
  onDuplicate,
  hasClipboard,
  isClipboardCut,
  clipboardPaths,
}: FileTreeItemProps) {
  const { t } = useTranslation();
  const isDirectory = node.type === "directory";
  const showLoadError = isDirectory && !isLoading && !!loadError;
  // Only the manifest knows about this row. Anything that reads, moves or opens
  // the local file would just fail, so none of it is offered.
  const onDisk = !isNotDownloaded;
  const readOnlyManaged = agentOwned || partnerOwned;
  // Every role gets the full context menu, team files included — file ops are
  // not role-gated in the tree.
  const isCutTarget = clipboardPaths?.includes(node.path) && isClipboardCut;
  const displayName = localizedName || compactName || node.name;
  const contextMenuOpenedAtRef = useRef(0);

  const handleClick = (e: React.MouseEvent) => {
    // Ignore click events that are part of opening the context menu
    // (e.g. ctrl+click on macOS, or synthetic click after right-click gesture).
    if (Date.now() - contextMenuOpenedAtRef.current < 220) {
      return;
    }
    if (isDirectory) {
      if (isExpanded) {
        if (compactedPaths && compactedPaths.length > 1) {
          onCollapseCompacted(compactedPaths);
        } else {
          onCollapseDirectory(node.path);
        }
      } else {
        onExpandDirectory(node.path);
      }
    } else {
      if (e.shiftKey) {
        onSelectFileRange(node.path);
      } else if (e.metaKey || e.ctrlKey) {
        onToggleFileSelection(node.path);
      } else {
        onSelectFile(node.path);
      }
    }
  };

  const guardedMenuAction = useCallback((action: () => void) => {
    return (event: Event) => {
      // Prevent accidental immediate selection caused by the opening pointer gesture.
      if (Date.now() - contextMenuOpenedAtRef.current < 140) {
        event.preventDefault();
        return;
      }
      action();
    };
  }, []);

  const fileIconInfo = !isDirectory ? getFileIcon(node.name) : null;
  const FileIcon = fileIconInfo?.icon || File;
  const fileIconColor = fileIconInfo?.color || "text-muted-foreground";
  // The workspace's links to the team's synced roots. Root level only — that is
  // where the daemon puts them, and a user's own nested folder with the same
  // name is not one. Marked as a link rather than by what opens it: the row is
  // a pointer into the team's shared tree, which is the thing worth knowing
  // before editing inside it.
  const isTeamLink =
    isDirectory && level === 0 && isTeamLinkDirName(node.name) && !node.path.includes('/.trash/');
  // A team document both sides changed. The row is red either way; this is what
  // decides whether it also offers the way in to resolving it.
  const needsConflictDecision = syncStatus === 'conflict' && !isDirectory;

  if (isRenaming) {
    return (
      <InlineInput
        defaultValue={node.name}
        onConfirm={(newName) => onRenameConfirm(node.path, newName)}
        onCancel={onRenameCancel}
        level={level}
        icon={
          isDirectory ? (
            <ChevronRight className="h-3.5 w-3.5 shrink-0 text-muted-foreground rotate-90" />
          ) : (
            <FileIcon className={cn("h-4 w-4 shrink-0", fileIconColor)} />
          )
        }
      />
    );
  }

  const rowContent = (
    <button
      draggable={onDisk && !readOnlyManaged}
      onClick={handleClick}
      onDragStart={(e) => onDragStart(e, node.path)}
      onDragEnd={onDragEnd}
      onDragOver={(e) => (isDirectory ? onDragOver(e, node.path) : undefined)}
      onDragLeave={(e) => isDirectory ? onDragLeave(e) : undefined}
      onDrop={(e) => isDirectory ? onDrop(e, node.path) : undefined}
      onContextMenu={() => {
        contextMenuOpenedAtRef.current = Date.now();
        window.getSelection()?.removeAllRanges();
      }}
      data-path={node.path}
      data-testid="file-tree-item"
      className={cn(
        "flex items-center gap-1 py-1 px-2 text-left text-[13px] hover:bg-primary/10 data-[state=open]:bg-primary/10 rounded transition-colors whitespace-nowrap w-full select-none",
        isSelected &&
          "bg-primary/20 text-primary font-medium ring-1 ring-inset ring-primary/30",
        isFocused && !isSelected &&
          "ring-1 ring-inset ring-primary/40 bg-primary/5",
        isDragOver && isDirectory &&
          "bg-primary/20 ring-2 ring-inset ring-primary/40",
        isCutTarget && "opacity-50",
        // Present but not carried. Dimmed rather than coloured — see
        // `syncIgnored` on the props.
        syncIgnored && "opacity-45",
      )}
      style={{ paddingLeft: `${level * 12 + 8}px` }}
      title={
        showLoadError
          ? t('fileExplorer.folderLoadFailed', "Couldn't load this folder: {{error}}", { error: loadError })
          : partnerOwned
          ? t(
              'teamShare.partnerReadOnlyHint',
              'Read-only partner-managed docs, updated automatically with the capability pack. Copy to team knowledge to edit.',
            )
          : syncIgnored
          ? t('syncBadge.ignored', 'Not synced — excluded by the ignore rules')
          : syncStatus
            ? syncStatusHint(syncStatus, t)
            : undefined
      }
    >
      {isDirectory ? (
        <span className="w-4 h-4 flex items-center justify-center shrink-0">
          {isLoading ? (
            <Loader2 className="h-3 w-3 animate-spin text-muted-foreground" />
          ) : (
            <ChevronRight
              className={cn(
                "h-3.5 w-3.5 text-muted-foreground transition-transform",
                isExpanded && "rotate-90",
              )}
            />
          )}
        </span>
      ) : (
        <FileIcon
          className={cn(
            "h-4 w-4 shrink-0",
            syncStatus ? getSyncStatusTextColor(syncStatus) : fileIconColor,
          )}
        />
      )}

      {showLoadError && (
        <AlertTriangle
          data-testid="file-tree-folder-load-error"
          className="h-3 w-3 shrink-0 text-destructive"
          aria-label={t('fileExplorer.loadFailed', "Couldn't load files")}
        />
      )}

      {isTeamLink && (
        <FolderSymlink
          data-testid="file-tree-team-link-icon"
          className="h-3.5 w-3.5 shrink-0 text-muted-foreground"
          aria-label={t("fileExplorer.teamLink", "Linked to the team's shared folder")}
        />
      )}

      {downloadFailed ? (
        <CloudAlert
          className="h-3 w-3 shrink-0 text-destructive"
          aria-label={t("fileExplorer.downloadFailed", "Download failed")}
        />
      ) : isNotDownloaded ? (
        <CloudDownload
          className="h-3 w-3 shrink-0 text-muted-foreground"
          aria-label={t("fileExplorer.notDownloaded", "Not downloaded")}
        />
      ) : null}

      {isPermissionRestricted && (
        <Lock
          className="h-3 w-3 shrink-0 text-muted-foreground"
          aria-label={t("fileExplorer.restrictedFolder", "Restricted to specific people")}
        />
      )}

      {isWriteRestricted && (
        <PencilOff
          data-testid="file-tree-write-restricted"
          className="h-3 w-3 shrink-0 text-muted-foreground"
          aria-label={t(
            "fileExplorer.writeRestricted",
            "Only specified roles can modify. The copy on this device is not locked.",
          )}
        />
      )}

      <span
        className={cn(
          "pr-2 flex-1",
          syncStatus && getSyncStatusTextColor(syncStatus),
        )}
      >
        {displayName}
      </span>
      {showLoadError && (
        // A span, not a button: the row itself is a <button>. The row's own
        // click would collapse the folder; this re-lists it instead.
        <span
          role="button"
          tabIndex={0}
          onClick={(e) => {
            e.stopPropagation();
            onExpandDirectory(node.path);
          }}
          onKeyDown={(e) => {
            if (e.key !== 'Enter' && e.key !== ' ') return;
            e.stopPropagation();
            onExpandDirectory(node.path);
          }}
          className="mr-1 shrink-0 text-[11px] text-ink-2 underline-offset-2 hover:underline"
        >
          {t('fileExplorer.retryLoad', 'Retry')}
        </span>
      )}
      {agentOwned && (
        <span
          className="mr-1 shrink-0 rounded-[3px] border border-coral px-1 font-mono text-[9.5px] font-semibold leading-4 text-coral"
          aria-label={t('teamShare.wikiAiManaged', 'AI-managed')}
        >
          {t('teamShare.wikiAiPill', 'AI')}
        </span>
      )}
      {partnerManagedBadge && (
        <span
          data-testid="file-tree-partner-badge"
          className="mr-1 shrink-0 rounded-[4px] border border-border bg-panel/70 px-1.5 font-mono text-[10px] leading-4 text-muted-foreground"
          aria-label={t('teamShare.partnerReadOnlyBadge', 'Read-only')}
        >
          {t('teamShare.partnerReadOnlyBadge', 'Read-only')}
        </span>
      )}

      {needsConflictDecision && (
        // The row is already red; this is the part that says a HUMAN has to do
        // something, and is the only entry point into the decision view.
        <span
          role="button"
          tabIndex={0}
          onClick={(e) => {
            e.stopPropagation();
            openKnowledgeConflict(node.path, t('knowledgeConflict.tabLabel', 'Conflict'));
          }}
          onKeyDown={(e) => {
            if (e.key !== 'Enter' && e.key !== ' ') return;
            e.stopPropagation();
            openKnowledgeConflict(node.path, t('knowledgeConflict.tabLabel', 'Conflict'));
          }}
          className="ml-auto flex shrink-0 items-center gap-1 rounded px-1.5 py-0.5 text-[10px] font-medium text-red-500 hover:bg-red-500/10"
          title={t('knowledgeConflict.rowHint', 'Both sides changed this document — pick which version to keep')}
        >
          <AlertTriangle className="h-3 w-3" />
          {t('knowledgeConflict.needsDecision', 'Decide')}
        </span>
      )}

    </button>
  );

  // Determine terminal path: for files, use parent directory
  const terminalPath = isDirectory
    ? node.path
    : dirnameOf(node.path);

  return (
    <ContextMenu>
      <ContextMenuTrigger asChild>{rowContent}</ContextMenuTrigger>
      <ContextMenuContent className="w-56">
        {isDirectory && onDisk && !disallowCreate && !readOnlyManaged && (
          <>
            <ContextMenuItem onSelect={guardedMenuAction(() => onNewFile(node.path))}>
              <FilePlus className="h-4 w-4" />
              {t("fileExplorer.newFile", "New File")}
              <ContextMenuShortcut>{formatShortcut('mod+N')}</ContextMenuShortcut>
            </ContextMenuItem>
            <ContextMenuItem onSelect={guardedMenuAction(() => onNewFolder(node.path))}>
              <FolderPlus className="h-4 w-4" />
              {t("fileExplorer.newFolder", "New Folder")}
            </ContextMenuItem>
            <ContextMenuSeparator />
          </>
        )}
        {onDisk && (
          <ContextMenuItem onSelect={guardedMenuAction(() => onAddToAgent(node.path))}>
            <MessageSquarePlus className="h-4 w-4" />
            {t("fileExplorer.addToAgent", "Add to Agent")}
          </ContextMenuItem>
        )}
        {onDisk && onCopyToTeamKnowledge && (
          <ContextMenuItem
            onSelect={guardedMenuAction(() => onCopyToTeamKnowledge(node.path, isDirectory))}
          >
            <CopyPlus className="h-4 w-4" />
            {t("teamShare.copyToTeamKnowledge", "Copy to Team Knowledge")}
          </ContextMenuItem>
        )}
        {!isDirectory && onSaveToKnowledge && (
          <ContextMenuItem onSelect={guardedMenuAction(() => onSaveToKnowledge(node.path))}>
            <BookmarkPlus className="h-4 w-4" />
            {t("knowledgeReview.headerAction", "整理到知识库")}
          </ContextMenuItem>
        )}
        {/*
          Only for directories inside the team knowledge tree, and only for
          someone who can manage the team: the caller decides both by passing
          the handler at all. The folder is the one that was right-clicked, so
          there is nothing to choose and no path to mistype.
        */}
        {onDownload && (
          <ContextMenuItem onSelect={guardedMenuAction(() => onDownload(node.path))}>
            <CloudDownload className="h-4 w-4" />
            {isDirectory
              ? t("fileExplorer.downloadFolder", "Download this folder")
              : t("fileExplorer.download", "Download")}
          </ContextMenuItem>
        )}
        {onReleaseLocal && (
          <ContextMenuItem onSelect={guardedMenuAction(() => onReleaseLocal(node.path))}>
            <CloudOff className="h-4 w-4" />
            {t("fileExplorer.releaseLocal", "Remove local copy")}
          </ContextMenuItem>
        )}
        {/*
          A listed-only directory has nothing on disk yet. These three still
          show: choosing one creates that directory locally, without downloading
          the files already in it, and then copies in. Delete, rename and the
          rest stay hidden — they would only fail, or read as deleting the
          team's copy.
        */}
        {isDirectory && onImportLocal && (
          <ContextMenuItem onSelect={guardedMenuAction(() => onImportLocal(node.path))}>
            <FolderInput className="h-4 w-4" />
            {t("fileExplorer.importLocal", "Add files…")}
          </ContextMenuItem>
        )}
        {isDirectory && onImportFolder && (
          <ContextMenuItem onSelect={guardedMenuAction(() => onImportFolder(node.path))}>
            <FolderOpen className="h-4 w-4" />
            {t("fileExplorer.importFolder", "Add folder…")}
          </ContextMenuItem>
        )}
        {isDirectory && onImportEmailFolder && (
          <ContextMenuItem onSelect={guardedMenuAction(() => onImportEmailFolder(node.path))}>
            <Mail className="h-4 w-4" />
            {t("fileExplorer.importEmailFolder", "Add email folder…")}
          </ContextMenuItem>
        )}
        {isDirectory && onManagePermissions && (
          <ContextMenuItem onSelect={guardedMenuAction(() => onManagePermissions(node.path))}>
            <Lock className="h-4 w-4" />
            {t("fileExplorer.managePermissions", "Permissions…")}
          </ContextMenuItem>
        )}
        {!isDirectory && onDisk && (
          <ContextMenuItem onSelect={guardedMenuAction(() => onOpenDefault(node.path))}>
            <AppWindow className="h-4 w-4" />
            {t("fileExplorer.openWithDefault", "Open with Default App")}
          </ContextMenuItem>
        )}
        <ContextMenuSeparator />
        <ContextMenuItem onSelect={guardedMenuAction(() => onCopyPath(node.path))}>
          <Copy className="h-4 w-4" />
          {t("fileExplorer.copyPath", "Copy Path")}
        </ContextMenuItem>
        <ContextMenuItem onSelect={guardedMenuAction(() => onCopyRelativePath(node.path))}>
          <Copy className="h-4 w-4" />
          {t("fileExplorer.copyRelativePath", "Copy Relative Path")}
        </ContextMenuItem>
        <ContextMenuSeparator />
        {onDisk && !readOnlyManaged && (
          <>
            <ContextMenuItem onSelect={guardedMenuAction(() => onCopy([node.path]))}>
              <Copy className="h-4 w-4" />
              {t("fileExplorer.copyFile", "Copy")}
              <ContextMenuShortcut>{formatShortcut('mod+C')}</ContextMenuShortcut>
            </ContextMenuItem>
            <ContextMenuItem onSelect={guardedMenuAction(() => onCut([node.path]))}>
              <Scissors className="h-4 w-4" />
              {t("fileExplorer.cutFile", "Cut")}
              <ContextMenuShortcut>{formatShortcut('mod+X')}</ContextMenuShortcut>
            </ContextMenuItem>
            {hasClipboard && (
              <ContextMenuItem onSelect={guardedMenuAction(() => onPaste(
                isDirectory ? node.path : dirnameOf(node.path)
              ))}>
                <ClipboardPaste className="h-4 w-4" />
                {t("fileExplorer.pasteFile", "Paste")}
                <ContextMenuShortcut>{formatShortcut('mod+V')}</ContextMenuShortcut>
              </ContextMenuItem>
            )}
            <ContextMenuItem onSelect={guardedMenuAction(() => onDuplicate(node.path))}>
              <CopyPlus className="h-4 w-4" />
              {t("fileExplorer.duplicate", "Duplicate")}
              <ContextMenuShortcut>{formatShortcut('mod+D')}</ContextMenuShortcut>
            </ContextMenuItem>
          </>
        )}
        {onDisk && partnerOwned && (
          <ContextMenuItem onSelect={guardedMenuAction(() => onCopy([node.path]))}>
            <Copy className="h-4 w-4" />
            {t("fileExplorer.copyFile", "Copy")}
            <ContextMenuShortcut>{formatShortcut('mod+C')}</ContextMenuShortcut>
          </ContextMenuItem>
        )}
        {needsConflictDecision && (
          <ContextMenuItem
            onSelect={guardedMenuAction(() => openKnowledgeConflict(node.path, t('knowledgeConflict.tabLabel', 'Conflict')))}
          >
            <AlertTriangle className="h-4 w-4" />
            {t('knowledgeConflict.resolveAction', 'Resolve conflict')}
          </ContextMenuItem>
        )}
        {isTeamKnowledge && (
          <ContextMenuItem
            onSelect={guardedMenuAction(() => openCloudVersion(node.path, t('cloudVersion.tabLabel', 'Cloud version')))}
          >
            <Cloud className="h-4 w-4" />
            {t('cloudVersion.menuItem', 'Show the cloud version')}
          </ContextMenuItem>
        )}
        {!isDirectory && !partnerOwned && (
          <ContextMenuItem
            onSelect={guardedMenuAction(() => openVersionHistory(node.path, t("versionHistory.title", "Version history")))}
          >
            <History className="h-4 w-4" />
            {t("versionHistory.title", "Version history")}
          </ContextMenuItem>
        )}
        {onDisk && !readOnlyManaged && (
          <>
            <ContextMenuSeparator />
            <ContextMenuItem onSelect={guardedMenuAction(() => onRename(node.path))}>
              <Pencil className="h-4 w-4" />
              {t("fileExplorer.rename", "Rename")}
              <ContextMenuShortcut>F2</ContextMenuShortcut>
            </ContextMenuItem>
            <ContextMenuItem
              variant="destructive"
              onSelect={guardedMenuAction(() => onDelete(node.path, isDirectory))}
            >
              <Trash2 className="h-4 w-4" />
              {t("fileExplorer.delete", "Delete")}
              <ContextMenuShortcut>⌫</ContextMenuShortcut>
            </ContextMenuItem>
          </>
        )}
        {onDisk && (
          <>
            <ContextMenuSeparator />
            <ContextMenuItem onSelect={guardedMenuAction(() => onOpenTerminal(terminalPath))}>
              <Terminal className="h-4 w-4" />
              {t("fileExplorer.openInTerminal", "Open in Terminal")}
            </ContextMenuItem>
            <ContextMenuItem onSelect={guardedMenuAction(() => onReveal(node.path))}>
              <ExternalLink className="h-4 w-4" />
              {revealInFileManagerLabel(t)}
            </ContextMenuItem>
          </>
        )}
      </ContextMenuContent>
    </ContextMenu>
  );
});
