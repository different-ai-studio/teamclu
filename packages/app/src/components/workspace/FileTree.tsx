import React, { useRef, useMemo, useCallback, useState, useEffect } from "react";
import { useTranslation } from "react-i18next";
import { useVirtualizer } from "@tanstack/react-virtual";
import { ChevronRight, File } from "lucide-react";

import { toast } from 'sonner';
import { cn, copyToClipboard, isTauri } from '@/lib/utils';
import { useWorkspaceStore, type FileNode } from "@/stores/workspace";
import { useTeamConflictsStore } from "@/stores/team-conflicts";
import { withDefaultExtension } from "@/lib/knowledge/knowledge-file-names";
import { pruneKnowledgeNoise } from "@/lib/knowledge/knowledge-tree-pruning";
import { mergeKnownDocuments } from "@/lib/knowledge/known-documents-tree";
import { useTeamPermissions } from "@/lib/team/team-permissions";
import { lazyNamed } from "@/lib/lazy-component";

// 资料库顶层文件夹「谁可以看」；首次打开时才加载。
const DocumentLibraryDialog = lazyNamed(
  () => import("@/components/teamshare/DocumentLibraryDialog"),
  "DocumentLibraryDialog",
);
// Per-member rules on nested documents/ folders that predate role-based
// libraries. They can still be edited or removed, not created.
const KnowledgeAclDialog = lazyNamed(
  () => import("@/components/teamshare/KnowledgeAclDialog"),
  "KnowledgeAclDialog",
);
import { isDocumentLibraryPrefix } from "@/lib/backend/cloud-api/document-libraries";
import { getBackend } from "@/lib/backend";
import { useCurrentTeamStore } from "@/stores/current-team";
import { isIgnoredSyncKey } from "@/lib/knowledge/knowledge-ignored";
import { useTeamSyncStatusStore } from "@/stores/team-sync-status";
import { useOssSyncStore } from "@/stores/oss-sync";
import { buildBadgeMap, badgeForDirectory } from "@/lib/team/team-sync-badges";
import { teamSyncKeyForPath } from "@/lib/team/team-skill-paths";
import { isUnderAclPrefix } from "@/lib/team/path-acl";
import { isLlmWikiSyncKey } from "@/lib/knowledge/wiki-vault";
import {
  copyPartnerKnowledgeToTeam,
  isPartnerKnowledgeSyncKey,
  isPartnerMountHeaderSyncKey,
  parsePartnerKnowledgeSyncKey,
  resolvePartnerMountMeta,
  resolvePartnerTreeLabel,
  usePartnerKnowledgeCatalog,
} from "@/lib/knowledge/partner-mounts";
import { basenameOf, dirnameOf, isPathAtOrUnder, isPathUnder, isSamePath, joinPathLike, normalizePathForCompare } from "@/lib/fs-path";
import { fileNameError } from "@/lib/file-name";
import { proposeDocumentToKnowledge } from "@/lib/knowledge/propose-from-document";
import { fsScopeDirsForPicked, isDocumentsImportTarget, libraryDropKind } from "@/lib/knowledge/documents-import";
import { importPathsIntoDirectory } from "@/lib/knowledge/documents-drop";
import {
  ensureLocalDirectory,
  reservedDocumentBasenames,
  reservedDocumentFolderNames,
} from "@/lib/knowledge/documents-add";
import { knownDocumentKeysUnder } from "@/lib/knowledge/documents-trash";
import { currentDesktopOs, emailMailboxDefaultDir, importEmailFolderFromDisk } from "@/lib/knowledge/email-folder";
import { allowFsScopeDirs } from "@/lib/fs-scope";
import { LibraryAddDialog } from "./LibraryAddDialog";
import {
  hasSystemClipboardFiles,
  writeSystemClipboardFiles,
} from "./system-clipboard-files";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { FileTreeItem, InlineInput } from "./FileTreeNode";
import {
  createNewFile,
  createNewFolder,
  pathExists,
  renameItem,
  deleteItem,
  revealInFinder,
  openWithDefaultApp,
  openInTerminal,
  moveItem,
  copyItem,
  copyItemWithReason,
  duplicateItem,
  readFileContent,
} from "./file-tree-operations";
import { appShortName } from "@/lib/config/build-config";
import { filterTree, flattenTree, type FlatTreeNode } from "./file-tree/flatten";
import { useFileTreeKeyboard } from "./file-tree/use-file-tree-keyboard";
import { useOsFileDrop } from "./file-tree/use-os-file-drop";

// Row height in pixels (matches py-1 + text-sm line-height)
const ROW_HEIGHT = 28;


// File operations imported from ./file-tree-operations

// FileTreeItem and InlineInput imported from ./FileTreeNode

// Threshold for enabling virtual scrolling
const VIRTUAL_SCROLL_THRESHOLD = 200;

interface FileTreeProps {
  filterText?: string;
  /** Override tree nodes (e.g. for custom root). When provided, bypasses workspace store's fileTree. */
  nodes?: import('@/stores/workspace').FileNode[];
  /**
   * Directory this tree is rooted at, when it is not the workspace root.
   * Used as the target for drops and pastes that do not land on a specific
   * row — without it those fall back to the workspace root, which silently
   * writes outside the tree the user is looking at.
   */
  rootPath?: string;
  /** When set, shows an InlineInput at the top of the tree for creating a file or folder at root level */
  rootCreating?: 'file' | 'folder' | null;
  onRootCreateConfirm?: (name: string) => void;
  onRootCreateCancel?: () => void;
  /**
   * Extension given to a newly created file when the user types none (e.g.
   * `.md` in the knowledge tree). Left unset for the workspace tree, where a
   * new file is as likely to be `.ts` as anything else.
   */
  defaultFileExtension?: string;
  /**
   * Empty 知识库 has no row to hang "New file" on. The column owns the inline
   * naming row, so the empty pane asks it to start one.
   */
  onRootCreateRequest?: (kind: 'file' | 'folder') => void;
  /**
   * Bumped by the 资料库 tab's Upload file button. Each new value opens the
   * same add dialog a right-click on the empty pane opens. Zero, and a value
   * the tree already saw, do nothing — remounting the tab must not reopen it.
   */
  libraryAddRequest?: number;
  /**
   * The file-browser pane this tree is painted in. OS drops are attributed to
   * its rectangle, which is taller than the rows when the library is empty.
   */
  dropPaneRef?: React.RefObject<HTMLElement | null>;
}

export function FileTree({
  filterText = "",
  nodes: nodesProp,
  rootPath,
  rootCreating,
  onRootCreateConfirm,
  onRootCreateCancel,
  defaultFileExtension,
  onRootCreateRequest,
  libraryAddRequest = 0,
  dropPaneRef,
}: FileTreeProps) {
  const { t } = useTranslation();
  const storeFileTree = useWorkspaceStore(s => s.fileTree);
  const rawFileTree = nodesProp ?? storeFileTree;
  // Team-knowledge conflicts. `bySyncKey` is empty in the overwhelmingly common
  // case, which is what keeps the per-row lookup below free.
  const conflictsBySyncKey = useTeamConflictsStore(s => s.bySyncKey);
  const syncRoot = useTeamConflictsStore(s => s.syncRoot);

  const ignoredRoots = useTeamSyncStatusStore(s => s.ignoredRoots);
  const localBySyncKey = useTeamSyncStatusStore(s => s.localBySyncKey);
  const remoteBySyncKey = useTeamSyncStatusStore(s => s.remoteBySyncKey);
  const expandedPaths = useWorkspaceStore(s => s.expandedPaths);
  const loadingPaths = useWorkspaceStore(s => s.loadingPaths);
  // Directories whose last listing failed (#2154). Optional-chained because
  // test doubles of the store predate the field.
  const directoryLoadErrors = useWorkspaceStore(s => s.directoryLoadErrors);
  const selectedFile = useWorkspaceStore(s => s.selectedFile);
  const selectedFiles = useWorkspaceStore(s => s.selectedFiles);
  const workspacePath = useWorkspaceStore(s => s.workspacePath);
  // "Who can see this folder", opened from a directory's context menu.
  // `canManageTeam` is the same owner/admin gate the API enforces; this only
  // decides whether the menu item is worth showing.
  const { canManageTeam } = useTeamPermissions();
  const [aclPrefix, setAclPrefix] = useState<string | null>(null);

  /**
   * Prefixes that carry a permission rule of their own, so the tree can mark
   * them with a lock.
   *
   * Loaded only for owner/admin: the endpoint refuses everyone else, and that
   * refusal is the point — a rule's prefix is a directory name, and telling
   * someone which folders are restricted is the thing the design withholds.
   * For everyone else this stays empty and no lock is ever drawn.
   */
  const aclTeamId = useCurrentTeamStore((s) => s.team?.id) ?? null;
  const partnerCatalog = usePartnerKnowledgeCatalog(aclTeamId);
  const [restrictedPrefixes, setRestrictedPrefixes] = useState<Set<string>>(new Set());
  const [writerRulePrefixes, setWriterRulePrefixes] = useState<Set<string>>(new Set());
  const writeDeniedPrefixes = useTeamSyncStatusStore((s) => s.writeDeniedPrefixes ?? []);
  const refreshRestricted = useCallback(async () => {
    if (!canManageTeam || !aclTeamId || !syncRoot) {
      setRestrictedPrefixes(new Set());
      setWriterRulePrefixes(new Set());
      return;
    }
    try {
      const rules = await getBackend().knowledgeAcl.listKnowledgeAcl(aclTeamId);
      const hidden = new Set<string>();
      const writers = new Set<string>();
      for (const rule of rules) {
        if (rule.enforcement === 'writers') writers.add(rule.pathPrefix);
        else hidden.add(rule.pathPrefix);
      }
      setRestrictedPrefixes(hidden);
      setWriterRulePrefixes(writers);
    } catch {
      // A tree that cannot say which folders are restricted is still a usable
      // tree; the dialog is where an error about permissions belongs.
      setRestrictedPrefixes(new Set());
      setWriterRulePrefixes(new Set());
    }
  }, [canManageTeam, aclTeamId, syncRoot]);
  useEffect(() => {
    void refreshRestricted();
  }, [refreshRestricted]);
  /**
   * Display name for a node that is one of the two fixed roots.
   *
   * On disk they are `documents` and `knowledge` — ASCII, stable, safe on every
   * filesystem — and 资料库 / 知识库 to read. Only the top level is translated:
   * a `knowledge` directory three levels down is an ordinary folder.
   *
   * The compacted case is why this takes `compactName` rather than reading the
   * node alone. When a root has a single expanded child the tree collapses the
   * chain into one row, and `node` is then the END of that chain — so asking
   * what the node is never identifies the root. The name being drawn is the
   * joined path, and it is that name's first segment that has to be swapped.
   */
  const isReadOnlyManagedPath = useCallback(
    (path: string): boolean => {
      const key = teamSyncKeyForPath(path, { syncRoot, workspacePath });
      return isLlmWikiSyncKey(key) || isPartnerKnowledgeSyncKey(key);
    },
    [syncRoot, workspacePath],
  );

  const localizedRootName = useCallback(
    (node: FileNode, compactName?: string): string | undefined => {
      if (node.type !== 'directory' || !syncRoot) return undefined;
      const key = teamSyncKeyForPath(node.path, { syncRoot, workspacePath });
      const partnerLabel = resolvePartnerTreeLabel(key, compactName, partnerCatalog, {
        knowledgeRoot: t('teamSync.knowledgeRoot', 'Knowledge'),
        partnerRoot: t('teamShare.partnerKnowledgeRoot', 'Partner Docs'),
      });
      if (partnerLabel) return partnerLabel;

      const rootLabel = (name: string): string | undefined => {
        if (name === 'knowledge') return t('teamSync.knowledgeRoot', 'Knowledge');
        if (name === 'documents') return t('teamSync.documentsRoot', 'Documents');
        return undefined;
      };
      if (compactName) {
        const [head, ...rest] = compactName.split('/');
        // Only when the chain actually starts at a root — a compacted chain
        // deeper in the tree keeps every segment as it is on disk.
        if (key === compactName) {
          const label = rootLabel(head);
          if (label) return [label, ...rest].join('/');
        }
        return undefined;
      }
      return key ? rootLabel(key) : undefined;
    },
    [syncRoot, workspacePath, partnerCatalog, t],
  );

  const handleManagePermissions = useCallback((path: string) => {
    const syncKey = teamSyncKeyForPath(path, { syncRoot, workspacePath });
    // A rule prefix must end in `/` — that trailing slash is what stops
    // `knowledge/hr/` from also covering `knowledge/hr-public/`, on the server
    // and in the client matcher alike.
    if (syncKey) setAclPrefix(`${syncKey}/`);
  }, [syncRoot, workspacePath]);
  const handleAclDialogOpenChange = useCallback((open: boolean) => {
    if (open) return;
    setAclPrefix(null);
    // The dialog may have added or dropped a rule.
    void refreshRestricted();
  }, [refreshRestricted]);
  const focusedPath = useWorkspaceStore(s => s.focusedPath);
  const selectFile = useWorkspaceStore(s => s.selectFile);
  const selectFileRange = useWorkspaceStore(s => s.selectFileRange);
  const toggleFileSelection = useWorkspaceStore(s => s.toggleFileSelection);
  const expandDirectory = useWorkspaceStore(s => s.expandDirectory);
  const collapseDirectory = useWorkspaceStore(s => s.collapseDirectory);
  const setFocusedPath = useWorkspaceStore(s => s.setFocusedPath);

  /**
   * Documents listed by the manifest but not on this device.
   *
   * Keyed by sync key (`documents/…`). Nothing is written to disk for these, so
   * the scan cannot reveal them — this is the only thing that makes them
   * visible at all.
   */
  const [knownDocs, setKnownDocs] = useState<Map<string, number>>(new Map());
  const knownDocsRef = useRef(knownDocs);
  knownDocsRef.current = knownDocs;
  const [failedDownloads, setFailedDownloads] = useState<Set<string>>(new Set());

  const refreshKnown = useCallback(async () => {
    if (!isTauri() || !aclTeamId || !syncRoot) {
      setKnownDocs(new Map());
      return;
    }
    try {
      const { listKnownDocuments } = await import('@/lib/daemon/daemon-local-client');
      const items = await listKnownDocuments(aclTeamId);
      setKnownDocs(new Map(items.map((i) => [i.path, i.size])));
    } catch {
      // A tree that cannot list unfetched documents is still a usable tree; it
      // simply shows what is on disk, which is the pre-lazy behaviour.
      setKnownDocs(new Map());
    }
  }, [aclTeamId, syncRoot]);

  /**
   * Names in `dir` the team already has and this device has not downloaded.
   * Nothing is on disk for them, so an exists check cannot see the collision;
   * writing one would come back from the next sync as a conflict. Empty outside
   * 资料库.
   */
  const listedNamesIn = useCallback((dir: string): ReadonlySet<string> => {
    const key = teamSyncKeyForPath(dir, { syncRoot, workspacePath });
    const known = knownDocsRef.current;
    return new Set([
      ...reservedDocumentBasenames(key, known.keys()),
      ...reservedDocumentFolderNames(key, known.keys()),
    ]);
  }, [syncRoot, workspacePath]);
  const toastListedName = useCallback((name: string) => {
    toast.error(t('fileExplorer.importRemoteName', {
      defaultValue: '"{{name}}" is already in this folder and has not been downloaded here, so it was left unchanged.',
      name,
    }));
  }, [t]);
  const toastNameTaken = useCallback((name: string) => {
    toast.error(t('fileExplorer.nameTaken', {
      defaultValue: '"{{name}}" already exists in this folder',
      name,
    }));
  }, [t]);

  // A sync is what adds to the listing, and it writes nothing to disk for a new
  // document — so the file watcher that refreshes the rest of the tree never
  // fires for one. Re-read on every sync this window hears about, and on focus,
  // since a background tick is otherwise invisible here (the sync footer
  // re-reads its status on focus for the same reason). The read is local: the
  // daemon answers from its state file, with no network behind it.
  const lastSyncAt = useOssSyncStore(s => s.lastSyncAt);
  useEffect(() => {
    void refreshKnown();
  }, [refreshKnown, lastSyncAt]);
  useEffect(() => {
    const onFocus = () => void refreshKnown();
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, [refreshKnown]);

  const { fileTree, placeholderPaths } = useMemo(() => {
    const merged = mergeKnownDocuments(
      rawFileTree,
      knownDocs.keys(),
      (p) => teamSyncKeyForPath(p, { syncRoot, workspacePath }),
      rootPath,
    );
    return {
      fileTree: pruneKnowledgeNoise(merged.nodes, { syncRoot, workspacePath }),
      placeholderPaths: merged.placeholderPaths,
    };
  }, [rawFileTree, knownDocs, syncRoot, workspacePath, rootPath]);
  // One badge per document, folded from the three things that can be true of
  // it: a conflict sidecar on disk, a local change not yet pushed, a cloud
  // version not yet pulled.
  const badges = useMemo(
    () => buildBadgeMap({ conflicts: conflictsBySyncKey, local: localBySyncKey, remote: remoteBySyncKey }),
    [conflictsBySyncKey, localBySyncKey, remoteBySyncKey],
  );
  const anyBadges = useMemo(() => Object.keys(badges).length > 0, [badges]);
  const pushUndo = useWorkspaceStore(s => s.pushUndo);
  const refreshFileTree = useWorkspaceStore(s => s.refreshFileTree);
  const revealFile = useWorkspaceStore(s => s.revealFile);
  const clipboardPaths = useWorkspaceStore(s => s.clipboardPaths);
  const clipboardMode = useWorkspaceStore(s => s.clipboardMode);
  const setClipboard = useWorkspaceStore(s => s.setClipboard);
  const pasteFiles = useWorkspaceStore(s => s.pasteFiles);

  /** Where drops and pastes land when they miss a specific row. */
  const treeRoot = rootPath ?? workspacePath;
  // 资料库, including the root itself. 知识库 and the workspace tree are not.
  const documentsTarget =
    treeRoot && isDocumentsImportTarget(treeRoot, { syncRoot, workspacePath }) ? treeRoot : null;
  const dropKind = libraryDropKind(treeRoot, { syncRoot, workspacePath });
  // Set when the root's last listing failed. An empty tree is then "could not
  // list", not "no files" — the two used to look identical (#2154).
  const rootLoadError = treeRoot
    ? directoryLoadErrors?.[normalizePathForCompare(treeRoot)] ?? null
    : null;
  const [retryingRoot, setRetryingRoot] = useState(false);
  const retryRootLoad = useCallback(async () => {
    if (!treeRoot) return;
    const store = useWorkspaceStore.getState();
    setRetryingRoot(true);
    try {
      if (treeRoot in store.externalTrees) await store.refreshExternalRoot(treeRoot);
      else if (rootPath && !isSamePath(rootPath, workspacePath ?? "")) await store.expandDirectory(rootPath);
      else await store.refreshFileTree();
    } finally {
      setRetryingRoot(false);
    }
  }, [treeRoot, rootPath, workspacePath]);

  // Whether the OS pasteboard currently holds files. Refreshed when the window
  // regains focus, which is exactly the Finder-copy-then-switch-back flow, and
  // set directly whenever we publish our own selection to the pasteboard.
  const [systemClipboardHasFiles, setSystemClipboardHasFiles] = useState(false);
  useEffect(() => {
    let cancelled = false;
    const refresh = () => {
      hasSystemClipboardFiles().then((has) => {
        if (!cancelled) setSystemClipboardHasFiles(has);
      });
    };
    refresh();
    window.addEventListener('focus', refresh);
    return () => {
      cancelled = true;
      window.removeEventListener('focus', refresh);
    };
  }, []);

  const parentRef = useRef<HTMLDivElement>(null);
  const treeContainerRef = useRef<HTMLDivElement>(null);

  // Memoize selectedFiles as a Set for O(1) lookup
  const selectedFilesSet = useMemo(
    () => new Set(selectedFiles),
    [selectedFiles],
  );

  // Inline editing state
  const [renamingPath, setRenamingPath] = useState<string | null>(null);
  const [creatingIn, setCreatingIn] = useState<{
    dirPath: string;
    type: "file" | "folder";
  } | null>(null);

  // Delete confirmation dialog state
  const [deleteConfirm, setDeleteConfirm] = useState<{
    path: string;
    name: string;
    isDirectory: boolean;
    isBatch: boolean;
    count: number;
  } | null>(null);

  // Drag-and-drop state
  const [dragOverPath, setDragOverPath] = useState<string | null>(null);
  const [dragSourcePath, setDragSourcePath] = useState<string | null>(null);
  const dragOverPathRef = useRef<string | null>(null);
  useEffect(() => { dragOverPathRef.current = dragOverPath; }, [dragOverPath]);

  // Per-file sync status is keyed by SYNC KEY (see `badges` above), not by a
  // workspace-relative path — the same document is reachable through two
  // different absolute paths and only the sync key is the same on both.

  const collapseCompacted = useCallback((paths: string[]) => {
    const nextExpanded = new Set(useWorkspaceStore.getState().expandedPaths);
    for (const p of paths) {
      nextExpanded.delete(p);
    }
    useWorkspaceStore.setState({ expandedPaths: nextExpanded });
  }, []);

  /**
   * Expand a folder — without reading the disk when the folder is only listed.
   *
   * A placeholder folder already carries its whole subtree from the manifest,
   * and there is no directory behind it to read: the store's load would fail,
   * log an error and change nothing.
   */
  const expandTreeDirectory = useCallback(async (path: string) => {
    if (!placeholderPaths.has(path)) {
      await expandDirectory(path);
      return;
    }
    const nextExpanded = new Set(useWorkspaceStore.getState().expandedPaths);
    nextExpanded.add(path);
    useWorkspaceStore.setState({ expandedPaths: nextExpanded });
  }, [placeholderPaths, expandDirectory]);

  const handleExpandDirectory = useCallback((path: string) => {
    setFocusedPath(path);
    void expandTreeDirectory(path);
  }, [setFocusedPath, expandTreeDirectory]);

  const handleCollapseDirectory = useCallback((path: string) => {
    setFocusedPath(path);
    collapseDirectory(path);
  }, [setFocusedPath, collapseDirectory]);

  // Context menu action handlers
  const handleNewFile = useCallback(
    async (dirPath: string) => {
      if (isReadOnlyManagedPath(dirPath)) return;
      await expandDirectory(dirPath);
      setCreatingIn({ dirPath, type: "file" });
    },
    [expandDirectory, isReadOnlyManagedPath],
  );

  const handleNewFolder = useCallback(
    async (dirPath: string) => {
      if (isReadOnlyManagedPath(dirPath)) return;
      await expandDirectory(dirPath);
      setCreatingIn({ dirPath, type: "folder" });
    },
    [expandDirectory, isReadOnlyManagedPath],
  );

  const handleCreateConfirm = useCallback(
    async (rawName: string) => {
      if (!creatingIn) return;
      const { dirPath, type } = creatingIn;
      const name =
        type === "file" && defaultFileExtension
          ? withDefaultExtension(rawName, defaultFileExtension)
          : rawName;
      const nameError = fileNameError(t, name);
      if (nameError) {
        toast.error(nameError);
        setCreatingIn(null);
        return;
      }
      if (listedNamesIn(dirPath).has(name)) {
        toastListedName(name);
        setCreatingIn(null);
        return;
      }
      const success =
        type === "file"
          ? await createNewFile(dirPath, name)
          : await createNewFolder(dirPath, name);

      if (success) {
        await refreshFileTree();
        await expandDirectory(dirPath);
        if (type === "file") {
          selectFile(joinPathLike(dirPath, name));
        }
      } else if (await pathExists(joinPathLike(dirPath, name))) {
        toastNameTaken(name);
      } else {
        toast.error(t('fileExplorer.createFailed', { name, defaultValue: 'Could not create "{{name}}"' }));
      }
      setCreatingIn(null);
    },
    [creatingIn, refreshFileTree, expandDirectory, selectFile, defaultFileExtension, listedNamesIn, toastListedName, toastNameTaken, t],
  );

  const handleRename = useCallback(
    (path: string) => {
      if (isReadOnlyManagedPath(path)) return;
      setRenamingPath(path);
    },
    [isReadOnlyManagedPath],
  );

  const handleRenameConfirm = useCallback(
    async (oldPath: string, newName: string) => {
      const nameError = fileNameError(t, newName);
      if (nameError) {
        toast.error(nameError);
        setRenamingPath(null);
        return;
      }
      const parentDir = dirnameOf(oldPath);
      const newPath = joinPathLike(parentDir, newName);

      if (newPath !== oldPath) {
        if (listedNamesIn(parentDir).has(newName)) {
          toastListedName(newName);
          setRenamingPath(null);
          return;
        }
        const success = await renameItem(oldPath, newPath);
        if (!success) {
          if (await pathExists(newPath)) toastNameTaken(newName);
          else toast.error(t('fileExplorer.renameFailed', 'Rename failed'));
        } else {
          pushUndo({
            type: 'rename',
            description: `Rename ${basenameOf(oldPath)} → ${newName}`,
            originalPath: oldPath,
            newPath,
            isDirectory: false, // approximate, fine for undo
          });
          await refreshFileTree();
          await expandDirectory(parentDir);
        }
      }
      setRenamingPath(null);
    },
    [refreshFileTree, expandDirectory, pushUndo, listedNamesIn, toastListedName, toastNameTaken, t],
  );

  const handleRenameCancel = useCallback(() => {
    setRenamingPath(null);
  }, []);

  // Delete: show confirmation dialog instead of window.confirm
  const handleDelete = useCallback(
    (path: string, isDirectory: boolean) => {
      if (isReadOnlyManagedPath(path)) return;
      const {
        selectedFiles: currentSelectedFiles,
      } = useWorkspaceStore.getState();

      if (
        currentSelectedFiles.length > 1 &&
        currentSelectedFiles.includes(path)
      ) {
        if (currentSelectedFiles.some((p) => isReadOnlyManagedPath(p))) return;
        setDeleteConfirm({
          path,
          name: "",
          isDirectory,
          isBatch: true,
          count: currentSelectedFiles.length,
        });
      } else {
        const name = basenameOf(path);
        setDeleteConfirm({
          path,
          name,
          isDirectory,
          isBatch: false,
          count: 1,
        });
      }
    },
    [isReadOnlyManagedPath],
  );

  const deleteDocumentsEntry = useCallback(
    async (absPath: string, isDirectory: boolean): Promise<boolean> => {
      const syncKey = teamSyncKeyForPath(absPath, { syncRoot, workspacePath });
      const knownKeys = knownDocumentKeysUnder(syncKey ?? "", knownDocsRef.current.keys(), isDirectory);
      let localOk = true;
      if (isTauri()) {
        try {
          const { exists } = await import("@tauri-apps/plugin-fs");
          if (await exists(absPath)) {
            localOk = await deleteItem(absPath, isDirectory);
          }
        } catch {
          localOk = await deleteItem(absPath, isDirectory);
        }
      }
      // Known-only files are not on disk, so the daemon cannot see a local
      // delete. Tombstone those paths through the recycle-bin API.
      const remoteOnly = isDirectory || placeholderPaths.has(absPath) ? knownKeys : [];
      if (aclTeamId && remoteOnly.length > 0) {
        try {
          const out = await getBackend().documentTrash.trashTeamDocuments(aclTeamId, remoteOnly);
          if (out.results.some((row) => !row.ok)) localOk = false;
        } catch (error) {
          console.error("[FileTree] Failed to move known documents to the recycle bin:", error);
          localOk = false;
        }
      }
      return localOk;
    },
    [aclTeamId, placeholderPaths, syncRoot, workspacePath],
  );

  const executeDelete = useCallback(async () => {
    if (!deleteConfirm) return;
    const {
      selectedFiles: currentSelectedFiles,
      fileTree: currentFileTree,
      clearSelection,
    } = useWorkspaceStore.getState();
    const inDocuments = Boolean(documentsTarget);
    const failed: string[] = [];

    if (deleteConfirm.isBatch) {
      for (const filePath of currentSelectedFiles) {
        const findNode = (nodes: FileNode[], targetPath: string): FileNode | null => {
          for (const node of nodes) {
            if (node.path === targetPath) return node;
            if (node.children) {
              const found = findNode(node.children, targetPath);
              if (found) return found;
            }
          }
          return null;
        };
        const node = findNode(currentFileTree, filePath);
        const isDir = node?.type === "directory";
        // Backup content for undo (text files only)
        const content = !inDocuments && !isDir && workspacePath
          ? await readFileContent(workspacePath, filePath)
          : undefined;
        const success = inDocuments
          ? await deleteDocumentsEntry(filePath, isDir ?? false)
          : await deleteItem(filePath, isDir ?? false);
        if (!success) {
          failed.push(basenameOf(filePath));
        } else if (content !== undefined) {
          pushUndo({
            type: 'delete',
            description: `Delete ${basenameOf(filePath)}`,
            originalPath: filePath,
            isDirectory: false,
            content,
          });
        }
      }
      clearSelection();
    } else {
      // Backup for undo
      const content = !inDocuments && !deleteConfirm.isDirectory && workspacePath
        ? await readFileContent(workspacePath, deleteConfirm.path)
        : undefined;
      const success = inDocuments
        ? await deleteDocumentsEntry(deleteConfirm.path, deleteConfirm.isDirectory)
        : await deleteItem(deleteConfirm.path, deleteConfirm.isDirectory, workspacePath ?? undefined);
      if (!success) {
        failed.push(deleteConfirm.name);
      } else if (content !== undefined) {
        pushUndo({
          type: 'delete',
          description: `Delete ${deleteConfirm.name}`,
          originalPath: deleteConfirm.path,
          isDirectory: false,
          content,
        });
      }
    }
    if (failed.length > 0) {
      toast.error(t('fileExplorer.deleteFailed', {
        defaultValue: 'Could not delete {{names}}',
        names: failed.join(', '),
      }));
    }
    // Refreshed after a failure too: the rest of a batch, or part of a folder,
    // is already gone from disk.
    if (inDocuments) await useOssSyncStore.getState().syncNow();
    await refreshFileTree();
    if (inDocuments) await refreshKnown();
    setDeleteConfirm(null);
  }, [deleteConfirm, refreshFileTree, pushUndo, workspacePath, documentsTarget, deleteDocumentsEntry, refreshKnown, t]);

  const handleCopyPath = useCallback((path: string) => {
    copyToClipboard(path);
  }, []);

  const handleCopyRelativePath = useCallback(
    (path: string) => {
      if (workspacePath && path.startsWith(workspacePath)) {
        const relative = path.slice(workspacePath.length + 1);
        copyToClipboard(relative);
      } else {
        copyToClipboard(path);
      }
    },
    [workspacePath],
  );

  const handleReveal = useCallback((path: string) => {
    revealInFinder(path);
  }, []);

  const handleOpenDefault = useCallback((path: string) => {
    openWithDefaultApp(path);
  }, []);

  const handleOpenTerminal = useCallback((path: string) => {
    openInTerminal(path);
  }, []);

  const handleAddToAgent = useCallback(
    (path: string) => {
      // Insert as @{filepath} mention so it renders as a file chip in the prompt input
      let displayPath = path;
      if (workspacePath && path.startsWith(workspacePath)) {
        displayPath = path.slice(workspacePath.length + 1);
      }
      const mention = `@{${displayPath}} `;
      import("@/stores/composer-insert").then(({ useComposerInsertStore }) => {
        useComposerInsertStore.getState().insertToChat(mention);
      });
    },
    [workspacePath],
  );

  // ── Clipboard handlers for context menu ──
  // Both modes publish to the OS pasteboard so the selection can be pasted in
  // Finder. Cut lands there as a plain copy — see system-clipboard-files.ts.
  const handleCut = useCallback(
    (paths: string[]) => {
      if (paths.some((p) => isReadOnlyManagedPath(p))) return;
      setClipboard(paths, 'cut');
      setSystemClipboardHasFiles(true);
      void writeSystemClipboardFiles(paths);
    },
    [setClipboard, isReadOnlyManagedPath],
  );

  const handleCopy = useCallback((paths: string[]) => {
    setClipboard(paths, 'copy');
    setSystemClipboardHasFiles(true);
    void writeSystemClipboardFiles(paths);
  }, [setClipboard]);

  /**
   * Cancel flag for an in-flight folder download.
   *
   * A ref rather than state: the loop below reads it between chunks, and a
   * state update would not be visible to a closure already running.
   */
  const downloadCancelRef = useRef(false);

  /**
   * Fetch a path, or everything listed under it when it is a directory.
   *
   * Sent in chunks so a folder of several hundred files reports progress and
   * can be stopped. Stopping leaves what already arrived: each file is either
   * complete on disk or still merely listed, and the rest stay listed — so a
   * partial download is a smaller download, not a broken state.
   *
   * That asymmetry is worth naming, because the delete path deliberately does
   * the opposite. A partially applied mass DELETE loses files for everyone and
   * hides the cause, so that one is all-or-nothing; a partial fetch costs
   * nothing but the bytes not yet fetched.
   *
   * Reports failure rather than queueing: offline means "not now", and a hidden
   * queue would deliver the file long after the person stopped wanting it.
   *
   * Resolves true only when everything asked for landed, so a caller that
   * wants to open the file next knows whether there is one to open.
   */
  const handleDownload = useCallback(async (path: string): Promise<boolean> => {
    if (!aclTeamId) return false;
    const key = teamSyncKeyForPath(path, { syncRoot, workspacePath });
    if (!key) return false;
    // A directory has no entry of its own; everything listed beneath it does.
    const targets = knownDocs.has(key)
      ? [key]
      : [...knownDocs.keys()].filter((k) => k.startsWith(`${key}/`));
    if (targets.length === 0) return false;

    const { fetchDocuments, listKnownDocuments } = await import('@/lib/daemon/daemon-local-client');

    // One file needs no progress reporting; the row's own state is enough.
    if (targets.length === 1) {
      // The daemon answers 200 for a pull that failed — it quarantines the path
      // and counts only what it wrote — so the count is the verdict.
      const landed = await fetchDocuments(aclTeamId, targets).then(
        (fetched) => fetched > 0,
        () => false,
      );
      if (landed) {
        setFailedDownloads((prev) => {
          const next = new Set(prev);
          next.delete(targets[0]);
          return next;
        });
      } else {
        setFailedDownloads((prev) => new Set([...prev, targets[0]]));
        toast.error(t('fileExplorer.downloadFailedToast', 'Download failed — check your connection'));
      }
      await refreshKnown();
      await refreshFileTree();
      return landed;
    }

    const toastId = `download-${key}`;
    downloadCancelRef.current = false;
    // Small enough that cancelling feels immediate, large enough that a few
    // hundred files do not become a few hundred round trips.
    const CHUNK = 20;
    let done = 0;
    let failed = 0;

    const report = () =>
      toast.loading(
        t('fileExplorer.downloadProgress', {
          defaultValue: 'Downloading {{done}} of {{total}}…',
          done,
          total: targets.length,
        }),
        {
          id: toastId,
          action: {
            label: t('common.cancel', 'Cancel'),
            onClick: () => { downloadCancelRef.current = true; },
          },
        },
      );
    report();

    for (let i = 0; i < targets.length; i += CHUNK) {
      if (downloadCancelRef.current) break;
      const chunk = targets.slice(i, i + CHUNK);
      try {
        const fetched = await fetchDocuments(aclTeamId, chunk);
        // Short of the full count, whatever is still only listed is what failed.
        const stillListed = fetched < chunk.length
          ? new Set((await listKnownDocuments(aclTeamId)).map((item) => item.path))
          : new Set<string>();
        const missed = chunk.filter((c) => stillListed.has(c));
        failed += missed.length;
        setFailedDownloads((prev) => {
          const next = new Set(prev);
          for (const c of chunk) next.delete(c);
          for (const c of missed) next.add(c);
          return next;
        });
      } catch {
        failed += chunk.length;
        setFailedDownloads((prev) => new Set([...prev, ...chunk]));
      }
      done += chunk.length;
      report();
    }

    toast.dismiss(toastId);
    if (downloadCancelRef.current) {
      // Says what was kept, not just that it stopped: the files already
      // fetched are real and staying.
      toast.info(
        t('fileExplorer.downloadCancelled', {
          defaultValue: 'Stopped. {{done}} file(s) were downloaded and kept.',
          done: done - failed,
        }),
      );
    } else if (failed > 0) {
      toast.error(t('fileExplorer.downloadFailedToast', 'Download failed — check your connection'));
    }

    await refreshKnown();
    await refreshFileTree();
    return !downloadCancelRef.current && failed === 0;
  }, [aclTeamId, syncRoot, workspacePath, knownDocs, refreshKnown, refreshFileTree, t]);

  /**
   * Open a file — fetching it first when it is only listed.
   *
   * A listed file has nothing on disk, so opening it directly would show an
   * editor with nothing to read. Clicking it is asking for it, which is the
   * whole point of fetching on demand; a failed fetch has already said so, and
   * leaves nothing to open.
   */
  const openTreeFile = useCallback(async (path: string) => {
    if (placeholderPaths.has(path) && !(await handleDownload(path))) return;
    await selectFile(path);
  }, [placeholderPaths, handleDownload, selectFile]);

  /**
   * Give back the local copy. The server keeps it and nobody else is affected;
   * the wording has to carry that, because "remove" and "delete" are one word
   * apart in a user's head and only one of them is team-wide.
   */
  const handleReleaseLocal = useCallback(async (path: string) => {
    if (!aclTeamId) return;
    const key = teamSyncKeyForPath(path, { syncRoot, workspacePath });
    if (!key) return;
    try {
      const { releaseDocuments } = await import('@/lib/daemon/daemon-local-client');
      const released = await releaseDocuments(aclTeamId, [key]);
      if (released.length === 0) {
        // Refused — almost always because the file holds unpushed edits.
        toast.error(
          t('fileExplorer.releaseRefused', 'Not removed — this file has unsaved changes to sync'),
        );
      }
    } catch {
      toast.error(t('fileExplorer.releaseFailed', 'Could not remove the local copy'));
    }
    await refreshKnown();
    await refreshFileTree();
  }, [aclTeamId, syncRoot, workspacePath, refreshKnown, refreshFileTree, t]);

  const handleSaveToKnowledge = useCallback(
    (path: string) => {
      const key = teamSyncKeyForPath(path, { syncRoot, workspacePath });
      if (!key || !key.startsWith('documents/')) return;
      const toastId = `knowledge-extract-${key}`;
      toast.loading(t('knowledgeReview.extracting', '正在抽出资料正文…'), { id: toastId });
      void proposeDocumentToKnowledge(
        {
          absPath: path,
          documentPath: key,
          needsFetch: knownDocs.has(key),
          teamId: aclTeamId ?? undefined,
          readText: (absPath) => readFileContent(workspacePath ?? '', absPath),
        },
        (progress) => {
          if (progress.stage === 'ocr') {
            toast.loading(t('knowledgeReview.ocrRunning', '正在识别扫描件文字…'), { id: toastId });
          } else if (progress.stage === 'extract') {
            toast.loading(t('knowledgeReview.extracting', '正在抽出资料正文…'), { id: toastId });
          } else if (progress.stage === 'distill') {
            toast.loading(t('knowledgeReview.distilling', '正在提炼知识库草稿…'), { id: toastId });
          }
        },
      )
        .then(() => {
          toast.success(
            t('knowledgeReview.opened', '已打开审稿页，确认后才会写入知识库'),
            { id: toastId },
          );
        })
        .catch((err: unknown) => {
          toast.error(err instanceof Error ? err.message : String(err), { id: toastId });
        });
    },
    [aclTeamId, knownDocs, syncRoot, workspacePath, t],
  );

  /**
   * Make a documents directory exist locally, without fetching what the
   * manifest already lists inside it.
   *
   * `reservedNames` are the listed files directly in that directory. A copy
   * that would land on one of them is given a " copy" name instead, so the
   * teammate's file is neither downloaded nor overwritten.
   */
  const prepareDocumentsDir = useCallback(async (dir: string) => {
    const reservedIn = (nested: string) =>
      reservedDocumentBasenames(
        teamSyncKeyForPath(nested, { syncRoot, workspacePath }),
        knownDocsRef.current.keys(),
      )
    if (!isTauri()) return { ok: true as const, reservedNames: reservedIn(dir), reservedIn }
    try {
      const { exists, mkdir } = await import('@tauri-apps/plugin-fs')
      const staged = await ensureLocalDirectory(dir, {
        exists: (path) => exists(path),
        mkdir: (path) => mkdir(path, { recursive: true }),
      })
      if (!staged.ok) return staged
      return { ok: true as const, reservedNames: reservedIn(dir), reservedIn }
    } catch (error) {
      const reason = error instanceof Error && error.message.trim()
        ? error.message.trim()
        : String(error).trim() || 'unknown error'
      return { ok: false as const, reason }
    }
  }, [syncRoot, workspacePath])
  const prepareDocumentsDirRef = useRef(prepareDocumentsDir)
  prepareDocumentsDirRef.current = prepareDocumentsDir

  const importDirFailed = useCallback((reason: string) => {
    toast.error(t('fileExplorer.importDirUnavailable', {
      defaultValue: 'Could not create this folder locally, so nothing was added. {{reason}}',
      reason,
    }))
  }, [t])

  // Right-click on an empty library. There is no row to attach a menu to.
  const [libraryAdd, setLibraryAdd] = useState<null | { mode: 'documents' | 'knowledge'; target: string }>(null);
  // The tab button bumps this. The first value, and any value this tree has
  // already opened, is ignored so switching away and back does not reopen it.
  const seenLibraryAdd = useRef(libraryAddRequest)
  useEffect(() => {
    if (libraryAddRequest === seenLibraryAdd.current) return
    seenLibraryAdd.current = libraryAddRequest
    if (!documentsTarget) return
    setLibraryAdd({ mode: 'documents', target: documentsTarget })
  }, [libraryAddRequest, documentsTarget])

  /**
   * Copy a pick into a documents directory.
   *
   * Files and folders share this. The source stays where it is — a Downloads
   * folder, a mailbox export — and the copy is what syncs.
   */
  const importPicked = useCallback(async (
    targetDir: string,
    kind: 'files' | 'folder',
  ) => {
    if (!isTauri()) return;
    try {
      const { safeOpenDialog } = await import('@/lib/workspace/safe-open-dialog');
      const title = kind === 'folder'
        ? t('fileExplorer.importFolderTitle', 'Choose a folder')
        : t('fileExplorer.importFilesTitle', 'Choose files');
      const picked = kind === 'folder'
        ? await safeOpenDialog({ multiple: false, directory: true, title })
        : await safeOpenDialog({ multiple: true, directory: false, title });
      const paths = Array.isArray(picked) ? picked : picked ? [picked] : [];
      if (paths.length === 0) return;

      const prepared = await prepareDocumentsDir(targetDir)
      if (!prepared.ok) {
        importDirFailed(prepared.reason)
        return
      }

      // The same copy the OS drop uses: scope grant, then one file or folder
      // at a time, refusing to copy a directory into itself. Listed names are
      // reserved so a not-yet-downloaded file is not written over.
      const outcome = await importPathsIntoDirectory(paths, targetDir, {
        allowScope: allowFsScopeDirs,
        copy: (source, dir) => copyItemWithReason(source, dir, {
          reservedNames: prepared.reservedNames,
          reservedIn: prepared.reservedIn,
        }),
      });

      await expandDirectory(targetDir);
      await refreshFileTree();
      if (outcome.failures.length > 0) {
        toast.error(
          t('fileExplorer.importFailed', {
            defaultValue: '{{count}} item(s) could not be added',
            count: outcome.failures.length,
          }),
        );
      }
    } catch (e) {
      toast.error(
        t('fileExplorer.importFailedGeneric', 'Could not add the selected files'),
      );
      console.error('[FileTree] import failed', e);
    }
  }, [expandDirectory, refreshFileTree, t, prepareDocumentsDir, importDirFailed]);

  const handleImportLocal = useCallback(
    (targetDir: string) => importPicked(targetDir, 'files'),
    [importPicked],
  );
  const handleImportFolder = useCallback(
    (targetDir: string) => importPicked(targetDir, 'folder'),
    [importPicked],
  );

  const handleImportEmailFolder = useCallback(async (targetDir: string) => {
    if (!isTauri()) return;
    try {
      const { safeOpenDialog } = await import('@/lib/workspace/safe-open-dialog');
      const { homeDir } = await import('@tauri-apps/api/path');
      let home = '';
      try {
        home = await homeDir();
      } catch {
        home = '';
      }
      const picked = await safeOpenDialog({
        multiple: false,
        directory: true,
        title: t('fileExplorer.importEmailFolderTitle', 'Choose an email folder'),
        defaultPath: home ? emailMailboxDefaultDir(currentDesktopOs(), home) : undefined,
      });
      const source = typeof picked === 'string' ? picked : null;
      if (!source || isPathAtOrUnder(targetDir, source)) return;

      const prepared = await prepareDocumentsDir(targetDir)
      if (!prepared.ok) {
        importDirFailed(prepared.reason)
        return
      }
      const reservedFolders = new Set<string>([
        ...prepared.reservedNames,
        ...reservedDocumentFolderNames(
          teamSyncKeyForPath(targetDir, { syncRoot, workspacePath }),
          knownDocsRef.current.keys(),
        ),
      ])

      await allowFsScopeDirs(fsScopeDirsForPicked([source]));
      const result = await importEmailFolderFromDisk(source, targetDir, reservedFolders);
      if (!result.ok) {
        toast.error(
          result.reason === 'pst-only'
            ? t(
                'fileExplorer.emailFolderPst',
                "Outlook data files (.pst / .ost) can't be read directly. Export that mailbox folder as .msg files, then add the folder.",
              )
            : result.reason === 'empty'
              ? t('fileExplorer.emailFolderEmpty', 'That folder has no email messages')
              : t(
                  'fileExplorer.emailFolderNotMail',
                  "That folder doesn't look like email. Use Add folder for other files.",
                ),
        );
        return;
      }
      await expandDirectory(targetDir);
      await refreshFileTree();
      toast.success(
        t('fileExplorer.emailFolderImported', {
          defaultValue: 'Added {{count}} message(s) to "{{folder}}"',
          count: result.messageCount,
          folder: result.folderName,
        }),
      );
    } catch (e) {
      toast.error(t('fileExplorer.importEmailFailed', 'Could not add the email folder'));
      console.error('[FileTree] email folder import failed', e);
    }
  }, [expandDirectory, refreshFileTree, t, prepareDocumentsDir, importDirFailed, syncRoot, workspacePath]);

  const handleCopyToTeamKnowledge = useCallback(
    async (path: string, isDirectory: boolean) => {
      if (!syncRoot) return;
      const syncKey = teamSyncKeyForPath(path, { syncRoot, workspacePath });
      const mountMeta = resolvePartnerMountMeta(syncKey, partnerCatalog);
      const result = await copyPartnerKnowledgeToTeam({
        sourcePath: path,
        isDirectory,
        syncRoot,
        workspacePath,
        mountMeta,
      });
      if (!result.ok) {
        toast.error(
          t('teamShare.copyToTeamKnowledgeFailed', {
            defaultValue: 'Could not copy to team knowledge: {{reason}}',
            reason: result.reason,
          }),
        );
        return;
      }
      await refreshFileTree();
      const knowledgeDir = joinPathLike(syncRoot, 'knowledge');
      await expandDirectory(knowledgeDir);
      if (isDirectory) {
        await expandDirectory(result.destPath);
      } else {
        await selectFile(result.destPath);
      }
      toast.success(
        t('teamShare.copyToTeamKnowledgeSuccess', {
          defaultValue: 'Copied to team knowledge: {{name}}',
          name: basenameOf(result.destPath),
        }),
      );
    },
    [syncRoot, workspacePath, partnerCatalog, refreshFileTree, expandDirectory, selectFile, t],
  );

  const pasteInto = useCallback(
    (targetDir: string) => {
      if (isReadOnlyManagedPath(targetDir)) return Promise.resolve(false);
      const reserved = listedNamesIn(targetDir);
      return reserved.size > 0 ? pasteFiles(targetDir, reserved) : pasteFiles(targetDir);
    },
    [pasteFiles, listedNamesIn, isReadOnlyManagedPath],
  );

  const handlePaste = useCallback(async (targetDir: string) => {
    if (isReadOnlyManagedPath(targetDir)) return;
    const success = await pasteInto(targetDir);
    if (success) {
      await expandDirectory(targetDir);
      return;
    }
    // An empty pasteboard is not an error — the menu item can be visible when
    // the OS clipboard turns out to hold text or an image rather than files.
    if (clipboardPaths.length > 0 || systemClipboardHasFiles) {
      toast.error(t('fileExplorer.pasteFailed', 'Paste failed'));
    }
  }, [pasteInto, expandDirectory, clipboardPaths, systemClipboardHasFiles, t, isReadOnlyManagedPath]);

  // ── Duplicate handler ──
  const handleDuplicate = useCallback(async (path: string) => {
    if (isReadOnlyManagedPath(path)) return;
    const success = await duplicateItem(path);
    if (success) {
      await refreshFileTree();
    } else {
      toast.error(t('fileExplorer.duplicateFailed', 'Duplicate failed'));
    }
  }, [refreshFileTree, t, isReadOnlyManagedPath]);

  // ── Drag and drop handlers ──
  /**
   * Whether a dragged row may land in `targetDir`; says why when it may not.
   *
   * A listed-only directory is not on disk, so its shell is created first. A
   * name the team already has is refused — a move onto that path would collide
   * with the file that has not been downloaded here.
   */
  const canDropInto = useCallback(async (sourcePath: string, targetDir: string): Promise<boolean> => {
    if (!isDocumentsImportTarget(targetDir, { syncRoot, workspacePath })) return true;
    const prepared = await prepareDocumentsDir(targetDir);
    if (!prepared.ok) {
      importDirFailed(prepared.reason);
      return false;
    }
    const fileName = basenameOf(sourcePath);
    if (listedNamesIn(targetDir).has(fileName)) {
      toastListedName(fileName);
      return false;
    }
    return true;
  }, [prepareDocumentsDir, importDirFailed, listedNamesIn, toastListedName, syncRoot, workspacePath]);

  /** Move a row into a directory. Shared by the HTML5 drop and the Tauri one. */
  const moveInto = useCallback(async (sourcePath: string, targetDir: string) => {
    if (isReadOnlyManagedPath(sourcePath) || isReadOnlyManagedPath(targetDir)) return;
    if (isSamePath(dirnameOf(sourcePath), targetDir)) return;
    if (!(await canDropInto(sourcePath, targetDir))) return;
    const fileName = basenameOf(sourcePath);
    const newPath = joinPathLike(targetDir, fileName);
    if (await moveItem(sourcePath, targetDir)) {
      pushUndo({
        type: 'move',
        description: `Move ${fileName} to ${basenameOf(targetDir)}`,
        originalPath: sourcePath,
        newPath,
        isDirectory: false,
      });
      await refreshFileTree();
      await expandDirectory(targetDir);
    } else if (await pathExists(newPath)) {
      toastNameTaken(fileName);
    } else {
      toast.error(t('fileExplorer.moveFailed', {
        defaultValue: 'Could not move "{{name}}"',
        name: fileName,
      }));
    }
  }, [canDropInto, pushUndo, refreshFileTree, expandDirectory, toastNameTaken, t, isReadOnlyManagedPath]);
  const moveIntoRef = useRef(moveInto);
  moveIntoRef.current = moveInto;

  // Track drag source in a ref so Tauri event listeners can access it
  const dragSourcePathRef = useRef<string | null>(null);

  const handleDragStart = useCallback(
    (e: React.DragEvent, path: string) => {
      if (isReadOnlyManagedPath(path)) {
        e.preventDefault();
        return;
      }
      setDragSourcePath(path);
      dragSourcePathRef.current = path;
      e.dataTransfer.setData("text/plain", path);
      e.dataTransfer.setData(`application/x-${appShortName}-filepath`, path);
      e.dataTransfer.effectAllowed = "copyMove";
    },
    [isReadOnlyManagedPath],
  );

  const handleDragOver = useCallback(
    (e: React.DragEvent, path: string) => {
      if (isReadOnlyManagedPath(path)) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = e.altKey ? "copy" : "move";
      // Don't allow dropping on self or on a child of the dragged item
      if (dragSourcePath && isPathAtOrUnder(path, dragSourcePath)) {
        return;
      }
      setDragOverPath(path);
    },
    [dragSourcePath, isReadOnlyManagedPath],
  );

  const handleDragLeave = useCallback((_e: React.DragEvent) => {
    setDragOverPath(null);
  }, []);

  const handleDragEnd = useCallback(() => {
    if (isTauri()) {
      // Defer ALL cleanup — tauri://drag-drop arrives asynchronously after
      // the HTML5 dragend and needs both refs to detect internal drags and
      // resolve the drop target. If drag was cancelled, timeout ensures cleanup.
      setTimeout(() => {
        dragSourcePathRef.current = null;
        setDragSourcePath(null);
        setDragOverPath(null);
      }, 300);
    } else {
      dragSourcePathRef.current = null;
      setDragSourcePath(null);
      setDragOverPath(null);
    }
  }, []);

  const handleDrop = useCallback(
    async (e: React.DragEvent, targetDirPath: string) => {
      e.preventDefault();
      setDragOverPath(null);
      // Use ref as fallback — Tauri's dragDropEnabled may prevent dataTransfer access
      const sourcePath = e.dataTransfer.getData("text/plain") || dragSourcePathRef.current;
      dragSourcePathRef.current = null;
      setDragSourcePath(null);
      if (!sourcePath || isSamePath(sourcePath, targetDirPath)) return;
      if (isReadOnlyManagedPath(targetDirPath)) return;
      // Don't drop into own subtree
      if (isPathUnder(targetDirPath, sourcePath)) return;

      // Option/Alt+drag = copy, otherwise move
      if (e.altKey) {
        if (!(await canDropInto(sourcePath, targetDirPath))) return;
        const success = await copyItem(sourcePath, targetDirPath);
        if (success) {
          await refreshFileTree();
          await expandDirectory(targetDirPath);
        }
      } else {
        await moveInto(sourcePath, targetDirPath);
      }
      setDragSourcePath(null);
    },
    [refreshFileTree, expandDirectory, canDropInto, moveInto, isReadOnlyManagedPath],
  );

  // Filter and flatten tree
  const { filteredTree, effectiveExpandedPaths } = useMemo(() => {
    const filterResult = filterTree(fileTree, filterText);
    const merged =
      filterResult.autoExpandPaths.size > 0
        ? new Set([...expandedPaths, ...filterResult.autoExpandPaths])
        : expandedPaths;
    return {
      filteredTree: filterResult.nodes,
      effectiveExpandedPaths: merged,
    };
  }, [fileTree, filterText, expandedPaths]);
  const flatNodes = useMemo(
    () => flattenTree(filteredTree, effectiveExpandedPaths),
    [filteredTree, effectiveExpandedPaths],
  );
  const useVirtual = flatNodes.length > VIRTUAL_SCROLL_THRESHOLD;

  // Virtualizer
  const virtualizer = useVirtualizer({
    count: useVirtual ? flatNodes.length : 0,
    getScrollElement: () => parentRef.current,
    estimateSize: () => ROW_HEIGHT,
    overscan: 20,
  });

  const handleKeyDown = useFileTreeKeyboard({
    flatNodes,
    focusedPath,
    renamingPath,
    creatingIn,
    effectiveExpandedPaths,
    treeRoot,
    selectedFiles,
    setFocusedPath,
    expandDirectory: expandTreeDirectory,
    collapseDirectory,
    collapseCompacted,
    selectFile: openTreeFile,
    handleDelete,
    handleDuplicate,
    handleCopy,
    handleCut,
    clipboardPaths,
    systemClipboardHasFiles,
    pasteFiles: pasteInto,
    treeContainerRef,
    setRenamingPath: (path: string | null) => {
      if (path && isReadOnlyManagedPath(path)) return;
      setRenamingPath(path);
    },
  });

  // Auto-scroll to reveal selected file (when file is selected from editor)
  useEffect(() => {
    if (!selectedFile) return;
    // Small delay to let tree render
    const timer = setTimeout(() => {
      const el = treeContainerRef.current?.querySelector(
        `[data-path="${CSS.escape(selectedFile)}"]`,
      );
      el?.scrollIntoView({ block: "nearest" });
    }, 100);
    return () => clearTimeout(timer);
  }, [selectedFile]);

  // Auto-reveal active file in tree when tab changes
  // Dynamic import to avoid circular dependency (workspace ↔ tabs)
  useEffect(() => {
    let cancelled = false;
    let unsubscribe: (() => void) | undefined;
    import('@/stores/tabs').then(({ useTabsStore }) => {
      if (cancelled) return;
      let prevActiveTabId = useTabsStore.getState().activeTabId;
      unsubscribe = useTabsStore.subscribe((state) => {
        if (state.activeTabId === prevActiveTabId) return;
        prevActiveTabId = state.activeTabId;
        if (!state.activeTabId) {
          useWorkspaceStore.setState({ selectedFile: null, selectedFiles: [], focusedPath: null });
          return;
        }
        const tab = state.tabs.find(t => t.id === state.activeTabId);
        if (tab?.type === 'file' && tab.target) {
          // Only reveal if the file was opened from outside the tree (e.g. tab click, chat link).
          // If selectedFile already matches, the user clicked in the tree — no need to reveal.
          const alreadySelected = useWorkspaceStore.getState().selectedFile === tab.target;
          useWorkspaceStore.getState().selectFile(tab.target).catch(() => {});
          if (!alreadySelected) {
            revealFile(tab.target).catch(() => {});
          }
        }
      });
    });
    return () => { cancelled = true; unsubscribe?.(); };
  }, [revealFile]);

  // Listen for Tauri native drag-drop events (external file drops from OS)
  // Use flatNodesRef so the drag-over handler can resolve file paths to parent dirs
  const flatNodesRef = useRef(flatNodes);
  useEffect(() => { flatNodesRef.current = flatNodes; }, [flatNodes]);

  const getDropPane = useCallback(
    () => dropPaneRef?.current ?? treeContainerRef.current,
    [dropPaneRef],
  );

  useOsFileDrop({
    workspacePath,
    treeRoot,
    refreshFileTree,
    expandDirectory,
    dragSourcePathRef,
    dragOverPathRef,
    flatNodesRef,
    moveIntoRef,
    setDragSourcePath,
    setDragOverPath,
    libraryKind: dropKind,
    getDropPane,
    prepareDocumentsDirRef,
  });

  const closeLibraryAdd = () => setLibraryAdd(null);
  const libraryAddDialog = (
    <LibraryAddDialog
      open={libraryAdd !== null}
      mode={libraryAdd?.mode ?? 'documents'}
      onOpenChange={(open) => {
        if (!open) closeLibraryAdd();
      }}
      onAddFiles={() => {
        const dir = libraryAdd?.target;
        closeLibraryAdd();
        if (dir) setTimeout(() => { void handleImportLocal(dir); }, 0);
      }}
      onAddFolder={() => {
        const dir = libraryAdd?.target;
        closeLibraryAdd();
        if (dir) setTimeout(() => { void handleImportFolder(dir); }, 0);
      }}
      onAddEmailFolder={() => {
        const dir = libraryAdd?.target;
        closeLibraryAdd();
        if (dir) setTimeout(() => { void handleImportEmailFolder(dir); }, 0);
      }}
      onNewFile={onRootCreateRequest ? () => { closeLibraryAdd(); onRootCreateRequest('file'); } : undefined}
      onNewFolder={onRootCreateRequest ? () => { closeLibraryAdd(); onRootCreateRequest('folder'); } : undefined}
    />
  );

  // Over the library but not on a folder: the import lands in the root, and
  // the pane itself is the highlight (there is no row for the root).
  const rootDropActive = Boolean(
    documentsTarget && dragOverPath && isSamePath(dragOverPath, documentsTarget),
  );

  // An empty tree still has to render the root create row when one is pending:
  // the per-node create flow hangs off a node's context menu, so an empty tree
  // has no other way in, and returning the empty state here made the caller's
  // "New document" button look inert.
  if (fileTree.length === 0) {
    if (rootCreating && onRootCreateConfirm && onRootCreateCancel) {
      return (
        <>
          <div className="py-1">
            <InlineInput
              defaultValue={
                rootCreating === "file"
                  ? `untitled${defaultFileExtension ?? ""}`
                  : "new-folder"
              }
              onConfirm={onRootCreateConfirm}
              onCancel={onRootCreateCancel}
              level={0}
              icon={
                rootCreating === "file" ? (
                  <File className="h-4 w-4 shrink-0 text-muted-foreground" />
                ) : (
                  <ChevronRight className="h-3.5 w-3.5 shrink-0 text-muted-foreground rotate-90" />
                )
              }
            />
          </div>
          {libraryAddDialog}
        </>
      );
    }
    if (rootLoadError) {
      return (
        <div
          data-testid="file-tree-load-error"
          className="flex flex-col items-center justify-center gap-2 px-6 py-8 text-center"
        >
          <p className="text-sm text-muted-foreground">
            {t("fileExplorer.loadFailed", "Couldn't load files")}
          </p>
          <p className="max-w-[280px] break-all text-[12px] text-faint">{rootLoadError}</p>
          <button
            type="button"
            className="text-[12px] text-ink-2 underline-offset-2 hover:underline disabled:opacity-50"
            disabled={retryingRoot}
            onClick={() => void retryRootLoad()}
          >
            {t("fileExplorer.retryLoad", "Retry")}
          </button>
        </div>
      );
    }
    // No row means no context menu. The empty pane is the hit target, and the
    // dialog is the menu: 资料库 can take files, a folder, or a mailbox folder;
    // 知识库 can only start a note or a folder.
    if (documentsTarget || (onRootCreateRequest && treeRoot)) {
      const knowledgeOnly = !documentsTarget;
      return (
        <>
          <div
            ref={treeContainerRef}
            data-testid="library-empty"
            data-library-drop={dropKind}
            className={cn(
              "flex h-full min-h-[240px] w-full cursor-context-menu flex-col items-center justify-center gap-1 px-6 py-8 text-center",
              rootDropActive && "bg-foreground/[0.04] ring-1 ring-inset ring-foreground/20",
            )}
            onContextMenu={(e) => {
              e.preventDefault();
              setLibraryAdd(
                documentsTarget
                  ? { mode: 'documents', target: documentsTarget }
                  : { mode: 'knowledge', target: treeRoot as string },
              );
            }}
          >
            <p className="text-sm text-muted-foreground">
              {knowledgeOnly
                ? t('fileExplorer.libraryEmptyKnowledge', 'Nothing here yet')
                : t('fileExplorer.libraryEmpty', 'Nothing here yet')}
            </p>
            <p className="max-w-[260px] text-[12px] text-faint">
              {knowledgeOnly
                ? t('fileExplorer.libraryEmptyKnowledgeHint', 'Right-click to create a note or a folder.')
                : t('fileExplorer.libraryEmptyHint', 'Drop files or folders here, or use Upload file above.')}
            </p>
            {rootDropActive && (
              <p className="text-[12px] text-ink-2">
                {t('fileExplorer.libraryDropRootHint', 'Release to add to Documents')}
              </p>
            )}
          </div>
          {libraryAddDialog}
        </>
      );
    }
    return (
      <div className="flex items-center justify-center py-8 text-sm text-muted-foreground">
        {t("fileExplorer.noFilesFound", "No files found")}
      </div>
    );
  }

  if (filterText.trim() && filteredTree.length === 0) {
    return (
      <>
        <div className="flex items-center justify-center py-8 text-sm text-muted-foreground">
          {t("fileExplorer.noFilesMatchFilter", "No files match filter")}
        </div>
        {libraryAddDialog}
      </>
    );
  }

  const findCreatingIndex = (nodes: FlatTreeNode[]): number => {
    if (!creatingIn) return -1;
    for (let i = 0; i < nodes.length; i++) {
      if (nodes[i].node.path === creatingIn.dirPath) {
        return i + 1;
      }
    }
    return -1;
  };

  const creatingIndex = findCreatingIndex(flatNodes);
  const creatingLevel = creatingIn
    ? (flatNodes.find((n) => n.node.path === creatingIn.dirPath)?.level ?? 0) +
      1
    : 0;

  const buildItemProps = (node: FileNode, level: number, compactName?: string, compactedPaths?: string[]) => ({
    node,
    level,
    compactName,
    compactedPaths,
    onCollapseCompacted: collapseCompacted,
    isSelected: selectedFilesSet.has(node.path) || selectedFile === node.path,
    isFocused: focusedPath === node.path,
    isExpanded: effectiveExpandedPaths.has(node.path),
    isLoading: loadingPaths.has(node.path),
    loadError:
      node.type === 'directory'
        ? directoryLoadErrors?.[normalizePathForCompare(node.path)] ?? null
        : null,
    isRenaming: renamingPath === node.path,
    isDragOver: dragOverPath === node.path,
    // Team knowledge only, and on every surface the document appears on: the
    // Knowledge column and the workspace `team-knowledge` link are two
    // spellings of the same file, and `teamSyncKeyForPath` maps both.
    syncStatus: (() => {
      if (!anyBadges) return null;
      const syncKey = teamSyncKeyForPath(node.path, { syncRoot, workspacePath });
      if (!syncKey || isPartnerKnowledgeSyncKey(syncKey)) return null;
      return node.type === 'directory'
        ? badgeForDirectory(syncKey, badges)
        : (badges[syncKey] ?? null);
    })(),
    // Excluded from sync by the ignore rules. Not a sync state — it is the
    // absence of one — so the row is dimmed rather than given a sixth colour
    // alongside the five that make up the sync-status scale.
    syncIgnored: (() => {
      if (ignoredRoots.size === 0) return false;
      const syncKey = teamSyncKeyForPath(node.path, { syncRoot, workspacePath });
      if (!syncKey || isPartnerKnowledgeSyncKey(syncKey)) return false;
      return isIgnoredSyncKey(syncKey, ignoredRoots);
    })(),
    // Whether the row has a cloud counterpart at all — which is what decides
    // if "show the cloud version" is a meaningful thing to offer on it.
    isTeamKnowledge: (() => {
      if (node.type === 'directory') return false;
      const syncKey = teamSyncKeyForPath(node.path, { syncRoot, workspacePath });
      return syncKey !== null && !isPartnerKnowledgeSyncKey(syncKey);
    })(),
    onSelectFile: openTreeFile,
    // The rows as drawn: the store's own tree knows neither an external root
    // nor the filter nor the files that are only listed.
    onSelectFileRange: (path: string) =>
      selectFileRange(
        path,
        flatNodes.filter((row) => row.node.type === 'file').map((row) => row.node.path),
      ),
    onToggleFileSelection: toggleFileSelection,
    onExpandDirectory: handleExpandDirectory,
    onCollapseDirectory: handleCollapseDirectory,
    onNewFile: handleNewFile,
    onNewFolder: handleNewFolder,
    onRename: handleRename,
    onRenameConfirm: handleRenameConfirm,
    onRenameCancel: handleRenameCancel,
    onDelete: handleDelete,
    onCopyPath: handleCopyPath,
    onCopyRelativePath: handleCopyRelativePath,
    onReveal: handleReveal,
    onOpenDefault: handleOpenDefault,
    onOpenTerminal: handleOpenTerminal,
    onAddToAgent: handleAddToAgent,
    // Supplied only for directories that are actually part of the synced
    // knowledge tree, and only to someone who can manage the team. Undefined
    // everywhere else, which is what keeps the item out of the ordinary
    // workspace file browser.
    // Only the two fixed roots, and only at the top level: a `knowledge`
    // directory nested three deep is an ordinary folder and keeps its name.
    // The on-disk names stay ASCII everywhere else — manifest keys, ACL
    // prefixes and logs are all addressed by them.
    // The sync root holds exactly two directories and no third one would ever
    // sync, so it offers no create action. `teamSyncKeyForPath` returns null
    // for the root itself while returning a key for everything inside it,
    // which is precisely the distinction needed.
    ...(() => {
      const managedKey = teamSyncKeyForPath(node.path, { syncRoot, workspacePath });
      const agentOwned = isLlmWikiSyncKey(managedKey);
      const partnerParsed = parsePartnerKnowledgeSyncKey(managedKey);
      const partnerOwned = partnerParsed !== null;
      return {
        agentOwned,
        partnerOwned,
        partnerManagedBadge:
          node.type === 'directory' && isPartnerMountHeaderSyncKey(managedKey),
        onCopyToTeamKnowledge:
          partnerParsed?.kind === 'mount' ? handleCopyToTeamKnowledge : undefined,
        disallowCreate:
          (node.type === 'directory' && syncRoot != null && isSamePath(node.path, syncRoot)) ||
          agentOwned ||
          partnerOwned,
      };
    })(),
    localizedName: localizedRootName(node, compactName),
    // Documents only. Knowledge is shared consensus — everyone on the team sees
    // the same thing — so it is never offered a restriction. That split is
    // editorial rather than technical, which is why it lives here and not in a
    // database constraint.
    ...(() => {
      const key = teamSyncKeyForPath(node.path, { syncRoot, workspacePath });
      if (!key || !key.startsWith('documents/')) return {};
      const listedOnly = knownDocs.has(key);
      // A directory is offered a download when anything beneath it is listed.
      const hasListedBelow =
        node.type === 'directory' && [...knownDocs.keys()].some((k) => k.startsWith(`${key}/`));
      return {
        // The row, not the key: a folder drawn only from the listing is just as
        // absent from disk as a listed file, and is marked the same way.
        isNotDownloaded: placeholderPaths.has(node.path),
        downloadFailed: failedDownloads.has(key),
        onDownload: listedOnly || hasListedBelow ? handleDownload : undefined,
        // Only what is actually held locally can be given back. A directory is
        // not offered it: releasing a whole subtree in one click is too easy to
        // do by accident for something that looks like deleting.
        onReleaseLocal:
          node.type !== 'directory' && !listedOnly ? handleReleaseLocal : undefined,
        onSaveToKnowledge:
          node.type !== 'directory' ? handleSaveToKnowledge : undefined,
      };
    })(),
    // 资料库 only — see the prop's own note for why 知识库 does not get this.
    // A directory inside documents, not the root: the root is not a row here.
    ...(node.type === 'directory' &&
    (teamSyncKeyForPath(node.path, { syncRoot, workspacePath })?.startsWith('documents/') ?? false)
      ? {
          onImportLocal: handleImportLocal,
          onImportFolder: handleImportFolder,
          onImportEmailFolder: handleImportEmailFolder,
        }
      : {}),
    onManagePermissions: (() => {
      if (!canManageTeam || node.type !== 'directory') return undefined
      const syncKey = teamSyncKeyForPath(node.path, { syncRoot, workspacePath })
      if (syncKey === null) return undefined
      const prefix = `${syncKey}/`
      // A top-level folder is a role library; a nested one only when it
      // already carries a legacy rule to edit or remove.
      if (isDocumentLibraryPrefix(prefix)) return handleManagePermissions
      return prefix.startsWith('documents/') && restrictedPrefixes.has(prefix)
        ? handleManagePermissions
        : undefined
    })(),
    // Its OWN rule, not one inherited from an ancestor: descendants are drawn
    // nested under the folder that is already marked.
    isPermissionRestricted:
      node.type === 'directory' &&
      restrictedPrefixes.size > 0 &&
      (() => {
        const key = teamSyncKeyForPath(node.path, { syncRoot, workspacePath });
        return key !== null && restrictedPrefixes.has(`${key}/`);
      })(),
    // A writers rule: everyone can read, only the grant list can modify.
    // Members learn the prefix from the daemon (they are not given the rule
    // list). Admins also see it on the folder the rule is attached to.
    isWriteRestricted:
      node.type === 'directory' &&
      (() => {
        const key = teamSyncKeyForPath(node.path, { syncRoot, workspacePath });
        if (key === null) return false;
        return writerRulePrefixes.has(`${key}/`) || isUnderAclPrefix(key, writeDeniedPrefixes);
      })(),
    onDragStart: handleDragStart,
    onDragOver: handleDragOver,
    onDragLeave: handleDragLeave,
    onDragEnd: handleDragEnd,
    onDrop: handleDrop,
    onCut: handleCut,
    onCopy: handleCopy,
    onPaste: handlePaste,
    onDuplicate: handleDuplicate,
    hasClipboard: clipboardPaths.length > 0 || systemClipboardHasFiles,
    isClipboardCut: clipboardMode === 'cut',
    clipboardPaths,
  });

  const treeContent = !useVirtual ? (
    <div className="py-1">
      {rootCreating && onRootCreateConfirm && onRootCreateCancel && (
        <InlineInput
          defaultValue={
            rootCreating === 'file' ? `untitled${defaultFileExtension ?? ''}` : 'new-folder'
          }
          onConfirm={onRootCreateConfirm}
          onCancel={onRootCreateCancel}
          level={0}
          icon={
            rootCreating === 'file' ? (
              <File className="h-4 w-4 shrink-0 text-muted-foreground" />
            ) : (
              <ChevronRight className="h-3.5 w-3.5 shrink-0 text-muted-foreground rotate-90" />
            )
          }
        />
      )}
      {flatNodes.map(({ node, level, compactName, compactedPaths }, index) => (
        <React.Fragment key={node.path}>
          <FileTreeItem {...buildItemProps(node, level, compactName, compactedPaths)} />
          {creatingIn && index === creatingIndex - 1 && (
            <InlineInput
              defaultValue={
                creatingIn.type === "file"
                  ? `untitled${defaultFileExtension ?? ""}`
                  : "new-folder"
              }
              onConfirm={handleCreateConfirm}
              onCancel={() => setCreatingIn(null)}
              level={creatingLevel}
              icon={
                creatingIn.type === "file" ? (
                  <File className="h-4 w-4 shrink-0 text-muted-foreground" />
                ) : (
                  <ChevronRight className="h-3.5 w-3.5 shrink-0 text-muted-foreground rotate-90" />
                )
              }
            />
          )}
        </React.Fragment>
      ))}
    </div>
  ) : (
    <div ref={parentRef} className="py-1 h-full overflow-auto">
      <div
        style={{
          height: `${virtualizer.getTotalSize()}px`,
          width: "100%",
          position: "relative",
        }}
      >
        {virtualizer.getVirtualItems().map((virtualRow) => {
          const { node, level, compactName, compactedPaths } = flatNodes[virtualRow.index];
          return (
            <div
              key={node.path}
              style={{
                position: "absolute",
                top: 0,
                left: 0,
                width: "100%",
                height: `${virtualRow.size}px`,
                transform: `translateY(${virtualRow.start}px)`,
              }}
            >
              <FileTreeItem {...buildItemProps(node, level, compactName, compactedPaths)} />
            </div>
          );
        })}
      </div>
    </div>
  );

  return (
    <>
      <div
        ref={treeContainerRef}
        tabIndex={creatingIn || renamingPath ? -1 : 0}
        onKeyDown={handleKeyDown}
        onFocusCapture={
          creatingIn || renamingPath
            ? (e) => {
                // While inline editing, prevent anything in the tree from stealing focus.
                // This guards against Radix ContextMenu focus restoration and similar.
                const input = treeContainerRef.current?.querySelector<HTMLInputElement>(
                  'input.inline-edit-input',
                );
                if (input && e.target !== input) {
                  e.stopPropagation();
                  requestAnimationFrame(() => {
                    input.focus({ preventScroll: true });
                    input.select();
                  });
                }
              }
            : undefined
        }
        data-library-drop={dropKind}
        className={cn(
          "outline-none min-h-full",
          rootDropActive && "bg-foreground/[0.04] ring-1 ring-inset ring-foreground/15",
        )}
      >
        {treeContent}
      </div>

      {/*
        Mounted only once a folder has actually been right-clicked, so the
        ordinary workspace tree never pays for it.
      */}
      {aclPrefix && (
        <React.Suspense fallback={null}>
          {isDocumentLibraryPrefix(aclPrefix) ? (
            <DocumentLibraryDialog
              prefix={aclPrefix}
              open={aclPrefix !== null}
              onOpenChange={handleAclDialogOpenChange}
            />
          ) : (
            <KnowledgeAclDialog
              prefix={aclPrefix}
              open={aclPrefix !== null}
              onOpenChange={handleAclDialogOpenChange}
            />
          )}
        </React.Suspense>
      )}

      {/* Delete confirmation dialog */}
      <AlertDialog
        open={!!deleteConfirm}
        onOpenChange={(open) => !open && setDeleteConfirm(null)}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {deleteConfirm?.isBatch
                ? t("fileExplorer.confirmBatchDeleteTitle", "Delete {{count}} items?", { count: deleteConfirm?.count })
                : t("fileExplorer.confirmDeleteTitle", "Delete \"{{name}}\"?", { name: deleteConfirm?.name })}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {documentsTarget
                ? t("fileExplorer.confirmDocumentsDeleteDesc", "This moves the selection to the 资料库 recycle bin. You can restore it from there.")
                : deleteConfirm?.isBatch
                ? t("fileExplorer.confirmBatchDeleteDesc", "This will permanently delete all selected items. This action cannot be undone for directories.")
                : deleteConfirm?.isDirectory
                  ? t("fileExplorer.confirmDeleteDirDesc", "This will permanently delete this folder and all its contents.")
                  : t("fileExplorer.confirmDeleteFileDesc", "This will permanently delete this file.")}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t("common.cancel", "Cancel")}</AlertDialogCancel>
            <AlertDialogAction variant="destructive" onClick={executeDelete}>
              {t("fileExplorer.delete", "Delete")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
      {libraryAddDialog}
    </>
  );
}
