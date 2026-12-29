import { create } from 'zustand'
import { useWorkspaceStore } from '@/stores/workspace'
import { useEnvVarsStore, type TeamEnvListing } from '@/stores/env-vars'
import type { SkillSource } from '@/lib/skills/types'
import { getSourceLabel } from '@/lib/skills/loader'
import i18n from '@/lib/i18n'
import { frontmatterString } from '@/lib/skills/frontmatter'
import { resolveTeamSyncRoot } from '@/lib/team/team-skill-paths'
import { invoke } from '@tauri-apps/api/core'
import { getBackend } from '@/lib/backend/provider'
import { CloudApiError, isCloudAuthError } from '@/lib/backend/cloud-api/http'
import { getFreshAccessToken } from '@/lib/auth/session-store'
import { ensureAgentsSkillsPaths } from '@/lib/skills/ensure-agents-paths'
import {
  planReconcile,
  planVersionWriteback,
  retiredSlugs,
  type OnDiskSkill,
  type SkillLocalState,
} from '@/lib/skills/auto-follow'
import { useCurrentTeamStore } from '@/stores/current-team'
import { effectiveWorkspacePath } from '@/lib/workspace/effective-workspace'
import { isTauri } from '@/lib/utils'
import { useTabsStore } from '@/stores/tabs'
import {
  decodeTeamShareTarget,
  encodeTeamShareTarget,
  teamShareSectionForTarget,
  type TeamShareTarget,
} from '@/lib/tabs/teamshare-target'

/**
 * Slugs this client just deleted from the registry, awaiting the reconcile that
 * clears them off disk.
 *
 * The reconcile cannot tell "the team deleted this" from "*I* deleted this" —
 * both look like a pack whose registry row is gone — and the deleter has
 * already been told. Consumed on the first tick that sees the slug, so a stale
 * entry cannot silence a real deletion later.
 */
const selfDeleted = new Set<string>()

function closeTeamShareTabs(match: (target: string) => boolean): void {
  const { tabs, closeTab } = useTabsStore.getState()
  for (const tab of tabs) {
    if (tab.type === 'native' && match(tab.target)) closeTab(tab.id)
  }
}

/**
 * Every tab showing this skill: its detail, and any file of its package.
 *
 * A row's id is not always its slug — a personal skill whose name the registry
 * also owns is addressed as `personal:<slug>` — so both spellings are closed.
 * Leaving one open would leave a tab pointed at a skill that no longer exists.
 */
function closeSkillTabs(slug: string): void {
  const ids = [slug, `personal:${slug}`]
  const detail = useTeamShareBrowserStore.getState().detailTarget
  if (
    detail &&
    (detail.kind === 'skill' || detail.kind === 'skill-file') &&
    ids.includes(detail.id)
  ) {
    useTeamShareBrowserStore.setState({ detailTarget: null })
  }
  closeTeamShareTabs((target) => {
    const t = decodeTeamShareTarget(target)
    if (!t) return false
    return (t.kind === 'skill' || t.kind === 'skill-file') && ids.includes(t.id)
  })
}

import type {
  TeamSkill,
  TeamSkillCategory,
  TeamSkillStatus,
} from '@/lib/backend/cloud-api/team-skills'
import {
  normalizeTeamSkillSlug,
  shouldRetirePersonalOnShare,
  SkillSlugInvalidError,
  teamSkillDisplayName,
} from '@/lib/skills/team-skill-slug'
import type { TeamMcpServer, TeamMcpServerWrite } from '@/lib/backend/cloud-api/team-mcp'
import {
  encodeWorkspaceId,
  getDaemonMcp,
  getDaemonSkills,
  getDaemonMcpTools,
  putDaemonMcp,
  installDaemonTeamMcp,
  reconcileDaemonTeamCloudConfig,
  notifyDaemonSkillsChanged,
  type DaemonMcpServerConfig,
  type DaemonMcpServerProbeResult,
} from '@/lib/daemon/daemon-local-client'
import { SKILLS_CHANGED_EVENT } from '@/lib/skills/changed-event';
import { AgentCapabilityAction, AgentCapabilityKind } from '@/lib/proto/teamclu_pb'
import { manageAgentCapability } from '@/lib/daemon/teamclu-rpc'
import { resolveAgentDevicePresenceSync } from '@/lib/agent/agent-device-reachability'
import { getKnownLocalDaemonActorId, noteLocalDaemonActorId } from '@/lib/daemon/local-daemon-identity'
import type { CapabilityPack, CapabilityPackWrite } from '@/lib/backend/cloud-api/capability-packs'
import {
  installManagedConnector,
  removeManagedConnector,
} from '@/lib/daemon/capability-connectors'
import { ensureOpsMcpCatalog, OPS_MCP_PACK_SLUG, OPS_MCP_SERVERS } from '@/lib/capability-packs/ops-mcp'
import { ensureRemoteMcpPackCatalog, remoteMcpPackServers } from '@/lib/capability-packs/remote-mcp-packs'
import {
  BAIDU_DRIVE_PACK_SLUG,
  baiduDriveInstallAllowed,
} from '@/lib/capability-packs/baidu-drive'
import {
  ensureJianyingMcpCatalog,
  JIANYING_MCP_SERVER,
  JIANYING_PACK_SLUG,
  jianyingInstallAllowed,
  type JianyingOs,
} from '@/lib/capability-packs/jianying'
import {
  QUARK_PACK_SLUG,
  quarkDriveInstallAllowed,
} from '@/lib/capability-packs/quarkclouddrive'
import { LIBTV_PACK_SLUG, libtvInstallAllowed } from '@/lib/capability-packs/libtv'
import { isMacPlatform, isWindowsPlatform } from '@/lib/platform'
import { isSkillsMarketplaceDetail } from '@/lib/skills/default-subject-actor'

function capabilityPackOs(): JianyingOs {
  if (isMacPlatform()) return 'mac'
  if (isWindowsPlatform()) return 'windows'
  return 'other'
}

function requireAgentOnline(actorId: string): void {
  if (resolveAgentDevicePresenceSync(actorId) === 'offline') {
    throw new Error('智能体离线，不能执行管理操作')
  }
}

function agentManagementError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error)
  // A timeout is NOT an old amuxd. An install runs a full reconcile on the
  // Agent — it downloads every drifted team skill pack, not just the requested
  // one — so a slow link or a first onboarding routinely outlives the wait
  // while the work goes on to succeed. Telling that user to upgrade sends them
  // after a version that was never the problem.
  if (/timeout|timed out/i.test(message)) {
    return '智能体还没有回应，操作可能仍在进行。稍后刷新查看结果'
  }
  return /unexpected result variant|agent_management_unsupported/i.test(message)
    ? '此智能体的本机服务不支持能力管理，请把 TeamClu 更新到最新版本后重试'
    : message
}

/**
 * Reconciling on the Agent can mean downloading every drifted skill pack, which
 * is not a 30s job on a cold or slow machine. Reads keep the default.
 */
const AGENT_MUTATION_TIMEOUT_MS = 120_000

/**
 * One management call: mint a grant for exactly this request, then spend it.
 *
 * The grant's `nonce` IS the RPC request id — Cloud API mints the grant for one
 * call and the Agent refuses it on any other id — so the pairing here is load
 * bearing, not incidental.
 */
async function manageAgent(args: {
  teamId: string
  actorId: string
  scope: string
  kind: AgentCapabilityKind
  action: AgentCapabilityAction
  itemId?: string
  version?: number
  timeoutMs?: number
}) {
  const grant = await getBackend().actors.createAgentManagementGrant(args.actorId, args.teamId, [
    args.scope,
  ])
  return manageAgentCapability({
    targetActorId: args.actorId,
    managementGrant: grant.grant,
    requestId: grant.nonce,
    kind: args.kind,
    action: args.action,
    ...(args.itemId !== undefined ? { itemId: args.itemId } : {}),
    ...(args.version !== undefined ? { version: args.version } : {}),
    ...(args.timeoutMs !== undefined ? { timeoutMs: args.timeoutMs } : {}),
  })
}

/** The four browsable team-shared content kinds. */
export type TeamShareSection = 'skills' | 'mcp' | 'env' | 'knowledge' | 'packs'

export type TeamSkillKind = 'team-available' | 'team-installed' | 'personal'

export type TeamMcpKind = 'team-available' | 'team-installed' | 'personal' | 'builtin'

/** What became of a local pack when the team deleted the skill. */
type SkillRetirement = 'removed' | 'kept'

/**
 * A row in the unified skills list.
 *
 * - `team-available` / `team-installed` — Cloud API registry
 * - `personal` — skill-loader union (opencode / claude / agents / …), excluding
 *   slugs already owned by the registry
 */
export interface TeamSkillItem {
  /**
   * Row identity for selection. Equal to `slug` except for a personal skill
   * whose name the registry also owns, which gets `personal:<slug>` so both
   * rows remain openable.
   */
  id: string
  /** Directory name / slug (used as the daemon skill id). */
  slug: string
  name: string
  invocationName: string
  category: string | null
  content: string
  dirPath: string
  filename: string
  origin: 'registry' | 'legacy' | 'personal'
  kind: TeamSkillKind
  /** skill-loader source for personal rows (for meta badge). */
  personalSource: SkillSource | null
  personalSourceLabel: string | null
  summary: string | null
  whenToUse: string | null
  whenNotToUse: string | null
  requires: string[] | null
  status: TeamSkillStatus | null
  supersededBy: string | null
  ownerActorId: string | null
  latestVersion: number | null
  installed: boolean
  installedVersion: number | null
  hasUpdate: boolean
  createdAt: string | null
  updatedAt: string | null
  /** Marketplace provenance (API `origin` / subscription flags). */
  marketplaceOrigin?: 'local' | 'marketplace'
  upstreamSlug?: string | null
  upstreamSubscribed?: boolean
  upstreamDetachedAt?: string | null
}

export interface TeamMcpItem {
  /** Row identity. Personal overrides use `personal:<name>` on collisions. */
  id: string
  name: string
  config: DaemonMcpServerConfig
  probeStatus: DaemonMcpServerProbeResult['probe_status'] | 'unknown'
  tools: string[]
  error: string | null
  kind: TeamMcpKind
  /**
   * The catalog row, when this server came from the Cloud API. `null` for a
   * personal / legacy entry that only exists on this machine.
   */
  catalog: TeamMcpServer | null
  /** Whether this machine's daemon actor has installed it. Uninstalled servers do not run. */
  installed: boolean
}

interface TeamKnowledgeItem {
  path: string
  relPath: string
  name: string
}

interface TeamSkillShareInput {
  slug: string
  /** Title stored beside the id. For a Chinese skill this is the same string. */
  displayName?: string
  summary: string
  category: TeamSkillCategory
  whenToUse: string
  whenNotToUse: string
  changelog: string
  requires?: string[] | null
}

type TeamSkillRegistryEntry = Pick<TeamSkill, 'slug' | 'createdBy' | 'latestVersion'>

/**
 * A registry row this member can finish sharing instead of colliding with: one
 * they created, still at v1, and not installed on this Agent. That is what a
 * share leaves behind when it publishes and then fails before the install —
 * the name is taken on the server while the skill is still personal here.
 *
 * A row installed on this Agent is never resumable: the share would overwrite
 * the installed team pack with whatever personal file happens to share its name.
 */
export function isResumableShare(
  entry: TeamSkillRegistryEntry,
  myActorId: string | null | undefined,
  installedHere: boolean,
): boolean {
  return !!myActorId && entry.createdBy === myActorId && entry.latestVersion === 1 && !installedHere
}

/** Names a personal skill cannot be shared under. */
export function takenShareSlugs(
  registry: readonly TeamSkillRegistryEntry[],
  items: readonly Pick<TeamSkillItem, 'slug' | 'origin' | 'kind'>[],
  myActorId: string | null | undefined,
): Set<string> {
  // Installed on this Agent — the list also carries the team's uninstalled
  // skills, which say nothing about what is here.
  const installed = new Set(
    items.filter((s) => s.origin === 'registry' && s.kind !== 'team-available').map((s) => s.slug),
  )
  const taken = new Set(installed)
  for (const entry of registry) {
    if (!isResumableShare(entry, myActorId, installed.has(entry.slug))) taken.add(entry.slug)
  }
  return taken
}

type SectionState<T> = {
  items: T[]
  loading: boolean
  loaded: boolean
  error: string | null
}

const emptySection = <T>(): SectionState<T> => ({ items: [], loading: false, loaded: false, error: null })

interface TeamShareBrowserState {
  skills: SectionState<TeamSkillItem>
  /**
   * Every skill in the team registry, installed on this Agent or not. `skills`
   * is the Agent's inventory and leaves out a skill nobody installed here —
   * which is exactly the name a share would collide with.
   */
  skillRegistry: TeamSkillRegistryEntry[]
  mcp: SectionState<TeamMcpItem>
  packs: SectionState<CapabilityPack>
  knowledge: SectionState<TeamKnowledgeItem>
  envCount: number
  /** Absolute path of the team shared root, for the knowledge file tree. */
  syncRoot: string | null
  subjectActorId: string | null
  /** Single detail shown beside the list. Team-share items never create tabs. */
  detailTarget: TeamShareTarget | null

  counts: () => Record<TeamShareSection, number>
  /** Show one section item in the direct detail pane. Knowledge keeps file tabs. */
  select: (section: TeamShareSection, id: string | null) => void
  /** Replace the detail pane with one file of a skill package. */
  selectSkillFile: (id: string, rel: string) => void
  /** Clear a removed package file from the detail pane and any legacy tabs. */
  closeSkillFiles: (id: string, rel: string) => void
  setCreating: (section: TeamShareSection | null) => void
  clearDetail: () => void
  /** Open a direct detail target (marketplace browse, etc.). */
  openDetail: (target: TeamShareTarget) => void
  /** Adopt a marketplace catalog entry, then install it for the caller. */
  adoptMarketplaceSkill: (marketplaceSlug: string, opts?: { slug?: string }) => Promise<void>
  detachMarketplaceSkill: (slug: string) => Promise<void>
  /**
   * Follow the marketplace again. The catalog's latest becomes a new team
   * version; a local pack with unpublished edits is held back by reconcile.
   */
  resubscribeMarketplaceSkill: (slug: string) => Promise<void>
  setSubjectActor: (actorId: string | null) => Promise<void>
  installSkill: (slug: string) => Promise<void>
  uninstallSkill: (slug: string) => Promise<void>
  /** Remove a personal skill directory from disk (not a team-registry delete). */
  deletePersonalSkill: (slug: string) => Promise<void>
  /**
   * Delete a skill from the team registry — for the whole team, not just here.
   *
   * The API rejects non-admins; the UI hides the entry behind `canManageTeam`.
   * This store does not read roles — callers rely on the API gate.
   *
   * Every member's next auto-follow tick sees the row gone and uninstalls the
   * pack, so this reaches other machines on its own — a pack with local edits
   * is held back as `blocked` there, as with any other removal.
   */
  deleteTeamSkill: (slug: string) => Promise<void>
  /** Mark a registry skill deprecated without removing its pack from disk. */
  deprecateTeamSkill: (slug: string, supersededBy?: string | null) => Promise<void>
  /** Restore a deprecated registry skill to published status. */
  restoreTeamSkill: (slug: string) => Promise<void>
  /** Re-notify the daemon after a successful mutation whose refresh failed. */
  retrySkillsRuntimeRefresh: () => Promise<void>
  /** Install a team MCP server for yourself — there is no install-for-others. */
  installMcp: (name: string) => Promise<void>
  uninstallMcp: (name: string) => Promise<void>
  createMcp: (input: TeamMcpServerWrite) => Promise<void>
  updateMcp: (name: string, patch: TeamMcpServerWrite) => Promise<void>
  deleteMcp: (name: string) => Promise<void>
  createCapabilityPack: (input: CapabilityPackWrite) => Promise<void>
  updateCapabilityPack: (slug: string, patch: CapabilityPackWrite) => Promise<void>
  deleteCapabilityPack: (slug: string) => Promise<void>
  /** Record the install, install pinned skills, then npm-install each CLI locally. */
  installCapabilityPack: (slug: string) => Promise<void>
  uninstallCapabilityPack: (slug: string) => Promise<void>
  /** Add a server to this workspace only (the daemon's merged map, source `workspace`). */
  createPersonalMcp: (input: TeamMcpServerWrite) => Promise<void>
  /** Rewrite a personal or built-in entry in the daemon's workspace map. */
  updateWorkspaceMcp: (id: string, patch: TeamMcpServerWrite) => Promise<void>
  /** Enable/disable a personal or built-in entry (team servers have no local toggle). */
  toggleMcp: (id: string, enabled: boolean) => Promise<void>
  /** Publish a personal MCP into the team catalog and install it for yourself. */
  sharePersonalMcp: (name: string, input?: Pick<TeamMcpServerWrite, 'description'>) => Promise<void>
  /**
   * Copy-publish a personal skill to the team registry, then auto-install.
   * Returns where the personal original was retired to, if it was.
   *
   * Local Agent only: it packs the directory the skill actually lives in, and
   * only the local path knows that. `SkillDetail` hides the entry otherwise.
   */
  sharePersonalSkill: (slug: string, input: TeamSkillShareInput) => Promise<string | null>
  /** Snapshot of the published file set + digest, taken when the publish sheet opens. */
  loadSkillPublishPreview: (slug: string) => Promise<TeamSkillPublishPreview>
  /** Publish the local edits of an already-shared skill as the next version. */
  publishSkillVersion: (slug: string, input: TeamSkillVersionInput) => Promise<void>
  /**
   * Disk state per slug, from `team_skill_inspect`. Empty until a reconcile
   * runs; a slug missing from here means "not checked yet", which the UI shows
   * as nothing rather than as clean.
   */
  skillLocalState: Record<string, SkillLocalState>
  /**
   * Why a slug failed to sync, per slug. Auto-follow has no button to click, so
   * a download that keeps failing would otherwise be indistinguishable from one
   * that has not happened yet.
   */
  skillSyncErrors: Record<string, string>
  /**
   * Slug → where an unrelated directory was moved when auto-follow needed its
   * path. Offered back to the user under a new name; see `keepArchivedCopy`.
   */
  skillArchived: Record<string, string>
  /**
   * Skills the team deleted out from under this machine, by slug.
   *
   * `removed` — the pack was uninstalled here; the row is gone from the list,
   * so a toast is the only place left to say why.
   * `kept` — the pack had local edits, so auto-follow left it alone. It stays
   * on disk and now reads as a personal skill, which needs explaining where it
   * still shows: the detail pane.
   */
  skillRetired: Record<string, SkillRetirement>
  /** Bumped when draft recoveries change (discard/restore). */
  draftRecoveryRevision: number
  dismissRetired: (slug: string) => void
  /** Restore an archived directory under `newSlug`, keeping the team pack. */
  keepArchivedCopy: (slug: string, newSlug: string) => Promise<void>
  dismissArchived: (slug: string) => void
  /**
   * Bring disk in line with the server's desired state. Runs on a timer, on
   * panel open, and after any local mutation.
   */
  reconcileSkills: () => Promise<void>
  /**
   * Re-read installed packs against their baselines without install/remove.
   * The skills list calls this on open/refresh so dirty badges appear without
   * waiting for the next auto-follow tick.
   */
  refreshSkillLocalState: () => Promise<void>
  /** Publish an older version's content as the new latest (undo a bad publish). */
  revertSkillVersion: (slug: string, version: number, expectedLatestVersion: number) => Promise<void>
  /** Move the edited pack aside and re-install clean. Returns the undo handle. */
  discardLocalSkill: (slug: string) => Promise<string>
  restoreDiscardedSkill: (trashedPath: string, slug: string) => Promise<void>
  /** Copy the edits out under a new slug so the team version can keep following. */
  forkSkill: (slug: string, newSlug: string) => Promise<string>
  loadSkillDiff: (slug: string) => Promise<TeamSkillFileDiff[]>
  /** Diff between two published versions (team updates while you were editing). */
  loadSkillTeamUpdatesDiff: (slug: string, fromVersion: number, toVersion: number) => Promise<TeamSkillFileDiff[]>
  /** Metadata from the working copy's SKILL.md frontmatter. */
  loadSkillDraftMetadata: (slug: string) => Promise<TeamSkillDraftMetadata>
  listDraftRecoveries: (slug: string) => Promise<DraftRecoveryRecord[]>
  /** Discard local edits and install the team's latest version (rebase). */
  rebaseSkillOnLatest: (slug: string) => Promise<string>
  /**
   * `coalesce`: join an identical load already in flight instead of starting a
   * second one. For navigation-driven refreshes only — see `inflightLoads`.
   */
  loadSection: (
    section: TeamShareSection,
    opts?: { force?: boolean; withTools?: boolean; coalesce?: boolean },
  ) => Promise<void>
  loadMcpTools: (opts?: { refresh?: boolean }) => Promise<void>
  loadCounts: () => Promise<void>
}

interface TeamSkillVersionInput {
  changelog: string
  summary?: string
  category?: TeamSkillCategory
  whenToUse?: string
  whenNotToUse?: string
  requires?: string[] | null
  expectedDigest?: string
}

export interface TeamSkillPublishPreview {
  includedCount: number
  ignoredCount: number
  totalBytes: number
  digest: string
  included: string[]
  ignored: string[]
  limitError?: string | null
}

export interface TeamSkillFileDiff {
  path: string
  baseline: string | null
  current: string | null
  binary: boolean
}

export interface TeamSkillDraftMetadata {
  summary?: string | null
  category?: string | null
  whenToUse?: string | null
  whenNotToUse?: string | null
  requires?: string[] | null
}

export interface DraftRecoveryRecord {
  slug: string
  path: string
  at: number
  reason: string
  baseVersion?: number | null
  teamId?: string | null
}

/**
 * The workspace these daemon calls address.
 *
 * Falls back to the daemon's own default workspace when no folder is open:
 * team-shared config (MCP servers, skills, their local counterparts) is not
 * per-project, and the daemon runs in that directory itself whenever nothing
 * else is picked — so it is the config a gateway session or a global cron job
 * would use. Returning null here meant every one of these actions refused, or
 * silently produced an empty list, on a client with no folder open.
 */
function workspacePath(): Promise<string | null> {
  return effectiveWorkspacePath()
}

function currentTeamId(): string | null {
  return useCurrentTeamStore.getState().team?.id ?? null
}

/**
 * The entries directly under `knowledge/` — the same rows the column's file
 * tree shows at its root.
 *
 * This listing exists only to produce the header and nav counts, so it has to
 * agree with what sits next to those counts, the way every other section's does.
 * It previously walked the tree recursively and counted only `md/mdx/markdown/
 * txt`, which disagreed twice over: a folder was visible but never counted, and
 * any other file type — a PDF, an image — was shared by sync yet invisible to
 * the count.
 */
async function listTeamKnowledge(knowledgeDir: string): Promise<TeamKnowledgeItem[]> {
  const { exists, readDir } = await import('@tauri-apps/plugin-fs')
  if (!(await exists(knowledgeDir))) return []

  const entries = await readDir(knowledgeDir)
  // Dotfiles are deliberately not filtered: the tree renders them, so counting
  // them is what keeps the two numbers equal.
  //
  // `.conflicts/` IS filtered, for the same reason: the tree hides that folder
  // and marks the document they belong to instead, so counting it here would
  // put a number next to the header that no visible row accounts for.
  return entries
    .filter((entry) => entry.name !== '.conflicts')
    .map((entry) => ({
      path: `${knowledgeDir}/${entry.name}`,
      relPath: entry.name,
      name: entry.name,
    }))
    .sort((a, b) => a.relPath.localeCompare(b.relPath))
}

type OnDisk = { content: string; dirPath: string; invocationName: string; source: SkillSource }

/** The daemon's remote snapshot cache — not a working copy, not a list row. */
export function isHostedTeamSkillsDir(dirPath: string): boolean {
  const normalized = dirPath.replace(/\\/g, '/').replace(/\/+$/, '')
  return /\/\.amuxd(?:-[^/]+)?\/teams\/[^/]+\/state\/cloud\/skills$/.test(normalized)
}

/** Whether a team pack row should borrow on-disk paths from the local scan. */
export function teamPackOnDisk(slug: string, onDisk: Map<string, OnDisk>): boolean {
  return onDisk.has(slug)
}

function registryItem(
  skill: TeamSkill,
  onDisk: Map<string, OnDisk>,
  kind: 'team-available' | 'team-installed',
  /** True when a real team pack for this slug is on disk. */
  packOnDisk: boolean,
): TeamSkillItem {
  // Only borrow the on-disk copy when it is actually the pack. A file that
  // merely shares the name — a personal skill the user dropped into the pack
  // root, or one living in a higher-priority root — is a different skill, and
  // showing its contents under the registry row made an uninstalled team skill
  // display something the team never published. That file gets its own personal
  // row instead; this row shows what the registry knows and nothing more.
  const local = packOnDisk ? onDisk.get(skill.slug) : undefined
  return {
    id: skill.slug,
    slug: skill.slug,
    name: skill.displayName?.trim() || skill.slug,
    invocationName: local?.invocationName ?? skill.slug,
    category: skill.category,
    content: local?.content ?? '',
    dirPath: local?.dirPath ?? '',
    filename: skill.slug,
    origin: 'registry',
    kind,
    personalSource: null,
    personalSourceLabel: null,
    summary: skill.summary,
    whenToUse: skill.whenToUse,
    whenNotToUse: skill.whenNotToUse,
    requires: skill.requires,
    status: skill.status,
    supersededBy: skill.supersededBy,
    ownerActorId: skill.ownerActorId,
    latestVersion: skill.latestVersion,
    installed: skill.installed,
    installedVersion: skill.installedVersion,
    hasUpdate: skill.hasUpdate,
    createdAt: skill.createdAt,
    updatedAt: skill.updatedAt,
    marketplaceOrigin: skill.origin ?? 'local',
    upstreamSlug: skill.upstreamSlug ?? null,
    upstreamSubscribed: skill.upstreamSubscribed ?? false,
    upstreamDetachedAt: skill.upstreamDetachedAt ?? null,
  }
}

/**
 * Whether a skill-loader row still deserves a "personal" row of its own, and
 * under what id.
 *
 * Hidden only when the row *is* the team pack the registry row already stands
 * for — a pack on disk, found under the pack root. A file that merely shares
 * the pack's name is a different skill: it still loads, agents still see it,
 * and on most machines it is the one shadowing the pack. Hiding those (which is
 * what matching on the slug alone did) removed the one place a member could see
 * the collision — and did it whether or not they had ever installed the team
 * version, so publishing `deploy-check` made every teammate's private
 * `deploy-check` disappear from the list while it kept running underneath.
 */
export function planPersonalRow(row: {
  slug: string
  source: SkillSource
  registryOwnsSlug: boolean
  packOnDisk: boolean
}): { hidden: boolean; id: string } {
  if (row.registryOwnsSlug && row.packOnDisk && row.source === 'global-agent') {
    return { hidden: true, id: row.slug }
  }
  // Builtin copies are not "my personal skills".
  if (row.source === 'builtin') {
    return { hidden: true, id: row.slug }
  }
  // Rows are selected by id and resolved by first match, so a colliding row
  // needs its own or only the registry one can ever be opened.
  return { hidden: false, id: row.registryOwnsSlug ? `personal:${row.slug}` : row.slug }
}

/**
 * Three buckets:
 * 1. registry installed → team-installed
 * 2. registry not installed → team-available (hides personal twin)
 * 3. skill-loader rows whose slug is not in the registry → personal
 *
 * Legacy wholesale `source: team` dirs are only kept as personal when the
 * registry does not already own that slug (migration period).
 */
/**
 * The Agent's own files, but only when the Agent IS this machine.
 *
 * The RPC inventory carries no path and no content — a remote Agent's files are
 * on another disk and there is no way to read them from here — so every item it
 * describes is read-only. When the selected Agent is this device's daemon the
 * same packs are sitting in the local workspace, and the daemon's own skills
 * endpoint hands back `dirPath` / `content` / `source` for them. Merging those
 * in by slug is what turns the detail pane from a viewer into an editor.
 *
 * The inventory stays authoritative for *what is installed*; disk only fills in
 * *where it is*. An empty map is the correct, non-exceptional answer for a
 * remote Agent, an unreachable daemon, or no open workspace.
 */
async function localSkillFiles(
  wsPath: string | null,
  actorId: string,
): Promise<Map<string, OnDisk>> {
  if (!wsPath || actorId !== getKnownLocalDaemonActorId()) return new Map()
  const skills = await getDaemonSkills(encodeWorkspaceId(wsPath)).catch(() => null)
  const byFilename = new Map<string, OnDisk>()
  for (const skill of skills ?? []) {
    if (isHostedTeamSkillsDir(skill.dirPath)) continue
    // First wins among working-copy roots.
    if (byFilename.has(skill.filename)) continue
    byFilename.set(skill.filename, {
      content: skill.content,
      dirPath: skill.dirPath,
      invocationName: skill.invocationName || skill.filename,
      source: (skill.source ?? 'global-agent') as SkillSource,
    })
  }
  return byFilename
}

function frontmatterValue(content: string, key: string): string | null {
  return frontmatterString(content, key) ?? null
}

async function listTeamSkills(
  wsPath: string | null,
  teamId: string | null,
  actorId?: string,
): Promise<{
  items: TeamSkillItem[]
  registry: TeamSkillRegistryEntry[]
  registryError: string | null
}> {
  // Agent management is intentionally all-or-nothing: without an explicit
  // target there is no "current machine" fallback, because that would make a
  // remote Agent page silently show the desktop user's filesystem.
  if (!teamId || !actorId) return { items: [], registry: [], registryError: null }
  try {
    const [registry, result, onDisk] = await Promise.all([
      getBackend().teamSkills.listTeamSkills(teamId, { actorId }),
      manageAgent({
        teamId,
        actorId,
        scope: 'skills:list',
        kind: AgentCapabilityKind.AGENT_SKILL,
        action: AgentCapabilityAction.LIST_INVENTORY,
      }),
      localSkillFiles(wsPath, actorId),
    ])
    const bySlug = new Map(registry.map((skill) => [skill.slug, skill]))
    const items = result.skills.map((inventory): TeamSkillItem => {
      const skill = bySlug.get(inventory.id)
      if (inventory.teamItem && skill) {
        // Sync health (`installed` vs `drift`) is about version parity, not
        // whether a pack exists locally. While v1→v2 is in flight the Agent
        // inventory reports `drift`, but the member should still browse and edit
        // what is already on disk — withholding `dirPath` until health goes
        // green made the folder tree appear only after a restart.
        const packOnDisk = teamPackOnDisk(skill.slug, onDisk)
        return {
          ...registryItem(skill, onDisk, 'team-installed', packOnDisk),
          installed: true,
          installedVersion: Number(inventory.version) || null,
          hasUpdate: inventory.health !== 'installed',
        }
      }
      const slug = inventory.id.replace(/^personal:/, '')
      // Present only when the Agent IS this machine — see `localSkillFiles`.
      // Everywhere else these stay empty and the pane renders read-only.
      const local = onDisk.get(slug)
      return {
        id: inventory.id,
        slug,
        name: inventory.name || slug,
        invocationName: local?.invocationName || slug,
        category: local ? frontmatterValue(local.content, 'category') : null,
        content: local?.content ?? '',
        dirPath: local?.dirPath ?? '',
        filename: slug,
        origin: 'personal',
        kind: 'personal',
        personalSource: inventory.source === 'builtin' ? 'builtin' : local?.source ?? 'global-agent',
        personalSourceLabel:
          inventory.source === 'builtin'
            ? i18n.t('teamShare.personalSourceBuiltin', 'Built-in')
            : local
              ? getSourceLabel(local.source)
              : i18n.t('actors.type.agent', 'Agent'),
        summary: local ? frontmatterValue(local.content, 'description') : null,
        whenToUse: local ? frontmatterValue(local.content, 'when_to_use') : null,
        whenNotToUse: local ? frontmatterValue(local.content, 'when_not_to_use') : null,
        requires: null,
        status: null,
        supersededBy: null,
        ownerActorId: null,
        latestVersion: null,
        installed: true,
        installedVersion: Number(inventory.version) || null,
        hasUpdate: inventory.health !== 'installed',
        createdAt: null,
        updatedAt: null,
      }
    })
    // The rest of the team's catalog, not installed on this Agent: the list
    // offers them with an install button, the way the apps list offers a
    // download. Deprecated ones are not offered — the team has asked people to
    // stop picking them up.
    const listedSlugs = new Set(items.filter((item) => item.origin === 'registry').map((item) => item.slug))
    for (const skill of registry) {
      if (listedSlugs.has(skill.slug) || skill.status === 'deprecated') continue
      items.push({
        ...registryItem(skill, onDisk, 'team-available', false),
        installed: false,
        installedVersion: null,
        hasUpdate: false,
      })
    }
    items.sort((a, b) => a.name.localeCompare(b.name))
    const entries = registry.map(({ slug, createdBy, latestVersion }) => ({ slug, createdBy, latestVersion }))
    return { items, registry: entries, registryError: null }
  } catch (e) {
    return { items: [], registry: [], registryError: agentManagementError(e) }
  }

}

/**
 * Two sources, deliberately unioned rather than one replacing the other.
 *
 * The Cloud API catalog is the full list of what the team offers — including
 * servers you have NOT installed, which is the point of a catalog and which the
 * daemon therefore knows nothing about. The daemon's view is what is actually
 * wired into this workspace right now, and is the only source of live probe
 * state (connected / tools / errors).
 *
 * A legacy server that exists only as a synced `.mcp/*.json` file shows up from
 * the daemon side with no catalog row; it stays read-only and is reported as
 * installed, because for those the two concepts never separated.
 */
export function mergeTeamMcpCatalogAndDaemon(
  catalog: TeamMcpServer[],
  daemonConfig: Record<string, DaemonMcpServerConfig>,
  previousItems: TeamMcpItem[] = [],
): TeamMcpItem[] {
  return preserveMcpProbes(planMcpItems(catalog, daemonConfig), previousItems)
}

/**
 * Catalog/config refresh creates fresh rows, while probing is asynchronous.
 * Keep the last known probe for a surviving row so switching sections does not
 * briefly repaint it as "0 tools" before the daemon's cached probe returns.
 */
function preserveMcpProbes(items: TeamMcpItem[], previousItems: TeamMcpItem[]): TeamMcpItem[] {
  const previousById = new Map(previousItems.map((item) => [item.id, item]))
  return items.map((item) => {
    const previous = previousById.get(item.id)
    if (!previous) return item
    return {
      ...item,
      probeStatus: previous.probeStatus,
      tools: previous.tools,
      error: previous.error,
    }
  })
}

/**
 * Keep Cloud catalog identity separate from workspace-owned configuration.
 * A same-name local override still runs with workspace precedence, but it must
 * never make an uninstalled team row look installed or become deletion fodder
 * for a team uninstall.
 */
export function planMcpItems(
  catalog: TeamMcpServer[],
  daemonConfig: Record<string, DaemonMcpServerConfig>,
): TeamMcpItem[] {
  const items: TeamMcpItem[] = []
  const catalogNames = new Set(catalog.map((entry) => entry.name))

  for (const entry of catalog) {
    const live = daemonConfig[entry.name]
    const installed = live?.source === 'team'
    items.push({
      id: entry.name,
      name: entry.name,
      config: installed ? live : catalogToDaemonConfig(entry),
      probeStatus: 'unknown',
      tools: [],
      error: null,
      kind: installed ? 'team-installed' : 'team-available',
      catalog: entry,
      // The catalog is fetched with the desktop user's token, while install
      // mutations target the daemon actor. Only the daemon's live merged config
      // can answer whether this machine will actually run the server.
      installed,
    })
  }

  // Daemon-only rows: built-ins, legacy team entries, workspace custom not in
  // the catalog, plus independently selectable workspace overrides on catalog
  // collisions. Built-ins used to be filtered out here and lived only in the
  // (since removed) Settings MCP page — this panel is now the one MCP surface,
  // so they show as a read-only kind of their own.
  for (const [name, cfg] of Object.entries(daemonConfig)) {
    const collides = catalogNames.has(name)
    if (collides && cfg.source === 'team') continue
    const kind: TeamMcpKind =
      cfg.source === 'inherent' ? 'builtin' : cfg.source !== 'team' ? 'personal' : 'team-installed'
    items.push({
      id: collides ? `${kind === 'builtin' ? 'builtin' : 'personal'}:${name}` : name,
      name,
      config: cfg,
      probeStatus: 'unknown',
      tools: [],
      error: null,
      kind,
      catalog: null,
      installed: true,
    })
  }

  return items.sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id))
}

/**
 * A daemon probe describes the server that actually wins workspace resolution.
 * When a workspace override shadows a same-name catalog entry, attaching that
 * probe to both rows would make the dormant team definition look connected.
 */
export function applyMcpProbes(
  items: TeamMcpItem[],
  probes: Record<string, DaemonMcpServerProbeResult>,
): TeamMcpItem[] {
  const locallyOverridden = new Set(
    items
      .filter((item) => item.kind === 'personal' || item.kind === 'builtin')
      .map((item) => item.name),
  )

  return items.map((item) => {
    if (
      item.kind !== 'personal' &&
      item.kind !== 'builtin' &&
      locallyOverridden.has(item.name)
    )
      return item
    const probe = probes[item.name]
    return probe
      ? { ...item, probeStatus: probe.probe_status, tools: probe.tools, error: probe.error }
      : item
  })
}

async function listTeamMcp(
  wsPath: string | null,
  teamId: string | null,
  previousItems: TeamMcpItem[] = [],
  actorId?: string,
): Promise<TeamMcpItem[]> {
  if (teamId && actorId) {
    const [catalog, result] = await Promise.all([
      getBackend().teamMcp.listTeamMcpServers(teamId).catch(() => []),
      manageAgent({
        teamId,
        actorId,
        scope: 'mcp:list',
        kind: AgentCapabilityKind.AGENT_MCP,
        action: AgentCapabilityAction.LIST_INVENTORY,
      }),
    ])
    const actual = Object.fromEntries(
      result.mcpServers.map((item) => [item.id, {
        type: item.transport === 'http' ? 'remote' : 'local',
        source: item.source === 'team' ? 'team' : item.source === 'builtin' ? 'inherent' : 'workspace',
        enabled: item.configStatus === 'installed',
        ...(item.transport === 'http'
          ? { url: item.commandOrUrl }
          : { command: item.commandOrUrl ? item.commandOrUrl.split(' ') : [] }),
        environment: Object.fromEntries(item.configuredEnvKeys.map((key) => [key, ''])),
        headers: Object.fromEntries(item.configuredHeaderKeys.map((key) => [key, ''])),
      } satisfies DaemonMcpServerConfig]),
    )
    // NOT filtered to installed rows. `planMcpItems` marks a catalog entry the
    // Agent has not installed as `team-available`, and those rows are the only
    // place the install action is reachable from — dropping them made the whole
    // `mcp:install` path (scope, RPC action, daemon handler) unreachable.
    return mergeTeamMcpCatalogAndDaemon(catalog, actual, previousItems)
  }
  if (!actorId || !wsPath) return []
  const wid = encodeWorkspaceId(wsPath)
  const daemonConfig = await getDaemonMcp(wid).catch(() => ({}) as Record<string, DaemonMcpServerConfig>)

  let catalog: TeamMcpServer[] = []
  if (teamId) {
    catalog = await getBackend()
      .teamMcp.listTeamMcpServers(teamId)
      // A catalog fetch failure must not blank the servers already running —
      // fall back to the daemon's view rather than showing an empty team.
      .catch(() => [])
  }
  return mergeTeamMcpCatalogAndDaemon(catalog, daemonConfig, previousItems)
}

/**
 * Whether cutting a new team version should also end the marketplace
 * subscription.
 *
 * Publishing off local edits forks this skill from the marketplace copy it was
 * adopted from. Staying subscribed lets the server's lazy align project the
 * next upstream release straight over the team's own — the team's edits vanish
 * on someone else's schedule, with nothing on screen that said it was coming.
 *
 * Deliberately one-way and automatic: there is no UI asking "keep following?",
 * because the answer is already implied by having published. Re-subscribing is
 * a re-adopt, not a toggle.
 */
export function shouldDetachFromMarketplace(
  item: Pick<TeamSkillItem, 'marketplaceOrigin' | 'upstreamSubscribed'>,
): boolean {
  return item.marketplaceOrigin === 'marketplace' && item.upstreamSubscribed === true
}

/** Raised by the Rust installer instead of overwriting a locally edited pack. */
const DIRTY_CONFLICT_ERROR = 'team_skill_dirty_conflict'

/**
 * A contract string, not a message — the UI has to recognise it to show the
 * conflict flow rather than surfacing "team_skill_dirty_conflict" in a toast.
 */
export function isSkillDirtyConflict(e: unknown): boolean {
  return String(e instanceof Error ? e.message : e).includes(DIRTY_CONFLICT_ERROR)
}

const isDirtyConflict = isSkillDirtyConflict

/** Cloud API 409 when another member published while this draft was open. */
export class StaleTeamSkillPublishError extends Error {
  constructor(readonly slug: string) {
    super('stale_team_skill_base')
    this.name = 'StaleTeamSkillPublishError'
  }
}

/** Draft is behind the team registry — must rebase, fork, or discard before publishing. */
export class StaleDirtySkillPublishError extends Error {
  constructor(readonly slug: string) {
    super('stale_dirty_draft')
    this.name = 'StaleDirtySkillPublishError'
  }
}

/** Local files changed after the publish preview was taken. */
export class PreviewDigestMismatchError extends Error {
  constructor() {
    super('preview_digest_mismatch')
    this.name = 'PreviewDigestMismatchError'
  }
}

function isStaleTeamSkillPublish(e: unknown): boolean {
  if (e instanceof StaleTeamSkillPublishError) return true
  if (e && typeof e === 'object' && 'code' in e) {
    return (e as { code?: string }).code === 'stale_team_skill_base'
  }
  return String(e instanceof Error ? e.message : e).includes('stale_team_skill_base')
}

/** The team registry already has this name. Raised before any upload happens. */
export class SkillSlugTakenError extends Error {
  constructor(readonly slug: string) {
    super(`${slug} already exists in the team registry`)
    this.name = 'SkillSlugTakenError'
  }
}

/**
 * The registry has the skill, but it never landed on this Agent.
 *
 * Nothing is rolled back: deleting a registry row takes a team admin, and most
 * people sharing a skill are not one. The skill stays personal here, and the
 * same share again finishes the install instead of colliding with its own name
 * (see `isResumableShare`).
 */
export class SkillShareIncompleteError extends Error {
  constructor(
    readonly slug: string,
    readonly cause: unknown,
  ) {
    super(cause instanceof Error ? cause.message : String(cause))
    this.name = 'SkillShareIncompleteError'
  }
}

function isSlugConflict(e: unknown): boolean {
  return e instanceof CloudApiError && e.status === 409
}

/**
 * The local edits were moved aside, but the clean copy did not land.
 *
 * Carries the backup path because that is the whole difference between a
 * recoverable failure and a silent loss: without it the UI has a red toast and
 * no way to offer the undo, while the user's work sits in a hidden directory
 * they will never find. The reconcile tick puts the team's copy back on its
 * own, so this is the only part that needs a person.
 */
export class SkillDiscardIncompleteError extends Error {
  constructor(
    readonly trashedPath: string,
    readonly cause: unknown,
  ) {
    super(cause instanceof Error ? cause.message : String(cause))
    this.name = 'SkillDiscardIncompleteError'
  }
}

/** Disk is already right; OpenCode cache refresh did not register. */
export class SkillRuntimeRefreshError extends Error {
  constructor(message = 'skill_runtime_refresh_failed') {
    super(message)
    this.name = 'SkillRuntimeRefreshError'
  }
}

export type SkillMutationAction =
  | 'install'
  | 'uninstall'
  | 'delete-personal'
  | 'delete-team'
  | 'restore'
  | 'revert'
  | 'discard'
  | 'keep-archived'

/** Business mutation succeeded; this machine's OpenCode cache did not refresh. */
export class SkillMutationRefreshError extends Error {
  constructor(
    readonly action: SkillMutationAction,
    readonly slug: string,
    cause?: unknown,
  ) {
    super(cause instanceof Error ? cause.message : String(cause ?? 'skill_runtime_refresh_failed'))
    this.name = 'SkillMutationRefreshError'
  }
}

/** Cloud publish succeeded; this machine's OpenCode cache did not refresh. */
export class SkillPublishedRefreshError extends Error {
  constructor(readonly version: number) {
    super(`skill_published_refresh_failed:${version}`)
    this.name = 'SkillPublishedRefreshError'
  }
}

async function refreshLocalSkillsRuntime(): Promise<void> {
  if (!isTauri()) return
  const wsPath = await workspacePath()
  if (!wsPath) throw new SkillRuntimeRefreshError('no workspace')
  try {
    await notifyDaemonSkillsChanged(encodeWorkspaceId(wsPath))
  } catch (e) {
    throw new SkillRuntimeRefreshError(e instanceof Error ? e.message : String(e))
  }
}

async function refreshAfterMutation(action: SkillMutationAction, slug: string): Promise<void> {
  try {
    await refreshLocalSkillsRuntime()
  } catch (cause) {
    throw new SkillMutationRefreshError(action, slug, cause)
  }
}

/**
 * Download one version and lay it down.
 *
 * Split out of `installSkill` because the reconcile loop needs these steps
 * without the half that records a choice on the server: auto-follow is not a
 * new decision, it is carrying out the one the user already made.
 */
async function materializeSkill(
  teamId: string,
  slug: string,
  version: number,
  opts: { force?: boolean; archiveUnmanaged?: boolean } = {},
): Promise<{ archivedPath?: string }> {
  const backend = getBackend()
  const wsPath = await workspacePath()
  const detail = await backend.teamSkills.getTeamSkill(teamId, slug)
  const { url } = await backend.teamSkills.resolveDownload(teamId, slug, version)
  // Download URLs are storage-presigned (S3/MinIO/Supabase). Passing a Bearer
  // JWT makes MinIO answer 400 "multiple authentication types" and is what
  // made marketplace auto-follow stuck on "Update failed — retry".
  await ensureAgentsSkillsPaths(wsPath)
  const result = await invoke<{ archivedPath?: string }>('team_skill_install', {
    request: {
      workspacePath: wsPath,
      slug,
      teamId,
      downloadUrl: url,
      accessToken: null,
      version,
      owner: detail.ownerActorId,
      category: detail.category,
      summary: detail.summary,
      whenToUse: detail.whenToUse,
      whenNotToUse: detail.whenNotToUse,
      requires: detail.requires,
      isGlobal: true,
      force: opts.force ?? false,
      archiveUnmanaged: opts.archiveUnmanaged ?? false,
    },
  })
  return result ?? {}
}

async function inspectSkill(
  slug: string,
  expectedVersion: number | null,
  teamId: string,
  registryLatestVersion?: number | null,
): Promise<SkillLocalState> {
  return invoke<SkillLocalState>('team_skill_inspect', {
    slug,
    expectedVersion,
    teamId,
    registryLatestVersion: registryLatestVersion ?? null,
  })
}

async function listInstalledPacks(): Promise<OnDiskSkill[]> {
  return invoke<OnDiskSkill[]>('team_skill_list_installed')
}

function knownSkillSlugs(listed: OnDiskSkill[], desired: TeamSkill[]): Set<string> {
  return new Set<string>([
    ...listed.map((p) => p.slug),
    ...desired.filter((s) => s.installed).map((s) => s.slug),
  ])
}

async function collectSkillLocalStates(
  known: Set<string>,
  desired: TeamSkill[],
  teamId: string,
): Promise<{ states: Record<string, SkillLocalState>; blocked: Set<string> }> {
  const states: Record<string, SkillLocalState> = {}
  const blocked = new Set<string>()
  for (const slug of known) {
    const row = desired.find((s) => s.slug === slug)
    const state = await inspectSkill(
      slug,
      row?.installedVersion ?? null,
      teamId,
      row?.latestVersion ?? null,
    ).catch(() => null)
    if (!state) continue
    states[slug] = state
    // A local edit needs a decision; another registry's pack is not ours to
    // touch at all. Both mean "auto-follow stops here".
    if (state.state === 'dirty' || state.state === 'stale_dirty' || state.state === 'foreign') {
      blocked.add(slug)
    }
  }
  return { states, blocked }
}

/** Render a catalog row in the daemon's config shape so one detail view serves both. */
function catalogToDaemonConfig(entry: TeamMcpServer): DaemonMcpServerConfig {
  const base = {
    source: 'team' as const,
    enabled: true,
    environment: entry.env ?? {},
  }
  return entry.transport === 'remote'
    ? ({ ...base, type: 'remote', url: entry.url ?? undefined, headers: entry.headers ?? {} } as DaemonMcpServerConfig)
    : ({
        ...base,
        type: 'local',
        command: [entry.command ?? '', ...(entry.args ?? [])].filter(Boolean),
        headers: {},
      } as DaemonMcpServerConfig)
}

/**
 * Form input → the daemon's workspace-map entry shape. `prev` keeps fields the
 * form does not own (source, enabled, timeout, unknown extras) so editing a
 * built-in preserves its `source: 'inherent'` identity, and re-saving never
 * silently re-enables a disabled server. Fields of the OTHER transport are
 * cleared explicitly — a local→remote switch must not leave a stale command.
 */
function writeToDaemonConfig(
  input: TeamMcpServerWrite,
  prev?: DaemonMcpServerConfig,
): DaemonMcpServerConfig {
  const base: DaemonMcpServerConfig = {
    ...(prev ?? {}),
    enabled: prev?.enabled ?? true,
    environment: input.env ?? {},
  }
  if (input.transport === 'remote') {
    return {
      ...base,
      type: 'remote',
      url: input.url ?? undefined,
      headers: input.headers ?? {},
      command: undefined,
    }
  }
  return {
    ...base,
    type: 'local',
    command: [input.command ?? '', ...(input.args ?? [])].filter(Boolean),
    url: undefined,
    headers: {},
  }
}

function daemonConfigToCatalogWrite(
  name: string,
  cfg: DaemonMcpServerConfig,
): TeamMcpServerWrite {
  const env =
    cfg.environment && Object.keys(cfg.environment).length ? cfg.environment : null
  if (cfg.type === 'remote' || (Boolean(cfg.url) && cfg.type !== 'local')) {
    return {
      name,
      transport: 'remote',
      url: cfg.url ?? null,
      headers: cfg.headers ?? null,
      env,
      command: null,
      args: null,
    }
  }
  const parts = (cfg.command ?? []).filter(Boolean)
  return {
    name,
    transport: 'local',
    command: parts[0] ?? '',
    args: parts.slice(1),
    url: null,
    headers: null,
    env,
  }
}

/**
 * Section loads currently running, keyed by what they would fetch.
 *
 * Opening a section used to start the same forced load twice in the same
 * tick: the nav row's click handler and the list column's `[section]` effect
 * each called `loadSection(section, { force: true })`. Neither can simply drop
 * its call — the list column is not mounted in a narrow window or while the
 * content column is full width, and a re-click on the active row changes no
 * section, so no effect fires. For skills each load is a registry fetch, an
 * Agent inventory RPC, a daemon skill scan and then a per-skill inspect, so the
 * pair doubled all of it on every visit.
 *
 * Callers that pass `coalesce` join a matching load in flight. Callers that do
 * not (every refresh after a mutation) always start their own, so a load that
 * began before an install or delete is never handed back as its result.
 */
const inflightLoads = new Map<string, Promise<void>>()

function sectionLoadKey(
  section: TeamShareSection,
  withTools: boolean,
  subjectActorId: string | null,
): string {
  return [section, withTools ? 'tools' : '', currentTeamId() ?? '', subjectActorId ?? ''].join('|')
}

export const useTeamShareBrowserStore = create<TeamShareBrowserState>((set, get) => ({
  skills: emptySection<TeamSkillItem>(),
  skillRegistry: [],
  mcp: emptySection<TeamMcpItem>(),
  packs: emptySection<CapabilityPack>(),
  knowledge: emptySection<TeamKnowledgeItem>(),
  envCount: 0,
  syncRoot: null,
  subjectActorId: null,
  detailTarget: null,
  skillLocalState: {},
  skillSyncErrors: {},
  skillArchived: {},
  skillRetired: {},
  draftRecoveryRevision: 0,

  counts: () => {
    const s = get()
    return {
      skills: s.skills.items.length,
      mcp: s.mcp.items.length,
      env: s.envCount,
      knowledge: s.knowledge.items.length,
      packs: s.packs.items.length,
    }
  },

  select: (section, id) => {
    if (section === 'knowledge') return // documents are plain file tabs
    if (!id) {
      // Only clear/replace a detail owned by this section. Deselecting a skill
      // falls back to the marketplace instead of blanking the main column.
      if (teamShareSectionForTarget(get().detailTarget) !== section) return
      if (section === 'skills') {
        set({ detailTarget: { kind: 'marketplace' } })
        return
      }
      if (section === 'packs') {
        set({ detailTarget: { kind: 'pack-catalog' } })
        return
      }
      set({ detailTarget: null })
      return
    }
    set({
      detailTarget:
        section === 'mcp'
          ? { kind: 'mcp', name: id }
          : section === 'env'
            ? { kind: 'env', keyId: id }
            : section === 'packs'
              ? { kind: 'pack', slug: id }
              : { kind: 'skill', id },
    })
  },

  selectSkillFile: (id, rel) => {
    set({ detailTarget: { kind: 'skill-file', id, rel } })
  },

  closeSkillFiles: (id, rel) => {
    const detail = get().detailTarget
    if (
      detail?.kind === 'skill-file' &&
      detail.id === id &&
      (detail.rel === rel || detail.rel.startsWith(`${rel}/`))
    ) {
      set({ detailTarget: null })
    }
    // Clean up tabs persisted by older builds.
    closeTeamShareTabs((target) => {
      const t = decodeTeamShareTarget(target)
      if (t?.kind !== 'skill-file' || t.id !== id) return false
      return t.rel === rel || t.rel.startsWith(`${rel}/`)
    })
  },

  setCreating: (section) => {
    if (section === 'packs') {
      set({ detailTarget: { kind: 'pack-create' } })
      return
    }
    if (section !== 'mcp' && section !== 'env') return
    set({ detailTarget: { kind: 'create', section } })
  },

  clearDetail: () => set({ detailTarget: null }),

  openDetail: (target) => set({ detailTarget: target }),

  adoptMarketplaceSkill: async (marketplaceSlug, opts = {}) => {
    const teamId = useCurrentTeamStore.getState().team?.id
    if (!teamId) throw new Error('no team')
    const backend = getBackend()
    await backend.marketplace.adoptTeamSkill(teamId, {
      marketplaceSlug,
      slug: opts.slug,
    })
    // Stay on the marketplace list (or whatever pane is open). MarketplacePane
    // refreshes its own catalog after adopt; jumping to skill detail felt like
    // the main column "navigated away" from Add to team.
    await get().loadSection('skills', { force: true })
  },

  detachMarketplaceSkill: async (slug) => {
    const teamId = useCurrentTeamStore.getState().team?.id
    if (!teamId) throw new Error('no team')
    await getBackend().marketplace.detachTeamSkill(teamId, slug)
    await get().loadSection('skills', { force: true })
  },

  resubscribeMarketplaceSkill: async (slug) => {
    const teamId = useCurrentTeamStore.getState().team?.id
    if (!teamId) throw new Error('no team')
    await getBackend().marketplace.resubscribeTeamSkill(teamId, slug)
    await get().reconcileSkills().catch(() => {})
    await get().loadSection('skills', { force: true })
    window.dispatchEvent(new CustomEvent(SKILLS_CHANGED_EVENT))
  },

  setSubjectActor: async (actorId) => {
    if (get().subjectActorId === actorId) return
    // The marketplace is the Skills column's browse view, not a row that
    // belongs to the previous agent. Selecting an agent — including the
    // default on entry — has to leave it open so the store icon still shows
    // the catalog. A skill detail does belong to the previous agent.
    const detail = get().detailTarget
    set({
      subjectActorId: actorId,
      detailTarget:
        isSkillsMarketplaceDetail(detail) || detail?.kind === 'pack-catalog' ? detail : null,
    })
    await Promise.all([
      get().loadSection('skills', { force: true }),
      // Probe after the actor is known. Opening MCP fires withTools while
      // subjectActorId is still null, so loadMcpTools no-ops; this reload is
      // what actually fills tool counts. Without it the list stays at "Idle · 0".
      get().loadSection('mcp', { force: true, withTools: true }),
    ])
  },

  installSkill: async (slug) => {
    const teamId = currentTeamId()
    if (!teamId) throw new Error('no current team')
    const subjectActorId = get().subjectActorId
    if (!subjectActorId) throw new Error(i18n.t('teamShare.selectAgentFirst', 'Select an Agent first'))
    requireAgentOnline(subjectActorId)

    const listed = get().skills.items.find((s) => s.slug === slug && s.origin === 'registry')
    const catalog = listed
      ? null
      : (await getBackend().teamSkills.listTeamSkills(teamId, { actorId: subjectActorId }))
          .find((item) => item.slug === slug)
    if (!listed && !catalog) throw new Error(`${slug} is not a registry skill`)
    const version = listed?.latestVersion ?? catalog?.latestVersion ?? 1
    await manageAgent({
      teamId,
      actorId: subjectActorId,
      scope: 'skills:install',
      kind: AgentCapabilityKind.AGENT_SKILL,
      action: AgentCapabilityAction.INSTALL_TEAM_ITEM,
      itemId: slug,
      version,
      timeoutMs: AGENT_MUTATION_TIMEOUT_MS,
    })
    // The RPC reconciles into the daemon's cloud root; the skills pane reads
    // paths from `~/.agents/skills` via auto-follow. Materialize here so the
    // folder tree is populated in the same action instead of on the next tick
    // (or only after restart).
    await get().reconcileSkills().catch(() => {})
    await get().loadSection('skills', { force: true })
    await refreshAfterMutation('install', slug)
  },

  uninstallSkill: async (slug) => {
    const teamId = currentTeamId()
    if (!teamId) throw new Error('no current team')
    const subjectActorId = get().subjectActorId
    if (!subjectActorId) throw new Error(i18n.t('teamShare.selectAgentFirst', 'Select an Agent first'))
    requireAgentOnline(subjectActorId)
    await manageAgent({
      teamId,
      actorId: subjectActorId,
      scope: 'skills:uninstall',
      kind: AgentCapabilityKind.AGENT_SKILL,
      action: AgentCapabilityAction.UNINSTALL_TEAM_ITEM,
      itemId: slug,
      timeoutMs: AGENT_MUTATION_TIMEOUT_MS,
    })
    closeSkillTabs(slug)
    await get().loadSection('skills', { force: true })
    await refreshAfterMutation('uninstall', slug)
  },

  deletePersonalSkill: async (slug) => {
    const teamId = currentTeamId()
    if (!teamId) throw new Error('no current team')
    const subjectActorId = get().subjectActorId
    if (!subjectActorId) throw new Error(i18n.t('teamShare.selectAgentFirst', 'Select an Agent first'))
    requireAgentOnline(subjectActorId)
    const skill = get().skills.items.find((s) => s.slug === slug)
    if (!skill || skill.kind !== 'personal') {
      throw new Error(`${slug} is not a personal skill`)
    }
    await manageAgent({
      teamId,
      actorId: subjectActorId,
      scope: 'skills:remove-personal',
      kind: AgentCapabilityKind.AGENT_SKILL,
      action: AgentCapabilityAction.REMOVE_PERSONAL_SKILL,
      itemId: skill.id.startsWith('personal:') ? skill.id : `personal:${skill.slug}`,
      timeoutMs: AGENT_MUTATION_TIMEOUT_MS,
    })

    closeSkillTabs(slug)
    await get().loadSection('skills', { force: true })
    window.dispatchEvent(new CustomEvent(SKILLS_CHANGED_EVENT))
    await refreshAfterMutation('delete-personal', slug)
  },

  deleteTeamSkill: async (slug) => {
    const teamId = currentTeamId()
    if (!teamId) throw new Error('no current team')
    const skill = get().skills.items.find((s) => s.origin === 'registry' && s.slug === slug)
    if (!skill) throw new Error(`${slug} is not a team skill`)

    await getBackend().teamSkills.deleteTeamSkill(teamId, slug)
    selfDeleted.add(slug)

    // The registry row is what auto-follow reconciles against, so removing it
    // is the whole delete: this tick takes the pack off this machine, and every
    // other member's next tick does the same for theirs. Failures here are the
    // reconcile's to retry — the delete itself already happened, and reporting
    // it as failed would invite a second delete of a skill that is gone.
    await get().reconcileSkills().catch(() => {})

    closeSkillTabs(slug)
    await get().loadSection('skills', { force: true })
    window.dispatchEvent(new CustomEvent(SKILLS_CHANGED_EVENT))
    await refreshAfterMutation('delete-team', slug)
  },

  deprecateTeamSkill: async (slug, supersededBy = null) => {
    const teamId = currentTeamId()
    if (!teamId) throw new Error('no current team')
    const skill = get().skills.items.find((s) => s.origin === 'registry' && s.slug === slug)
    if (!skill) throw new Error(`${slug} is not a team skill`)

    await getBackend().teamSkills.updateTeamSkill(teamId, slug, {
      status: 'deprecated',
      supersededBy,
    })
    await get().loadSection('skills', { force: true })
    window.dispatchEvent(new CustomEvent(SKILLS_CHANGED_EVENT))
  },

  restoreTeamSkill: async (slug) => {
    const teamId = currentTeamId()
    if (!teamId) throw new Error('no current team')
    const skill = get().skills.items.find((s) => s.origin === 'registry' && s.slug === slug)
    if (!skill) throw new Error(`${slug} is not a team skill`)

    await getBackend().teamSkills.updateTeamSkill(teamId, slug, {
      status: 'published',
      supersededBy: null,
    })
    await get().loadSection('skills', { force: true })
    window.dispatchEvent(new CustomEvent(SKILLS_CHANGED_EVENT))
  },

  retrySkillsRuntimeRefresh: async () => {
    await refreshLocalSkillsRuntime()
  },

  installMcp: async (name) => {
    const teamId = currentTeamId()
    if (!teamId) throw new Error('no current team')
    const actorId = get().subjectActorId
    if (!actorId) throw new Error(i18n.t('teamShare.selectAgentFirst', 'Select an Agent first'))
    requireAgentOnline(actorId)
    await manageAgent({
      teamId,
      actorId,
      scope: 'mcp:install',
      kind: AgentCapabilityKind.AGENT_MCP,
      action: AgentCapabilityAction.INSTALL_TEAM_ITEM,
      itemId: name,
      timeoutMs: AGENT_MUTATION_TIMEOUT_MS,
    })
    await get().loadSection('mcp', { force: true, withTools: true })
  },

  uninstallMcp: async (id) => {
    const teamId = currentTeamId()
    if (!teamId) throw new Error('no current team')
    const item = get().mcp.items.find((candidate) => candidate.id === id)
    if (!item) throw new Error(`mcp server ${id} not found`)
    const actorId = get().subjectActorId
    if (!actorId) throw new Error(i18n.t('teamShare.selectAgentFirst', 'Select an Agent first'))
    requireAgentOnline(actorId)
    if (item.kind === 'personal') throw new Error(
        i18n.t(
          'teamShare.remotePersonalMcpReadOnly',
          'Personal MCP servers on a remote agent are read-only for now',
        ),
      )
    await manageAgent({
      teamId,
      actorId,
      scope: 'mcp:uninstall',
      kind: AgentCapabilityKind.AGENT_MCP,
      action: AgentCapabilityAction.UNINSTALL_TEAM_ITEM,
      itemId: item.name,
      timeoutMs: AGENT_MUTATION_TIMEOUT_MS,
    })
    await get().loadSection('mcp', { force: true, withTools: true })
  },

  createMcp: async (input) => {
    const teamId = currentTeamId()
    if (!teamId) throw new Error('no current team')
    await getBackend().teamMcp.createTeamMcpServer(teamId, input)
    // Deliberately no auto-install: adding to the catalog is not a decision to
    // run the command, not even on the author's own machine.
    await get().loadSection('mcp', { force: true })
  },

  createPersonalMcp: async (input) => {
    const wsPath = await workspacePath()
    if (!wsPath) throw new Error('no workspace open')
    const name = (input.name ?? '').trim()
    if (!name) throw new Error('name is required')
    const wid = encodeWorkspaceId(wsPath)
    const current = await getDaemonMcp(wid)
    if (name in current) throw new Error(`mcp server ${name} already exists in this workspace`)
    await putDaemonMcp(wid, { ...current, [name]: writeToDaemonConfig(input) })
    await get().loadSection('mcp', { force: true, withTools: true })
  },

  updateWorkspaceMcp: async (id, patch) => {
    const item = get().mcp.items.find((candidate) => candidate.id === id)
    if (!item || (item.kind !== 'personal' && item.kind !== 'builtin')) {
      throw new Error(`mcp server ${id} is not editable in this workspace`)
    }
    const wsPath = await workspacePath()
    if (!wsPath) throw new Error('no workspace open')
    const wid = encodeWorkspaceId(wsPath)
    const current = await getDaemonMcp(wid)
    const prev = current[item.name]
    if (!prev) throw new Error(`mcp server ${item.name} not found in this workspace`)
    await putDaemonMcp(wid, { ...current, [item.name]: writeToDaemonConfig(patch, prev) })
    await get().loadSection('mcp', { force: true, withTools: true })
  },

  toggleMcp: async (id, enabled) => {
    const item = get().mcp.items.find((candidate) => candidate.id === id)
    if (!item || (item.kind !== 'personal' && item.kind !== 'builtin')) {
      throw new Error(`mcp server ${id} has no local toggle`)
    }
    const wsPath = await workspacePath()
    if (!wsPath) throw new Error('no workspace open')
    const wid = encodeWorkspaceId(wsPath)
    const current = await getDaemonMcp(wid)
    const prev = current[item.name]
    if (!prev) throw new Error(`mcp server ${item.name} not found in this workspace`)
    await putDaemonMcp(wid, { ...current, [item.name]: { ...prev, enabled } })
    await get().loadSection('mcp', { force: true, withTools: true })
  },

  updateMcp: async (name, patch) => {
    const teamId = currentTeamId()
    if (!teamId) throw new Error('no current team')
    await getBackend().teamMcp.updateTeamMcpServer(teamId, name, patch)
    await reconcileDaemonTeamCloudConfig()
    await get().loadSection('mcp', { force: true, withTools: true })
  },

  sharePersonalMcp: async (id, input) => {
    const teamId = currentTeamId()
    if (!teamId) throw new Error('no current team')
    const item = get().mcp.items.find((candidate) => candidate.id === id)
    if (!item || item.kind !== 'personal') {
      throw new Error(`mcp server ${id} is not a personal server`)
    }
    const name = item.name
    const body: TeamMcpServerWrite = {
      ...daemonConfigToCatalogWrite(name, item.config),
      description: input?.description ?? null,
    }
    await getBackend().teamMcp.createTeamMcpServer(teamId, body)
    await installDaemonTeamMcp(name)
    await get().loadSection('mcp', { force: true, withTools: true })
  },

  deleteMcp: async (name) => {
    const teamId = currentTeamId()
    if (!teamId) throw new Error('no current team')
    await getBackend().teamMcp.deleteTeamMcpServer(teamId, name)
    await reconcileDaemonTeamCloudConfig()
    const detail = get().detailTarget
    if (detail?.kind === 'mcp' && detail.name === name) {
      set({ detailTarget: null })
    }
    closeTeamShareTabs((t) => t === encodeTeamShareTarget({ kind: 'mcp', name }))
    await get().loadSection('mcp', { force: true, withTools: true })
  },

  sharePersonalSkill: async (slug, input) => {
    const teamId = currentTeamId()
    if (!teamId) throw new Error('no current team')
    // The Agent whose disk this pack ends up on. Sharing is only reachable when
    // that Agent is this machine — `localSkillFiles` hands back the files to
    // share from nowhere else — so this is the local daemon's actor.
    const subjectActorId = get().subjectActorId
    const wsPath = await workspacePath()
    const skill = get().skills.items.find((s) => s.slug === slug)
    if (!skill || skill.kind !== 'personal') {
      throw new Error(`${slug} is not a personal skill`)
    }
    if (!skill.dirPath || !skill.filename) {
      throw new Error('personal skill has no directory on disk')
    }
    // skill-loader stores parent dir in dirPath and folder name in filename.
    const sourceDir = `${skill.dirPath}/${skill.filename}`

    // The registry id is the install folder and the SKILL.md name. 整车成本智能表格
    // stays that string. ASCII letters are lowercased so Deploy-Check and
    // deploy-check are one directory on macOS and Windows.
    const normalized = normalizeTeamSkillSlug(input.slug)
    if (normalized.issue) throw new SkillSlugInvalidError(input.slug, normalized.issue)
    const publishedSlug = normalized.slug
    const displayName = teamSkillDisplayName(input.displayName ?? skill.name, publishedSlug)

    // Check the name before anything is uploaded, against the whole registry —
    // not the list on screen, which is this Agent's inventory and leaves out a
    // skill nobody installed here. The server rejects a duplicate slug too, but
    // only after `team_skill_pack_and_upload` has pushed the package, so every
    // retry cost an upload and left an orphaned blob behind. The server check
    // stays as the backstop for a name that appeared since this fetch.
    const backend = getBackend()
    const myActorId = useCurrentTeamStore.getState().currentMember?.id ?? null
    const installedHere = get().skills.items.some((s) => s.kind === 'team-installed' && s.slug === publishedSlug)
    const registry = await backend.teamSkills.listTeamSkills(teamId).catch(() => null)
    const existing = registry?.find((s) => s.slug === publishedSlug) ?? null
    const resume = existing && isResumableShare(existing, myActorId, installedHere) ? existing : null
    if (installedHere || (existing && !resume)) {
      throw new SkillSlugTakenError(publishedSlug)
    }
    if (!registry && takenShareSlugs(get().skillRegistry, get().skills.items, myActorId).has(publishedSlug)) {
      throw new SkillSlugTakenError(publishedSlug)
    }

    // A resumed share installs the v1 an earlier attempt published, so it
    // skips the upload and the publish: both already happened.
    let published: TeamSkill
    if (resume) {
      published = resume
    } else {
      const { getEffectiveServerConfig } = await import('@/lib/config/server-config')
      const { cloudApiUrl } = await getEffectiveServerConfig()
      if (!cloudApiUrl) throw new Error('Cloud API URL is not configured')
      const accessToken = await getFreshAccessToken()
      if (!accessToken) throw new Error('Not signed in')

      const packed = await invoke<{ contentHash: string; size: number }>('team_skill_pack_and_upload', {
        dirPath: sourceDir,
        slug: publishedSlug,
        teamId,
        cloudApiUrl,
        accessToken,
      })

      published = await backend.teamSkills
        .publishTeamSkill(teamId, {
          slug: publishedSlug,
          displayName,
          summary: input.summary,
          category: input.category,
          whenToUse: input.whenToUse,
          whenNotToUse: input.whenNotToUse,
          changelog: input.changelog,
          contentHash: packed.contentHash,
          size: packed.size,
          requires: input.requires ?? null,
        })
        .catch((e) => {
          if (isSlugConflict(e)) throw new SkillSlugTakenError(publishedSlug)
          throw e
        })
    }

    // From here on the name is taken on the server. A failure must say so,
    // because the list still shows the skill as personal and the next share
    // resumes rather than publishing again.
    try {
      // Copy-publish: keep the personal dir; materialise the team install under
      // ~/.agents/skills so OpenCode / Claude / Pi all see the same pack.
      //
      // Metadata comes from the registry row, not the personal item — a
      // personal skill has no owner actor, and passing its `null` here stamps
      // the publisher's own copy without the `owner:` field that every other
      // member's copy gets. The pack would then differ from itself depending on
      // who installed it, and the publisher's conflict diff would show a
      // phantom deleted line they never touched.
      await ensureAgentsSkillsPaths(wsPath)
      await invoke('team_skill_install_from_dir', {
        request: {
          workspacePath: wsPath,
          slug: publishedSlug,
          teamId,
          sourceDir,
          version: 1,
          owner: published.ownerActorId,
          category: published.category,
          summary: published.summary,
          whenToUse: published.whenToUse,
          whenNotToUse: published.whenNotToUse,
          requires: published.requires ?? null,
          isGlobal: true,
        },
      })

      // Against the Agent, not the member. `team_skill_install_from_dir` above
      // put the pack in this machine's skills root, and the machine is an
      // Agent — the daemon's inventory answers "what do I have installed" about
      // its own actor, so a record on the member is one nothing that renders
      // this list ever reads. That is how a freshly shared skill used to
      // disappear from the column the moment it was shared.
      await backend.teamSkills.installTeamSkill(teamId, publishedSlug, {
        version: 1,
        ...(subjectActorId ? { actorId: subjectActorId } : {}),
      })
    } catch (e) {
      await get().loadSection('skills', { force: true }).catch(() => {})
      throw new SkillShareIncompleteError(publishedSlug, e)
    }

    // Retire the original now that the pack exists and the server knows about
    // it. Leaving it produces two files answering to one name, and the pack
    // root ranks below nearly every other skills root — so the copy the author
    // keeps editing is the one that is no longer the team's, while publish and
    // dirty detection read the one they never touch.
    //
    // A publishable id the author deliberately changed keeps both copies.
    // The same id, including a Chinese folder, is one skill, so the personal
    // copy is set aside — otherwise it stays loaded and never receives updates.
    // Only after everything above succeeded, so a failed upload never costs
    // them the original.
    let retiredPath: string | null = null
    if (shouldRetirePersonalOnShare(skill.filename, publishedSlug)) {
      retiredPath = await invoke<string>('team_skill_retire_personal', {
        dirPath: sourceDir,
        slug: publishedSlug,
      }).catch(() => null)
    }

    await get().loadSection('skills', { force: true })
    get().select('skills', publishedSlug)
    return retiredPath
  },

  publishSkillVersion: async (slug, input) => {
    const teamId = currentTeamId()
    if (!teamId) throw new Error('no current team')
    const subjectActorId = get().subjectActorId
    const wsPath = await workspacePath()
    const skill = get().skills.items.find((s) => s.slug === slug)
    if (!skill) throw new Error(`${slug} is not in the registry`)

    const local = get().skillLocalState[slug]
    if (local?.state === 'stale_dirty') {
      throw new StaleDirtySkillPublishError(slug)
    }

    const draftBaseVersion = Number(local?.installedVersion ?? skill.installedVersion ?? 0)
    if (!draftBaseVersion) {
      throw new Error(`${slug} has no installed baseline version to publish from`)
    }

    const { getEffectiveServerConfig } = await import('@/lib/config/server-config')
    const { cloudApiUrl } = await getEffectiveServerConfig()
    if (!cloudApiUrl) throw new Error('Cloud API URL is not configured')
    const accessToken = await getFreshAccessToken()
    if (!accessToken) throw new Error('Not signed in')

    // Publish what is on disk right now, including whatever the author edited
    // locally — that content is the whole reason a new version is being cut.
    const sourceDir = await invoke<string>('team_skill_installed_dir', { slug, teamId })
    const packed = await invoke<{ contentHash: string; size: number }>('team_skill_pack_and_upload', {
      dirPath: sourceDir,
      slug,
      teamId,
      cloudApiUrl,
      accessToken,
      expectedDigest: input.expectedDigest ?? null,
    }).catch((e) => {
      if (String(e instanceof Error ? e.message : e).includes('preview_digest_mismatch')) {
        throw new PreviewDigestMismatchError()
      }
      throw e
    })

    const backend = getBackend()
    const version = await backend.teamSkills.publishTeamSkillVersion(teamId, slug, {
      contentHash: packed.contentHash,
      size: packed.size,
      changelog: input.changelog,
      // CAS against the draft baseline, not the registry headline. When the
      // team moved on while this machine stayed dirty, latestVersion is ahead
      // of the draft base — passing it would let an old draft overwrite vN.
      expectedLatestVersion: draftBaseVersion,
      ...(input.summary !== undefined ? { summary: input.summary } : {}),
      ...(input.category !== undefined ? { category: input.category } : {}),
      ...(input.whenToUse !== undefined ? { whenToUse: input.whenToUse } : {}),
      ...(input.whenNotToUse !== undefined ? { whenNotToUse: input.whenNotToUse } : {}),
      ...(input.requires !== undefined ? { requires: input.requires } : {}),
    }).catch((e) => {
      if (isStaleTeamSkillPublish(e)) throw new StaleTeamSkillPublishError(slug)
      throw e
    })

    // Re-baseline against the version just published. Skipping this leaves the
    // author permanently in conflict with their own release, since the disk
    // still differs from the baseline taken at the previous version.
    // Use the server-returned metadata — it is the canonical snapshot for vN.
    await invoke('team_skill_rebaseline', {
      request: {
        workspacePath: wsPath,
        slug,
        teamId,
        version: version.version,
        owner: skill.ownerActorId,
        category: input.category ?? skill.category,
        summary: version.summary,
        whenToUse: version.whenToUse,
        whenNotToUse: version.whenNotToUse,
        requires: version.requires,
      },
    })
    // Same reason as Share: the pack landed on this Agent's disk, so this Agent
    // is who the install belongs to.
    await backend.teamSkills.installTeamSkill(teamId, slug, {
      version: version.version,
      ...(subjectActorId ? { actorId: subjectActorId } : {}),
    })

    // Publishing a version off local edits forks this skill from the
    // marketplace copy it was adopted from. Staying subscribed would let the
    // server's lazy align project the next upstream release straight over the
    // team's own release — the team's edits would vanish on somebody else's
    // schedule, with nothing on screen that said it was coming. Detaching is
    // the honest end state: the team owns this skill now.
    //
    // Best-effort: the version is already published and installed. Failing the
    // whole publish over the bookkeeping would be a worse outcome than a skill
    // that stays subscribed and can be detached by hand.
    if (shouldDetachFromMarketplace(skill)) {
      await backend.marketplace.detachTeamSkill(teamId, slug).catch(() => {})
    }

    // Rebaseline often leaves disk bytes unchanged, so reconcile will not
    // record a Skills refresh. The OpenCode instance still has the old pack
    // cached and must be told explicitly.
    let refreshError: SkillPublishedRefreshError | null = null
    try {
      await refreshLocalSkillsRuntime()
    } catch {
      refreshError = new SkillPublishedRefreshError(version.version)
    }

    await get().reconcileSkills()
    await get().loadSection('skills', { force: true })
    if (refreshError) throw refreshError
  },

  keepArchivedCopy: async (slug, newSlug) => {
    const path = get().skillArchived[slug]
    if (!path) return
    // Restored under a *different* name on purpose. Putting it back where it
    // was would recreate exactly the state auto-follow just resolved — a
    // directory with no team record at the pack's path — so the next tick would
    // archive it again, forever.
    await invoke('team_skill_restore_trashed', { trashedPath: path, slug: newSlug })
    get().dismissArchived(slug)
    await get().loadSection('skills', { force: true })
    await refreshAfterMutation('keep-archived', slug)
  },

  dismissRetired: (slug) =>
    set((s) => {
      const next = { ...s.skillRetired }
      delete next[slug]
      return { skillRetired: next }
    }),

  dismissArchived: (slug) =>
    set((s) => {
      const next = { ...s.skillArchived }
      delete next[slug]
      return { skillArchived: next }
    }),

  revertSkillVersion: async (slug, version, expectedLatestVersion) => {
    const teamId = currentTeamId()
    if (!teamId) throw new Error('no current team')
    await getBackend()
      .teamSkills.revertTeamSkillVersion(teamId, slug, version, { expectedLatestVersion })
      .catch((e) => {
        if (isStaleTeamSkillPublish(e)) throw new StaleTeamSkillPublishError(slug)
        throw e
      })
    await get().reconcileSkills()
    await get().loadSection('skills', { force: true })
    await refreshAfterMutation('revert', slug)
  },

  reconcileSkills: async () => {
    const teamId = currentTeamId()
    if (!teamId) return
    // Scoped to this *machine's* Agent, not to `subjectActorId`. The disk being
    // reconciled is this device's, so the ledger that describes it is the local
    // daemon's — and reading it from the Agent picker instead would make
    // auto-follow follow whichever Agent the browser pane happens to point at,
    // including somebody else's machine. `getKnownLocalDaemonActorId` is fixed
    // for the device, so the picker cannot switch auto-follow off either, which
    // is what an earlier `subjectActorId` dependency did.
    //
    // Both ledgers are read. Installs made before this was Agent-scoped sit on
    // the member's, so the Agent's set is the authority on what to install and
    // what version to write back, while removal is held to what *neither*
    // ledger asks for. Planning removal off the Agent's set alone would empty a
    // machine's team packs on the first tick after the switch.
    const backend = getBackend()
    const localAgentId = getKnownLocalDaemonActorId()
    let desired
    let memberDesired
    let listed: OnDiskSkill[]
    try {
      ;[memberDesired, desired, listed] = await Promise.all([
        backend.teamSkills.listTeamSkills(teamId),
        localAgentId
          ? backend.teamSkills.listTeamSkills(teamId, { actorId: localAgentId })
          : backend.teamSkills.listTeamSkills(teamId),
        listInstalledPacks(),
      ])
    } catch (e) {
      // Offline, or the registry is unreachable. Leave disk exactly as it is —
      // a failed fetch must never be read as "the team removed everything".
      // Auth is the exception: the next tick will fail the same way, so the
      // caller has to surface an expired session instead of looking idle.
      if (isCloudAuthError(e)) throw e
      return
    }
    // Only ever holds removal back — see `planReconcile`.
    const stillWantedByMember = new Set(
      memberDesired.filter((s) => s.installed).map((s) => s.slug),
    )

    const errors: Record<string, string> = {}
    const archived: Record<string, string> = { ...get().skillArchived }
    const known = knownSkillSlugs(listed, desired)
    const { states, blocked } = await collectSkillLocalStates(known, desired, teamId)

    // Re-read the disk after inspection rather than reusing the listing above.
    // Inspecting a pack that predates manifests *adopts* it — writes the origin
    // record that makes it visible to `team_skill_list_installed` in the first
    // place — so the pre-inspection listing says "not installed" for exactly
    // the packs most likely to hold a user's untracked edits. Planning from it
    // queues them for a fresh install, and the tick overwrites edits it was
    // never able to see.
    const onDisk = await listInstalledPacks().catch(() => listed)
    const plan = planReconcile(desired, onDisk, blocked, teamId, stillWantedByMember)
    let diskChanged = false

    for (const { slug, version } of plan.install) {
      const row = desired.find((s) => s.slug === slug)
      try {
        const { archivedPath } = await materializeSkill(teamId, slug, version, {
          archiveUnmanaged: true,
        })
        if (archivedPath) archived[slug] = archivedPath
        states[slug] = await inspectSkill(slug, version, teamId, row?.latestVersion ?? null)
        delete errors[slug]
        diskChanged = true
      } catch (e) {
        // A pack that turned dirty between the inspect and the install; the
        // backstop in the installer caught it.
        if (isDirtyConflict(e)) {
          const state = await inspectSkill(slug, version, teamId, row?.latestVersion ?? null).catch(() => null)
          if (state) states[slug] = state
          continue
        }
        // Anything else is a sync that is not going to fix itself by being
        // retried silently forever — a signed URL the storage layer now
        // refuses, a package that 404s. Removing the update button removed the
        // only place these surfaced, so they are recorded and shown in the
        // detail pane instead of leaving the member on a retired version with
        // a permanent "updating…" and no way to know why.
        errors[slug] = e instanceof Error ? e.message : String(e)
      }
    }

    const uninstalled = new Set<string>()
    for (const slug of plan.remove) {
      try {
        await invoke('team_skill_uninstall', {
          workspacePath: await workspacePath(),
          slug,
          isGlobal: true,
        })
        uninstalled.add(slug)
        delete states[slug]
        delete errors[slug]
        diskChanged = true
      } catch {
        // Retried next tick.
      }
    }

    // Which of those removals were the team deleting a skill, rather than this
    // member uninstalling one. Recorded per slug so the UI can say what became
    // of the pack — otherwise a skill somebody else deleted simply stops
    // existing here, with the row first re-labelling itself "personal" (the
    // agent inventory reports any unclaimed directory that way) and then
    // vanishing on this tick.
    const retired = { ...get().skillRetired }
    for (const slug of retiredSlugs(desired, onDisk, teamId)) {
      // Whoever pressed delete already got told. They still hear about `kept`:
      // that one is about *their* edited copy surviving, which the delete
      // confirmation does not cover.
      const bySelf = selfDeleted.delete(slug)
      if (blocked.has(slug) && !archived[slug]) {
        try {
          const trashedPath = await invoke<string>('team_skill_discard_local', { slug, teamId })
          archived[slug] = trashedPath
          delete states[slug]
          diskChanged = true
          retired[slug] = 'kept'
        } catch {
          retired[slug] = 'kept'
        }
        continue
      }
      if (uninstalled.has(slug)) {
        if (!bySelf) retired[slug] = 'removed'
      } else if (blocked.has(slug)) {
        retired[slug] = 'kept'
      }
    }

    const settled: OnDiskSkill[] = Object.entries(states).map(([slug, s]) => ({
      slug,
      version: s.installedVersion,
      teamId,
    }))
    for (const { slug, version } of planVersionWriteback(desired, settled)) {
      try {
        // Against the same Agent whose desired set drove this tick; writing the
        // member's row here would leave the Agent's forever behind and every
        // pack permanently "updating…".
        await backend.teamSkills.installTeamSkill(teamId, slug, {
          version,
          ...(localAgentId ? { actorId: localAgentId } : {}),
        })
      } catch {
        // The disk is already right; only the record is behind, and the next
        // tick recomputes this from fresh server state and tries again.
      }
    }

    set({ skillSyncErrors: errors, skillArchived: archived, skillRetired: retired })

    set({ skillLocalState: states })

    if (diskChanged) {
      await get().loadSection('skills', { force: true }).catch(() => {})
    }
  },

  refreshSkillLocalState: async () => {
    const teamId = currentTeamId()
    if (!teamId || !isTauri()) return
    const backend = getBackend()
    const localAgentId = getKnownLocalDaemonActorId()
    let desired: TeamSkill[]
    let listed: OnDiskSkill[]
    try {
      ;[desired, listed] = await Promise.all([
        localAgentId
          ? backend.teamSkills.listTeamSkills(teamId, { actorId: localAgentId })
          : backend.teamSkills.listTeamSkills(teamId),
        listInstalledPacks(),
      ])
    } catch (e) {
      if (isCloudAuthError(e)) throw e
      return
    }
    const known = knownSkillSlugs(listed, desired)
    const { states } = await collectSkillLocalStates(known, desired, teamId)
    set({ skillLocalState: states })
  },

  discardLocalSkill: async (slug) => {
    const teamId = currentTeamId()
    if (!teamId) throw new Error('no current team')
    const skill = get().skills.items.find((s) => s.slug === slug)
    const local = get().skillLocalState[slug]
    const latest = skill?.latestVersion ?? 1
    const reinstallVersion =
      local?.state === 'stale_dirty' ? latest : Number(local?.installedVersion ?? latest)
    const trashedPath = await invoke<string>('team_skill_discard_local', { slug, teamId })
    try {
      await materializeSkill(teamId, slug, reinstallVersion)
    } catch (e) {
      // Everything up to here already happened: the edits are in the trash and
      // the pack is off the disk. Reporting this as a plain failure would strand
      // the user's work — they get a red toast, no undo, and no idea the bytes
      // still exist. The clean copy comes back on its own next tick; the undo is
      // the part only they can ask for.
      throw new SkillDiscardIncompleteError(trashedPath, e)
    } finally {
      set((s) => ({ draftRecoveryRevision: s.draftRecoveryRevision + 1 }))
      await get().reconcileSkills().catch(() => {})
      await get()
        .loadSection('skills', { force: true })
        .catch(() => {})
    }
    await refreshAfterMutation('discard', slug)
    return trashedPath
  },

  rebaseSkillOnLatest: async (slug) => get().discardLocalSkill(slug),

  restoreDiscardedSkill: async (trashedPath, slug) => {
    const teamId = currentTeamId()
    if (!teamId) throw new Error('no current team')
    await invoke('team_skill_restore_trashed', { trashedPath, slug, teamId })
    set((s) => ({ draftRecoveryRevision: s.draftRecoveryRevision + 1 }))
    await get().reconcileSkills()
    await get().loadSection('skills', { force: true })
    await refreshAfterMutation('restore', slug)
  },

  forkSkill: async (slug, newSlug) => {
    const teamId = currentTeamId()
    if (!teamId) throw new Error('no current team')
    const path = await invoke<string>('team_skill_fork', { slug, newSlug, teamId })
    // The copy is what the user asked for and it is on disk now. Handing the
    // team pack back to auto-follow is cleanup, and cleanup must not be able to
    // fail the whole action: reporting "save failed" after the copy exists sends
    // the user into a retry that can only ever answer "<newSlug> already
    // exists", with no way out but renaming the fork. A discard that did not
    // finish leaves the conflict bar up, which is its own accurate report.
    try {
      await get().discardLocalSkill(slug)
    } catch {
      await get()
        .reconcileSkills()
        .catch(() => {})
    }
    return path
  },

  loadSkillDiff: async (slug) => {
    const teamId = currentTeamId()
    if (!teamId) throw new Error('no current team')
    const local = get().skillLocalState[slug]
    const installedVersion = Number(local?.installedVersion ?? 0)
    if (!installedVersion) return []

    // Rebuild the baseline from the version that is *installed*, and from that
    // version's own metadata snapshot — the current registry row may describe a
    // newer release, and using it would paint the team's changes as the user's.
    const detail = await getBackend().teamSkills.getTeamSkill(teamId, slug)
    const snapshot = detail.versions.find((v) => v.version === installedVersion)
    const { url } = await getBackend().teamSkills.resolveDownload(teamId, slug, installedVersion)
    return invoke<TeamSkillFileDiff[]>('team_skill_diff', {
      request: {
        slug,
        teamId,
        downloadUrl: url,
        accessToken: null,
        version: installedVersion,
        owner: detail.ownerActorId,
        category: detail.category,
        summary: snapshot?.summary ?? detail.summary,
        whenToUse: snapshot?.whenToUse ?? detail.whenToUse,
        whenNotToUse: snapshot?.whenNotToUse ?? detail.whenNotToUse,
        requires: snapshot?.requires ?? detail.requires,
        isGlobal: true,
      },
    })
  },

  loadSkillTeamUpdatesDiff: async (slug, fromVersion, toVersion) => {
    const teamId = currentTeamId()
    if (!teamId) throw new Error('no current team')
    const detail = await getBackend().teamSkills.getTeamSkill(teamId, slug)
    const fromSnapshot = detail.versions.find((v) => v.version === fromVersion)
    const toSnapshot = detail.versions.find((v) => v.version === toVersion)
    const [{ url: fromUrl }, { url: toUrl }] = await Promise.all([
      getBackend().teamSkills.resolveDownload(teamId, slug, fromVersion),
      getBackend().teamSkills.resolveDownload(teamId, slug, toVersion),
    ])
    const base = (snap: typeof fromSnapshot, version: number, url: string) => ({
      slug,
      teamId,
      downloadUrl: url,
      accessToken: null,
      version,
      owner: detail.ownerActorId,
      // Omit category so the zip's own frontmatter wins in stage_installed_pack.
      summary: snap?.summary ?? detail.summary,
      whenToUse: snap?.whenToUse ?? detail.whenToUse,
      whenNotToUse: snap?.whenNotToUse ?? detail.whenNotToUse,
      // `null` on a snapshot is "this version had no requires", not "look at latest".
      requires: snap ? snap.requires : detail.requires,
      isGlobal: true,
    })
    return invoke<TeamSkillFileDiff[]>('team_skill_diff_versions', {
      request: {
        from: base(fromSnapshot, fromVersion, fromUrl),
        to: base(toSnapshot, toVersion, toUrl),
      },
    })
  },

  loadSkillDraftMetadata: async (slug) => {
    const teamId = currentTeamId()
    if (!teamId) throw new Error('no current team')
    return invoke<TeamSkillDraftMetadata>('team_skill_read_draft_metadata', { slug, teamId })
  },

  loadSkillPublishPreview: async (slug) => {
    const teamId = currentTeamId()
    if (!teamId) throw new Error('no current team')
    const dirPath = await invoke<string>('team_skill_installed_dir', { slug, teamId })
    return invoke<TeamSkillPublishPreview>('team_skill_publish_preview', { dirPath })
  },

  listDraftRecoveries: async (slug) => {
    const teamId = currentTeamId()
    if (!teamId) return []
    return invoke<DraftRecoveryRecord[]>('team_skill_list_draft_recoveries', {
      slug,
      teamId,
      limit: 10,
    }).catch(() => [])
  },

  createCapabilityPack: async (input) => {
    const teamId = currentTeamId()
    if (!teamId) throw new Error('no current team')
    const created = await getBackend().capabilityPacks.createCapabilityPack(teamId, input)
    await get().loadSection('packs', { force: true })
    get().select('packs', created.slug)
  },

  updateCapabilityPack: async (slug, patch) => {
    const teamId = currentTeamId()
    if (!teamId) throw new Error('no current team')
    await getBackend().capabilityPacks.updateCapabilityPack(teamId, slug, patch)
    await get().loadSection('packs', { force: true })
  },

  deleteCapabilityPack: async (slug) => {
    const teamId = currentTeamId()
    if (!teamId) throw new Error('no current team')
    await getBackend().capabilityPacks.deleteCapabilityPack(teamId, slug)
    const detail = get().detailTarget
    if (detail?.kind === 'pack' && detail.slug === slug) {
      set({ detailTarget: { kind: 'pack-catalog' } })
    }
    await get().loadSection('packs', { force: true })
  },

  installCapabilityPack: async (slug) => {
    const teamId = currentTeamId()
    if (!teamId) throw new Error('no current team')
    // Packs install only onto this machine. The skills column's agent picker
    // is not on this page, and a remote agent selected there must not block
    // the install or become its target. Ask the local daemon who it is.
    const { getLocalDaemonActorId } = await import('@/lib/daemon/daemon-agent-admin')
    const resolved = await getLocalDaemonActorId()
    if (resolved) noteLocalDaemonActorId(resolved)
    const localActorId = resolved ?? getKnownLocalDaemonActorId()
    if (!localActorId) {
      throw new Error(i18n.t('teamShare.packsNeedLocalAgent', 'This machine’s agent is not ready yet. Start amuxd, then try again.'))
    }
    if (!resolved) requireAgentOnline(localActorId)
    if (slug === JIANYING_PACK_SLUG && !jianyingInstallAllowed(capabilityPackOs())) {
      throw new Error(
        i18n.t(
          'teamShare.packsJianyingPlatform',
          'Install 剪映 on the macOS or Windows computer that runs the 剪映 app.',
        ),
      )
    }
    if (slug === BAIDU_DRIVE_PACK_SLUG && !baiduDriveInstallAllowed(capabilityPackOs())) {
      throw new Error(
        i18n.t(
          'teamShare.packsBaiduDrivePlatform',
          '百度网盘 runs on macOS, Linux, and Windows WSL. Native Windows is not supported.',
        ),
      )
    }
    if (slug === QUARK_PACK_SLUG && !quarkDriveInstallAllowed(capabilityPackOs())) {
      throw new Error(
        i18n.t(
          'teamShare.packsQuarkPlatform',
          '夸克网盘 runs on macOS, Linux, and Windows WSL. Native Windows is not supported.',
        ),
      )
    }
    if (slug === LIBTV_PACK_SLUG && !libtvInstallAllowed(capabilityPackOs())) {
      throw new Error(
        i18n.t(
          'teamShare.packsLibtvPlatform',
          'Install LibTV on a macOS or Linux computer. The official CLI installer does not support Windows.',
        ),
      )
    }
    const listed = get().packs.items.find((pack) => pack.slug === slug)
    const pack = listed ?? (await getBackend().capabilityPacks.getCapabilityPack(teamId, slug))
    // Skills and the CLI land first. The catalog row is what the list calls
    // "installed on this machine", so it is written only after both succeed.
    // A failure leaves the row unset and the member can try again.
    const failures: string[] = []
    for (const skill of pack.skills) {
      try {
        await manageAgent({
          teamId,
          actorId: localActorId,
          scope: 'skills:install',
          kind: AgentCapabilityKind.AGENT_SKILL,
          action: AgentCapabilityAction.INSTALL_TEAM_ITEM,
          itemId: skill.slug,
          version: skill.version,
          timeoutMs: AGENT_MUTATION_TIMEOUT_MS,
        })
      } catch (err) {
        failures.push(`${skill.slug}: ${agentManagementError(err)}`)
      }
    }
    for (const connector of pack.connectors) {
      try {
        await installManagedConnector(connector)
      } catch (err) {
        failures.push(`${connector.key}: ${err instanceof Error ? err.message : String(err)}`)
      }
    }
    if (pack.slug === OPS_MCP_PACK_SLUG) {
      try {
        const names = await ensureOpsMcpCatalog({
          list: () => getBackend().teamMcp.listTeamMcpServers(teamId),
          create: (input) => getBackend().teamMcp.createTeamMcpServer(teamId, input),
        })
        for (const name of names) {
          await manageAgent({
            teamId,
            actorId: localActorId,
            scope: 'mcp:install',
            kind: AgentCapabilityKind.AGENT_MCP,
            action: AgentCapabilityAction.INSTALL_TEAM_ITEM,
            itemId: name,
            timeoutMs: AGENT_MUTATION_TIMEOUT_MS,
          })
        }
      } catch (err) {
        failures.push(`ops-mcp: ${err instanceof Error ? err.message : String(err)}`)
      }
      await get().loadSection('mcp', { force: true }).catch(() => {})
    }
    if (pack.slug === JIANYING_PACK_SLUG) {
      try {
        const names = await ensureJianyingMcpCatalog({
          list: () => getBackend().teamMcp.listTeamMcpServers(teamId),
          create: (input) => getBackend().teamMcp.createTeamMcpServer(teamId, input),
        })
        for (const name of names) {
          await manageAgent({
            teamId,
            actorId: localActorId,
            scope: 'mcp:install',
            kind: AgentCapabilityKind.AGENT_MCP,
            action: AgentCapabilityAction.INSTALL_TEAM_ITEM,
            itemId: name,
            timeoutMs: AGENT_MUTATION_TIMEOUT_MS,
          })
        }
      } catch (err) {
        failures.push(`jianying: ${err instanceof Error ? err.message : String(err)}`)
      }
      await get().loadSection('mcp', { force: true }).catch(() => {})
    }
    if (remoteMcpPackServers(pack.slug)) {
      try {
        const names = await ensureRemoteMcpPackCatalog(pack.slug, {
          list: () => getBackend().teamMcp.listTeamMcpServers(teamId),
          create: (input) => getBackend().teamMcp.createTeamMcpServer(teamId, input),
        })
        for (const name of names ?? []) {
          await manageAgent({
            teamId,
            actorId: localActorId,
            scope: 'mcp:install',
            kind: AgentCapabilityKind.AGENT_MCP,
            action: AgentCapabilityAction.INSTALL_TEAM_ITEM,
            itemId: name,
            timeoutMs: AGENT_MUTATION_TIMEOUT_MS,
          })
        }
      } catch (err) {
        failures.push(`${pack.slug}: ${err instanceof Error ? err.message : String(err)}`)
      }
      await get().loadSection('mcp', { force: true }).catch(() => {})
    }
    if (failures.length) throw new Error(failures.join('\n'))
    await getBackend().capabilityPacks.installCapabilityPack(teamId, slug)
    await get().reconcileSkills().catch(() => {})
    await get().loadSection('skills', { force: true }).catch(() => {})
    await get().loadSection('packs', { force: true })
  },

  uninstallCapabilityPack: async (slug) => {
    const teamId = currentTeamId()
    if (!teamId) throw new Error('no current team')
    const pack = get().packs.items.find((item) => item.slug === slug)
    const keep = new Set(
      get()
        .packs.items.filter((item) => item.installed && item.slug !== slug)
        .flatMap((item) => item.connectors.map((connector) => connector.key)),
    )
    // Drop the CLI before the catalog row. The Uninstall button is shown only
    // while that row exists, so a removal error has to keep the row or the
    // member cannot retry.
    const removals: string[] = []
    for (const connector of pack?.connectors ?? []) {
      if (keep.has(connector.key)) continue
      try {
        await removeManagedConnector(connector.key)
      } catch (err) {
        removals.push(`${connector.key}: ${err instanceof Error ? err.message : String(err)}`)
      }
    }
    if (slug === OPS_MCP_PACK_SLUG) {
      const { getLocalDaemonActorId } = await import('@/lib/daemon/daemon-agent-admin')
      const resolved = await getLocalDaemonActorId()
      if (resolved) noteLocalDaemonActorId(resolved)
      const localActorId = resolved ?? getKnownLocalDaemonActorId()
      if (!localActorId) {
        removals.push('ops-mcp: ' + i18n.t('teamShare.packsNeedLocalAgent', 'This machine’s agent is not ready yet. Start amuxd, then try again.'))
      } else {
        for (const server of OPS_MCP_SERVERS) {
          try {
            await manageAgent({
              teamId,
              actorId: localActorId,
              scope: 'mcp:uninstall',
              kind: AgentCapabilityKind.AGENT_MCP,
              action: AgentCapabilityAction.UNINSTALL_TEAM_ITEM,
              itemId: server.name,
              timeoutMs: AGENT_MUTATION_TIMEOUT_MS,
            })
          } catch (err) {
            removals.push(`${server.name}: ${err instanceof Error ? err.message : String(err)}`)
          }
        }
        await get().loadSection('mcp', { force: true }).catch(() => {})
      }
    }
    if (slug === JIANYING_PACK_SLUG || remoteMcpPackServers(slug)) {
      const { getLocalDaemonActorId } = await import('@/lib/daemon/daemon-agent-admin')
      const resolved = await getLocalDaemonActorId()
      if (resolved) noteLocalDaemonActorId(resolved)
      const localActorId = resolved ?? getKnownLocalDaemonActorId()
      const servers =
        slug === JIANYING_PACK_SLUG
          ? [JIANYING_MCP_SERVER.name]
          : (remoteMcpPackServers(slug) ?? []).map((server) => server.name)
      if (!localActorId) {
        removals.push(
          `${slug}: ` +
            i18n.t('teamShare.packsNeedLocalAgent', 'This machine’s agent is not ready yet. Start amuxd, then try again.'),
        )
      } else {
        for (const name of servers) {
          try {
            await manageAgent({
              teamId,
              actorId: localActorId,
              scope: 'mcp:uninstall',
              kind: AgentCapabilityKind.AGENT_MCP,
              action: AgentCapabilityAction.UNINSTALL_TEAM_ITEM,
              itemId: name,
              timeoutMs: AGENT_MUTATION_TIMEOUT_MS,
            })
          } catch (err) {
            removals.push(`${name}: ${err instanceof Error ? err.message : String(err)}`)
          }
        }
        await get().loadSection('mcp', { force: true }).catch(() => {})
      }
    }
    if (removals.length) throw new Error(removals.join('\n'))
    await getBackend().capabilityPacks.uninstallCapabilityPack(teamId, slug)
    await get().loadSection('packs', { force: true })
  },

  loadSection: (section, opts) => {
    const key = sectionLoadKey(section, Boolean(opts?.withTools), get().subjectActorId)
    if (opts?.coalesce) {
      const pending = inflightLoads.get(key)
      if (pending) return pending
    }
    const run = (async () => {
      const wsPath = await workspacePath()

      if (section === 'env') {
        try {
          await useEnvVarsStore.getState().loadEnvCatalog()
        } catch {
          /* surfaced by env store */
        }
        // The env section manages both scopes now, so the badge counts both.
        const envState = useEnvVarsStore.getState()
        set({ envCount: envState.teamSecrets.length + envState.envVars.length })
        return
      }

      const current = get()[section] as SectionState<unknown>
      if (current.loaded && !opts?.force) {
        if (section === 'mcp' && opts?.withTools) await get().loadMcpTools()
        return
      }

      set(
        (s) =>
          ({ [section]: { ...s[section], loading: true, error: null } }) as Partial<TeamShareBrowserState>,
      )
      try {
        if (section === 'skills') {
          const { items, registry, registryError } = await listTeamSkills(
            wsPath,
            currentTeamId(),
            get().subjectActorId ?? undefined,
          )
          set({
            skills: { items, loading: false, loaded: true, error: registryError },
            skillRegistry: registry,
          })
          await get().refreshSkillLocalState().catch(() => {})
        } else if (section === 'knowledge') {
          // The daemon's own directory, by absolute path:
          // `~/.amuxd[-brand]/teams/<id>/shared/knowledge`. That is the tree the
          // OSS sync engine scans, pushes and pulls (`sync_content_root` +
          // the `knowledge/` prefix), so it is the only honest source here.
          //
          // The per-workspace `team-knowledge` symlink is deliberately NOT used.
          // It is a convenience surface for agents and the workspace file panel,
          // and reading through it made this column depend on a link that need
          // not exist — no workspace open, a workspace opened before the daemon's
          // link sweep, a Windows `LinkStatus::Fallback` machine — while the
          // content sat right there on disk. It also disagreed with the nav
          // count, which has always been read from the real directory.
          //
          // `null` still falls back to `TeamDirInitPanel`, but now it means "the
          // team dir is missing on this machine", not "this workspace lacks a
          // link into it". Note there is no workspace gate left: knowledge is
          // per-team, not per-workspace.
          const root = await resolveTeamSyncRoot()
          const previous = get().syncRoot
          if (previous && previous !== root) {
            // Switching teams repoints knowledge at a different directory. The old
            // one has to stop being rendered and, more importantly, stop being
            // watched — otherwise the previous team's writes keep waking this
            // column.
            await useWorkspaceStore.getState().closeExternalRoot(previous)
          }
          const items = root ? await listTeamKnowledge(root) : []
          set({ syncRoot: root, knowledge: { items, loading: false, loaded: true, error: null } })
        } else if (section === 'mcp') {
          // Not gated on `wsPath`: with an Agent selected this goes over RPC to
          // that Agent and never touches the local workspace. Requiring one made
          // a remote Agent's servers render as an empty list, with no error, on
          // any client with no folder open.
          const items = await listTeamMcp(
            wsPath,
            currentTeamId(),
            get().mcp.items,
            get().subjectActorId ?? undefined,
          )
          // `listTeamMcp` merges the probes it saw when THIS call started, which
          // is stale whenever a probing load landed while this one was in flight.
          // A refresh that does not probe (`loadCounts` on a team/workspace
          // switch, `createMcp`) routinely outlives the probing load that opened
          // the pane, and its late `set` then put every probed server back to
          // "Idle · 0 tools" — with nothing left to re-probe, until the user
          // clicked Re-sync. Merge against the live rows at write time instead.
          set((s) => ({
            mcp: {
              ...s.mcp,
              items: preserveMcpProbes(items, s.mcp.items),
              loading: false,
              loaded: true,
              error: null,
            },
          }))
          if (opts?.withTools) await get().loadMcpTools()
        } else if (section === 'packs') {
          const teamId = currentTeamId()
          const items = teamId ? await getBackend().capabilityPacks.listCapabilityPacks(teamId) : []
          set({ packs: { items, loading: false, loaded: true, error: null } })
        }
      } catch (e) {
        const msg = section === 'skills' || section === 'mcp'
          ? agentManagementError(e)
          : e instanceof Error ? e.message : String(e)
        set(
          (s) =>
            ({
              [section]: { ...s[section], loading: false, loaded: true, error: msg },
            }) as Partial<TeamShareBrowserState>,
        )
      }
    })()
    // Only a load that really fetches is worth joining. A non-forced call on a
    // loaded section returns at once without fetching, and a forced caller
    // handed that would skip the refresh it asked for.
    if (opts?.force || section === 'env') {
      inflightLoads.set(key, run)
      const clear = () => {
        if (inflightLoads.get(key) === run) inflightLoads.delete(key)
      }
      run.then(clear, clear)
    }
    return run
  },

  loadMcpTools: async (opts) => {
    const wsPath = await workspacePath()
    if (!wsPath) return
    // The probe asks the LOCAL daemon about the LOCAL workspace. Applying that
    // to a remote Agent's rows by name reports this machine's health and tool
    // lists for servers running somewhere else — a server crash-looping on the
    // Agent renders as connected, one missing here renders as "0 tools" — and
    // the user makes install/uninstall decisions from it. Only probe when the
    // subject IS this machine's daemon.
    const subjectActorId = get().subjectActorId
    if (!subjectActorId || subjectActorId !== getKnownLocalDaemonActorId()) return
    try {
      const probes = await getDaemonMcpTools(encodeWorkspaceId(wsPath), opts)
      set((s) => ({
        mcp: {
          ...s.mcp,
          items: applyMcpProbes(s.mcp.items, probes),
        },
      }))
    } catch {
      /* leave probeStatus 'unknown' */
    }
  },

  loadCounts: async () => {
    await Promise.allSettled([
      get().loadSection('skills', { force: true }),
      get().loadSection('mcp', { force: true }),
      get().loadSection('env'),
      get().loadSection('knowledge', { force: true }),
      get().loadSection('packs', { force: true }),
    ])
  },
}))

// A retirement notice names a slug, and slugs are unique per team, not globally.
// Carrying one across a team switch would announce team A's deletion while the
// user is looking at team B — and, if B happens to have the same slug, hang the
// explanation on a skill nobody deleted.
useCurrentTeamStore.subscribe((state, prev) => {
  if (state.team?.id !== prev.team?.id) {
    useTeamShareBrowserStore.setState({ skillRetired: {}, skillRegistry: [] })
  }
})

export type { TeamEnvListing }
