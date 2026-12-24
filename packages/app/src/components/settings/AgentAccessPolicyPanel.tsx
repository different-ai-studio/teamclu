import * as React from 'react'
import { useTranslation } from 'react-i18next'
import { Loader2, Lock, Save, Trash2, UserPlus } from 'lucide-react'
import { toast } from 'sonner'
import { getBackend } from '@/lib/backend'
import { CloudApiError } from '@/lib/backend/cloud-api/http'
import type { OrgRole } from '@/lib/backend/cloud-api/org-roles'
import type {
  AgentAccessLevel,
  AgentAccessPolicy,
  AgentAccessPolicyUpdate,
  TeamMemberOptionBackendRow,
} from '@/lib/backend/types'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { useUsableAgentsStore } from '@/stores/usable-agents-store'

type Mode = AgentAccessPolicy['mode']
type MemberGrant = { actorId: string; displayName: string; level: AgentAccessLevel }
type RoleGrant = { roleId: string; level: AgentAccessLevel }

export interface AgentAccessDraft {
  mode: Mode
  members: MemberGrant[]
  roles: RoleGrant[]
}

const LEVELS: AgentAccessLevel[] = ['prompt', 'admin']

/** The owner is always admin and is not a grant: it is never sent back. */
export function draftFromPolicy(policy: AgentAccessPolicy): AgentAccessDraft {
  return {
    mode: policy.mode,
    members: policy.members
      .filter((m) => m.actorId !== policy.owner.actorId)
      .map((m) => ({ actorId: m.actorId, displayName: m.displayName || m.actorId, level: m.level })),
    roles: policy.roles.map((r) => ({ roleId: r.roleId, level: r.level })),
  }
}

/**
 * Everything in the draft goes back, including the `prompt` grants the
 * everyone view hides: they do nothing while everyone can use the agent, and
 * are what a switch back to restricted starts from.
 */
export function updateFromDraft(draft: AgentAccessDraft): AgentAccessPolicyUpdate {
  return {
    mode: draft.mode,
    members: [...draft.members]
      .sort((a, b) => a.actorId.localeCompare(b.actorId))
      .map((m) => ({ actorId: m.actorId, level: m.level })),
    roles: [...draft.roles]
      .sort((a, b) => a.roleId.localeCompare(b.roleId))
      .map((r) => ({ roleId: r.roleId, level: r.level })),
  }
}

/**
 * `owner` can always use the agent and `member` is everyone, so neither is
 * offered. A role already granted stays listed even when deactivated, or the
 * save would send back an id nobody can see or uncheck.
 */
export function selectableAgentRoles(roles: OrgRole[], grantedIds: ReadonlySet<string>): OrgRole[] {
  return roles.filter(
    (r) =>
      r.code !== 'owner' &&
      ((r.status === 'active' && r.code !== 'member') || grantedIds.has(r.id)),
  )
}

type LoadState =
  | { kind: 'loading' }
  | { kind: 'forbidden' }
  | { kind: 'error'; message: string }
  | { kind: 'ready'; policy: AgentAccessPolicy }

function LevelPicker({
  value,
  disabled,
  onChange,
  testId,
}: {
  value: AgentAccessLevel
  disabled: boolean
  onChange: (level: AgentAccessLevel) => void
  testId: string
}) {
  const { t } = useTranslation()
  return (
    <Select value={value} onValueChange={(v) => onChange(v as AgentAccessLevel)} disabled={disabled}>
      <SelectTrigger className="h-8 w-[104px] text-[12px]" data-testid={testId}>
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        {LEVELS.map((level) => (
          <SelectItem key={level} value={level}>
            {level === 'admin'
              ? t('settings.agentAccess.levelAdmin', '可管理')
              : t('settings.agentAccess.levelPrompt', '可使用')}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  )
}

/**
 * 「谁可以使用」— one agent's use policy, its member grants and its role grants.
 * Saved in one PUT, which replaces every grant; the team owner and the agent's
 * own owner are not grants and cannot be removed here.
 */
export function AgentAccessPolicyPanel({
  agentId,
  teamId,
  onSaved,
}: {
  agentId: string
  teamId: string
  onSaved?: (policy: AgentAccessPolicy) => void
}) {
  const { t } = useTranslation()
  const [state, setState] = React.useState<LoadState>({ kind: 'loading' })
  const [draft, setDraft] = React.useState<AgentAccessDraft | null>(null)
  const [orgRoles, setOrgRoles] = React.useState<OrgRole[]>([])
  const [teamMembers, setTeamMembers] = React.useState<TeamMemberOptionBackendRow[]>([])
  const [addMemberId, setAddMemberId] = React.useState('')
  const [saving, setSaving] = React.useState(false)
  const [saveError, setSaveError] = React.useState<string | null>(null)

  React.useEffect(() => {
    let cancelled = false
    setState({ kind: 'loading' })
    setSaveError(null)
    void (async () => {
      try {
        const policy = await getBackend().actors.getAgentAccessPolicy(agentId)
        if (cancelled) return
        setDraft(draftFromPolicy(policy))
        setState({ kind: 'ready', policy })
        if (policy.visibility !== 'team') return
        const [roles, members] = await Promise.all([
          getBackend().orgRoles.list(teamId),
          getBackend().actors.listTeamMembersForAccess(teamId),
        ])
        if (cancelled) return
        setOrgRoles(roles)
        setTeamMembers(members)
      } catch (err) {
        if (cancelled) return
        if (err instanceof CloudApiError && err.status === 403) {
          setState({ kind: 'forbidden' })
          return
        }
        setState({ kind: 'error', message: err instanceof Error ? err.message : String(err) })
      }
    })()
    return () => {
      cancelled = true
    }
  }, [agentId, teamId])

  const readOnlyNote = (
    <p className="flex items-center gap-1.5 text-[11.5px] text-faint" data-testid="agent-access-readonly">
      <Lock className="h-3 w-3 shrink-0" />
      {t('settings.agentAccess.readOnly', '只有 Agent 的拥有者和管理员能修改')}
    </p>
  )

  const header = (
    <div>
      <p className="text-[13px] font-semibold">{t('settings.agentAccess.title', '谁可以使用')}</p>
      <p className="mt-0.5 text-[12px] text-muted-foreground">
        {t('settings.agentAccess.description', '决定团队里谁能 @ 它、和它开始会话。')}
      </p>
    </div>
  )

  if (state.kind === 'loading') {
    return (
      <div className="space-y-4" data-testid="agent-access-panel">
        {header}
        <div className="flex items-center gap-2 text-[12px] text-muted-foreground">
          <Loader2 className="h-3.5 w-3.5 animate-spin" />
          {t('common.loading', 'Loading…')}
        </div>
      </div>
    )
  }
  if (state.kind === 'forbidden') {
    return (
      <div className="space-y-4" data-testid="agent-access-panel">
        {header}
        {readOnlyNote}
      </div>
    )
  }
  if (state.kind === 'error') {
    return (
      <div className="space-y-4" data-testid="agent-access-panel">
        {header}
        <p className="text-[12px] text-destructive">{state.message}</p>
      </div>
    )
  }

  const { policy } = state
  const ownerName = policy.owner.displayName || policy.owner.actorId

  if (policy.visibility !== 'team' || !draft) {
    return (
      <div className="space-y-4" data-testid="agent-access-panel">
        {header}
        <div role="radiogroup" className="grid grid-cols-1 gap-2 sm:grid-cols-2">
          <Button type="button" size="sm" variant="default" role="radio" aria-checked disabled>
            {t('settings.agentAccess.personalOnly', '仅自己可用')}
          </Button>
          <Button type="button" size="sm" variant="outline" role="radio" aria-checked={false} disabled>
            {t('settings.agentAccess.modeRestricted', '指定成员和角色')}
          </Button>
        </div>
        <p className="text-[12px] text-muted-foreground" data-testid="agent-access-personal">
          {t('settings.agentAccess.personalHint', '这是个人 Agent，只有你能使用。要让团队里的人使用，请先「与团队共享」。')}
        </p>
      </div>
    )
  }

  const editable = policy.canEdit && !saving
  const everyone = draft.mode === 'everyone'
  // Everyone can already use it, so only the extra managers are worth listing.
  const shownMembers = everyone ? draft.members.filter((m) => m.level === 'admin') : draft.members
  const roleLevel = new Map(draft.roles.map((r) => [r.roleId, r.level] as const))
  const grantedRoleIds = new Set(draft.roles.map((r) => r.roleId))
  for (const r of policy.roles) grantedRoleIds.add(r.roleId)
  const knownRoles: OrgRole[] = [
    ...orgRoles,
    // A granted role the roles list did not return (it failed, or the role
    // left it) is still shown under the name the policy carries.
    ...policy.roles
      .filter((r) => !orgRoles.some((o) => o.id === r.roleId))
      .map((r): OrgRole => ({
        id: r.roleId,
        orgId: '',
        name: r.name || r.code,
        code: r.code,
        description: null,
        isSystem: false,
        status: r.status,
        sort: 0,
        parentRoleId: null,
      })),
  ]
  const roles = selectableAgentRoles(knownRoles, grantedRoleIds)
  // A member hidden by the everyone view (a `prompt` grant) can be added again as a manager.
  const shownMemberIds = new Set(shownMembers.map((m) => m.actorId))
  const memberCandidates = teamMembers.filter(
    (m) => m.id !== policy.owner.actorId && !shownMemberIds.has(m.id),
  )
  const newGrantLevel: AgentAccessLevel = everyone ? 'admin' : 'prompt'

  const dirty =
    JSON.stringify(updateFromDraft(draft)) !== JSON.stringify(updateFromDraft(draftFromPolicy(policy)))

  const setMode = (mode: Mode) => setDraft((d) => (d ? { ...d, mode } : d))

  const toggleRole = (roleId: string, checked: boolean) =>
    setDraft((d) => {
      if (!d) return d
      const rest = d.roles.filter((r) => r.roleId !== roleId)
      return { ...d, roles: checked ? [...rest, { roleId, level: newGrantLevel }] : rest }
    })

  const setRoleLevel = (roleId: string, level: AgentAccessLevel) =>
    setDraft((d) => (d ? { ...d, roles: d.roles.map((r) => (r.roleId === roleId ? { ...r, level } : r)) } : d))

  const addMember = () => {
    const member = teamMembers.find((m) => m.id === addMemberId)
    if (!member) return
    setDraft((d) => {
      if (!d) return d
      const rest = d.members.filter((m) => m.actorId !== member.id)
      return { ...d, members: [...rest, { actorId: member.id, displayName: member.displayName, level: newGrantLevel }] }
    })
    setAddMemberId('')
  }

  const setMemberLevel = (actorId: string, level: AgentAccessLevel) =>
    setDraft((d) => (d ? { ...d, members: d.members.map((m) => (m.actorId === actorId ? { ...m, level } : m)) } : d))

  const removeMember = (actorId: string) =>
    setDraft((d) => (d ? { ...d, members: d.members.filter((m) => m.actorId !== actorId) } : d))

  const save = async () => {
    setSaving(true)
    setSaveError(null)
    try {
      const next = await getBackend().actors.setAgentAccessPolicy(agentId, updateFromDraft(draft))
      setState({ kind: 'ready', policy: next })
      setDraft(draftFromPolicy(next))
      void useUsableAgentsStore.getState().refresh(teamId)
      toast.success(t('settings.agentAccess.saved', '已保存'))
      onSaved?.(next)
    } catch (err) {
      setSaveError(err instanceof Error ? err.message : String(err))
    } finally {
      setSaving(false)
    }
  }

  const levelLabel = (level: AgentAccessLevel) =>
    level === 'admin'
      ? t('settings.agentAccess.levelAdmin', '可管理')
      : t('settings.agentAccess.levelPrompt', '可使用')

  return (
    <div className="space-y-5" data-testid="agent-access-panel">
      {header}

      <div role="radiogroup" className="grid grid-cols-1 gap-2 sm:grid-cols-2">
        <Button
          type="button"
          size="sm"
          role="radio"
          aria-checked={everyone}
          variant={everyone ? 'default' : 'outline'}
          disabled={!editable}
          onClick={() => setMode('everyone')}
          data-testid="agent-access-mode-everyone"
        >
          {t('settings.agentAccess.modeEveryone', '全团队可用')}
        </Button>
        <Button
          type="button"
          size="sm"
          role="radio"
          aria-checked={!everyone}
          variant={!everyone ? 'default' : 'outline'}
          disabled={!editable}
          onClick={() => setMode('restricted')}
          data-testid="agent-access-mode-restricted"
        >
          {t('settings.agentAccess.modeRestricted', '指定成员和角色')}
        </Button>
      </div>

      <p className="text-[12px] text-muted-foreground">
        {everyone
          ? t('settings.agentAccess.everyoneHint', '团队里的每个人都能使用。下面只列出可以管理它的成员和角色。')
          : t('settings.agentAccess.restrictedHint', '只有下面的成员和角色能使用。')}
      </p>

      <div className="space-y-2">
        <p className="text-[10.5px] font-semibold uppercase tracking-wide text-faint">
          {t('settings.agentAccess.rolesTitle', '角色')}
        </p>
        <div className="divide-y divide-border-soft rounded-[10px] border border-border-soft bg-paper">
          <div className="flex items-center gap-3 px-3 py-2">
            <Lock className="h-3.5 w-3.5 shrink-0 text-faint" />
            <span className="text-[12.5px] text-muted-foreground">
              {t('settings.agentAccess.teamOwnerAlways', '团队拥有者始终可以使用')}
            </span>
          </div>
          {roles.length === 0 ? (
            <p className="px-3 py-2 text-[12px] text-faint">
              {t('settings.agentAccess.noRoles', '团队还没有可以选的角色。')}
            </p>
          ) : (
            roles.map((role) => {
              const level = roleLevel.get(role.id)
              // The everyone view lists managers only, so a `prompt` grant shows unchecked.
              const checked = level !== undefined && (!everyone || level === 'admin')
              const id = `agent-access-role-${role.id}`
              return (
                <div key={role.id} className="flex items-center gap-3 px-3 py-2" data-testid={id}>
                  <Checkbox
                    id={id}
                    checked={checked}
                    disabled={!editable}
                    aria-label={role.name}
                    onCheckedChange={(v) => toggleRole(role.id, v === true)}
                  />
                  <label htmlFor={id} className="min-w-0 flex-1 truncate text-[12.5px] text-foreground">
                    {role.name}
                    {role.status !== 'active' && (
                      <span className="ml-2 text-[11px] text-faint">
                        {t('settings.agentAccess.inactiveRole', '已停用')}
                      </span>
                    )}
                  </label>
                  {checked && level && (everyone ? (
                    <span className="text-[12px] text-muted-foreground">{levelLabel('admin')}</span>
                  ) : (
                    <LevelPicker
                      value={level}
                      disabled={!editable}
                      onChange={(next) => setRoleLevel(role.id, next)}
                      testId={`${id}-level`}
                    />
                  ))}
                </div>
              )
            })
          )}
        </div>
      </div>

      <div className="space-y-2">
        <p className="text-[10.5px] font-semibold uppercase tracking-wide text-faint">
          {t('settings.agentAccess.membersTitle', '成员')}
        </p>
        <div className="divide-y divide-border-soft rounded-[10px] border border-border-soft bg-paper">
          <div className="flex items-center gap-3 px-3 py-2" data-testid="agent-access-owner">
            <span className="min-w-0 flex-1 truncate text-[12.5px] text-foreground">
              {ownerName}
              <span className="ml-2 text-[11px] text-faint">{t('settings.agentAccess.ownerTag', '拥有者')}</span>
            </span>
            <span className="text-[12px] text-muted-foreground">{levelLabel('admin')}</span>
          </div>
          {shownMembers.map((member) => (
            <div
              key={member.actorId}
              className="flex items-center gap-3 px-3 py-2"
              data-testid={`agent-access-member-${member.actorId}`}
            >
              <span className="min-w-0 flex-1 truncate text-[12.5px] text-foreground">{member.displayName}</span>
              {everyone ? (
                <span className="text-[12px] text-muted-foreground">{levelLabel('admin')}</span>
              ) : (
                <LevelPicker
                  value={member.level}
                  disabled={!editable}
                  onChange={(next) => setMemberLevel(member.actorId, next)}
                  testId={`agent-access-member-${member.actorId}-level`}
                />
              )}
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="h-7 w-7 p-0 text-muted-foreground hover:text-foreground"
                aria-label={t('common.remove', 'Remove')}
                disabled={!editable}
                onClick={() => removeMember(member.actorId)}
                data-testid={`agent-access-member-${member.actorId}-remove`}
              >
                <Trash2 className="h-3.5 w-3.5" />
              </Button>
            </div>
          ))}
        </div>
        {policy.canEdit && (
          <div className="flex items-center gap-2">
            <Select value={addMemberId || undefined} onValueChange={setAddMemberId} disabled={!editable || memberCandidates.length === 0}>
              <SelectTrigger className="h-9 flex-1 text-[12.5px]" data-testid="agent-access-add-member">
                <SelectValue placeholder={t('settings.agentAccess.selectMember', '选择成员')} />
              </SelectTrigger>
              <SelectContent>
                {memberCandidates.map((m) => (
                  <SelectItem key={m.id} value={m.id}>
                    {m.displayName}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="h-9 gap-1.5"
              disabled={!editable || !addMemberId}
              onClick={addMember}
              data-testid="agent-access-add-member-confirm"
            >
              <UserPlus className="h-3.5 w-3.5" />
              {everyone
                ? t('settings.agentAccess.addManager', '添加管理者')
                : t('settings.agentAccess.addMember', '添加成员')}
            </Button>
          </div>
        )}
      </div>

      {saveError && <p className="text-[12px] text-destructive">{saveError}</p>}

      <div className="flex items-center gap-3 border-t border-border-soft pt-4">
        {policy.canEdit ? (
          <Button
            size="sm"
            className="gap-1.5"
            disabled={!editable || !dirty}
            onClick={() => void save()}
            data-testid="agent-access-save"
          >
            {saving ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Save className="h-3.5 w-3.5" />}
            {t('common.save', 'Save')}
          </Button>
        ) : (
          readOnlyNote
        )}
      </div>
    </div>
  )
}
