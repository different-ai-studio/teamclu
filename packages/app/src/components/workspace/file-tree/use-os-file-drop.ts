//! The Tauri native drag-drop listeners: files dropped on the window from
//! Finder, Explorer, or a Linux file manager, and internal row drags that
//! Tauri intercepts before HTML5 does.
//!
//! A drop on 资料库 is imported with the same copy as Add files / Add folder.
//! A drop on 知识库 is refused. The workspace file tree still copies into
//! itself, and leaves a drop that landed on either library alone.
//!
//! Lives outside `FileTree` because it is the one effect in that component
//! with no React state of its own — it reads refs, writes two setters, and
//! re-subscribes only when the workspace or the tree root changes.

import { useEffect, useRef } from "react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import { basenameOf, dirnameOf, isPathUnder, isSamePath, joinPathLike } from "@/lib/fs-path";
import type { CopyItemOptions } from "../file-tree-operations";
import { allowFsScopeDirs } from "@/lib/fs-scope";
import type { LibraryDropKind } from "@/lib/knowledge/documents-import";
import {
  documentsDropMessage,
  importPathsIntoDirectory,
  isOverDocumentsOrKnowledgePane,
  isOverDropPane,
  nodeFromDropHit,
  resolveLibraryDropTarget,
} from "@/lib/knowledge/documents-drop";
import { isChatInputDropTarget, isPointOverElement, osDropClientPosition } from "@/lib/ui/chat-file-drop";
import { isTauri } from "@/lib/utils";
import { useWorkspaceStore } from "@/stores/workspace";
import type { FlatTreeNode } from "./flatten";

type WorkspaceState = ReturnType<typeof useWorkspaceStore.getState>;

export function useOsFileDrop({
  workspacePath,
  treeRoot,
  refreshFileTree,
  expandDirectory,
  dragSourcePathRef,
  dragOverPathRef,
  flatNodesRef,
  pushUndoRef,
  setDragSourcePath,
  setDragOverPath,
  libraryKind = "workspace",
  getDropPane,
  prepareDocumentsDirRef,
}: {
  workspacePath: string | null;
  treeRoot: string | null;
  refreshFileTree: WorkspaceState["refreshFileTree"];
  expandDirectory: WorkspaceState["expandDirectory"];
  dragSourcePathRef: React.MutableRefObject<string | null>;
  dragOverPathRef: React.MutableRefObject<string | null>;
  flatNodesRef: React.MutableRefObject<FlatTreeNode[]>;
  pushUndoRef: React.MutableRefObject<WorkspaceState["pushUndo"]>;
  setDragSourcePath: (path: string | null) => void;
  setDragOverPath: (path: string | null) => void;
  /**
   * `documents` imports into 资料库. `knowledge` refuses the drop so a shared
   * listener cannot copy files into the wiki. `workspace` is the file panel.
   */
  libraryKind?: LibraryDropKind;
  /** The pane this tree paints. Drops are attributed by its rectangle. */
  getDropPane?: () => Element | null;
  /**
   * Creates a listed-only documents directory before the copy, and reports
   * the names that must not be written. Absent outside 资料库.
   */
  prepareDocumentsDirRef?: React.MutableRefObject<
    (dir: string) => Promise<
      | { ok: true; reservedNames: ReadonlySet<string>; reservedIn: CopyItemOptions["reservedIn"] }
      | { ok: false; reason: string }
    >
  >;
}) {
  const { t } = useTranslation();
  const libraryKindRef = useRef(libraryKind);
  const getDropPaneRef = useRef(getDropPane);
  const treeRootRef = useRef(treeRoot);
  libraryKindRef.current = libraryKind;
  getDropPaneRef.current = getDropPane;
  treeRootRef.current = treeRoot;

  useEffect(() => {
    // 资料库 and 知识库 browse a directory outside the workspace, so a missing
    // workspace must not disable their drop listener. The workspace file tree
    // still has nothing to copy into until a workspace is open.
    if (!isTauri()) return;
    if (libraryKind === 'workspace' && !workspacePath) return;
    if (libraryKind !== 'workspace' && !treeRoot) return;
    let cancelled = false;
    const unlisteners: (() => void)[] = [];

    import('@tauri-apps/api/event').then(async ({ listen }) => {
      if (cancelled) return;

      // Handle external file drop (or internal drag that landed outside the file tree)
      unlisteners.push(await listen<{ paths: string[]; position: { x: number; y: number } }>(
        'tauri://drag-drop',
        async (event) => {
          // Internal drag-move: Tauri intercepts the HTML5 drop event.
          // Check if the drop target was inside the file tree (perform move)
          // or outside (dispatch to prompt input / other drop targets).
          if (dragSourcePathRef.current) {
            const sourcePath = dragSourcePathRef.current;
            // Read refs before clearing state to avoid race with useEffect sync
            let targetDir = dragOverPathRef.current;
            dragSourcePathRef.current = null;
            setDragSourcePath(null);
            setDragOverPath(null);

            // Resolve drop target: prefer dragOverPath (set by HTML5 dragover
            // on directories), fall back to elementFromPoint for file targets
            if (!targetDir) {
              const { x, y } = osDropClientPosition(event.payload.position);
              const el = document.elementFromPoint(x, y);
              const treeItem = el?.closest('[data-path]') as HTMLElement | null;
              if (treeItem) {
                const path = treeItem.getAttribute('data-path');
                if (path) {
                  const node = flatNodesRef.current.find(fn => fn.node.path === path);
                  if (node && node.node.type === 'file') {
                    targetDir = dirnameOf(path) || treeRoot;
                  } else {
                    targetDir = path;
                  }
                }
              }
            }

            // Drop landed on a directory in the file tree → move
            if (targetDir && !isSamePath(targetDir, sourcePath) && !isPathUnder(targetDir, sourcePath)) {
              const fileName = basenameOf(sourcePath);
              const newPath = joinPathLike(targetDir, fileName);
              const { moveItem } = await import('../file-tree-operations');
              const success = await moveItem(sourcePath, targetDir);
              if (success) {
                pushUndoRef.current({
                  type: 'move',
                  description: `Move ${fileName} to ${basenameOf(targetDir)}`,
                  originalPath: sourcePath,
                  newPath,
                  isDirectory: false,
                });
                await refreshFileTree();
                await expandDirectory(targetDir);
              }
              return;
            }

            // Drop landed outside the file tree → dispatch for prompt input
            window.dispatchEvent(new CustomEvent('teamclu:filedrop', {
              detail: { path: sourcePath, position: event.payload.position },
            }));
            return;
          }
          const paths = event.payload.paths;
          // An empty path list is the macOS screenshot thumbnail: the shell
          // materializes the image and emits a second drag-drop that carries
          // the path. Nothing can be imported from the empty one.
          if (!paths || paths.length === 0) return;

          const dropPos = event.payload.position;
          const clientPos = osDropClientPosition(dropPos);
          const hit = document.elementFromPoint(clientPos.x, clientPos.y);
          const kind = libraryKindRef.current;
          const root = treeRootRef.current;

          if (kind === 'documents' && root) {
            const overPane = isOverDropPane(dropPos, getDropPaneRef.current?.() ?? null, hit);
            const targetDir = resolveLibraryDropTarget({
              overPane,
              hit: nodeFromDropHit(hit, flatNodesRef.current),
              treeRoot: root,
            });
            setDragOverPath(null);
            if (!targetDir) return;

            const { copyItemWithReason } = await import('../file-tree-operations');
            const prepared = prepareDocumentsDirRef?.current
              ? await prepareDocumentsDirRef.current(targetDir)
              : null;
            if (prepared && !prepared.ok) {
              toast.error(t('fileExplorer.importDirUnavailable', {
                defaultValue: 'Could not create this folder locally, so nothing was added. {{reason}}',
                reason: prepared.reason,
              }));
              return;
            }
            const copyOptions = prepared && prepared.ok
              ? { reservedNames: prepared.reservedNames, reservedIn: prepared.reservedIn }
              : undefined
            const outcome = await importPathsIntoDirectory(paths, targetDir, {
              allowScope: allowFsScopeDirs,
              // Omit the options argument when nothing was reserved. Callers
              // that copy with two arguments (and the tests of that shape)
              // stay on the plain copy.
              copy: copyOptions
                ? (source, dir) => copyItemWithReason(source, dir, copyOptions)
                : (source, dir) => copyItemWithReason(source, dir),
            });
            const intoFolder = isSamePath(targetDir, root) ? null : basenameOf(targetDir);
            const notice = documentsDropMessage(outcome, intoFolder, (key, options) => {
              if (options === undefined) return t(key);
              if (typeof options === 'string') return t(key, options);
              return t(key, options as { defaultValue: string });
            });
            if (notice.level === 'success') toast.success(notice.message);
            else toast.error(notice.message);
            // expandDirectory re-lists an external root (资料库 lives outside
            // the workspace tree). refreshFileTree alone would leave the new
            // rows invisible.
            if (outcome.copied > 0) {
              await expandDirectory(targetDir);
              await refreshFileTree();
            }
            return;
          }

          if (kind === 'knowledge') {
            setDragOverPath(null);
            if (!isOverDropPane(dropPos, getDropPaneRef.current?.() ?? null, hit)) return;
            toast.error(t(
              'fileExplorer.libraryDropKnowledgeRejected',
              'The knowledge library does not accept dropped files. Drop them on Documents.',
            ));
            return;
          }

          // OS drops on the chat composer attach as pending files (PromptInput
          // listens to the same tauri://drag-drop event). Do not copy into the
          // workspace in that case — previously every external drop was treated
          // as a file-tree import, so drag-to-input silently stopped working.
          const chatInput = document.querySelector('[data-testid="chat-input-area"]');
          // Prefer geometry over elementFromPoint — during native DnD the
          // hit-test under the cursor can miss the composer chrome.
          if (
            isPointOverElement(dropPos, chatInput) ||
            isChatInputDropTarget(hit)
          ) {
            setDragOverPath(null);
            return;
          }

          if (isOverDocumentsOrKnowledgePane(
            dropPos,
            hit,
            document.querySelectorAll('[data-library-drop]'),
          )) {
            // 资料库 or 知识库 owns this drop. Copying it into the workspace
            // as well is how a library drop used to land in two trees.
            setDragOverPath(null);
            return;
          }

          const targetDir = dragOverPathRef.current || root;
          if (!targetDir) return;

          // Tauri's drop handler grants dropped paths only to the asset-protocol
          // scope, NOT to tauri-plugin-fs — so reading the source via plugin-fs
          // is "forbidden path" for anything outside the granted roots (SEC-2).
          // Widen the plugin scope ourselves before copying; recursive so folder
          // drops can read their children too.
          await allowFsScopeDirs(paths);

          const { copyExternalFiles } = await import('../file-tree-operations');
          const success = await copyExternalFiles(paths, targetDir);
          if (success) {
            await refreshFileTree();
            if (root && targetDir !== root) {
              await expandDirectory(targetDir);
            }
          } else {
            toast.error(t('fileExplorer.externalDropFailed', 'Failed to copy files'));
          }
          setDragOverPath(null);
        },
      ));
      if (cancelled) { unlisteners.forEach(fn => fn()); return; }

      // Highlight hovered directory during external drag (skip for internal drags)
      unlisteners.push(await listen<{ paths: string[]; position: { x: number; y: number } }>(
        'tauri://drag-over',
        (event) => {
          if (dragSourcePathRef.current) return; // Internal drag handled by HTML5 handlers
          const position = event.payload.position;
          const clientPos = osDropClientPosition(position);
          const el = document.elementFromPoint(clientPos.x, clientPos.y);
          const kind = libraryKindRef.current;
          const root = treeRootRef.current;

          if (kind === 'knowledge') {
            setDragOverPath(null);
            return;
          }

          if (kind === 'documents' && root) {
            const overPane = isOverDropPane(position, getDropPaneRef.current?.() ?? null, el);
            setDragOverPath(resolveLibraryDropTarget({
              overPane,
              hit: nodeFromDropHit(el, flatNodesRef.current),
              treeRoot: root,
            }));
            return;
          }

          if (isOverDocumentsOrKnowledgePane(
            position,
            el,
            document.querySelectorAll('[data-library-drop]'),
          )) {
            setDragOverPath(null);
            return;
          }
          const treeItem = el?.closest('[data-path]') as HTMLElement | null;
          if (treeItem) {
            const path = treeItem.getAttribute('data-path');
            if (path) {
              // Resolve to parent directory if hovering over a file
              const node = flatNodesRef.current.find(fn => fn.node.path === path);
              if (node && node.node.type === 'file') {
                const parentDir = dirnameOf(path);
                setDragOverPath(parentDir || root);
              } else {
                setDragOverPath(path);
              }
              return;
            }
          }
          setDragOverPath(null);
        },
      ));
      if (cancelled) { unlisteners.forEach(fn => fn()); return; }

      // Clear highlight when drag leaves window
      unlisteners.push(await listen('tauri://drag-leave', () => {
        setDragOverPath(null);
      }));
      if (cancelled) { unlisteners.forEach(fn => fn()); return; }
    });

    return () => { cancelled = true; unlisteners.forEach(fn => fn()); };
    // Refs and setState identities are stable; the reactive inputs are these five.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [workspacePath, treeRoot, refreshFileTree, expandDirectory, t, libraryKind]);
}
