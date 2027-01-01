import * as React from 'react'
import { resolveAgentDevicePresenceSync } from '@/lib/agent/agent-device-reachability'
import { capabilityPacksVisibleToMembers } from '@/lib/capability-packs/builtins'
import { packsDetailOccupiesPane } from '@/lib/capability-packs/detail-pane'
import { capabilityPackMatchesQuery } from '@/lib/capability-packs/list-filter'
import { connectorsNeedingAuth } from '@/lib/capability-packs/auth-prompt'
import { probeManagedConnector, type ConnectorProbe } from '@/lib/daemon/capability-connectors'
import { useCapabilityPackAuthStore } from '@/stores/capability-pack-auth'
import { PackGlyph } from '@/components/teamshare/capability-pack-parts'
import { CapabilityPackAuthDialogHost } from '@/components/teamshare/CapabilityPackAuthDialog'
import { QuickFilterChips } from '@/components/ui/quick-filter-chips'
import { DocumentsLibraryToolbar } from '@/components/workspace/DocumentsLibraryToolbar'
import { DocumentsRecycleBinDialog } from '@/components/teamshare/DocumentsRecycleBinDialog'
import { KnowledgeLibraryTabBar } from '@/components/workspace/KnowledgeLibraryTabBar'
import { useTranslation } from 'react-i18next'
import { useTeamSkillCategoryLabel } from '@/lib/skills/team-skill-category'
import { toast } from 'sonner'
import {
  Search,
  Sparkles,
  Plug,
  Box,
  Lock,
  FileText,
  Bookmark,
  Loader2,
  Check,
  ArrowUpCircle,
  Plus,
  AlertTriangle,
  RefreshCw,
  ChevronRight,
  Store,
  Package,
  Bot,
  ChevronDown,
  Trash2,
  Download,
} from 'lucide-react'
import { Button } from '@/components/ui/button'
import { TeamMemoryListPane } from '@/components/memory/TeamMemoryListPane'
import { useTeamPermissions } from '@/lib/team/team-permissions'
import { Input } from '@/components/ui/input'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuTrigger,
} from '@/components/ui/context-menu'
import { useWorkspaceStore } from '@/stores/workspace'
import { useFileChangeListener } from '@/hooks/use-file-change-listener'
import { useCurrentTeamStore } from '@/stores/current-team'
import { getBackend } from '@/lib/backend/provider'
import {
  createNewFile,
  createNewFolder,
  pathExists,
  revealInFinder,
} from '@/components/workspace/file-tree-operations'
import { SkillFileTree, SkillRootMenuItems } from '@/components/teamshare/SkillFileTree'
import { cn } from '@/lib/utils'
import { NATIVE_SCROLLBAR_CLASS } from '@/lib/ui/native-scrollbar'
import { SidebarCollapseToggle } from '@/components/app-sidebar'
import { TrafficLights } from '@/components/ui/traffic-lights'
import { useSidebar } from '@/components/ui/sidebar'
import { useEnvVarsStore } from '@/stores/env-vars'
import { FileBrowser } from '@/components/workspace/FileBrowser'
import { DocumentsSearchResults } from '@/components/workspace/DocumentsSearchResults'
import { TeamDirInitPanel } from '@/components/teamshare/TeamDirInitPanel'
import { isPathUnder, joinPathLike } from '@/lib/fs-path'
import { fileNameError } from '@/lib/file-name'
import { isWikiPublished } from '@/lib/knowledge/wiki-vault'
import { useTeamCloudSync } from '@/hooks/use-team-cloud-sync'
import { TEAM_SYNCED_EVENT } from '@/lib/config/build-config'
import {
  useTeamShareBrowserStore,
  type TeamMcpKind,
  type TeamShareSection,
  type TeamSkillKind,
} from '@/stores/team-share-browser'
import { detailSelectionForSection } from '@/lib/tabs/teamshare-target'
import type { ConnectedAgentRow } from '@/lib/backend/types'
import { useActorPresenceStore } from '@/stores/actor-presence-store'
import {
  getKnownLocalDaemonActorId,
  subscribeLocalDaemonActorId,
} from '@/lib/daemon/local-daemon-identity'
import {
  pickDefaultSubjectActor,
  skillsDetailOccupiesPane,
} from '@/lib/skills/default-subject-actor'
import { useSessionSelectionStore } from '@/stores/session-selection-store'
import { useEngagedAgentStore } from '@/stores/engaged-agent-store'
import { useSessionParticipantStore } from '@/stores/session-participant-store'
import { useUIStore } from '@/stores/ui'
import { encodeWorkspaceId, notifyDaemonSkillsChanged } from '@/lib/daemon/daemon-local-client'
import { SkillScanPaths } from './SkillScanPaths'
import { KnowledgeSyncFooter } from '@/components/teamshare/KnowledgeSyncFooter'
import { KnowledgeInboxStrip } from '@/components/teamshare/KnowledgeInboxStrip'
import { KnowledgeStaleStrip } from '@/components/teamshare/KnowledgeStaleStrip'
import { WikiMaintainerCard } from '@/components/teamshare/WikiMaintainerCard'
import { useTeamConflictsStore } from '@/stores/team-conflicts'
import { KnowledgeOpenButton } from './KnowledgeOpenButton'
import { useObsidianStatus } from '@/hooks/use-obsidian'
import { openVaultInObsidian } from '@/lib/knowledge/obsidian'
import {
  KNOWLEDGE_DEFAULT_EXTENSION,
  withDefaultExtension,
} from '@/lib/knowledge/knowledge-file-names'
import { useTeamSyncStatusStore } from '@/stores/team-sync-status'

/**
 * Agent the Skills column should land on: whoever the current conversation is
 * with, then this machine's daemon. Read at selection time — the engaged pill
 * and the daemon id are both filled in after first paint.
 */
function readPreferredSkillsAgentIds(): string[] {
  const selection = useSessionSelectionStore.getState()
  const sessionId = selection.currentSessionId ?? selection.activeSessionId
  const ids: string[] = []
  if (sessionId) {
    const engaged = useEngagedAgentStore.getState().get(sessionId)
    if (engaged?.id) ids.push(engaged.id)
    const participant = useSessionParticipantStore
      .getState()
      .participantsBySession[sessionId]?.find((row) => row.isAgent)
    if (participant) ids.push(participant.actorId)
  } else {
    const draft = useUIStore.getState().draftPreselectedActor
    if (draft?.kind === 'agent') ids.push(draft.id)
  }
  const localId = getKnownLocalDaemonActorId()
  if (localId) ids.push(localId)
  return ids
}

const SECTION_META: Record<
  TeamShareSection,
  { icon: React.ComponentType<{ className?: string }>; titleKey: string; titleFallback: string }
> = {
  skills: { icon: Sparkles, titleKey: 'teamShare.skills', titleFallback: 'Skills' },
  packs: { icon: Package, titleKey: 'teamShare.packs', titleFallback: 'Capability packs' },
  mcp: { icon: Plug, titleKey: 'teamShare.mcp', titleFallback: 'MCP' },
  env: { icon: Box, titleKey: 'teamShare.env', titleFallback: 'Team Env' },
  knowledge: { icon: Bookmark, titleKey: 'teamShare.knowledge', titleFallback: 'Docs' },
}

interface RowProps {
  active: boolean
  /** Omitted by the skills list, which identifies rows by name alone. */
  icon?: React.ComponentType<{ className?: string }>
  iconTint?: string
  /** A ready-made tile, in place of `icon`. */
  leading?: React.ReactNode
  title: string
  titleMono?: boolean
  subtitle?: string
  meta?: string
  badge?: React.ReactNode
  statusDot?: 'ready' | 'failed' | 'idle'
  trailing?: React.ReactNode
  dimmed?: boolean
  /**
   * `undefined` keeps the plain row. `true` draws a disclosure chevron; `false`
   * reserves its width so rows without a package still line up with the ones
   * that have one.
   */
  expandable?: boolean
  expanded?: boolean
  onToggleExpand?: () => void
  onClick: () => void
}

/**
 * Removing a skill from the team registry, confirmed by typing its name.
 *
 * Type-to-confirm rather than a plain Yes/No because of who is exposed: the
 * click is one person's, the consequence is every member's machine, and there
 * is no undo — the version history goes with the row. A dialog that a reflex
 * can dismiss is the wrong weight for that, and the name has to be read off the
 * row to be typed, which is exactly the "am I on the row I think I am" check
 * that a misfire fails.
 */
export function DeleteTeamSkillDialog({
  slug,
  open,
  busy,
  onCancel,
  onConfirm,
}: {
  slug: string
  open: boolean
  busy: boolean
  onCancel: () => void
  onConfirm: () => void
}) {
  const { t } = useTranslation()
  const [typed, setTyped] = React.useState('')

  // Cleared per skill, not per open: reopening on a different row must not
  // arrive pre-confirmed with the previous row's name still in the box.
  React.useEffect(() => {
    setTyped('')
  }, [slug, open])

  const matches = typed.trim() === slug

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next && !busy) onCancel()
      }}
    >
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{t('teamShare.skillDeleteTeamTitle', '从团队移除')}</DialogTitle>
          <DialogDescription>
            {t(
              'teamShare.skillDeleteTeamConfirm',
              '将「{{name}}」从团队 registry 移除？所有成员都会看不到它，通常 10 分钟内从各自机器卸载。本机未发布的改动会留下个人副本。版本历史一并删除，无法撤销。',
              { name: slug },
            )}
          </DialogDescription>
        </DialogHeader>
        <div className="flex flex-col gap-2">
          <label htmlFor="delete-team-skill-confirm" className="text-[12px] text-muted-foreground">
            {t('teamShare.skillDeleteTeamTypePrompt', '输入 {{name}} 确认', { name: slug })}
          </label>
          <Input
            id="delete-team-skill-confirm"
            value={typed}
            autoFocus
            autoComplete="off"
            spellCheck={false}
            disabled={busy}
            onChange={(e) => setTyped(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && matches && !busy) onConfirm()
            }}
            placeholder={slug}
          />
        </div>
        <DialogFooter>
          <Button type="button" variant="outline" disabled={busy} onClick={onCancel}>
            {t('common.cancel', 'Cancel')}
          </Button>
          <Button
            type="button"
            variant="destructive"
            disabled={busy || !matches}
            onClick={onConfirm}
          >
            {busy ? (
              <Loader2 className="mr-2 h-4 w-4 animate-spin" />
            ) : (
              <Trash2 className="mr-2 h-4 w-4" />
            )}
            {t('teamShare.skillDeleteTeamAction', '移除')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

function ItemRow({
  active,
  icon: Icon,
  iconTint,
  leading,
  title,
  titleMono,
  subtitle,
  meta,
  badge,
  statusDot,
  trailing,
  dimmed,
  expandable,
  expanded,
  onToggleExpand,
  onClick,
}: RowProps) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={cn(
        'group flex w-full items-center gap-3 border-l-2 py-2.5 pr-4 text-left transition-colors',
        expandable === undefined ? 'pl-4' : 'pl-1',
        active ? 'border-coral bg-selected/50' : 'border-transparent hover:bg-selected/40',
      )}
    >
      {expandable === true ? (
        // A span, not a button: nesting one interactive element inside another
        // is invalid, and the row itself already expands on click. This is the
        // precision target for collapsing without changing the selection.
        <span
          aria-hidden="true"
          onClick={(e) => {
            e.stopPropagation()
            onToggleExpand?.()
          }}
          className="flex h-5 w-5 shrink-0 items-center justify-center rounded text-faint hover:bg-muted hover:text-muted-foreground"
        >
          <ChevronRight className={cn('h-3.5 w-3.5 transition-transform', expanded && 'rotate-90')} />
        </span>
      ) : expandable === false ? (
        <span className="h-5 w-5 shrink-0" />
      ) : null}
      {leading}
      {Icon && (
        <span
          className={cn(
            'flex h-8 w-8 shrink-0 items-center justify-center rounded-lg',
            iconTint ?? 'bg-muted text-muted-foreground',
          )}
        >
          <Icon className="h-[15px] w-[15px]" />
        </span>
      )}
      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="flex min-w-0 items-center gap-1.5">
          <span
            className={cn(
              'truncate text-[13.5px] font-semibold',
              titleMono && 'font-mono text-[12.5px]',
              dimmed ? 'text-muted-foreground' : 'text-foreground',
            )}
          >
            {title}
          </span>
          {badge}
        </span>
        {subtitle && (
          <span className="flex items-center gap-1.5 truncate text-[11.5px] text-muted-foreground">
            {statusDot && (
              <span
                className={cn(
                  'h-1.5 w-1.5 shrink-0 rounded-full',
                  statusDot === 'ready' && 'bg-emerald-500',
                  statusDot === 'failed' && 'bg-amber-500',
                  statusDot === 'idle' && 'bg-muted-foreground/40',
                )}
              />
            )}
            <span className="truncate">{subtitle}</span>
          </span>
        )}
        {meta && <span className="truncate font-mono text-[10.5px] text-faint">{meta}</span>}
      </span>
      {trailing && <span className="flex shrink-0 items-center">{trailing}</span>}
    </button>
  )
}

function GroupHeader({ label, count }: { label: string; count: number }) {
  return (
    <div className="flex items-center gap-1.5 px-4 pb-1 pt-3 first:pt-2">
      <span className="text-[10.5px] font-semibold uppercase tracking-[0.8px] text-faint">{label}</span>
      <span className="font-mono text-[10.5px] text-faint">· {count}</span>
    </div>
  )
}

type SkillRow = {
  id: string
  kind: TeamSkillKind
  title: string
  meta?: string
  badge?: React.ReactNode
  dimmed?: boolean
  trailing?: React.ReactNode
  /**
   * Absolute path of the package directory, when there is one on disk. A team
   * skill nobody installed has no files here to show — the registry row stands
   * for something that only exists in the cloud until it is installed.
   */
  packDir?: string
}

export function TeamShareListColumn({ section }: { section: TeamShareSection }) {
  const { t } = useTranslation()
  const categoryLabel = useTeamSkillCategoryLabel()
  const { state: sidebarState } = useSidebar()
  const sidebarCollapsed = sidebarState === 'collapsed'
  const meta = SECTION_META[section]

  const detailTarget = useTeamShareBrowserStore((s) => s.detailTarget)
  const selected = detailSelectionForSection(detailTarget, section)
  const activeSkillFile = detailTarget?.kind === 'skill-file' ? detailTarget : null

  const select = useTeamShareBrowserStore((s) => s.select)
  const selectSkillFile = useTeamShareBrowserStore((s) => s.selectSkillFile)
  const closeSkillFiles = useTeamShareBrowserStore((s) => s.closeSkillFiles)
  const reconcileSkills = useTeamShareBrowserStore((s) => s.reconcileSkills)
  const loadSection = useTeamShareBrowserStore((s) => s.loadSection)
  const setCreating = useTeamShareBrowserStore((s) => s.setCreating)
  const openDetail = useTeamShareBrowserStore((s) => s.openDetail)
  const currentTeamId = useCurrentTeamStore((s) => s.team?.id ?? null)

  // Which skill packages are showing their files, and which one is being added
  // to. View state, not persisted: it says nothing about the skill itself.
  const [expandedSkills, setExpandedSkills] = React.useState<Set<string>>(new Set())
  const [rootCreate, setRootCreate] = React.useState<{
    rowId: string
    kind: 'file' | 'folder'
  } | null>(null)
  const [treeRefreshKey, setTreeRefreshKey] = React.useState(0)

  const toggleSkillExpanded = React.useCallback((id: string) => {
    setExpandedSkills((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }, [])

  const skills = useTeamShareBrowserStore((s) => s.skills)
  const subjectActorId = useTeamShareBrowserStore((s) => s.subjectActorId)
  const setSubjectActor = useTeamShareBrowserStore((s) => s.setSubjectActor)
  const presenceByActor = useActorPresenceStore((s) => s.byActorId)
  const [manageableAgents, setManageableAgents] = React.useState<ConnectedAgentRow[]>([])
  const localState = useTeamShareBrowserStore((s) => s.skillLocalState)
  const mcp = useTeamShareBrowserStore((s) => s.mcp)
  const packs = useTeamShareBrowserStore((s) => s.packs)
  const { canManageTeam } = useTeamPermissions()
  const knowledge = useTeamShareBrowserStore((s) => s.knowledge)
  const teamSecrets = useEnvVarsStore((s) => s.teamSecrets)
  const syncRoot = useTeamShareBrowserStore((s) => s.syncRoot)
  const personalEnv = useEnvVarsStore((s) => s.envVars)

  // Inline "name this thing" row at the top of the knowledge tree.
  const [rootCreating, setRootCreating] = React.useState<'file' | 'folder' | null>(null)
  // Each click of 资料库's Upload file opens the tree's add dialog. The count
  // is what the tree watches, so a remount does not reopen a dialog the user
  // already dismissed.
  const [documentsAddRequest, setDocumentsAddRequest] = React.useState(0)
  const [recycleBinOpen, setRecycleBinOpen] = React.useState(false)
  const openExternalRoot = useWorkspaceStore((s) => s.openExternalRoot)
  const selectFile = useWorkspaceStore((s) => s.selectFile)
  const workspacePath = useWorkspaceStore((s) => s.workspacePath)

  const [query, setQuery] = React.useState('')
  // Skills show one trust boundary at a time — team or personal — as tabs atop
  // the list, the way apps and contacts do, rather than two stacked groups.
  const [skillTab, setSkillTab] = React.useState<'team' | 'personal'>('team')
  // 文档 shows one of its three team-asset views: 资料库 (documents),
  // 知识库 (the wiki), and 记忆 (Team Memory #2801).
  const [knowledgeTab, setKnowledgeTab] = React.useState<'knowledge' | 'documents' | 'memory'>('documents')
  const activeTeamId = useCurrentTeamStore((s) => s.team?.id ?? null)
  const knowledgeTabRoot =
    syncRoot && knowledgeTab !== 'memory' ? joinPathLike(syncRoot, knowledgeTab) : null
  const [installingSkill, setInstallingSkill] = React.useState<string | null>(null)
  const installSkill = useTeamShareBrowserStore((s) => s.installSkill)
  const subjectAgentOffline =
    !!subjectActorId &&
    presenceByActor[subjectActorId]?.online !== true &&
    resolveAgentDevicePresenceSync(subjectActorId) === 'offline'
  /** Install a team skill on the selected Agent straight from its row. */
  const installFromRow = React.useCallback(
    async (slug: string) => {
      if (installingSkill) return
      setInstallingSkill(slug)
      try {
        await installSkill(slug)
      } catch (e) {
        toast.error(e instanceof Error ? e.message : String(e))
      } finally {
        setInstallingSkill(null)
      }
    },
    [installSkill, installingSkill],
  )
  const [searchOpen, setSearchOpen] = React.useState(false)
  const [wikiPublished, setWikiPublished] = React.useState<boolean | undefined>(undefined)

  React.useEffect(() => {
    setQuery('')
    setSearchOpen(false)
    setExpandedSkills(new Set())
    setRootCreate(null)
    // Joins the nav row's load when this mount came from clicking it.
    void loadSection(section, { force: true, withTools: section === 'mcp', coalesce: true })
  }, [section, loadSection])

  // `knowledge.items` is a new array after every reload, including the ones a
  // file write or a finished sync triggers — which is when a Wiki can appear.
  React.useEffect(() => {
    if (section !== 'knowledge' || !syncRoot) {
      setWikiPublished(undefined)
      return
    }
    let cancelled = false
    isWikiPublished(syncRoot)
      .then((published) => {
        if (!cancelled) setWikiPublished(published)
      })
      .catch(() => {
        if (!cancelled) setWikiPublished(undefined)
      })
    return () => {
      cancelled = true
    }
  }, [section, syncRoot, treeRefreshKey, knowledge.items])

  // `subjectActorId` is read, not depended on: this effect WRITES it, so
  // listing it here made every auto-select re-run the effect and refetch
  // listConnectedAgents — and, through setSubjectActor, mint two more grants
  // and do two more MQTT round trips — for nothing, on every mount, team
  // switch, and skills/mcp toggle.
  //
  // The local daemon id arrives after mount. Re-running for that one change
  // fills an empty selection; it does not override a pick made on this visit.
  const [localActorEpoch, setLocalActorEpoch] = React.useState(0)
  React.useEffect(() => subscribeLocalDaemonActorId(() => setLocalActorEpoch((n) => n + 1)), [])
  // Previous section, written after a Skills or capability-pack entry has
  // applied. Leaving either clears it immediately so the next visit prefers
  // its own agent again: the conversation's agent for Skills, this machine's
  // daemon for a pack (install refuses any other agent).
  const agentEntrySectionRef = React.useRef<TeamShareSection | null>(null)

  React.useEffect(() => {
    const managesAgents = section === 'skills' || section === 'mcp' || section === 'packs'
    const enteredSkills = section === 'skills' && agentEntrySectionRef.current !== 'skills'
    const enteredPacks = section === 'packs' && agentEntrySectionRef.current !== 'packs'
    if (section !== 'skills' && section !== 'packs') agentEntrySectionRef.current = section
    if (!managesAgents || !currentTeamId) return
    const selectedAtStart = useTeamShareBrowserStore.getState().subjectActorId
    let cancelled = false
    ;(async () => {
      try {
        const rows = (await getBackend().actors.listConnectedAgents(currentTeamId)).filter(
          (row) =>
            (row.is_owner === true || row.permission_level === 'admin') &&
            row.agent_status !== 'archived',
        )
        if (cancelled) return
        setManageableAgents(rows)
        const selectedNow = useTeamShareBrowserStore.getState().subjectActorId
        const userPickedWhileLoading =
          selectedNow !== selectedAtStart && rows.some((row) => row.id === selectedNow)
        const preferredIds = readPreferredSkillsAgentIds()
        const next = pickDefaultSubjectActor({
          agents: rows,
          selectedId: selectedNow,
          preferredIds:
            section === 'packs' ? [getKnownLocalDaemonActorId(), ...preferredIds] : preferredIds,
          preferCurrent: (enteredSkills || enteredPacks) && !userPickedWhileLoading,
        })
        if (next !== selectedNow) await setSubjectActor(next)
        if (cancelled) return
        agentEntrySectionRef.current = section
        const detail = useTeamShareBrowserStore.getState().detailTarget
        if (section === 'skills') {
          // Selecting an agent used to blank the main column. The store icon is
          // the way back to the catalog; show it when nothing else is open.
          if (!skillsDetailOccupiesPane(detail)) {
            useTeamShareBrowserStore.getState().openDetail({ kind: 'marketplace' })
          }
          return
        }
        if (section === 'packs' && !packsDetailOccupiesPane(detail)) {
          useTeamShareBrowserStore.getState().openDetail({ kind: 'pack-catalog' })
        }
      } catch {
        if (!cancelled) setManageableAgents([])
      }
    })()
    return () => { cancelled = true }
  }, [section, currentTeamId, setSubjectActor, localActorEpoch])

  const { available: syncAvailable, syncing, syncNow } = useTeamCloudSync()
  const loadConflicts = useTeamConflictsStore((s) => s.load)
  const loadLocalChanges = useTeamSyncStatusStore((s) => s.loadLocal)
  const refreshSyncStatus = useTeamSyncStatusStore((s) => s.refresh)
  const clearRemotePending = useTeamSyncStatusStore((s) => s.clearRemote)

  // One button, two phases: re-read the local catalog first for instant
  // feedback, then run the cloud sync (when team share is enabled). The
  // TEAM_SYNCED_EVENT listener below reloads the section again afterwards.
  const [refreshing, setRefreshing] = React.useState(false)
  const handleRefresh = React.useCallback(async () => {
    setRefreshing(true)
    try {
      await loadSection(section, { force: true, withTools: section === 'mcp' })
      if (section === 'knowledge') {
        await Promise.all([loadConflicts(), refreshSyncStatus({ force: true })])
      }
      setTreeRefreshKey((k) => k + 1)
    } finally {
      setRefreshing(false)
    }
    if (syncAvailable) await syncNow()
  }, [section, loadSection, loadConflicts, refreshSyncStatus, syncAvailable, syncNow])

  // Knowledge only: the bottom bar already runs the sync and reports its state,
  // so this slot carries the other thing a person wants from a folder of notes.
  // Obsidian gets the knowledge directory, never the tree root: a vault
  // spanning both roots would pull permission-restricted documents into the
  // notes app, and documents are deliberately not what every member sees.
  const knowledgeVaultPath = syncRoot ? `${syncRoot}/knowledge` : null
  const obsidian = useObsidianStatus(section === 'knowledge' ? knowledgeVaultPath : null)
  const handleOpenInObsidian = React.useCallback(async () => {
    if (!knowledgeVaultPath) return
    try {
      // The backend registers the directory as a vault on first use, so there
      // is nothing for the user to set up — except in the one case it cannot
      // work around: Obsidian reads its vault registry at startup only.
      const outcome = await openVaultInObsidian(knowledgeVaultPath)
      if (outcome === 'registeredNeedsRestart') {
        toast.info(
          t(
            'teamShare.obsidianNeedsRestart',
            'Added to Obsidian as a vault. Restart Obsidian once to open it — after that this button goes straight there.',
          ),
          { duration: 8000 },
        )
      }
    } catch (err) {
      toast.error(
        t('teamShare.obsidianOpenFailed', 'Could not open Obsidian: {{msg}}', {
          msg: err instanceof Error ? err.message : String(err),
        }),
      )
    }
  }, [knowledgeVaultPath, t])

  // Opening the column is the other moment the list has to be current: a
  // conflict may have been created by the daemon's own timer while this session
  // was looking at something else.
  React.useEffect(() => {
    if (section !== 'knowledge') return
    void loadConflicts()
    // Throttled inside the store: becoming visible twice in a minute is one
    // round-trip, not two.
    void refreshSyncStatus()
  }, [section, loadConflicts, refreshSyncStatus])

  // A write inside the knowledge dir — a teammate's note arriving over sync, an
  // agent editing a document — also changes the count in this header and in the
  // nav rail. The tree refreshes itself (FileBrowser watches the same root);
  // this is the other half.
  useFileChangeListener(
    () => {
      void loadSection('knowledge', { force: true })
      // Sidecars appear and disappear with the same writes, and they are what
      // decides whether a row is red. Reading them here is a local directory
      // scan through the daemon — no network, so it can follow every write.
      void loadConflicts()
      // Same for "what have I got that the cloud hasn't": a disk scan. The
      // cloud side is NOT re-probed here — a keystroke must not cost a request.
      void loadLocalChanges()
    },
    500,
    section === 'knowledge' && !!syncRoot,
    // The watcher reports what Rust walked, which on Windows is spelled with
    // backslashes while `syncRoot` was built with `/`. A literal prefix test
    // there matches nothing, and a teammate's arriving note never refreshes
    // this column.
    (event) => !!syncRoot && isPathUnder(event.payload.path, syncRoot),
  )

  // Reload after any successful cloud sync, ours or another surface's.
  React.useEffect(() => {
    const onSynced = () => {
      void loadSection(section, { force: true, withTools: section === 'mcp' })
      // A sync is exactly when a conflict is created, so this is the moment the
      // badge has to appear rather than at the next fs event.
      void loadConflicts()
      // The sync just applied everything the cloud was holding, so the pending
      // list is empty by construction — cheaper and more accurate than asking.
      clearRemotePending()
      void loadLocalChanges()
      // A sync can replace files inside an open package, so the trees have to
      // re-read rather than keep showing what was there before it ran.
      setTreeRefreshKey((k) => k + 1)
    }
    window.addEventListener(TEAM_SYNCED_EVENT, onSynced)
    return () => window.removeEventListener(TEAM_SYNCED_EVENT, onSynced)
  }, [section, loadSection, loadConflicts, clearRemotePending, loadLocalChanges])

  const loading =
    section === 'skills'
      ? skills.loading
      : section === 'mcp'
        ? mcp.loading
        : section === 'packs'
          ? packs.loading
          : section === 'knowledge'
            ? knowledge.loading
            : false

  // The list is the team catalog. Official packs that have not been added
  // stay in the admin catalog pane, so members never see them.
  const visiblePacks = React.useMemo(
    () =>
      packs.loaded && !packs.loading
        ? capabilityPacksVisibleToMembers(packs.items)
        : packs.items,
    [packs.items, packs.loaded, packs.loading],
  )

  const count =
    section === 'skills'
      ? skills.items.length
      : section === 'mcp'
        ? mcp.items.length
        : section === 'packs'
          ? visiblePacks.length
          : section === 'knowledge'
            ? knowledge.items.length
            : teamSecrets.length + personalEnv.length

  const q = query.trim().toLowerCase()

  const packRows = React.useMemo(
    () =>
      section === 'packs'
        ? visiblePacks.filter((pack) => capabilityPackMatchesQuery(pack, query))
        : [],
    [section, visiblePacks, query],
  )
  const openPackAuth = useCapabilityPackAuthStore((s) => s.open)
  const notePackProbes = useCapabilityPackAuthStore((s) => s.noteProbes)
  const packProbes = useCapabilityPackAuthStore((s) => s.probesByPack)
  const installedPackKey =
    section === 'packs'
      ? packs.items
          .filter((pack) => pack.installed)
          .map((pack) => `${pack.slug}:${pack.connectors.map((connector) => connector.key).join(',')}`)
          .join('|')
      : ''
  const packItemsRef = React.useRef(packs.items)
  packItemsRef.current = packs.items

  React.useEffect(() => {
    if (section !== 'packs' || !installedPackKey) return
    let cancelled = false
    const targets = packItemsRef.current.filter(
      (pack) => pack.installed && pack.connectors.some((connector) => connector.loginMode !== 'none'),
    )
    void (async () => {
      await Promise.all(
        targets.map(async (pack) => {
          const next: Record<string, ConnectorProbe> = {}
          await Promise.all(
            pack.connectors
              .filter((connector) => connector.loginMode !== 'none')
              .map(async (connector) => {
                try {
                  next[connector.key] = await probeManagedConnector(connector)
                } catch (err) {
                  next[connector.key] = {
                    status: 'not_installed',
                    installedVersion: null,
                    updateAvailable: false,
                    detail: err instanceof Error ? err.message : String(err),
                  }
                }
              }),
          )
          if (!cancelled) notePackProbes(pack.slug, next)
        }),
      )
    })()
    return () => {
      cancelled = true
    }
  }, [section, installedPackKey, notePackProbes])

  const skillRows = React.useMemo((): SkillRow[] => {
    if (section !== 'skills') return []
    return skills.items
      .filter(
        (s) =>
          !q ||
          s.name.toLowerCase().includes(q) ||
          s.slug.toLowerCase().includes(q) ||
          (s.summary?.toLowerCase().includes(q) ?? false),
      )
      .map((s) => {
        const metaParts: string[] = []
        if (s.kind === 'personal') {
          if (s.personalSourceLabel) metaParts.push(s.personalSourceLabel)
          if (s.category) metaParts.push(categoryLabel(s.category))
        } else {
          if (s.category) metaParts.push(categoryLabel(s.category))
          if (s.hasUpdate && s.installedVersion != null && s.latestVersion != null) {
            metaParts.push(`v${s.installedVersion} → v${s.latestVersion}`)
          } else if (s.latestVersion) metaParts.push(`v${s.latestVersion}`)
        }
        return {
          id: s.id,
          kind: s.kind,
          // The loader stores the parent directory in `dirPath` and the folder
          // name in `filename`; together they are the package root.
          packDir:
            s.kind !== 'team-available' && s.dirPath && s.filename
              ? `${s.dirPath}/${s.filename}`
              : undefined,
          title: s.name,
          // No icon and no summary line. Every row in this list is a skill, so
          // the icon repeated the group header without distinguishing anything,
          // and a truncated one-line summary is not enough to judge a skill by
          // — that is the detail pane's job. What is left is the name plus the
          // one line that differs per row.
          meta: metaParts.filter(Boolean).join(' · ') || undefined,
          badge: (
            <span className="flex shrink-0 items-center gap-1">
              {s.status === 'deprecated' ? (
                <span className="rounded bg-muted px-1.5 py-0.5 text-[9.5px] font-semibold uppercase tracking-wide text-muted-foreground">
                  {t('teamShare.skillDeprecated', 'Deprecated')}
                </span>
              ) : null}
            </span>
          ),
          // Not installed reads like an app not downloaded: dimmed, not hidden.
          dimmed: s.status === 'deprecated' || s.kind === 'team-available',
          // Three states, and only one of them is asking for anything.
          //
          // Behind on version is a transitional state that resolves itself
          // within a reconcile tick, so it stays as quiet as "installed" —
          // rendering it as an alert would train people to ignore alerts. A
          // local edit is different: auto-follow has stopped and will not
          // restart until a human decides, so it gets full ink in a column
          // where everything else is muted. That contrast is the emphasis;
          // coral is the brand accent, not a warning colour (AGENTS.md).
          trailing:
            s.kind === 'team-available' ? (
              // A span, not a button: the row is itself a button.
              <span
                role="button"
                tabIndex={0}
                data-testid={`skill-install-${s.slug}`}
                aria-disabled={subjectAgentOffline || installingSkill !== null}
                title={
                  subjectAgentOffline
                    ? t('common.offline', '离线')
                    : t('teamShare.skillInstallHint', '这个团队技能还没装到当前智能体，点击安装')
                }
                onClick={(e) => {
                  e.stopPropagation()
                  if (subjectAgentOffline) return
                  void installFromRow(s.slug)
                }}
                onKeyDown={(e) => {
                  if (e.key !== 'Enter' && e.key !== ' ') return
                  e.preventDefault()
                  e.stopPropagation()
                  if (!subjectAgentOffline) void installFromRow(s.slug)
                }}
                className={cn(
                  'flex h-6 shrink-0 items-center gap-1 rounded-[6px] px-1.5 text-[11.5px] text-muted-foreground transition-colors hover:bg-selected hover:text-foreground',
                  subjectAgentOffline && 'cursor-not-allowed opacity-50',
                )}
              >
                {installingSkill === s.slug ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <Download className="h-3.5 w-3.5" />
                )}
                {t('teamShare.skillInstall', '安装')}
              </span>
            ) : s.kind === 'team-installed' ? (
              localState[s.slug]?.state === 'foreign' ? (
                <AlertTriangle
                  className="h-[15px] w-[15px] text-foreground"
                  aria-label={t(
                    'teamShare.skillForeign',
                    'A skill from another source already owns this name',
                  )}
                />
              ) : localState[s.slug]?.state === 'dirty' || localState[s.slug]?.state === 'stale_dirty' ? (
                <AlertTriangle
                  className="h-[15px] w-[15px] text-foreground"
                  aria-label={t('teamShare.skillConflict', 'Local changes — update paused')}
                />
              ) : s.hasUpdate ? (
                <ArrowUpCircle
                  className="h-[15px] w-[15px] text-muted-foreground"
                  aria-label={t('teamShare.skillUpdating', 'Updating…')}
                />
              ) : (
                <Check
                  className="h-[15px] w-[15px] text-muted-foreground"
                  aria-label={t('teamShare.skillInstalled', 'Installed')}
                />
              )
            ) : undefined,
        }
      })
  }, [section, q, skills.items, localState, t, categoryLabel, installingSkill, installFromRow, subjectAgentOffline])

  /** Team and personal are different trust boundaries, so they get their own tabs. */
  const skillGroups = React.useMemo(() => {
    // Installed first, then the rest of the team's catalog — each by name.
    const team = [
      ...skillRows.filter((r) => r.kind === 'team-installed'),
      ...skillRows.filter((r) => r.kind === 'team-available'),
    ]
    const personal = skillRows.filter((r) => r.kind === 'personal')
    return [
      { key: 'team' as const, label: t('teamShare.scope.team', '团队'), rows: team },
      { key: 'personal' as const, label: t('teamShare.scope.personal', '个人'), rows: personal },
    ]
  }, [skillRows, t])

  const otherRows = React.useMemo(() => {
    if (section === 'mcp') {
      // Where a server comes from is the thing worth seeing at a glance: a team
      // server is someone else's decision arriving on your machine, a personal
      // or built-in one is yours. Coral is what team-owned content already uses
      // in this column (knowledge), so provenance reads the same way twice.
      const tintFor = (kind: TeamMcpKind): string =>
        kind === 'team-installed' || kind === 'team-available'
          ? 'bg-coral/10 text-coral'
          : 'bg-muted text-muted-foreground'
      return mcp.items
        .filter((m) => !q || m.name.toLowerCase().includes(q))
        .map((m) => {
          // An uninstalled server isn't wired up, so probe state is meaningless
          // for it — show what it is instead of a misleading "Idle".
          if (!m.installed) {
            return {
              id: m.id,
              kind: m.kind,
              icon: Plug,
              iconTint: tintFor(m.kind),
              title: m.name,
              subtitle:
                m.catalog?.description ||
                t('teamShare.mcpNotInstalledSubtitle', 'Available — install to run it here'),
              statusDot: 'idle' as const,
              dimmed: true,
            }
          }
          const disabled = m.config.enabled === false
          const statusDot: 'ready' | 'failed' | 'idle' = disabled
            ? 'idle'
            : m.probeStatus === 'ready'
              ? 'ready'
              : m.probeStatus === 'failed'
                ? 'failed'
                : 'idle'
          const statusLabel = disabled
            ? t('teamShare.mcpDetail.disabled', 'Disabled')
            : m.probeStatus === 'ready'
              ? t('teamShare.mcpDetail.connected', 'Connected')
              : m.probeStatus === 'failed'
                ? t('teamShare.mcpDetail.failed', 'Needs attention')
                : t('teamShare.mcpDetail.idle', 'Idle')
          return {
            id: m.id,
            kind: m.kind,
            icon: Plug,
            iconTint: tintFor(m.kind),
            title: m.name,
            subtitle: disabled
              ? statusLabel
              : `${statusLabel} · ${t('teamShare.mcpDetail.toolCount', '{{count}} tools', { count: m.tools.length })}`,
            statusDot,
            trailing: (
              <Check
                className="h-[15px] w-[15px] text-muted-foreground"
                aria-label={t('teamShare.mcpInstalled', 'Installed')}
              />
            ),
          }
        })
    }
    if (section === 'knowledge') {
      return knowledge.items
        .filter((k) => !q || k.name.toLowerCase().includes(q) || k.relPath.toLowerCase().includes(q))
        .map((k) => {
          const dir = k.relPath.includes('/') ? k.relPath.slice(0, k.relPath.lastIndexOf('/')) : ''
          return {
            id: k.path,
            icon: FileText,
            iconTint: 'bg-coral/10 text-coral',
            title: k.name,
            subtitle: dir || t('teamShare.knowledgeRoot', 'Root'),
          }
        })
    }
    if (section === 'env') {
      // Ids carry their scope. A personal key and a team key can share a name,
      // and the detail pane has to know which one it was handed.
      const team = teamSecrets
        .filter((e) => !q || e.keyId.toLowerCase().includes(q))
        .map((e) => {
          // decrypted === false means the value is there but this machine's team
          // key will not open it. Showing it as an ordinary row would be a lie.
          const undecryptable = e.decrypted === false
          return {
            id: `team:${e.keyId}`,
            icon: undecryptable ? AlertTriangle : e.category === 'config' ? Box : Lock,
            iconTint: undecryptable
              ? 'bg-amber-500/10 text-amber-600'
              : 'bg-muted text-muted-foreground',
            title: e.keyId,
            titleMono: true,
            subtitle: undecryptable
              ? e.keyMismatch
                ? t('teamShare.envDetail.keyMismatch', 'Team key does not match — cannot decrypt')
                : t('teamShare.envDetail.noLocalKey', 'No team key on this machine — cannot decrypt')
              : e.description || e.category || t('teamShare.envDetail.secret', 'Secret'),
            badge: undecryptable ? (
              <span className="shrink-0 rounded bg-amber-500/10 px-1.5 py-0.5 text-[9.5px] font-semibold uppercase tracking-wide text-amber-600">
                {t('teamShare.envDetail.locked', 'Locked')}
              </span>
            ) : undefined,
          }
        })
      const personal = personalEnv
        .filter((e) => !q || e.key.toLowerCase().includes(q))
        .map((e) => ({
          id: `personal:${e.key}`,
          icon: Lock,
          iconTint: 'bg-muted text-muted-foreground',
          title: e.key,
          titleMono: true,
          subtitle: e.description || t('teamShare.envDetail.personalHint', 'Stays on this machine'),
        }))
      return [...team, ...personal]
    }
    return []
  }, [section, q, mcp.items, knowledge.items, teamSecrets, personalEnv, t])

  const installedCount = React.useMemo(
    () => skills.items.filter((s) => s.kind === 'team-installed').length,
    [skills.items],
  )
  /** Team and personal are different trust boundaries, so they get their own groups. */
  const envGroups = React.useMemo(() => {
    if (section !== 'env') return null
    const rows = otherRows as Array<{ id: string }>
    const team = rows.filter((r) => r.id.startsWith('team:'))
    const personal = rows.filter((r) => r.id.startsWith('personal:'))
    return [
      { key: 'team' as const, label: t('teamShare.scope.team', 'Team'), rows: team },
      { key: 'personal' as const, label: t('teamShare.scope.personal', 'Personal'), rows: personal },
    ].filter((g) => g.rows.length > 0 || !q)
  }, [section, otherRows, t, q])

  const mcpInstalledCount = React.useMemo(
    () => mcp.items.filter((m) => m.kind === 'team-installed').length,
    [mcp.items],
  )
  // The header reads "<installed>/<team catalog>". Built-ins are this machine's,
  // not the team's — counting them here would inflate the catalog with servers
  // the team never published.
  const mcpRegistryCount = React.useMemo(
    () => mcp.items.filter((m) => m.kind !== 'personal' && m.kind !== 'builtin').length,
    [mcp.items],
  )

  const mcpGroups = React.useMemo(() => {
    if (section !== 'mcp') return null
    const rows = otherRows as Array<{ id: string; kind?: string }>
    const available = rows.filter((r) => r.kind === 'team-available')
    const installed = rows.filter((r) => r.kind === 'team-installed')
    const personal = rows.filter((r) => r.kind === 'personal')
    const builtin = rows.filter((r) => r.kind === 'builtin')
    return [
      {
        key: 'available' as const,
        label: t('teamShare.mcpGroupAvailable', 'Team · Available'),
        rows: available,
      },
      {
        key: 'installed' as const,
        label: t('teamShare.mcpGroupInstalled', 'Team · Installed'),
        rows: installed,
      },
      {
        key: 'personal' as const,
        label: t('teamShare.mcpGroupPersonal', 'Personal'),
        rows: personal,
      },
      {
        key: 'builtin' as const,
        label: t('teamShare.mcpGroupBuiltin', 'Built-in'),
        rows: builtin,
      },
    ].filter((g) => g.rows.length > 0 || !q)
  }, [section, otherRows, t, q])
  const registryCount = React.useMemo(
    () => skills.items.filter((s) => s.kind !== 'personal').length,
    [skills.items],
  )

  // Naming a new note or folder at the root of the tree. The empty pane's
  // right-click dialog is what starts this; a populated tree uses the row menu.
  async function handleRootCreate(name: string) {
    // A document with no extension is not a note to Obsidian — it cannot open
    // it, and hides it by default. Folders are named exactly as typed.
    const trimmed =
      rootCreating === 'folder'
        ? name.trim()
        : withDefaultExtension(name, KNOWLEDGE_DEFAULT_EXTENSION)
    setRootCreating(null)
    if (!trimmed || !knowledgeTabRoot) return
    const nameError = fileNameError(t, trimmed)
    if (nameError) {
      toast.error(nameError)
      return
    }
    const ok =
      rootCreating === 'folder'
        ? await createNewFolder(knowledgeTabRoot, trimmed)
        : await createNewFile(knowledgeTabRoot, trimmed)
    if (!ok) {
      toast.error(
        (await pathExists(joinPathLike(knowledgeTabRoot, trimmed)))
          ? t('fileExplorer.nameTaken', { name: trimmed, defaultValue: '"{{name}}" already exists in this folder' })
          : t('fileExplorer.createFailed', { name: trimmed, defaultValue: 'Could not create "{{name}}"' }),
      )
      return
    }
    // The knowledge tree is its own root in the store — re-list THAT. The
    // workspace tree has nothing to do with this column any more.
    await openExternalRoot(knowledgeTabRoot)
    void loadSection('knowledge', { force: true })
    if (rootCreating !== 'folder') selectFile(joinPathLike(knowledgeTabRoot, trimmed))
  }

  return (
    <div className="flex h-full min-w-0 flex-col border-r border-border bg-background">
      <div className="flex items-center justify-between gap-2 border-b border-border px-4 py-3" data-tauri-drag-region="deep">
        {sidebarCollapsed && (
          <div className="flex shrink-0 items-center gap-1">
            <TrafficLights />
            <SidebarCollapseToggle />
          </div>
        )}
        <div className="flex min-w-0 flex-1 items-center gap-1.5">
          <meta.icon className="h-4 w-4 shrink-0 text-muted-foreground" />
          <div className="truncate text-[15px] font-bold tracking-tight text-foreground">
            {t(meta.titleKey, meta.titleFallback)}
            <span className="font-mono text-[11px] font-normal text-faint">
              {' '}
              ·{' '}
              {section === 'skills'
              ? `${installedCount}/${registryCount}`
              : section === 'mcp'
                ? `${mcpInstalledCount}/${mcpRegistryCount}`
                : count}
            </span>
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-0.5">
          {section === 'skills' ? (
            <Button
              type="button"
              variant="ghost"
              size="icon"
              className={cn(
                'h-7 w-7 text-muted-foreground hover:text-foreground',
                (detailTarget?.kind === 'marketplace' ||
                  detailTarget?.kind === 'marketplace-item') &&
                  'bg-selected text-foreground',
              )}
              onClick={() => openDetail({ kind: 'marketplace' })}
              title={t('teamShare.browseMarketplace', '浏览市场')}
              data-testid="teamshare-marketplace"
            >
              <Store className="h-4 w-4" />
            </Button>
          ) : null}
          {section === 'packs' ? (
            <Button
              type="button"
              variant="ghost"
              size="icon"
              className={cn(
                'h-7 w-7 text-muted-foreground hover:text-foreground',
                detailTarget?.kind === 'pack-catalog' && 'bg-selected text-foreground',
              )}
              onClick={() => openDetail({ kind: 'pack-catalog' })}
              title={t('teamShare.packsBrowseCatalog', '浏览能力包目录')}
              data-testid="teamshare-pack-catalog"
            >
              <Package className="h-4 w-4" />
            </Button>
          ) : null}
          {/*
            资料库's upload and new-folder sit on this strip as icons, and
            only while that tab is showing. They act on the documents root.
            知识库 still creates from a folder menu or the empty pane.
          */}
          {section === 'knowledge' && syncRoot && knowledgeTab === 'documents' && (
            <DocumentsLibraryToolbar
              onUpload={() => setDocumentsAddRequest((n) => n + 1)}
              onNewFolder={() => setRootCreating('folder')}
              onOpenRecycleBin={() => setRecycleBinOpen(true)}
            />
          )}
          {section === 'knowledge' && knowledgeTab !== 'memory' ? (
            <KnowledgeOpenButton
              tab={knowledgeTab}
              documentsRoot={knowledgeTabRoot}
              obsidianInstalled={obsidian.installed}
              canOpenObsidian={!!syncRoot}
              onOpenObsidian={() => void handleOpenInObsidian()}
            />
          ) : section === 'knowledge' ? null : (
            <Button
              type="button"
              variant="ghost"
              size="icon"
              className="h-7 w-7 text-muted-foreground hover:text-foreground"
              disabled={refreshing || syncing}
              onClick={() => void handleRefresh()}
              title={
                syncAvailable
                  ? t('teamShare.refreshAndSync', 'Refresh and sync with cloud')
                  : t('common.refresh', 'Refresh')
              }
              data-testid="teamshare-refresh"
            >
              <RefreshCw
                className={cn('h-4 w-4', (refreshing || syncing || loading) && 'animate-spin')}
              />
            </Button>
          )}
          {(section === 'mcp' || section === 'env' || (section === 'packs' && canManageTeam)) && (
            <Button
              type="button"
              variant="ghost"
              size="icon"
              className="h-7 w-7 text-muted-foreground hover:text-foreground"
              onClick={() => setCreating(section)}
              title={
                section === 'mcp'
                  ? t('teamShare.mcpAdd', 'Add MCP server')
                  : section === 'packs'
                    ? t('teamShare.packsAdd', 'Add a capability pack')
                    : t('teamShare.envAdd', 'Add team env key')
              }
            >
              <Plus className="h-4 w-4" />
            </Button>
          )}
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className="h-7 w-7 text-muted-foreground hover:text-foreground"
            onClick={() => setSearchOpen((v) => !v)}
            title={t('common.search', 'Search')}
          >
            <Search className="h-4 w-4" />
          </Button>
        </div>
      </div>

      {(section === 'skills' || section === 'mcp' || section === 'packs') && (
        <div className="border-b border-border px-3 py-2">
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button
                type="button"
                variant="ghost"
                className="h-9 w-full justify-between bg-panel px-2.5 text-[12.5px] font-medium"
              >
                <span className="flex min-w-0 items-center gap-2">
                  <Bot className="h-4 w-4 shrink-0 text-muted-foreground" />
                  <span className="truncate">
                    {manageableAgents.find((agent) => agent.id === subjectActorId)?.display_name ||
                      t('teamShare.selectAgent', '选择智能体')}
                  </span>
                  {section === 'packs' &&
                    subjectActorId &&
                    subjectActorId === getKnownLocalDaemonActorId() && (
                      <span className="shrink-0 font-mono text-[10.5px] text-faint">
                        {t('chat.newSessionDialog.localAgentBadge', '本机')}
                      </span>
                    )}
                  {subjectActorId && (
                    <span
                      className={cn(
                        'h-1.5 w-1.5 shrink-0 rounded-full',
                        presenceByActor[subjectActorId]?.online ? 'bg-emerald-500' : 'bg-faint',
                      )}
                    />
                  )}
                </span>
                <ChevronDown className="h-3.5 w-3.5 text-faint" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="start" className="w-[240px]">
              {manageableAgents.length === 0 ? (
                <DropdownMenuItem disabled>
                  {t('teamShare.noManageableAgents', '没有可管理的智能体')}
                </DropdownMenuItem>
              ) : (
                manageableAgents.map((agent) => (
                  <DropdownMenuItem
                    key={agent.id}
                    onSelect={() => void setSubjectActor(agent.id)}
                    className="flex items-center gap-2"
                  >
                    <span
                      className={cn(
                        'h-1.5 w-1.5 rounded-full',
                        presenceByActor[agent.id]?.online ? 'bg-emerald-500' : 'bg-faint',
                      )}
                    />
                    <span className="min-w-0 flex-1 truncate">{agent.display_name || agent.id}</span>
                    {section === 'packs' && agent.id === getKnownLocalDaemonActorId() ? (
                      <span className="font-mono text-[10.5px] text-faint">
                        {t('chat.newSessionDialog.localAgentBadge', '本机')}
                      </span>
                    ) : null}
                    {presenceByActor[agent.id]?.online === false ? (
                      <span className="font-mono text-[10.5px] text-faint">
                        {t('common.offline', '离线')}
                      </span>
                    ) : null}
                    {agent.id === subjectActorId && <Check className="h-3.5 w-3.5" />}
                  </DropdownMenuItem>
                ))
              )}
            </DropdownMenuContent>
          </DropdownMenu>
          {section === 'skills' && subjectActorId && (
            <QuickFilterChips
              value={skillTab}
              onChange={setSkillTab}
              ariaLabel={t('teamShare.skillScopeFilter', '按来源筛选')}
              testIdPrefix="skill-tab"
              className="mt-2"
              chips={skillGroups.map((group) => ({
                value: group.key,
                label: group.label,
                count: group.rows.length,
              }))}
            />
          )}
        </div>
      )}

      {section === 'knowledge' && (syncRoot || activeTeamId) && (
        <KnowledgeLibraryTabBar
          tab={knowledgeTab}
          onTabChange={(tab) => {
            setKnowledgeTab(tab)
            // A name row started on one tab must not appear on the other.
            setRootCreating(null)
          }}
        />
      )}

      {searchOpen && (
        <div className="border-b border-border px-3 py-2">
          <input
            autoFocus
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={
              section === 'knowledge' && knowledgeTab === 'documents'
                ? t('documentsSearch.placeholder', '搜索资料库文件名和正文...')
                : t('common.search', 'Search')
            }
            className="w-full rounded-md border border-border bg-background px-2.5 py-1.5 text-[13px] outline-none focus:border-coral/60"
          />
        </div>
      )}

      <div className={cn('min-h-0 flex-1 overflow-y-auto overflow-x-hidden', NATIVE_SCROLLBAR_CLASS)}>
        {loading && count === 0 ? (
          <div className="flex items-center justify-center gap-2 py-10 text-[13px] text-muted-foreground">
            <Loader2 className="h-4 w-4 animate-spin" />
            {t('common.loading', 'Loading…')}
          </div>
        ) : (section === 'skills' ? skills.error : section === 'mcp' ? mcp.error : section === 'packs' ? packs.error : null) ? (
          <div className="px-6 py-10 text-center text-[13px] text-muted-foreground">
            {section === 'skills' ? skills.error : section === 'mcp' ? mcp.error : packs.error}
          </div>
        ) : section === 'packs' ? (
          packRows.length === 0 ? (
            <div className="flex flex-col items-center gap-2 px-6 py-10 text-center">
              <Package className="h-5 w-5 text-faint" />
              <p className="text-[13px] text-muted-foreground">
                {q
                  ? t('teamShare.packsNoMatch', 'No matching capability packs')
                  : t('teamShare.packsEmpty', 'No capability packs in this team yet.')}
              </p>
              {!q && canManageTeam ? (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="mt-1 h-7 text-[12px]"
                  onClick={() => openDetail({ kind: 'pack-catalog' })}
                >
                  {t('teamShare.packsBrowseCatalog', '浏览能力包目录')}
                </Button>
              ) : !q ? (
                <p className="text-[12px] text-faint">
                  {t('teamShare.packsEmptyMemberHint', '管理员加入后会出现在这里')}
                </p>
              ) : null}
            </div>
          ) : (
            packRows.map((pack) => (
              <ItemRow
                key={pack.slug}
                active={selected === pack.slug}
                leading={<PackGlyph slug={pack.slug} name={pack.displayName} className="h-8 w-8 rounded-lg text-[13.5px]" />}
                title={pack.displayName}
                subtitle={pack.summary || undefined}
                badge={
                  connectorsNeedingAuth(pack, packProbes[pack.slug] ?? {}).length > 0 ? (
                    <span
                      role="button"
                      tabIndex={0}
                      className="shrink-0 rounded-[4px] border border-border bg-paper px-1.5 py-0.5 text-[11px] font-medium text-ink-2"
                      onClick={(event) => {
                        event.stopPropagation()
                        openPackAuth(pack.slug)
                      }}
                      onKeyDown={(event) => {
                        if (event.key !== 'Enter' && event.key !== ' ') return
                        event.preventDefault()
                        event.stopPropagation()
                        openPackAuth(pack.slug)
                      }}
                    >
                      {t('teamShare.packsAuthorize', 'Authorize')}
                    </span>
                  ) : pack.installed ? (
                    <span className="flex shrink-0 items-center gap-1 text-[11px] text-muted-foreground">
                      <span className="h-1.5 w-1.5 rounded-full bg-emerald-500" />
                      {t('teamShare.packsInstalledShort', 'Installed')}
                    </span>
                  ) : undefined
                }
                onClick={() => select(section, pack.slug)}
              />
            ))
          )
        ) : section === 'skills' ? (
          skillRows.length === 0 ? (
            <div className="px-6 py-10 text-center text-[13px] text-muted-foreground">
              {subjectActorId
                ? t('teamShare.agentSkillsEmpty', '当前智能体没有已安装的 Skills')
                : t('teamShare.selectAgentFirst', 'Select an Agent first')}
            </div>
          ) : (
            skillGroups.filter((group) => group.key === skillTab).map((group) => (
              <div key={group.key}>
                {group.rows.length === 0 ? (
                  <div className="px-6 py-10 text-center text-[13px] text-muted-foreground">
                    {q
                      ? t('teamShare.skillNoMatch', '没有匹配的技能')
                      : t('teamShare.skillTabEmpty', '这里还没有技能')}
                  </div>
                ) : (
                  group.rows.map((row) => {
                    const isExpanded = expandedSkills.has(row.id)
                    const rowNode = (
                      <ItemRow
                        active={selected === row.id && !activeSkillFile}
                        title={row.title}
                        meta={row.meta}
                        badge={row.badge}
                        // No delete here: removing a skill from the team is
                        // on its detail page, away from a list people scroll.
                        trailing={row.trailing}
                        dimmed={row.dimmed}
                        expandable={Boolean(row.packDir)}
                        expanded={isExpanded}
                        onToggleExpand={() => toggleSkillExpanded(row.id)}
                        onClick={() => {
                          const wasSelected = selected === row.id && !activeSkillFile
                          select(section, row.id)
                          if (!row.packDir) return
                          // Opening a skill opens its folder. Clicking the row
                          // it is already on collapses it again, so the folder
                          // can be closed without reaching for the chevron.
                          setExpandedSkills((prev) => {
                            const next = new Set(prev)
                            if (wasSelected && next.has(row.id)) next.delete(row.id)
                            else next.add(row.id)
                            return next
                          })
                        }}
                      />
                    )
                    return (
                      <div key={`${row.kind}-${row.id}`}>
                        {row.packDir ? (
                          <ContextMenu>
                            {/* The trigger needs an element that takes a ref
                                and an onContextMenu handler; ItemRow is a
                                plain component that would swallow both. */}
                            <ContextMenuTrigger asChild>
                              <div>{rowNode}</div>
                            </ContextMenuTrigger>
                            <ContextMenuContent className="w-48">
                              <SkillRootMenuItems
                                onNewFile={() => {
                                  setExpandedSkills((prev) => new Set(prev).add(row.id))
                                  setRootCreate({ rowId: row.id, kind: 'file' })
                                }}
                                onNewFolder={() => {
                                  setExpandedSkills((prev) => new Set(prev).add(row.id))
                                  setRootCreate({ rowId: row.id, kind: 'folder' })
                                }}
                                onReveal={() => void revealInFinder(row.packDir!)}
                              />
                            </ContextMenuContent>
                          </ContextMenu>
                        ) : (
                          rowNode
                        )}
                        {row.packDir && isExpanded && (
                          <SkillFileTree
                            packDir={row.packDir}
                            selectedRel={
                              activeSkillFile?.id === row.id ? activeSkillFile.rel : null
                            }
                            onSelectFile={(rel) => selectSkillFile(row.id, rel)}
                            onFileRemoved={(rel) => closeSkillFiles(row.id, rel)}
                            onMutated={() => {
                              void (async () => {
                                if (workspacePath) {
                                  try {
                                    await notifyDaemonSkillsChanged(encodeWorkspaceId(workspacePath))
                                  } catch (e) {
                                    toast.error(
                                      t(
                                        'teamShare.skillSavedRefreshFailed',
                                        'Skill 已保存，但新会话可能暂时仍使用旧缓存。{{msg}}',
                                        { msg: e instanceof Error ? e.message : String(e) },
                                      ),
                                    )
                                  }
                                }
                                void loadSection('skills', { force: true })
                                void reconcileSkills().catch(() => {})
                              })()
                            }}
                            refreshKey={treeRefreshKey}
                            rootCreate={rootCreate?.rowId === row.id ? rootCreate.kind : null}
                            onRootCreateDone={() => setRootCreate(null)}
                          />
                        )}
                      </div>
                    )
                  })
                )}
              </div>
            ))
          )
        ) : section === 'knowledge' ? (
          knowledgeTab === 'memory' ? (
            activeTeamId ? (
              <TeamMemoryListPane teamId={activeTeamId} filterText={query} />
            ) : (
              <div className="px-6 py-10 text-center text-[13px] text-muted-foreground">
                请先选择团队以查看团队记忆。
              </div>
            )
          ) : syncRoot ? (
            // The whole shared root, not just knowledge/ — create / rename /
            // delete / move all come from FileBrowser's existing context menu,
            // and clicking a file opens it exactly as it does in the workspace.
            <>
            {knowledgeTab === 'knowledge' && <KnowledgeInboxStrip />}
            {knowledgeTab === 'knowledge' && knowledgeTabRoot && (
              <KnowledgeStaleStrip vaultRoot={knowledgeTabRoot} />
            )}
            {knowledgeTab === 'documents' && query.trim() ? (
              <DocumentsSearchResults
                teamId={currentTeamId}
                documentsRoot={knowledgeTabRoot ?? syncRoot}
                query={query}
              />
            ) : (
            <FileBrowser
              key={knowledgeTab}
              variant="panel"
              rootPath={knowledgeTabRoot ?? syncRoot}
              hideFileActions={false}
              hideToolbar
              filterText={query}
              onFilterTextChange={setQuery}
              rootCreating={rootCreating}
              libraryAddRequest={knowledgeTab === 'documents' ? documentsAddRequest : 0}
              defaultFileExtension={KNOWLEDGE_DEFAULT_EXTENSION}
              onRootCreateCancel={() => setRootCreating(null)}
              onRootCreateRequest={(kind) => setRootCreating(kind)}
              onRootCreateConfirm={(name) => {
                void handleRootCreate(name)
              }}
            />
            )}
            </>
          ) : (
            // The directory is missing locally. Sync is on regardless — this is
            // a repairable local state, so offer the repair.
            <TeamDirInitPanel onRebuilt={() => setTreeRefreshKey((k) => k + 1)} />
          )
        ) : mcpGroups ? (
          mcpGroups.every((g) => g.rows.length === 0) ? (
            <div className="px-6 py-10 text-center text-[13px] text-muted-foreground">
              {t('teamShare.mcpEmpty', 'No MCP servers yet.')}
            </div>
          ) : (
            mcpGroups.map((group) => (
              <div key={group.key}>
                <GroupHeader label={group.label} count={group.rows.length} />
                {group.rows.length === 0 ? (
                  <div className="px-4 pb-2 text-[11.5px] text-faint">
                    {t('teamShare.skillGroupEmpty', 'None')}
                  </div>
                ) : (
                  (group.rows as typeof otherRows).map((row) => (
                    <ItemRow
                      key={row.id}
                      active={selected === row.id}
                      icon={row.icon}
                      iconTint={row.iconTint}
                      title={row.title}
                      subtitle={row.subtitle}
                      statusDot={
                        'statusDot' in row
                          ? (row.statusDot as 'ready' | 'failed' | 'idle' | undefined)
                          : undefined
                      }
                      trailing={'trailing' in row ? (row.trailing as React.ReactNode) : undefined}
                      dimmed={'dimmed' in row ? Boolean(row.dimmed) : false}
                      onClick={() => select(section, row.id)}
                    />
                  ))
                )}
              </div>
            ))
          )
        ) : envGroups ? (
          envGroups.every((g) => g.rows.length === 0) ? (
            <div className="px-6 py-10 text-center text-[13px] text-muted-foreground">
              {t('teamShare.envEmpty', 'No environment variables yet.')}
            </div>
          ) : (
            envGroups.map((group) => (
              <div key={group.key}>
                <GroupHeader label={group.label} count={group.rows.length} />
                {group.rows.length === 0 ? (
                  <div className="px-4 pb-2 text-[11.5px] text-faint">
                    {t('teamShare.skillGroupEmpty', 'None')}
                  </div>
                ) : (
                  (group.rows as typeof otherRows).map((row) => (
                    <ItemRow
                      key={row.id}
                      active={selected === row.id}
                      icon={row.icon}
                      iconTint={row.iconTint}
                      title={row.title}
                      titleMono={'titleMono' in row ? Boolean(row.titleMono) : false}
                      subtitle={row.subtitle}
                      badge={'badge' in row ? (row.badge as React.ReactNode) : undefined}
                      onClick={() => select(section, row.id)}
                    />
                  ))
                )}
              </div>
            ))
          )
        ) : otherRows.length === 0 ? (
          <div className="px-6 py-10 text-center text-[13px] text-muted-foreground">
            {t('teamShare.empty', 'Nothing shared with the team yet.')}
          </div>
        ) : (
          otherRows.map((row) => (
            <ItemRow
              key={row.id}
              active={selected === row.id}
              icon={row.icon}
              iconTint={row.iconTint}
              title={row.title}
              titleMono={'titleMono' in row ? Boolean(row.titleMono) : false}
              subtitle={row.subtitle}
              statusDot={
                'statusDot' in row
                  ? (row.statusDot as 'ready' | 'failed' | 'idle' | undefined)
                  : undefined
              }
              trailing={'trailing' in row ? (row.trailing as React.ReactNode) : undefined}
              dimmed={'dimmed' in row ? Boolean(row.dimmed) : false}
              onClick={() => select(section, row.id)}
            />
          ))
        )}
      </div>

      {/* Local roots only — a remote Agent's skills live on a disk these paths
          say nothing about. */}
      {section === 'skills' && subjectActorId && subjectActorId === getKnownLocalDaemonActorId() && (
        <SkillScanPaths workspacePath={workspacePath} refreshKey={treeRefreshKey} />
      )}

      {/*
        Knowledge only: the team tree IS what syncs (`ALLOWED_PREFIXES` is just
        `knowledge/`), so this bar would be describing somebody else's state in
        any other section. Same slot as the skills column's scan paths.
      */}
      {/* Maintaining the wiki is an occasional, deliberate act — at the
          bottom, out of the way of the notes, and only beside the wiki. */}
      {section === 'knowledge' && syncRoot && knowledgeTab === 'knowledge' && (
        <WikiMaintainerCard published={wikiPublished} />
      )}
      {section === 'knowledge' && <KnowledgeSyncFooter />}
      <DocumentsRecycleBinDialog
        teamId={currentTeamId}
        open={recycleBinOpen}
        onOpenChange={setRecycleBinOpen}
      />
      <CapabilityPackAuthDialogHost />
    </div>
  )
}
