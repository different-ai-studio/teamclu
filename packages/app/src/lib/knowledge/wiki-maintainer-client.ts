import { invoke } from '@tauri-apps/api/core'

import { loadSelectableModels, teamModelId } from '@/lib/agent/selectable-models'
import { getBackend } from '@/lib/backend/provider'
import {
  fetchDocuments,
  listKnownDocuments,
} from '@/lib/daemon/daemon-local-client'
import { SESSION_CONCLUSIONS_FOLDER } from '@/lib/knowledge/session-knowledge-draft'
import { useTeamShareBrowserStore } from '@/stores/team-share-browser'
import { useWorkspaceStore } from '@/stores/workspace'
import type {
  WikiCompilerModel,
  WikiLargeSourceChoice,
  WikiPrepareSummary,
  WikiPublishResult,
  WikiSourceDirectory,
} from '@/components/teamshare/WikiMaintainerRunSheet'
import type { WikiMaintainerStatus } from '@/lib/backend/cloud-api/wiki-maintainer'

interface DiscoverResponse {
  directories: WikiSourceDirectory[]
  nodes?: WikiSourceDirectory[]
  unsupported?: string[]
}

export interface WikiSourceDiscovery {
  directories: WikiSourceDirectory[]
  unsupported: string[]
}

const WIKI_SOURCE_EXTENSIONS = new Set([
  'md',
  'txt',
  'html',
  'htm',
  'csv',
  'json',
  'yaml',
  'yml',
  'pdf',
  'doc',
  'docx',
  'pptx',
  'xlsx',
  'png',
  'jpg',
  'jpeg',
  'webp',
])

const PROTECTED_SOURCE_SEGMENTS = new Set([
  '_secrets',
  '.git',
  'personnel',
  'discipline',
  'insurance',
])

interface WikiCheckpointProgress {
  stage: 'checkpoint'
  expectedGeneration: number
  configVersion: number
  checkpointPath: string
  sha256: string
  size: number
  manifest: Record<string, unknown> & { teamId?: string; generation?: number }
}

export function wikiSelectionCovers(selection: string, path: string): boolean {
  if (selection.endsWith('/')) return path.startsWith(selection)
  return path === selection
}

function isUnderSelected(path: string, selected: string[]): boolean {
  return selected.some((selection) => wikiSelectionCovers(selection, path))
}

function restrictedDocumentPrefixes(acl: Array<{ pathPrefix: string }>): string[] {
  return [
    ...new Set(
      acl.map((rule) => rule.pathPrefix).filter((prefix) => prefix.startsWith('documents/')),
    ),
  ].sort()
}

function isRestrictedDocument(path: string, restricted: string[]): boolean {
  return restricted.some(
    (prefix) => path === prefix || path.startsWith(prefix.endsWith('/') ? prefix : `${prefix}/`),
  )
}

function prefixesOverlap(a: string, b: string): boolean {
  return a.startsWith(b) || b.startsWith(a)
}

function integerValue(value: unknown): number | null {
  if (typeof value === 'number' && Number.isSafeInteger(value)) return value
  if (typeof value === 'string' && /^(?:0|[1-9]\d*)$/.test(value.trim())) {
    const parsed = Number(value.trim())
    return Number.isSafeInteger(parsed) ? parsed : null
  }
  return null
}

function sameInteger(left: unknown, right: unknown): boolean {
  const a = integerValue(left)
  const b = integerValue(right)
  return a !== null && a === b
}

/**
 * `invoke()` rejects with the command's `Err(String)` — a bare string, never
 * an Error. Dropping that string collapsed every desktop restore failure into
 * "Wiki checkpoint download failed."
 */
function wikiError(error: unknown, fallback: string): Error {
  if (error instanceof Error) return error
  if (typeof error === 'string' && error.trim()) return new Error(error.trim())
  if (error && typeof error === 'object') {
    const message = (error as { message?: unknown }).message
    if (typeof message === 'string' && message.trim()) return new Error(message.trim())
  }
  return new Error(fallback)
}

// Permissions can change between compile and publish. A folder restricted
// after the compile may already be in the target pages, so publishing waits
// for a recompile.
async function assertNoNewRestrictedSources(
  teamId: string,
  sourceDirectories: string[],
  compiledWith: string[],
): Promise<void> {
  let restricted: string[]
  try {
    restricted = restrictedDocumentPrefixes(
      await getBackend().knowledgeAcl.listKnowledgeAcl(teamId),
    )
  } catch {
    throw new Error('Could not confirm folder permissions. Try publishing again.')
  }
  const known = new Set(compiledWith)
  const added = restricted.filter(
    (prefix) =>
      !known.has(prefix) && sourceDirectories.some((folder) => prefixesOverlap(folder, prefix)),
  )
  if (added.length > 0) {
    throw new Error('Folder permissions changed since this compile. Compile again before publishing.')
  }
}

function normalizeWikiSource(raw: string): string | null {
  if (typeof raw !== 'string') return null
  const path = raw.replace(/\\/g, '/').trim()
  if (!path.startsWith('documents/') || path.includes('\0')) return null
  const isFolder = path.endsWith('/')
  const body = path.slice('documents/'.length, isFolder ? -1 : undefined)
  if (!body) return null
  const parts = body.split('/')
  if (
    parts.some(
      (part) =>
        part === '' ||
        part === '.' ||
        part === '..' ||
        part.startsWith('.') ||
        PROTECTED_SOURCE_SEGMENTS.has(part),
    )
  ) {
    return null
  }
  if (isFolder) return path
  const base = parts[parts.length - 1] ?? ''
  const dot = base.lastIndexOf('.')
  if (dot <= 0 || dot === base.length - 1) return null
  const ext = base.slice(dot + 1).toLowerCase()
  return WIKI_SOURCE_EXTENSIONS.has(ext) ? path : null
}

/** Drop a path that is already covered by a selected folder. */
export function collapseWikiSources(paths: string[]): string[] {
  const unique = [...new Set(paths)]
  return unique
    .filter(
      (path) =>
        !unique.some(
          (other) => other !== path && other.endsWith('/') && path.startsWith(other),
        ),
    )
    .sort()
}

/**
 * Folders (`documents/a/b/`) and individual files (`documents/a/b/note.pdf`).
 * The Documents root is not a source. A file inside a selected folder is
 * redundant and dropped.
 */
export function wikiSourceFolders(paths: string[]): string[] {
  const cleaned = paths
    .map((path) => normalizeWikiSource(path))
    .filter((path): path is string => path !== null)
  return collapseWikiSources(cleaned)
}

function findSourceNode(
  nodes: WikiSourceDirectory[],
  path: string,
): WikiSourceDirectory | null {
  for (const node of nodes) {
    if (node.path === path) return node
    const child = node.children ? findSourceNode(node.children, path) : null
    if (child) return child
  }
  return null
}

/** Everything under `folder` except `excluded`, keeping subfolders whole. */
function pathsBesides(node: WikiSourceDirectory, excluded: string): string[] {
  const out: string[] = []
  for (const child of node.children ?? []) {
    const contains =
      child.path === excluded || (child.path.endsWith('/') && excluded.startsWith(child.path))
    if (!contains) {
      out.push(child.path)
      continue
    }
    if (child.path !== excluded) out.push(...pathsBesides(child, excluded))
  }
  return out
}

/**
 * Check or uncheck one folder or file. Checking a folder replaces the
 * individual picks inside it. Unchecking one file inside a checked folder
 * keeps the other children.
 */
export function toggleWikiSourceSelection(
  selected: string[],
  path: string,
  nodes: WikiSourceDirectory[],
): string[] {
  const ancestor = selected.find(
    (item) => item !== path && item.endsWith('/') && path.startsWith(item),
  )
  if (selected.includes(path)) {
    return collapseWikiSources(selected.filter((item) => item !== path))
  }
  if (ancestor) {
    const folder = findSourceNode(nodes, ancestor)
    const rest = folder ? pathsBesides(folder, path) : []
    return collapseWikiSources([
      ...selected.filter((item) => item !== ancestor),
      ...rest,
    ])
  }
  const withoutDescendants = selected.filter(
    (item) => !(path.endsWith('/') && item.startsWith(path)),
  )
  return collapseWikiSources([...withoutDescendants, path])
}

async function restoreCheckpointGeneration(
  teamId: string,
  generation: number,
  publishedCommit: string | null,
  source: 'latest' | 'exact',
): Promise<void> {
  const maintainer = getBackend().wikiMaintainer
  let lastError: unknown
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const remote =
        source === 'latest' && attempt === 0
          ? await maintainer.downloadLatestCheckpoint(teamId)
          : await maintainer.downloadCheckpoint(teamId, generation)
      const remoteGeneration = integerValue(remote.generation)
      if (remoteGeneration === null || remoteGeneration !== generation) {
        throw new Error('Wiki checkpoint download returned another generation.')
      }
      const size = integerValue(remote.size)
      if (size === null || size < 1) {
        throw new Error('Wiki checkpoint download returned an invalid size.')
      }
      if (typeof remote.url !== 'string' || remote.url.trim() === '') {
        throw new Error('Wiki checkpoint download returned no URL.')
      }
      if (typeof remote.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(remote.sha256)) {
        throw new Error('Wiki checkpoint download returned an invalid hash.')
      }
      await invoke('kb_maintainer_restore_checkpoint', {
        request: {
          teamId,
          url: remote.url,
          sha256: remote.sha256,
          size,
          publishedCommit,
        },
      })
      return
    } catch (error) {
      lastError = error
    }
  }
  throw wikiError(lastError, 'Wiki checkpoint download failed.')
}

async function restoreLatestCheckpoint(
  teamId: string,
  status: WikiMaintainerStatus,
): Promise<void> {
  if (!status.checkpoint) return
  const generation = integerValue(status.checkpoint.generation)
  if (generation === null || generation < 1) {
    throw new Error('Wiki checkpoint has no generation.')
  }
  const local = await invoke<{
    generation: number
    publishedCommit?: string | null
  }>(
    'kb_maintainer_local_checkpoint_status',
    { teamId },
  )
  if (
    sameInteger(local?.generation ?? 0, generation) &&
    (local?.publishedCommit ?? null) === (status.publishedCommit ?? null)
  ) {
    return
  }
  try {
    await restoreCheckpointGeneration(
      teamId,
      generation,
      status.publishedCommit ?? null,
      'latest',
    )
  } catch (latestError) {
    const parent = integerValue(status.checkpoint.parentGeneration)
    if (parent === null || parent < 1) throw latestError
    try {
      await restoreCheckpointGeneration(
        teamId,
        parent,
        null,
        'exact',
      )
    } catch {
      throw latestError
    }
  }
}

async function uploadCheckpointPackage(
  teamId: string,
  checkpoint: {
    expectedGeneration: number
    configVersion: number
    checkpointPath: string
    sha256: string
    size: number
    manifest: Record<string, unknown> & { generation?: number }
  },
): Promise<void> {
  const maintainer = getBackend().wikiMaintainer
  const prepared = await maintainer.prepareCheckpoint(teamId, {
    expectedGeneration: checkpoint.expectedGeneration,
    configVersion: checkpoint.configVersion,
    sha256: checkpoint.sha256,
    size: checkpoint.size,
  })
  if (prepared.requiresUpload) {
    if (!prepared.presignedPut) {
      throw new Error('Cloud API did not return a Wiki checkpoint upload URL.')
    }
    await invoke('kb_maintainer_upload_checkpoint', {
      request: {
        teamId,
        checkpointPath: checkpoint.checkpointPath,
        url: prepared.presignedPut,
        sha256: checkpoint.sha256,
        size: checkpoint.size,
      },
    })
  }
  await maintainer.completeCheckpoint(teamId, {
    expectedGeneration: checkpoint.expectedGeneration,
    configVersion: checkpoint.configVersion,
    sha256: checkpoint.sha256,
    size: checkpoint.size,
    objectKey: prepared.objectKey,
    manifest: checkpoint.manifest,
  })
}

/** Selected documents that differ from what the last compile looked at. */
export interface WikiSourceChanges {
  added: number
  changed: number
  deleted: number
}

/**
 * What changed in the library since the Wiki was last compiled, or `null` when
 * this machine cannot tell: nothing compiled yet, or the latest compile ran on
 * another maintainer's machine.
 */
export async function loadWikiSourceChanges(teamId: string): Promise<WikiSourceChanges | null> {
  const status = await getBackend().wikiMaintainer.getStatus(teamId)
  const selected = status.config?.config.sourceDirectories
  const sourceDirectories = wikiSourceFolders(
    Array.isArray(selected)
      ? selected.filter((path): path is string => typeof path === 'string')
      : [],
  )
  if (sourceDirectories.length === 0 || !integerValue(status.generation)) return null
  const local = await invoke<{ generation: number }>('kb_maintainer_local_checkpoint_status', {
    teamId,
  })
  if (!sameInteger(local?.generation, status.generation)) return null
  const [acl, known] = await Promise.all([
    getBackend().knowledgeAcl.listKnowledgeAcl(teamId),
    listKnownDocuments(teamId),
  ])
  return invoke<WikiSourceChanges>('kb_maintainer_source_changes', {
    teamId,
    sourceDirectories,
    known: known.map((item) => item.path),
    restricted: restrictedDocumentPrefixes(acl),
  })
}

export async function loadWikiMaintenanceBootstrap(teamId: string): Promise<{
  sourceDirectories: string[]
  compilerModel: string
  checkpointModel: string
  needsAdopt: boolean
  recoveredSummary: WikiPrepareSummary | null
}> {
  const status = await getBackend().wikiMaintainer.getStatus(teamId)
  const config = status.config?.config
  const sourceDirectories = wikiSourceFolders(
    Array.isArray(config?.sourceDirectories)
      ? config.sourceDirectories.filter(
          (path): path is string => typeof path === 'string',
        )
      : [],
  )
  const compilerModel =
    typeof config?.compilerModel === 'string' ? config.compilerModel : ''
  const manifest = status.checkpoint?.manifest
  const checkpointModel =
    manifest && typeof manifest.compilerModel === 'string' ? manifest.compilerModel : ''
  const vault =
    status.generation === 0
      ? await invoke<{ needsAdopt?: boolean }>('kb_maintainer_inspect_vault', {
          teamId,
        }).catch(() => ({ needsAdopt: false }))
      : { needsAdopt: false }
  if (
    status.stage !== 'ready_to_publish' &&
    status.stage !== 'publishing'
  ) {
    return {
      sourceDirectories,
      compilerModel,
      checkpointModel,
      needsAdopt: vault.needsAdopt === true,
      recoveredSummary: null,
    }
  }
  await restoreLatestCheckpoint(teamId, status)
  const recoveredSummary = await invoke<WikiPrepareSummary | null>(
    'kb_maintainer_recovered_summary',
    { teamId },
  )
  return {
    sourceDirectories,
    compilerModel,
    checkpointModel,
    needsAdopt: false,
    recoveredSummary,
  }
}

export async function discoverWikiSourceDirectories(
  teamId: string,
): Promise<WikiSourceDiscovery> {
  const known = await listKnownDocuments(teamId)
  const response = await invoke<DiscoverResponse>('kb_maintainer_discover', {
    teamId,
    knownPaths: known.map((item) => item.path),
  })
  return {
    directories:
      response.nodes && response.nodes.length > 0 ? response.nodes : response.directories,
    unsupported: Array.isArray(response.unsupported) ? response.unsupported : [],
  }
}

/**
 * Whether the library has session conclusions the Wiki is not compiled from.
 * A folder nobody selected is outside `loadWikiSourceChanges`, so without this
 * the first conclusions would wait unnoticed.
 */
export async function hasUnselectedSessionConclusions(teamId: string): Promise<boolean> {
  const status = await getBackend().wikiMaintainer.getStatus(teamId)
  const selected = status.config?.config.sourceDirectories
  if (
    Array.isArray(selected) &&
    selected.some(
      (path) => typeof path === 'string' && prefixesOverlap(path, SESSION_CONCLUSIONS_FOLDER),
    )
  ) {
    return false
  }
  const { directories } = await discoverWikiSourceDirectories(teamId)
  return directories.some((item) => item.path.startsWith(SESSION_CONCLUSIONS_FOLDER))
}

/** Keep a previously saved compiler id when it is still in the list.
 *  Older saves stored the bare team model id (`glm-4.6`); the picker now
 *  uses `provider/model`. */
export function pickSavedCompilerModel(
  saved: string,
  models: WikiCompilerModel[],
): string {
  if (saved && models.some((model) => model.id === saved)) return saved
  if (saved && !saved.includes('/')) {
    const prefixed = teamModelId(saved)
    if (models.some((model) => model.id === prefixed)) return prefixed
  }
  return models[0]?.id ?? ''
}

export async function loadWikiCompilerModels(
  teamId: string,
): Promise<WikiCompilerModel[]> {
  const models = await loadSelectableModels(teamId)
  return models.map((model) => ({
    id: model.id,
    name: model.displayName,
    providerName: model.providerName,
  }))
}

export async function prepareWikiMaintenance(
  teamId: string,
  sourceDirectories: string[],
  compilerModel: string,
  visionChoice?: 'accept' | 'decline',
  largeSourceChoices?: Record<string, WikiLargeSourceChoice>,
): Promise<WikiPrepareSummary> {
  const folders = wikiSourceFolders(sourceDirectories)
  if (folders.length === 0) {
    throw new Error(
      'Choose a folder or a file inside Documents.',
    )
  }
  const maintainer = getBackend().wikiMaintainer
  const status = await maintainer.getStatus(teamId)
  const desiredConfig = {
    schemaVersion: 1,
    sourceDirectories: folders,
    compilerModel,
  }
  let configVersion = status.config?.version ?? 0
  if (
    !status.config ||
    JSON.stringify(status.config.config) !== JSON.stringify(desiredConfig)
  ) {
    const saved = await maintainer.putConfig(teamId, {
      expectedVersion: configVersion,
      config: desiredConfig,
    })
    configVersion = saved.version
  }

  await restoreLatestCheckpoint(teamId, status)

  // Live owner/admin ACL list. Any failure stops before local files are touched.
  const acl = await getBackend().knowledgeAcl.listKnowledgeAcl(teamId)
  const restricted = restrictedDocumentPrefixes(acl)
  // The compiler gets the whole listing, not just the selection: a source it
  // compiled earlier that is neither on disk nor listed here counts as deleted,
  // and its pages are withdrawn.
  const known = (await listKnownDocuments(teamId)).filter(
    (item) => !isRestrictedDocument(item.path, restricted),
  )
  const [localPaths, importedPaths] = await Promise.all([
    invoke<string[]>('kb_maintainer_list_local_documents', {
      teamId,
      sourceDirectories: folders,
    }),
    invoke<string[]>('kb_maintainer_imported_source_paths', { teamId }),
  ])
  const local = new Set(localPaths)
  const imported = new Set(importedPaths)
  // Only lazy-fetch never-downloaded files. Paths already imported but missing
  // on disk were deleted by the user and must retract, not resurrect. A file the
  // compiler cannot read is not worth a download, nor a failed one a stop.
  const missing = known
    .map((item) => item.path)
    .filter(
      (path) =>
        isUnderSelected(path, folders) &&
        normalizeWikiSource(path) === path &&
        !local.has(path) &&
        !imported.has(path),
    )
  if (missing.length > 0) {
    const fetched = await fetchDocuments(teamId, missing)
    if (fetched !== missing.length) {
      throw new Error(
        `Could not download all selected source files (${fetched}/${missing.length}). Check the team sync connection and try again.`,
      )
    }
  }
  const { listen } = await import('@tauri-apps/api/event')
  let checkpointQueue = Promise.resolve()
  let checkpointFailure: unknown = null
  const unlisten = await listen<WikiCheckpointProgress>(
    'kb-maintainer:progress',
    (event) => {
      const checkpoint = event.payload
      if (
        checkpoint.stage !== 'checkpoint' ||
        checkpoint.manifest.teamId !== teamId
      ) {
        return
      }
      checkpointQueue = checkpointQueue.then(async () => {
        try {
          const prepared = await maintainer.prepareCheckpoint(teamId, {
            expectedGeneration: checkpoint.expectedGeneration,
            configVersion: checkpoint.configVersion,
            sha256: checkpoint.sha256,
            size: checkpoint.size,
          })
          if (prepared.requiresUpload) {
            if (!prepared.presignedPut) {
              throw new Error('Cloud API did not return a Wiki checkpoint upload URL.')
            }
            await invoke('kb_maintainer_upload_checkpoint', {
              request: {
                teamId,
                checkpointPath: checkpoint.checkpointPath,
                url: prepared.presignedPut,
                sha256: checkpoint.sha256,
                size: checkpoint.size,
              },
            })
          }
          await maintainer.completeCheckpoint(teamId, {
            expectedGeneration: checkpoint.expectedGeneration,
            configVersion: checkpoint.configVersion,
            sha256: checkpoint.sha256,
            size: checkpoint.size,
            objectKey: prepared.objectKey,
            manifest: checkpoint.manifest,
          })
          await invoke('kb_maintainer_ack_checkpoint', {
            teamId,
            generation: checkpoint.manifest.generation,
            accepted: true,
            manifest: checkpoint.manifest,
          })
        } catch (error) {
          checkpointFailure = error
          try {
            await invoke('kb_maintainer_ack_checkpoint', {
              teamId,
              generation: checkpoint.manifest.generation,
              accepted: false,
              manifest: null,
            })
          } catch (ackError) {
            // Must not reject the queue: that would hide `checkpointFailure`
            // and skip `unlisten` below.
            console.error('[WikiMaintainer] checkpoint ack failed:', ackError)
          }
        }
      })
    },
  )
  let summary: WikiPrepareSummary | undefined
  let prepareFailure: unknown = null
  try {
    summary = await invoke<WikiPrepareSummary>('kb_maintainer_prepare', {
      request: {
        teamId,
        sourceDirectories: folders,
        compilerModel,
        expectedGeneration: status.generation,
        configVersion,
        aclPrefixes: acl.map((rule) => rule.pathPrefix),
        known,
        visionChoice: visionChoice ?? 'ask',
        largeSourceChoices: largeSourceChoices ?? null,
      },
    })
  } catch (error) {
    prepareFailure = error
  } finally {
    await checkpointQueue
    unlisten()
  }
  if (checkpointFailure) {
    try {
      const latest = await maintainer.getStatus(teamId)
      await restoreLatestCheckpoint(teamId, latest)
    } catch (restoreError) {
      const uploadMessage = wikiError(checkpointFailure, 'Wiki checkpoint upload failed.').message
      const restoreMessage = wikiError(restoreError, 'Wiki checkpoint could not be restored.').message
      throw new Error(`${uploadMessage} ${restoreMessage}`, { cause: restoreError })
    }
    throw checkpointFailure
  }
  if (prepareFailure) throw prepareFailure
  if (!summary) throw new Error('Wiki compiler returned no summary.')
  return summary
}

export async function publishWikiMaintenance(
  teamId: string,
  summary: WikiPrepareSummary,
  acceptVisionCost: boolean,
): Promise<WikiPublishResult> {
  if (!summary.targetCommit || !summary.targetTreeHash || !summary.nodeId) {
    throw new Error('This Wiki summary predates portable publishing. Run maintenance again.')
  }
  const maintainer = getBackend().wikiMaintainer
  const status = await maintainer.getStatus(teamId)
  if (
    !status.config ||
    !status.checkpoint ||
    (status.stage !== 'ready_to_publish' && status.stage !== 'publishing')
  ) {
    throw new Error('The cloud Wiki checkpoint is not ready to publish.')
  }
  const checkpointTarget = status.checkpoint.manifest
  if (
    checkpointTarget.targetCommit !== summary.targetCommit ||
    checkpointTarget.targetTreeHash !== summary.targetTreeHash ||
    (checkpointTarget.baseTreeHash ?? null) !== (summary.baseTreeHash ?? null) ||
    checkpointTarget.nodeId !== summary.nodeId
  ) {
    throw new Error('The Wiki summary is stale. Reopen maintenance to load the latest checkpoint.')
  }
  if (status.stage !== 'publishing') {
    const configured = status.config.config.sourceDirectories
    await assertNoNewRestrictedSources(
      teamId,
      wikiSourceFolders(Array.isArray(configured) ? configured.map(String) : []),
      summary.restrictedPrefixes ?? [],
    )
  }
  const claim =
    status.stage === 'publishing'
      ? await maintainer.recoverPublish(teamId)
      : await maintainer.beginPublish(teamId, {
          generation: status.generation,
          configVersion: status.config.version,
          targetCommit: summary.targetCommit,
          targetTreeHash: summary.targetTreeHash,
          baseTreeHash: summary.baseTreeHash ?? null,
          nodeId: summary.nodeId,
        })
  const result = await invoke<WikiPublishResult>('kb_maintainer_publish', {
    teamId,
    runId: summary.runId,
    acceptVisionCost,
    cloudPublishingRecovery: status.stage === 'publishing',
    targetCommit: summary.targetCommit,
    targetTreeHash: summary.targetTreeHash,
    baseTreeHash: summary.baseTreeHash ?? null,
  })
  await maintainer.completePublish(teamId, {
    publishToken: claim.publishToken,
    syncStatus:
      result.syncStatus === 'synced'
        ? 'synced'
        : 'published_local_sync_pending',
  })
  try {
    const baseline = await invoke<{
      checkpointPath?: string
      expectedGeneration: number
      configVersion: number
      sha256: string
      size: number
      manifest: Record<string, unknown> & { generation?: number }
    }>('kb_maintainer_create_baseline', {
      request: {
        teamId,
        expectedGeneration: status.generation,
        configVersion: status.config.version,
        nodeId: summary.nodeId,
        compilerModel:
          typeof status.config.config.compilerModel === 'string'
            ? status.config.config.compilerModel
            : summary.nodeId,
      },
    })
    if (baseline?.checkpointPath) {
      await uploadCheckpointPackage(teamId, {
        expectedGeneration: baseline.expectedGeneration,
        configVersion: baseline.configVersion,
        checkpointPath: baseline.checkpointPath,
        sha256: baseline.sha256,
        size: baseline.size,
        manifest: baseline.manifest,
      })
    }
  } catch {
    // Publish already completed. A baseline can be written by the next checkpoint.
  }
  const syncRoot = useTeamShareBrowserStore.getState().syncRoot
  if (syncRoot) {
    await useWorkspaceStore.getState().refreshExternalRoot(syncRoot)
  }
  return result
}

export async function adoptExistingWiki(teamId: string): Promise<void> {
  const maintainer = getBackend().wikiMaintainer
  const status = await maintainer.getStatus(teamId)
  if (status.generation !== 0 || status.checkpoint) {
    throw new Error('This Wiki already has a cloud checkpoint.')
  }
  const adopted = await invoke<{
    checkpointPath: string
    expectedGeneration: number
    configVersion: number
    sha256: string
    size: number
    manifest: Record<string, unknown> & { generation?: number }
  }>('kb_maintainer_adopt_wiki', { teamId })
  await uploadCheckpointPackage(teamId, adopted)
}

export async function cancelWikiMaintenance(runId: string): Promise<void> {
  await invoke('kb_maintainer_cancel', { runId })
}
