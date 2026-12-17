import * as React from 'react'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'
import { Camera, Copy, Link2, Loader2, MessageCircle, Sparkles, User as UserIcon, UserMinus, X } from 'lucide-react'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { Input } from '@/components/ui/input'
import { getBackend } from '@/lib/backend'
import type { MemberRoleRef, OrgRole } from '@/lib/backend/cloud-api/org-roles'
import { deriveHighestTeamRole } from '@/lib/backend/cloud-api/org-roles'
import { buildInviteDeeplink } from '@/lib/team/invite-deeplink'
import { getEffectiveServerConfigSync } from '@/lib/config/server-config'
import { formatActorRemoveError } from '@/lib/actor/actor-remove-error'
import type { ClientVersionEntry } from '@/lib/backend/types'
import { actorAvatarColor } from '@/lib/actor/actor-color'
import { formatDate, formatRelativeTime } from '@/lib/ui/date-format'
import { useActorPresenceStore } from '@/stores/actor-presence-store'
import { useUIStore } from '@/stores/ui'
import { resolveActorOnlineStatus } from '@/lib/actor/actor-online'
import { patchActorAvatar, useActorDirectory, type ActorRow } from '@/stores/actor-directory-store'
import { AvatarImageError, AVATAR_SOURCE_TYPES, prepareAvatarImage } from '@/lib/actor/avatar-image'
import { cn } from '@/lib/utils'
import { NATIVE_SCROLLBAR_CLASS } from '@/lib/ui/native-scrollbar'
import { useCurrentTeamStore } from '@/stores/current-team'
import { canRemoveTeamActor, useTeamPermissions } from '@/lib/team/team-permissions'
import { externalSourceLabel } from '@/lib/actor/external-actor-source'

interface Props {
  actor: ActorRow
  teamId?: string | null
  /** Called after a successful admin remove so directory lists can refresh. */
  onRemoved?: () => void
  /**
   * Dismiss the host. Set by the dialog (which renders a Close button and closes
   * itself after Start session / Remove); omitted by the main-column pane.
   */
  onClose?: () => void
  /**
   * Rendered at the end of the scrollable body. The main-column pane uses it for
   * the sessions list, which needs the room a modal does not have.
   */
  extraSections?: React.ReactNode
}

function memberIsOwner(roles: MemberRoleRef[] | null | undefined, teamRole?: string | null): boolean {
  if (roles?.some((r) => r.code === 'owner')) return true
  return !roles?.length && teamRole === 'owner'
}

/**
 * The actor profile itself — avatar, presence, the details grid, client
 * versions, re-invite and remove — with no opinion about what contains it.
 *
 * Two hosts render it: `ActorDetailDialog` (sidebar rows, recents) and
 * `ActorDetailPane` (Contacts main column).
 */
export function ActorDetailContent({ actor, teamId, onRemoved, onClose, extraSections }: Props) {
  const { t } = useTranslation()
  const enterActorDraft = useUIStore((s) => s.enterActorDraft)
  const currentMemberId = useCurrentTeamStore((s) => s.currentMember?.id ?? null)
  const currentMemberName = useCurrentTeamStore((s) => s.currentMember?.displayName ?? null)
  const teamPermissions = useTeamPermissions()
  const { actors: directoryActors, refetch: refetchDirectory } = useActorDirectory()
  const displayActor = actor

  const isAgent = displayActor.actor_type === 'agent'
  // A gateway contact (WeCom / Feishu / Discord / …). Neither teammate nor
  // agent: no role, no membership, and nothing on our side to start a session
  // with — the conversation lives in the channel they wrote from.
  const isExternal = displayActor.actor_type === 'external'
  const isMember = displayActor.actor_type === 'member'
  // Only your own member profile takes a new photo: storage and the profile RPC
  // both refuse any other actor.
  const isSelf = isMember && !!currentMemberId && displayActor.id === currentMemberId
  const agentPresence = useActorPresenceStore((s) =>
    isAgent ? s.byActorId[displayActor.id] : undefined,
  )

  const [reinviting, setReinviting] = React.useState(false)
  const [reinvite, setReinvite] = React.useState<{ deeplink: string; expiresAt: string } | null>(null)
  const [removeConfirmOpen, setRemoveConfirmOpen] = React.useState(false)
  const [removing, setRemoving] = React.useState(false)
  // Local copy of roles so a successful putMemberRoles paints immediately
  // without waiting for the directory refetch.
  const [memberRoles, setMemberRoles] = React.useState<MemberRoleRef[]>(
    () => displayActor.roles ?? [],
  )
  const [editRolesOpen, setEditRolesOpen] = React.useState(false)
  const [catalogRoles, setCatalogRoles] = React.useState<OrgRole[]>([])
  const [selectedRoleIds, setSelectedRoleIds] = React.useState<Set<string>>(new Set())
  const [loadingCatalog, setLoadingCatalog] = React.useState(false)
  const [savingRoles, setSavingRoles] = React.useState(false)
  // Per-device client versions live only on the single-actor detail fetch (the
  // directory list cache doesn't carry them), so we fetch lazily when the dialog
  // opens and enrich the cached row once it lands. Never blocks first paint.
  const [clientVersions, setClientVersions] = React.useState<ClientVersionEntry[]>([])
  const [detailAvatarUrl, setDetailAvatarUrl] = React.useState<string | null>(null)
  const [avatarFailed, setAvatarFailed] = React.useState(false)
  const [uploadingAvatar, setUploadingAvatar] = React.useState(false)
  const avatarInputRef = React.useRef<HTMLInputElement>(null)
  // The actor on screen now, so an upload that finishes after the host switched
  // to someone else does not paint its photo onto them.
  const shownActorIdRef = React.useRef(actor.id)
  // Reset the re-invite result whenever this targets a different actor (or is
  // reopened) so a stale link from a previous actor never leaks through.
  React.useEffect(() => {
    shownActorIdRef.current = actor.id
    setReinvite(null)
    setReinviting(false)
    setRemoveConfirmOpen(false)
    setRemoving(false)
    setMemberRoles(actor.roles ?? [])
    setEditRolesOpen(false)
    setSavingRoles(false)
  }, [actor.id])

  React.useEffect(() => {
    setMemberRoles(actor.roles ?? [])
  }, [actor.roles])

  // Fetch the full actor detail (client versions + freshest avatar). Guarded so
  // a backend hiccup never breaks render.
  React.useEffect(() => {
    const id = actor.id
    setClientVersions([])
    setDetailAvatarUrl(null)
    setAvatarFailed(false)
    let cancelled = false
    void (async () => {
      try {
        const entry = await getBackend().actors.getActorDirectoryEntry(id)
        if (cancelled || !entry) return
        setClientVersions(entry.client_versions ?? [])
        // A photo uploaded while this fetch was in flight is newer; keep it.
        if (entry.avatar_url) setDetailAvatarUrl((prev) => prev ?? entry.avatar_url ?? null)
        if (entry.roles) setMemberRoles(entry.roles)
      } catch {
        // Detail enrichment is best-effort; keep the cached-row view.
      }
    })()
    return () => {
      cancelled = true
    }
  }, [actor.id])

  const canRemove = teamId
    ? canRemoveTeamActor(teamPermissions, displayActor, currentMemberId)
    : false
  const canEditRoles = isMember && !!teamId && teamPermissions.canManageTeam

  const openEditRoles = async () => {
    if (!teamId || !canEditRoles) return
    setEditRolesOpen(true)
    setSelectedRoleIds(new Set(memberRoles.map((r) => r.id)))
    setLoadingCatalog(true)
    try {
      const items = await getBackend().orgRoles.list(teamId)
      setCatalogRoles(items.filter((r) => r.status === 'active' || !r.status))
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e)
      toast.error(t('actors.detail.editRolesLoadFailed', 'Failed to load roles: {{msg}}', { msg }))
      setEditRolesOpen(false)
    } finally {
      setLoadingCatalog(false)
    }
  }

  const toggleRoleId = (role: OrgRole, next: boolean) => {
    const isOwnerRole = role.code === 'owner'
    // Admins cannot grant or revoke owner — checkbox is disabled, but guard anyway.
    if (isOwnerRole && !teamPermissions.isOwner) return
    if (isOwnerRole && !next) {
      const currentlyOwner =
        selectedRoleIds.has(role.id) || memberIsOwner(memberRoles, displayActor.team_role)
      const ownersBesidesSelf = directoryActors.filter(
        (a) =>
          a.id !== displayActor.id &&
          a.actor_type === 'member' &&
          memberIsOwner(a.roles, a.team_role),
      ).length
      if (currentlyOwner && ownersBesidesSelf === 0) {
        toast.error(
          t(
            'actors.detail.lastOwnerBlocked',
            'Cannot remove the last owner. Promote another member first.',
          ),
        )
        return
      }
    }
    setSelectedRoleIds((prev) => {
      const nextSet = new Set(prev)
      if (next) nextSet.add(role.id)
      else nextSet.delete(role.id)
      return nextSet
    })
  }

  const saveRoles = async () => {
    if (!teamId || savingRoles) return
    setSavingRoles(true)
    try {
      const items = await getBackend().orgRoles.putMemberRoles(
        teamId,
        displayActor.id,
        Array.from(selectedRoleIds),
      )
      setMemberRoles(items)
      setEditRolesOpen(false)
      toast.success(t('actors.detail.rolesSaved', 'Roles updated'))
      refetchDirectory()
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e)
      toast.error(t('actors.detail.editRolesFailed', 'Failed to update roles: {{msg}}', { msg }))
    } finally {
      setSavingRoles(false)
    }
  }

  const confirmRemove = async () => {
    if (!teamId || !canRemove || removing) return
    setRemoving(true)
    try {
      await getBackend().teams.removeTeamActor(teamId, displayActor.id)
      toast.success(t('actors.removed', 'Removed from team'))
      setRemoveConfirmOpen(false)
      onClose?.()
      onRemoved?.()
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e)
      toast.error(formatActorRemoveError(msg, t))
    } finally {
      setRemoving(false)
    }
  }

  const online = resolveActorOnlineStatus(displayActor, {
    currentMemberActorId: currentMemberId,
    agentPresence,
  })
  const c = actorAvatarColor(displayActor.id)
  const lastActive = displayActor.last_active_at
    ? formatRelativeTime(new Date(displayActor.last_active_at))
    : null
  const actorTypeLabel = isAgent
    ? t('actors.detail.agent', 'Agent')
    : isExternal
      ? t('actors.type.external', 'External contact')
      : t('actors.detail.member', 'Member')
  const onlineLabel = online
    ? t('actors.detail.online', 'Online')
    : (lastActive
      ? t('actors.detail.lastActive', 'Last active {{when}}', { when: lastActive })
      : t('actors.detail.offline', 'Offline'))
  // Prefer roles[]; fall back to derived team_role for cold-cache rows.
  const highestRole =
    deriveHighestTeamRole(memberRoles) ??
    (!isAgent ? displayActor.team_role ?? null : null)
  const roleLabel = !isAgent && highestRole
    ? t(`actors.role.${highestRole}`, highestRole)
    : null
  const roleChips: MemberRoleRef[] = isMember
    ? (memberRoles.length > 0
      ? memberRoles
      : [{ id: '_fallback-member', code: 'member', name: t('actors.role.member', 'Member') }])
    : []
  const visibilityLabel = isAgent && displayActor.visibility
    ? (displayActor.visibility === 'personal'
      ? t('actors.visibility.personal', 'Personal')
      : t('actors.visibility.team', 'Team'))
    : null
  const subtitleText = isAgent
    ? (visibilityLabel ? `${actorTypeLabel} · ${visibilityLabel}` : actorTypeLabel)
    : (roleLabel ?? actorTypeLabel)
  // The full set of agent types this agent supports, with the active default
  // always included (even if the daemon's advertised agent_types happens to omit
  // it) so the current type never looks "unsupported". The default is marked in
  // the UI. Hidden when it would just repeat the single default type as noise.
  const supportedAgentTypes = isAgent
    ? Array.from(
        new Set(
          [displayActor.default_agent_type, ...(displayActor.agent_types ?? [])].filter(
            (tp): tp is string => !!tp,
          ),
        ),
      )
    : []
  const showSupportedAgentTypes = supportedAgentTypes.length > 1

  // Prefer the freshest avatar from the detail fetch, then the cached row. When
  // the image fails to load, fall back to the initials/icon placeholder.
  const avatarUrl = detailAvatarUrl ?? displayActor.avatar_url ?? null
  const showAvatarImage = !!avatarUrl && !avatarFailed
  // Group devices by client kind, newest report first within each kind.
  const sortedVersions = [...clientVersions].sort((a, b) => {
    if (a.clientType !== b.clientType) return a.clientType.localeCompare(b.clientType)
    return (b.lastReportedAt ?? '').localeCompare(a.lastReportedAt ?? '')
  })

  const openAvatarPicker = () => {
    if (!isSelf || uploadingAvatar) return
    avatarInputRef.current?.click()
  }

  const onAvatarFileChosen = async (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0]
    // Clear it so picking the same file again still fires a change.
    event.target.value = ''
    if (!file || !isSelf || uploadingAvatar) return
    const actorId = displayActor.id
    setUploadingAvatar(true)
    try {
      const image = await prepareAvatarImage(file)
      const backend = getBackend()
      const uploadedUrl = await backend.actors.uploadCurrentActorAvatar({ actorId, image })
      // The profile RPC writes the name too, so send the one the user has now:
      // a rename in Settings reaches the current-team store before the directory.
      const updated = await backend.actors.updateCurrentActorProfile({
        actorId,
        displayName: currentMemberName?.trim() || displayActor.display_name,
        avatarUrl: uploadedUrl,
      })
      const nextUrl = updated.avatar_url ?? uploadedUrl
      if (teamId) patchActorAvatar(teamId, actorId, nextUrl)
      if (shownActorIdRef.current === actorId) {
        setDetailAvatarUrl(nextUrl)
        setAvatarFailed(false)
      }
      toast.success(t('actors.detail.avatarUpdated', 'Profile photo updated'))
    } catch (e) {
      if (e instanceof AvatarImageError) {
        toast.error(
          e.code === 'unsupported_type'
            ? t('actors.detail.avatarUnsupportedType', 'Choose a JPG, PNG or WebP image')
            : e.code === 'too_large'
              ? t('actors.detail.avatarTooLarge', 'That image is too large (20 MB max)')
              : t('actors.detail.avatarDecodeFailed', "Couldn't read that image"),
        )
      } else {
        const msg = e instanceof Error ? e.message : String(e)
        toast.error(t('actors.detail.avatarUpdateFailed', 'Failed to update profile photo: {{msg}}', { msg }))
      }
    } finally {
      setUploadingAvatar(false)
    }
  }

  const avatarActionLabel = uploadingAvatar
    ? t('actors.detail.avatarUploading', 'Uploading…')
    : avatarUrl
      ? t('actors.detail.avatarChange', 'Change photo')
      : t('actors.detail.avatarUpload', 'Upload photo')

  const copyId = async () => {
    try {
      await navigator.clipboard.writeText(displayActor.id)
    } catch {
      toast.error(t('actors.copyFailed', 'Copy failed'))
    }
  }

  const startSession = () => {
    if (displayActor.actor_type === 'external') return
    enterActorDraft({
      id: displayActor.id,
      displayName: displayActor.display_name,
      kind: displayActor.actor_type,
    })
    onClose?.()
  }

  const regenerateInvite = async () => {
    if (!teamId || reinviting) return
    setReinviting(true)
    try {
      // targetActorId rotates credentials on this existing agent actor instead
      // of minting a new one. Agents only: the member equivalent was removed in
      // 20260811110000 (the claim side could never be reached by the person it
      // was for), and the server now rejects a member invite that names a
      // target.
      const row = await getBackend().teams.createTeamInvite({
        teamId,
        kind: 'agent',
        displayName: displayActor.display_name,
        agentKind: 'daemon',
        ttlSeconds: null,
        targetActorId: displayActor.id,
      })
      if (!row.token) {
        toast.error(t('invite.failed', 'Failed to create invite: {{msg}}', { msg: 'empty response' }))
        return
      }
      setReinvite({
        // Not row.deeplink: that carries the backend's `amux://` scheme, which
        // no build registers with the OS. The endpoint rides along so the
        // invitee's onboarding reaches this backend without being told to type
        // an address.
        deeplink: buildInviteDeeplink(row.token, getEffectiveServerConfigSync().cloudApiUrl),
        expiresAt: row.expiresAt ?? new Date(Date.now() + 604800 * 1000).toISOString(),
      })
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e)
      toast.error(t('invite.failed', 'Failed to create invite: {{msg}}', { msg }))
    } finally {
      setReinviting(false)
    }
  }

  const copyReinvite = async () => {
    if (!reinvite) return
    try {
      await navigator.clipboard.writeText(reinvite.deeplink)
    } catch {
      toast.error(t('invite.copyFailed', 'Failed to copy invite link'))
    }
  }

  return (
    <>
      <div className={cn('min-h-0 flex-1 overflow-y-auto px-8 pb-8 pt-12', NATIVE_SCROLLBAR_CLASS)}>
          <div className="flex flex-col items-center text-center">
            <div className="relative">
              <div
                className={cn(
                  'flex h-24 w-24 shrink-0 items-center justify-center overflow-hidden text-[38px] font-semibold text-white shadow-[0_8px_22px_-18px_rgba(26,26,20,0.45)]',
                  isAgent ? 'rounded-[24px] ring-[2px] ring-coral' : 'rounded-full',
                )}
                style={showAvatarImage ? undefined : { background: c.bg, color: c.fg }}
              >
                {showAvatarImage ? (
                  <img
                    src={avatarUrl ?? undefined}
                    alt={displayActor.display_name}
                    className="h-full w-full object-cover"
                    onError={() => setAvatarFailed(true)}
                  />
                ) : (
                  displayActor.display_name?.slice(0, 1).toUpperCase()
                    || (isAgent ? <Sparkles className="h-9 w-9" /> : <UserIcon className="h-9 w-9" />)
                )}
              </div>
              {isSelf && (
                // A shortcut onto the photo itself; the labelled button below is
                // the keyboard / screen-reader path, so this one stays out of tab order.
                <button
                  type="button"
                  tabIndex={-1}
                  onClick={openAvatarPicker}
                  disabled={uploadingAvatar}
                  title={avatarActionLabel}
                  aria-label={avatarActionLabel}
                  className={cn(
                    'absolute inset-0 flex items-center justify-center rounded-full bg-black/40 text-white transition-opacity',
                    uploadingAvatar ? 'cursor-default opacity-100' : 'cursor-pointer opacity-0 hover:opacity-100',
                  )}
                >
                  {uploadingAvatar ? <Loader2 className="h-6 w-6 animate-spin" /> : <Camera className="h-6 w-6" />}
                </button>
              )}
              <span
                className={cn(
                  'pointer-events-none absolute bottom-1 right-1 h-4 w-4 rounded-full ring-[3px] ring-background',
                  online ? 'bg-emerald-500' : 'bg-faint',
                )}
                aria-label={online ? t('actors.detail.online', 'Online') : t('actors.detail.offline', 'Offline')}
              />
            </div>

            <div className="mt-5 max-w-full truncate text-[24px] font-bold leading-tight text-foreground">
              {displayActor.display_name}
            </div>
            <div className="mt-2 text-[14px] leading-5 text-muted-foreground">
              {subtitleText}
            </div>
            <div className="mt-5 inline-flex items-center gap-2 rounded-full border border-border-soft bg-paper px-3 py-1.5 text-[12.5px] text-ink-2">
              <span className={cn('h-2 w-2 rounded-full', online ? 'bg-emerald-500' : 'bg-faint')} />
              <span>{onlineLabel}</span>
              {lastActive && (
                <>
                  <span className="text-faint">·</span>
                  <span className="font-mono text-[11.5px] text-faint">{lastActive}</span>
                </>
              )}
            </div>
            {isSelf && (
              <>
                <Button
                  variant="outline"
                  onClick={openAvatarPicker}
                  disabled={uploadingAvatar}
                  className="mt-4 h-8 rounded-[8px] border-border-soft bg-background px-3 text-[12.5px] text-ink-2"
                >
                  {uploadingAvatar ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Camera className="h-3.5 w-3.5" />}
                  {avatarActionLabel}
                </Button>
                <input
                  ref={avatarInputRef}
                  type="file"
                  accept={AVATAR_SOURCE_TYPES.join(',')}
                  className="hidden"
                  data-testid="actor-avatar-file-input"
                  onChange={(e) => void onAvatarFileChosen(e)}
                />
              </>
            )}
          </div>

          <div className="mt-8 border-t border-border-soft pt-5">
            <div className="mb-4 text-[10.5px] font-semibold uppercase tracking-[0.08em] text-faint">
              {t('actors.detail.details', 'Details')}
            </div>
            <dl className="grid grid-cols-[140px_minmax(0,1fr)] gap-x-5 gap-y-4 text-[13px] leading-5">
              {/* Members only: an external contact has no team role, so the row
                  would be a permanent em dash. */}
              {isMember && (
                <>
                  <dt className="text-muted-foreground">{t('actors.detail.role', 'Role')}</dt>
                  <dd className="min-w-0 text-foreground">
                    <div className="flex flex-wrap items-center gap-1.5" data-testid="member-role-chips">
                      {roleChips.map((role) => (
                        <span
                          key={role.id}
                          className="rounded-md border border-border-soft bg-paper px-2 py-0.5 text-[11.5px] text-ink-2"
                        >
                          {role.name || t(`actors.role.${role.code}`, role.code)}
                        </span>
                      ))}
                      {canEditRoles && (
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          onClick={() => void openEditRoles()}
                          className="h-7 rounded-[7px] border-border-soft bg-background px-2.5 text-[12px]"
                        >
                          {t('actors.detail.editRoles', '编辑角色')}
                        </Button>
                      )}
                    </div>
                  </dd>
                </>
              )}
              {!isAgent && displayActor.email && (
                <>
                  <dt className="text-muted-foreground">{t('actors.detail.email', 'Email')}</dt>
                  <dd className="min-w-0 truncate text-foreground">
                    <a href={`mailto:${displayActor.email}`} className="hover:underline">{displayActor.email}</a>
                  </dd>
                </>
              )}
              {!isAgent && displayActor.phone && (
                <>
                  <dt className="text-muted-foreground">{t('actors.detail.phone', 'Phone')}</dt>
                  <dd className="min-w-0 truncate text-foreground">
                    <a href={`tel:${displayActor.phone}`} className="hover:underline">{displayActor.phone}</a>
                  </dd>
                </>
              )}
              <dt className="text-muted-foreground">{t('actors.detail.type', 'Type')}</dt>
              <dd className="min-w-0 truncate text-foreground">{actorTypeLabel}</dd>
              {isExternal && (
                <>
                  <dt className="text-muted-foreground">{t('actors.detail.source', 'Source')}</dt>
                  <dd className="min-w-0 truncate text-foreground">
                    {externalSourceLabel(displayActor.source, t)}
                  </dd>
                </>
              )}
              {isExternal && displayActor.source_id && (
                <>
                  <dt className="text-muted-foreground">{t('actors.detail.sourceId', 'Source ID')}</dt>
                  <dd className="min-w-0 truncate font-mono text-[12px] text-foreground">
                    {displayActor.source_id}
                  </dd>
                </>
              )}
              {isAgent && visibilityLabel && (
                <>
                  <dt className="text-muted-foreground">{t('actors.detail.visibility', 'Visibility')}</dt>
                  <dd className="min-w-0 truncate text-foreground">{visibilityLabel}</dd>
                </>
              )}
              {isAgent && displayActor.default_agent_type && (
                <>
                  <dt className="text-muted-foreground">{t('actors.detail.agentType', 'Agent type')}</dt>
                  <dd className="min-w-0 truncate text-foreground">{displayActor.default_agent_type}</dd>
                </>
              )}
              {isAgent && showSupportedAgentTypes && (
                <>
                  <dt className="text-muted-foreground">{t('actors.detail.supportedAgentTypes', 'Supported types')}</dt>
                  <dd className="min-w-0 text-foreground">
                    <div className="flex flex-wrap gap-1.5">
                      {supportedAgentTypes.map((tp) => {
                        const isDefault = tp === displayActor.default_agent_type
                        return (
                          <span
                            key={tp}
                            className={cn(
                              'rounded-md border px-2 py-0.5 font-mono text-[11.5px]',
                              isDefault
                                ? 'border-coral text-coral'
                                : 'border-border-soft bg-paper text-ink-2',
                            )}
                            title={isDefault ? t('actors.detail.agentType', 'Agent type') : undefined}
                          >
                            {tp}
                          </span>
                        )
                      })}
                    </div>
                  </dd>
                </>
              )}
              {isAgent && displayActor.default_workspace_id && (
                <>
                  <dt className="text-muted-foreground">{t('actors.detail.defaultWorkspace', 'Default workspace')}</dt>
                  <dd className="min-w-0 truncate font-mono text-[12px] text-foreground">{displayActor.default_workspace_id}</dd>
                </>
              )}
              {displayActor.created_at && (
                <>
                  <dt className="text-muted-foreground">
                    {/* A gateway contact never "joined" anything — the row is the
                        first time they wrote in. */}
                    {isExternal
                      ? t('actors.detail.firstSeen', 'First seen')
                      : t('actors.detail.joined', 'Joined')}
                  </dt>
                  <dd className="min-w-0 truncate text-foreground">{formatDate(displayActor.created_at)}</dd>
                </>
              )}
              <dt className="text-muted-foreground">{t('actors.detail.lastActiveLabel', 'Last active')}</dt>
              <dd className="min-w-0 truncate font-mono text-[12px] text-foreground">
                {lastActive ?? t('actors.detail.never', 'Never')}
              </dd>
              {teamId && (
                <>
                  <dt className="text-muted-foreground">{t('actors.detail.teamId', 'Team ID')}</dt>
                  <dd className="min-w-0 truncate font-mono text-[12px] text-foreground">{teamId}</dd>
                </>
              )}
              <dt className="text-muted-foreground">{t('actors.detail.actorId', 'Actor ID')}</dt>
              <dd className="min-w-0 truncate font-mono text-[12px] text-foreground">{displayActor.id}</dd>
            </dl>
          </div>

          {sortedVersions.length > 0 && (
            <div className="mt-8 border-t border-border-soft pt-5">
              <div className="mb-4 text-[10.5px] font-semibold uppercase tracking-[0.08em] text-faint">
                {t('actors.detail.clientVersions', 'Client versions')}
              </div>
              <ul className="flex flex-col gap-2.5">
                {sortedVersions.map((v) => (
                  <li
                    key={`${v.clientType}:${v.deviceId}`}
                    className="flex items-center justify-between gap-3 text-[13px] leading-5"
                  >
                    <div className="flex min-w-0 items-center gap-2">
                      <span className="rounded-md border border-border-soft bg-paper px-2 py-0.5 font-mono text-[11.5px] text-ink-2">
                        {v.clientType}
                      </span>
                      <span className="min-w-0 truncate font-medium text-foreground">
                        {v.version}
                        {v.build ? <span className="ml-1 text-muted-foreground">({v.build})</span> : null}
                      </span>
                    </div>
                    <div className="flex shrink-0 items-center gap-2 text-[11.5px] text-faint">
                      {v.lastReportedAt && (
                        <span>{formatRelativeTime(new Date(v.lastReportedAt))}</span>
                      )}
                      <span className="font-mono" title={v.deviceId}>
                        {v.deviceId.length > 8 ? `${v.deviceId.slice(0, 8)}…` : v.deviceId}
                      </span>
                    </div>
                  </li>
                ))}
              </ul>
            </div>
          )}

          {/* Agents only. Member re-invite was removed in 20260811110000. */}
          {teamId && isAgent && (
            <div className="mt-8 border-t border-border-soft pt-5">
              <div className="mb-1 text-[10.5px] font-semibold uppercase tracking-[0.08em] text-faint">
                {t('actors.reinvite.title', 'Re-invite')}
              </div>
              <p className="mb-4 text-[12px] leading-5 text-muted-foreground">
                {t('actors.reinvite.agentHint', 'Use this if the local service was wiped and needs to pair again.')}
              </p>
              {reinvite ? (
                <div className="flex flex-col gap-2">
                  <div className="flex items-center gap-2">
                    <Input value={reinvite.deeplink} readOnly className="font-mono text-xs" />
                    <Button
                      variant="outline"
                      size="icon"
                      onClick={() => void copyReinvite()}
                      title={t('invite.copy', 'Copy')}
                    >
                      <Copy className="h-4 w-4" />
                    </Button>
                  </div>
                  <p className="text-[11px] text-muted-foreground">
                    {t('invite.expiresAt', 'Expires {{date}}', {
                      date: new Date(reinvite.expiresAt).toLocaleString(),
                    })}
                  </p>
                </div>
              ) : (
                <Button
                  variant="outline"
                  onClick={() => void regenerateInvite()}
                  disabled={reinviting}
                  className="h-9 rounded-[9px] border-border-soft bg-background text-[13px]"
                >
                  {reinviting ? <Loader2 className="h-4 w-4 animate-spin" /> : <Link2 className="h-4 w-4" />}
                  {t('actors.reinvite.agentButton', 'Regenerate invite link')}
                </Button>
              )}
            </div>
          )}

          {canRemove && (
            <div className="mt-8 border-t border-border-soft pt-5">
              <div className="mb-1 text-[10.5px] font-semibold uppercase tracking-[0.08em] text-faint">
                {t('actors.detail.removeSection', 'Remove from team')}
              </div>
              <p className="mb-4 text-[12px] leading-5 text-muted-foreground">
                {isAgent
                  ? t('actors.detail.removeAgentHint', 'Permanently remove this agent and its credentials from the team.')
                  : t('actors.detail.removeMemberHint', 'Permanently remove this member from the team. They will lose access to all sessions and shared resources.')}
              </p>
              <Button
                variant="outline"
                onClick={() => setRemoveConfirmOpen(true)}
                disabled={removing}
                className="h-9 rounded-[9px] border-destructive/30 bg-background text-[13px] text-destructive hover:bg-destructive/5"
              >
                {removing ? <Loader2 className="h-4 w-4 animate-spin" /> : <UserMinus className="h-4 w-4" />}
                {isAgent
                  ? t('actors.detail.removeAgent', 'Remove agent')
                  : t('actors.detail.removeMember', 'Remove member')}
              </Button>
            </div>
          )}

          {extraSections}
        </div>

      <div className="flex shrink-0 flex-row items-center justify-between gap-3 border-t border-border-soft bg-paper px-6 py-4">
          {isExternal ? (
            <span className="flex-1 text-[12px] leading-5 text-muted-foreground">
              {t(
                'actors.detail.externalNoSession',
                'Reachable only through the channel they wrote from.',
              )}
            </span>
          ) : (
            <Button
              onClick={startSession}
              className="h-10 flex-1 rounded-[9px] bg-coral text-[13px] font-semibold text-white hover:bg-coral/90"
            >
              <MessageCircle className="h-4 w-4" />
              {t('actors.detail.startSession', 'Start session')}
            </Button>
          )}
          <div className="flex items-center gap-3">
            <Button
              variant="outline"
              size="icon"
              onClick={copyId}
              className="h-10 w-10 rounded-[9px] border-border-soft bg-background"
              aria-label={t('actors.detail.copyId', 'Copy ID')}
            >
              <Copy className="h-4 w-4" />
            </Button>
            {onClose && (
              <Button
                variant="outline"
                size="icon"
                onClick={onClose}
                className="h-10 w-10 rounded-[9px] border-border-soft bg-background"
                aria-label={t('common.close', 'Close')}
              >
                <X className="h-4 w-4" />
              </Button>
            )}
          </div>
      </div>

      <AlertDialog open={removeConfirmOpen} onOpenChange={setRemoveConfirmOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {isAgent
                ? t('actors.removeConfirm.titleAgent', 'Remove agent?')
                : t('actors.removeConfirm.titleMember', 'Remove member?')}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {t('actors.removeConfirm.body', 'Remove {{name}} from the team. This cannot be undone.', {
                name: displayActor.display_name,
              })}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={removing}>{t('common.cancel', 'Cancel')}</AlertDialogCancel>
            <AlertDialogAction onClick={() => void confirmRemove()} disabled={removing}>
              {t('actors.removeConfirm.cta', 'Remove')}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <Dialog open={editRolesOpen} onOpenChange={setEditRolesOpen}>
        <DialogContent className="max-w-md border-border bg-paper">
          <DialogHeader>
            <DialogTitle>{t('actors.detail.editRoles', '编辑角色')}</DialogTitle>
            <DialogDescription>
              {t(
                'actors.detail.editRolesHint',
                'Select the roles assigned to {{name}}.',
                { name: displayActor.display_name },
              )}
            </DialogDescription>
          </DialogHeader>
          {loadingCatalog ? (
            <div className="flex items-center justify-center py-8 text-muted-foreground">
              <Loader2 className="h-5 w-5 animate-spin" />
            </div>
          ) : (
            <ul className="flex max-h-[320px] flex-col gap-2 overflow-y-auto py-1">
              {catalogRoles.map((role) => {
                const checked = selectedRoleIds.has(role.id)
                const ownerLocked = role.code === 'owner' && !teamPermissions.isOwner
                const id = `edit-role-${role.id}`
                return (
                  <li key={role.id} className="flex items-start gap-3 rounded-[8px] px-2 py-1.5 hover:bg-selected">
                    <Checkbox
                      id={id}
                      checked={checked}
                      disabled={ownerLocked || savingRoles}
                      onCheckedChange={(v) => toggleRoleId(role, v === true)}
                    />
                    <label htmlFor={id} className="min-w-0 flex-1 cursor-pointer leading-5">
                      <span className="block text-[13px] font-medium text-foreground">{role.name}</span>
                      <span className="block font-mono text-[11px] text-faint">{role.code}</span>
                    </label>
                  </li>
                )
              })}
            </ul>
          )}
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              onClick={() => setEditRolesOpen(false)}
              disabled={savingRoles}
            >
              {t('common.cancel', 'Cancel')}
            </Button>
            <Button
              type="button"
              onClick={() => void saveRoles()}
              disabled={savingRoles || loadingCatalog}
              className="bg-coral text-white hover:bg-coral/90"
            >
              {savingRoles ? <Loader2 className="h-4 w-4 animate-spin" /> : null}
              {t('common.save', 'Save')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  )
}
